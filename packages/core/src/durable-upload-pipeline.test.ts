import { type EnvironmentEnvelope, type RequestJson, Severity } from '@bugsee/protocol';
import type { AccessToken, IssueId, RecordingId } from '@bugsee/types';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryBody } from './bundle-body';
import {
  type BundleStore,
  createDurableUploadPipeline,
  DEFAULT_DURABLE_RETENTION,
  deserializeBundle,
  deserializeBundleFrame,
  frameHeader,
  type IdentifiedBundle,
  serializeBundle,
} from './durable-upload-pipeline';
import { BugseeError } from './errors';
import type { Bundle, UploadPipeline, UploadResult } from './transport';
import { createUploadPipeline, QUEUE_OVERFLOW_CODE } from './upload-pipeline';

const environment: EnvironmentEnvelope = {
  platform: { type: 'node', version: '1' },
  runtime: { type: 'node', version: '' },
  sdk: { version: '0', type: 'javascript' },
};
const request = (summary: string): RequestJson => ({
  type: 'error',
  summary,
  severity: Severity.High,
  source: { type: 'error', mechanism: 'programmatic' },
  created_on: '2026-05-29T00:00:00Z',
  environment,
});
const bundle = (over: Partial<Bundle> = {}): Bundle => ({
  request: request('boom'),
  body: new Uint8Array([0x50, 0x4b, 1, 2, 3]),
  fileName: 'abc.bundle.zip',
  ...over,
});

// In-memory BundleStore + the live map for assertions.
function memStore() {
  const map = new Map<string, Uint8Array>();
  const store: BundleStore = {
    put: (id, bytes) => {
      map.set(id, bytes);
    },
    list: () => [...map.keys()],
    read: (id) => map.get(id),
    remove: (id) => {
      map.delete(id);
    },
  };
  return { store, map };
}

function fakePipeline(result: UploadResult = { ok: true }) {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => result);
  const flush = vi.fn(async () => true);
  const drop = vi.fn();
  return { pipeline: { enqueue, flush, drop } as UploadPipeline, enqueue, flush, drop };
}

// #708: a re-upload from the durable queue (recovery by another page or launch) is the SAME request, so it sends the key it was first built with.
describe('a staged bundle keeps its idempotency_key across the durable frame', () => {
  it('round-trips request.idempotency_key and reportId unchanged', () => {
    const original = bundle();
    const keyed = {
      ...original,
      request: { ...original.request, idempotency_key: 'lq3k9x-ab12cd34' },
      reportId: 'lq3k9x-ab12cd34',
    };
    const restored = deserializeBundle(serializeBundle(keyed, 5));
    expect(restored.request.idempotency_key).toBe('lq3k9x-ab12cd34');
    expect(restored.reportId).toBe('lq3k9x-ab12cd34');
  });
});

describe('serializeBundle with a BundleBody', () => {
  it('frames an in-memory body exactly as it frames the same raw bytes', () => {
    const raw = bundle();
    const body = createMemoryBody([raw.body as Uint8Array]);
    expect(Array.from(serializeBundle({ ...raw, body }, 5))).toEqual(
      Array.from(serializeBundle(raw, 5)),
    );
  });

  it('refuses a body that is not held in memory instead of writing a short frame (staging streams or materializes it)', () => {
    const lazy = { ...createMemoryBody([new Uint8Array([1])]), peek: () => undefined };
    expect(() => serializeBundle({ ...bundle(), body: lazy }, 5)).toThrow(/not held in memory/);
  });
});

describe('frameHeader', () => {
  it('is the frame prefix: serializeBundle is exactly header followed by the body bytes', () => {
    const b = { ...bundle(), reportId: 'inc-1' };
    const header = frameHeader(b, 77);
    const framed = serializeBundle(b, 77);
    expect(Array.from(framed.subarray(0, header.length))).toEqual(Array.from(header));
    expect(Array.from(framed.subarray(header.length))).toEqual(Array.from(b.body as Uint8Array));
    expect(new DataView(header.buffer, header.byteOffset).getUint32(0, true)).toBe(
      header.length - 4,
    );
  });
});

describe('createDurableUploadPipeline — bodies that are not held in memory', () => {
  const lazyBody = (bytes: number[], over: Record<string, unknown> = {}) => {
    const base = createMemoryBody([new Uint8Array(bytes)]);
    let disposed = 0;
    const body = {
      ...base,
      peek: () => undefined,
      dispose: () => {
        disposed += 1;
      },
      ...over,
    };
    return { body, disposed: () => disposed };
  };
  const retryable: UploadResult = { ok: false, error: new BugseeError('offline', 0) };

  it('without a streaming store: stages the materialized frame, byte-identical to the in-memory framing', async () => {
    const { store, map } = memStore();
    const { pipeline } = fakePipeline(retryable);
    const { body } = lazyBody([9, 8, 7]);
    const durable = createDurableUploadPipeline({
      store,
      pipeline,
      newId: () => 'a',
      now: () => 5,
    });
    const result = await durable.enqueue({ ...bundle(), body });
    expect(Array.from(map.get('a') as Uint8Array)).toEqual(
      Array.from(serializeBundle({ ...bundle(), body: new Uint8Array([9, 8, 7]) }, 5)),
    );
    expect(result.retained).toBe(true);
  });

  it('with a streaming store: hands it the frame header and the body, and never materializes the body', async () => {
    const { store, map } = memStore();
    const calls: Array<{ id: string; header: Uint8Array; body: unknown }> = [];
    const streaming: BundleStore = {
      ...store,
      putFrame: async (id, header, b) => {
        calls.push({ id, header, body: b });
      },
    };
    const { pipeline } = fakePipeline(retryable);
    const bytes = vi.fn(async () => new Uint8Array([0]));
    const { body } = lazyBody([1, 2, 3, 4], { bytes });
    const durable = createDurableUploadPipeline({
      store: streaming,
      pipeline,
      newId: () => 'a',
      now: () => 5,
    });
    const result = await durable.enqueue({ ...bundle(), body });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.id).toBe('a');
    expect(Array.from(calls[0]?.header as Uint8Array)).toEqual(
      Array.from(frameHeader(bundle(), 5)),
    );
    expect(map.size).toBe(0); // put() was not used
    expect(bytes).not.toHaveBeenCalled();
    expect(result.retained).toBe(true);
  });

  it('a streaming store that rejects is reported, the bundle is not retained, and the upload still goes out', async () => {
    const { store } = memStore();
    const failing: BundleStore = {
      ...store,
      putFrame: () => Promise.reject(new Error('disk full')),
    };
    const { pipeline, enqueue } = fakePipeline(retryable);
    const errors: unknown[] = [];
    const { body } = lazyBody([1]);
    const durable = createDurableUploadPipeline({
      store: failing,
      pipeline,
      onError: (e) => errors.push(e),
    });
    const result = await durable.enqueue({ ...bundle(), body });
    expect((errors[0] as Error).message).toBe('disk full');
    expect(result.retained).toBeUndefined();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('a body that cannot be read for staging is reported, not retained, and the upload still goes out', async () => {
    const { store } = memStore();
    const { pipeline, enqueue } = fakePipeline(retryable);
    const errors: unknown[] = [];
    const { body } = lazyBody([1], { bytes: () => Promise.reject(new Error('temp gone')) });
    const durable = createDurableUploadPipeline({
      store,
      pipeline,
      onError: (e) => errors.push(e),
    });
    const result = await durable.enqueue({ ...bundle(), body });
    expect((errors[0] as Error).message).toBe('temp gone');
    expect(result.retained).toBeUndefined();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('the body outlives whichever finishes last, staging or upload, and is disposed exactly once', async () => {
    for (const order of ['upload-first', 'staging-first'] as const) {
      const { store } = memStore();
      let releaseStaging!: () => void;
      const stagingGate = new Promise<void>((resolve) => (releaseStaging = resolve));
      let releaseUpload!: () => void;
      const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
      const streaming: BundleStore = { ...store, putFrame: () => stagingGate };
      const pipeline: UploadPipeline = {
        // like the real pipeline: owns the body it is handed and disposes it when the upload is over
        enqueue: async (b) => {
          await uploadGate;
          await (b.body as { dispose(): void }).dispose();
          return { ok: true };
        },
        flush: async () => true,
        drop: () => {},
      };
      const { body, disposed } = lazyBody([1, 2]);
      const durable = createDurableUploadPipeline({ store: streaming, pipeline });
      const pending = durable.enqueue({ ...bundle(), body });
      const first = order === 'upload-first' ? releaseUpload : releaseStaging;
      const second = order === 'upload-first' ? releaseStaging : releaseUpload;
      first();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(disposed()).toBe(0); // the other owner still needs it
      second();
      await pending;
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(disposed()).toBe(1);
    }
  });

  it('an upload that settles BEFORE a slow streamed staging finishes leaves no blob behind afterwards', async () => {
    const { store, map } = memStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const streaming: BundleStore = {
      ...store,
      putFrame: async (id, header) => {
        await gate;
        map.set(id, header); // the blob is only published when the write completes
      },
    };
    const { pipeline } = fakePipeline({ ok: true });
    const { body } = lazyBody([1, 2]);
    const durable = createDurableUploadPipeline({ store: streaming, pipeline, newId: () => 'a' });
    const done = durable.enqueue({ ...bundle(), body });
    await done; // settled: delivered
    expect(map.has('a')).toBe(false);
    release();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(map.has('a')).toBe(false); // the late publish was cleaned up, not left for the next launch to re-upload
  });

  it('flush also waits for streamed staging to finish, so a flush-then-exit cannot lose the blob', async () => {
    const { store } = memStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const streaming: BundleStore = { ...store, putFrame: () => gate };
    const { pipeline } = fakePipeline(retryable);
    const { body } = lazyBody([1]);
    const durable = createDurableUploadPipeline({ store: streaming, pipeline });
    void durable.enqueue({ ...bundle(), body });
    let flushed = false;
    const flushing = durable.flush().then((v) => {
      flushed = true;
      return v;
    });
    // a real macrotask turn, so a flush that only LOOKS at staging (a timer, not the write) would already have resolved
    await new Promise<void>((resolve) =>
      (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => unknown }).setTimeout(
        resolve,
        20,
      ),
    );
    expect(flushed).toBe(false);
    release();
    expect(await flushing).toBe(true);
  });

  it('flush with a timeout gives up on a staging that never finishes and says so', async () => {
    const { store } = memStore();
    const streaming: BundleStore = { ...store, putFrame: () => new Promise<void>(() => {}) };
    const { pipeline } = fakePipeline(retryable);
    const { body } = lazyBody([1]);
    const durable = createDurableUploadPipeline({
      store: streaming,
      pipeline,
      sleep: () => Promise.resolve(),
    });
    void durable.enqueue({ ...bundle(), body });
    expect(await durable.flush(10)).toBe(false);
  });

  it('once a streamed staging has finished, flush is the wrapped flush again (nothing left to wait for)', async () => {
    const { store } = memStore();
    const streaming: BundleStore = { ...store, putFrame: async () => {} };
    const { pipeline, flush } = fakePipeline(retryable);
    const sleep = vi.fn(async () => {});
    const { body } = lazyBody([1]);
    const durable = createDurableUploadPipeline({ store: streaming, pipeline, sleep });
    await durable.enqueue({ ...bundle(), body });
    for (let i = 0; i < 30; i++) await Promise.resolve();
    sleep.mockClear();
    expect(await durable.flush(7)).toBe(true);
    expect(flush).toHaveBeenCalledWith(7);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('flush without streamed staging is exactly the wrapped pipeline flush', async () => {
    const { store } = memStore();
    const { pipeline, flush } = fakePipeline();
    const durable = createDurableUploadPipeline({ store, pipeline });
    expect(await durable.flush(5)).toBe(true);
    expect(flush).toHaveBeenCalledWith(5);
  });

  it('an in-memory body keeps the synchronous put and is handed to the pipeline as it was', async () => {
    const { store, map } = memStore();
    const { pipeline, enqueue } = fakePipeline({ ok: true });
    const durable = createDurableUploadPipeline({ store, pipeline, newId: () => 'a' });
    const b = bundle();
    await durable.enqueue(b);
    expect(map.has('a')).toBe(false); // settled upload frees it
    expect(enqueue.mock.calls[0]?.[0]).toBe(b);
  });
});

describe('deserializeBundleFrame + DEFAULT_DURABLE_RETENTION', () => {
  // Both exist for ONE reason: the browser/worker dead-sibling recovery leg reads a dead instance's blobs
  // straight out of the shared store, so it never went through `recover()` and never saw the retention
  // bounds `recover()` applies. To apply the SAME age bound it has to be able to read the frame's staging
  // timestamp, and to use the SAME default rather than a second copy of the number.

  it('returns the staging timestamp alongside the bundle', () => {
    const framed = serializeBundle({ ...bundle(), reportId: 'inc-1' }, 1_700_000_000_000);
    expect(deserializeBundleFrame(framed)).toEqual({
      bundle: expect.objectContaining({ reportId: 'inc-1', fileName: 'abc.bundle.zip' }),
      firstSeenMs: 1_700_000_000_000,
    });
  });

  it('reports firstSeenMs as UNDEFINED for a frame written before it existed', () => {
    // The upgrade-launch case. A reader must be able to tell "staged at the epoch" from "we do not
    // know", because treating unknown as the epoch expires every pending bundle on the launch after an
    // upgrade — losing exactly the crash reports the upgrade was meant to deliver.
    expect(deserializeBundleFrame(serializeBundle(bundle())).firstSeenMs).toBeUndefined();
  });

  it('agrees with deserializeBundle about the bundle itself', () => {
    const framed = serializeBundle(bundle({ fileName: 'x.zip' }), 5);
    expect(deserializeBundleFrame(framed).bundle).toEqual(deserializeBundle(framed));
  });

  it('throws on an unparseable frame, exactly as deserializeBundle does', () => {
    expect(() => deserializeBundleFrame(new Uint8Array([9, 9, 9, 9, 9]))).toThrow();
  });

  it('publishes the retention defaults the durable queue actually applies', () => {
    expect(DEFAULT_DURABLE_RETENTION).toEqual({
      maxBundles: 32,
      maxBytes: 64 * 1024 * 1024,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
    });
  });

  it('is the SAME object the queue defaults from, not a copy that can drift', async () => {
    // Pinned behaviourally: a blob one millisecond past the published maxAgeMs must be evicted by a queue
    // given no explicit retention. A second hand-written copy of "7 days" is exactly the kind of
    // duplication that drifts, and the cost of drift here is a deleted crash report.
    const { store, map } = memStore();
    const now = 10 * DEFAULT_DURABLE_RETENTION.maxAgeMs;
    map.set('old', serializeBundle(bundle(), now - DEFAULT_DURABLE_RETENTION.maxAgeMs - 1));
    map.set('fresh', serializeBundle(bundle(), now - DEFAULT_DURABLE_RETENTION.maxAgeMs));
    const { pipeline, drop } = fakePipeline({ ok: false });
    createDurableUploadPipeline({ store, pipeline, now: () => now }).recover();
    await vi.waitFor(() => expect(map.has('old')).toBe(false));
    expect(map.has('fresh')).toBe(true); // exactly AT the bound is kept — the comparison is strict
    expect(drop).toHaveBeenCalledWith('retention_expired', 'issue');
  });
});

describe('serializeBundle / deserializeBundle', () => {
  // The report id rides in the frame HEADER (local storage), never in `request` (the wire envelope). It is
  // what lets recovery reconcile a staged blob against a still-pending report marker for the SAME incident.
  it('round-trips the report id in the frame header, out of the wire request', () => {
    const original: IdentifiedBundle = { ...bundle(), reportId: 'inc-42' };
    const framed = serializeBundle(original);

    expect(deserializeBundle(framed).reportId).toBe('inc-42');
    // …and it is NOT smuggled into request.json, which is uploaded verbatim
    expect(deserializeBundle(framed).request).toEqual(original.request);
    expect(JSON.stringify(deserializeBundle(framed).request)).not.toContain('inc-42');
  });

  it('leaves a frame written with no report id (older SDK) without one, rather than inventing it', () => {
    const restored = deserializeBundle(serializeBundle(bundle()));
    expect(restored.reportId).toBeUndefined();
    expect(Object.hasOwn(restored, 'reportId')).toBe(false); // absent, not present-and-undefined
  });

  it('keeps the report id independent of the staging timestamp', () => {
    const framed = serializeBundle({ ...bundle(), reportId: 'inc-7' }, 1234);
    expect(deserializeBundle(framed).reportId).toBe('inc-7');
  });

  it('round-trips request, fileName and body bytes', () => {
    const original = bundle();
    const restored = deserializeBundle(serializeBundle(original));
    expect(restored.request).toEqual(original.request);
    expect(restored.fileName).toBe(original.fileName);
    expect([...(restored.body as Uint8Array)]).toEqual([...(original.body as Uint8Array)]);
  });

  it('round-trips an empty body', () => {
    const restored = deserializeBundle(serializeBundle(bundle({ body: new Uint8Array() })));
    expect((restored.body as Uint8Array).length).toBe(0);
    expect(restored.fileName).toBe('abc.bundle.zip');
  });

  it('round-trips a body large enough that the header length field matters', () => {
    const body = new Uint8Array(5000).map((_v, i) => i % 256);
    const restored = deserializeBundle(serializeBundle(bundle({ body })));
    expect([...(restored.body as Uint8Array)]).toEqual([...body]);
  });

  it('deserializes from a frame embedded at a non-zero byteOffset (subarray view)', () => {
    const framed = serializeBundle(bundle());
    const padded = new Uint8Array(framed.length + 8);
    padded.set(framed, 8);
    const restored = deserializeBundle(padded.subarray(8));
    expect(restored.request).toEqual(bundle().request);
    expect([...(restored.body as Uint8Array)]).toEqual([...(bundle().body as Uint8Array)]);
  });
});

describe('createDurableUploadPipeline', () => {
  it('persists a bundle BEFORE attempting the upload (durability ordering)', () => {
    const { store, map } = memStore();
    const order: string[] = [];
    // Record the relative order of the durable write vs the upload attempt — the core durability
    // contract is that the bundle is on disk before the upload could fail/crash.
    const recordingStore: BundleStore = {
      ...store,
      put: (id, bytes) => {
        order.push('put');
        store.put(id, bytes);
      },
    };
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => {
      order.push('enqueue');
      return { ok: true };
    });
    const pipeline = { enqueue, flush: vi.fn(async () => true), drop: vi.fn() } as UploadPipeline;
    const durable = createDurableUploadPipeline({
      store: recordingStore,
      pipeline,
      newId: () => 'b1',
    });
    void durable.enqueue(bundle());
    expect(order).toEqual(['put', 'enqueue']); // persisted, THEN uploaded — not the reverse
    expect(deserializeBundle(map.get('b1') as Uint8Array).fileName).toBe('abc.bundle.zip');
  });

  it('removes the durable copy after a confirmed upload (resolves after removal)', async () => {
    const { store, map } = memStore();
    const { pipeline } = fakePipeline({ ok: true });
    const durable = createDurableUploadPipeline({ store, pipeline, newId: () => 'b1' });
    const result = await durable.enqueue(bundle());
    expect(result.ok).toBe(true);
    expect(map.has('b1')).toBe(false); // dropped — already removed by the time enqueue resolves
  });

  it('uploads and frees the bundle when the REAL pipeline cannot checksum it (no WebCrypto, no injected digest)', async () => {
    // Integration with the real upload pipeline and its default @bugsee/util digest. The checksum is not
    // sent, so a runtime without `crypto.subtle` must still deliver the incident — retaining it instead
    // re-created an issue (with no bundle) at every launch and never uploaded it.
    vi.stubGlobal('crypto', undefined);
    try {
      const { store, map } = memStore();
      const putBundle = vi.fn(async () => ({ ok: true as const }));
      const createIssue = vi.fn(async () => ({
        endpoint: 'https://put/1',
        issueId: 'i1' as IssueId,
        recordingId: 'r1' as RecordingId,
      }));
      const pipeline = createUploadPipeline({
        api: {
          sessionId: 's',
          ensureSession: async () => 'tok' as AccessToken,
          createIssue,
          renewUpload: async () => {
            throw new Error('unused');
          },
          invalidateSession: () => {},
          notify: async () => ({ outcome: 'sent' }),
        },
        uploader: { putBundle },
        sleep: async () => {},
      });
      const durable = createDurableUploadPipeline({ store, pipeline, newId: () => 'b1' });
      const result = await durable.enqueue(bundle());
      expect(result.ok).toBe(true);
      expect(map.has('b1')).toBe(false);
      expect(createIssue).toHaveBeenCalledTimes(1);
      expect(putBundle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the durable copy when the upload fails (for later recovery)', async () => {
    const { store, map } = memStore();
    const { pipeline } = fakePipeline({ ok: false });
    const durable = createDurableUploadPipeline({ store, pipeline, newId: () => 'b1' });
    await durable.enqueue(bundle());
    expect(map.has('b1')).toBe(true);
  });

  // ── `retained`: telling the CALLER whether its own copy is still needed ──────────────────────────
  //
  // `client.ts` retires an incident's report marker — the only trace of an incident whose bundle never
  // reached durable storage, and what keeps its capture generation alive — on the strength of "the
  // durable bundle queue owns delivery from here". That is true only when the durable write ACTUALLY
  // HAPPENED, and `enqueue` below deliberately swallows a throwing `put` so the upload still goes out.
  // `retained` is how the caller learns which of the two it got.

  it('reports `retained` on a non-settled result whose bundle IS durably staged', async () => {
    const { store, map } = memStore();
    const { pipeline } = fakePipeline({ ok: false });
    const durable = createDurableUploadPipeline({ store, pipeline, newId: () => 'b1' });
    expect(await durable.enqueue(bundle())).toEqual({ ok: false, retained: true });
    expect(map.has('b1')).toBe(true); // …and the claim is true: the bytes are there
  });

  it('does NOT report `retained` when the durable write THREW — nothing is staged', async () => {
    const { store, map } = memStore();
    const onError = vi.fn();
    const throwingStore: BundleStore = {
      ...store,
      put: () => {
        throw new Error('ENOSPC: no space left on device');
      },
    };
    const { pipeline } = fakePipeline({ ok: false });
    const durable = createDurableUploadPipeline({
      store: throwingStore,
      pipeline,
      newId: () => 'b1',
      onError,
    });
    const result = await durable.enqueue(bundle());
    expect(result).toEqual({ ok: false });
    expect(result.retained).toBeUndefined();
    expect(map.size).toBe(0); // nothing was staged, so nothing carries this incident forward
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('does NOT report `retained` when the durable write fails ASYNCHRONOUSLY', async () => {
    // The browser/worker shape. `BundleStore.put` was typed `: void`, so the queue could only learn about
    // a durability failure that threw SYNCHRONOUSLY — and IndexedDB cannot: `idb-bundle-store.ts` accepts
    // the write into its mirror and persists off the hot path. On the one tier where quota exhaustion is
    // routine rather than exotic, `retained: true` was therefore unconditional, and `client.ts` retired
    // the report marker on the strength of it with nothing durable behind the incident.
    const { store, map } = memStore();
    const onError = vi.fn();
    const asyncFailingStore: BundleStore = {
      ...store,
      // Accepted now, fails later — precisely what an IDB transaction does on QuotaExceededError.
      put: () => Promise.reject(new Error('QuotaExceededError')),
    };
    const { pipeline } = fakePipeline({ ok: false });
    const durable = createDurableUploadPipeline({
      store: asyncFailingStore,
      pipeline,
      newId: () => 'b1',
      onError,
    });
    const result = await durable.enqueue(bundle());
    expect(result).toEqual({ ok: false });
    expect(result.retained).toBeUndefined(); // nothing durable ⇒ the marker MUST be kept
    expect(map.size).toBe(0);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('does NOT wait on the durable write once the upload has SETTLED', async () => {
    // Regression. Gating the returned promise on `Promise.all([result, staged])` made a store whose
    // `put` never settles wedge `enqueue` FOREVER — and that promise is a `pendingReports` member, so
    // an unbounded `client.flush()`/`stop()` never returned and the entry leaked. A settled upload makes
    // staging irrelevant anyway (`retainedIfPending` hands a settled result straight back), so there is
    // nothing to wait for.
    const { store } = memStore();
    const durable = createDurableUploadPipeline({
      store: { ...store, put: () => new Promise<void>(() => {}) }, // accepted, never settles
      pipeline: fakePipeline({ ok: true }).pipeline,
      newId: () => 'b1',
      // A deadline that NEVER fires. Without it this test passes either way — it just takes the
      // default 5s bound instead of resolving at once — so it would assert nothing about the
      // short-circuit it exists to pin. With it, only the short-circuit can resolve this.
      sleep: () => new Promise<void>(() => {}),
    });
    // Raced against a short timer so a regression fails by ASSERTION in milliseconds with a readable
    // diff, rather than by a 120 s test timeout that reads like runner flakiness.
    const settled = await Promise.race([
      durable.enqueue(bundle()),
      new Promise((resolve) =>
        // `globalThis` cast: core's tsconfig has no DOM or Node lib, deliberately — it is the tier that
        // must not assume a runtime.
        (globalThis as unknown as { setTimeout(cb: () => void, ms: number): unknown }).setTimeout(
          () => resolve('STILL PENDING'),
          50,
        ),
      ),
    ]);
    expect(settled).toEqual({ ok: true });
  });

  it('BOUNDS the wait on an unsettled durable write, and keeps the marker when it times out', async () => {
    // The upload did NOT settle, so `retained` is the question — but a store that never answers must not
    // hold the report open. Timing out answers "not staged", which is the fail-safe direction: the client
    // keeps the marker and the next launch rebuilds the incident.
    const { store } = memStore();
    const slept: number[] = [];
    const durable = createDurableUploadPipeline({
      store: { ...store, put: () => new Promise<void>(() => {}) },
      pipeline: fakePipeline({ ok: false }).pipeline,
      newId: () => 'b1',
      stagedWaitMs: 250,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const result = await durable.enqueue(bundle());
    expect(result).toEqual({ ok: false });
    expect(result.retained).toBeUndefined();
    expect(slept).toEqual([250]);
  });

  it('does not reject the upload when the onError sink itself THROWS', async () => {
    // `onError` is the raw user callback. On the async path it is called from a rejection handler that
    // sits OUTSIDE the try, so a throwing sink turned a completed upload into a rejected `logException`.
    // The synchronous path never had that behaviour.
    const { store } = memStore();
    const durable = createDurableUploadPipeline({
      store: { ...store, put: () => Promise.reject(new Error('QuotaExceededError')) },
      pipeline: fakePipeline({ ok: false }).pipeline,
      newId: () => 'b1',
      onError: () => {
        throw new Error('sink blew up');
      },
    });
    const result = await durable.enqueue(bundle());
    expect(result).toEqual({ ok: false });
    expect(result.retained).toBeUndefined();
  });

  it('reports `retained` when an ASYNC durable write SUCCEEDS — the positive control', async () => {
    // Without this, the test above would also pass on an implementation that simply never stamps
    // `retained` for an async store, which would strand every browser marker forever.
    const { store, map } = memStore();
    const asyncStore: BundleStore = {
      ...store,
      put: (id, bytes) => {
        map.set(id, bytes);
        return Promise.resolve();
      },
    };
    const { pipeline } = fakePipeline({ ok: false });
    const durable = createDurableUploadPipeline({
      store: asyncStore,
      pipeline,
      newId: () => 'b1',
    });
    const result = await durable.enqueue(bundle());
    expect(result.retained).toBe(true);
    expect(map.size).toBe(1); // and the blob really is staged
  });

  it('does NOT report `retained` on a SETTLED result — the copy has just been freed', async () => {
    const { store, map } = memStore();
    const delivered = createDurableUploadPipeline({
      store,
      pipeline: fakePipeline({ ok: true }).pipeline,
      newId: () => 'b1',
    });
    expect(await delivered.enqueue(bundle())).toEqual({ ok: true });

    const refused = createDurableUploadPipeline({
      store,
      pipeline: fakePipeline({ ok: false, permanent: true }).pipeline,
      newId: () => 'b2',
    });
    expect(await refused.enqueue(bundle())).toEqual({ ok: false, permanent: true });
    expect(map.size).toBe(0); // both freed — a `retained: true` here would be a lie
  });

  it('reports `retained` on a CAPACITY refusal: the bytes are staged and the pump will retry them', async () => {
    const { store, map } = memStore();
    const { pipeline } = fakePipeline({
      ok: false,
      error: new BugseeError('upload queue overflow', QUEUE_OVERFLOW_CODE),
    });
    const durable = createDurableUploadPipeline({ store, pipeline, newId: () => 'b1' });
    const result = await durable.enqueue(bundle());
    expect(result.retained).toBe(true);
    expect(map.has('b1')).toBe(true);
  });

  it('recover() re-enqueues every pending bundle and removes each on success', async () => {
    const { store, map } = memStore();
    map.set('b1', serializeBundle(bundle({ fileName: 'one.zip' })));
    map.set('b2', serializeBundle(bundle({ fileName: 'two.zip' })));
    const { pipeline, enqueue } = fakePipeline({ ok: true });
    createDurableUploadPipeline({ store, pipeline }).recover();
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    expect(enqueue.mock.calls.map((c) => (c[0] as Bundle).fileName).sort()).toEqual([
      'one.zip',
      'two.zip',
    ]);
    await vi.waitFor(() => expect(map.size).toBe(0)); // all confirmed → removed
  });

  it('recover() keeps a bundle whose re-upload fails', async () => {
    const { store, map } = memStore();
    map.set('b1', serializeBundle(bundle()));
    const { pipeline, enqueue } = fakePipeline({ ok: false });
    createDurableUploadPipeline({ store, pipeline }).recover();
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(map.has('b1')).toBe(true);
  });

  it('recover() drops a corrupt bundle (routes to onError) and continues with the rest', async () => {
    const { store, map } = memStore();
    map.set('bad', new Uint8Array([0, 0, 0, 99, 1, 2])); // header length 99 > available → throws
    map.set('good', serializeBundle(bundle({ fileName: 'good.zip' })));
    const onError = vi.fn();
    const { pipeline, enqueue } = fakePipeline({ ok: true });
    createDurableUploadPipeline({ store, pipeline, onError }).recover();
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).fileName).toBe('good.zip');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(map.has('bad')).toBe(false); // corrupt leftover purged so it can't wedge recovery
  });

  it('recover() skips an id removed between list and read', async () => {
    const { store } = memStore();
    const read = vi.fn(() => undefined);
    const racingStore: BundleStore = { ...store, list: () => ['ghost'], read };
    const { pipeline, enqueue } = fakePipeline();
    createDurableUploadPipeline({ store: racingStore, pipeline }).recover();
    expect(read).toHaveBeenCalledWith('ghost');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('still uploads when durable persistence throws (best-effort), routing to onError', () => {
    const { store } = memStore();
    const throwingStore: BundleStore = {
      ...store,
      put: () => {
        throw new Error('disk full');
      },
    };
    const onError = vi.fn();
    const { pipeline, enqueue } = fakePipeline();
    const durable = createDurableUploadPipeline({ store: throwingStore, pipeline, onError });
    void durable.enqueue(bundle());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1); // persistence failure must not block the upload
  });

  it('swallows a persistence failure with the default onError (no onError supplied)', () => {
    const { store } = memStore();
    const throwingStore: BundleStore = {
      ...store,
      put: () => {
        throw new Error('disk full');
      },
    };
    const { pipeline, enqueue } = fakePipeline();
    const durable = createDurableUploadPipeline({ store: throwingStore, pipeline }); // default no-op onError
    expect(() => durable.enqueue(bundle())).not.toThrow();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('routes a removal failure to onError after a successful upload', async () => {
    const { store } = memStore();
    const throwingStore: BundleStore = {
      ...store,
      remove: () => {
        throw new Error('unlink failed');
      },
    };
    const onError = vi.fn();
    const { pipeline } = fakePipeline({ ok: true });
    await createDurableUploadPipeline({ store: throwingStore, pipeline, onError }).enqueue(
      bundle(),
    );
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('generates a distinct id per enqueue by default', () => {
    const { map } = memStore();
    const ids: string[] = [];
    const trackingStore: BundleStore = {
      put: (id) => {
        ids.push(id);
      },
      list: () => [...map.keys()],
      read: (id) => map.get(id),
      remove: () => {},
    };
    const { pipeline } = fakePipeline({ ok: false });
    const durable = createDurableUploadPipeline({ store: trackingStore, pipeline });
    void durable.enqueue(bundle());
    void durable.enqueue(bundle());
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('delegates flush and drop to the inner pipeline', async () => {
    const { store } = memStore();
    const { pipeline, flush, drop } = fakePipeline();
    const durable = createDurableUploadPipeline({ store, pipeline });
    await durable.flush(42);
    durable.drop('reason', 'issue');
    expect(flush).toHaveBeenCalledWith(42);
    expect(drop).toHaveBeenCalledWith('reason', 'issue');
  });
});

// WAVE 6.4 — the durable queue had no retention bound of ANY kind: no attempt limit, no size cap, no TTL.
//
// A bundle the collector permanently refuses (400/413) was kept, re-uploaded at the next launch, refused
// again, kept again — forever. That is a self-DoS against our own collector, and on a long-lived server the
// pending directory grows without limit: `sweep-instances` only reaps subtrees whose OWNING PROCESS IS
// DEAD, so a server's own live subtree is never swept. The rate limiter admits 100 reports/minute and
// `maxDataSize` is MB-scale, so a crash storm writes GB/hour that nothing would ever remove.
//
// Android is the parity target and answers the policy question directly (measured, not assumed):
//   · CommunicationErrorClassifier.java:14-33 — 401 → AUTH_EXPIRED, 408/425/429 → TRANSIENT, every OTHER
//     4xx (400 and 413 included) → PERMANENT; 5xx → TRANSIENT.
//   · ReportUploadExecutor.java:258-268 — a non-SHOULD_RETRY result DELETES the bundle file.
//   · IssueReportingTaskUpload.java:27 — MAX_RETRIES = 60, then delete.
// Android's report queue has no count/size/TTL cap, but its sibling queues do and that is the idiom to
// follow: NotificationRelayStorage.java:47-49 (1 MB / 500 entries / 72 h), PerformanceUploadStorage.java:35
// (5 MB).
describe('retention', () => {
  const permanent = (status: number): UploadResult => ({
    ok: false,
    permanent: true,
    error: new BugseeError(`bundle upload failed (status ${status})`, status),
  });
  const transient = (status: number): UploadResult => ({
    ok: false,
    error: new BugseeError(`bundle upload failed (status ${status})`, status),
  });

  it('DELETES a permanently-rejected bundle instead of retrying it forever', async () => {
    const { store, map } = memStore();
    const { pipeline } = fakePipeline(permanent(400));
    const durable = createDurableUploadPipeline({ store, pipeline });
    await durable.enqueue(bundle());
    expect(map.size).toBe(0);
  });

  it('KEEPS a transiently-failed bundle so the next launch retries it', async () => {
    // The other half of the rule. Deleting on any failure would throw away exactly the bundles the durable
    // queue exists to protect — the ones that failed because the network was down.
    const { store, map } = memStore();
    const { pipeline } = fakePipeline(transient(503));
    const durable = createDurableUploadPipeline({ store, pipeline });
    await durable.enqueue(bundle());
    expect(map.size).toBe(1);
  });

  it('deletes a recovered bundle that is permanently rejected on replay', async () => {
    // The path that actually loops: recover() re-enqueues, the collector refuses again. Without this the
    // bundle is re-uploaded on every launch for the life of the installation.
    const { store, map } = memStore();
    map.set('old', serializeBundle(bundle()));
    const { pipeline, enqueue } = fakePipeline(permanent(413));
    createDurableUploadPipeline({ store, pipeline }).recover();
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalled());
    await vi.waitFor(() => expect(map.size).toBe(0));
  });

  it('drops bundles older than the retention TTL without uploading them', async () => {
    let now = 1_000_000;
    const { store, map } = memStore();
    // A TRANSIENT failure, so the bundle is genuinely still on disk when the TTL is applied. With the
    // default ok:true fake it would have been removed by SUCCESS, and this test would pass against no
    // implementation at all.
    const { pipeline, enqueue } = fakePipeline(transient(503));
    const durable = createDurableUploadPipeline({
      store,
      pipeline,
      now: () => now,
      retention: { maxAgeMs: 1000 },
    });
    await durable.enqueue(bundle());
    now += 1001;
    durable.recover();
    expect(enqueue).toHaveBeenCalledTimes(1); // only the original enqueue — the stale one was not replayed
    expect(map.size).toBe(0);
  });

  it('keeps a bundle that is still inside the TTL', async () => {
    let now = 1_000_000;
    const { store, map } = memStore();
    const { pipeline } = fakePipeline(transient(503));
    const durable = createDurableUploadPipeline({
      store,
      pipeline,
      now: () => now,
      retention: { maxAgeMs: 10_000 },
    });
    await durable.enqueue(bundle());
    now += 5000;
    durable.recover();
    await vi.waitFor(() => expect(map.size).toBe(1));
  });

  it('evicts the OLDEST bundles beyond the count cap', async () => {
    let now = 1000;
    const { store, map } = memStore();
    const { pipeline } = fakePipeline(transient(503));
    const durable = createDurableUploadPipeline({
      store,
      pipeline,
      now: () => now,
      retention: { maxBundles: 2 },
    });
    for (const summary of ['first', 'second', 'third']) {
      await durable.enqueue(bundle({ request: request(summary) }));
      now += 1000;
    }
    durable.recover();
    const kept = [...map.values()].map((b) => deserializeBundle(b).request.summary);
    expect(kept).toEqual(['second', 'third']); // the oldest went; the newest are the ones worth keeping
  });

  it('evicts the oldest beyond the BYTE cap', async () => {
    let now = 1000;
    const { store, map } = memStore();
    const { pipeline } = fakePipeline(transient(503));
    const durable = createDurableUploadPipeline({
      store,
      pipeline,
      now: () => now,
      retention: { maxBytes: 900 },
    });
    for (const summary of ['first', 'second']) {
      await durable.enqueue(bundle({ request: request(summary), body: new Uint8Array(400) }));
      now += 1000;
    }
    durable.recover();
    const kept = [...map.values()].map((b) => deserializeBundle(b).request.summary);
    expect(kept).toEqual(['second']);
  });

  it('reports every retention drop through the pipeline’s outcome channel', async () => {
    // A silently vanishing bundle is indistinguishable from one that was delivered.
    // Features that quietly do nothing are the failure to avoid; a retention policy that drops without saying so is the same shape.
    let now = 1_000_000;
    const { store } = memStore();
    const { pipeline, drop } = fakePipeline(transient(503));
    const durable = createDurableUploadPipeline({
      store,
      pipeline,
      now: () => now,
      retention: { maxAgeMs: 1000 },
    });
    await durable.enqueue(bundle());
    now += 5000;
    durable.recover();
    expect(drop).toHaveBeenCalledWith('retention_expired', 'issue');
  });

  it('still replays everything when nothing exceeds the bounds — the canary', async () => {
    const { store, map } = memStore();
    map.set('a', serializeBundle(bundle({ request: request('a') })));
    map.set('b', serializeBundle(bundle({ request: request('b') })));
    const { pipeline, enqueue } = fakePipeline(transient(503));
    createDurableUploadPipeline({ store, pipeline }).recover();
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    expect(map.size).toBe(2); // transient → all kept
  });

  it('gives a legacy blob with no timestamp a fresh TTL rather than evicting it on sight', async () => {
    // Bundles written before this existed have no `firstSeenMs`. Treating "unknown" as "epoch" would
    // delete every pending bundle on the upgrade launch — losing exactly the crash reports a user upgraded
    // to get. They fall under the count and byte caps like anything else.
    const { store, map } = memStore();
    const legacy = serializeBundle(bundle());
    map.set('legacy', legacy);
    const { pipeline, enqueue } = fakePipeline(transient(503));
    createDurableUploadPipeline({
      store,
      pipeline,
      now: () => 9_999_999,
      retention: { maxAgeMs: 1000 },
    }).recover();
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(map.size).toBe(1);
  });
});

// A recovery pass can be aimed: delivered through a caller-supplied wrapper, and narrowed to the blobs
// that pass owns. Both exist for the injected-`bundleStore` case, where ONE store is shared by every dead
// instance while the queue-vs-marker reconciliation is per instance.
describe('createDurableUploadPipeline — an aimed recover() pass', () => {
  const staged = (id: string, summary: string, reportId?: string): [string, Uint8Array] => [
    id,
    serializeBundle({
      ...bundle({ request: request(summary) }),
      ...(reportId !== undefined ? { reportId } : {}),
    }),
  ];

  it('delivers through the supplied pipeline instead of the wrapped one, and still frees the blob', async () => {
    const { store, map } = memStore();
    const [id, bytes] = staged('s1', 'aimed');
    map.set(id, bytes);
    const { pipeline, enqueue } = fakePipeline();
    const via = fakePipeline();

    createDurableUploadPipeline({ store, pipeline }).recover({ via: via.pipeline });

    await vi.waitFor(() => expect(map.size).toBe(0)); // settled ⇒ the durable copy is gone
    expect(via.enqueue).toHaveBeenCalledTimes(1);
    expect(via.enqueue.mock.calls[0]?.[0].request.summary).toBe('aimed');
    expect(enqueue).not.toHaveBeenCalled(); // the wrapped pipeline was bypassed entirely
  });

  it('replays only the selected blobs and leaves the rest staged for a later pass', async () => {
    const { store, map } = memStore();
    map.set(...staged('mine', 'mine', 'inc-mine'));
    map.set(...staged('theirs', 'theirs', 'inc-theirs'));
    const { pipeline, enqueue } = fakePipeline();
    const durable = createDurableUploadPipeline({ store, pipeline });

    durable.recover({ select: (b) => b.reportId === 'inc-mine' });

    // Settle 'mine' and let the completion pump run — the pump fires on EVERY completion and would
    // otherwise hand 'theirs' straight over, through the plain pipeline, unreconciled. Draining the
    // microtask queue is what makes that visible; a bare waitFor(1) passes before the pump ever runs.
    await vi.waitFor(() => expect(map.size).toBe(1));
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0].request.summary).toBe('mine');
    expect([...map.keys()]).toEqual(['theirs']); // untouched, not freed, not dropped

    durable.recover(); // the unfiltered pass that follows releases + takes what is left
    await vi.waitFor(() => expect(map.size).toBe(0));
    expect(enqueue.mock.calls.map((c) => c[0].request.summary)).toEqual(['mine', 'theirs']);
  });

  // Several selective passes then an unfiltered one must add up to exactly one delivery per blob — the
  // guarantee that lets each dead instance reconcile the shared store in turn.
  it('never hands the same blob over twice across passes', async () => {
    const { store, map } = memStore();
    map.set(...staged('kept', 'kept', 'inc'));
    const { pipeline, enqueue } = fakePipeline({
      ok: false,
      error: new BugseeError('net down', 503),
    });
    const durable = createDurableUploadPipeline({ store, pipeline });

    durable.recover({ select: () => true });
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(map.size).toBe(1); // retryable ⇒ still staged

    durable.recover();
    await Promise.resolve();
    await Promise.resolve();
    expect(enqueue).toHaveBeenCalledTimes(1); // and NOT replayed a second time in the same process
  });

  // recover() is fire-and-forget, so a pipeline that REJECTS rather than resolving `{ok:false}` would
  // escape as an unhandled rejection out of launch — on node a process-level event a host may treat as
  // fatal. It must reach onError instead, and the blob must survive for the next launch.
  it('routes a REJECTING pipeline to onError instead of an unhandled rejection, and keeps the blob', async () => {
    const { store, map } = memStore();
    map.set(...staged('boom', 'boom', 'inc'));
    const boom = new Error('transport exploded');
    const pipeline: UploadPipeline = {
      enqueue: () => Promise.reject(boom),
      flush: () => Promise.resolve(true),
      drop: () => {},
    };
    const onError = vi.fn();
    const unhandled = vi.fn();
    // core has no node lib (it is runtime-portable), so reach the host through a cast — the same idiom the
    // implementation uses for every runtime global.
    const host = globalThis as unknown as {
      process: { on(e: string, f: () => void): void; off(e: string, f: () => void): void };
      setTimeout(f: () => void, ms: number): unknown;
    };
    host.process.on('unhandledRejection', unhandled);
    try {
      createDurableUploadPipeline({ store, pipeline, onError }).recover();
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(boom));
      await new Promise((resolve) => host.setTimeout(() => resolve(undefined), 10)); // a macrotask later
    } finally {
      host.process.off('unhandledRejection', unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
    expect([...map.keys()]).toEqual(['boom']); // nothing settled ⇒ kept for the next launch
  });

  // A BundleStore is a platform component — node:fs, IndexedDB, or one the integrator injected. `recover()`
  // is called straight from launch, so an unreadable one must NOT throw out of `Bugsee.launch()` and take
  // the host application's startup with it.
  it('reports a throwing store instead of throwing out of launch', () => {
    const boom = new Error('pending is not a directory');
    const store: BundleStore = {
      put: () => {},
      list: () => {
        throw boom;
      },
      read: () => undefined,
      remove: () => {},
    };
    const onError = vi.fn();

    expect(() =>
      createDurableUploadPipeline({ store, pipeline: fakePipeline().pipeline, onError }).recover(),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('swallows a throwing store with the default (no onError) sink', () => {
    const store: BundleStore = {
      put: () => {},
      list: () => {
        throw new Error('boom');
      },
      read: () => undefined,
      remove: () => {},
    };
    expect(() =>
      createDurableUploadPipeline({ store, pipeline: fakePipeline().pipeline }).recover(),
    ).not.toThrow();
  });

  // The pump runs inside every upload's COMPLETION handler — including a LIVE `enqueue()`, whose promise the
  // client awaits to decide whether the report was delivered. A store that throws there must not turn a
  // successful upload into a rejected enqueue.
  it('keeps a live enqueue’s result intact when the completion pump’s store throws', async () => {
    const boom = new Error('database closed');
    const store: BundleStore = {
      put: () => {},
      list: () => {
        throw boom;
      },
      read: () => undefined,
      remove: () => {},
    };
    const onError = vi.fn();
    const durable = createDurableUploadPipeline({
      store,
      pipeline: fakePipeline().pipeline,
      onError,
    });

    await expect(durable.enqueue(bundle())).resolves.toEqual({ ok: true });
    expect(onError).toHaveBeenCalledWith(boom);
  });

  // The pump runs inside an upload's COMPLETION handler, so a store that starts throwing after launch
  // would surface as an unhandled rejection rather than an error report.
  it('reports a store that starts throwing between the recover pass and the pump', async () => {
    const map = new Map<string, Uint8Array>();
    map.set(...staged('first', 'first', 'inc-1'));
    map.set(...staged('second', 'second', 'inc-2'));
    const boom = new Error('database closed');
    let listCalls = 0;
    const store: BundleStore = {
      put: (id, bytes) => {
        map.set(id, bytes);
      },
      list: () => {
        listCalls += 1;
        if (listCalls > 1) throw boom; // the recover pass reads fine; the pump does not
        return [...map.keys()];
      },
      read: (id) => map.get(id),
      remove: (id) => {
        map.delete(id);
      },
    };
    const onError = vi.fn();
    const unhandled = vi.fn();
    const host = globalThis as unknown as {
      process: { on(e: string, f: () => void): void; off(e: string, f: () => void): void };
      setTimeout(f: () => void, ms: number): unknown;
    };
    host.process.on('unhandledRejection', unhandled);
    try {
      createDurableUploadPipeline({ store, pipeline: fakePipeline().pipeline, onError }).recover();
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(boom));
      await new Promise((resolve) => host.setTimeout(() => resolve(undefined), 10));
    } finally {
      host.process.off('unhandledRejection', unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
  });

  // Retention is a global bound on the pending store, so a narrowed pass must still apply it to every
  // staged blob — otherwise a caller that only ever runs selective passes would never evict anything.
  it('applies the retention bounds to every staged blob, not just the selected ones', async () => {
    const { store, map } = memStore();
    map.set('old', serializeBundle(bundle({ request: request('old') }), 1000));
    map.set('new', serializeBundle(bundle({ request: request('new') }), 9000));
    const { pipeline, enqueue, drop } = fakePipeline();

    createDurableUploadPipeline({
      store,
      pipeline,
      now: () => 9500,
      retention: { maxAgeMs: 2000 },
    }).recover({ select: (b) => b.request.summary === 'new' });

    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(drop).toHaveBeenCalledWith('retention_expired', 'issue');
    expect([...map.keys()]).toEqual([]); // 'old' evicted, 'new' delivered
  });
});

describe('createDurableUploadPipeline — draining a burst the pipeline refused', () => {
  /** A pipeline that admits `capacity` uploads at once and REFUSES the rest, like the real one. */
  function boundedPipeline(capacity: number) {
    const delivered: string[] = [];
    let inFlight = 0;
    const release: Array<() => void> = [];
    const pipeline: UploadPipeline = {
      enqueue: (b) => {
        if (inFlight >= capacity) {
          // The real pipeline's `queue_overflow`: a NON-permanent failure, so the durable copy stays.
          return Promise.resolve({
            ok: false,
            error: new BugseeError('upload queue overflow', QUEUE_OVERFLOW_CODE),
          });
        }
        inFlight += 1;
        return new Promise<UploadResult>((resolve) => {
          release.push(() => {
            inFlight -= 1;
            delivered.push(b.request.summary);
            resolve({ ok: true });
          });
        });
      },
      flush: async () => true,
      drop: () => {},
    };
    return { pipeline, delivered, release };
  }

  it('uploads every bundle of a burst as capacity frees, instead of waiting for the next launch', async () => {
    const { store, map } = memStore();
    const { pipeline, delivered, release } = boundedPipeline(2);
    const durable = createDurableUploadPipeline({ pipeline, store });

    const results = ['a', 'b', 'c', 'd', 'e'].map((name) =>
      durable.enqueue(bundle({ request: request(name) })),
    );
    // Only two were admitted; the other three were refused and are staged on disk.
    expect(map.size).toBe(5);

    // Let the in-flight uploads finish, one completion at a time. Each frees a slot, and each
    // completion pumps the next staged bundle.
    for (let i = 0; i < 20 && release.length > 0; i += 1) {
      release.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.all(results);
    // give the completion-driven pump its microtasks
    for (let i = 0; i < 20 && release.length > 0; i += 1) {
      release.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(delivered.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(map.size).toBe(0); // every durable copy dropped once delivered
  });

  it('suspend() forwards to the wrapped pipeline and keeps the pump from handing over the next staged bundle', async () => {
    const { store, map } = memStore();
    // One slot, held by the first upload until suspend() ends it; anything else is refused for capacity.
    let endInFlight: ((r: UploadResult) => void) | undefined;
    const enqueue = vi.fn<UploadPipeline['enqueue']>(() =>
      endInFlight === undefined
        ? new Promise<UploadResult>((resolve) => {
            endInFlight = resolve;
          })
        : Promise.resolve({
            ok: false,
            error: new BugseeError('upload queue overflow', QUEUE_OVERFLOW_CODE),
          }),
    );
    const suspend = vi.fn(() => {
      // The wrapped pipeline's suspend ends its in-flight operation as a retryable failure.
      endInFlight?.({ ok: false, error: new BugseeError('aborted', 0) });
    });
    const durable = createDurableUploadPipeline({
      pipeline: { enqueue, flush: async () => true, drop: () => {}, suspend },
      store,
    });
    const first = durable.enqueue(bundle({ request: request('a') }));
    const second = durable.enqueue(bundle({ request: request('b') }));
    expect((await second).ok).toBe(false); // refused for capacity: staged, waiting for the pump

    durable.suspend();

    const settled = await first;
    for (let i = 0; i < 10; i += 1) await Promise.resolve(); // give a (wrong) pump its microtasks
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(settled.retained).toBe(true); // the durable copy is kept for the next launch: no data loss
    expect(enqueue).toHaveBeenCalledTimes(2); // 'b' was NOT handed over again after the suspend
    expect(map.size).toBe(2); // both stay staged
  });

  it('stays suspended for a bundle enqueued afterwards: its completion pumps nothing', async () => {
    const { store, map } = memStore();
    const { pipeline, delivered, release } = boundedPipeline(1);
    const durable = createDurableUploadPipeline({ pipeline, store });
    durable.suspend(); // a wrapped pipeline without suspend()/resume() is tolerated
    const first = durable.enqueue(bundle({ request: request('a') }));
    void durable.enqueue(bundle({ request: request('b') })); // refused for capacity, staged
    release.shift()?.();
    await first;
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(release).toHaveLength(0); // 'b' was not handed over
    expect(delivered).toEqual(['a']);
    expect(map.size).toBe(1); // 'b' stays staged for the next launch
  });

  it('resume() lets the pump run again, and forwards to the wrapped pipeline', async () => {
    const { store, map } = memStore();
    const { pipeline, delivered, release } = boundedPipeline(1);
    const resume = vi.fn();
    const durable = createDurableUploadPipeline({ pipeline: { ...pipeline, resume }, store });
    durable.suspend();
    durable.resume();
    expect(resume).toHaveBeenCalledTimes(1);
    const first = durable.enqueue(bundle({ request: request('a') }));
    void durable.enqueue(bundle({ request: request('b') })); // refused for capacity, staged
    release.shift()?.();
    await first;
    for (let i = 0; i < 10 && release.length === 0; i += 1) await Promise.resolve();
    release.shift()?.();
    for (let i = 0; i < 10 && map.size > 0; i += 1) await Promise.resolve();
    expect(delivered).toEqual(['a', 'b']);
    expect(map.size).toBe(0);
  });

  it('stages a bundle that carries its ORIGINAL firstSeenMs (one moved by recovery) under that stamp, not now', () => {
    // Re-stamping a moved bundle as "staged now" let an undeliverable one hop subtree to subtree and never reach
    // the TTL. A bundle without the field is stamped now, exactly as before.
    const { store, map } = memStore();
    const durable = createDurableUploadPipeline({
      pipeline: fakePipeline({ ok: false }).pipeline,
      store,
      now: () => 9_000,
      newId: (() => {
        let n = 0;
        return () => {
          n += 1;
          return `id-${n}`;
        };
      })(),
    });
    void durable.enqueue({ ...bundle(), firstSeenMs: 1_234 } as IdentifiedBundle);
    void durable.enqueue(bundle());
    expect(deserializeBundleFrame(map.get('id-1') as Uint8Array).firstSeenMs).toBe(1_234);
    expect(deserializeBundleFrame(map.get('id-2') as Uint8Array).firstSeenMs).toBe(9_000);
  });

  it('resume() hands over a bundle refused for capacity whose slot freed DURING the suspension', async () => {
    const { store, map } = memStore();
    const { pipeline, delivered, release } = boundedPipeline(1);
    const durable = createDurableUploadPipeline({ pipeline, store });
    const first = durable.enqueue(bundle({ request: request('a') }));
    void durable.enqueue(bundle({ request: request('b') })); // refused for capacity, staged
    durable.suspend();
    release.shift()?.(); // the slot frees while suspended: the pump stays off
    await first;
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(release).toHaveLength(0);
    durable.resume(); // live again: the staged, never-attempted bundle goes out now
    expect(release).toHaveLength(1);
    release.shift()?.();
    for (let i = 0; i < 10 && map.size > 0; i += 1) await Promise.resolve();
    expect(delivered).toEqual(['a', 'b']);
    expect(map.size).toBe(0);
  });

  it('resume() on a queue that was NOT suspended hands nothing over (launch() calls it before recovery runs)', () => {
    // Every launch() resumes. A pump there handed a staged blob of an injected store over BEFORE the launch's
    // selective, marker-reconciled recovery — which then uploaded the same incident a second time.
    const { store } = memStore();
    store.put('staged', serializeBundle(bundle({ request: request('staged') }), Date.now()));
    const { pipeline, enqueue } = fakePipeline();
    const durable = createDurableUploadPipeline({ pipeline, store });
    durable.resume();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('resume() without a wrapped resume() is tolerated', () => {
    const { store } = memStore();
    const { pipeline } = boundedPipeline(1);
    const durable = createDurableUploadPipeline({ pipeline, store });
    expect(() => durable.resume()).not.toThrow();
  });

  it('end to end over the real pipeline: suspend clears the back-off timer and the bundle stays staged', async () => {
    const { store, map } = memStore();
    const live = new Set<unknown>();
    let next = 0;
    const timers = {
      setTimeout: (_cb: () => void, _ms: number): unknown => {
        next += 1;
        live.add(next);
        return next;
      },
      clearTimeout: (handle: unknown): void => {
        live.delete(handle);
      },
    };
    const put = vi.fn(async () => ({ ok: false as const, status: 503, retryable: true }));
    const real = createUploadPipeline({
      api: {
        sessionId: 's',
        ensureSession: async () => 't' as AccessToken,
        createIssue: async () => ({
          endpoint: 'https://put',
          issueId: 'i' as IssueId,
          recordingId: 'r' as RecordingId,
        }),
        renewUpload: async () => ({
          endpoint: 'https://put',
          issueId: 'i' as IssueId,
          recordingId: 'r' as RecordingId,
        }),
        invalidateSession: () => {},
        notify: async () => ({ outcome: 'sent' as const }),
      },
      uploader: { putBundle: put },
      sha256: async () => 'x',
      computeDelay: () => 10_000,
      timers,
    });
    const durable = createDurableUploadPipeline({ pipeline: real, store });
    const result = durable.enqueue(bundle());
    for (let i = 0; i < 50 && live.size === 0; i += 1) await Promise.resolve();
    expect(live.size).toBe(1); // sleeping in its retry back-off

    durable.suspend();

    const settled = await result;
    expect(live.size).toBe(0);
    expect(settled.ok).toBe(false);
    expect(settled.retained).toBe(true);
    expect(put).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(1); // the staged bundle is still on disk for the next launch
  });

  it('purges an unparseable staged blob instead of letting it wedge the pump', async () => {
    // A corrupt leftover must not be handed to the pipeline, and must not be re-read on every
    // completion for the rest of the process either.
    const { store, map } = memStore();
    const { pipeline, release } = boundedPipeline(1);
    const onError = vi.fn();
    const durable = createDurableUploadPipeline({ pipeline, store, onError });

    map.set('corrupt', new Uint8Array([0xff, 0xfe, 0xfd])); // not a serialized frame
    const first = durable.enqueue(bundle({ request: request('good') }));
    release.shift()?.();
    await first;
    await Promise.resolve();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(map.has('corrupt')).toBe(false);
  });

  it('skips a staged id that vanishes between list() and read()', async () => {
    const { store, map } = memStore();
    const { pipeline, release } = boundedPipeline(1);
    // `list` announces an id the store no longer holds — the race the pump has to tolerate.
    const racy = { ...store, list: () => [...map.keys(), 'vanished'] };
    const durable = createDurableUploadPipeline({ pipeline, store: racy });

    const first = durable.enqueue(bundle({ request: request('good') }));
    release.shift()?.();
    await expect(first).resolves.toMatchObject({ ok: true });
  });

  it('does not re-attempt anything while the pipeline is still full', async () => {
    // A capacity refusal frees nothing, so it must not trigger another attempt. If it did, the
    // refused bundle would be handed back immediately, refused again, and so on — a spin that lasts
    // exactly as long as the pipeline stays busy.
    const { store } = memStore();
    const { pipeline, release } = boundedPipeline(1);
    const enqueue = vi.fn(pipeline.enqueue);
    const durable = createDurableUploadPipeline({
      pipeline: { enqueue, flush: async () => true, drop: () => {} },
      store,
    });

    void durable.enqueue(bundle({ request: request('held') })); // admitted, never released
    await Promise.resolve();
    for (const name of ['x', 'y', 'z']) {
      await durable.enqueue(bundle({ request: request(name) })); // each refused for capacity
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(enqueue).toHaveBeenCalledTimes(4); // the four calls made, and not one more
    expect(release).toHaveLength(1);
  });

  it('attempts each staged bundle at most once per process, so a failing upload cannot spin', async () => {
    const { store, map } = memStore();
    const enqueue = vi.fn(
      async (): Promise<UploadResult> => ({ ok: false, error: new BugseeError('5xx', 503) }),
    );
    const durable = createDurableUploadPipeline({
      pipeline: { enqueue, flush: async () => true, drop: () => {} },
      store,
    });
    await durable.enqueue(bundle());
    await Promise.resolve();
    await Promise.resolve();
    // One attempt, and the bundle is still staged for the next launch — not retried in a hot loop.
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(1);
  });
});

// Round 24 (item 7): the client holds the process for the wrapped pipeline's back-offs while a flush / stop caller awaits.
describe('createDurableUploadPipeline — hold', () => {
  it('forwards hold to the wrapped pipeline, and its release', () => {
    const { store } = memStore();
    const { pipeline } = fakePipeline();
    const release = vi.fn();
    const hold = vi.fn(() => release);
    const durable = createDurableUploadPipeline({ store, pipeline: { ...pipeline, hold } });
    const released = durable.hold?.();
    expect(hold).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    released?.();
    expect(release).toHaveBeenCalledTimes(1);
  });

  // Round 25 (item 1): the wrapped pipeline lets a bundle's back-offs go only once THIS queue holds it (the next launch redelivers it).
  it('a bundle staged synchronously is handed over as persisted, with its own hint kept', async () => {
    const { store } = memStore();
    const { pipeline, enqueue } = fakePipeline();
    const durable = createDurableUploadPipeline({ store, pipeline });
    await durable.enqueue(bundle(), { category: 'performance' });
    expect(enqueue.mock.calls[0]?.[1]).toEqual({ category: 'performance', persisted: true });
  });

  it('a bundle whose staging THREW is handed over as NOT persisted (it exists only in memory)', async () => {
    const { store } = memStore();
    store.put = () => {
      throw new Error('disk full');
    };
    const { pipeline, enqueue } = fakePipeline();
    const durable = createDurableUploadPipeline({ store, pipeline, onError: () => {} });
    await durable.enqueue(bundle());
    expect(enqueue.mock.calls[0]?.[1]).toEqual({ persisted: false });
  });

  for (const [label, put, expected] of [
    ['lands', () => Promise.resolve(), true],
    ['fails', () => Promise.reject(new Error('io')), false],
  ] as const) {
    it(`a bundle staged asynchronously is handed over with the write’s verdict (${label} ⇒ ${expected})`, async () => {
      const { store } = memStore();
      store.put = put;
      const { pipeline, enqueue } = fakePipeline();
      const durable = createDurableUploadPipeline({ store, pipeline, onError: () => {} });
      await durable.enqueue(bundle());
      const persisted = enqueue.mock.calls[0]?.[1]?.persisted;
      expect(typeof (persisted as PromiseLike<boolean>).then).toBe('function');
      expect(await persisted).toBe(expected);
    });
  }

  it('a bundle replayed from the queue (recover, pump) is persisted: it is read back from the store', async () => {
    const { store, map } = memStore();
    map.set('old-1', serializeBundle(bundle(), Date.now()));
    const { pipeline, enqueue } = fakePipeline({ ok: false, error: new BugseeError('down', 503) });
    const durable = createDurableUploadPipeline({ store, pipeline });
    durable.recover();
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue.mock.calls[0]?.[1]).toEqual({ persisted: true });
    // the pump: a live enqueue completes and hands the next staged blob over — read back, so persisted too
    map.set('old-2', serializeBundle(bundle(), Date.now()));
    await durable.enqueue(bundle());
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(3));
    expect(enqueue.mock.calls[2]?.[1]).toEqual({ persisted: true });
  });

  it('a wrapped pipeline without hold gives a no-op release', () => {
    const { store } = memStore();
    const { pipeline } = fakePipeline();
    const durable = createDurableUploadPipeline({ store, pipeline });
    const released = durable.hold?.();
    expect(typeof released).toBe('function');
    expect(released?.()).toBeUndefined();
  });
});
