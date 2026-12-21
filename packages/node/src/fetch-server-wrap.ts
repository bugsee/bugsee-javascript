import { ObjectEntries, readCallerOptions } from '@bugsee/util';
import {
  runServerRequest,
  type ServerInstrumentOptions,
  type ServerRequestSpan,
} from './server-instrument';

// Shared fetch-style server instrumentation.
// A `Request → Response` handler is the native server shape on Bun (`Bun.serve({fetch})`) — and a future edge/Workers runtime. `wrapFetchHandler` decorates such a handler
// so it opens a per-request context + an http.server transaction via the shared `runServerRequest` core
// (run-scoped), finishes from the returned Response's status, and — unlike the node:http emit path — CAN
// capture a thrown handler error (it round-trips through this wrap; verified on Bun 1.3). The
// error is re-thrown so the runtime's own handling (a 500, or the user's error/onError callback) still
// runs. @bugsee/bun reuses this; it only differs in how it reaches + replaces its global.

/** The minimal structural `Request` the wrap reads (no DOM/undici import). */
export interface FetchRequestLike {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
}
/** The minimal structural `Response` the wrap reads (its status) + the mutable `headers` it may decorate
 * with the BE→FE return headers. A real `Response`'s `headers` is a mutable `Headers` (guard "response")
 * exposing both `set` (replace) and `append` (add to the list). */
export interface FetchResponseLike {
  status: number;
  headers?: {
    set(name: string, value: string): void;
    append?(name: string, value: string): void;
    has?(name: string): boolean;
    get?(name: string): string | null;
  };
}

/** The multi-valued list response headers we APPEND (coexisting with any entry the app already set —
 * binding: interceptors must not alter app behavior) rather than `set` (replace). `traceresponse` is a
 * singleton → set. `Server-Timing` + the CORS-exposure headers (`Timing-Allow-Origin`,
 * `Access-Control-Expose-Headers`) are comma-lists. */
const LIST_RESPONSE_HEADERS = new Set([
  'Server-Timing',
  'Timing-Allow-Origin',
  'Access-Control-Expose-Headers',
]);

/** What we last wrote onto a given Response headers object, so an app that REUSES one Response across requests
 * gets our entry REPLACED (current trace context, no unbounded growth) instead of appended or left stale. */
const writtenByUs = new WeakMap<object, Record<string, string>>();

/** Decorate the returned Response with the span's configured return headers. Guarded: a
 * Response with no/immutable headers, or a hostile `set`/`append`, must never break the response — the
 * headers are best-effort RUM correlation. Set just before the runtime sends the Response, so streaming is
 * unaffected. List headers are appended (coexist with the app's); a singleton (`traceresponse`) is set unless
 * the app already set one. */
const applyReturnHeaders = (span: ServerRequestSpan, res: FetchResponseLike | undefined): void => {
  try {
    const target = res?.headers;
    if (target === undefined) {
      return;
    }
    const mine = writtenByUs.get(target) ?? {};
    for (const [name, value] of ObjectEntries(span.responseHeaders())) {
      const previous = mine[name];
      if (LIST_RESPONSE_HEADERS.has(name) && typeof target.append === 'function') {
        if (previous !== undefined && typeof target.get === 'function') {
          // a REUSED Response: swap our earlier entry for the current one, keeping the app's own entries
          const kept = (target.get(name) ?? '').split(', ').filter((part) => part !== previous);
          target.set(name, [...kept, value].join(', '));
        } else {
          target.append(name, value);
        }
      } else if (previous !== undefined || target.has?.(name) !== true) {
        // a singleton (`traceresponse`) the app already set (e.g. forwarded from upstream) is left as the app
        // set it; one WE set on an earlier request of a reused Response is refreshed
        target.set(name, value);
      } else {
        continue;
      }
      mine[name] = value;
    }
    writtenByUs.set(target, mine);
  } catch {
    // best-effort: never break the response over a correlation header
  }
};
/** A native fetch-style server handler: `(request, ...runtimeArgs) => Response`. */
export type FetchHandler<A extends unknown[] = unknown[]> = (
  req: FetchRequestLike,
  ...rest: A
) => FetchResponseLike | Promise<FetchResponseLike>;

/**
 * Wrap a native fetch handler so each request is instrumented. Returns a drop-in replacement that opens
 * the context + http.server transaction, runs the handler inside it, finishes from the Response status,
 * and captures + re-throws a handler error (sync or async) as `ERROR`/500. A no-op passthrough when no
 * client is launched.
 */
export function wrapFetchHandler<A extends unknown[]>(
  handler: FetchHandler<A>,
  givenOptions: ServerInstrumentOptions = {},
): FetchHandler<A> {
  // Read ONCE, guarded, at wrap time (round 23): handed raw to `runServerRequest` on every request, a throwing getter cost the request
  // its instrumentation, and was read again on each one.
  const options = readCallerOptions<ServerInstrumentOptions>('wrapFetchHandler', givenOptions);
  return (req, ...rest) => {
    // Round 22: the request is read here, outside runServerRequest's guard. One the SDK cannot read (no `headers`, a throwing getter)
    // is handled UNinstrumented — never a throw before the application's handler runs.
    let request: { method: string; url: string; traceparent: string | undefined };
    try {
      request = {
        method: req.method,
        url: req.url,
        traceparent: req.headers.get('traceparent') ?? undefined,
      };
    } catch {
      return handler(req, ...rest);
    }
    return runServerRequest(request, options, (span) => {
      let result: FetchResponseLike | Promise<FetchResponseLike>;
      try {
        result = handler(req, ...rest);
      } catch (err) {
        // synchronous throw from the handler
        span.captureError(err);
        span.finish(500, 'ERROR');
        throw err;
      }
      return Promise.resolve(result).then(
        (res) => {
          // Decorate before finishing — the Response is not yet sent, so the return headers ride with it.
          applyReturnHeaders(span, res);
          let status: unknown;
          try {
            status = res?.status;
          } catch {
            // a throwing getter (round 22): the application's Response is still returned, finished as the default
          }
          span.finish(typeof status === 'number' ? status : 200);
          return res;
        },
        (err) => {
          // the handler's returned promise rejected
          span.captureError(err);
          span.finish(500, 'ERROR');
          throw err;
        },
      );
    });
  };
}
