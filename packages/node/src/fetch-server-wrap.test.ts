import type { BugseeClient } from '@bugsee/core';
import type { Transaction } from '@bugsee/performance';
import { describe, expect, it, vi } from 'vitest';
import {
  createDeferredErrors,
  type FetchHandler,
  type FetchRequestLike,
  wrapFetchHandler,
} from './fetch-server-wrap';
import { createNodeRequestContextStore, type RequestContextStore } from './request-context-store';

// Fully conforming — deliberately NOT cast (`as unknown as Transaction`/`as Transaction`). Left as a
// bare object literal assigned to a `Transaction`-typed const, tsc's excess/missing-property check on a
// fresh object literal rejects this double at authoring time (a CI gate) the moment `Transaction` grows a
// member this doesn't implement.
const fakeTxn = (): Transaction => {
  const txn: Transaction = {
    getTraceId: () => 'trace-1',
    getSpanId: () => 'span-1',
    isSampled: () => true,
    isFinished: vi.fn(() => false),
    setName: vi.fn(() => txn),
    setDescription: vi.fn(() => txn),
    setAttribute: vi.fn(() => txn),
    setStatus: vi.fn(() => txn),
    startChildSpan: vi.fn(() => txn),
    recordChildSpan: vi.fn(),
    getStatus: () => 'OK',
    getOperation: () => 'http.server',
    getDescription: () => undefined,
    // Required so finishWith's manual-rename check (transaction.getAttributes()) runs for real
    // instead of falling through a defensive catch — see server-instrument.ts's `manuallyRenamed` read.
    getAttributes: vi.fn(() => ({})),
    getName: () => 'name',
    finish: vi.fn(),
  };
  return txn;
};

const fakeClient = (opts: {
  store?: RequestContextStore;
  perf?: { startTransaction: ReturnType<typeof vi.fn> };
  logException?: ReturnType<typeof vi.fn>;
}): BugseeClient =>
  ({
    getServiceProvider: () => ({ getImmediate: () => opts.store ?? undefined }),
    ext: () => {
      if (!opts.perf) throw new Error('no performance extension');
      return opts.perf;
    },
    logException: opts.logException ?? vi.fn(() => Promise.resolve()),
  }) as unknown as BugseeClient;

const makeReq = (
  method: string,
  url: string,
  headers: Record<string, string> = {},
): FetchRequestLike => ({
  method,
  url,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
});

describe('wrapFetchHandler', () => {
  it('opens a context for the handler and finishes OK from the Response status', async () => {
    const store = createNodeRequestContextStore();
    const txn = fakeTxn();
    const startTransaction = vi.fn(() => txn);
    const client = fakeClient({ store, perf: { startTransaction } });
    let ctxDuring: string | undefined;
    const handler = wrapFetchHandler(
      async (req) => {
        ctxDuring = store.getCurrent()?.contextId;
        expect(req.method).toBe('POST');
        return { status: 204 };
      },
      { getClient: () => client, newContextId: () => 'cid' },
    );
    const res = await handler(makeReq('POST', '/o/7?x=1'));
    expect(res).toEqual({ status: 204 });
    expect(ctxDuring).toBe('cid'); // context active during the native handler
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'POST /o/7', operation: 'http.server' }), // query stripped for name
    );
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 204);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  // Round 23 (item 3): the options were handed RAW to `runServerRequest` on every request. Read ONCE, guarded, at wrap time now: a
  // hostile argument counts as no options, and a throwing getter loses only its own key (told once to the onError that can be read).
  describe('a hostile options argument (round 23)', () => {
    const revoked = (): object => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    };
    const allTrapsThrow = (): object =>
      new Proxy(
        {},
        {
          get() {
            throw new Error('getter boom');
          },
          ownKeys() {
            throw new Error('keys boom');
          },
          getOwnPropertyDescriptor() {
            throw new Error('desc boom');
          },
        },
      );
    it.each([
      ['null', () => null],
      ['a revoked Proxy', revoked],
      ['a Proxy whose every trap throws', allTrapsThrow],
    ])('with %s: wraps, and every request runs the handler and returns its Response', async (_n, make) => {
      let handler: ReturnType<typeof wrapFetchHandler> | undefined;
      expect(() => {
        handler = wrapFetchHandler(async () => ({ status: 201 }), make() as never);
      }).not.toThrow();
      await expect(handler?.(makeReq('GET', '/x'))).resolves.toEqual({ status: 201 });
    });

    it('a throwing getter loses only its own key: still instrumented through the client it CAN read, told ONCE at wrap time', async () => {
      const txn = fakeTxn();
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
      const onError = vi.fn();
      const options = Object.defineProperty({ getClient: () => client, onError }, 'shouldReport', {
        enumerable: true,
        get() {
          throw new Error('hostile shouldReport');
        },
      });
      const handler = wrapFetchHandler(async () => ({ status: 202 }), options as never);
      await handler(makeReq('GET', '/x'));
      await handler(makeReq('GET', '/y'));
      expect(txn.finish).toHaveBeenCalledTimes(2);
      expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
        'wrapFetchHandler: ignoring options that cannot be read: `shouldReport`',
      ]);
    });

    it('reads its options ONCE, at wrap time (not again per request)', async () => {
      let reads = 0;
      const options = {
        get getClient() {
          reads++;
          return () => undefined;
        },
      };
      const handler = wrapFetchHandler(async () => ({ status: 200 }), options);
      await handler(makeReq('GET', '/a'));
      await handler(makeReq('GET', '/b'));
      expect(reads).toBe(1);
    });
  });

  it('finishes ERROR from a returned 5xx Response status (no throw)', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const handler = wrapFetchHandler(async () => ({ status: 503 }), { getClient: () => client });
    await handler(makeReq('GET', '/x'));
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 503);
    expect(txn.finish).toHaveBeenCalledWith('ERROR'); // status>=500 → ERROR even on a normal return
  });

  it('writes the BE→FE return headers onto the returned Response (traceResponse opted in)', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const setHeaders: Record<string, string> = {};
    const handler = wrapFetchHandler(
      async () => ({
        status: 200,
        headers: {
          set: (n: string, v: string) => {
            setHeaders[n] = v;
          },
        },
      }),
      { getClient: () => client, traceResponse: { traceresponse: true, serverTiming: true } },
    );
    await handler(makeReq('GET', '/x'));
    expect(setHeaders).toEqual({
      traceresponse: '00-trace-1-span-1-01',
      'Server-Timing': 'traceparent;desc="00-trace-1-span-1-01"',
    });
  });

  it('writes the return headers by default (traceResponse unset, #573)', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const setHeaders: Record<string, string> = {};
    const handler = wrapFetchHandler(
      async () => ({
        status: 200,
        headers: {
          set: (n: string, v: string) => {
            setHeaders[n] = v;
          },
        },
      }),
      { getClient: () => client },
    );
    await handler(makeReq('GET', '/x'));
    expect(setHeaders).toEqual({
      traceresponse: '00-trace-1-span-1-01',
      'Server-Timing': 'traceparent;desc="00-trace-1-span-1-01"',
    });
  });

  it('leaves a traceresponse the app already set on the returned Response (singleton, has())', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const set: Record<string, string> = {};
    const handler = wrapFetchHandler(
      async () => ({
        status: 200,
        headers: {
          has: (n: string) => n === 'traceresponse',
          set: (n: string, v: string) => {
            set[n] = v;
          },
        },
      }),
      { getClient: () => client },
    );
    await handler(makeReq('GET', '/x'));
    expect(set).toEqual({ 'Server-Timing': 'traceparent;desc="00-trace-1-span-1-01"' });
  });

  it('a REUSED Response gets the CURRENT trace context each request, never accumulating entries (real Headers)', async () => {
    let n = 0;
    const client = fakeClient({
      perf: {
        startTransaction: vi.fn(() => {
          n += 1;
          return { ...fakeTxn(), getSpanId: () => `span-${n}` };
        }),
      },
    });
    const shared = new Response(null, { status: 404, headers: { 'Server-Timing': 'app;dur=1' } });
    shared.headers.set('traceresponse', 'app-upstream');
    const handler = wrapFetchHandler(async () => shared, { getClient: () => client });
    for (let i = 0; i < 3; i++) await handler(makeReq('GET', '/x'));
    expect(shared.headers.get('Server-Timing')).toBe(
      'app;dur=1, traceparent;desc="00-trace-1-span-3-01"',
    );
    // the app's own upstream traceresponse is never replaced
    expect(shared.headers.get('traceresponse')).toBe('app-upstream');
  });

  it('a REUSED Response with no app traceresponse refreshes ours each request', async () => {
    let n = 0;
    const client = fakeClient({
      perf: {
        startTransaction: vi.fn(() => {
          n += 1;
          return { ...fakeTxn(), getSpanId: () => `span-${n}` };
        }),
      },
    });
    const shared = new Response(null, { status: 404 });
    const handler = wrapFetchHandler(async () => shared, { getClient: () => client });
    for (let i = 0; i < 3; i++) await handler(makeReq('GET', '/x'));
    expect(shared.headers.get('traceresponse')).toBe('00-trace-1-span-3-01');
    expect(shared.headers.get('Server-Timing')).toBe('traceparent;desc="00-trace-1-span-3-01"');
  });

  it('an app Server-Timing on a real Response is kept with ours added', async () => {
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
    const handler = wrapFetchHandler(
      async () => new Response('x', { headers: { 'Server-Timing': 'db;dur=5' } }),
      { getClient: () => client },
    );
    const res = (await handler(makeReq('GET', '/x'))) as Response;
    expect(res.headers.get('Server-Timing')).toBe(
      'db;dur=5, traceparent;desc="00-trace-1-span-1-01"',
    );
  });

  describe('a reused Response (real Headers)', () => {
    it('request B without a transaction takes request A ids back off the shared Response', async () => {
      let has = true;
      const real = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const none = fakeClient({});
      const shared = new Response(null, {
        status: 404,
        headers: { 'Server-Timing': 'app;dur=1' },
      });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => (has ? real : none),
      });
      await handler(makeReq('GET', '/a'));
      expect(shared.headers.get('traceresponse')).toBe('00-trace-1-span-1-01');
      has = false;
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.has('traceresponse')).toBe(false);
      expect(shared.headers.get('Server-Timing')).toBe('app;dur=1'); // the app's own entry survives
      // a Server-Timing that was ONLY ours is deleted, not left empty
      const only = new Response(null, { status: 404 });
      const h2 = wrapFetchHandler(async () => only, { getClient: () => (has ? real : none) });
      has = true;
      await h2(makeReq('GET', '/a'));
      has = false;
      await h2(makeReq('GET', '/b'));
      expect(only.headers.has('Server-Timing')).toBe(false);
    });

    it('an app entry equal to one of OUR Timing-Allow-Origin parts is kept (each part removed once)', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const shared = new Response(null, {
        status: 404,
        headers: { 'Timing-Allow-Origin': 'https://a.test' },
      });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => client,
        traceResponse: { timingAllowOrigin: ['https://a.test', 'https://b.test'] },
      });
      await handler(makeReq('GET', '/x'));
      await handler(makeReq('GET', '/x'));
      expect(shared.headers.get('Timing-Allow-Origin')).toBe(
        'https://a.test, https://a.test, https://b.test',
      );
    });

    it('an app that deleted our Server-Timing between requests leaves no blank entry behind', async () => {
      let has = true;
      const real = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const none = fakeClient({});
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => (has ? real : none),
      });
      await handler(makeReq('GET', '/a'));
      shared.headers.set('Server-Timing', ', app;dur=1'); // as if the app rewrote it around a blank part
      has = false;
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.get('Server-Timing')).toBe('app;dur=1');
    });

    it('an app traceresponse set after ours is NOT deleted when a later request carries no headers', async () => {
      let has = true;
      const real = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const none = fakeClient({});
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => (has ? real : none),
      });
      await handler(makeReq('GET', '/a'));
      shared.headers.set('traceresponse', 'app-own');
      has = false;
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.get('traceresponse')).toBe('app-own');
    });

    it('a Timing-Allow-Origin with surrounding blanks still does not accumulate on a reused Response', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => client,
        traceResponse: { timingAllowOrigin: 'https://a.test ' },
      });
      for (let i = 0; i < 3; i++) await handler(makeReq('GET', '/x'));
      expect(shared.headers.get('Timing-Allow-Origin')).toBe('https://a.test');
    });

    it('A (headers) then B (none) then C (headers): C carries ours again', async () => {
      let has = true;
      const real = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const none = fakeClient({});
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => (has ? real : none),
      });
      await handler(makeReq('GET', '/a'));
      has = false;
      await handler(makeReq('GET', '/b'));
      has = true;
      await handler(makeReq('GET', '/c'));
      expect(shared.headers.get('traceresponse')).toBe('00-trace-1-span-1-01');
      expect(shared.headers.get('Server-Timing')).toBe('traceparent;desc="00-trace-1-span-1-01"');
    });

    it('an app traceresponse we left alone, then deleted by the app, gets ours on the next request', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const shared = new Response(null, { status: 404 });
      shared.headers.set('traceresponse', 'app-own');
      const handler = wrapFetchHandler(async () => shared, { getClient: () => client });
      await handler(makeReq('GET', '/a'));
      expect(shared.headers.get('traceresponse')).toBe('app-own');
      shared.headers.delete('traceresponse');
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.get('traceresponse')).toBe('00-trace-1-span-1-01');
    });

    it('a reused headers object WITHOUT get(): the list entry is appended, never dropped', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const appended: string[] = [];
      const headers = {
        set: () => {},
        append: (n: string, v: string) => {
          if (n === 'Server-Timing') appended.push(v);
        },
      };
      const handler = wrapFetchHandler(async () => ({ status: 200, headers }), {
        getClient: () => client,
      });
      await handler(makeReq('GET', '/a'));
      await handler(makeReq('GET', '/b'));
      expect(appended).toHaveLength(2);
    });

    it('a reused headers object WITHOUT get(): a take-back never deletes the app list entry', async () => {
      let has = true;
      const real = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const none = fakeClient({});
      const store: Record<string, string> = { 'Server-Timing': 'app;dur=1' };
      const headers = {
        set: (n: string, v: string) => {
          store[n] = v;
        },
        append: (n: string, v: string) => {
          store[n] = n in store ? `${store[n]}, ${v}` : v;
        },
        delete: (n: string) => {
          delete store[n];
        },
      };
      const handler = wrapFetchHandler(async () => ({ status: 200, headers }), {
        getClient: () => (has ? real : none),
      });
      await handler(makeReq('GET', '/a'));
      has = false;
      await handler(makeReq('GET', '/b'));
      expect(store['Server-Timing']).toContain('app;dur=1');
    });

    it('our traceresponse deleted by the app is restored on the next request (serverTiming off)', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => client,
        traceResponse: { serverTiming: false },
      });
      await handler(makeReq('GET', '/a'));
      shared.headers.delete('traceresponse');
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.get('traceresponse')).toBe('00-trace-1-span-1-01');
    });

    it('a reused response whose app deleted our list header gets just ours back / nothing on a take-back', async () => {
      let has = true;
      const real = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const none = fakeClient({});
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => (has ? real : none),
      });
      await handler(makeReq('GET', '/a'));
      shared.headers.delete('Server-Timing');
      await handler(makeReq('GET', '/b')); // still instrumented: ours only, no stray entry
      expect(shared.headers.get('Server-Timing')).toBe('traceparent;desc="00-trace-1-span-1-01"');
      shared.headers.delete('Server-Timing');
      has = false;
      await handler(makeReq('GET', '/c')); // take-back of an already deleted header leaves it absent
      expect(shared.headers.has('Server-Timing')).toBe(false);
    });

    it('a take-back leaves two or more app parts joined with ", "', async () => {
      let has = true;
      const real = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const none = fakeClient({});
      const shared = new Response(null, { status: 404, headers: { 'Server-Timing': 'a, b' } });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => (has ? real : none),
      });
      await handler(makeReq('GET', '/a'));
      has = false;
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.get('Server-Timing')).toBe('a, b');
    });

    it('without get(): an app traceresponse set after ours is kept (has() decides)', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const store: Record<string, string> = {};
      const headers = {
        set: (n: string, v: string) => {
          store[n] = v;
        },
        has: (n: string) => n in store,
      };
      const handler = wrapFetchHandler(async () => ({ status: 200, headers }), {
        getClient: () => client,
        traceResponse: { serverTiming: false },
      });
      await handler(makeReq('GET', '/a'));
      store.traceresponse = 'app';
      await handler(makeReq('GET', '/b'));
      expect(store.traceresponse).toBe('app');
    });

    it('without get(): a singleton that is ABSENT is written (has() false), and with neither get nor has it is refreshed', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const store: Record<string, string> = {};
      const withHas = {
        set: (n: string, v: string) => {
          store[n] = v;
        },
        has: (n: string) => n in store,
      };
      const handler = wrapFetchHandler(async () => ({ status: 200, headers: withHas }), {
        getClient: () => client,
        traceResponse: { serverTiming: false },
      });
      await handler(makeReq('GET', '/a'));
      delete store.traceresponse; // the app removed ours
      await handler(makeReq('GET', '/b'));
      expect(store.traceresponse).toBe('00-trace-1-span-1-01');
      const writes: string[] = [];
      const bare = {
        set: (_n: string, v: string) => {
          writes.push(v);
        },
      };
      const h2 = wrapFetchHandler(async () => ({ status: 200, headers: bare }), {
        getClient: () => client,
        traceResponse: { serverTiming: false },
      });
      await h2(makeReq('GET', '/a'));
      await h2(makeReq('GET', '/b'));
      expect(writes).toHaveLength(2);
    });

    it('an app that changed traceresponse since we wrote it keeps its value', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, { getClient: () => client });
      await handler(makeReq('GET', '/a'));
      shared.headers.set('traceresponse', 'app-own');
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.get('traceresponse')).toBe('app-own');
    });

    it('a multi-origin Timing-Allow-Origin on a reused Response is replaced, not accumulated', async () => {
      const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
      const shared = new Response(null, { status: 404 });
      const handler = wrapFetchHandler(async () => shared, {
        getClient: () => client,
        traceResponse: { timingAllowOrigin: ['https://a.test', 'https://b.test'] },
      });
      for (let i = 0; i < 3; i++) await handler(makeReq('GET', '/x'));
      expect(shared.headers.get('Timing-Allow-Origin')).toBe('https://a.test, https://b.test');
    });

    it('ownership survives a later header write that fails (invalid value rejected by Headers)', async () => {
      let n = 0;
      const client = fakeClient({
        perf: {
          startTransaction: vi.fn(() => {
            n += 1;
            return { ...fakeTxn(), getSpanId: () => `span-${n}` };
          }),
        },
      });
      const shared = new Response(null, { status: 404 });
      const hostile = {
        status: 404,
        headers: {
          get: (k: string) => shared.headers.get(k),
          has: (k: string) => shared.headers.has(k),
          set: (k: string, v: string) => {
            if (k === 'Timing-Allow-Origin') throw new Error('rejected');
            shared.headers.set(k, v);
          },
          append: (k: string, v: string) => {
            if (k === 'Timing-Allow-Origin') throw new Error('rejected');
            shared.headers.append(k, v);
          },
        },
      };
      // the SAME headers object is returned each time (the WeakMap key)
      const handler = wrapFetchHandler(async () => hostile, {
        getClient: () => client,
        traceResponse: { timingAllowOrigin: '*' },
      });
      await handler(makeReq('GET', '/a'));
      await handler(makeReq('GET', '/b'));
      expect(shared.headers.get('traceresponse')).toBe('00-trace-1-span-2-01');
    });
  });

  it('writes NO return headers when traceResponse is false', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const setHeaders: Record<string, string> = {};
    const handler = wrapFetchHandler(
      async () => ({
        status: 200,
        headers: {
          set: (n: string, v: string) => {
            setHeaders[n] = v;
          },
        },
      }),
      { getClient: () => client, traceResponse: false },
    );
    await handler(makeReq('GET', '/x'));
    expect(setHeaders).toEqual({});
  });

  it("APPENDS Server-Timing (does not clobber the app's own entry); traceresponse is set", async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    // A real Response.headers is a multi-valued list for Server-Timing. Model set (replace) + append (add).
    const store: Record<string, string[]> = {};
    const headers = {
      set: (n: string, v: string) => {
        store[n] = [v];
      },
      append: (n: string, v: string) => {
        const list = store[n] ?? [];
        list.push(v);
        store[n] = list;
      },
    };
    const handler = wrapFetchHandler(
      async () => {
        headers.set('Server-Timing', 'app;dur=5'); // the app's own timing, set before we decorate
        headers.set('traceresponse', 'stale'); // a pre-existing singleton (this fake has no has(), so it is replaced)
        return { status: 200, headers };
      },
      { getClient: () => client, traceResponse: { traceresponse: true, serverTiming: true } },
    );
    await handler(makeReq('GET', '/x'));
    // The app's Server-Timing survives — ours is APPENDED, not replaced (binding: must not alter app behavior).
    expect(store['Server-Timing']).toEqual([
      'app;dur=5',
      'traceparent;desc="00-trace-1-span-1-01"',
    ]);
    // traceresponse is a singleton header → set, never appended: exactly one value.
    expect(store.traceresponse).toEqual(['00-trace-1-span-1-01']);
  });

  it('APPENDS the CORS-exposure list headers (Timing-Allow-Origin / Access-Control-Expose-Headers)', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const store: Record<string, string[]> = {};
    const headers = {
      set: (n: string, v: string) => {
        store[n] = [v];
      },
      append: (n: string, v: string) => {
        const list = store[n] ?? [];
        list.push(v);
        store[n] = list;
      },
    };
    const handler = wrapFetchHandler(
      async () => {
        // the app already exposes one of its own headers — ours must coexist, not clobber.
        headers.set('Access-Control-Expose-Headers', 'x-app-header');
        return { status: 200, headers };
      },
      {
        getClient: () => client,
        traceResponse: {
          serverTiming: true,
          traceresponse: true,
          timingAllowOrigin: '*',
          exposeTraceresponse: true,
        },
      },
    );
    await handler(makeReq('GET', '/x'));
    expect(store['Timing-Allow-Origin']).toEqual(['*']); // appended (list header)
    expect(store['Access-Control-Expose-Headers']).toEqual(['x-app-header', 'traceresponse']); // coexists
  });

  it('a throwing headers.set never breaks the response (guarded best-effort)', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const handler = wrapFetchHandler(
      async () => ({
        status: 200,
        headers: {
          set: () => {
            throw new Error('hostile headers.set');
          },
        },
      }),
      { getClient: () => client, traceResponse: { traceresponse: true } },
    );
    const res = await handler(makeReq('GET', '/x'));
    expect(res).toMatchObject({ status: 200 }); // the app's Response is returned despite the throw
    expect(txn.finish).toHaveBeenCalledWith('OK'); // and the txn still finished
  });

  it('a Response without a usable headers object never breaks the response (best-effort)', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    // No `headers` on the returned Response → applying return headers must be a guarded no-op.
    const handler = wrapFetchHandler(async () => ({ status: 200 }), {
      getClient: () => client,
      traceResponse: { traceresponse: true },
    });
    const res = await handler(makeReq('GET', '/x'));
    expect(res).toEqual({ status: 200 }); // returned untouched
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('forwards extra runtime args (the Bun server 2nd arg) to the handler', async () => {
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => fakeTxn()) } });
    const sentinel = { runtimeArg: true };
    let received: unknown;
    const handler = wrapFetchHandler(
      async (_req, extra: unknown) => {
        received = extra;
        return { status: 200 };
      },
      { getClient: () => client },
    );
    await handler(makeReq('GET', '/x'), sentinel);
    expect(received).toBe(sentinel); // ...rest is forwarded verbatim
  });

  it('captures + finishes ERROR on a rejected handler, re-throwing the error', async () => {
    const txn = fakeTxn();
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) }, logException });
    const err = new Error('boom');
    const handler = wrapFetchHandler(
      async () => {
        throw err;
      },
      { getClient: () => client },
    );
    await expect(handler(makeReq('GET', '/x'))).rejects.toBe(err);
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 500);
    expect(txn.finish).toHaveBeenCalledWith('ERROR');
  });

  it('captures + finishes ERROR on a SYNCHRONOUS handler throw, re-throwing', () => {
    const txn = fakeTxn();
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) }, logException });
    const err = new Error('sync-boom');
    const handler = wrapFetchHandler(
      (() => {
        throw err;
      }) as FetchHandler,
      { getClient: () => client },
    );
    expect(() => handler(makeReq('GET', '/x'))).toThrow('sync-boom');
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(txn.finish).toHaveBeenCalledWith('ERROR');
  });

  it('forwards the inbound traceparent as a trace continuation', async () => {
    const txn = fakeTxn();
    const startTransaction = vi.fn(() => txn);
    const client = fakeClient({ perf: { startTransaction } });
    const handler = wrapFetchHandler(async () => ({ status: 200 }), { getClient: () => client });
    await handler(
      makeReq('GET', '/x', {
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      }),
    );
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        continuation: {
          traceId: '0af7651916cd43dd8448eb211c80319c',
          parentSpanId: 'b7ad6b7169203331',
          sampled: true,
        },
      }),
    );
  });

  it('without a launched client: runs the handler + returns its Response, opens no transaction', async () => {
    let ran = false;
    const handler = wrapFetchHandler(
      async () => {
        ran = true;
        return { status: 200 };
      },
      { getClient: () => undefined },
    );
    const res = await handler(makeReq('GET', '/x'));
    expect(ran).toBe(true);
    expect(res).toEqual({ status: 200 });
  });

  it('defaults to status 200 when the Response carries no numeric status', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const handler = wrapFetchHandler(async () => ({}) as { status: number }, {
      getClient: () => client,
    });
    await handler(makeReq('GET', '/x'));
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 200);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  // Round 22: the request fields were read as arguments OUTSIDE runServerRequest's guard, and the returned Response's `status` inside
  // the success path unguarded: a request without `headers` (a direct caller) threw before the handler ran, and a Response whose status
  // getter throws turned the application's success into a rejection.
  it.each([
    ['without headers', { method: 'GET', url: '/x' }],
    [
      'whose url getter throws',
      Object.defineProperty({ method: 'GET', headers: { get: () => null } }, 'url', {
        get() {
          throw new Error('url getter');
        },
      }),
    ],
  ])('a request %s is handled UNinstrumented: the handler runs with it, nothing throws', async (_l, req) => {
    const startTransaction = vi.fn(() => fakeTxn());
    const client = fakeClient({ perf: { startTransaction } });
    const seen: unknown[] = [];
    const handler = wrapFetchHandler(
      (r) => {
        seen.push(r);
        return { status: 201 };
      },
      { getClient: () => client },
    );
    const res = await handler(req as never);
    expect(res).toEqual({ status: 201 });
    expect(seen).toEqual([req]);
    expect(startTransaction).not.toHaveBeenCalled();
  });

  it('a Response whose status getter throws is returned as it is, finished as 200', async () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const response = Object.defineProperty({}, 'status', {
      get() {
        throw new Error('status getter');
      },
    }) as { status: number };
    const handler = wrapFetchHandler(async () => response, { getClient: () => client });
    expect(await handler(makeReq('GET', '/x'))).toBe(response);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('isolates concurrent invocations — distinct contexts, each stable across an await', async () => {
    const store = createNodeRequestContextStore();
    const client = fakeClient({ store, perf: { startTransaction: vi.fn(() => fakeTxn()) } });
    const seen: Array<string | undefined> = [];
    const handler = wrapFetchHandler(
      async () => {
        const before = store.getCurrent()?.contextId;
        await new Promise((r) => setTimeout(r, 15));
        expect(store.getCurrent()?.contextId).toBe(before); // stable across the await
        seen.push(before);
        return { status: 200 };
      },
      { getClient: () => client },
    );
    await Promise.all([handler(makeReq('GET', '/a')), handler(makeReq('GET', '/b'))]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeDefined();
    expect(seen[0]).not.toBe(seen[1]); // the two native requests had distinct contexts
  });
});

describe('createDeferredErrors (#698)', () => {
  it('hands a registered settle back ONCE, by error identity (object)', () => {
    const d = createDeferredErrors();
    const err = new Error('x');
    const settle = vi.fn(() => true);
    d.add(err, settle);
    expect(d.take(new Error('x'))).toBeUndefined();
    d.take(err)?.(true);
    expect(settle).toHaveBeenCalledWith(true);
    expect(d.take(err)).toBeUndefined();
  });

  it('queues several settles for the SAME error object (a shared error thrown by concurrent requests), FIFO', () => {
    const d = createDeferredErrors();
    const err = new Error('shared');
    const a = vi.fn(() => true);
    const b = vi.fn(() => true);
    d.add(err, a);
    d.add(err, b);
    d.take(err)?.(true);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    d.take(err)?.(true);
    expect(b).toHaveBeenCalledTimes(1);
    expect(d.take(err)).toBeUndefined();
  });

  it('keys a primitive thrown value by value (not identity), and queues duplicates', () => {
    const d = createDeferredErrors();
    const a = vi.fn(() => true);
    const b = vi.fn(() => true);
    d.add('boom', a);
    d.add('boom', b);
    d.add(null, a);
    d.take('boom')?.(true);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    d.take('boom')?.(true);
    expect(b).toHaveBeenCalledTimes(1);
    expect(d.take('boom')).toBeUndefined();
    d.take(null)?.(true);
    expect(a).toHaveBeenCalledTimes(2);
    expect(d.take(undefined)).toBeUndefined();
  });

  it('bounds the primitive table: the first-parked entry is settled UNHANDLED (never lost) when the cap is exceeded', () => {
    const d = createDeferredErrors();
    const first = vi.fn(() => true);
    d.add('first', first);
    for (let i = 0; i < 64; i++)
      d.add(
        `p${i}`,
        vi.fn(() => true),
      );
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith(false);
    expect(d.take('first')).toBeUndefined();
    expect(d.take('p0')).toBeTypeOf('function');
    expect(d.take('p63')).toBeTypeOf('function');
  });

  it('evicts the globally OLDEST entry, even when a newer one shares the oldest key', () => {
    const d = createDeferredErrors();
    const a1 = vi.fn(() => true);
    const b1 = vi.fn(() => true);
    const a2 = vi.fn(() => true);
    d.add('a', a1);
    d.add('b', b1);
    d.add('a', a2);
    for (let i = 0; i < 61; i++) d.add(`p${i}`, () => true); // 64 parked: at the cap
    expect(a1).not.toHaveBeenCalled();
    d.add('x', () => true);
    expect(a1).toHaveBeenCalledWith(false);
    d.add('y', () => true);
    expect(b1).toHaveBeenCalledWith(false); // not a2, although a2's KEY is older
    expect(a2).not.toHaveBeenCalled();
  });

  it('an eviction whose settle throws never throws out of add()', () => {
    const d = createDeferredErrors();
    d.add('first', () => {
      throw new Error('sink');
    });
    expect(() => {
      for (let i = 0; i < 64; i++) d.add(`p${i}`, () => true);
    }).not.toThrow();
  });
});

describe('createDeferredErrors.drain (#698)', () => {
  it('settles EVERY parked report unhandled, clears their timers and empties the registry', () => {
    vi.useFakeTimers();
    try {
      const d = createDeferredErrors(1000);
      const err = new Error('x');
      const a = vi.fn(() => true);
      const b = vi.fn(() => true);
      const c = vi.fn(() => true);
      d.add(err, a);
      d.add(err, b); // same object, queued
      d.add('prim', c);
      d.drain();
      for (const f of [a, b, c]) {
        expect(f).toHaveBeenCalledTimes(1);
        expect(f).toHaveBeenCalledWith(false);
      }
      expect(d.take(err)).toBeUndefined();
      expect(d.take('prim')).toBeUndefined();
      vi.advanceTimersByTime(5000); // the timers are gone: no second settle
      for (const f of [a, b, c]) expect(f).toHaveBeenCalledTimes(1);
      d.drain(); // idempotent on an empty registry
      expect(a).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a claimed report whose callback has not finished is filed by the drain; one that finished before is not filed again', () => {
    const d = createDeferredErrors();
    const pending = vi.fn(() => true);
    const done = vi.fn(() => true);
    const e1 = new Error('pending');
    const e2 = new Error('done');
    d.add(e1, pending);
    d.add(e2, done);
    d.take(e1); // the app's async callback is running
    d.take(e2)?.(true); // this one finished (recovered)
    d.drain(true);
    expect(pending).toHaveBeenCalledTimes(1);
    expect(pending).toHaveBeenCalledWith(false);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(true);
    d.drain(); // nothing left
    expect(pending).toHaveBeenCalledTimes(1);
  });

  it('a NON-final drain (a routine flush) leaves a claimed report to its still-running callback, whose verdict then counts', () => {
    const d = createDeferredErrors();
    const settle = vi.fn(() => true);
    const parked = vi.fn(() => true);
    const err = new Error('running');
    d.add(err, settle);
    d.add('waiting', parked);
    const claim = d.take(err); // the callback is running
    d.drain();
    expect(parked).toHaveBeenCalledWith(false); // not yet claimed: filed
    expect(settle).not.toHaveBeenCalled(); // claimed: left alone
    claim?.(true); // the callback recovered
    expect(settle).toHaveBeenCalledWith(true);
    d.drain(true);
    expect(settle).toHaveBeenCalledTimes(1); // and a final drain does not file it again
  });

  it('a claimed settle that throws during drain does not stop the rest', () => {
    const d = createDeferredErrors();
    const bad = new Error('bad');
    d.add(bad, () => {
      throw new Error('sink');
    });
    d.take(bad);
    const next = vi.fn(() => true);
    d.add('x', next);
    expect(() => d.drain(true)).not.toThrow();
    expect(next).toHaveBeenCalledWith(false);
  });

  it('a claimed report is filed by the drain, and a settle that throws does not stop the rest', () => {
    const d = createDeferredErrors();
    const claimed = vi.fn(() => true);
    const next = vi.fn(() => true);
    const e1 = new Error('1');
    const e2 = new Error('2');
    d.add(e1, claimed);
    d.add(
      e2,
      vi.fn(() => {
        throw new Error('sink');
      }),
    );
    d.add('p', next);
    const claim = d.take(e1);
    expect(() => d.drain(true)).not.toThrow();
    expect(claimed).toHaveBeenCalledWith(false); // claimed but its callback has not settled: filed by the drain
    claim?.(true); // the late verdict is then a no-op for a settle that latches (here: the raw mock, called once more)
    expect(next).toHaveBeenCalledWith(false);
  });
});

describe('createDeferredErrors: a parked report nobody claims is never lost (#698)', () => {
  it('settles UNHANDLED after the timeout, and then no longer hands it out', () => {
    vi.useFakeTimers();
    try {
      const d = createDeferredErrors(1000);
      const err = new Error('x');
      const settle = vi.fn(() => true);
      d.add(err, settle);
      vi.advanceTimersByTime(999);
      expect(settle).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(settle).toHaveBeenCalledWith(false);
      expect(d.take(err)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a claimed report is NOT settled by the timer; the timer of an expired one leaves its siblings queued', () => {
    vi.useFakeTimers();
    try {
      const d = createDeferredErrors(1000);
      const err = new Error('shared');
      const first = vi.fn(() => true);
      const second = vi.fn(() => true);
      const claimedOne = vi.fn(() => true);
      d.add(err, claimedOne);
      d.take(err); // claimed: its callback is running
      vi.advanceTimersByTime(5000);
      expect(claimedOne).not.toHaveBeenCalled(); // the fallback timer is cancelled by the claim
      d.add('p', first);
      vi.advanceTimersByTime(500);
      d.add('p', second);
      vi.advanceTimersByTime(500); // the first expired, the second still waits
      expect(first).toHaveBeenCalledWith(false);
      expect(second).not.toHaveBeenCalled();
      d.take('p')?.(true);
      expect(second).toHaveBeenCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an eviction clears the evicted timer (no second settle) and an expiry that throws is contained', () => {
    vi.useFakeTimers();
    try {
      const d = createDeferredErrors(1000);
      const first = vi.fn(() => true);
      d.add('first', first);
      for (let i = 0; i < 64; i++) d.add(`p${i}`, () => true);
      expect(first).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5000);
      expect(first).toHaveBeenCalledTimes(1);
      const t = createDeferredErrors(10);
      t.add(new Error('y'), () => {
        throw new Error('sink');
      });
      expect(() => vi.advanceTimersByTime(10)).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not keep the process alive (the timer is unref-ed when the runtime supports it)', () => {
    const unref = vi.fn();
    const real = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (() => ({ unref })) as unknown as typeof setTimeout);
    try {
      createDeferredErrors().add(new Error('x'), () => true);
    } finally {
      vi.stubGlobal('setTimeout', real);
    }
    expect(unref).toHaveBeenCalledTimes(1);
  });
});

describe('wrapFetchHandler with deferred error reporting (#698)', () => {
  it('a request whose client already disconnected is reported at once, unhandled: the runtime never calls the error callback', async () => {
    const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve());
    const client = fakeClient({ store: createNodeRequestContextStore(), logException });
    const deferred = createDeferredErrors();
    const err = new Error('late');
    const wrapped = wrapFetchHandler(
      async () => {
        throw err;
      },
      { getClient: () => client },
      deferred,
    );
    const req = { ...makeReq('GET', '/x'), signal: { aborted: true } };
    await expect(wrapped(req as FetchRequestLike)).rejects.toBe(err);
    expect(logException).toHaveBeenCalledTimes(1);
    expect((logException.mock.calls[0]?.[1] as { unhandled?: boolean }).unhandled).toBe(true);
    expect(deferred.take(err)).toBeUndefined();
    // an unreadable signal is "not aborted": parked as usual
    const hostile = {
      ...makeReq('GET', '/x'),
      get signal(): never {
        throw new Error('hostile');
      },
    };
    const err2 = new Error('b');
    const wrapped2 = wrapFetchHandler(
      () => {
        throw err2;
      },
      { getClient: () => client },
      deferred,
    );
    expect(() => wrapped2(hostile as FetchRequestLike)).toThrow(err2);
    expect(deferred.take(err2)).toBeTypeOf('function');
  });

  const run = (handler: FetchHandler) => {
    const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve());
    const client = fakeClient({ store: createNodeRequestContextStore(), logException });
    const deferred = createDeferredErrors();
    const wrapped = wrapFetchHandler(handler, { getClient: () => client }, deferred);
    return { logException, deferred, wrapped };
  };

  it('a SYNC throw files nothing yet, rethrows the same error and parks a settle for it', () => {
    const err = new Error('sync');
    const { logException, deferred, wrapped } = run((() => {
      throw err;
    }) as FetchHandler);
    expect(() => wrapped(makeReq('GET', '/x'))).toThrow(err);
    expect(logException).not.toHaveBeenCalled();
    const settle = deferred.take(err);
    expect(settle).toBeTypeOf('function');
    settle?.(true);
    expect(logException).toHaveBeenCalledTimes(1);
    expect((logException.mock.calls[0]?.[1] as { unhandled?: boolean }).unhandled).toBeUndefined();
  });

  it('a REJECTION files nothing yet, rejects with the same error and parks a settle for it', async () => {
    const err = new Error('async');
    const { logException, deferred, wrapped } = run(async () => {
      throw err;
    });
    await expect(wrapped(makeReq('GET', '/x'))).rejects.toBe(err);
    expect(logException).not.toHaveBeenCalled();
    deferred.take(err)?.(false);
    expect(logException).toHaveBeenCalledTimes(1);
    expect((logException.mock.calls[0]?.[1] as { unhandled?: boolean }).unhandled).toBe(true);
  });

  it('parks nothing for an error the report policy refuses', async () => {
    const err = { getStatus: () => 404 };
    const { deferred, wrapped } = run(async () => {
      throw err;
    });
    await expect(wrapped(makeReq('GET', '/x'))).rejects.toBe(err);
    expect(deferred.take(err)).toBeUndefined();
  });

  it('a successful response parks nothing and files nothing', async () => {
    const { logException, deferred, wrapped } = run(() => new Response('ok') as never);
    await wrapped(makeReq('GET', '/x'));
    expect(logException).not.toHaveBeenCalled();
    expect(deferred.take(undefined)).toBeUndefined();
  });
});
