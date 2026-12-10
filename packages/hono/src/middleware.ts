import { getCarrierClient, neverThrow } from '@bugsee/core';
import { type Bugsee, runServerRequest, type ServerInstrumentOptions } from '@bugsee/node';
import { randomId, readCallerOptions } from '@bugsee/util';

// The Hono adapter.
// Hono is a PEER (structural types only). A single middleware over the shared server-instrumentation core:
//   - opens a per-request context + http.server transaction via `runServerRequest` (run-scoped) — or
//     REFINES the node:http-layer owner's span when that auto-instrument also runs (first-owner-wins
//     re-entrancy),
//   - after next() resolves, REPORTS a handled error via `c.error` — Hono's compose catches a thrown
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
  /** Legacy (Hono 4 only) matched route pattern; REMOVED in Hono 5, where `hono/route` supplies it. */
  routePath?: string;
  header(name: string): string | undefined;
}
/** Minimal structural Hono context. */
export interface HonoContextLike {
  req: HonoRequestLike;
  /** The response (set once the handler/onError runs); `status` is final at the middleware's `finally`. */
  res?: { status: number };
  /** A handled error, set by Hono's compose when a downstream handler throws. */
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
}

const defaultGetClient = (): Bugsee | undefined => getCarrierClient<Bugsee>();

// `routePath` of `hono/route` — loaded LAZILY and guarded: the subpath only exists from Hono 4.8, so a static
// import would throw ERR_PACKAGE_PATH_NOT_EXPORTED at module load on 4.0-4.7 (and the adapter must not need
// `hono` at all to load). Failure to load is fine: Hono 4 keeps working through `req.routePath`.
type RoutePathFn = (c: never, index?: number) => string;
let honoRoutePath: RoutePathFn | undefined;
let honoRouteLoad: Promise<void> | undefined;
const loadHonoRoute = (): Promise<void> => {
  honoRouteLoad ??= import('hono/route').then(
    (m) => {
      honoRoutePath = (m as { routePath?: RoutePathFn }).routePath;
    },
    () => undefined, // not resolvable (Hono < 4.8, or no `hono` here) → legacy / path
  );
  return honoRouteLoad;
};

/**
 * Hono 5 only: remember the DEEPEST route index the request reached. Hono 4's `req.routePath` ended up
 * naming the last handler that actually ran (compose never restored the index), but Hono 5 restores
 * `routeIndex` when `next()` returns, so after it the index points back at THIS middleware. The highest
 * index ever assigned is the route that handled the request (a trailing catch-all that never ran is not
 * counted, and an early-answering middleware is named after itself).
 */
const trackDeepestRoute = (req: HonoRequestLike): (() => number) => {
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
  return () => deepest;
};

/**
 * The matched route pattern (`/users/:id`). Hono 4: the legacy `req.routePath` (exact historical behaviour).
 * Hono 5 removed it, so the pattern comes from `routePath()` of `hono/route` at `index` (default: the
 * current route index). Fallback: the raw path.
 */
const routeOf = (c: HonoContextLike, index?: () => number): string => {
  const legacy = c.req.routePath;
  if (typeof legacy === 'string') return legacy || c.req.path;
  let pattern: string | undefined;
  try {
    pattern = honoRoutePath?.(c as never, index?.());
  } catch {
    pattern = undefined; // not a context this copy of hono/route understands → path
  }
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
 * Build the Bugsee Hono middleware. Pass the result to `app.use(...)` (done for you by setupHono). A
 * transparent pass-through when no client is launched.
 */
export function bugseeHono(givenOptions: HonoAdapterOptions = {}): HonoMiddleware {
  // Read ONCE, guarded (round 20): a `null` / revoked-Proxy argument threw at build, and a throwing getter re-threw per request.
  const options = readCallerOptions<HonoAdapterOptions>('bugseeHono', givenOptions);
  const opts = toOptions(options);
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
    await loadHonoRoute();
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
