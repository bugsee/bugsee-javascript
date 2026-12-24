import type { Bugsee, RequestContextStore } from '@bugsee/node';
import type { Transaction } from '@bugsee/performance';
import { describe, expect, it, vi } from 'vitest';
import {
  codeToStatus,
  type ElysiaAppLike,
  type ElysiaContextLike,
  type ElysiaErrorContextLike,
  isElysiaServerError,
  requestName,
  setupElysia,
} from './hooks';

// Fully conforming — deliberately NOT cast (`as unknown as Transaction`/`as Transaction`). Left as a
// bare object literal assigned to a `Transaction`-typed const, tsc's excess/missing-property check on a
// fresh object literal rejects this double at authoring time (a CI gate) the moment `Transaction` grows a
// member this doesn't implement.
const fakeTxn = (over: Partial<Transaction> = {}): Transaction => {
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
    // Required so server-instrument's manual-rename check (transaction.getAttributes()) runs for
    // real instead of degrading via a defensive catch — see server-instrument.ts's `manuallyRenamed` read.
    getAttributes: vi.fn(() => ({})),
    getName: () => 'name',
    finish: vi.fn(),
    ...over,
  };
  return txn;
};

const fakeStore = (): RequestContextStore & {
  enterWith: ReturnType<typeof vi.fn>;
  setAttribute: ReturnType<typeof vi.fn>;
  setTrace: ReturnType<typeof vi.fn>;
} =>
  ({
    getCurrent: vi.fn(),
    run: vi.fn(),
    enterWith: vi.fn(),
    setAttribute: vi.fn(),
    setTrace: vi.fn(),
  }) as never;

const fakeClient = (opts: {
  store?: RequestContextStore;
  perf?: { startTransaction: ReturnType<typeof vi.fn> };
  logException?: ReturnType<typeof vi.fn>;
}): Bugsee =>
  ({
    getServiceProvider: () => ({ getImmediate: () => opts.store ?? undefined }),
    ext: () => {
      if (!opts.perf) throw new Error('no performance extension');
      return opts.perf;
    },
    logException: opts.logException ?? vi.fn(() => Promise.resolve()),
  }) as unknown as Bugsee;

// Capture the three hooks setupElysia registers.
interface Captured {
  onRequest?: (c: ElysiaContextLike) => unknown;
  onError?: (c: ElysiaErrorContextLike) => unknown;
  mapResponse?: (c: ElysiaContextLike) => unknown;
}
const wire = (options: Parameters<typeof setupElysia>[1]): Captured => {
  const cap: Captured = {};
  const app: ElysiaAppLike = {
    onRequest: (h) => {
      cap.onRequest = h;
      return app;
    },
    onError: (h) => {
      cap.onError = h;
      return app;
    },
    mapResponse: (h) => {
      cap.mapResponse = h;
      return app;
    },
  };
  setupElysia(app, options);
  return cap;
};

const ctx = (
  over: {
    method?: string;
    url?: string;
    route?: string;
    status?: number | string;
    traceparent?: string;
  } = {},
): ElysiaContextLike & { request: object } => ({
  request: {
    method: over.method ?? 'GET',
    url: over.url ?? 'http://localhost/u',
    headers: { get: (n: string) => (n === 'traceparent' ? (over.traceparent ?? null) : null) },
  },
  set: { status: over.status },
  route: over.route,
});
const errCtx = (
  over: Parameters<typeof ctx>[0] & { code?: unknown; error?: unknown } = {},
): ElysiaErrorContextLike => ({ ...ctx(over), code: over.code, error: over.error });

describe('codeToStatus', () => {
  it('returns a numeric code verbatim', () => {
    expect(codeToStatus(503)).toBe(503);
    expect(codeToStatus(404)).toBe(404);
  });
  it('maps UNKNOWN / INTERNAL_SERVER_ERROR to 500', () => {
    expect(codeToStatus('UNKNOWN')).toBe(500);
    expect(codeToStatus('INTERNAL_SERVER_ERROR')).toBe(500);
  });
  it('returns undefined for named framework codes', () => {
    expect(codeToStatus('NOT_FOUND')).toBeUndefined();
    expect(codeToStatus('VALIDATION')).toBeUndefined();
  });
});

describe('isElysiaServerError', () => {
  it('is true for UNKNOWN and 5xx codes', () => {
    expect(isElysiaServerError('UNKNOWN')).toBe(true);
    expect(isElysiaServerError(503)).toBe(true);
    expect(isElysiaServerError(500)).toBe(true); // boundary
  });
  it('is false for named 4xx codes and numeric 4xx', () => {
    expect(isElysiaServerError('NOT_FOUND')).toBe(false);
    expect(isElysiaServerError('VALIDATION')).toBe(false);
    expect(isElysiaServerError(404)).toBe(false);
  });
});

describe('requestName', () => {
  it('combines method and route', () => {
    expect(requestName(ctx({ method: 'POST', route: '/o/:id', url: 'http://x/o/7' }))).toBe(
      'POST /o/:id',
    );
  });
  it('falls back to the URL path when no route is set', () => {
    expect(requestName(ctx({ method: 'GET', url: 'http://x/raw?q=1' }))).toBe('GET /raw');
  });
  it('degrades to the raw url when it is not parseable', () => {
    expect(requestName(ctx({ method: 'GET', url: 'not-a-valid-url' }))).toBe('GET not-a-valid-url');
    // a parsed pathname keeps no matrix-parameter secret either (it becomes the route name and http.route)
    expect(
      requestName(ctx({ method: 'GET', url: 'http://x/app;jsessionid=secret-canary-4f9a/i' })),
    ).toBe('GET /app;jsessionid=%3Credacted%3E/i');
    // the fallback must not carry a query / fragment either
    expect(requestName(ctx({ method: 'GET', url: '/x?token=secret-canary-4f9a#f' }))).toBe(
      'GET /x',
    );
    expect(
      requestName(ctx({ method: 'GET', url: 'http:/u:secret-canary-4f9a@h/x' })),
    ).not.toContain('secret-canary-4f9a');
  });
});

describe('setupElysia hooks', () => {
  it('onRequest opens the context (enterWith), starts a trace, mapResponse finishes OK', () => {
    const store = fakeStore();
    const txn = fakeTxn();
    const client = fakeClient({ store, perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client, newContextId: () => 'cid-1' });
    const c = ctx({
      method: 'POST',
      url: 'http://x/o/7',
      route: '/o/:id',
      status: 201,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });

    cap.onRequest?.(c);
    expect(store.enterWith).toHaveBeenCalledTimes(1);
    const [openedCtx] = store.enterWith.mock.calls[0] as [
      { contextId: string; attributes: object },
    ];
    expect(openedCtx.contextId).toBe('cid-1');
    expect(openedCtx.attributes).toEqual({ 'http.method': 'POST', 'http.url': '/o/7' });
    const startTx = (client.ext as () => { startTransaction: ReturnType<typeof vi.fn> })()
      .startTransaction;
    expect(startTx).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'POST /o/:id',
        operation: 'http.server',
        continuation: {
          traceId: '0af7651916cd43dd8448eb211c80319c',
          parentSpanId: 'b7ad6b7169203331',
          sampled: true,
        },
      }),
    );
    expect(store.setTrace).toHaveBeenCalledWith({
      traceId: 'trace-1',
      spanId: 'span-1',
      sampled: true,
    });

    cap.mapResponse?.(c);
    expect(txn.setName).toHaveBeenCalledWith('POST /o/:id');
    expect(txn.setAttribute).toHaveBeenCalledWith('http.method', 'POST');
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 201);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  // A manual rename (client.ext('performance').setRouteName()/setActiveTransactionName())
  // stamps 'bugsee.name_source' on the transaction; server-instrument's finishWith must NOT clobber it
  // with the automatic route-derived name. This exercises the check against a Transaction double whose
  // getAttributes() actually reports the stamp, not one that omits the method entirely.
  it('does NOT clobber a manual rename (name-source attribute present) with the automatic route name', () => {
    const store = fakeStore();
    const txn = fakeTxn({ getAttributes: vi.fn(() => ({ 'bugsee.name_source': 'route' })) });
    const client = fakeClient({ store, perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client, newContextId: () => 'cid-1' });
    const c = ctx({ method: 'POST', url: 'http://x/o/7', route: '/o/:id', status: 200 });
    cap.onRequest?.(c);
    cap.mapResponse?.(c);
    expect(txn.setName).not.toHaveBeenCalled(); // the manual rename wins
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 200);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('onError gives a thrown non-Error a call site without the adapter frames', () => {
    const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve());
    const client = fakeClient({
      store: fakeStore(),
      perf: { startTransaction: vi.fn(() => fakeTxn()) },
      logException,
    });
    const cap = wire({ getClient: () => client });
    const c = errCtx({ route: '/x', code: 'UNKNOWN', error: 'thrown string' as never });
    cap.onRequest?.(c);
    function elysiaInternals(): void {
      cap.onError?.(c);
    }
    elysiaInternals();
    const options = logException.mock.calls[0]?.[1] as { callSiteStack?: string };
    expect(options.callSiteStack).toContain('elysiaInternals');
    expect(options.callSiteStack).not.toMatch(/at (?:\S+\.)?bugseeElysiaOnError /);
  });

  it('onError reports a server error (UNKNOWN), sets the route, finishes ERROR', () => {
    const store = fakeStore();
    const txn = fakeTxn();
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({
      store,
      perf: { startTransaction: vi.fn(() => txn) },
      logException,
    });
    const cap = wire({ getClient: () => client });
    const err = new Error('boom');
    const c = errCtx({ route: '/x/:id', code: 'UNKNOWN', error: err });

    cap.onRequest?.(c);
    cap.onError?.(c);
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(store.setAttribute).toHaveBeenCalledWith('http.route', '/x/:id');
    cap.mapResponse?.(c);
    expect(txn.finish).toHaveBeenCalledWith('ERROR');
  });

  it('stamps http.route with the URL path when no route pattern is known', () => {
    const store = fakeStore();
    const client = fakeClient({ store });
    const cap = wire({ getClient: () => client });
    cap.onError?.(errCtx({ url: 'http://x/raw', code: 'UNKNOWN', error: new Error('x') }));
    expect(store.setAttribute).toHaveBeenCalledWith('http.route', '/raw');
  });

  it('onError skips a framework error (NOT_FOUND) and finishes OK — WITHOUT mapResponse', () => {
    // WAVE 6.8. This test used to call `cap.mapResponse?.(c)` by hand, and that is what hid the defect:
    // real Elysia short-circuits a NOT_FOUND and NEVER calls mapResponse. Probed on Elysia 1.4 via
    // `app.handle`, hook order per request:
    //   matched route      → onRequest | mapResponse
    //   UNMATCHED (404)    → onRequest | onError NOT_FOUND            ← no mapResponse
    //   wrong METHOD (404) → onRequest | onError NOT_FOUND            ← no mapResponse
    //   VALIDATION (422)   → onRequest | onError VALIDATION | mapResponse
    //   PARSE (400)        → onRequest | onError PARSE | mapResponse
    // So NOT_FOUND is the one code that has to be finished from onError, and the only one.
    const txn = fakeTxn();
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) }, logException });
    const cap = wire({ getClient: () => client });
    const c = errCtx({ code: 'NOT_FOUND', error: new Error('nf') });
    cap.onRequest?.(c);
    cap.onError?.(c);
    expect(logException).not.toHaveBeenCalled();
    expect(txn.finish).toHaveBeenCalledWith('OK'); // finished by onError alone
  });

  it('records 404 as the status of an unmatched route', () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = errCtx({ code: 'NOT_FOUND', error: new Error('nf') });
    cap.onRequest?.(c);
    cap.onError?.(c);
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 404);
  });

  it('finishes a NOT_FOUND exactly ONCE even if mapResponse does run', () => {
    // Defensive against an Elysia version that stops short-circuiting: the finish is idempotent because
    // the state is removed first, so mapResponse takes its `state === undefined` early return.
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = errCtx({ code: 'NOT_FOUND', error: new Error('nf') });
    cap.onRequest?.(c);
    cap.onError?.(c);
    cap.mapResponse?.(c);
    expect(txn.finish).toHaveBeenCalledTimes(1);
  });

  it('a MAPPED error still finishes once, from mapResponse — not twice', () => {
    // VALIDATION/PARSE/UNKNOWN all reach mapResponse (probed above), and mapResponse is where the real
    // response status is known. Finishing those from onError as well would double-count every 5xx.
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = errCtx({ code: 'UNKNOWN', error: new Error('boom'), status: 500 });
    cap.onRequest?.(c);
    cap.onError?.(c);
    cap.mapResponse?.(c);
    expect(txn.finish).toHaveBeenCalledTimes(1);
    expect(txn.finish).toHaveBeenCalledWith('ERROR');
  });

  it('pins the PARAMETRIZED route name on the finished transaction', () => {
    // Review #7: deleting `setRoute(nameRoute(c))` survived the entire suite. It is not behaviour-neutral
    // — without it the transaction is named `GET /users/42` instead of `GET /users/:id`, which is both the
    // cardinality control and the PII control for span names.
    //
    // The route ARRIVES LATE, and modelling that is the whole point. Probed on Elysia 1.4:
    //   GET /users/42 → onRequest   c.route = undefined   (routing has not run yet)
    //                 → mapResponse c.route = /users/:id
    // A test that hands the route to `onRequest` — as this one first did — makes the name correct from the
    // start, so deleting `setRoute` changes nothing and the mutant survives. That is exactly how review #7
    // slipped through 30 tests.
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = ctx({ method: 'GET', url: 'http://x/users/42', status: 200 });
    cap.onRequest?.(c); // no route yet → the span opens named from the raw PATH
    (c as { route?: string }).route = '/users/:id'; // …routing runs…
    cap.mapResponse?.(c);
    expect(txn.setName).toHaveBeenCalledWith('GET /users/:id');
    expect(txn.setName).not.toHaveBeenCalledWith('GET /users/42'); // never the id-bearing name
  });

  it('reports a numeric 5xx status code and skips a numeric 4xx', () => {
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({ logException });
    const cap = wire({ getClient: () => client });
    cap.onError?.(errCtx({ code: 503, error: new Error('down') }));
    expect(logException).toHaveBeenCalledTimes(1);
    cap.onError?.(errCtx({ code: 404, error: new Error('nf') }));
    expect(logException).toHaveBeenCalledTimes(1); // 404 not reported
  });

  it('honors a custom shouldReport (report even a NOT_FOUND)', () => {
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({ logException });
    const cap = wire({ getClient: () => client, shouldReport: () => true });
    const err = new Error('nf');
    cap.onError?.(errCtx({ code: 'NOT_FOUND', error: err }));
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
  });

  it('resolves the user and stamps it on the context', () => {
    const store = fakeStore();
    const client = fakeClient({ store });
    const cap = wire({ getClient: () => client, user: () => 'bob@x.com' });
    cap.onRequest?.(ctx());
    const [openedCtx] = store.enterWith.mock.calls[0] as [{ user?: string }];
    expect(openedCtx.user).toBe('bob@x.com');
  });

  it('reports without the performance extension (no transaction) and without a store', () => {
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({ logException }); // no perf, no store
    const cap = wire({ getClient: () => client });
    const c = errCtx({ code: 'UNKNOWN', error: new Error('boom') });
    cap.onRequest?.(c);
    cap.onError?.(c);
    expect(logException).toHaveBeenCalled();
    expect(() => cap.mapResponse?.(c)).not.toThrow();
  });

  it('all hooks are no-ops when no client is launched', () => {
    const store = fakeStore();
    const cap = wire({ getClient: () => undefined });
    const c = errCtx({ code: 'UNKNOWN', error: new Error('x') });
    cap.onRequest?.(c);
    cap.onError?.(c);
    cap.mapResponse?.(c);
    expect(store.enterWith).not.toHaveBeenCalled();
  });

  it('swallows a thrown getClient in every hook (never breaks the request)', () => {
    const cap = wire({
      getClient: () => {
        throw new Error('resolve failed');
      },
    });
    const c = errCtx({ code: 'UNKNOWN', error: new Error('x') });
    expect(() => cap.onRequest?.(c)).not.toThrow();
    expect(() => cap.onError?.(c)).not.toThrow();
    expect(() => cap.mapResponse?.(c)).not.toThrow();
  });

  it('does not touch an already-finished transaction', () => {
    const txn = fakeTxn({ isFinished: vi.fn(() => true) });
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = ctx();
    cap.onRequest?.(c);
    cap.mapResponse?.(c);
    expect(txn.finish).not.toHaveBeenCalled();
    expect(txn.setName).not.toHaveBeenCalled(); // guarded BEFORE any mutation
  });

  it('falls back to status 500 for the txn when set.status is not numeric (ERROR)', () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = errCtx({ code: 'UNKNOWN', error: new Error('x') }); // no numeric set.status
    cap.onRequest?.(c);
    cap.onError?.(c);
    cap.mapResponse?.(c);
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 500); // outcome ERROR → 500
  });

  it('falls back to status 200 for the txn on a clean success with no numeric set.status', () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = ctx(); // success: no onError → outcome OK, no numeric set.status
    cap.onRequest?.(c);
    cap.mapResponse?.(c);
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 200);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('records the true status (e.g. 503) from a numeric error code', () => {
    const txn = fakeTxn();
    const client = fakeClient({ perf: { startTransaction: vi.fn(() => txn) } });
    const cap = wire({ getClient: () => client });
    const c = errCtx({ code: 503, error: new Error('down') }); // set.status unreliable in onError
    cap.onRequest?.(c);
    cap.onError?.(c);
    cap.mapResponse?.(c);
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 503);
  });

  it('starts a transaction WITHOUT continuation when there is no inbound traceparent', () => {
    const txn = fakeTxn();
    const startTransaction = vi.fn(() => txn);
    const client = fakeClient({ store: fakeStore(), perf: { startTransaction } });
    const cap = wire({ getClient: () => client });
    cap.onRequest?.(ctx()); // no traceparent header
    expect(startTransaction).toHaveBeenCalledWith(
      expect.not.objectContaining({ continuation: expect.anything() }),
    );
  });

  it('defaults to the carrier client when no options are given (no-op without a launch)', () => {
    const cap = wire(undefined);
    expect(() => cap.onRequest?.(ctx())).not.toThrow();
  });
});

describe('refactor: mapResponse guard + re-entrancy', () => {
  it('mapResponse is a no-op when no onRequest opened a span', () => {
    const cap = wire({ getClient: () => fakeClient({}) });
    expect(() => cap.mapResponse?.(ctx())).not.toThrow();
  });

  it('re-entrancy: refines a RUN-SCOPED owner — one txn, reports on the owner, finish no-op', async () => {
    const { createNodeRequestContextStore, runServerRequest } = await import('@bugsee/node');
    const store = createNodeRequestContextStore();
    const ownerTxn = fakeTxn();
    const startTransaction = vi.fn(() => ownerTxn);
    const logException = vi.fn(() => Promise.resolve());
    const client = fakeClient({ store, perf: { startTransaction }, logException });
    const cap = wire({ getClient: () => client, newContextId: () => 'adapter' });
    const err = new Error('boom');
    const c = errCtx({ url: 'http://x/users/7', route: '/users/:id', code: 'UNKNOWN', error: err });
    runServerRequest(
      { method: 'GET', url: '/users/7' },
      { getClient: () => client, newContextId: () => 'owner' },
      () => {
        cap.onRequest?.(c); // refiner (run-scoped owner active) — no new context/txn
        expect(store.getCurrent()?.contextId).toBe('owner');
        cap.onError?.(c); // reports the UNKNOWN error on the owner context
        cap.mapResponse?.(c); // refiner finish → no-op
        expect(store.getCurrent()?.attributes?.['http.route']).toBe('/users/:id');
        return null;
      },
    );
    expect(startTransaction).toHaveBeenCalledTimes(1); // owner only
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(ownerTxn.finish).not.toHaveBeenCalled(); // refiner finish was a no-op
  });
});
