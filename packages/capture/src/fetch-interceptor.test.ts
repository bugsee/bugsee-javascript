import { buildCrashJson, deferSdkProbes, type Interceptor } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createFetchInterceptor, type FetchTarget } from './fetch-interceptor';

type FetchFn = (input: unknown, init?: unknown) => Promise<unknown>;
type Captured = { stage: NetworkStage; event: NetworkEvent };
type NetIc = Interceptor<Record<NetworkStage, NetworkEvent>>;

// A standalone fetch target (never touches the global): holds `current`, which the interceptor wraps
// on activate. `call` invokes whatever is currently installed (the wrapper once active).
function harness(impl: FetchFn) {
  let current: FetchFn = impl;
  const target: FetchTarget = {
    get: () => current,
    set: (fn) => {
      current = fn;
    },
  };
  return { target, call: (input: unknown, init?: unknown) => current(input, init), original: impl };
}

const okResponse = () => ({
  status: 200,
  statusText: 'OK',
  redirected: false,
  headers: {
    forEach: (cb: (v: string, k: string) => void) => cb('application/json', 'content-type'),
  },
});

// Subscribing (onAny) activates the interceptor (patches the target) and collects emitted events.
function collect(ic: NetIc): Captured[] {
  const events: Captured[] = [];
  ic.onAny((stage, event) => events.push({ stage, event }));
  return events;
}

describe('createFetchInterceptor — capture', () => {
  it('emits before then complete on a successful fetch (raw, unsanitized metadata)', async () => {
    const resp = okResponse();
    const { target, call } = harness(async () => resp);
    const ic = createFetchInterceptor({ now: () => 1000, newId: () => 'r1', target });
    const events = collect(ic);
    const result = await call('https://api/x', {
      method: 'post',
      headers: { authorization: 'secret' },
    });
    expect(result).toBe(resp); // response passed through unchanged
    expect(events.map((e) => e.stage)).toEqual(['before', 'complete']);
    expect(events[0]?.event).toMatchObject({
      id: 'r1',
      sequence: 'r1',
      mechanism: 'fetch',
      url: 'https://api/x',
      method: 'POST',
      type: 'before',
    });
    expect(events[0]?.event.custom?.headers).toEqual({ authorization: 'secret' }); // raw — not sanitized
    expect(events[1]?.event).toMatchObject({
      id: 'r1',
      type: 'complete',
      status: 200,
      statusText: 'OK',
      redirect: false,
    });
    expect(events[1]?.event.custom?.headers).toEqual({ 'content-type': 'application/json' });
    expect(events[1]?.event.custom?.timings?.duration).toBe(0); // fixed clock
  });

  it('reads the message of an error-like rejection from another realm', async () => {
    const { target, call } = harness(async () => {
      throw { message: 'foreign down', stack: 'Error: foreign down\n    at f (a.js:1:1)' };
    });
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    await expect(call('https://api/x')).rejects.toBeDefined();
    expect(events[1]?.event.custom?.error).toBe('foreign down');
  });

  it('emits before then error on a rejected fetch (and rethrows the error)', async () => {
    const { target, call } = harness(async () => {
      throw new Error('network down');
    });
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    await expect(call('https://api/x')).rejects.toThrow('network down');
    expect(events.map((e) => e.stage)).toEqual(['before', 'error']);
    expect(events[1]?.event).toMatchObject({ type: 'error', customError: 'network down' });
    expect(events[1]?.event.custom?.error).toBe('network down');
  });

  it('emits an ABORT stage (not error) when the request is aborted: AbortError by name', async () => {
    const { target, call } = harness(async () => {
      throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    });
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    await expect(call('https://api/x')).rejects.toThrow('aborted');
    expect(events.map((e) => e.stage)).toEqual(['before', 'abort']);
    expect(events[1]?.event).toMatchObject({ type: 'abort', id: 'r1' });
  });

  it('emits an ABORT stage when the caller signal is already aborted, whatever the rejection is', async () => {
    const { target, call } = harness(async () => {
      throw new Error('some wrapped failure');
    });
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    const controller = { signal: { aborted: true } }; // an already-fired AbortSignal (capture has no DOM lib)
    await expect(call('https://api/x', { signal: controller.signal })).rejects.toThrow('wrapped');
    expect(events.map((e) => e.stage)).toEqual(['before', 'abort']);
  });

  it('also honours the signal carried by a Request object passed as input', async () => {
    const { target, call } = harness(async () => {
      throw new Error('wrapped');
    });
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    const controller = { signal: { aborted: true } }; // an already-fired AbortSignal (capture has no DOM lib)
    await expect(
      call({ url: 'https://api/x', method: 'GET', signal: controller.signal }),
    ).rejects.toThrow();
    expect(events.map((e) => e.stage)).toEqual(['before', 'abort']);
  });

  it('keeps a plain network failure on the error stage even with a live (unaborted) signal', async () => {
    const { target, call } = harness(async () => {
      throw new Error('network down');
    });
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    const controller = { signal: { aborted: false } }; // a live AbortSignal
    await expect(call('https://api/x', { signal: controller.signal })).rejects.toThrow();
    expect(events.map((e) => e.stage)).toEqual(['before', 'error']);
  });

  it('shares one id+sequence across a request and increments per request (default counter)', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ now: () => 0, target });
    const events = collect(ic);
    await call('a');
    await call('b');
    expect(events.map((e) => e.event.id)).toEqual(['f1', 'f1', 'f2', 'f2']);
    expect(events[0]?.event.sequence).toBe('f1');
  });
});

// Round 22: the wrapper runs INSIDE the application's fetch call. Its reads of the application's values (the input, init.headers,
// the body, the response, the rejection reason) were unguarded: `fetch()` threw synchronously (real fetch never does: it rejects), the
// application's response turned into the SDK's TypeError, and a rejection reason was replaced by the SDK's.
describe('createFetchInterceptor — hostile application values (round 22)', () => {
  // capture's tsconfig carries no DOM / node types: the runtime globals these tests use, typed here
  const host = globalThis as unknown as {
    URLSearchParams: new (init: string) => object;
    setTimeout: (cb: () => void, ms: number) => void;
    process: {
      on(event: string, listener: (reason: unknown) => void): void;
      off(event: string, listener: (reason: unknown) => void): void;
    };
  };
  const throwingGetter = (key: string): object =>
    Object.defineProperty({}, key, {
      enumerable: true,
      get() {
        throw new Error(`${key} getter`);
      },
    });
  const revoked = (): object => {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
  };

  it.each([
    ['a headers array with a null entry', 'u', { headers: [null] }],
    [
      'a header value whose toString throws',
      'u',
      {
        headers: {
          a: {
            toString: () => {
              throw new Error('ts');
            },
          },
        },
      },
    ],
    ['init.headers getter throws', 'u', throwingGetter('headers')],
    ['an input with no prototype', Object.create(null), undefined],
    ['a revoked Proxy input', revoked(), undefined],
  ])('%s: the call reaches fetch untouched, uncaptured, never throws', async (_label, input, init) => {
    const original = vi.fn(async (_input: unknown, _init?: unknown) => okResponse());
    const { target, call } = harness(original);
    const events = collect(createFetchInterceptor({ target }));
    let result: unknown;
    expect(() => {
      result = call(input, init);
    }).not.toThrow();
    await result;
    expect(original).toHaveBeenCalledTimes(1);
    expect(original.mock.calls[0]?.[0]).toBe(input);
    expect(original.mock.calls[0]?.[1]).toBe(init);
    expect(events).toEqual([]);
  });

  it('a body the SDK cannot read (after fetch was called): no throw, the body is cant_read_data', async () => {
    const original = vi.fn(async () => okResponse());
    const { target, call } = harness(original);
    const events = collect(createFetchInterceptor({ target }));
    const body = Object.defineProperty(new host.URLSearchParams('a=1'), 'toString', {
      value: () => {
        throw new Error('toString');
      },
    });
    const response = await call('u', { method: 'POST', body });
    expect(response).toMatchObject({ status: 200, statusText: 'OK' });
    expect(events[0]?.event.custom).toMatchObject({ no_body_reason: 'cant_read_data' });
  });

  it('a fetch that returns something that is not a promise: handed back as it is', () => {
    const plain = { not: 'a promise' };
    const { target, call } = harness((() => plain) as never);
    collect(createFetchInterceptor({ target }));
    expect(call('u')).toBe(plain);
    // biome-ignore lint/suspicious/noThenProperty: a `then` that is not callable is exactly what is under test
    const notCallable = { then: 'not a function' };
    const { target: t1, call: c1 } = harness((() => notCallable) as never);
    collect(createFetchInterceptor({ target: t1 }));
    expect(c1('u')).toBe(notCallable);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const { target: t2, call: c2 } = harness((() => revocable.proxy) as never);
    collect(createFetchInterceptor({ target: t2 }));
    expect(() => c2('u')).not.toThrow();
  });

  it('a thenable whose `then` getter answers a different function each read: the first is called, `then` is read once', async () => {
    let reads = 0;
    const first = vi.fn(function (this: unknown, onOk: (value: unknown) => unknown) {
      return Promise.resolve(onOk(okResponse()));
    });
    const second = vi.fn(() => Promise.resolve('second'));
    const thenable = {
      // biome-ignore lint/suspicious/noThenProperty: a `then` getter that answers differently per read is exactly what is under test
      get then() {
        reads += 1;
        return reads === 1 ? first : second;
      },
    };
    const { target, call } = harness((() => thenable) as never);
    const events = collect(createFetchInterceptor({ target }));
    const result = call('u');
    expect(reads).toBe(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(first.mock.contexts[0]).toBe(thenable);
    expect(second).not.toHaveBeenCalled();
    await expect(result).resolves.toMatchObject({ status: 200 });
    expect(events.map((e) => e.stage)).toEqual(['before', 'complete']);
  });

  // (Not a revoked Proxy: resolving ANY promise with one reads its `then` and rejects — the unwrapped fetch's own promise does too.)
  it.each([
    ['undefined', undefined],
    ['a response whose headers getter throws', throwingGetter('headers')],
  ])('a response that is %s resolves to the application as it is', async (_label, response) => {
    const { target, call } = harness(async () => response);
    const events = collect(createFetchInterceptor({ target }));
    await expect(call('u')).resolves.toBe(response);
    expect(events.map((e) => e.stage)).toEqual(['before']);
  });

  it.each([
    ['an object with no prototype', Object.create(null)],
    ['a revoked Proxy', revoked()],
    [
      'an Error whose name getter throws',
      Object.defineProperty(new Error('n'), 'name', {
        get() {
          throw new Error('name');
        },
      }),
    ],
  ])('a rejection with %s rejects the application with THAT value', async (_label, reason) => {
    const { target, call } = harness(() => Promise.reject(reason));
    const events = collect(createFetchInterceptor({ target }));
    let caught: unknown;
    await call('u').catch((e: unknown) => {
      caught = e;
    });
    expect(caught === reason).toBe(true);
    expect(events[1]?.stage).toBe('error');
  });

  it('a rejection whose init.signal getter throws still rejects with the reason; a huge message is bounded', async () => {
    const reason = new Error('m'.repeat(5_000_000));
    const { target, call } = harness(() => Promise.reject(reason));
    const events = collect(createFetchInterceptor({ target }));
    const init = Object.defineProperty({}, 'signal', {
      get() {
        throw new Error('signal getter');
      },
    });
    await expect(call('u', init)).rejects.toBe(reason);
    expect(events[1]?.event.customError).toHaveLength(1024);
  });

  it('a response clone whose body getter throws: no unhandled rejection, the body is cant_read_data', async () => {
    const response = {
      ...okResponse(),
      clone: () => throwingGetter('body'),
    };
    const { target, call } = harness(async () => response);
    const events = collect(createFetchInterceptor({ target }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    host.process.on('unhandledRejection', onUnhandled);
    try {
      await call('u');
      await new Promise<void>((resolve) => host.setTimeout(resolve, 10));
    } finally {
      host.process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(events.at(-1)?.event).toMatchObject({
      override: true,
      custom: { no_body_reason: 'cant_read_data' },
    });
  });
});

describe('createFetchInterceptor — self-isolation', () => {
  it('skips the SDK own requests (X-Bugsee-Internal) but still calls through', async () => {
    const resp = okResponse();
    let called = 0;
    const { target, call } = harness(async () => {
      called += 1;
      return resp;
    });
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    const result = await call('https://api/x', { headers: { 'X-Bugsee-Internal': '1' } });
    expect(result).toBe(resp);
    expect(called).toBe(1);
    expect(events).toEqual([]);
  });

  it('honors a custom isInternal predicate', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target, isInternal: (url) => url.includes('/skip') });
    const events = collect(ic);
    await call('https://api/skip');
    await call('https://api/keep');
    expect(events.map((e) => e.event.url)).toEqual(['https://api/keep', 'https://api/keep']);
  });
});

describe('createFetchInterceptor — request shape extraction', () => {
  it('extracts url + method + array headers from a Request-like input', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call({ url: 'https://r/path', method: 'put', headers: [['x-test', '1']] });
    expect(events[0]?.event.url).toBe('https://r/path');
    expect(events[0]?.event.method).toBe('PUT');
    expect(events[0]?.event.custom?.headers).toEqual({ 'x-test': '1' });
  });

  it('reads the url from a URL-like input (href) and defaults the method to GET', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call({ href: 'https://u/' });
    expect(events[0]?.event.url).toBe('https://u/');
    expect(events[0]?.event.method).toBe('GET');
  });

  it('stringifies a non-string, non-Request input as the url', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call(123 as unknown);
    expect(events[0]?.event.url).toBe('123');
  });
});

describe('createFetchInterceptor — request body', () => {
  const customOf = (events: Captured[]) => events[0]?.event.custom as Record<string, unknown>;

  it('captures a string request body on the before event (raw), keeping the user Content-Type', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target, newId: () => 'r1' });
    const events = collect(ic);
    await call('https://api/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"password":"hunter2"}',
    });
    // The interceptor emits the body RAW (the provider sanitizes); it sits on the request event.
    expect(events[0]?.event.type).toBe('before');
    expect(events[0]?.event.custom?.body).toBe('{"password":"hunter2"}');
    expect(events[0]?.event.custom?.headers).toEqual({ 'content-type': 'application/json' }); // user CT kept
    expect('no_body_reason' in customOf(events)).toBe(false); // mutually exclusive with body
  });

  it('captures an empty-string request body (falsy but present)', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x', { method: 'POST', body: '' });
    expect('body' in customOf(events)).toBe(true); // present, not dropped as a falsy value
    expect(events[0]?.event.custom?.body).toBe('');
    expect('no_body_reason' in customOf(events)).toBe(false);
  });

  it('synthesizes the implied text/plain Content-Type for an unlabeled string body', async () => {
    // fetch defaults a string body to text/plain;charset=UTF-8 on the wire — capture that so the
    // downstream gate does not drop the body as no_content_type.
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x', { method: 'POST', body: 'plain text' });
    expect(events[0]?.event.custom?.body).toBe('plain text');
    expect(events[0]?.event.custom?.headers).toEqual({
      'content-type': 'text/plain;charset=UTF-8',
    });
  });

  it('captures a URLSearchParams body + synthesizes the form-urlencoded Content-Type', async () => {
    const USP = (
      globalThis as unknown as { URLSearchParams: new (i: Record<string, string>) => object }
    ).URLSearchParams;
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x', { method: 'POST', body: new USP({ a: '1', b: '2' }) });
    expect(events[0]?.event.custom?.body).toBe('a=1&b=2');
    expect(events[0]?.event.custom?.headers).toEqual({
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
    });
  });

  it('does not override a Content-Type the caller already set (case-insensitive)', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x', {
      method: 'POST',
      headers: { 'Content-Type': 'app/custom' },
      body: 'x',
    });
    expect(events[0]?.event.custom?.headers).toEqual({ 'Content-Type': 'app/custom' });
  });

  it('records cant_read_data for a non-sync-readable body (typed array / Blob / stream)', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x', { method: 'POST', body: new Uint8Array([1, 2, 3]) });
    expect(events[0]?.event.custom?.no_body_reason).toBe('cant_read_data');
    expect('body' in customOf(events)).toBe(false); // mutually exclusive with reason
    // No implied Content-Type for an unreadable body → no spurious content-type header is synthesized.
    expect('content-type' in (events[0]?.event.custom?.headers ?? {})).toBe(false);
  });

  it('records cant_read_data for a Request passed as input that carries a (stream) body', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    // A Request-like input (string url) whose body is an unreadable stream, with no init.
    await call({ url: 'https://r/', method: 'POST', body: { locked: false } });
    expect(events[0]?.event.custom?.no_body_reason).toBe('cant_read_data');
    expect('body' in customOf(events)).toBe(false);
  });

  it('captures no body or reason for a Request input that carries no body', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call({ url: 'https://r/', method: 'GET' }); // Request-like input, no body, no init
    expect('body' in customOf(events)).toBe(false);
    expect('no_body_reason' in customOf(events)).toBe(false);
  });

  it('does not treat a non-Request object input (no url) carrying a stray body as a request body', async () => {
    // A URL-like input has `href`, not `url`, and never carries a body — only a Request (string `url`)
    // is treated as a body carrier.
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call({ href: 'https://u/', body: { x: 1 } });
    expect('no_body_reason' in customOf(events)).toBe(false);
    expect('body' in customOf(events)).toBe(false);
  });

  it('omits both body and reason keys when there is no request body', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x', { method: 'GET' });
    expect('body' in customOf(events)).toBe(false);
    expect('no_body_reason' in customOf(events)).toBe(false);
  });

  it('treats an explicit null body as no body (omits both keys, not cant_read_data)', async () => {
    const { target, call } = harness(async () => okResponse());
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x', { method: 'POST', body: null });
    expect('body' in customOf(events)).toBe(false);
    expect('no_body_reason' in customOf(events)).toBe(false);
  });

  it('does not consume or replace the body passed to the underlying fetch', async () => {
    let seenInit: unknown;
    const { target, call } = harness(async (_input, init) => {
      seenInit = init;
      return okResponse();
    });
    const ic = createFetchInterceptor({ target });
    collect(ic);
    const init = { method: 'POST', body: 'original-payload' };
    await call('https://api/x', init);
    expect((seenInit as { body?: unknown }).body).toBe('original-payload'); // untouched
  });
});

describe('createFetchInterceptor — response body', () => {
  const TE = (
    globalThis as unknown as { TextEncoder: new () => { encode: (s: string) => Uint8Array } }
  ).TextEncoder;
  const RS = (globalThis as unknown as { ReadableStream: new (src: object) => unknown })
    .ReadableStream;

  // A real ReadableStream that emits each part (UTF-8) as its own chunk, then closes.
  const streamOf = (...parts: string[]): unknown => {
    const chunks = parts.map((p) => new TE().encode(p));
    let i = 0;
    return new RS({
      pull(c: { enqueue: (chunk: unknown) => void; close: () => void }) {
        if (i < chunks.length) {
          c.enqueue(chunks[i]);
          i += 1;
        } else {
          c.close();
        }
      },
    });
  };

  // A fake Response: `clone()` returns an object whose `body` getter yields `cloneBody()`. `bodyGuard`
  // (if given) replaces the ORIGINAL response.body getter to detect any direct (app-disturbing) read.
  const responseWith = (opts: {
    headers?: Record<string, string>;
    cloneBody?: () => unknown;
    noClone?: boolean;
    cloneThrows?: boolean;
    onOriginalBodyRead?: () => void;
  }): unknown => {
    const headers = {
      forEach: (cb: (v: string, k: string) => void) => {
        for (const [k, v] of Object.entries(opts.headers ?? {})) {
          cb(v, k);
        }
      },
    };
    const resp: Record<string, unknown> = {
      status: 200,
      statusText: 'OK',
      redirected: false,
      headers,
    };
    Object.defineProperty(resp, 'body', {
      get() {
        opts.onOriginalBodyRead?.();
        return null;
      },
    });
    if (opts.cloneThrows) {
      resp.clone = () => {
        throw new Error('already used');
      };
    } else if (!opts.noClone) {
      resp.clone = () => ({
        get body() {
          return opts.cloneBody ? opts.cloneBody() : null;
        },
      });
    }
    return resp;
  };

  const setTimeoutG = (
    globalThis as unknown as { setTimeout: (cb: () => void, ms: number) => void }
  ).setTimeout;
  const tick = () => new Promise<void>((r) => setTimeoutG(() => r(), 0));
  const settle = async (pred: () => boolean) => {
    for (let i = 0; i < 50 && !pred(); i++) {
      await tick();
    }
  };
  const overrideEvent = (events: Captured[]) =>
    events.find((e) => e.event.override === true)?.event;

  it('captures a response body via the clone as an override amendment event', async () => {
    const { target, call } = harness(async () =>
      responseWith({
        headers: { 'content-type': 'application/json' },
        cloneBody: () => streamOf('{"x":1}'),
      }),
    );
    const ic = createFetchInterceptor({ target, newId: () => 'r1', now: () => 7 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    const amend = overrideEvent(events);
    expect(amend?.id).toBe('r1');
    expect(amend?.type).toBe('complete');
    expect(amend?.custom?.body).toBe('{"x":1}');
    expect(amend?.custom?.headers).toEqual({ 'content-type': 'application/json' }); // CT for the gate
    expect('no_body_reason' in (amend?.custom ?? {})).toBe(false);
    // The immediate metadata `complete` (no override) is still emitted first, body-less.
    const meta = events.find((e) => e.stage === 'complete' && e.event.override !== true)?.event;
    expect('body' in (meta?.custom ?? {})).toBe(false);
  });

  it('accumulates a multi-chunk response body', async () => {
    const { target, call } = harness(async () =>
      responseWith({ cloneBody: () => streamOf('ab', 'cd', 'ef') }),
    );
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.body).toBe('abcdef');
  });

  it('drops an over-cap response body (bounded read) as size_too_large', async () => {
    const { target, call } = harness(async () =>
      responseWith({ cloneBody: () => streamOf('way too long') }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('size_too_large');
    expect('body' in (overrideEvent(events)?.custom ?? {})).toBe(false);
  });

  it('cancels the reader when stopping early on an over-cap body (releases the tee branch)', async () => {
    const cancel = vi.fn(() => Promise.resolve());
    let calls = 0;
    const { target, call } = harness(async () =>
      responseWith({
        cloneBody: () => ({
          getReader: () => ({
            read: () => {
              calls += 1;
              // Always returns a 4-byte chunk, never done → only the cap stops it.
              return Promise.resolve({ done: false, value: new TE().encode('abcd') });
            },
            cancel,
          }),
        }),
      }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('size_too_large');
    expect(cancel).toHaveBeenCalledTimes(1); // stopped and released, did not drain the stream
    expect(calls).toBeLessThan(5); // bounded — did not read the (infinite) stream to completion
  });

  /**
   * The over-cap reason must be reported even when `cancel()` NEVER SETTLES.
   *
   * This is the real behaviour of the stream we read, not a hypothetical. The bounded read runs on
   * `response.clone()`, and a clone is a tee BRANCH: per the WHATWG `ReadableStreamTee` algorithm a
   * branch's `cancel()` only settles once BOTH branches are cancelled or consumed. So whenever the
   * application ignores the response body — a fire-and-forget POST, a request made for its status alone —
   * the cancel is still pending, forever. Measured against a real `Response.clone()`, and against a
   * literal `.tee()`, so it is the spec algorithm rather than one runtime's quirk.
   *
   * Awaiting it therefore lost the amendment entirely: the entry carried neither `body` nor
   * `no_body_reason`, so "we refused to read this" became indistinguishable from "there was nothing to
   * read", and a pending promise plus a locked reader were retained for the life of the page. Every
   * existing test here used a `cancel` that resolves immediately, which mocks the hazard away.
   */
  it('reports the over-cap reason even when cancel() never settles (the tee-branch case)', async () => {
    const { target, call } = harness(async () =>
      responseWith({
        cloneBody: () => ({
          getReader: () => ({
            read: () => Promise.resolve({ done: false, value: new TE().encode('abcdefgh') }),
            cancel: () => new Promise<void>(() => {}), // never settles, exactly like an un-drained tee
          }),
        }),
      }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('size_too_large');
  });

  /** Same hazard on the READ-ERROR path, where `cant_read_data` would be lost the same way. */
  it('reports cant_read_data even when cancel() never settles', async () => {
    const { target, call } = harness(async () =>
      responseWith({
        cloneBody: () => ({
          getReader: () => ({
            read: () => Promise.reject(new Error('stream broke')),
            cancel: () => new Promise<void>(() => {}),
          }),
        }),
      }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('cant_read_data');
  });

  /** The reader is released on the READ-ERROR path too, or a broken stream leaks its lock. */
  it('releases the reader when the read fails', async () => {
    const cancel = vi.fn(() => Promise.resolve());
    const { target, call } = harness(async () =>
      responseWith({
        cloneBody: () => ({
          getReader: () => ({ read: () => Promise.reject(new Error('broke')), cancel }),
        }),
      }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('cant_read_data');
    expect(cancel, 'the reader was not released after a read error').toHaveBeenCalledTimes(1);
  });

  /**
   * A reader that has already errored can throw SYNCHRONOUSLY from `cancel()` rather than returning a
   * rejected promise. Release is best-effort cleanup — it must never become the thing that breaks the
   * capture, or a broken stream would cost the whole entry instead of just its body.
   */
  it('survives a reader whose cancel() throws synchronously', async () => {
    const throwingCancel = () => {
      throw new TypeError('reader is already released');
    };
    const { target, call } = harness(async () =>
      responseWith({
        cloneBody: () => ({
          getReader: () => ({
            read: () => Promise.resolve({ done: false, value: new TE().encode('abcdefgh') }),
            cancel: throwingCancel as unknown as () => Promise<void>,
          }),
        }),
      }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('size_too_large');
  });

  /**
   * `cancel()` may also return a REJECTED promise (a stream errored while being torn down). Release is
   * best-effort, so the rejection is swallowed — but it must be swallowed, not left unhandled: an
   * unhandled rejection in a page the SDK merely observes is exactly the kind of noise the SDK must never make.
   */
  it('swallows a cancel() that rejects, without an unhandled rejection', async () => {
    // This tier has no Node or DOM lib (it is runtime-portable), so the host hooks come through a cast.
    const host = globalThis as unknown as {
      process: {
        on(event: string, listener: (reason: unknown) => void): void;
        off(event: string, listener: (reason: unknown) => void): void;
      };
      setTimeout(fn: () => void, ms: number): unknown;
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    host.process.on('unhandledRejection', onUnhandled);
    try {
      const { target, call } = harness(async () =>
        responseWith({
          cloneBody: () => ({
            getReader: () => ({
              read: () => Promise.resolve({ done: false, value: new TE().encode('abcdefgh') }),
              cancel: () => Promise.reject(new Error('stream already errored')),
            }),
          }),
        }),
      );
      const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
      const events = collect(ic);
      await call('https://api/x');
      await settle(() => overrideEvent(events) !== undefined);
      expect(overrideEvent(events)?.custom?.no_body_reason).toBe('size_too_large');
      await new Promise((r) => host.setTimeout(() => r(undefined), 10)); // let it surface
      expect(unhandled, 'the cancel rejection was left unhandled').toEqual([]);
    } finally {
      host.process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps a body exactly at the byte cap', async () => {
    const { target, call } = harness(async () =>
      responseWith({ cloneBody: () => streamOf('12345') }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 5 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.body).toBe('12345');
  });

  it('fast-skips reading entirely when Content-Length already exceeds the cap', async () => {
    const readGuard = vi.fn();
    const { target, call } = harness(async () =>
      responseWith({
        headers: { 'Content-Length': '999999' }, // capitalized → exercises case-insensitive lookup
        cloneBody: () => ({
          getReader: () => {
            readGuard();
            throw new Error('must not read');
          },
        }),
      }),
    );
    const ic = createFetchInterceptor({ target, maxBodyBytes: 100 });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('size_too_large');
    expect(readGuard).not.toHaveBeenCalled(); // never touched the stream
  });

  it('emits no amendment when the response has no body (e.g. 204)', async () => {
    const { target, call } = harness(async () => responseWith({ cloneBody: () => null }));
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x');
    await tick();
    await tick();
    expect(overrideEvent(events)).toBeUndefined();
    expect(events.map((e) => e.stage)).toEqual(['before', 'complete']);
  });

  it('does not read or clone when captureBodies is off', async () => {
    let cloned = 0;
    const { target, call } = harness(async () =>
      responseWith({
        cloneBody: () => {
          cloned += 1;
          return streamOf('x');
        },
      }),
    );
    const ic = createFetchInterceptor({ target, captureBodies: false });
    const events = collect(ic);
    await call('https://api/x');
    await tick();
    await tick();
    expect(cloned).toBe(0);
    expect(overrideEvent(events)).toBeUndefined();
  });

  it('reports cant_read_data when the stream read rejects', async () => {
    const { target, call } = harness(async () =>
      responseWith({
        cloneBody: () => ({
          getReader: () => ({
            read: () => Promise.reject(new Error('boom')),
            cancel: () => Promise.resolve(),
          }),
        }),
      }),
    );
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('cant_read_data');
  });

  it('reports cant_read_data when the clone body is not a readable stream', async () => {
    const { target, call } = harness(async () => responseWith({ cloneBody: () => ({}) })); // no getReader
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x');
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.no_body_reason).toBe('cant_read_data');
  });

  it('reports cant_read_data when TextDecoder is unavailable', async () => {
    const slot = globalThis as unknown as { TextDecoder?: unknown };
    const saved = slot.TextDecoder;
    slot.TextDecoder = undefined;
    try {
      const { target, call } = harness(async () =>
        responseWith({ cloneBody: () => streamOf('hi') }),
      );
      const ic = createFetchInterceptor({ target });
      const events = collect(ic);
      await call('https://api/x');
      await settle(() => overrideEvent(events) !== undefined);
      expect(overrideEvent(events)?.custom?.no_body_reason).toBe('cant_read_data');
    } finally {
      slot.TextDecoder = saved;
    }
  });

  it('emits no amendment when the response cannot be cloned', async () => {
    const { target, call } = harness(async () =>
      responseWith({ noClone: true, cloneBody: () => streamOf('x') }),
    );
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x');
    await tick();
    await tick();
    expect(overrideEvent(events)).toBeUndefined();
  });

  it('emits no amendment when clone() throws (e.g. body already used)', async () => {
    const { target, call } = harness(async () => responseWith({ cloneThrows: true }));
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    await call('https://api/x');
    await tick();
    await tick();
    expect(overrideEvent(events)).toBeUndefined();
  });

  it('reads only the clone, never the original response body (no app disturbance)', async () => {
    let originalRead = 0;
    const resp = responseWith({
      cloneBody: () => streamOf('safe'),
      onOriginalBodyRead: () => {
        originalRead += 1;
      },
    });
    const { target, call } = harness(async () => resp);
    const ic = createFetchInterceptor({ target });
    const events = collect(ic);
    const result = await call('https://api/x');
    expect(result).toBe(resp); // original response returned unchanged
    await settle(() => overrideEvent(events) !== undefined);
    expect(overrideEvent(events)?.custom?.body).toBe('safe');
    expect(originalRead).toBe(0); // the SDK never touched response.body
  });
});

describe('createFetchInterceptor — default global target', () => {
  it('wraps globalThis.fetch when no target is given', async () => {
    const slot = globalThis as unknown as { fetch?: FetchFn };
    const real = slot.fetch;
    const resp = okResponse();
    slot.fetch = async () => resp;
    try {
      const ic = createFetchInterceptor({ now: () => 0, newId: () => 'g' });
      const events = collect(ic); // activates → wraps globalThis.fetch
      const result = await (slot.fetch as FetchFn)('https://g/');
      expect(result).toBe(resp);
      expect(events.map((e) => e.stage)).toEqual(['before', 'complete']);
      expect(events[0]?.event.url).toBe('https://g/');
    } finally {
      slot.fetch = real;
    }
  });
});

describe('createFetchInterceptor — activation', () => {
  it('wraps the target fetch on activate and restores it on the last unsubscribe', () => {
    const impl: FetchFn = async () => okResponse();
    const { target } = harness(impl);
    const ic = createFetchInterceptor({ target });
    const off = ic.onAny(() => {});
    expect(target.get()).not.toBe(impl); // wrapped while active
    off();
    expect(target.get()).toBe(impl); // restored when idle
  });

  it('is a safe no-op when the target has no fetch to wrap', () => {
    const target: FetchTarget = {
      get: () => undefined,
      set: () => {
        throw new Error('must not install a wrapper when there is no fetch');
      },
    };
    const ic = createFetchInterceptor({ target });
    expect(() => ic.onAny(() => {})).not.toThrow();
  });
});

describe('createFetchInterceptor — request decorators (the transformer seam)', () => {
  // A target whose impl records exactly what the wrapped fetch passed through to the real fetch.
  const recording = () => {
    let received: { input: unknown; init: unknown } | undefined;
    const h = harness(async (input, init) => {
      received = { input, init };
      return okResponse();
    });
    return { ...h, received: () => received };
  };

  it('does NOT alter the outgoing request when no decorator is registered (observe-only)', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic); // activate
    const init = { method: 'GET', headers: { a: '1' } };
    await call('https://api/x', init);
    expect(received()?.input).toBe('https://api/x');
    expect(received()?.init).toBe(init); // the SAME object — byte-identical passthrough
  });

  it('applies a decorator: injects headers into the outgoing request AND the captured event (truthful capture)', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    ic.addRequestDecorator((req) => ({ traceparent: `00-${req.url.length}` }));
    await call('https://api/x', { method: 'POST', headers: { authorization: 's' } });
    expect((received()?.init as { headers: unknown }).headers).toEqual({
      authorization: 's',
      traceparent: '00-13',
    }); // original header + injected one on the WIRE
    expect(events[0]?.event.custom?.headers).toEqual({ authorization: 's', traceparent: '00-13' }); // captured matches the wire
  });

  it("a THROWING decorator never fails the app's fetch: the request goes out untouched", async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const events = collect(ic);
    ic.addRequestDecorator(() => {
      throw new Error('decorator bug');
    });
    const init = { method: 'GET', headers: { a: '1' } };
    await expect(call('https://api/x', init)).resolves.toBeDefined();
    expect(received()?.init).toBe(init); // nothing applicable → the SAME object, byte-identical passthrough
    expect(events[0]?.event.custom?.headers).toEqual({ a: '1' });
  });

  // Review on #345: activation probes the wrapper (core's markSdkWrapper) with a phantom `GET about:blank`. A registered decorator is
  // a public seam with side effects of its own (a metric, a span): it never hears of the probe, however often capture re-activates.
  it("activation (and re-activation) never runs a decorator: only the application's requests do", async () => {
    const { target, call } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const decorator = vi.fn(() => undefined);
    ic.addRequestDecorator(decorator);
    const off = ic.onAny(() => {});
    off();
    ic.onAny(() => {});
    expect(decorator).not.toHaveBeenCalled();
    await call('https://api/x');
    expect(decorator).toHaveBeenCalledTimes(1);
  });

  it('a probe taken later (#922: a script that defers them) runs no decorator and emits nothing either', () => {
    const { target } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    const decorator = vi.fn(() => undefined);
    ic.addRequestDecorator(decorator);
    deferSdkProbes();
    let events: ReturnType<typeof collect>;
    try {
      events = collect(ic);
    } finally {
      deferSdkProbes(false);
    }
    // whoever builds a crash takes what was put by
    buildCrashJson(new Error('x'));
    expect(decorator).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('passes the request url/method/headers to the decorator', async () => {
    const seen: unknown[] = [];
    const { target, call } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic);
    ic.addRequestDecorator((req) => {
      seen.push({ url: req.url, method: req.method, headers: { ...req.headers } });
      return undefined;
    });
    await call('https://api/y', { method: 'put', headers: { x: '1' } });
    expect(seen[0]).toEqual({ url: 'https://api/y', method: 'PUT', headers: { x: '1' } });
  });

  it('leaves the outgoing request unchanged when the decorator returns nothing', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic);
    const init = { headers: { a: '1' } };
    ic.addRequestDecorator(() => undefined);
    await call('https://api/x', init);
    expect(received()?.init).toBe(init); // no additions → untouched (same ref)
  });

  it('does NOT decorate the SDK’s own internal requests (X-Bugsee-Internal)', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic);
    ic.addRequestDecorator(() => ({ traceparent: 'X' }));
    const init = { headers: { 'x-bugsee-internal': '1' } };
    await call('https://api/x', init);
    expect(received()?.init).toBe(init); // SDK traffic passes through untouched (no traceparent)
  });

  it('stops applying a decorator after unsubscribe', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic);
    const off = ic.addRequestDecorator(() => ({ traceparent: 'X' }));
    off();
    const init = { headers: {} };
    await call('https://api/x', init);
    expect(received()?.init).toBe(init); // no longer decorated
  });

  it('a second unsubscribe of the same decorator is a harmless no-op', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic);
    const off = ic.addRequestDecorator(() => ({ traceparent: 'X' }));
    off();
    off(); // already removed → indexOf returns -1, nothing to splice
    const init = { headers: {} };
    await call('https://api/x', init);
    expect(received()?.init).toBe(init);
  });

  it('merges multiple decorators (later wins on a key collision)', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic);
    ic.addRequestDecorator(() => ({ a: '1', shared: 'first' }));
    ic.addRequestDecorator(() => ({ b: '2', shared: 'second' }));
    await call('https://api/x', {});
    expect((received()?.init as { headers: unknown }).headers).toEqual({
      a: '1',
      b: '2',
      shared: 'second',
    });
  });

  it('builds an init with headers when the call had none', async () => {
    const { target, call, received } = recording();
    const ic = createFetchInterceptor({ now: () => 1, newId: () => 'r1', target });
    collect(ic);
    ic.addRequestDecorator(() => ({ traceparent: 'X' }));
    await call('https://api/x'); // no init at all
    expect(received()?.init).toEqual({ headers: { traceparent: 'X' } });
  });
});

describe('createFetchInterceptor — a page library that wrapped over ours (#757)', () => {
  // A page library (Sentry, an analytics SDK, a mock) wraps the installed fetch AFTER the SDK did.
  const pageWraps = (h: ReturnType<typeof harness>) => {
    const ours = h.target.get() as FetchFn;
    const calls: string[] = [];
    const page: FetchFn = (input, init) => {
      calls.push('page');
      return ours(input, init);
    };
    h.target.set(page);
    return { page, calls };
  };

  it('a release leaves the page wrapper installed (it is not overwritten with the native fetch)', async () => {
    const h = harness(async () => okResponse());
    const ic = createFetchInterceptor({ newId: () => 'r', target: h.target });
    const off = ic.onAny(() => undefined);
    const { page, calls } = pageWraps(h);
    off();
    expect(h.target.get()).toBe(page);
    await h.call('https://api/x');
    expect(calls).toEqual(['page']); // the page library still works, and still reaches the native fetch
  });

  it('what stays installed is an inert pass-through: nothing is captured and no decorator runs while released', async () => {
    const seen: string[] = [];
    const h = harness(async (_i, init) => {
      seen.push(JSON.stringify(init ?? null));
      return okResponse();
    });
    const ic = createFetchInterceptor({ newId: () => 'r', target: h.target });
    const decorated = vi.fn(() => ({ 'x-added': '1' }));
    (ic as unknown as { addRequestDecorator(d: unknown): void }).addRequestDecorator(decorated);
    const events: string[] = [];
    const off = ic.onAny((stage) => events.push(stage));
    pageWraps(h);
    off();
    decorated.mockClear();
    events.length = 0;
    await h.call('https://api/x', { method: 'POST' });
    expect(events).toEqual([]);
    expect(decorated).not.toHaveBeenCalled();
    expect(seen).toEqual(['{"method":"POST"}']); // the init reached the native fetch untouched
  });

  it('the next activation re-adopts the wrapper: one request is captured once, not twice, and the page wrapper stays installed', async () => {
    const h = harness(async () => okResponse());
    const ic = createFetchInterceptor({ newId: () => 'r', target: h.target });
    const off = ic.onAny(() => undefined);
    const { page } = pageWraps(h);
    off();
    const events: string[] = [];
    const off2 = ic.onAny((stage) => events.push(stage));
    expect(h.target.get()).toBe(page); // not wrapped a second time
    await h.call('https://api/x');
    expect(events).toEqual(['before', 'complete']);
    off2();
    expect(h.target.get()).toBe(page);
  });

  it('when the page unwraps itself the next release restores the native fetch (the off/on/off cycle ends clean)', async () => {
    const h = harness(async () => okResponse());
    const ic = createFetchInterceptor({ newId: () => 'r', target: h.target });
    const off = ic.onAny(() => undefined);
    const ours = h.target.get();
    const { page } = pageWraps(h);
    off();
    expect(h.target.get()).toBe(page);
    h.target.set(ours as FetchFn); // the page library removed its wrapper again
    const off2 = ic.onAny(() => undefined);
    expect(h.target.get()).toBe(ours); // re-adopted, still ours
    off2();
    expect(h.target.get()).toBe(h.original); // now it is the installed value: the release restores the native fetch
  });

  it('a plain off/on/off cycle (no page wrapper) wraps and restores every time', () => {
    const h = harness(async () => okResponse());
    const ic = createFetchInterceptor({ newId: () => 'r', target: h.target });
    for (let i = 0; i < 3; i++) {
      const off = ic.onAny(() => undefined);
      expect(h.target.get()).not.toBe(h.original);
      off();
      expect(h.target.get()).toBe(h.original);
    }
  });

  it('when the page dropped every wrapper (the native fetch is installed again) the next activation puts ours back', async () => {
    const h = harness(async () => okResponse());
    const ic = createFetchInterceptor({ newId: () => 'r', target: h.target });
    const off = ic.onAny(() => undefined);
    pageWraps(h);
    off();
    h.target.set(h.original); // the page library removed its wrapper and ours with it
    const events: string[] = [];
    ic.onAny((stage) => events.push(stage));
    expect(h.target.get()).not.toBe(h.original);
    await h.call('https://api/x');
    expect(events).toEqual(['before', 'complete']);
  });
});
