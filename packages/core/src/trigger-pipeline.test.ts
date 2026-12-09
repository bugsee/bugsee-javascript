import { createDeferred } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryBody } from './bundle-body';
import { BugseeError } from './errors';
import { createReportingRequest, type ReportingRequest } from './reporting';
import type { Bundle, UploadPipeline, UploadResult } from './transport';
import { createTriggerPipeline } from './trigger-pipeline';

const bundle = (name = 'b.bundle.zip'): Bundle => ({
  request: {
    type: 'error',
    summary: 's',
    severity: 3,
    source: { type: 'crash', mechanism: 'uncaught' },
    created_on: 'x',
    environment: {
      platform: { type: 'web', version: '1' },
      runtime: { type: 'web', version: '' },
      sdk: { version: '0', type: 'javascript' },
    },
  },
  body: new Uint8Array([1]),
  fileName: name,
});

const request = (id: string): ReportingRequest =>
  createReportingRequest({ source: { type: 'code_upload' }, id });

/** A bundle whose request.summary carries the incident name, so assembly order is observable. */
const named = (summary: string): Bundle => {
  const b = bundle();
  return { ...b, request: { ...b.request, summary } };
};
/** A reporting request for one incident, named so it can be matched on the other side. */
const incident = (summary: string): ReportingRequest =>
  createReportingRequest({ source: { type: 'error' }, summary, id: summary });

function fakeUpload(): { uploadPipeline: UploadPipeline; enqueue: ReturnType<typeof vi.fn> } {
  const enqueue = vi.fn(async (): Promise<UploadResult> => ({ ok: true }));
  return {
    uploadPipeline: { enqueue, flush: async () => true, drop: () => {} },
    enqueue,
  };
}

describe('createTriggerPipeline', () => {
  it('assembles for the request and enqueues the bundle, returning the upload result', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const b = bundle();
    const assemble = vi.fn(async () => b);
    const req = request('boom');
    const result = await createTriggerPipeline({ assemble, uploadPipeline }).report(req);
    expect(assemble).toHaveBeenCalledWith(req);
    expect(enqueue).toHaveBeenCalledWith(b);
    expect(result).toEqual({ ok: true });
  });

  it('serializes a concurrent request behind the in-flight assembly', async () => {
    const { uploadPipeline } = fakeUpload();
    const d1 = createDeferred<Bundle>();
    const d2 = createDeferred<Bundle>();
    const assemble = vi
      .fn<(r: ReportingRequest) => Promise<Bundle>>()
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise);
    const pipeline = createTriggerPipeline({ assemble, uploadPipeline });

    const t1 = pipeline.report(request('one'));
    const t2 = pipeline.report(request('two'));
    expect(assemble).toHaveBeenCalledTimes(1); // second is queued, not yet assembling

    d1.resolve(bundle('one.zip'));
    await t1;
    await vi.waitFor(() => expect(assemble).toHaveBeenCalledTimes(2)); // second now assembling

    d2.resolve(bundle('two.zip'));
    expect((await t2).ok).toBe(true);
  });

  it('drops requests beyond the queue depth', async () => {
    const { uploadPipeline } = fakeUpload();
    const gate = createDeferred<Bundle>();
    const assemble = vi.fn(() => gate.promise); // first stays in-flight
    const pipeline = createTriggerPipeline({ assemble, uploadPipeline, maxQueueDepth: 2 });

    pipeline.report(request('1')); // in-flight
    pipeline.report(request('2')); // queued (depth 1)
    pipeline.report(request('3')); // queued (depth 2)
    const dropped = await pipeline.report(request('4')); // queue full -> dropped
    expect(dropped.ok).toBe(false);
    expect(dropped.error?.message).toMatch(/queue overflow/);

    gate.resolve(bundle());
  });

  it('accepts() answers whether a report submitted now would be taken: idle, queued, full, and drained again', async () => {
    const { uploadPipeline } = fakeUpload();
    const gate = createDeferred<Bundle>();
    const pipeline = createTriggerPipeline({
      assemble: vi.fn(() => gate.promise),
      uploadPipeline,
      maxQueueDepth: 2,
    });
    expect(pipeline.accepts?.()).toBe(true); // idle
    const first = pipeline.report(request('1')); // in-flight
    expect(pipeline.accepts?.()).toBe(true); // assembling, queue empty
    pipeline.report(request('2'));
    expect(pipeline.accepts?.()).toBe(true); // 1 of 2 queued
    pipeline.report(request('3'));
    expect(pipeline.accepts?.()).toBe(false); // full: the next would overflow
    gate.resolve(bundle());
    await first;
    await vi.waitFor(() => expect(pipeline.accepts?.()).toBe(true));
  });

  it('accepts() with no queue at all (depth 0): only while idle, exactly as report() takes it', async () => {
    const { uploadPipeline } = fakeUpload();
    const gate = createDeferred<Bundle>();
    const pipeline = createTriggerPipeline({
      assemble: vi.fn(() => gate.promise),
      uploadPipeline,
      maxQueueDepth: 0,
    });
    expect(pipeline.accepts?.()).toBe(true);
    const first = pipeline.report(request('1'));
    expect(pipeline.accepts?.()).toBe(false);
    expect((await pipeline.report(request('2'))).ok).toBe(false);
    gate.resolve(bundle());
    await first;
  });

  it('processes queued requests in FIFO order after the current one', async () => {
    const { uploadPipeline } = fakeUpload();
    const order: string[] = [];
    const gates = new Map<string, ReturnType<typeof createDeferred<Bundle>>>();
    const assemble = vi.fn((r: ReportingRequest) => {
      order.push(r.id);
      const d = createDeferred<Bundle>();
      gates.set(r.id, d);
      return d.promise;
    });
    const pipeline = createTriggerPipeline({ assemble, uploadPipeline });

    const t1 = pipeline.report(request('a'));
    pipeline.report(request('b'));
    pipeline.report(request('c'));
    expect(order).toEqual(['a']); // only the first is assembling

    gates.get('a')?.resolve(bundle());
    await t1;
    await vi.waitFor(() => expect(order).toEqual(['a', 'b']));
    gates.get('b')?.resolve(bundle());
    await vi.waitFor(() => expect(order).toEqual(['a', 'b', 'c']));
    gates.get('c')?.resolve(bundle());
  });

  it('returns a failed result when assembly throws, without stalling the queue', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const assemble = vi
      .fn<(r: ReportingRequest) => Promise<Bundle>>()
      .mockRejectedValueOnce(new Error('assembly boom'))
      .mockResolvedValueOnce(bundle('next.zip'));
    const pipeline = createTriggerPipeline({ assemble, uploadPipeline });

    const t1 = pipeline.report(request('fails'));
    const t2 = pipeline.report(request('ok'));
    const r1 = await t1;
    expect(r1.ok).toBe(false);
    expect(r1.error?.message).toMatch(/assembly failed/);
    expect((await t2).ok).toBe(true); // queue advanced despite the first failing
    expect(enqueue).toHaveBeenCalledTimes(1); // only the successful assembly reached enqueue
  });

  it('preserves a BugseeError thrown by assembly', async () => {
    const { uploadPipeline } = fakeUpload();
    const boom = new BugseeError('custom', 99);
    const assemble = vi.fn<(r: ReportingRequest) => Promise<Bundle>>().mockRejectedValueOnce(boom);
    const result = await createTriggerPipeline({ assemble, uploadPipeline }).report(request('x'));
    expect(result.error).toBe(boom);
  });

  it('starts a fresh assembly (not queued) once the queue has drained', async () => {
    const { uploadPipeline } = fakeUpload();
    const assemble = vi.fn(async () => bundle());
    const pipeline = createTriggerPipeline({ assemble, uploadPipeline });
    await pipeline.report(request('first'));
    await pipeline.report(request('second'));
    expect(assemble).toHaveBeenCalledTimes(2);
  });
});

describe('createTriggerPipeline — a burst of concurrent incidents', () => {
  it('reports every incident of a 20-wide burst, not just the first few', async () => {
    // Assembly is serialized because it DRAINS the capture exporter, and that is right — but the queue
    // behind it was bounded at 2, so a server failing 20 requests at once assembled one report, queued
    // two, and DROPPED the other seventeen before they ever became bundles. Nothing reached the
    // durable store, so nothing was recoverable either: seventeen incidents simply never existed.
    // The rate limiter (100 per 60s, applied before this) is the storm guard; this bound was a second,
    // far tighter one nobody chose.
    const enqueued: string[] = [];
    const uploadPipeline: UploadPipeline = {
      enqueue: async (b) => {
        enqueued.push(b.request.summary);
        await Promise.resolve();
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    };
    const pipeline = createTriggerPipeline({
      assemble: (r) => named(r.report.summary ?? '?'),
      uploadPipeline,
    });

    const names = Array.from({ length: 20 }, (_, i) => `incident-${i}`);
    const results = await Promise.all(names.map((name) => pipeline.report(incident(name))));

    expect(results.filter((r) => r.ok)).toHaveLength(20);
    expect(enqueued.sort()).toEqual(names.sort());
  });

  it('still refuses beyond an explicitly configured bound, and says so', async () => {
    // The bound remains available for a caller that wants one; it is the DEFAULT that was wrong.
    const uploadPipeline: UploadPipeline = {
      enqueue: () => new Promise(() => {}), // never settles: everything after the first one queues
      flush: async () => true,
      drop: () => {},
    };
    const pipeline = createTriggerPipeline({
      assemble: (r) => named(r.report.summary ?? '?'),
      uploadPipeline,
      maxQueueDepth: 1,
    });
    void pipeline.report(incident('a')); // in flight
    await Promise.resolve();
    void pipeline.report(incident('b')); // queued (depth 1)
    await Promise.resolve();
    const third = await pipeline.report(incident('c'));
    expect(third.ok).toBe(false);
    expect(third.error?.message).toMatch(/queue overflow/);
  });
});

describe('createTriggerPipeline — body ownership', () => {
  it('disposes an assembled body when the upload pipeline throws instead of resolving (nothing else owns it then)', async () => {
    const dispose = vi.fn();
    const body = { ...createMemoryBody([new Uint8Array([1])]), dispose };
    const pipeline = createTriggerPipeline({
      assemble: () => ({ request: {} as never, body, fileName: 'a.zip' }),
      uploadPipeline: {
        enqueue: () => Promise.reject(new Error('pipeline blew up')),
        flush: async () => true,
        drop: () => {},
      },
    });
    const result = await pipeline.report({} as never);
    expect(result.ok).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('a rejecting dispose leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const proc = (
      globalThis as unknown as {
        process: {
          on: (e: string, f: (r: unknown) => void) => void;
          off: (e: string, f: (r: unknown) => void) => void;
        };
      }
    ).process;
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    proc.on('unhandledRejection', listener);
    try {
      // a plain function (not vi.fn): a mock attaches its own handler to a returned promise and would hide the leak
      const body = {
        ...createMemoryBody([new Uint8Array([1])]),
        dispose: () => Promise.reject(new Error('dispose failed')),
      };
      const pipeline = createTriggerPipeline({
        assemble: () => ({ request: {} as never, body, fileName: 'a.zip' }),
        uploadPipeline: {
          enqueue: () => Promise.reject(new Error('boom')),
          flush: async () => true,
          drop: () => {},
        },
      });
      expect((await pipeline.report({} as never)).ok).toBe(false);
      const timer = (
        globalThis as unknown as { setTimeout: (f: () => void, ms: number) => unknown }
      ).setTimeout;
      await new Promise<void>((resolve) => timer(() => resolve(), 20));
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listener);
    }
  });

  it('does not dispose a body the upload pipeline took (it owns it from enqueue on)', async () => {
    const dispose = vi.fn();
    const body = { ...createMemoryBody([new Uint8Array([1])]), dispose };
    const pipeline = createTriggerPipeline({
      assemble: () => ({ request: {} as never, body, fileName: 'a.zip' }),
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: async () => true,
        drop: () => {},
      },
    });
    await pipeline.report({} as never);
    expect(dispose).not.toHaveBeenCalled();
  });

  it('a failing assembly has no body to dispose', async () => {
    const pipeline = createTriggerPipeline({
      assemble: () => {
        throw new Error('assembly failed');
      },
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: async () => true,
        drop: () => {},
      },
    });
    expect((await pipeline.report({} as never)).ok).toBe(false);
  });
});
