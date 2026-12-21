import {
  applyJsProfilingPolicy,
  type HeadersLike,
  isDocumentStatus,
  resolveJsProfilingDocumentPolicy,
} from '@bugsee/adapter-kit';
import { getCarrierClient } from '@bugsee/core';
import {
  type Bugsee,
  neverThrow,
  runServerRequest,
  type ServerInstrumentOptions,
} from '@bugsee/node';
import { ArrayIsArray, randomId, readCallerOptions } from '@bugsee/util';

// The Koa adapter.
// Koa is a PEER (structural types only). A single middleware over the shared server-instrumentation core:
// Koa's compose propagates a downstream throw up through `await next()`, so the middleware catches it,
// REPORTS it (per Koa's status-based policy), then RE-THROWS untouched — Koa's onerror still formats the
// response. It opens the per-request context + http.server transaction via `runServerRequest` (run-scoped)
// — or REFINES the node:http-layer owner's span when that auto-instrument also runs (first-owner-wins
// re-entrancy) — and finishes from the error's status (catch) or ctx.status (success). Fully defensive: it
// never throws anything other than the original downstream error, and never alters Koa's response.

/** Minimal structural Koa context. */
export interface KoaContextLike {
  method: string;
  path: string;
  url: string;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  /** The matched route pattern (`/users/:id`) when @koa/router is used; undefined otherwise. */
  _matchedRoute?: string;
  /** The response: `ctx.get` reads a REQUEST header in Koa, so the response headers are reached through this. */
  response?: {
    /** Read a response header (`''` when absent). */
    get?(name: string): unknown;
    /** Set a response header. */
    set?(name: string, value: string): unknown;
  };
}
export type KoaNext = () => Promise<void>;
export type KoaMiddleware = (ctx: KoaContextLike, next: KoaNext) => Promise<void>;

export interface KoaAdapterOptions {
  /** Extract the end-user identity for reports. Privacy-safe default: OFF. */
  user?: (ctx: KoaContextLike) => string | undefined;
  /** Resolve the active client; default the process-singleton carrier client. Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Mint a context id; default a portable random id. Injectable for tests. */
  newContextId?: () => string;
  /** Override the report decision. Default: report errors with no status / a 5xx status, skip 4xx. */
  shouldReport?: (
    err: unknown,
  ) => boolean /** Where an SDK-internal failure is reported. Never thrown into the request. */;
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

const headerValue = (
  headers: KoaContextLike['headers'],
  lowercaseName: string,
): string | undefined => {
  const value = headers[lowercaseName];
  return ArrayIsArray(value) ? value[0] : value;
};

const matchedRoute = (ctx: KoaContextLike): string => ctx._matchedRoute || ctx.path;

export const requestName = (ctx: KoaContextLike): string => `${ctx.method} ${matchedRoute(ctx)}`;

/** The HTTP status carried by a Koa/http-errors error (`status` or `statusCode`), or undefined. */
export const httpErrorStatus = (err: unknown): number | undefined => {
  // Guarded (round 22): read in the error path, a throwing getter or a revoked Proxy replaced the application's error with the SDK's.
  try {
    const e = err as { status?: unknown; statusCode?: unknown } | null | undefined;
    if (typeof e?.status === 'number') {
      return e.status;
    }
    if (typeof e?.statusCode === 'number') {
      return e.statusCode;
    }
  } catch {
    // unreadable: no status
  }
  return undefined;
};

/** Default report policy: report a genuine error (no status, i.e. a plain throw) or a 5xx; skip 4xx. */
export const defaultShouldReport = (err: unknown): boolean => {
  const status = httpErrorStatus(err);
  return status === undefined || status >= 500;
};

// Portable id (global crypto is undefined on Node 18; node:crypto is absent on edge) — see @bugsee/util.
const newRandomId = (): string => randomId();

const toOptions = (options: KoaAdapterOptions): ServerInstrumentOptions => ({
  ...(options.getClient !== undefined
    ? { getClient: options.getClient }
    : { getClient: defaultGetClient }),
  ...(options.newContextId !== undefined
    ? { newContextId: options.newContextId }
    : { newContextId: newRandomId }),
  shouldReport: options.shouldReport ?? defaultShouldReport,
});

/**
 * Build the Bugsee Koa middleware. Pass the result to `app.use(...)` (done for you by setupKoa). Install it
 * FIRST so it wraps the whole chain. A transparent pass-through when no client is launched.
 */
export function bugseeKoa(givenOptions: KoaAdapterOptions = {}): KoaMiddleware {
  // Read ONCE, guarded (round 20): a `null` / revoked-Proxy argument threw at build, and a throwing getter re-threw per request.
  const options = readCallerOptions<KoaAdapterOptions>('bugseeKoa', givenOptions);
  const opts = toOptions(options);
  const documentPolicy = resolveJsProfilingDocumentPolicy(
    options.jsProfilingDocumentPolicy,
    options.onError,
  );
  // Named, so a report can drop its frames: it is the boundary of the call site (see `captureError` below).
  const middleware: KoaMiddleware = async (ctx, next) => {
    // Built INSIDE a guard — see the note in @bugsee/express. Unguarded this 500'd the request on real koa 2.
    const info = neverThrow(() => {
      const traceparent = headerValue(ctx.headers, 'traceparent');
      const user = options.user?.(ctx);
      return {
        method: ctx.method,
        url: ctx.url,
        route: matchedRoute(ctx), // _matchedRoute || path — refined again at finish once routing has run
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...(user !== undefined ? { user } : {}),
      };
    }, options.onError) ?? { method: 'GET', url: '' };
    await runServerRequest(info, opts, async (span) => {
      let errorStatus: number | undefined;
      try {
        await next();
        // The route has run: the body, and so the Content-Type, are decided. (A thrown error is Koa's onerror to format.)
        if (documentPolicy) {
          neverThrow(() => {
            if (!isDocumentStatus(ctx.status)) return;
            const headers: HeadersLike = {
              get(name) {
                const value = ctx.response?.get?.(name);
                if (ArrayIsArray(value)) return value.join(', ');
                return typeof value === 'string' && value !== '' ? value : null;
              },
              set(name, value) {
                ctx.response?.set?.(name, value);
              },
            };
            applyJsProfilingPolicy(headers);
          }, options.onError);
        }
      } catch (err) {
        // Round 22: the reads of the application's context are guarded here and in `finally` — a throw from either replaced the
        // application's error, or failed a request that had succeeded.
        neverThrow(() => span.setRoute(matchedRoute(ctx))); // route is parametrized once routing has run
        // Reports per Koa's shouldReport; sets http.route. The boundary is this middleware (round 22): a stripped Error or a thrown
        // non-Error is located by its call site, and every frame up to this middleware's own (this callback, the middleware awaiting
        // it) is the SDK's, never the application's. Without it both shipped as the report's frames.
        span.captureError(err, { boundary: middleware });
        errorStatus = httpErrorStatus(err) ?? 500; // ctx.status is unreliable in the catch
        throw err; // re-throw untouched → Koa's onerror formats the response
      } finally {
        neverThrow(() => span.setRoute(matchedRoute(ctx))); // refine the txn name (idempotent; covers the success path)
        // On success use ctx.status (final); on error use the error's status (ctx.status is unreliable here).
        span.finish(errorStatus ?? neverThrow(() => ctx.status) ?? 0);
      }
    });
  };
  return middleware;
}
