import {
  applyJsProfilingPolicy,
  type HeadersLike,
  isDocumentStatus,
  isHtmlContentType,
  resolveJsProfilingDocumentPolicy,
} from '@bugsee/adapter-kit';
import { getCarrierClient, neverThrow } from '@bugsee/core';
import { type Bugsee, runServerRequest, type ServerInstrumentOptions } from '@bugsee/node';
import { randomId, readCallerOptions } from '@bugsee/util';

// The Hono adapter.
// Hono is a PEER (structural types only). A single middleware over the shared server-instrumentation core:
//   - opens a per-request context + http.server transaction via `runServerRequest` (run-scoped) — or
//     REFINES the node:http-layer owner's span when that auto-instrument also runs (first-owner-wins
//     re-entrancy),
//   - after next() resolves, REPORTS the error via `c.error`, filed unhandled (the SDK cannot tell the app's `onError` from Hono's default) — Hono's compose catches a thrown
//     handler error and routes it to `app.onError`, so the error is observed via `c.error` (not a try/catch
//     around next()). NOTE: Hono 4 only routes `instanceof Error` throws to `c.error` (a non-Error throw is
//     invisible here); Hono 5 wraps a non-Error throw in an Error first, so it is observed. Either way we
//     stay transparent rather than wrap next().
//   - finishes the transaction (route-parametrized name + status; `c.res.status` is final by here).
// Fully defensive: never throws into the request; works across node/bun wherever the launched client
// provides the context store.

/** Minimal structural Hono request. */
export interface HonoRequestLike {
  method: string;
  path: string;
  /** Legacy (Hono 4 only) matched route pattern; REMOVED in Hono 5 (the pattern is then read structurally). */
  routePath?: string;
  header(name: string): string | undefined;
}
/** Minimal structural Hono context. */
export interface HonoContextLike {
  req: HonoRequestLike;
  /** The response (set once the handler/onError runs); `status` is final at the middleware's `finally`. */
  res?: { status: number; headers?: HeadersLike; body?: unknown };
  /** The error, set by Hono's compose when a downstream handler throws. */
  error?: unknown;
}
export type HonoNext = () => Promise<void>;
export type HonoMiddleware = (c: HonoContextLike, next: HonoNext) => Promise<void>;

export interface HonoAdapterOptions {
  /** Extract the end-user identity for reports. Privacy-safe default: OFF. */
  user?: (c: HonoContextLike) => string | undefined;
  /** Resolve the active client; default the process-singleton carrier client. Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Mint a context id; default a portable random id. Injectable for tests. */
  newContextId?: () => string;
  /** Decide whether a thrown error is reported. Default: skip Hono HTTPExceptions, report genuine errors. */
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

const defaultGetClient = (): Bugsee | undefined => getCarrierClient<Bugsee>();

// Hono 5 removed `req.routePath`; its replacement, `routePath()` of `hono/route`, reads the match result
// from a Symbol-keyed getter on the request prototype (`req[GET_MATCH_RESULT]`, a module-private `Symbol()`).
// This adapter must import NOTHING from `hono`: the published package would inline a private copy of that module
// (with its OWN symbol, so it can never read a user's request), a literal import fails webpack builds on Hono
// < 4.8, and bundled edge workers have no node_modules to resolve it from. So the same data is found
// structurally on the user's own request object, by SHAPE: a symbol-keyed accessor on the prototype chain whose
// value is `[ [[handler, route], params][], ... ]` with `route.path` a string. Anything else → undefined → the raw
// path (the caller falls back), never a throw.
type MatchedRoute = { path?: unknown };
const matchedRoutesOf = (req: object): MatchedRoute[] | undefined => {
  for (
    let proto = Object.getPrototypeOf(req);
    proto !== null;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const key of Object.getOwnPropertySymbols(proto)) {
      if (typeof Object.getOwnPropertyDescriptor(proto, key)?.get !== 'function') continue;
      const result = (req as Record<symbol, unknown>)[key];
      const entries = Array.isArray(result) ? result[0] : undefined;
      if (!Array.isArray(entries)) continue;
      const routes = entries.map((e: unknown) =>
        Array.isArray(e) && Array.isArray(e[0]) ? e[0][1] : undefined,
      );
      if (routes.every((r) => typeof (r as MatchedRoute | undefined)?.path === 'string')) {
        return routes as MatchedRoute[];
      }
    }
  }
  return undefined;
};

/** What `hono/route`'s `routePath(c, index)` returns, read structurally: the pattern of matched route `index` (default: current). */
const routePathAt = (req: HonoRequestLike, index?: number): string | undefined => {
  const routes = matchedRoutesOf(req);
  const at = index ?? (req as { routeIndex?: number }).routeIndex ?? 0;
  const path = routes?.at(at)?.path;
  return typeof path === 'string' ? path : undefined;
};

/**
 * Hono 5 only: remember the DEEPEST route index the request reached. Hono 4's `req.routePath` ended up
 * naming the last handler that actually ran (compose never restored the index), but Hono 5 restores
 * `routeIndex` when `next()` returns, so after it the index points back at THIS middleware. The highest
 * index ever assigned is the route that handled the request (a trailing catch-all that never ran is not
 * counted, and an early-answering middleware is named after itself).
 */
// Keyed by a REGISTERED symbol on the request itself (not a module-level map): two loaded copies of this package
// (ESM + CJS, or two installed versions) must still share ONE tracker per request.
const DEEPEST_KEY = Symbol.for('bugsee.hono.deepestRoute');
const trackDeepestRoute = (req: HonoRequestLike): (() => number) => {
  // ONE tracker per request: a second bugseeHono (sub-app, path-scoped install) must not replace the accessor,
  // or the outer middleware would lose every index assigned before the inner one ran.
  const existing = (req as unknown as Record<symbol, (() => number) | undefined>)[DEEPEST_KEY];
  if (typeof existing === 'function') return existing;
  const holder = req as { routeIndex?: number };
  let current = holder.routeIndex ?? 0;
  let deepest = current;
  Object.defineProperty(req, 'routeIndex', {
    configurable: true,
    get: () => current,
    set: (v: number) => {
      current = v;
      if (v > deepest) deepest = v;
    },
  });
  const read = () => deepest;
  Object.defineProperty(req, DEEPEST_KEY, { value: read, enumerable: false, configurable: true });
  return read;
};

/**
 * The matched route pattern (`/users/:id`). Hono 4: the legacy `req.routePath` (exact historical behaviour).
 * Hono 5 removed it, so the pattern is read structurally (see `matchedRoutesOf`) at `index` (default: the
 * current route index). Fallback: the raw path.
 */
const routeOf = (c: HonoContextLike, index?: () => number): string => {
  const legacy = c.req.routePath;
  if (typeof legacy === 'string') return legacy || c.req.path;
  const pattern = neverThrow(() => routePathAt(c.req, index?.()));
  return pattern || c.req.path;
};

export const requestName = (c: HonoContextLike): string => `${c.req.method} ${routeOf(c)}`;

/**
 * Default report policy: a Hono `HTTPException` (duck-typed by its `getResponse()` method) is deliberate
 * control flow, so it is NOT reported; everything else (uncaught plain Errors, etc.) IS reported.
 */
export const defaultShouldReport = (err: unknown): boolean =>
  typeof (err as { getResponse?: unknown } | null | undefined)?.getResponse !== 'function';

// Portable id (global crypto is undefined on Node 18; node:crypto is absent on edge) — see @bugsee/util.
const newRandomId = (): string => randomId();

const toOptions = (options: HonoAdapterOptions): ServerInstrumentOptions => ({
  ...(options.getClient !== undefined
    ? { getClient: options.getClient }
    : { getClient: defaultGetClient }),
  ...(options.newContextId !== undefined
    ? { newContextId: options.newContextId }
    : { newContextId: newRandomId }),
  shouldReport: options.shouldReport ?? defaultShouldReport,
});

/**
 * Add `js-profiling` to the response of an HTML document. A response whose headers are immutable (one returned from a
 * `fetch()`) is replaced by a copy, the way Hono's own docs modify such a response.
 */
const addDocumentPolicy = (c: HonoContextLike): void => {
  const res = c.res;
  if (res?.headers === undefined || !isDocumentStatus(res.status)) return;
  if (applyJsProfilingPolicy(res.headers)) return;
  if (!isHtmlContentType(res.headers.get('content-type'))) return;
  const copy = new Response(
    res.body as ConstructorParameters<typeof Response>[0],
    res as ResponseInit,
  );
  c.res = copy as unknown as typeof c.res;
  // Hono's `c.res` setter builds its own Response (merging the old headers into it), so write on what it now holds.
  applyJsProfilingPolicy(c.res?.headers);
};

/**
 * Build the Bugsee Hono middleware. Pass the result to `app.use(...)` (done for you by setupHono). A
 * transparent pass-through when no client is launched.
 */
export function bugseeHono(givenOptions: HonoAdapterOptions = {}): HonoMiddleware {
  // Read ONCE, guarded (round 20): a `null` / revoked-Proxy argument threw at build, and a throwing getter re-threw per request.
  const options = readCallerOptions<HonoAdapterOptions>('bugseeHono', givenOptions);
  const opts = toOptions(options);
  const documentPolicy = resolveJsProfilingDocumentPolicy(
    options.jsProfilingDocumentPolicy,
    options.onError,
  );
  return async (c, next) => {
    // The request path is inert. Hono's `compose` catches whatever a middleware throws,
    // assigns it to `c.error` and routes it to `app.onError`, so an SDK fault was laundered into an
    // APPLICATION error and returned as 500. Two of these sites need no SDK bug at all to fire: `user` is an
    // application-supplied callback (`(c) => c.req.header('authorization').split(' ')[1]` throws a TypeError
    // on every unauthenticated request), and header/route reads touch framework internals. Measured against
    // real Hono 4.12.25: a route returning `APP-OK` became `500 Internal Server Error`, and with the app's
    // own `onError` installed it was handed the SDK's internal error while the app's handler never ran
    // Its structural peers hapi and elysia already guard
    // exactly these operations and returned 200 under the same probes.
    const deepest = neverThrow(
      () => (typeof c.req.routePath === 'string' ? undefined : trackDeepestRoute(c.req)),
      options.onError,
    );
    const info = neverThrow(() => {
      const traceparent = c.req.header('traceparent');
      const user = options.user?.(c);
      return {
        method: c.req.method,
        url: c.req.path, // Hono uses the path (no query) as http.url
        route: routeOf(c),
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...(user !== undefined ? { user } : {}),
      };
    }, options.onError) ?? { method: 'GET', url: '' }; // unreadable request → instrument it minimally
    await runServerRequest(info, opts, async (span) => {
      try {
        await next();
        if (documentPolicy) {
          neverThrow(() => addDocumentPolicy(c), options.onError);
        }
      } finally {
        // The finally body is SDK work running after the app's; a throw here would replace the app's own
        // outcome (or its error) with ours.
        neverThrow(() => {
          span.setRoute(routeOf(c, deepest)); // route is parametrized by here (deepest route reached on Hono 5); refines the txn name
          const err = c.error;
          if (err !== undefined && err !== null) {
            span.captureError(err); // per Hono's shouldReport (skips HTTPException); sets http.route
          }
          span.finish(c.res?.status ?? 0);
        }, options.onError);
      }
    });
  };
}
