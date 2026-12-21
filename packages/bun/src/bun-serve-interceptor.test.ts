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
