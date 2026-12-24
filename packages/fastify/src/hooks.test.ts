import type { AttributeValue } from '@bugsee/core';
import { type Bugsee, createNodeRequestContextStore, type RequestContextStore } from '@bugsee/node';
import type { PerformanceApi, Transaction } from '@bugsee/performance';
import { describe, expect, it, vi } from 'vitest';
import {
  type FastifyAdapterOptions,
  type FastifyHookDone,
  type FastifyReply,
  type FastifyRequest,
  setupFastify,
} from './index';

// --- structural fakes (fastify is a peer; the client is faked) -----------------------------------

// Fully conforming — deliberately NOT cast (`as unknown as Transaction`/`as Transaction`). Left as a
// bare object literal assigned to a `Transaction`-typed const, tsc's excess/missing-property check on a
// fresh object literal rejects this double at authoring time (a CI gate) the moment `Transaction` grows a
// member this doesn't implement.
type SpiedTransaction = Transaction & {
  setName: ReturnType<typeof vi.fn>;
  setAttribute: ReturnType<typeof vi.fn>;
  finish: ReturnType<typeof vi.fn>;
};

const fakeTransaction = (
  traceId = 'tid-1',
  spanId = 'sid-1',
  attributes: Record<string, unknown> = {},
): SpiedTransaction => {
  let finished = false;
  const txn: SpiedTransaction = {
    getTraceId: () => traceId,
    getSpanId: () => spanId,
    isSampled: () => true,
    isFinished: () => finished,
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
    getAttributes: vi.fn(() => attributes),
    getName: () => 'name',
    finish: vi.fn(() => {
      finished = true;
    }),
  };
  return txn;
};

const fakePerf = (txn = fakeTransaction()) => {
  const startTransaction = vi.fn(() => txn);
  const perf = { startTransaction, getActiveSpan: () => txn } as unknown as PerformanceApi;
  return { perf, startTransaction, txn };
};

interface FakeClientOpts {
  store?: RequestContextStore | null;
  perf?: PerformanceApi | undefined;
  logException?: ReturnType<typeof vi.fn>;
}
const fakeClient = (opts: FakeClientOpts = {}) => {
  const store = opts.store === undefined ? createNodeRequestContextStore() : opts.store;
  const logException = opts.logException ?? vi.fn(async () => ({ ok: true }));
  const client = {
    logException,
    getServiceProvider: () => ({
      getImmediate: (o?: { optional?: boolean }) =>
        o?.optional === true ? (store ?? null) : store,
    }),
    ext: (name: string) => {
      if (name === 'performance' && opts.perf !== undefined) {
        return opts.perf;
      }
      throw new Error(`Extension "${name}" is not registered`);
    },
  } as unknown as Bugsee;
  return { client, store, logException };
};

// A fake Fastify instance that records the registered hooks by name, so tests can invoke them.
type AnyHook = (...args: never[]) => unknown;
function fakeApp(options: FastifyAdapterOptions = {}) {
  const hooks: Record<string, AnyHook> = {};
  const app = {
    addHook(name: string, handler: AnyHook) {
      hooks[name] = handler;
      return app;
    },
  };
  setupFastify(app, options);
  return {
    onRequest: (req: FastifyRequest, reply: FastifyReply, done: FastifyHookDone) =>
      (hooks.onRequest as (r: FastifyRequest, p: FastifyReply, d: FastifyHookDone) => void)(
        req,
        reply,
        done,
      ),
    onError: (req: FastifyRequest, reply: FastifyReply, err: unknown, done: FastifyHookDone) =>
      (
        hooks.onError as (
          r: FastifyRequest,
          p: FastifyReply,
          e: unknown,
          d: FastifyHookDone,
        ) => void
      )(req, reply, err, done),
    onResponse: (req: FastifyRequest, reply: FastifyReply, done: FastifyHookDone) =>
      (hooks.onResponse as (r: FastifyRequest, p: FastifyReply, d: FastifyHookDone) => void)(
        req,
        reply,
        done,
      ),
    onRequestAbort: (req: FastifyRequest, done: FastifyHookDone) =>
      (hooks.onRequestAbort as (r: FastifyRequest, d: FastifyHookDone) => void)(req, done),
    hooks,
  };
}

const fakeReq = (over: Partial<FastifyRequest> = {}): FastifyRequest => ({
  method: 'GET',
  url: '/x',
  headers: {},
  ...over,
});
const fakeReply = (statusCode = 200): FastifyReply => ({ statusCode });

const TRACE = '0123456789abcdef0123456789abcdef';
const SPAN = 'aaaaaaaaaaaaaaaa';

describe('setupFastify — hook registration', () => {
  it('registers the onRequest, onError, onResponse and onRequestAbort hooks', () => {
    const { hooks } = fakeApp({ getClient: () => fakeClient().client });
    expect(Object.keys(hooks).sort()).toEqual([
      'onError',
      'onRequest',
      'onRequestAbort',
      'onResponse',
    ]);
  });
});

describe('onRequest hook', () => {
  it('opens a request context (contextId + http attributes) via enterWith', () => {
    const { client, store } = fakeClient();
    const app = fakeApp({ getClient: () => client, newContextId: () => 'ctx-1' });
    const done = vi.fn();
    app.onRequest(fakeReq({ method: 'POST', url: '/pay' }), fakeReply(), done);
    expect(done).toHaveBeenCalledTimes(1);
    expect(store?.getCurrent()?.contextId).toBe('ctx-1');
    expect(store?.getCurrent()?.attributes).toEqual({ 'http.method': 'POST', 'http.url': '/pay' });
  });

  it('extracts the user via the getter when provided', () => {
    const { client, store } = fakeClient();
    const app = fakeApp({
      getClient: () => client,
      newContextId: () => 'c',
      user: (req) => `user:${req.method}`,
    });
    app.onRequest(fakeReq({ method: 'PUT' }), fakeReply(), vi.fn());
    expect(store?.getCurrent()?.user).toBe('user:PUT');
  });

  it('starts an http.server transaction + stamps the context trace when perf is wired', () => {
    const { perf, startTransaction } = fakePerf(fakeTransaction(TRACE, SPAN));
    const { client, store } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    app.onRequest(
      fakeReq({ url: '/users/1', routeOptions: { url: '/users/:id' } }),
      fakeReply(),
      vi.fn(),
    );
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'GET /users/:id', operation: 'http.server' }),
    );
    expect(store?.getCurrent()?.trace).toEqual({ traceId: TRACE, spanId: SPAN, sampled: true });
  });

  it('continues an inbound W3C trace', () => {
    const { perf, startTransaction } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    app.onRequest(
      fakeReq({ headers: { traceparent: `00-${TRACE}-${SPAN}-01` } }),
      fakeReply(),
      vi.fn(),
    );
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        continuation: { traceId: TRACE, parentSpanId: SPAN, sampled: true },
      }),
    );
  });

  it('passes through (done) when no client / no store, and degrades without perf', () => {
    const noClient = fakeApp({ getClient: () => undefined });
    const d1 = vi.fn();
    noClient.onRequest(fakeReq(), fakeReply(), d1);
    expect(d1).toHaveBeenCalledTimes(1);

    const { client, store } = fakeClient({ perf: undefined });
    const noPerf = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    noPerf.onRequest(fakeReq(), fakeReply(), vi.fn());
    expect(store?.getCurrent()?.contextId).toBe('c');
    expect(store?.getCurrent()?.trace).toBeUndefined(); // no perf → no trace
  });

  it('never throws into the request — a failing getClient still calls done', () => {
    const app = fakeApp({
      getClient: () => {
        throw new Error('boom');
      },
    });
    const done = vi.fn();
    app.onRequest(fakeReq(), fakeReply(), done);
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe('onError hook', () => {
  it('reports the error as http-error with the route, then calls done', () => {
    const { client, store, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    const err = new Error('route blew up');
    const done = vi.fn();
    // Inside the request's context (enterWith), so the report merges it.
    store?.run({ contextId: 'c', attributes: {} as Record<string, AttributeValue> }, () => {
      app.onError(fakeReq({ routeOptions: { url: '/users/:id' } }), fakeReply(500), err, done);
    });
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(done).toHaveBeenCalledTimes(1);
  });

  // #689: the app's own `setErrorHandler` is a recovery path. Fastify runs `onError` BEFORE it, so existence decides, not outcome.
  const flagFor = (server: FastifyRequest['server']): boolean | undefined => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    app.onError(fakeReq({ server }), fakeReply(500), new Error('x'), vi.fn());
    expect(logException).toHaveBeenCalledTimes(1);
    return (logException.mock.calls[0]?.[1] as { unhandled?: boolean }).unhandled;
  };

  it('files UNHANDLED unless the handler is the BOUND function setErrorHandler stores (the default is never bound, whatever a minifier names it)', () => {
    expect(flagFor({ errorHandler: function defaultErrorHandler() {} })).toBe(true);
    expect(flagFor({ errorHandler: function a() {} })).toBe(true); // a minified default
    expect(flagFor({ errorHandler: () => {} })).toBe(true); // not bound: not setErrorHandler's
    expect(flagFor(undefined)).toBe(true);
    expect(flagFor({})).toBe(true);
    expect(flagFor({ errorHandler: 'not a function' })).toBe(true);
  });

  it('files HANDLED when the app installed its own error handler (Fastify stores it bound)', () => {
    expect(flagFor({ errorHandler: (() => {}).bind(null) })).toBeUndefined();
    expect(flagFor({ errorHandler: function appHandler() {}.bind(null) })).toBeUndefined();
    expect(flagFor({ errorHandler: function a() {}.bind(null) })).toBeUndefined(); // minified app handler
  });

  it('files UNHANDLED when reading the error handler throws (never breaks the hook)', () => {
    const server = Object.defineProperty({}, 'errorHandler', {
      get(): never {
        throw new Error('getter');
      },
    });
    expect(flagFor(server)).toBe(true);
  });

  it('gives a thrown non-Error a call site without the adapter frames', () => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client, shouldReport: () => true });
    function fastifyInternals(): void {
      app.onError(fakeReq(), fakeReply(500), 'thrown string', vi.fn());
    }
    fastifyInternals();
    const options = logException.mock.calls[0]?.[1] as { callSiteStack?: string };
    expect(options.callSiteStack).toContain('fastifyInternals');
    expect(options.callSiteStack).not.toContain('src/hooks.ts'); // no adapter frame (the test's own wrapper is hooks.test.ts)
  });

  it('sets the matched route on the active context', () => {
    const { client, store } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    const ctx = { contextId: 'c', attributes: {} as Record<string, AttributeValue> };
    store?.run(ctx, () => {
      app.onError(
        fakeReq({ routeOptions: { url: '/users/:id' } }),
        fakeReply(500),
        new Error('e'),
        vi.fn(),
      );
    });
    expect(ctx.attributes['http.route']).toBe('/users/:id');
  });

  it('still calls done when there is no client / logException throws', () => {
    const noClient = fakeApp({ getClient: () => undefined });
    const d1 = vi.fn();
    noClient.onError(fakeReq(), fakeReply(), new Error('e'), d1);
    expect(d1).toHaveBeenCalledTimes(1);

    const logException = vi.fn(() => {
      throw new Error('report boom');
    });
    const { client } = fakeClient({ logException });
    const throwing = fakeApp({ getClient: () => client });
    const d2 = vi.fn();
    throwing.onError(fakeReq(), fakeReply(), new Error('e'), d2);
    expect(d2).toHaveBeenCalledTimes(1);
  });

  // A Fastify schema-validation failure (FST_ERR_VALIDATION) carries `statusCode: 400` and must
  // NOT be reported like a thrown 5xx by default; and the app must be able to override the decision.
  it('skips a genuine Fastify schema-validation 4xx by default', () => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    // The real shape Fastify's Ajv validation raises (verified against fastify@5.12.1's compileValidator
    // codegen — instantiated as a plain Error here since fastify is a peer, not a dependency of this test).
    const validationError = Object.assign(new Error("body must have required property 'value'"), {
      code: 'FST_ERR_VALIDATION',
      statusCode: 400,
      validation: [{ keyword: 'required', message: "must have required property 'value'" }],
    });
    const done = vi.fn();
    app.onError(
      fakeReq({ routeOptions: { url: '/api/v1/metrics' } }),
      fakeReply(400),
      validationError,
      done,
    );
    expect(logException).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('reports a 5xx and skips a 4xx by default, like every other backend adapter', () => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    const notFound = Object.assign(new Error('nope'), { statusCode: 404 });
    const boom = Object.assign(new Error('boom'), { statusCode: 503 });
    app.onError(fakeReq(), fakeReply(404), notFound, vi.fn());
    expect(logException).not.toHaveBeenCalled();
    app.onError(fakeReq(), fakeReply(503), boom, vi.fn());
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('reports an error with no status at all (a plain throw)', () => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    app.onError(fakeReq(), fakeReply(500), new Error('e'), vi.fn());
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('honours a custom shouldReport override', () => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client, shouldReport: () => false });
    const boom = Object.assign(new Error('boom'), { statusCode: 503 });
    const done = vi.fn();
    app.onError(fakeReq(), fakeReply(503), boom, done);
    expect(logException).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('a custom shouldReport can opt IN a 4xx that the default would skip', () => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client, shouldReport: () => true });
    const notFound = Object.assign(new Error('nope'), { statusCode: 404 });
    app.onError(fakeReq(), fakeReply(404), notFound, vi.fn());
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('does not enrich http.route when the error is not reported (shouldReport false)', () => {
    const store = createNodeRequestContextStore();
    const { client } = fakeClient({ store });
    const app = fakeApp({ getClient: () => client, shouldReport: () => false });
    const ctx = { contextId: 'c', attributes: {} as Record<string, AttributeValue> };
    store.run(ctx, () => {
      app.onError(
        fakeReq({ routeOptions: { url: '/x' } }),
        fakeReply(400),
        new Error('e'),
        vi.fn(),
      );
    });
    expect('http.route' in ctx.attributes).toBe(false);
  });
});

describe('onResponse hook', () => {
  it('finishes the transaction with the route name + status (>= 500 → ERROR)', () => {
    const { perf, txn } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const req = fakeReq({ url: '/users/1', routeOptions: { url: '/users/:id' } });
    app.onRequest(req, fakeReply(), vi.fn()); // starts the txn (keyed by req)
    const done = vi.fn();
    app.onResponse(req, fakeReply(503), done);
    expect(txn.setName).toHaveBeenCalledWith('GET /users/:id');
    expect(txn.setAttribute).toHaveBeenCalledWith('http.method', 'GET');
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 503);
    expect(txn.finish).toHaveBeenCalledWith('ERROR');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('finishes with OK for < 500 and only once (idempotent across responses)', () => {
    const { perf, txn } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const req = fakeReq();
    app.onRequest(req, fakeReply(), vi.fn());
    app.onResponse(req, fakeReply(200), vi.fn());
    app.onResponse(req, fakeReply(200), vi.fn()); // no-op (already finished + removed)
    expect(txn.finish).toHaveBeenCalledTimes(1);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('is a no-op (still calls done) when there was no transaction for the request', () => {
    const { client } = fakeClient({ perf: undefined });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const req = fakeReq();
    app.onRequest(req, fakeReply(), vi.fn()); // no perf → no txn
    const done = vi.fn();
    app.onResponse(req, fakeReply(200), done);
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe('defaults + edge branches (coverage)', () => {
  it('defaults to the carrier client (none launched → pass-through on every hook)', () => {
    const app = fakeApp(); // no getClient → defaultGetClient → getCarrierClient() → undefined
    const d1 = vi.fn();
    app.onRequest(fakeReq(), fakeReply(), d1);
    expect(d1).toHaveBeenCalledTimes(1);
    const d2 = vi.fn();
    app.onError(fakeReq(), fakeReply(), new Error('e'), d2);
    expect(d2).toHaveBeenCalledTimes(1);
    const d3 = vi.fn();
    app.onResponse(fakeReq(), fakeReply(), d3);
    expect(d3).toHaveBeenCalledTimes(1);
  });

  it('mints a random contextId by default (portable 32-hex id)', () => {
    const { client, store } = fakeClient();
    const app = fakeApp({ getClient: () => client }); // no newContextId → the core's portable randomId
    app.onRequest(fakeReq(), fakeReply(), vi.fn());
    expect(store?.getCurrent()?.contextId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('reads the first value of an array-valued traceparent header', () => {
    const { perf, startTransaction } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    app.onRequest(
      fakeReq({ headers: { traceparent: [`00-${TRACE}-${SPAN}-01`, 'second'] } }),
      fakeReply(),
      vi.fn(),
    );
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        continuation: { traceId: TRACE, parentSpanId: SPAN, sampled: true },
      }),
    );
  });

  it('defaults method/url/route/status when the request and reply omit them', () => {
    const { perf, txn } = fakePerf();
    const { client, store } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const bareReq = { headers: {} } as FastifyRequest;
    app.onRequest(bareReq, {} as FastifyReply, vi.fn());
    expect(store?.getCurrent()?.attributes).toEqual({ 'http.method': 'GET', 'http.url': '' });
    app.onResponse(bareReq, {} as FastifyReply, vi.fn()); // statusCode undefined → 0 → OK; no route → 'GET '
    expect(txn.setName).toHaveBeenCalledWith('GET ');
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });
});

describe('review-driven coverage', () => {
  it('passes through on every hook when the context store is absent (non-node client)', () => {
    const { client } = fakeClient({ store: null });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const d1 = vi.fn();
    app.onRequest(fakeReq(), fakeReply(), d1); // store null → no enterWith, just done
    expect(d1).toHaveBeenCalledTimes(1);
    const d2 = vi.fn();
    app.onError(fakeReq({ routeOptions: { url: '/x' } }), fakeReply(), new Error('e'), d2);
    expect(d2).toHaveBeenCalledTimes(1); // resolveStore → undefined → route enrich skipped, still reports
    const d3 = vi.fn();
    app.onResponse(fakeReq(), fakeReply(), d3);
    expect(d3).toHaveBeenCalledTimes(1);
  });

  it('reports an error even with no active context (route enrich is skipped, not the report)', () => {
    const { client, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    // No enterWith/run wrapping → getCurrent() is undefined; setAttribute is a no-op but logException fires.
    app.onError(
      fakeReq({ routeOptions: { url: '/users/:id' } }),
      fakeReply(500),
      new Error('e'),
      vi.fn(),
    );
    expect(logException).toHaveBeenCalledWith(expect.any(Error), {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
  });

  it('reports an error with no route (routeOptions absent) — no http.route written', () => {
    const { client, store, logException } = fakeClient();
    const app = fakeApp({ getClient: () => client });
    const ctx = { contextId: 'c', attributes: {} as Record<string, AttributeValue> };
    store?.run(ctx, () => {
      app.onError(fakeReq(), fakeReply(500), new Error('e'), vi.fn()); // no routeOptions
    });
    expect(logException).toHaveBeenCalledWith(expect.any(Error), {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect('http.route' in ctx.attributes).toBe(false);
  });

  it('classifies an exact 500 status as ERROR (the >= 500 boundary)', () => {
    const { perf, txn } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const req = fakeReq();
    app.onRequest(req, fakeReply(), vi.fn());
    app.onResponse(req, fakeReply(500), vi.fn());
    expect(txn.finish).toHaveBeenCalledWith('ERROR');
  });

  it('names the transaction from the URL when no matched route is available', () => {
    const { perf, txn } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const req = fakeReq({ method: 'GET', url: '/raw/path' }); // no routeOptions
    app.onRequest(req, fakeReply(), vi.fn());
    app.onResponse(req, fakeReply(200), vi.fn());
    expect(txn.setName).toHaveBeenCalledWith('GET /raw/path');
  });

  it('onRequestAbort finishes the transaction as CANCELLED (a client abort sends no response)', () => {
    const { perf, txn } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const req = fakeReq();
    app.onRequest(req, fakeReply(), vi.fn()); // starts the txn
    const done = vi.fn();
    app.onRequestAbort(req, done);
    expect(txn.finish).toHaveBeenCalledWith('CANCELLED');
    expect(done).toHaveBeenCalledTimes(1);
    // onResponse after an abort is then a no-op (the txn was removed).
    app.onResponse(req, fakeReply(200), vi.fn());
    expect(txn.finish).toHaveBeenCalledTimes(1);
  });

  it('onRequestAbort is a no-op (still calls done) when there was no transaction', () => {
    const { client } = fakeClient({ perf: undefined });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'c' });
    const req = fakeReq();
    app.onRequest(req, fakeReply(), vi.fn()); // no perf → no txn
    const done = vi.fn();
    app.onRequestAbort(req, done);
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe('refactor: route refinement, abort guard, re-entrancy', () => {
  it('refines the txn name with the route discovered after onRequest (at onResponse)', () => {
    const { perf, txn } = fakePerf();
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client });
    const req = fakeReq({ method: 'GET', url: '/users/7' }); // no routeOptions yet (pre-routing)
    app.onRequest(req, fakeReply(), vi.fn());
    req.routeOptions = { url: '/users/:id' }; // routing matches AFTER onRequest
    app.onResponse(req, fakeReply(200), vi.fn());
    expect(txn.setName).toHaveBeenCalledWith('GET /users/:id'); // setRoute at finish refined the name
  });

  // A manual rename (client.ext('performance').setRouteName()/setActiveTransactionName())
  // stamps 'bugsee.name_source' on the transaction; server-instrument's finishWith must NOT clobber it
  // with the automatic route-derived name. This exercises the check against a Transaction double whose
  // getAttributes() actually reports the stamp, not one that omits the method entirely.
  it('does NOT clobber a manual rename (name-source attribute present) with the automatic route name', () => {
    const txn = fakeTransaction('tid-1', 'sid-1', { 'bugsee.name_source': 'route' });
    const { perf } = fakePerf(txn);
    const { client } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client });
    const req = fakeReq({ method: 'GET', url: '/users/7', routeOptions: { url: '/users/:id' } });
    app.onRequest(req, fakeReply(), vi.fn());
    app.onResponse(req, fakeReply(200), vi.fn());
    expect(txn.setName).not.toHaveBeenCalled(); // the manual rename wins
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 200);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('onRequestAbort is a safe no-op when no span was opened (no onRequest)', () => {
    const app = fakeApp({ getClient: () => fakeClient().client });
    const done = vi.fn();
    expect(() => app.onRequestAbort(fakeReq(), done)).not.toThrow();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('re-entrancy: refines the http-layer owner — one txn; onResponse finish is a no-op', async () => {
    const { runServerRequest } = await import('@bugsee/node');
    const { perf, startTransaction, txn } = fakePerf();
    const { client, store } = fakeClient({ perf });
    const app = fakeApp({ getClient: () => client, newContextId: () => 'adapter' });
    runServerRequest(
      { method: 'GET', url: '/users/7' },
      { getClient: () => client, newContextId: () => 'owner' },
      () => {
        const req = fakeReq({
          method: 'GET',
          url: '/users/7',
          routeOptions: { url: '/users/:id' },
        });
        app.onRequest(req, fakeReply(), vi.fn()); // refiner (owner active) — no new context/txn
        expect(store?.getCurrent()?.contextId).toBe('owner');
        app.onResponse(req, fakeReply(200), vi.fn()); // refiner finish → no-op
        return null;
      },
    );
    expect(startTransaction).toHaveBeenCalledTimes(1); // owner only
    expect(txn.finish).not.toHaveBeenCalled(); // the refiner did NOT finish the owner's txn
  });
});
