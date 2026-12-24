import type { EnvironmentEnvelope, FileType } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import type { BundleAssemblyContext } from './bundle-assembler';
import type { FrozenPart, PartMeta } from './chunk-backend';
import type { CaptureSnapshot, StoredEntry } from './contracts';
import {
  type CrashpadSessionMarker,
  type HarvestedDump,
  type HarvestedDumps,
  type NativeCrashSource,
  nativeCrashKey,
  recoverNativeCrashes,
} from './native-crash-recovery';
import type { Bundle } from './transport';

const env: EnvironmentEnvelope = {
  platform: { type: 'electron-main', version: '30' },
  runtime: { type: 'electron-main', version: '' },
  sdk: { version: '1.0.0', type: 'javascript' },
};

const baseContext = (): Omit<BundleAssemblyContext, 'attributes' | 'userIdentifier'> => ({
  appToken: 'tok_123',
  environment: env,
  clock: { wallNow: () => 1_700_000_000_000, monotonicNow: () => 0 },
  fileName: () => 'fixed.bundle.zip',
});

const marker = (over: Partial<CrashpadSessionMarker> = {}): CrashpadSessionMarker => ({
  generation: 42,
  sessionId: 'sess-dead',
  dumpDir: '/crashpad/db',
  attributes: {},
  userIdentifier: null,
  ...over,
});

/** A stored record whose `serialized` carries a real `{timestamp, data}` envelope (base entry codec). */
function stored(type: FileType, data: unknown): StoredEntry {
  return { type, timestamp: 5, serialized: JSON.stringify({ timestamp: 5, data }) } as StoredEntry;
}

/** A fake chunk backend that records snapshot() calls and drains a fixed grouped record set. */
function fakeBackend(grouped: Map<FileType, StoredEntry[]> = new Map()) {
  const snapshotCalls: FrozenPart[][] = [];
  const releases = { count: 0 };
  const parts: PartMeta[] = [
    { generation: 0, number: 0, start: 0, end: 1, byteSize: 1 } as PartMeta,
  ];
  return {
    snapshotCalls,
    releases,
    backend: {
      listParts: (_gen: number): PartMeta[] => parts,
      snapshot(frozen: readonly FrozenPart[]): CaptureSnapshot {
        snapshotCalls.push([...frozen]);
        let released = false;
        return {
          drainAll: () => Promise.resolve(grouped),
          stream: async function* () {
            for (const records of grouped.values()) {
              yield* records;
            }
          },
          release() {
            released = true;
            releases.count += 1;
          },
          get released() {
            return released;
          },
        } as unknown as CaptureSnapshot;
      },
    },
  };
}

/** A fake native-crash source over a fixed dump list, recording claims. */
function fakeSource(dumps: HarvestedDumps): NativeCrashSource & { claims: string[] } {
  const claims: string[] = [];
  return {
    claims,
    harvest: () => dumps,
    claim(_m: CrashpadSessionMarker, name: string) {
      claims.push(name);
    },
  };
}

/** A fake upload pipeline recording every enqueued bundle; `ok` toggles delivery success. */
function fakePipeline(ok = true, permanent?: boolean) {
  const enqueued: Bundle[] = [];
  return {
    enqueued,
    pipeline: {
      enqueue: vi.fn((bundle: Bundle) => {
        enqueued.push(bundle);
        return Promise.resolve(permanent === undefined ? { ok } : { ok, permanent });
      }),
    },
  };
}

function unzip(body: Uint8Array) {
  const files = unzipSync(body);
  const text = (name: string): string => strFromU8(files[name] as Uint8Array);
  return {
    names: Object.keys(files),
    request: JSON.parse(text('request.json')),
    manifest: JSON.parse(text('manifest.json')),
    text,
    bytes: (name: string): Uint8Array => files[name] as Uint8Array,
  };
}

const dump = (name: string, ...bytes: number[]): HarvestedDump => ({
  name,
  data: new Uint8Array(bytes),
});

/** A harvest that could not read every dump: the readable ones plus the `incomplete` flag. */
const incompleteHarvest = (dumps: HarvestedDump[]): HarvestedDumps =>
  Object.assign([...dumps], { incomplete: true });

describe('recoverNativeCrashes', () => {
  it('processes the readable dumps of an INCOMPLETE harvest (claimed) but keeps the marker: complete false', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource(incompleteHarvest([dump('a.dmp', 1)]));
    const { pipeline, enqueued } = fakePipeline();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 1, settled: 1, complete: false });
    expect(enqueued).toHaveLength(1);
    expect(source.claims).toEqual(['a.dmp']);
  });

  it('an incomplete harvest with NO readable dump is still incomplete (never drained, marker kept)', async () => {
    const { backend, snapshotCalls } = fakeBackend();
    const source = fakeSource(incompleteHarvest([]));
    const { pipeline, enqueued } = fakePipeline();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 0, settled: 0, complete: false });
    expect(snapshotCalls).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it('a harvest WITHHOLDING a dump that is still being written keeps the marker (complete false), still processing the others', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource(Object.assign([dump('a.dmp', 1)], { withheld: ['w.dmp'] }));
    const { pipeline } = fakePipeline();
    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });
    expect(result).toEqual({ harvested: 1, settled: 1, complete: false });
    expect(source.claims).toEqual(['a.dmp']);
  });

  it('withheld-only (no readable dump) is incomplete too, and never drains', async () => {
    const { backend, snapshotCalls } = fakeBackend();
    const source = fakeSource(Object.assign([], { withheld: ['w.dmp'] }));
    const { pipeline } = fakePipeline();
    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });
    expect(result).toEqual({ harvested: 0, settled: 0, complete: false });
    expect(snapshotCalls).toHaveLength(0);
  });

  it('an empty withheld list does not make the harvest incomplete', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource(Object.assign([dump('a.dmp', 1)], { withheld: [] as string[] }));
    const { pipeline } = fakePipeline();
    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });
    expect(result).toEqual({ harvested: 1, settled: 1, complete: true });
  });

  it('an explicit incomplete:false harvest is complete', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource(Object.assign([dump('a.dmp', 1)], { incomplete: false }));
    const { pipeline } = fakePipeline();
    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });
    expect(result).toEqual({ harvested: 1, settled: 1, complete: true });
  });

  it('synthesizes a crash bundle per harvested dump: native crash.json + the .dmp attachment + drained capture', async () => {
    const grouped = new Map<FileType, StoredEntry[]>([
      ['log', [stored('log', { m: 'before-crash' })]],
    ]);
    const { backend } = fakeBackend(grouped);
    const source = fakeSource([dump('main.dmp', 1, 2, 3)]);
    const { pipeline, enqueued } = fakePipeline();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
      generateId: () => 'nc-1',
    });

    expect(result).toEqual({ harvested: 1, settled: 1, complete: true });
    expect(enqueued).toHaveLength(1);
    const out = unzip((enqueued[0] as Bundle).body as Uint8Array);
    // request.json is a native crash.
    expect(out.request.type).toBe('crash');
    expect(out.request.severity).toBe(5); // blocker
    // crash.json is the NATIVE shape referencing the attached dump, carrying the provenance the assembler
    // stamps. This path is the reason provenance matters most: the incident is SYNTHESIZED at
    // the next launch from a harvested dump, so nothing about the crashed process is around to identify it
    // — and `source_platform` here is the recovered session's own environment, not the recovering one's.
    expect(JSON.parse(out.text('crash.json'))).toEqual({
      exception_type: 'native',
      ndkCrash: true,
      minidumpFile: 'main.dmp',
      source_sdk: 'javascript',
      source_platform: 'electron-main',
    });
    // The .dmp rides as a verbatim attachment.
    expect(Array.from(out.bytes('main.dmp'))).toEqual([1, 2, 3]);
    // The crashed session's preserved capture is stitched in.
    expect(JSON.parse(out.text('logs.json'))).toEqual([{ m: 'before-crash' }]);
    // Delivered dump is claimed so it is never re-uploaded.
    expect(source.claims).toEqual(['main.dmp']);
  });

  it('a torn record in the crashed generation costs only itself: the bundle still ships, the claim is made, onError hears of it', async () => {
    const grouped = new Map<FileType, StoredEntry[]>([
      [
        'log',
        [
          {
            type: 'log',
            timestamp: 1,
            serialized: JSON.stringify({ timestamp: 1, data: { m: 'ok' } }),
          },
          { type: 'log', timestamp: 2, serialized: 'NOT-JSON' },
        ] as StoredEntry[],
      ],
    ]);
    const { backend } = fakeBackend(grouped);
    const source = fakeSource([dump('main.dmp', 1)]);
    const { pipeline, enqueued } = fakePipeline();
    const onError = vi.fn();
    const result = await recoverNativeCrashes({
      backend,
      marker: marker({ generation: 7 }),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
      onError,
    });
    expect(result).toEqual({ harvested: 1, settled: 1, complete: true });
    expect(enqueued).toHaveLength(1);
    expect(source.claims).toEqual(['main.dmp']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('streams the crashed generation through one snapshot per dump, each released', async () => {
    const { backend, snapshotCalls, releases } = fakeBackend();
    const source = fakeSource([dump('a.dmp', 1), dump('b.dmp', 2)]);
    const { pipeline, enqueued } = fakePipeline();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker({ generation: 7 }),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 2, settled: 2, complete: true });
    expect(enqueued).toHaveLength(2);
    // One snapshot per dump (nothing is held between them), each over generation 7's parts and each released.
    expect(snapshotCalls).toHaveLength(2);
    expect(snapshotCalls.map((call) => call[0]?.ref)).toEqual([
      { generation: 7, number: 0 },
      { generation: 7, number: 0 },
    ]);
    expect(releases.count).toBe(2);
    expect(source.claims).toEqual(['a.dmp', 'b.dmp']);
  });

  it('does nothing (no drain, no enqueue) when the session harvested no dumps — but is complete (clearable)', async () => {
    const { backend, snapshotCalls } = fakeBackend();
    const source = fakeSource([]);
    const { pipeline, enqueued } = fakePipeline();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 0, settled: 0, complete: true });
    expect(snapshotCalls).toHaveLength(0); // never drained
    expect(enqueued).toHaveLength(0);
  });

  it('leaves an undelivered dump unclaimed and reports incomplete (marker kept for retry)', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource([dump('main.dmp', 9)]);
    const { pipeline } = fakePipeline(false); // enqueue returns !ok

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 1, settled: 0, complete: false });
    expect(source.claims).toEqual([]); // not claimed → re-harvestable next launch
  });

  it('CLAIMS a permanently-refused dump and reports complete — the fourth leg, unified', async () => {
    // This leg used to gate on `result.ok` alone while the other three used `isUploadSettled`. A
    // collector that REFUSES a synthesized native-crash bundle (400/404/…) therefore left the dump
    // unclaimed → complete stayed false → recover-instances kept the crashpad marker, set
    // `nativePending`, and never reclaimed the subtree → the SAME dump was re-harvested,
    // re-synthesized with a FRESH request id, and re-uploaded on EVERY launch, forever. There is no
    // retention TTL that fixes it: each launch mints a new incident.
    const { backend } = fakeBackend();
    const source = fakeSource([dump('main.dmp', 9)]);
    const { pipeline, enqueued } = fakePipeline(false, true); // refused, permanently

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 1, settled: 1, complete: true });
    expect(source.claims).toEqual(['main.dmp']); // refused for good → never offered again
    expect(enqueued).toHaveLength(1); // and it was attempted exactly once
  });

  it('does NOT claim a dump whose failure is retryable, even when `permanent` is present-but-false', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource([dump('main.dmp', 9)]);
    const { pipeline } = fakePipeline(false, false); // a 5xx / offline failure

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 1, settled: 0, complete: false });
    expect(source.claims).toEqual([]);
  });

  it('mixes settled and unsettled dumps in one session: only the settled one is claimed', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource([dump('a.dmp', 1), dump('b.dmp', 2)]);
    let n = 0;
    const pipeline = {
      enqueue: vi.fn(() => {
        n += 1;
        // a.dmp is permanently refused (settled); b.dmp hits a 5xx (retryable).
        return Promise.resolve(n === 1 ? { ok: false, permanent: true } : { ok: false });
      }),
    };

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 2, settled: 1, complete: false });
    expect(source.claims).toEqual(['a.dmp']); // …and b.dmp stays for the next launch
  });

  it("stamps the marker's snapshot attributes + user identifier onto the recovered bundle", async () => {
    const { backend } = fakeBackend();
    const source = fakeSource([dump('main.dmp', 1)]);
    const { pipeline, enqueued } = fakePipeline();

    await recoverNativeCrashes({
      backend,
      marker: marker({ attributes: { build: '30.1' }, userIdentifier: 'user@x.io' }),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    const out = unzip((enqueued[0] as Bundle).body as Uint8Array);
    expect(out.manifest.attrs).toEqual({ build: '30.1' });
    expect(out.request.email).toBe('user@x.io'); // user identifier → request.json email
  });

  it('routes a harvest failure to onError, enqueues nothing, and reports incomplete (marker kept)', async () => {
    const { backend, snapshotCalls } = fakeBackend();
    const boom = new Error('harvest boom');
    const source: NativeCrashSource = {
      harvest: () => {
        throw boom;
      },
      claim: () => {},
    };
    const { pipeline, enqueued } = fakePipeline();
    const onError = vi.fn();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
      onError,
    });

    expect(result).toEqual({ harvested: 0, settled: 0, complete: false });
    expect(onError).toHaveBeenCalledWith(boom);
    expect(snapshotCalls).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it('isolates a per-dump enqueue failure: the error routes to onError and the other dumps still upload', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource([dump('bad.dmp', 1), dump('good.dmp', 2)]);
    const enqueued: Bundle[] = [];
    const boom = new Error('enqueue boom');
    const pipeline = {
      enqueue: vi.fn((bundle: Bundle) => {
        if (
          JSON.parse(strFromU8(unzipSync(bundle.body as Uint8Array)['crash.json'] as Uint8Array))
            .minidumpFile === 'bad.dmp'
        ) {
          throw boom;
        }
        enqueued.push(bundle);
        return Promise.resolve({ ok: true });
      }),
    };
    const onError = vi.fn();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
      onError,
    });

    expect(onError).toHaveBeenCalledWith(boom);
    expect(result).toEqual({ harvested: 2, settled: 1, complete: false });
    expect(source.claims).toEqual(['good.dmp']); // only the delivered one
  });

  it('swallows a per-dump failure with the default (no-op) onError — never throws into launch', async () => {
    const { backend } = fakeBackend();
    const source = fakeSource([dump('main.dmp', 1)]);
    const pipeline = {
      enqueue: vi.fn(() => {
        throw new Error('enqueue boom');
      }),
    };

    // No onError supplied → the default no-op absorbs the failure; the call resolves, does not reject.
    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 1, settled: 0, complete: false });
    expect(source.claims).toEqual([]);
  });

  it('awaits a promise-returning harvest seam (async Crashpad-dir read)', async () => {
    const { backend } = fakeBackend();
    const source: NativeCrashSource & { claims: string[] } = {
      claims: [],
      harvest: () => Promise.resolve([dump('main.dmp', 1)]),
      claim(_m, name) {
        (source.claims as string[]).push(name);
      },
    };
    const { pipeline, enqueued } = fakePipeline();

    const result = await recoverNativeCrashes({
      backend,
      marker: marker(),
      source,
      context: baseContext,
      uploadPipeline: pipeline,
    });

    expect(result).toEqual({ harvested: 1, settled: 1, complete: true });
    expect(enqueued).toHaveLength(1);
    expect(source.claims).toEqual(['main.dmp']);
  });
});

describe('recoverNativeCrashes — idempotency key (#715)', () => {
  const keyOf = (bundle: Bundle | undefined): string | undefined =>
    unzip((bundle as Bundle).body as Uint8Array).request.idempotency_key;

  const run = async (m: CrashpadSessionMarker, names: string[], generateId?: () => string) => {
    const { backend } = fakeBackend();
    const { pipeline, enqueued } = fakePipeline();
    await recoverNativeCrashes({
      backend,
      marker: m,
      source: fakeSource(names.map((n) => dump(n, 1))),
      context: baseContext,
      uploadPipeline: pipeline,
      ...(generateId !== undefined ? { generateId } : {}),
    });
    return enqueued;
  };

  it('stamps a spec-valid key on request.json and on the bundle request', async () => {
    const [bundle] = await run(marker(), ['0f8fad5b-d9cb-469f-a165-70867728950e.dmp']);
    const key = keyOf(bundle);
    expect(key).toMatch(/^nc-[0-9a-f]{40}$/);
    expect((bundle as Bundle).request.idempotency_key).toBe(key);
  });

  it('re-running the recovery of the same native crash sends the SAME key, whatever fresh report id is minted', async () => {
    const name = '0f8fad5b-d9cb-469f-a165-70867728950e.dmp';
    const first = await run(marker(), [name], () => 'id-first');
    const second = await run(marker(), [name], () => 'id-second');
    expect(keyOf(first[0])).toBeDefined();
    expect(keyOf(second[0])).toBe(keyOf(first[0]));
  });

  it('pins the exact key for a known dump name (an SDK upgrade must not re-key a pending crash)', async () => {
    const [bundle] = await run(marker(), ['0f8fad5b-d9cb-469f-a165-70867728950e.dmp']);
    expect(keyOf(bundle)).toBe('nc-dd35a2425d8d81013da90e15e844d9e854a8214d');
  });

  it('exports the ONE derivation (#731): a live report that holds the dump keys itself with exactly the recovery key', async () => {
    const name = '0f8fad5b-d9cb-469f-a165-70867728950e.dmp';
    expect(await nativeCrashKey(name)).toBe('nc-dd35a2425d8d81013da90e15e844d9e854a8214d');
    const [bundle] = await run(marker(), [name]);
    expect(await nativeCrashKey(name)).toBe(keyOf(bundle));
  });

  it('different dumps of one session get different keys', async () => {
    const out = await run(marker(), ['a.dmp', 'b.dmp']);
    expect(keyOf(out[0])).not.toBe(keyOf(out[1]));
  });

  it("the same dump harvested under another dead sibling's marker gets the SAME key (one crash, one issue)", async () => {
    const a = await run(marker({ sessionId: 's1' }), ['x.dmp']);
    const b = await run(marker({ sessionId: 's2' }), ['x.dmp']);
    expect(keyOf(a[0])).toBeDefined();
    expect(keyOf(b[0])).toBe(keyOf(a[0]));
  });

  it('is not the generated report id (that one is fresh per attempt)', async () => {
    const [bundle] = await run(marker(), ['x.dmp'], () => 'nc-1');
    expect(keyOf(bundle)).not.toBe('nc-1');
  });

  it('omits the key (never invents a colliding one) when no digest is available, and still uploads', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    try {
      const out = await run(marker(), ['x.dmp']);
      expect(out).toHaveLength(1);
      expect(keyOf(out[0])).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(globalThis, 'crypto', original);
    }
  });
});

describe('recoverNativeCrashes — windows of the crashed session', () => {
  it('freezes each part with the lane the crashed run persisted for it', async () => {
    const fake = fakeBackend();
    const lanes: PartMeta[] = [
      { generation: 0, number: 0, start: 0, end: 1, byteSize: 1, lane: 'w1' },
      { generation: 0, number: 1, start: 0, end: 1, byteSize: 1 },
    ];
    const backend = { ...fake.backend, listParts: (): PartMeta[] => lanes };
    const { pipeline } = fakePipeline();
    await recoverNativeCrashes({
      backend,
      marker: marker(),
      source: fakeSource([dump('main.dmp', 1)]),
      context: baseContext,
      uploadPipeline: pipeline,
      generateId: () => 'nc-1',
    });
    expect((fake.snapshotCalls[0] ?? []).map((part) => part.lane)).toEqual(['w1', undefined]);
  });
});
