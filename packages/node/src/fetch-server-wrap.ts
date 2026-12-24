import { ObjectEntries, ObjectKeys, readCallerOptions } from '@bugsee/util';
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
    delete?(name: string): void;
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

/** The comma-list parts of `value` minus the parts of `ours` (each removed once): our earlier, possibly multi-part,
 * entry taken out of a header that may also carry the app's own entries. */
const withoutParts = (value: string | null, ours: string): string[] => {
  const owned = ours.split(', ');
  return (value ?? '').split(', ').filter((part) => {
    const at = owned.indexOf(part);
    if (at === -1) {
      return part !== '';
    }
    owned.splice(at, 1);
    return false;
  });
};

/** The current header value is still what we wrote, or the app removed it (so it may be restored). */
const ourValueOrGone = (
  target: NonNullable<FetchResponseLike['headers']>,
  name: string,
  ours: string,
): boolean => {
  const current = target.get?.(name);
  if (current === undefined) {
    return target.has?.(name) !== true; // unreadable: only a header that is absent is (re)written
  }
  return current === ours || current === null;
};

/** Take our earlier entry for `name` off a reused Response (a list header keeps the app's own parts). */
const removeOurs = (
  target: NonNullable<FetchResponseLike['headers']>,
  name: string,
  ours: string,
): void => {
  if (LIST_RESPONSE_HEADERS.has(name)) {
    if (typeof target.get !== 'function') {
      return; // an unreadable header is never rewritten or deleted: that could drop the app's own entries
    }
    const kept = withoutParts(target.get?.(name) ?? null, ours);
    if (kept.length > 0) {
      target.set(name, kept.join(', '));
    } else {
      target.delete?.(name);
    }
  } else if (target.get?.(name) === ours) {
    target.delete?.(name);
  }
};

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
    writtenByUs.set(target, mine); // before any write: a later failing header must not erase ownership of earlier ones
    const current = span.responseHeaders();
    // a REUSED Response: take back what a previous request wrote and this one does not carry (ids of another request)
    for (const name of ObjectKeys(mine)) {
      if (!(name in current)) {
        removeOurs(target, name, mine[name] as string);
        delete mine[name];
      }
    }
    for (const [name, value] of ObjectEntries(current)) {
      const previous = mine[name];
      if (LIST_RESPONSE_HEADERS.has(name) && typeof target.append === 'function') {
        if (previous !== undefined && typeof target.get === 'function') {
          // a REUSED Response: swap our earlier entry for the current one, keeping the app's own entries
          target.set(name, [...withoutParts(target.get(name), previous), value].join(', '));
        } else {
          target.append(name, value);
        }
      } else if (
        previous !== undefined
          ? ourValueOrGone(target, name, previous)
          : target.has?.(name) !== true
      ) {
        // a singleton (`traceresponse`) the app set (e.g. forwarded from upstream, or changed since we wrote it)
        // is left as the app set it; one WE set on an earlier request of a reused Response is refreshed
        target.set(name, value);
      } else {
        continue;
      }
      mine[name] = value;
    }
  } catch {
    // best-effort: never break the response over a correlation header
  }
};
/** The client already disconnected (`req.signal`); guarded, a request without a readable signal is not aborted. */
const requestAborted = (req: FetchRequestLike): boolean => {
  try {
    return (req as { signal?: { aborted?: unknown } }).signal?.aborted === true;
  } catch {
    return false;
  }
};

/** A native fetch-style server handler: `(request, ...runtimeArgs) => Response`. */
export type FetchHandler<A extends unknown[] = unknown[]> = (
  req: FetchRequestLike,
  ...rest: A
) => FetchResponseLike | Promise<FetchResponseLike>;

/** Files a deferred report once the application's recovery verdict is known; see {@link ServerRequestSpan.deferError}. */
type Settle = (recovered: boolean) => boolean;

/** The most thrown PRIMITIVES (`throw 'x'`) parked at once. Objects need no cap: each is released within the fallback timeout. */
const MAX_PARKED_PRIMITIVES = 64;

/**
 * How long a parked report waits for the application's `error` callback. The runtime calls it right after the handler fails, so
 * this only expires when it never will: the client disconnected first, the app `reload()`ed in a callback we did not wrap, or the
 * server stopped. The report is then filed UNHANDLED (unless the process exits within the window: the timer is unref-ed).
 * The figure is a HEURISTIC: a callback Bun enters later than this (an event loop blocked for longer, a suspended process) finds its
 * report already filed unhandled, so a recovery that late is misclassified.
 */
const PARKED_REPORT_TIMEOUT_MS = 5_000;

interface Parked {
  settle: Settle;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Reports parked between a wrapped fetch handler (which sees the throw) and the application's own `error` callback (which decides
 * the outcome), matched by the thrown value: the runtime passes the SAME value on. An object is keyed by identity, a primitive by
 * value, and bounded: past the cap the oldest is settled UNHANDLED rather than lost. A parked report the callback never claims
 * within {@link PARKED_REPORT_TIMEOUT_MS} is likewise settled UNHANDLED.
 */
export interface DeferredErrors {
  /** Park `settle` for `err`. */
  add(err: unknown, settle: Settle): void;
  /** Take the oldest settle parked for `err`, or `undefined` (the error did not come through a wrapped fetch handler). */
  take(err: unknown): Settle | undefined;
  /**
   * File every parked (not yet claimed) report now, unhandled, and clear the timers. With `final` (the process is going away: `stop()`, a
   * crash exit) also the reports claimed by an app callback that is still running. A routine `flush()` is NOT final: a live callback may
   * still recover, and its verdict could not upgrade a report already filed.
   */
  drain(final?: boolean): void;
}

/** @internal Used by `@bugsee/bun` (`Bun.serve({ error })`); may change. */
export function createDeferredErrors(timeoutMs: number = PARKED_REPORT_TIMEOUT_MS): DeferredErrors {
  const objects = new WeakMap<object, Parked[]>();
  const primitives = new Map<unknown, Parked[]>();
  // Every parked primitive in arrival order, across keys: the cap evicts the globally oldest, not the oldest KEY.
  const primitiveOrder: Array<[unknown, Parked]> = [];
  // Every parked entry with its key, for `drain` (a WeakMap cannot be iterated). Keyed by entry: O(1) removal.
  const all = new Map<Parked, unknown>();
  // Settles handed out by `take` whose callback has not finished: a shutdown while the app's async callback is still running must
  // still file them (unhandled), or the report is lost.
  const claimed = new Set<Settle>();
  const isObject = (v: unknown): v is object =>
    (typeof v === 'object' && v !== null) || typeof v === 'function';
  const queueOf = (err: unknown): Parked[] | undefined =>
    isObject(err) ? objects.get(err) : primitives.get(err);
  const drop = (err: unknown, entry: Parked): void => {
    all.delete(entry);
    // Always present: every path that removes an entry (take, eviction, the timer) clears the others' claim on it first.
    const queue = queueOf(err) as Parked[];
    queue.splice(queue.indexOf(entry), 1);
    if (!isObject(err)) {
      primitiveOrder.splice(
        primitiveOrder.findIndex(([, e]) => e === entry),
        1,
      );
    }
    if (queue.length === 0) {
      if (isObject(err)) {
        objects.delete(err);
      } else {
        primitives.delete(err);
      }
    }
  };
  const fileUnhandled = (entry: Parked): void => {
    try {
      entry.settle(false);
    } catch {
      // reporting never throws into the request path
    }
  };
  return {
    add(err, settle) {
      const entry: Parked = { settle, timer: undefined };
      entry.timer = setTimeout(() => {
        drop(err, entry);
        fileUnhandled(entry);
      }, timeoutMs);
      (entry.timer as { unref?: () => void }).unref?.(); // never keep the process alive for a report
      all.set(entry, err);
      const queue = queueOf(err);
      if (queue !== undefined) {
        queue.push(entry);
      } else if (isObject(err)) {
        objects.set(err, [entry]);
      } else {
        primitives.set(err, [entry]);
      }
      if (isObject(err)) {
        return;
      }
      primitiveOrder.push([err, entry]);
      if (primitiveOrder.length > MAX_PARKED_PRIMITIVES) {
        const [oldKey, evicted] = primitiveOrder[0] as [unknown, Parked];
        clearTimeout(evicted.timer);
        drop(oldKey, evicted);
        fileUnhandled(evicted);
      }
    },
    drain(final = false) {
      for (const [entry, err] of [...all]) {
        clearTimeout(entry.timer);
        drop(err, entry);
        fileUnhandled(entry);
      }
      for (const settle of final ? [...claimed] : []) {
        claimed.delete(settle);
        try {
          settle(false); // the callback is still running; a recovery that finishes after the drain is lost to the shutdown anyway
        } catch {
          // reporting never throws into the request path
        }
      }
    },
    take(err) {
      const entry = queueOf(err)?.[0];
      if (entry === undefined) {
        return undefined;
      }
      clearTimeout(entry.timer);
      drop(err, entry);
      const claim: Settle = (recovered) => {
        claimed.delete(claim);
        return entry.settle(recovered);
      };
      claimed.add(claim);
      return claim;
    },
  };
}

/**
 * Wrap a native fetch handler so each request is instrumented. Returns a drop-in replacement that opens
 * the context + http.server transaction, runs the handler inside it, finishes from the Response status,
 * and captures + re-throws a handler error (sync or async) as `ERROR`/500. A no-op passthrough when no
 * client is launched. With `deferred`, a handler error is NOT reported here: it is parked for the application's own error
 * callback to settle (#698), because only that outcome says whether the error was recovered.
 */
export function wrapFetchHandler<A extends unknown[]>(
  handler: FetchHandler<A>,
  givenOptions: ServerInstrumentOptions = {},
  deferred?: DeferredErrors,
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
      const failed = (err: unknown): void => {
        if (deferred === undefined || requestAborted(req)) {
          // no app `error` callback, or the client left first: the runtime will not call it for this request
          span.captureError(err);
          return;
        }
        const settle = span.deferError(err);
        if (settle !== undefined) {
          deferred.add(err, settle);
        }
      };
      let result: FetchResponseLike | Promise<FetchResponseLike>;
      try {
        result = handler(req, ...rest);
      } catch (err) {
        // synchronous throw from the handler
        failed(err);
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
          failed(err);
          span.finish(500, 'ERROR');
          throw err;
        },
      );
    });
  };
}
