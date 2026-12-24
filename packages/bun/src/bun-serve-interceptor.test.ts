import { type BugseeClient, buildCrashJson, type CrashJson, parseV8Stack } from '@bugsee/core';
import { createNodeRequestContextStore, type FetchRequestLike } from '@bugsee/node';
import { describe, expect, it, vi } from 'vitest';
import { createBunServeInterceptor } from './bun-serve-interceptor';

// A structural http.server transaction (avoids a @bugsee/performance dep in this Bun package).
const fakeTxn = () => ({
  getTraceId: () => 'trace-1',
  getSpanId: () => 'span-1',
  isSampled: () => true,
  isFinished: vi.fn(() => false),
  setName: vi.fn(),
  setAttribute: vi.fn(),
  // Required so server-instrument's F-4 manual-rename check (transaction.getAttributes()) runs for
  // real instead of degrading via a defensive catch — see server-instrument.ts's `manuallyRenamed` read.
  // `getAttributes` is a required Span member; a double omitting it does not satisfy the interface it
  // claims, and used to be masked by an inner try/catch that has since been removed.
  getAttributes: vi.fn(() => ({})),
  finish: vi.fn(),
});

const fakeClient = (store?: ReturnType<typeof createNodeRequestContextStore>) => {
  const txn = fakeTxn();
  const startTransaction = vi.fn(() => txn);
  const client = {
    getServiceProvider: () => ({ getImmediate: () => store }),
    ext: () => ({ startTransaction }),
    logException: vi.fn(() => Promise.resolve()),
  } as unknown as BugseeClient;
  return { client, txn, startTransaction };
};

const makeReq = (method: string, url: string): FetchRequestLike => ({
  method,
  url,
  headers: { get: () => null },
});

const pushServed = <T>(list: T[], o: T): object => {
  list.push(o);
  return {};
};

// A fake Bun global whose serve() records the options it was handed.
const fakeBunHost = () => {
  const served: Array<{ fetch?: (req: FetchRequestLike) => unknown }> = [];
  const serve = vi.fn((options: { fetch?: (req: FetchRequestLike) => unknown }) => {
    served.push(options);
    return { stop() {} };
  });
  return { host: { Bun: { serve } }, serve, served };
};

describe('createBunServeInterceptor', () => {
  it('wraps the fetch handler so a Bun.serve request opens a context + finishes the txn', async () => {
    const store = createNodeRequestContextStore();
    const { client, txn, startTransaction } = fakeClient(store);
    const { host, served } = fakeBunHost();
    const ic = createBunServeInterceptor({
      target: host,
      getClient: () => client,
      newContextId: () => 'bun-cid',
      shouldReport: () => true,
    });
    ic.install();

    let ctxDuring: string | undefined;
    host.Bun.serve({
      port: 0,
      fetch: async (_req: FetchRequestLike) => {
        ctxDuring = store.getCurrent()?.contextId;
        return { status: 201 };
      },
    } as never);
    const wrappedFetch = served[0]?.fetch as (req: FetchRequestLike) => Promise<{ status: number }>;
    const res = await wrappedFetch(makeReq('GET', '/widgets/1'));
    ic.uninstall();

    expect(res).toEqual({ status: 201 });
    expect(ctxDuring).toBe('bun-cid'); // context (with the supplied id) active inside the native handler
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'GET /widgets/1', operation: 'http.server' }),
    );
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('forwards traceResponse → the wrapped fetch decorates its Response with the return headers', async () => {
    const { client } = fakeClient(createNodeRequestContextStore());
    const { host, served } = fakeBunHost();
    const ic = createBunServeInterceptor({
      target: host,
      getClient: () => client,
      traceResponse: { traceresponse: true, serverTiming: true },
    });
    ic.install();
    const set: Record<string, string> = {};
    host.Bun.serve({
      port: 0,
      fetch: async (_req: FetchRequestLike) => ({
        status: 200,
        headers: {
          set: (n: string, v: string) => {
            set[n] = v;
          },
        },
      }),
    } as never);
    const wrappedFetch = served[0]?.fetch as (req: FetchRequestLike) => Promise<unknown>;
    await wrappedFetch(makeReq('GET', '/x'));
    ic.uninstall();
    expect(set).toEqual({
      traceresponse: '00-trace-1-span-1-01',
      'Server-Timing': 'traceparent;desc="00-trace-1-span-1-01"',
    });
  });

  it('writes the return headers by default (traceResponse unset, #573), none when false', async () => {
    const { client } = fakeClient(createNodeRequestContextStore());
    const { host, served } = fakeBunHost();
    const ic = createBunServeInterceptor({ target: host, getClient: () => client });
    ic.install();
    const set: Record<string, string> = {};
    host.Bun.serve({
      port: 0,
      fetch: async (_req: FetchRequestLike) => ({
        status: 200,
        headers: {
          set: (n: string, v: string) => {
            set[n] = v;
          },
        },
      }),
    } as never);
    const wrappedFetch = served[0]?.fetch as (req: FetchRequestLike) => Promise<unknown>;
    await wrappedFetch(makeReq('GET', '/x'));
    ic.uninstall();
    expect(Object.keys(set).sort()).toEqual(['Server-Timing', 'traceresponse']);
    const off = createBunServeInterceptor({
      target: host,
      getClient: () => client,
      traceResponse: false,
    });
    off.install();
    const setOff: Record<string, string> = {};
    host.Bun.serve({
      port: 0,
      fetch: async (_req: FetchRequestLike) => ({
        status: 200,
        headers: {
          set: (n: string, v: string) => {
            setOff[n] = v;
          },
        },
      }),
    } as never);
    const wrappedOff = served[served.length - 1]?.fetch as (
      req: FetchRequestLike,
    ) => Promise<unknown>;
    await wrappedOff(makeReq('GET', '/x'));
    off.uninstall();
    expect(setOff).toEqual({});
  });

  it('self-skips when Bun is absent (install + uninstall are no-ops)', () => {
    const ic = createBunServeInterceptor({ target: {} }); // no Bun
    expect(() => {
      ic.install();
      ic.uninstall();
    }).not.toThrow();
  });

  it('passes through serve() options without a fetch function untouched', () => {
    const { host, serve } = fakeBunHost();
    const ic = createBunServeInterceptor({ target: host });
    ic.install();
    const opts = { port: 0, websocket: {} };
    host.Bun.serve(opts as never);
    ic.uninstall();
    expect(serve).toHaveBeenCalledWith(opts); // unwrapped (no fetch to instrument)
  });

  it('restores the original Bun.serve on uninstall (idempotent)', () => {
    const { host, serve } = fakeBunHost();
    const ic = createBunServeInterceptor({ target: host });
    ic.install();
    expect(host.Bun.serve).not.toBe(serve); // patched
    ic.install(); // idempotent — does not re-wrap
    ic.uninstall();
    expect(host.Bun.serve).toBe(serve); // restored
    ic.uninstall(); // idempotent — safe second uninstall
    expect(host.Bun.serve).toBe(serve);
  });
});

// The patched `Bun.serve` calls the original from one place per branch: what it throws for the application (a port in use, options
// it refuses) is raised right there, above the application's call. That place is the SDK's, never the grouping location.
describe('createBunServeInterceptor: the patched serve is never the user frame', () => {
  it.each([
    ['with a fetch handler', { fetch: () => new Response('ok') }],
    ['without one', { port: 1 }],
  ])("Bun.serve throwing (%s): the patch's frame is not the user's, the application call right under it is", (_label, serveOptions) => {
    const serve = vi.fn(function nativeServe(_options: unknown): never {
      const error = new Error('Failed to start server. Is port 1 in use?');
      (error as { code?: string }).code = 'EADDRINUSE';
      throw error;
    });
    const host = { Bun: { serve } };
    const interceptor = createBunServeInterceptor({ target: host as never });
    interceptor.install();
    let caught: unknown;
    function appServes(): void {
      try {
        host.Bun.serve(serveOptions as never);
      } catch (error) {
        caught = error;
      }
    }
    appServes();
    interceptor.uninstall();
    expect((caught as { code?: string }).code).toBe('EADDRINUSE');
    expect(serve).toHaveBeenCalledTimes(1); // the probes never reached the real serve
    const frames = (buildCrashJson(caught, { parseStack: parseV8Stack }) as CrashJson).exception
      .frames;
    const shown = JSON.stringify(frames);
    const patch = frames.findIndex((f) => /bun-serve-interceptor\.ts/.test(f.trace));
    expect(patch, shown).toBeGreaterThan(0); // never vacuous: the patch IS on the stack, under the original
    expect(frames[patch]?.user, shown).toBe(false);
    expect(frames.slice(patch).find((f) => f.user === true)?.data?.member, shown).toBe('appServes');
  });
});

describe('createBunServeInterceptor: the wrapped error callback is never the user frame (#698)', () => {
  it.each([
    ['a report is parked', true],
    ['nothing is parked', false],
  ])("an app error callback that throws (%s): the wrapper frame is not the user's, the app callback right under it is", (_l, parked) => {
    const served: Array<Record<string, (...a: unknown[]) => unknown>> = [];
    const host = { Bun: { serve: (o: never) => pushServed(served, o) } };
    const client = fakeClient().client;
    const interceptor = createBunServeInterceptor({
      target: host as never,
      getClient: () => client,
    });
    interceptor.install();
    function appErrorCallback(): never {
      throw new Error('callback failed');
    }
    host.Bun.serve({
      fetch: () => {
        throw 'plain';
      },
      error: appErrorCallback,
    } as never);
    interceptor.uninstall();
    const o = served[0] as Record<string, (...a: unknown[]) => unknown>;
    let thrown: unknown;
    try {
      if (parked) {
        try {
          o.fetch?.(makeReq('GET', '/x'));
        } catch {
          // parked now
        }
      }
      o.error?.('plain');
    } catch (e) {
      thrown = e;
    }
    const frames = (buildCrashJson(thrown, { parseStack: parseV8Stack }) as CrashJson).exception
      .frames;
    const shown = JSON.stringify(frames);
    const wrapper = frames.findIndex((f) => /bun-serve-interceptor\.ts/.test(f.trace));
    expect(wrapper, shown).toBeGreaterThan(0);
    expect(frames[wrapper]?.user, shown).toBe(false);
    expect(frames[0]?.data?.member, shown).toMatch(/appErrorCallback/);
    expect(frames[0]?.user, shown).toBe(true);
  });
});

describe('createBunServeInterceptor — uninstall order with a foreign wrapper (issue #338)', () => {
  const setup = () => {
    const shouldReport = vi.fn(() => true);
    const { client, startTransaction } = fakeClient(createNodeRequestContextStore());
    const getClient = vi.fn(() => client);
    const { host, served } = fakeBunHost();
    const ic = createBunServeInterceptor({
      target: host,
      getClient,
      newContextId: () => 'cid',
      shouldReport,
    });
    return { host, served, ic, startTransaction, shouldReport, getClient };
  };
  const foreignWrap = (host: ReturnType<typeof fakeBunHost>['host'], calls: string[]) => {
    const prev = host.Bun.serve;
    const wrapped = ((opts: never) => {
      calls.push('foreign');
      return prev(opts);
    }) as unknown as typeof host.Bun.serve;
    host.Bun.serve = wrapped;
    return wrapped;
  };

  it('does not clobber a foreign wrapper installed after ours, and goes inert', async () => {
    const { host, served, ic, startTransaction } = setup();
    ic.install();
    const calls: string[] = [];
    const foreign = foreignWrap(host, calls);
    ic.uninstall();
    expect(host.Bun.serve).toBe(foreign);
    const handler = vi.fn(async () => ({ status: 200 }));
    host.Bun.serve({ port: 0, fetch: handler } as never);
    expect(calls).toEqual(['foreign']);
    // Our leftover layer passes the options through untouched: the handler is not wrapped.
    expect(served[0]?.fetch).toBe(handler);
    await served[0]?.fetch?.(makeReq('GET', '/x'));
    expect(startTransaction).not.toHaveBeenCalled();
  });

  it('restores the original serve when nothing was layered on top', () => {
    const { host, ic } = setup();
    const serve = host.Bun.serve;
    ic.install();
    expect(host.Bun.serve).not.toBe(serve);
    ic.uninstall();
    expect(host.Bun.serve).toBe(serve);
  });

  it('a reinstall after a skipped restore wraps fetch exactly once: the stale layer stays inert', async () => {
    const { host, served, ic, startTransaction, getClient } = setup();
    ic.install();
    foreignWrap(host, []);
    ic.uninstall();
    ic.install();
    const handler = vi.fn(async () => ({ status: 200 }));
    host.Bun.serve({ port: 0, fetch: handler } as never);
    await served[0]?.fetch?.(makeReq('GET', '/x'));
    expect(startTransaction).toHaveBeenCalledTimes(1);
    // A live stale layer would wrap fetch a second time (re-entrancy hides it from startTransaction): every wrapping layer
    // resolves the client, so exactly one call means exactly one live layer.
    expect(handler).toHaveBeenCalledTimes(1);
    expect(getClient).toHaveBeenCalledTimes(1);
    ic.uninstall();
  });
});

// The app's own `error` callback is a recovery path the SDK can see (#698): the report is filed after it settles.
describe('createBunServeInterceptor: the app error callback (#698)', () => {
  type ErrorCb = (this: unknown, err: unknown, ...rest: unknown[]) => unknown;
  type Served = {
    fetch: (req: FetchRequestLike) => unknown;
    error?: ErrorCb;
    [k: string]: unknown;
  };

  const recordAndRespond = (list: unknown[], e: unknown): Response => {
    list.push(e);
    return new Response('ok');
  };
  const setup = (
    fetchImpl: (req: FetchRequestLike) => unknown,
    error?: ErrorCb,
    keepInstalled = false,
  ) => {
    const store = createNodeRequestContextStore();
    const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve());
    const { client } = fakeClient(store);
    (client as unknown as { logException: typeof logException }).logException = logException;
    const served: Served[] = [];
    const server = { id: 'server' };
    const host = {
      Bun: {
        serve: vi.fn(function (this: unknown, options: Served) {
          served.push(options);
          return server;
        }),
      },
    };
    const ic = createBunServeInterceptor({
      target: host as never,
      getClient: () => client,
      newContextId: () => 'cid',
    });
    ic.install();
    host.Bun.serve({
      fetch: fetchImpl,
      ...(error !== undefined ? { error } : {}),
      port: 0,
    } as never);
    if (!keepInstalled) ic.uninstall();
    const options = served[0] as Served;
    // What Bun does: run fetch; on a throw/rejection hand the error to `error`.
    const fail = async (): Promise<unknown> => {
      let caught: unknown;
      try {
        await options.fetch(makeReq('GET', '/x'));
      } catch (e) {
        caught = e;
      }
      if (options.error === undefined) return { caught, result: undefined };
      try {
        return { caught, result: await options.error.call(server, caught) };
      } catch (rethrown) {
        return { caught, rethrown };
      }
    };
    return { logException, options, fail, server, ic };
  };
  const setupWithIc = (fetchImpl: (req: FetchRequestLike) => unknown, error?: ErrorCb) =>
    setup(fetchImpl, error, true);
  const unhandledOf = (logException: { mock: { calls: unknown[][] } }, i = 0) =>
    (logException.mock.calls[i]?.[1] as { unhandled?: boolean }).unhandled;

  it.each([
    [
      'sync fetch throw',
      () => {
        throw new Error('a');
      },
    ],
    [
      'async fetch rejection',
      async () => {
        throw new Error('a');
      },
    ],
  ])('%s: an error callback returning a Response files ONE HANDLED report (sync callback)', async (_l, fetchImpl) => {
    const res = new Response('recovered');
    const { logException, fail } = setup(fetchImpl as never, () => res);
    const out = (await fail()) as { result: unknown };
    expect(out.result).toBe(res);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBeUndefined();
  });

  it('an async callback resolving to a Response files HANDLED only AFTER it settled', async () => {
    let release!: (r: Response) => void;
    const { logException, options, server } = setup(
      async () => {
        throw new Error('a');
      },
      () => new Promise<Response>((r) => (release = r)),
    );
    const err = await (options.fetch(makeReq('GET', '/x')) as Promise<unknown>).catch((e) => e);
    const pending = options.error?.call(server, err);
    await Promise.resolve();
    expect(logException).not.toHaveBeenCalled();
    release(new Response('late'));
    await pending;
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBeUndefined();
  });

  it('a callback that THROWS files ONE UNHANDLED report and rethrows its own error to Bun', async () => {
    const boom = new Error('callback boom');
    const { logException, fail } = setup(
      () => {
        throw new Error('a');
      },
      () => {
        throw boom;
      },
    );
    const out = (await fail()) as { rethrown: unknown };
    expect(out.rethrown).toBe(boom);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBe(true);
    expect((logException.mock.calls[0]?.[0] as Error).message).toBe('a'); // the request's error, not the callback's
  });

  it("a callback that RETHROWS the request's own error (sync, then async) files exactly ONE unhandled report", async () => {
    for (const rethrow of [
      (e: unknown) => {
        throw e;
      },
      async (e: unknown) => {
        throw e;
      },
    ]) {
      const err = new Error('same one');
      const { logException, fail } = setup(() => {
        throw err;
      }, rethrow);
      const out = (await fail()) as { rethrown: unknown };
      expect(out.rethrown).toBe(err);
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(err);
      expect(unhandledOf(logException)).toBe(true);
    }
  });

  it('a callback that REJECTS files ONE UNHANDLED report and rejects with the same error', async () => {
    const boom = new Error('callback reject');
    const { logException, fail } = setup(
      async () => {
        throw new Error('a');
      },
      async () => {
        throw boom;
      },
    );
    const out = (await fail()) as { rethrown: unknown };
    expect(out.rethrown).toBe(boom);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBe(true);
  });

  it('a callback returning nothing did not recover: UNHANDLED', async () => {
    for (const cb of [() => undefined, async () => undefined]) {
      const { logException, fail } = setup(() => {
        throw new Error('a');
      }, cb);
      await fail();
      expect(unhandledOf(logException)).toBe(true);
    }
  });

  it('with NO error callback the report is filed immediately, UNHANDLED, as before', async () => {
    const { logException, options, fail } = setup(() => {
      throw new Error('a');
    });
    expect(options.error).toBeUndefined();
    await fail();
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBe(true);
  });

  it('files inside the request context although the callback ran outside it', async () => {
    const seen: Array<string | undefined> = [];
    const store = createNodeRequestContextStore();
    const logException = vi.fn(() => {
      seen.push(store.getCurrent()?.contextId);
      return Promise.resolve();
    });
    const { client } = fakeClient(store);
    (client as unknown as { logException: unknown }).logException = logException;
    const served: Served[] = [];
    const host = { Bun: { serve: (o: Served) => pushServed(served, o) } };
    const ic = createBunServeInterceptor({
      target: host as never,
      getClient: () => client,
      newContextId: () => 'req-1',
    });
    ic.install();
    host.Bun.serve({
      fetch: () => {
        throw new Error('a');
      },
      error: () => new Response('x'),
    } as never);
    ic.uninstall();
    const [o] = served as [Served];
    let err: unknown;
    try {
      o.fetch(makeReq('GET', '/x'));
    } catch (e) {
      err = e;
    }
    o.error?.(err);
    expect(seen).toEqual(['req-1']);
  });

  it('a thrown PRIMITIVE is matched by value and reaches the callback unchanged', async () => {
    const seenByApp: unknown[] = [];
    const { logException, fail } = setup(
      () => {
        throw 'plain string';
      },
      (e) => recordAndRespond(seenByApp, e),
    );
    await fail();
    expect(seenByApp).toEqual(['plain string']);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBeUndefined();
  });

  it('calls the app callback with the server as `this` and every argument', async () => {
    const calls: Array<{ self: unknown; args: unknown[] }> = [];
    const { fail, server } = setup(
      () => {
        throw new Error('a');
      },
      function (this: unknown, ...args: unknown[]) {
        calls.push({ self: this, args });
        return new Response('x');
      },
    );
    await fail();
    expect(calls[0]?.self).toBe(server);
    expect(calls[0]?.args).toHaveLength(1);
  });

  it('an error that did not come through the wrapped fetch (nothing parked) just reaches the app callback', async () => {
    const { options, server } = setup(
      () => new Response('fine'),
      () => new Response('recovered'),
    );
    const res = (await options.error?.call(server, new Error('foreign'))) as Response;
    expect(await res.text()).toBe('recovered');
    const seen: Array<{ self: unknown; args: unknown[] }> = [];
    const other = setup(
      () => new Response('fine'),
      function (this: unknown, ...args: unknown[]) {
        seen.push({ self: this, args });
        return new Response('x');
      },
    );
    other.options.error?.call(other.server, 'foreign', 'extra');
    expect(seen).toEqual([{ self: other.server, args: ['foreign', 'extra'] }]);
  });

  it('a callback returning a thenable that throws on `then` access: UNHANDLED, result untouched', async () => {
    const hostile = {
      // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this test
      get then(): never {
        throw new Error('hostile getter');
      },
    };
    const { logException, options, server } = setup(
      () => {
        throw new Error('a');
      },
      () => hostile,
    );
    let err: unknown;
    try {
      options.fetch(makeReq('GET', '/x'));
    } catch (e) {
      err = e;
    }
    // NOT awaited: the hostile thenable is the application's, and only Bun would ever await it
    expect(options.error?.call(server, err)).toBe(hostile);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBe(true);
  });

  it('a custom thenable is never called and is not a recovery, even if it would resolve a Response', async () => {
    const calls: string[] = [];
    const custom = {
      // biome-ignore lint/suspicious/noThenProperty: a custom thenable is the point of this test
      then(resolve: (r: Response) => void) {
        calls.push('then');
        resolve(new Response('ok'));
      },
    };
    const { logException, options, server } = setup(
      () => {
        throw new Error('a');
      },
      () => custom,
    );
    let err: unknown;
    try {
      options.fetch(makeReq('GET', '/x'));
    } catch (e) {
      err = e;
    }
    expect(options.error?.call(server, err)).toBe(custom);
    expect(calls).toEqual([]);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBe(true);
  });

  it('drain() files every parked report UNHANDLED at once (client flush), and uninstall() drains too (client stop)', async () => {
    const run = async (how: 'drain' | 'uninstall') => {
      const store = createNodeRequestContextStore();
      const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve());
      const { client } = fakeClient(store);
      (client as unknown as { logException: typeof logException }).logException = logException;
      const served: Served[] = [];
      const host = { Bun: { serve: (o: Served) => pushServed(served, o) } };
      const ic = createBunServeInterceptor({ target: host as never, getClient: () => client });
      ic.install();
      host.Bun.serve({
        fetch: async () => {
          throw new Error('parked');
        },
        error: () => new Response('would recover'), // never reached: the process is going down
      } as never);
      const [o] = served as [Served];
      await Promise.resolve(o.fetch(makeReq('GET', '/x'))).catch(() => undefined);
      expect(logException).not.toHaveBeenCalled(); // parked
      if (how === 'drain') {
        ic.drain?.();
        expect(logException).toHaveBeenCalledTimes(1); // by the drain itself, before any uninstall
        ic.uninstall();
      } else {
        ic.uninstall();
      }
      expect(logException).toHaveBeenCalledTimes(1);
      expect(unhandledOf(logException)).toBe(true);
      ic.drain?.(); // nothing left, and no second report
      expect(logException).toHaveBeenCalledTimes(1);
    };
    await run('drain');
    await run('uninstall');
  });

  it('a flush-style drain() does not preempt a callback that is still running: its recovery counts; stop (uninstall) files it unhandled', async () => {
    for (const stopsFirst of [false, true]) {
      let release!: (r: Response) => void;
      const { logException, options, server, ic } = setupWithIc(
        async () => {
          throw new Error('running');
        },
        () => new Promise<Response>((r) => (release = r)),
      );
      const err = await (options.fetch(makeReq('GET', '/x')) as Promise<unknown>).catch((e) => e);
      const pending = options.error?.call(server, err); // claimed; the callback is mid-flight
      ic.drain?.(); // a routine client.flush()
      expect(logException).not.toHaveBeenCalled();
      if (stopsFirst) {
        ic.uninstall(); // client.stop(): the process is going away
        expect(logException).toHaveBeenCalledTimes(1);
        expect(unhandledOf(logException)).toBe(true);
        release(new Response('late'));
        await pending;
        expect(logException).toHaveBeenCalledTimes(1); // the late recovery files nothing more
      } else {
        release(new Response('recovered'));
        await pending;
        expect(logException).toHaveBeenCalledTimes(1);
        expect(unhandledOf(logException)).toBeUndefined(); // handled
        ic.uninstall();
      }
    }
  });

  it('instruments options whose `fetch` (and `error`) live on the prototype: a class instance', async () => {
    const served: Array<Record<string, unknown>> = [];
    const host = { Bun: { serve: (o: Record<string, unknown>) => pushServed(served, o) } };
    const ic = createBunServeInterceptor({ target: host as never });
    ic.install();
    class App {
      port = 0;
      fetch() {
        return new Response('x');
      }
      error() {
        return new Response('y');
      }
    }
    const app = new App();
    host.Bun.serve(app as never);
    ic.uninstall();
    expect(served[0]?.fetch).not.toBe(App.prototype.fetch); // wrapped
    expect(served[0]?.error).not.toBe(App.prototype.error); // wrapped
    expect(served[0]?.port).toBe(0); // own keys carried over
    expect(await (served[0]?.fetch as () => Response)().text()).toBe('x');
  });

  it('a real Promise whose own `then` throws: UNHANDLED, once, the promise returned untouched', () => {
    const promise = Promise.resolve(new Response('ok'));
    Object.defineProperty(promise, 'then', {
      value() {
        throw new Error('own then');
      },
    });
    const { logException, options, server } = setup(
      () => {
        throw new Error('a');
      },
      () => promise,
    );
    let err: unknown;
    try {
      options.fetch(makeReq('GET', '/x'));
    } catch (e) {
      err = e;
    }
    expect(options.error?.call(server, err)).toBe(promise);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBe(true);
  });

  it('reads each serve option ONCE (a getter is not asked twice), and an uncopyable options object still reaches Bun', () => {
    const served: Array<Record<string, unknown>> = [];
    const host = { Bun: { serve: (o: Record<string, unknown>) => pushServed(served, o) } };
    const ic = createBunServeInterceptor({ target: host as never });
    ic.install();
    let reads = 0;
    const opts = {
      fetch: () => new Response('x'),
      get error() {
        reads++;
        if (reads > 1) throw new Error('second read');
        return () => new Response('y');
      },
    };
    expect(() => host.Bun.serve(opts)).not.toThrow();
    expect(reads).toBe(1);
    expect(typeof served[0]?.error).toBe('function');
    const hostile = {
      get fetch(): never {
        throw new Error('hostile fetch');
      },
    };
    host.Bun.serve(hostile);
    expect(served[1]).toBe(hostile); // handed over untouched, uninstrumented
    ic.uninstall();
  });

  it('a callback returning a thenable whose `then` throws: UNHANDLED, once, result untouched', async () => {
    const hostile = {
      // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this test
      then(): never {
        throw new Error('hostile then');
      },
    };
    const { logException, options, server } = setup(
      () => {
        throw new Error('a');
      },
      () => hostile,
    );
    let err: unknown;
    try {
      options.fetch(makeReq('GET', '/x'));
    } catch (e) {
      err = e;
    }
    // NOT awaited: the hostile thenable is the application's, and only Bun would ever await it
    expect(options.error?.call(server, err)).toBe(hostile);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(unhandledOf(logException)).toBe(true);
  });

  it('only a real Response is a recovery: a string / plain object / non-Response promise is UNHANDLED (Bun sends its default 500)', async () => {
    for (const cb of [
      () => 'nope',
      () => ({ status: 500 }),
      async () => 'nope',
      async () => ({ status: 500 }),
    ]) {
      const { logException, fail } = setup(() => {
        throw new Error('a');
      }, cb);
      await fail();
      expect(logException).toHaveBeenCalledTimes(1);
      expect(unhandledOf(logException)).toBe(true);
    }
  });

  it('a Response class that cannot be read leaves the result unhandled, never a throw', async () => {
    const real = globalThis.Response;
    const { logException, fail } = setup(
      () => {
        throw new Error('a');
      },
      () => real,
    );
    Object.defineProperty(globalThis, 'Response', {
      configurable: true,
      get() {
        throw new Error('hostile global');
      },
    });
    try {
      await expect(fail()).resolves.toBeDefined();
    } finally {
      Object.defineProperty(globalThis, 'Response', {
        configurable: true,
        writable: true,
        value: real,
      });
    }
    expect(unhandledOf(logException)).toBe(true);
  });

  it('an error callback is left alone when there is no fetch to wrap, and when the interceptor went inert', () => {
    const served: Array<Record<string, unknown>> = [];
    const host = { Bun: { serve: (o: Record<string, unknown>) => pushServed(served, o) } };
    const ic = createBunServeInterceptor({ target: host as never });
    ic.install();
    const cb = () => new Response('x');
    host.Bun.serve({ error: cb });
    expect(served[0]?.error).toBe(cb);
    ic.uninstall();
  });

  it('once uninstalled, a stacked (inert) patched serve leaves BOTH fetch and error untouched', () => {
    const served: Array<Record<string, unknown>> = [];
    const host = { Bun: { serve: (o: Record<string, unknown>) => pushServed(served, o) } };
    const ic = createBunServeInterceptor({ target: host as never });
    ic.install();
    const stacked = host.Bun.serve; // another library keeps calling ours after uninstall
    ic.uninstall();
    const fetchFn = () => new Response('x');
    const errorFn = () => new Response('y');
    stacked({ fetch: fetchFn, error: errorFn });
    expect(served[0]?.fetch).toBe(fetchFn);
    expect(served[0]?.error).toBe(errorFn);
  });
});
