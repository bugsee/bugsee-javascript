import {
  applyJsProfilingPolicy,
  type HeadersLike,
  isDocumentStatus,
  isHtmlContentType,
  mergeDocumentPolicy,
  resolveJsProfilingDocumentPolicy,
} from '@bugsee/adapter-kit';
import { getCarrierClient, readCallerOptions } from '@bugsee/core';
import {
  type Bugsee,
  defaultShouldReport,
  neverThrow,
  openServerRequest,
  type RequestContextStore,
  RequestContextStoreToken,
  reportServerThrown,
  type ServerInstrumentOptions,
  type ServerRequestSpan,
} from '@bugsee/node';
import { ArrayIsArray } from '@bugsee/util';

// The Fastify adapter.
// Fastify is hook-based, so a single setupFastify(app) call installs lifecycle hooks over the shared
// server-instrumentation core (@bugsee/node):
//   onRequest      — open the request context + http.server transaction via `openServerRequest` (enterWith,
//                    since the hook returns before the route handler) — or REFINE the node:http-layer
//                    owner's span when that auto-instrument also runs (first-owner-wins re-entrancy; the
//                    core handles it). The span is held per-request in a WeakMap.
//   onError        — report a route error against the request's span (UNHANDLED unless the app installed its own `setErrorHandler`:
//                    a recovery path), gated by `shouldReport`
//                    (default: skip 4xx, incl. Fastify's own FST_ERR_VALIDATION schema-validation errors —
//                    the same status-based default every other backend adapter uses).
//   onResponse     — finish the transaction (route-parametrized name + status).
//   onRequestAbort — cancel the transaction (a client abort fires this, not onResponse).
// Fully defensive: a hook failure never breaks the request, and done() is always called. The client is the
// process-singleton carrier client (a no-op when none is launched). fastify is a PEER dependency.

/** Minimal structural Fastify request — fastify is a PEER, not a dependency. */
export interface FastifyRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  /** The matched route pattern (`/users/:id`), available once routing has run. */
  routeOptions?: { url?: string };
  /** The (encapsulated) instance serving the route: its `errorHandler` is the one `setErrorHandler` installed, else Fastify's default. */
  server?: { errorHandler?: unknown };
}
/** Minimal structural Fastify reply. */
export interface FastifyReply {
  statusCode?: number;
  getHeader?(name: string): unknown;
  header?(name: string, value: string): unknown;
}
export type FastifyHookDone = (err?: unknown) => void;
/** The minimal Fastify instance surface setupFastify needs. */
export interface FastifyInstance {
  addHook(name: string, handler: (...args: never[]) => unknown): unknown;
}

export interface FastifyAdapterOptions {
  /**
   * Extract the end-user identity for reports during this request. Privacy-safe default: OFF — nothing
   * identity-bearing is read unless this getter is provided.
   */
  user?: (req: FastifyRequest) => string | undefined;
  /** Resolve the active client; default the process-singleton carrier client. Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Mint a context id; default a portable random id. Injectable for tests. */
  newContextId?: () => string;
  /**
   * Override the report decision. Default {@link defaultShouldReport}: report errors with no status / a
   * 5xx status, skip 4xx — the same default every other backend adapter uses. Fastify's own Ajv-based
   * schema validation raises `FST_ERR_VALIDATION` with `statusCode: 400`, which this default duck-types
   * out — a routine client-input mistake no longer floods the issue list like a thrown 5xx would.
   */
  shouldReport?: (err: unknown) => boolean;
  /**
   * Where an SDK-internal failure in the adapter is reported. It is never thrown into the host: setup runs
   * at server bootstrap, where a throw would stop the app starting. Without a sink the containment is
   * silent, which is why this exists.
   */
  onError?: (error: unknown) => void;
  /**
   * Serve HTML responses with `Document-Policy: js-profiling`, which the browser CPU profiler (`profiling: true` in the
   * client options) needs: without it the `Profiler` constructor throws and profiling stays off. Default `false`: the
   * header is never added unless you ask. It is APPENDED to a `Document-Policy` the response already has (an existing
   * `js-profiling` member is kept as written) and only HTML documents get it, not JSON, assets or redirects. Only boolean
   * `true` turns it on; any other value stays OFF and is reported to `onError`.
   */
  jsProfilingDocumentPolicy?: boolean;
}

const headerValue = (
  headers: FastifyRequest['headers'],
  lowercaseName: string,
): string | undefined => {
  const value = headers[lowercaseName];
  return ArrayIsArray(value) ? value[0] : value;
};

const isFetchResponse = (value: unknown): value is Response =>
  typeof (value as { status?: unknown } | null | undefined)?.status === 'number' &&
  typeof (value as { headers?: { get?: unknown } }).headers?.get === 'function';

const routeOf = (req: FastifyRequest): string | undefined => req.routeOptions?.url;
const urlOf = (req: FastifyRequest): string => req.url ?? '';
const defaultGetClient = (): Bugsee | undefined => getCarrierClient<Bugsee>();

const resolveStore = (client: Bugsee): RequestContextStore | undefined =>
  client.getServiceProvider(RequestContextStoreToken).getImmediate({ optional: true }) ?? undefined;

const toOptions = (options: FastifyAdapterOptions): ServerInstrumentOptions => ({
  ...(options.getClient !== undefined
    ? { getClient: options.getClient }
    : { getClient: defaultGetClient }),
  ...(options.newContextId !== undefined ? { newContextId: options.newContextId } : {}),
});

/**
 * One-call Fastify setup: installs the request / error / response (+ request-abort) hooks. Call on the
 * ROOT Fastify instance — Fastify hooks are encapsulated per scope, so the hooks cover this instance and
 * its child plugins, NOT a parent/sibling scope. Hook-vs-route ordering does NOT matter (Fastify binds
 * hooks at ready time), so it may be called before or after your routes — just register it on the root.
 */
/**
 * CONTAINED. This runs at SERVER BOOTSTRAP, walking a host-supplied app/server object and calling its
 * registration methods. An unguarded throw here does not cost one report — it stops the application
 * starting at all, which is the most severe form of the failure this guard exists to prevent.
 *
 * The failure is routed to `onError`, NOT swallowed. Containing a bootstrap failure silently would trade
 * this crash for a defect that silently disables a feature; reporting it keeps the
 * app alive AND tells anyone who wired a sink that instrumentation did not install.
 */
export function setupFastify(app: FastifyInstance, givenOptions: FastifyAdapterOptions = {}): void {
  // Read ONCE, guarded (round 20): `options.onError` itself was read raw, so `null` or a revoked Proxy threw out of bootstrap.
  const options = readCallerOptions<FastifyAdapterOptions>('setupFastify', givenOptions);
  neverThrow(() => setupFastifyUnsafe(app, options), options.onError);
}

function setupFastifyUnsafe(app: FastifyInstance, options: FastifyAdapterOptions = {}): void {
  const opts = toOptions(options);
  const documentPolicy = resolveJsProfilingDocumentPolicy(
    options.jsProfilingDocumentPolicy,
    options.onError,
  );
  // Per-request span, keyed by the request object (GC'd with it — no decorator, no request mutation).
  const spans = new WeakMap<object, ServerRequestSpan>();

  const onRequest = (req: FastifyRequest, _reply: FastifyReply, done: FastifyHookDone): void => {
    try {
      const route = routeOf(req);
      const traceparent = headerValue(req.headers, 'traceparent');
      const user = options.user?.(req);
      const info = {
        method: req.method ?? 'GET',
        url: urlOf(req),
        ...(route !== undefined ? { route } : {}),
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...(user !== undefined ? { user } : {}),
      };
      spans.set(req, openServerRequest(info, opts)); // enterWith + own/refine + txn
    } catch {
      // never break the request
    }
    done();
  };

  const getClient = options.getClient ?? defaultGetClient;
  const shouldReport = options.shouldReport ?? defaultShouldReport;
  // `setErrorHandler` stores the app's function as `func.bind(instance)` (Fastify 4 and 5), so its name always starts with `bound `, and
  // that survives minification; Fastify's own default handler is never bound. Identifying the DEFAULT by its name would fail the other way
  // under a minifier (every error filed handled), so the app's handler is the positive match. The app's handler is a recovery path (#689):
  // it answers the error. Anything unreadable keeps the unhandled default, and so does a handler set on a single route (not exposed on the request).
  const appHandlesErrors = (req: FastifyRequest): boolean => {
    try {
      const handler = req.server?.errorHandler;
      return typeof handler === 'function' && handler.name.startsWith('bound ');
    } catch {
      return false;
    }
  };
  const onError = (
    req: FastifyRequest,
    _reply: FastifyReply,
    error: unknown,
    done: FastifyHookDone,
  ): void => {
    try {
      const client = getClient();
      // Gate the report on shouldReport (default: skip 4xx, incl. Fastify's own
      // FST_ERR_VALIDATION schema-validation errors, which carry statusCode: 400) — a client mistake is
      // not an application defect, and the app can override the decision entirely via `shouldReport`.
      if (client !== undefined && shouldReport(error)) {
        // Report against the active context (the in-flight request's — the http-layer owner's under
        // re-entrancy), enriched with the matched route.
        const store = resolveStore(client);
        const route = routeOf(req);
        if (store !== undefined && route !== undefined) {
          try {
            store.setAttribute('http.route', route);
          } catch {
            // The route stamp is enrichment, not the report: a context that refuses it must not cost the report.
          }
        }
        // `onError` runs BEFORE the app's handler (Fastify 5), so the verdict is the handler's EXISTENCE, not its outcome.
        reportServerThrown(client, error, onError, { recovered: appHandlesErrors(req) });
      }
    } catch {
      // never break Fastify's error handling
    }
    done();
  };

  const onResponse = (req: FastifyRequest, reply: FastifyReply, done: FastifyHookDone): void => {
    try {
      const span = spans.get(req);
      if (span !== undefined) {
        spans.delete(req); // onResponse fires once; the delete + the span's own guard make a repeat a no-op
        const route = routeOf(req);
        if (route !== undefined) {
          span.setRoute(route);
        }
        span.finish(reply.statusCode ?? 0);
      }
    } catch {
      // never break the response lifecycle
    }
    done();
  };

  // A client abort fires onRequestAbort, NOT onResponse — cancel the transaction so it is still delivered
  // rather than dropped. (req, done) — no reply on this hook.
  const onRequestAbort = (req: FastifyRequest, done: FastifyHookDone): void => {
    try {
      const span = spans.get(req);
      if (span !== undefined) {
        spans.delete(req);
        span.cancel();
      }
    } catch {
      // never break the abort lifecycle
    }
    done();
  };

  // `onSend` runs once the payload and its Content-Type are final and before the headers go out: the point where "is
  // this an HTML document" is known. The reply's headers are read/written through its own accessors.
  const onSend = (
    _req: FastifyRequest,
    reply: FastifyReply,
    payload: unknown,
    done: (err: unknown, payload: unknown) => void,
  ): void => {
    neverThrow(() => {
      // A route that returns a native `Response`: Fastify copies its status and headers onto the reply only AFTER this
      // hook, so the reply still holds stale metadata and the Response is what describes the page.
      const native = isFetchResponse(payload) ? payload : undefined;
      if (!isDocumentStatus(native?.status ?? reply.statusCode)) return;
      const replyHeaders: HeadersLike = {
        get(name) {
          const value = reply.getHeader?.(name);
          return ArrayIsArray(value) ? value.join(', ') : typeof value === 'string' ? value : null;
        },
        set(name, value) {
          reply.header?.(name, value);
        },
      };
      if (native === undefined) {
        applyJsProfilingPolicy(replyHeaders);
        return;
      }
      // What Fastify will send: the Response's own headers, over the reply's.
      const type = native.headers.get('content-type') ?? replyHeaders.get('content-type');
      if (!isHtmlContentType(type)) return;
      const merged = mergeDocumentPolicy(
        native.headers.get('document-policy') ?? replyHeaders.get('document-policy'),
      );
      try {
        native.headers.set('document-policy', merged);
      } catch {
        // immutable headers: the Response's own value wins over the reply's, so only a Response without one can take it
        if (native.headers.get('document-policy') === null)
          replyHeaders.set('document-policy', merged);
      }
    }, options.onError);
    done(null, payload);
  };

  app.addHook('onRequest', onRequest as never);
  app.addHook('onError', onError as never);
  app.addHook('onResponse', onResponse as never);
  app.addHook('onRequestAbort', onRequestAbort as never);
  if (documentPolicy) {
    app.addHook('onSend', onSend as never);
  }
}
