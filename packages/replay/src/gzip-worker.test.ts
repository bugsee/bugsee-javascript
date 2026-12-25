import { gunzipSync, strFromU8 } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import {
  createGzipWorker,
  GZIP_WORKER_POLICY_NAME,
  type GzipWorkerHost,
  type WorkerLike,
} from './gzip-worker';
import { GZIP_WORKER_SOURCE } from './gzip-worker-source';

// ---- the worker SOURCE, run as the worker would run it, against node's own CompressionStream/TextEncoder ----
interface Scope {
  onmessage?: (event: { data: unknown }) => void;
  postMessage(message: unknown, transfer?: unknown[]): void;
}
function runSource(scope: Partial<Scope> & Record<string, unknown> = {}) {
  const out: Array<{ message: Record<string, unknown>; transfer: unknown[] | undefined }> = [];
  const self: Scope = {
    postMessage: (message, transfer) =>
      out.push({ message: message as Record<string, unknown>, transfer }),
    ...scope,
  };
  new Function('self', 'CompressionStream', GZIP_WORKER_SOURCE)(
    self,
    (scope.CompressionStream as unknown) ?? CompressionStream,
  );
  const send = (data: unknown): void => self.onmessage?.({ data });
  const next = async (op: string): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 200; i++) {
      const hit = out.find((o) => o.message.op === op);
      if (hit !== undefined) {
        out.splice(out.indexOf(hit), 1);
        return hit.message;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no ${op} message`);
  };
  return { send, next, out };
}
const join = (parts: Uint8Array[]): Uint8Array => {
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return bytes;
};

describe('GZIP_WORKER_SOURCE', () => {
  it('answers ready where CompressionStream gzip can be built, unsupported where it cannot', async () => {
    const ok = runSource();
    ok.send({ op: 'init' });
    expect((await ok.next('ready')).op).toBe('ready');
    const broken = runSource({
      CompressionStream: class {
        constructor() {
          throw new TypeError('no gzip');
        }
      },
    });
    broken.send({ op: 'init' });
    expect((await broken.next('unsupported')).op).toBe('unsupported');
  });

  it('gzips the posted batches, in order, as one stream, and transfers the chunk buffers', async () => {
    const w = runSource();
    w.send({ op: 'begin', job: 1 });
    w.send({ op: 'push', job: 1, s: '[{"a":"é€"}' });
    w.send({ op: 'push', job: 1, s: ',{"b":2}]' });
    w.send({ op: 'end', job: 1 });
    const done = await w.next('done');
    expect(done.job).toBe(1);
    const parts = done.parts as Uint8Array[];
    expect(strFromU8(gunzipSync(join(parts)))).toBe('[{"a":"é€"},{"b":2}]');
    expect(Array.from(join(parts).subarray(4, 8))).toEqual([0, 0, 0, 0]); // MTIME 0 from the platform's zlib (#652)
  });

  it('keeps concurrent jobs apart', async () => {
    const w = runSource();
    w.send({ op: 'begin', job: 1 });
    w.send({ op: 'begin', job: 2 });
    w.send({ op: 'push', job: 1, s: 'one' });
    w.send({ op: 'push', job: 2, s: 'two' });
    w.send({ op: 'end', job: 2 });
    w.send({ op: 'end', job: 1 });
    const a = await w.next('done');
    const b = await w.next('done');
    const byJob = new Map(
      [a, b].map((m) => [m.job, strFromU8(gunzipSync(join(m.parts as Uint8Array[])))]),
    );
    expect(byJob.get(1)).toBe('one');
    expect(byJob.get(2)).toBe('two');
  });

  it('transfers the output buffers rather than copying them', async () => {
    const w = runSource();
    w.send({ op: 'begin', job: 1 });
    w.send({ op: 'push', job: 1, s: 'x'.repeat(1000) });
    w.send({ op: 'end', job: 1 });
    await vi.waitFor(() => expect(w.out.length).toBe(1));
    const first = w.out[0];
    expect(first?.transfer?.length).toBe((first?.message.parts as unknown[]).length);
    expect(first?.transfer).toEqual((first?.message.parts as Uint8Array[]).map((p) => p.buffer));
  });

  it('answers fail (not a hang) when the compression stream fails, and forgets the job', async () => {
    class Failing {
      readable = {
        getReader: () => ({
          read: () => Promise.reject(new Error('read broke')),
          cancel: () => Promise.resolve(),
        }),
      };
      writable = {
        getWriter: () => ({
          write: () => Promise.resolve(),
          close: () => Promise.resolve(),
          abort: () => Promise.resolve(),
        }),
      };
    }
    const w = runSource({ CompressionStream: Failing });
    w.send({ op: 'begin', job: 7 });
    w.send({ op: 'push', job: 7, s: 'x' });
    w.send({ op: 'end', job: 7 });
    const fail = await w.next('fail');
    expect(fail).toMatchObject({ job: 7, error: 'read broke' });
    w.send({ op: 'end', job: 7 }); // the job is gone: nothing more is said
    await new Promise((r) => setTimeout(r, 20));
    expect(w.out).toHaveLength(0);
  });

  it('answers fail when a write fails', async () => {
    const writes = vi.fn(() => Promise.reject(new Error('write broke')));
    class BadWrite {
      readable = {
        getReader: () => ({
          read: () => Promise.resolve({ done: true }),
          cancel: () => Promise.resolve(),
        }),
      };
      writable = {
        getWriter: () => ({
          write: writes,
          close: () => Promise.resolve(),
          abort: () => Promise.resolve(),
        }),
      };
    }
    const w = runSource({ CompressionStream: BadWrite });
    w.send({ op: 'begin', job: 3 });
    w.send({ op: 'push', job: 3, s: 'x' });
    w.send({ op: 'push', job: 3, s: 'y' });
    w.send({ op: 'end', job: 3 });
    expect(await w.next('fail')).toMatchObject({ job: 3, error: 'write broke' });
    expect(writes).toHaveBeenCalledTimes(1); // after a failed write nothing more is written
  });

  it('abort drops a job and later messages for it are ignored', async () => {
    const w = runSource();
    w.send({ op: 'begin', job: 1 });
    w.send({ op: 'push', job: 1, s: 'x' });
    w.send({ op: 'abort', job: 1 });
    w.send({ op: 'push', job: 1, s: 'y' });
    w.send({ op: 'end', job: 1 });
    w.send({ op: 'abort', job: 99 });
    await new Promise((r) => setTimeout(r, 30));
    expect(w.out).toHaveLength(0);
  });

  it('reports a thrown handler error as fail for its job', async () => {
    const w = runSource({
      CompressionStream: class {
        constructor() {
          throw new Error('cannot start');
        }
      },
    });
    w.send({ op: 'begin', job: 5 });
    expect(await w.next('fail')).toMatchObject({ job: 5, error: 'cannot start' });
  });
});

// ---- the host side, against a fake Worker that runs the real source ----
class FakeWorker implements WorkerLike {
  onmessage: WorkerLike['onmessage'] = null;
  onerror: WorkerLike['onerror'] = null;
  onmessageerror: WorkerLike['onmessageerror'] = null;
  terminated = false;
  posted: unknown[] = [];
  postThrows = false;
  autoReady = true;
  #inner: ReturnType<typeof runSource>;
  constructor(public url: unknown) {
    this.#inner = runSource();
    const original = this.#inner.out;
    const push = original.push.bind(original);
    original.push = (...items) => {
      for (const item of items) queueMicrotask(() => this.onmessage?.({ data: item.message }));
      return push(...items);
    };
  }
  postMessage(message: unknown): void {
    if (this.postThrows) throw new Error('post refused');
    this.posted.push(message);
    if ((message as { op: string }).op === 'init' && !this.autoReady) return;
    this.#inner.send(message);
  }
  terminate(): void {
    this.terminated = true;
  }
}

function host(extra: Partial<GzipWorkerHost> = {}) {
  const made: FakeWorker[] = [];
  const revoked: string[] = [];
  const urls: unknown[] = [];
  const h: GzipWorkerHost = {
    Worker: class extends FakeWorker {
      constructor(url: unknown) {
        super(url);
        made.push(this);
        urls.push(url);
      }
    } as unknown as GzipWorkerHost['Worker'],
    Blob: class {
      constructor(
        public parts: string[],
        public options: { type: string },
      ) {}
    } as unknown as GzipWorkerHost['Blob'],
    URL: {
      createObjectURL: (blob) => `blob:fake/${(blob as { parts: string[] }).parts.length}`,
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    },
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    ...extra,
  };
  return { h, made, revoked, urls };
}
const ready = () => new Promise((r) => setTimeout(r, 15));

describe('createGzipWorker', () => {
  it('builds nothing until started, answers no job before it is ready, and revokes the blob URL once it runs', async () => {
    const { h, made, revoked } = host();
    const worker = createGzipWorker({ host: h });
    expect(made).toHaveLength(0);
    expect(worker.begin()).toBeUndefined();
    worker.start();
    expect(made).toHaveLength(1);
    expect(worker.begin()).toBeUndefined(); // starting
    expect(revoked).toEqual([]);
    await ready();
    expect(revoked).toEqual(['blob:fake/1']);
    expect(worker.begin()).toBeDefined();
  });

  it('starts the worker from a Blob of the worker source, typed as JavaScript', () => {
    const blobs: Array<{ parts: string[]; options: { type: string } }> = [];
    const { h } = host({
      Blob: class {
        constructor(
          public parts: string[],
          public options: { type: string },
        ) {
          blobs.push(this);
        }
      } as unknown as GzipWorkerHost['Blob'],
    });
    createGzipWorker({ host: h }).start();
    expect(blobs[0]).toEqual({ parts: [GZIP_WORKER_SOURCE], options: { type: 'text/javascript' } });
  });

  it('gzips a report: batches go out in order and the chunks come back', async () => {
    const { h, made } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const job = worker.begin();
    job?.push('[1,');
    job?.push('2]');
    const chunks = await job?.finish();
    expect(strFromU8(gunzipSync(join(chunks as Uint8Array[])))).toBe('[1,2]');
    expect(made[0]?.posted.map((m) => (m as { op: string }).op)).toEqual([
      'init',
      'begin',
      'push',
      'push',
      'end',
    ]);
  });

  it('serves several jobs at once', async () => {
    const { h } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const a = worker.begin();
    const b = worker.begin();
    a?.push('A');
    b?.push('B');
    const [x, y] = await Promise.all([a?.finish(), b?.finish()]);
    expect(strFromU8(gunzipSync(join(x as Uint8Array[])))).toBe('A');
    expect(strFromU8(gunzipSync(join(y as Uint8Array[])))).toBe('B');
  });

  it('a job the worker fails rejects its finish, is told ONCE, and the worker is not trusted with the next report', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const job = worker.begin();
    const other = worker.begin();
    const finishing = job?.finish();
    const otherFinishing = other?.finish();
    made[0]?.onmessage?.({ data: { op: 'fail', job: 0, error: 'boom' } });
    await expect(finishing).rejects.toThrow('boom');
    await expect(otherFinishing).rejects.toThrow('gzip worker failed a report');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('failed a report (boom)');
    expect(made[0]?.terminated).toBe(true);
    expect(worker.begin()).toBeUndefined();
  });

  it('a crashed worker rejects every job in flight, is told once, and answers no more jobs', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const a = worker.begin();
    const b = worker.begin();
    const fa = a?.finish();
    const fb = b?.finish();
    made[0]?.onerror?.({});
    made[0]?.onerror?.({});
    await expect(fa).rejects.toThrow(/gzip worker failed/);
    await expect(fb).rejects.toThrow(/gzip worker failed/);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(made[0]?.terminated).toBe(true);
    expect(worker.begin()).toBeUndefined();
  });

  it('a worker that does not answer within timeoutMs fails that report and is not trusted again', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError, timeoutMs: 20 });
    worker.start();
    await ready();
    const job = worker.begin();
    made[0]!.postMessage = () => {}; // swallows everything: never answers
    await expect(job?.finish()).rejects.toThrow('timed out');
    expect(made[0]?.terminated).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('20 ms');
    expect(worker.begin()).toBeUndefined();
  });

  it('an answer in time clears the timeout timer', async () => {
    const cleared = vi.fn();
    const { h } = host({
      clearTimeout: (handle) => {
        cleared(handle);
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    });
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const job = worker.begin();
    job?.push('x');
    await job?.finish();
    expect(cleared).toHaveBeenCalledTimes(1);
  });

  it('an unreadable message kills the worker', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    made[0]?.onmessageerror?.({});
    expect(worker.begin()).toBeUndefined();
    expect(String(onError.mock.calls[0]?.[0])).toContain('unreadable');
  });

  it('a worker without CompressionStream is unsupported: told once, no job', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    made[0]?.onmessage?.({ data: { op: 'unsupported' } });
    expect(worker.begin()).toBeUndefined();
    expect(String(onError.mock.calls[0]?.[0])).toContain('CompressionStream');
  });

  it('a refused first message (post throws) kills the worker', () => {
    const onError = vi.fn();
    const { h } = host({
      Worker: class extends FakeWorker {
        override postThrows = true;
      } as unknown as GzipWorkerHost['Worker'],
    });
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    expect(worker.begin()).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain(
      'refused its first message (Error: post refused)',
    );
  });

  it('a message refused mid-job fails that job (finish rejects), is told once, and stops the worker', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const job = worker.begin();
    made[0]!.postThrows = true;
    job?.push('x');
    await expect(job?.finish()).rejects.toThrow('refused a message');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(worker.begin()).toBeUndefined();
  });

  it('a refusal while sending `end` rejects at once', async () => {
    const { h, made } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const job = worker.begin();
    job?.push('x');
    made[0]!.postThrows = true;
    await expect(job?.finish()).rejects.toThrow('refused a message');
  });

  it('finish after the worker is gone rejects; push after finish is not sent; abort tells the worker', async () => {
    const { h, made } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const job = worker.begin();
    job?.abort();
    expect(made[0]?.posted.at(-1)).toEqual({ op: 'abort', job: 0 });
    const done = worker.begin();
    const f = done?.finish();
    done?.push('late');
    expect(made[0]?.posted.filter((m) => (m as { op: string }).op === 'push')).toHaveLength(0);
    made[0]?.onmessage?.({ data: { op: 'done', job: 1, parts: [new Uint8Array(1)] } });
    await f;
    worker.stop();
    await expect(done?.finish()).rejects.toThrow('gone');
  });

  it('an answer for a job nobody waits for is ignored', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    expect(() =>
      made[0]?.onmessage?.({ data: { op: 'done', job: 42, parts: [new Uint8Array(1)] } }),
    ).not.toThrow();
    expect(worker.begin()).toBeDefined(); // the worker was not taken for dead
    expect(onError).not.toHaveBeenCalled();
  });

  it('stop terminates the worker and rejects what is in flight, silently; start builds a new one', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const job = worker.begin();
    const finishing = job?.finish();
    worker.stop();
    await expect(finishing).rejects.toThrow('stopped');
    expect(made[0]?.terminated).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    expect(worker.begin()).toBeUndefined();
    worker.stop(); // idempotent
    worker.start();
    expect(made).toHaveLength(2);
    await ready();
    expect(worker.begin()).toBeDefined();
  });

  it('start while a worker runs or starts does nothing', async () => {
    const { h, made } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    worker.start();
    await ready();
    worker.start();
    expect(made).toHaveLength(1);
  });

  it('a stop before ready revokes the blob URL', () => {
    const { h, revoked } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    worker.stop();
    expect(revoked).toEqual(['blob:fake/1']);
  });

  it('a build failure is told once and leaves no worker; a later start tries again and is told again', () => {
    const onError = vi.fn();
    const { h } = host({
      Worker: class {
        constructor() {
          throw new Error('SecurityError: worker-src');
        }
      } as unknown as GzipWorkerHost['Worker'],
    });
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    expect(worker.begin()).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('gzip worker could not be built');
    expect(String(onError.mock.calls[0]?.[0])).toContain('worker-src');
    worker.start();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no Worker', { Worker: undefined }],
    ['no Blob', { Blob: undefined }],
    ['no URL', { URL: undefined }],
  ])('%s: told once, no worker', (_name, missing) => {
    const onError = vi.fn();
    const { h } = host(missing as Partial<GzipWorkerHost>);
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    expect(worker.begin()).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a throwing onError sink never escapes', () => {
    const { h } = host({ Worker: undefined });
    expect(() =>
      createGzipWorker({
        host: h,
        onError: () => {
          throw new Error('sink');
        },
      }).start(),
    ).not.toThrow();
  });

  it('a throwing revokeObjectURL is swallowed', async () => {
    const { h } = host({
      URL: {
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {
          throw new Error('nope');
        },
      },
    });
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    expect(worker.begin()).toBeDefined();
  });

  it('a terminate that throws does not stop the teardown', async () => {
    const { h, made } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    made[0]!.terminate = () => {
      throw new Error('already gone');
    };
    expect(() => worker.stop()).not.toThrow();
  });

  it('workerUrl serves the worker from that file: no Blob is built', () => {
    const { h, urls } = host({
      Blob: class {
        constructor() {
          throw new Error('no blob expected');
        }
      } as unknown as GzipWorkerHost['Blob'],
    });
    createGzipWorker({ host: h, workerUrl: '/static/bugsee-gzip.js' }).start();
    expect(urls).toEqual(['/static/bugsee-gzip.js']);
  });
});

describe('createGzipWorker across a stop and restart', () => {
  // A terminated worker neither answers nor throws on postMessage: it is dropped, as in a browser.
  const dropAfterTerminate = (w: FakeWorker): void => {
    const post = w.postMessage.bind(w);
    w.postMessage = (message) => {
      if (!w.terminated) post(message);
    };
  };

  it('a report that spans a stop and a restart fails at once (it never reaches the new worker) and leaves the new worker alone', async () => {
    const onError = vi.fn();
    // The 5 s timeout is a timer this host NEVER fires (#795): a rejection can only come from the stop/restart itself, so no wall-clock bound is needed.
    const pendingTimers: unknown[] = [];
    const { h, made } = host({
      setTimeout: (cb) => {
        pendingTimers.push(cb);
        return pendingTimers.length;
      },
      clearTimeout: () => {},
    });
    const worker = createGzipWorker({ host: h, onError, timeoutMs: 5000 });
    worker.start();
    dropAfterTerminate(made[0] as FakeWorker);
    await ready();
    const job = worker.begin();
    job?.push('x');
    worker.stop();
    worker.start();
    dropAfterTerminate(made[1] as FakeWorker);
    await ready();
    await expect(job?.finish()).rejects.toThrow();
    expect(onError).not.toHaveBeenCalled();
    expect(made[1]?.terminated).toBe(false);
    const next = worker.begin();
    next?.push('y');
    expect(await next?.finish()).toBeDefined(); // the new worker still serves reports
  });

  it('push and abort of a job from the old worker never reach the new one', async () => {
    const { h, made } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const job = worker.begin();
    worker.stop();
    worker.start();
    await ready();
    job?.push('late');
    job?.abort();
    expect(made[1]?.posted.map((m) => (m as { op: string }).op)).toEqual(['init']);
  });

  it('events of a worker that was replaced are ignored', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    const first = made[0] as FakeWorker;
    worker.stop();
    worker.start();
    first.onerror?.({});
    first.onmessageerror?.({});
    first.onmessage?.({ data: { op: 'unsupported' } });
    await ready();
    expect(onError).not.toHaveBeenCalled();
    expect(worker.begin()).toBeDefined();
  });
});

describe('createGzipWorker when a message carries no data', () => {
  it.each([
    null,
    undefined,
  ])('data %s is a failed worker (told once), not a throw on the page', async (data) => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const job = worker.begin();
    const finishing = job?.finish();
    expect(() => made[0]?.onmessage?.({ data })).not.toThrow();
    await expect(finishing).rejects.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(worker.begin()).toBeUndefined();
  });
});

describe('createGzipWorker when `done` carries unusable parts', () => {
  it.each([
    [[]],
    [[new Uint8Array(0)]],
    [[new Uint8Array(0), new Uint8Array(0)]],
    [['not bytes']],
    [[new Uint8Array(1), {}]],
    ['x'],
    [undefined],
  ])('parts %j is a failed job, told once with a readable reason', async (parts) => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const finishing = worker.begin()?.finish();
    made[0]?.onmessage?.({ data: { op: 'done', job: 0, parts } });
    await expect(finishing).rejects.toThrow('no usable parts');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('no usable parts');
    expect(String(onError.mock.calls[0]?.[0])).not.toContain('undefined');
  });
});

describe('createGzipWorker when `done` carries empty chunks beside real ones', () => {
  it('resolves with every chunk (empty ones add no bytes)', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const finishing = worker.begin()?.finish();
    const parts = [new Uint8Array(0), new Uint8Array(3)];
    made[0]?.onmessage?.({ data: { op: 'done', job: 0, parts } });
    await expect(finishing).resolves.toEqual(parts);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('createGzipWorker when the worker answers `done` without parts', () => {
  it('is a failure of that job (told once), not a thrown error in the report', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const job = worker.begin();
    const finishing = job?.finish();
    made[0]?.onmessage?.({ data: { op: 'done', job: 0 } });
    await expect(finishing).rejects.toThrow('no usable parts');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(worker.begin()).toBeUndefined();
  });
});

describe('createGzipWorker when a replaced worker refuses a message', () => {
  it('a job of the old worker whose post throws neither kills nor reports the new worker', async () => {
    const onError = vi.fn();
    const { h, made } = host();
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    await ready();
    const job = worker.begin();
    worker.stop();
    worker.start();
    await ready();
    (made[0] as FakeWorker).postThrows = true; // the old worker's post now throws
    job?.push('late');
    await expect(job?.finish()).rejects.toThrow();
    expect(onError).not.toHaveBeenCalled();
    expect(made[1]?.terminated).toBe(false);
    expect(worker.begin()).toBeDefined();
  });
});

describe('createGzipWorker when the worker fails a job early', () => {
  it('a failure told before finish() is kept: finish rejects at once with it, no timeout, ONE onError', async () => {
    const onError = vi.fn();
    // The 5 s timeout is a timer this host never fires (#795): only the kept failure can reject, whatever the machine load.
    const { h, made } = host({ setTimeout: () => 0, clearTimeout: () => {} });
    const worker = createGzipWorker({ host: h, onError, timeoutMs: 5000 });
    worker.start();
    await ready();
    const job = worker.begin();
    made[0]?.onmessage?.({ data: { op: 'fail', job: 0, error: 'cannot begin' } });
    await expect(job?.finish()).rejects.toThrow('cannot begin');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(worker.begin()).toBeUndefined();
  });
});

describe('createGzipWorker timeoutMs', () => {
  it.each([
    [Number.POSITIVE_INFINITY],
    [0],
    [-5],
    [Number.NaN],
    ['soon'],
  ])('%j is not a usable deadline: the default of 10 s applies (a report is not failed at once)', async (timeoutMs) => {
    vi.useFakeTimers();
    try {
      const { h, made } = host({ setTimeout: (cb, ms) => setTimeout(cb, ms) });
      const worker = createGzipWorker({ host: h, timeoutMs: timeoutMs as number });
      worker.start();
      await vi.advanceTimersByTimeAsync(20);
      const job = worker.begin();
      (made[0] as FakeWorker).postMessage = () => {};
      const settled = vi.fn();
      job?.finish().catch(settled);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(settled).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a value above the largest timer delay is held at it (setTimeout would fire at once above 2^31 - 1)', async () => {
    const waits: number[] = [];
    const { h } = host({
      setTimeout: (cb, ms) => {
        waits.push(ms);
        return setTimeout(cb, 60_000); // never fires: the answer clears it
      },
    });
    const worker = createGzipWorker({ host: h, timeoutMs: 2 ** 40 });
    worker.start();
    await ready();
    const job = worker.begin();
    job?.push('x');
    await job?.finish();
    expect(waits).toEqual([2 ** 31 - 1]);
  });

  it('a positive finite value is used as given', async () => {
    const waits: number[] = [];
    const { h } = host({
      setTimeout: (cb, ms) => {
        waits.push(ms);
        return setTimeout(cb, ms);
      },
    });
    const worker = createGzipWorker({ host: h, timeoutMs: 1234 });
    worker.start();
    await ready();
    const job = worker.begin();
    job?.push('x');
    await job?.finish();
    expect(waits).toEqual([1234]);
  });
});

describe('createGzipWorker defaults', () => {
  it("uses the page's own Worker, Blob and URL when no host is given", async () => {
    const { h, made } = host();
    vi.stubGlobal('Worker', h.Worker);
    vi.stubGlobal('Blob', h.Blob);
    vi.stubGlobal('URL', h.URL);
    try {
      const worker = createGzipWorker();
      worker.start();
      await ready();
      expect(made).toHaveLength(1);
      expect(worker.begin()).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('waits 10 s for the worker by default', async () => {
    vi.useFakeTimers();
    try {
      const { h, made } = host({
        setTimeout: (cb, ms) => setTimeout(cb, ms),
      });
      const worker = createGzipWorker({ host: h });
      worker.start();
      await vi.advanceTimersByTimeAsync(20);
      const job = worker.begin();
      made[0]!.postMessage = () => {};
      const finishing = job?.finish();
      const settled = vi.fn();
      finishing?.catch(settled);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(settled).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a host without timers waits without a deadline (a timer-less realm)', async () => {
    const { h } = host({ setTimeout: undefined, clearTimeout: undefined });
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const job = worker.begin();
    job?.push('x');
    expect(await job?.finish()).toBeDefined();
  });

  it('abort after the worker is gone sends nothing', async () => {
    const { h, made } = host();
    const worker = createGzipWorker({ host: h });
    worker.start();
    await ready();
    const job = worker.begin();
    worker.stop();
    const before = made[0]?.posted.length;
    job?.abort();
    expect(made[0]?.posted.length).toBe(before);
  });
});

describe('createGzipWorker under Trusted Types', () => {
  const trusted = (value: string) => ({ trusted: value });

  it('passes the URL through the application policy first (object and function forms)', () => {
    for (const policy of [
      { createScriptURL: (u: string) => trusted(u) },
      (u: string) => trusted(u),
    ]) {
      const createPolicy = vi.fn();
      const { h, urls } = host({ trustedTypes: { createPolicy } });
      createGzipWorker({ host: h, trustedTypesPolicy: policy }).start();
      expect(urls).toEqual([trusted('blob:fake/1')]);
      expect(createPolicy).not.toHaveBeenCalled(); // the named policy is not even created
    }
  });

  it("falls to the SDK's named policy when the application policy throws or answers nothing, creating only `bugsee-worker`", () => {
    for (const bad of [
      () => {
        throw new Error('refused');
      },
      () => null,
    ]) {
      const createPolicy = vi.fn(
        (_name: string, rules: { createScriptURL(url: string): string }) => ({
          createScriptURL: (u: string) => trusted(rules.createScriptURL(u)),
        }),
      );
      const { h, urls } = host({ trustedTypes: { createPolicy } });
      createGzipWorker({ host: h, trustedTypesPolicy: bad }).start();
      expect(urls).toEqual([trusted('blob:fake/1')]);
      expect(createPolicy.mock.calls.map((c) => c[0])).toEqual([GZIP_WORKER_POLICY_NAME]);
      expect(GZIP_WORKER_POLICY_NAME).not.toBe('default');
    }
  });

  it('the named policy blesses only the worker URL being built, never another URL', () => {
    let rules: { createScriptURL(url: string): string } | undefined;
    const createPolicy = vi.fn((_n: string, r: { createScriptURL(url: string): string }) => {
      rules = r;
      return { createScriptURL: (u: string) => trusted(r.createScriptURL(u)) };
    });
    const { h } = host({ trustedTypes: { createPolicy } });
    createGzipWorker({ host: h }).start();
    expect(() => rules?.createScriptURL('https://evil.example/x.js')).toThrow(TypeError);
    expect(() => rules?.createScriptURL('blob:fake/1')).toThrow(TypeError); // not while no worker is being built
  });

  it('reuses the named policy for a second worker on the same page (a duplicate createPolicy is refused)', () => {
    const createPolicy = vi.fn((_n: string, r: { createScriptURL(url: string): string }) => ({
      createScriptURL: (u: string) => trusted(r.createScriptURL(u)),
    }));
    const tt = { createPolicy };
    const first = host({ trustedTypes: tt });
    createGzipWorker({ host: first.h }).start();
    const second = host({ trustedTypes: tt });
    createGzipWorker({ host: second.h }).start();
    expect(createPolicy).toHaveBeenCalledTimes(1);
    expect(second.urls).toEqual([trusted('blob:fake/1')]);
  });

  it("a page whose allowlist refuses the name gets the plain string last, and then the page's own refusal is the one told", () => {
    const onError = vi.fn();
    const createPolicy = vi.fn(() => {
      throw new TypeError('policy name not allowed');
    });
    const { h, urls } = host({
      trustedTypes: { createPolicy },
      Worker: class {
        constructor(url: unknown) {
          if (typeof url === 'string')
            throw new TypeError('This document requires TrustedScriptURL');
          urls.push(url);
        }
      } as unknown as GzipWorkerHost['Worker'],
    });
    const worker = createGzipWorker({ host: h, onError });
    worker.start();
    expect(worker.begin()).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('TrustedScriptURL');
  });

  it('a page without Trusted Types takes the plain string', () => {
    const { h, urls } = host();
    createGzipWorker({ host: h }).start();
    expect(urls).toEqual(['blob:fake/1']);
  });

  it('a createPolicy that answers nothing falls through to the string', () => {
    const { h, urls } = host({ trustedTypes: { createPolicy: () => undefined } });
    createGzipWorker({ host: h }).start();
    expect(urls).toEqual(['blob:fake/1']);
  });
});
