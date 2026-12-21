import {
  applyJsProfilingPolicyOnWriteHead,
  type NodeResponseLike,
  resolveJsProfilingDocumentPolicy,
} from '@bugsee/adapter-kit';
import { getCarrierClient, readCallerOptions } from '@bugsee/core';
import {
  type Bugsee,
  defaultShouldReport,
  neverThrow,
  type RequestContextStore,
  RequestContextStoreToken,
  reportServerThrown,
  runServerRequest,
  type ServerInstrumentOptions,
} from '@bugsee/node';
import { ArrayIsArray } from '@bugsee/util';

// The Express adapter. Two opt-in middlewares over the shared server-instrumentation core (@bugsee/node):
//   requestHandler() — opens a per-request context + http.server transaction via `runServerRequest`
//     (run-scoped), continues an inbound W3C trace, refines the route once routing has run, and finishes
//     on response. When the node:http auto-instrument also owns the request, this REFINES that span
//     instead of opening a second context/transaction (first-owner-wins re-entrancy — the core handles it).
//   errorHandler() — reports an unhandled route error against the in-flight span, then forwards via
//     next(err). Express reports EVERY unhandled route error (its policy is "always report").
// Fully defensive: never throws into the route pipeline, always calls next/next(err); the client is the
// process-singleton carrier client (a no-op when none is launched).

/** Minimal structural Express request — express is a PEER, not a dependency. */
export interface ExpressRequest {
  method?: string;
  url?: string;
  originalUrl?: string;
  /** The path the ROUTER matched — relative to where that router is mounted. */
  route?: { path?: string };
  /** The mount prefix of the router handling this request (`''` for the app itself). */
  baseUrl?: string;
  headers: Record<string, string | string[] | undefined>;
}
/** Minimal structural Express response. */
export interface ExpressResponse {
  statusCode?: number;
  once(event: string, listener: () => void): unknown;
}
export type NextFunction = (err?: unknown) => void;
export type RequestMiddleware = (
  req: ExpressRequest,
  res: ExpressResponse,
  next: NextFunction,
) => void;
export type ErrorMiddleware = (
  err: unknown,
  req: ExpressRequest,
  res: ExpressResponse,
  next: NextFunction,
) => void;

export interface ExpressAdapterOptions {
  /**
   * Extract the end-user identity for reports produced during this request. Privacy-safe default: OFF —
   * nothing identity-bearing is read unless this getter is provided. Return undefined to skip a request.
   */
  user?: (req: ExpressRequest) => string | undefined;
  /** Resolve the active client; default the process-singleton carrier client. Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Mint a context id; default a portable random id. Injectable for tests. */
  newContextId?: () => string;
  /** Override the report decision. Default: report errors with no status / a 5xx status, skip 4xx —
   *  the same default every other backend adapter uses. */
  shouldReport?: (err: unknown) => boolean;
  /** Where an SDK-internal failure is reported. Never thrown into the request. */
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
  headers: ExpressRequest['headers'],
  lowercaseName: string,
): string | undefined => {
  const value = headers[lowercaseName];
  return ArrayIsArray(value) ? value[0] : value;
};

/**
 * The full route PATTERN for this request: the router's mount prefix joined to the path it matched.
 *
 * `req.route.path` alone is relative to the router, so a router mounted at `/projects/:id/tasks`
 * reported its `POST /` handler as `"/"` and its `GET /:taskId` as `"/:taskId"` — every nested router
 * in a real application misattributed, and every router's root handler grouped together.
 */
const routeOf = (req: ExpressRequest): string | undefined => {
  const path = req.route?.path;
  if (path === undefined) return undefined;
  const base = (req.baseUrl ?? '').replace(/\/+$/, ''); // Express may hand back a trailing slash
  if (base === '') return path;
  return path === '/' ? base : `${base}${path}`;
};
const urlOf = (req: ExpressRequest): string => req.originalUrl ?? req.url ?? '';

const resolveStore = (client: Bugsee): RequestContextStore | undefined =>
  client.getServiceProvider(RequestContextStoreToken).getImmediate({ optional: true }) ?? undefined;

// Express options → the core's instrument options (getClient/newContextId; express carries `user` per
// request on the ServerRequestInfo instead). Only set keys that are provided (exactOptionalPropertyTypes).
const toOptions = (options: ExpressAdapterOptions): ServerInstrumentOptions => ({
  ...(options.getClient !== undefined
    ? { getClient: options.getClient }
    : { getClient: defaultGetClient }),
  ...(options.newContextId !== undefined ? { newContextId: options.newContextId } : {}),
  // The same predicate the error handler uses, so the two halves of the adapter agree on what is
  // worth reporting whether the app wires them by hand or through setupExpress.
  shouldReport: options.shouldReport ?? defaultShouldReport,
});

const defaultGetClient = (): Bugsee | undefined => getCarrierClient<Bugsee>();

/**
 * Express middleware that opens a per-request Bugsee context (+ an `http.server` APM transaction when the
 * performance extension is wired) for the duration of the request.
 */
export function requestHandler(givenOptions: ExpressAdapterOptions = {}): RequestMiddleware {
  // Read ONCE, guarded (round 20): a hostile options argument (`null`, a revoked Proxy, a throwing getter) is ignored and told, never
  // thrown out of the app's bootstrap.
  const options = readCallerOptions<ExpressAdapterOptions>('requestHandler', givenOptions);
  const opts = toOptions(options);
  const documentPolicy = resolveJsProfilingDocumentPolicy(
    options.jsProfilingDocumentPolicy,
    options.onError,
  );
  return (req, res, next) => {
    if (documentPolicy) {
      // Wraps this response's writeHead: the policy is added when the headers go out, if they turn out to be HTML.
      neverThrow(
        () => applyJsProfilingPolicyOnWriteHead(res as unknown as NodeResponseLike),
        options.onError,
      );
    }
    // Built INSIDE a guard: the engine cannot see this work, and `options.user` is an application-supplied
    // callback that needs no SDK bug to throw (`(req) => req.headers.authorization.split(' ')[1]` on any
    // unauthenticated request). Unguarded it 500'd the request and handed express's own error middleware a
    // Bugsee-internal TypeError as if it were the app's bug — measured on real express 5.
    const info = neverThrow(() => {
      const route = routeOf(req);
      const traceparent = headerValue(req.headers, 'traceparent');
      const user = options.user?.(req);
      return {
        method: req.method ?? 'GET',
        url: urlOf(req),
        ...(route !== undefined ? { route } : {}),
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...(user !== undefined ? { user } : {}),
      };
    }, options.onError) ?? { method: 'GET', url: '' };
    runServerRequest(info, opts, (span) => {
      // Round 22: a listener on the application's response — its reads of `req` / `res` (a non-string `baseUrl`, a throwing getter)
      // threw out of `res.emit('finish')` (an uncaught exception), and a response without `once` threw before `next()`. Guarded.
      const finalize = (): void => {
        const finalRoute = neverThrow(() => routeOf(req)); // the parametrized route is known once routing has run
        if (finalRoute !== undefined) {
          span.setRoute(finalRoute);
        }
        span.finish(neverThrow(() => res.statusCode) ?? 0);
      };
      neverThrow(() => {
        res.once('finish', finalize);
        res.once('close', finalize);
      });
      next();
    });
  };
}

/**
 * Express error middleware: report an unhandled route error against the in-flight span (enriched with the
 * matched route), then forward it via next(err). The 4-arg signature is what express uses to recognize an
 * error handler.
 */
export function errorHandler(givenOptions: ExpressAdapterOptions = {}): ErrorMiddleware {
  const options = readCallerOptions<ExpressAdapterOptions>('errorHandler', givenOptions); // read ONCE, guarded (round 20)
  const getClient = options.getClient ?? defaultGetClient;
  const shouldReport = options.shouldReport ?? defaultShouldReport;
  return function bugseeExpressErrorHandler(err, req, _res, next) {
    try {
      const client = getClient();
      if (client !== undefined && shouldReport(err)) {
        const store = resolveStore(client);
        // Enrich the active context (the in-flight request's — the http-layer owner's under re-entrancy)
        // with the matched route, then report.
        const route = routeOf(req);
        if (store !== undefined && route !== undefined) {
          try {
            store.setAttribute('http.route', route);
          } catch {
            // The route stamp is enrichment, not the report: a context that refuses it must not cost the report.
          }
        }
        reportServerThrown(client, err, bugseeExpressErrorHandler);
      }
    } catch {
      // the adapter must never replace the app's own error handling
    }
    next(err);
  };
}
