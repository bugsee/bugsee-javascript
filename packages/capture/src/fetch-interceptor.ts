import {
  byteView,
  type Interceptor,
  InterceptorBase,
  markSdkWrapper,
  messageText,
} from '@bugsee/core';
import type { NetworkEvent, NetworkStage, NoBodyReason } from '@bugsee/protocol';
import {
  ArrayIsArray,
  NumberIsFinite,
  ObjectAssign,
  ObjectEntries,
  ObjectKeys,
} from '@bugsee/util';
import {
  decodeUtf8,
  hasContentType,
  headerValueCI,
  readSyncRequestBody,
  type SyncBodyRead,
} from './network-body';
import { OwnedHook } from './owned-hook';
import {
  createRequestDecoratorRegistry,
  type RequestDecoratable,
  type RequestDecorator,
  type RequestDecoratorRegistry,
} from './request-decorator';

// Cross-runtime fetch capture SOURCE: wraps `fetch` and emits NetworkEvents per stage
// (before → complete | error). global `fetch` is universal (browser/workers/Node≥18/Bun/Deno/edge),
// and wrapping it is the same technique everywhere, so this is shared. The wrap is installed only
// while ACTIVE (subscriber-presence / explicit start, via InterceptorBase) and removed when idle (unless a page library wrapped over it: then it stays underneath, inert; see `OwnedHook`).
//
// Metadata-first: url / method / request+response headers / status / timing. Request/response BODIES
// are deferred (body capture, size limits, content-type rules are a follow-up). Sanitization is the
// consumer's job (networkProvider) — the interceptor emits raw events. SDK self-isolation skips the
// SDK's own outbound requests (X-Bugsee-Internal). Subscribe via on('complete', …) / onAny.

// `fetch` is a DOM/Node lib global; this package carries no such lib types, so reach it via casts.
type FetchFn = (input: unknown, init?: unknown) => Promise<unknown>;

/** A read/replace handle for the fetch being wrapped — the global by default, or a custom impl. */
export interface FetchTarget {
  get(): FetchFn | undefined;
  set(fetchFn: FetchFn): void;
}

const globalFetchTarget: FetchTarget = {
  get: () => (globalThis as unknown as { fetch?: FetchFn }).fetch,
  set: (fetchFn) => {
    (globalThis as unknown as { fetch?: FetchFn }).fetch = fetchFn;
  },
};

const resolveUrl = (input: unknown): string => {
  if (typeof input === 'string') {
    return input;
  }
  if (input !== null && typeof input === 'object') {
    const o = input as { url?: unknown; href?: unknown };
    if (typeof o.url === 'string') {
      return o.url; // a Request
    }
    if (typeof o.href === 'string') {
      return o.href; // a URL
    }
  }
  return String(input);
};

const resolveMethod = (input: unknown, init: unknown): string => {
  const fromInit = (init as { method?: unknown } | undefined)?.method;
  if (typeof fromInit === 'string') {
    return fromInit.toUpperCase();
  }
  if (input !== null && typeof input === 'object') {
    const fromReq = (input as { method?: unknown }).method;
    if (typeof fromReq === 'string') {
      return fromReq.toUpperCase();
    }
  }
  return 'GET';
};

// Normalize headers from a Headers instance (forEach), an entries array, or a plain object.
const headersToRecord = (headers: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (headers === null || headers === undefined) {
    return out;
  }
  // Array of [name, value] entries first — arrays also have forEach, but with a different signature.
  if (ArrayIsArray(headers)) {
    for (const pair of headers as Array<[string, string]>) {
      out[pair[0]] = String(pair[1]);
    }
    return out;
  }
  const forEach = (headers as { forEach?: unknown }).forEach;
  if (typeof forEach === 'function') {
    (headers as { forEach: (cb: (value: string, key: string) => void) => void }).forEach(
      (value, key) => {
        out[key] = value;
      },
    );
    return out;
  }
  for (const [key, value] of ObjectEntries(headers as Record<string, unknown>)) {
    out[key] = String(value);
  }
  return out;
};

// True when `input` is a Request (has a string `url`) carrying a non-null (stream) body — not readable
// synchronously. Reading `.body` returns the stream reference only; it does not consume it.
const requestInputHasBody = (input: unknown): boolean => {
  if (input === null || typeof input !== 'object') {
    return false;
  }
  const o = input as { url?: unknown; body?: unknown };
  return typeof o.url === 'string' && o.body != null;
};

// Read the OUTGOING fetch request body: from `init.body` (string / URLSearchParams → captured with the
// implied Content-Type; other types → cant_read_data) via the shared reader, or — when init has no body
// — `cant_read_data` if a `Request` passed as `input` carries an (unreadable, stream) body.
const readRequestBody = (input: unknown, init: unknown): SyncBodyRead => {
  const body = (init as { body?: unknown } | undefined)?.body;
  if (body === undefined || body === null) {
    return requestInputHasBody(input) ? { reason: 'cant_read_data' } : {};
  }
  return readSyncRequestBody(body);
};

// A ReadableStream reader (the subset we use). `fetch` body globals carry no lib types here → cast.
type StreamReader = {
  read: () => Promise<{ done: boolean; value?: unknown }>;
  cancel: () => Promise<void>;
};

/**
 * Release a bounded read's reader WITHOUT awaiting it.
 *
 * We read `response.clone()`, and a clone is a tee BRANCH: per the WHATWG `ReadableStreamTee` algorithm a
 * branch's `cancel()` settles only once BOTH branches are cancelled or consumed. So when the application
 * ignores the response body — a fire-and-forget POST, a request made for its status alone — the cancel
 * stays pending forever. Awaiting it meant `readBoundedBody` never resolved, the `complete` amendment
 * never fired, and the entry carried neither `body` nor `no_body_reason`: "we refused to read this"
 * became indistinguishable from "there was nothing to read", with a pending promise and a locked reader
 * retained for the life of the page. (Responses carrying `Content-Length` take the fast-skip above and
 * were unaffected, which is why only chunked/streamed ones showed it.)
 *
 * Fire and forget. The rejection is swallowed because there is nobody to report it to and nothing to do
 * about it — this is release, not a read whose outcome matters.
 */
function releaseReader(reader: StreamReader): void {
  try {
    void reader.cancel().catch(() => {
      /* the branch is being torn down anyway */
    });
  } catch {
    /* a reader that already errored can throw synchronously — nothing left to release */
  }
}

/**
 * Read a CLONED response body up to `maxBytes` (never the whole stream — design: don't alter app
 * behavior / memory) and cancel the reader. Returns undefined when there is no body to capture (no
 * stream). Honors a Content-Length fast-skip (known over-cap → never read). Never throws: a read error
 * or absent decoder → `cant_read_data`.
 */
const readBoundedBody = async (
  clone: unknown,
  maxBytes: number,
  contentLength: number | undefined,
): Promise<{ body?: string; reason?: NoBodyReason } | undefined> => {
  if (contentLength !== undefined && contentLength > maxBytes) {
    return { reason: 'size_too_large' }; // known over-cap → don't read at all
  }
  let stream: unknown;
  try {
    stream = (clone as { body?: unknown }).body;
    if (stream === null || stream === undefined) {
      return undefined; // no body (e.g. 204 / HEAD)
    }
    if (typeof (stream as { getReader?: unknown }).getReader !== 'function') {
      return { reason: 'cant_read_data' };
    }
  } catch {
    // round 22: outside a guard, a throwing getter was an unhandled rejection out of the floated read
    return { reason: 'cant_read_data' };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reader: StreamReader | undefined;
  try {
    reader = (stream as { getReader: () => StreamReader }).getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      // The chunk is whatever the application's Response stream enqueued (round 20): located through the intrinsic getters (a plain
      // view, no copy), never its own `byteLength`; one that is not bytes (a string, a spoof) is unreadable. Read and joined outside
      // this guard, a lying chunk threw an UNHANDLED rejection out of the floated read.
      const chunk = byteView(value);
      if (chunk === undefined) {
        releaseReader(reader);
        return { reason: 'cant_read_data' };
      }
      total += chunk.length;
      if (total > maxBytes) {
        releaseReader(reader);
        return { reason: 'size_too_large' };
      }
      chunks.push(chunk);
    }
  } catch {
    if (reader !== undefined) {
      releaseReader(reader);
    }
    return { reason: 'cant_read_data' };
  }
  const text = decodeUtf8(chunks);
  return text === undefined ? { reason: 'cant_read_data' } : { body: text };
};

const requestHeaders = (input: unknown, init: unknown): Record<string, string> => {
  const fromInit = (init as { headers?: unknown } | undefined)?.headers;
  if (fromInit !== undefined) {
    return headersToRecord(fromInit);
  }
  if (input !== null && typeof input === 'object') {
    return headersToRecord((input as { headers?: unknown }).headers);
  }
  return {};
};

/** Default self-isolation: skip the SDK's own outbound requests, tagged X-Bugsee-Internal. */
const hasInternalHeader = (headers: Record<string, string>): boolean =>
  ObjectKeys(headers).some((key) => key.toLowerCase() === 'x-bugsee-internal');

export interface FetchInterceptorOptions {
  /** Wall-clock source; injectable for tests. Default Date.now. */
  now?: () => number;
  /** Per-request id (shared by a request's before/complete/error events). Default a counter. */
  newId?: () => string;
  /** Returns true to SKIP capturing a request (SDK self-isolation). Default: X-Bugsee-Internal header. */
  isInternal?: (url: string, requestHeaders: Record<string, string>) => boolean;
  /** Where to read/replace the wrapped fetch — the global by default, or a custom/library fetch. */
  target?: FetchTarget;
  /** Capture response bodies (bounded clone read). Default true; off skips cloning/reading entirely. */
  captureBodies?: boolean;
  /** Max response-body bytes read before stopping (bounded; over-cap → size_too_large). Default 20480. */
  maxBodyBytes?: number;
}

/** `AbortError` (a DOMException from `AbortController`, or the Node/undici equivalent). */
const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { name?: unknown }).name === 'AbortError';

/** True when the signal the caller passed (init.signal, else the Request's own) has already fired. */
const callerSignalAborted = (input: unknown, init: unknown): boolean => {
  const fromInit = (init as { signal?: { aborted?: unknown } } | undefined)?.signal;
  const signal = fromInit ?? (input as { signal?: { aborted?: unknown } } | undefined)?.signal;
  return signal?.aborted === true;
};

class FetchInterceptor
  extends InterceptorBase<Record<NetworkStage, NetworkEvent>>
  implements RequestDecoratable
{
  readonly name = 'fetch';
  readonly #decorators: RequestDecoratorRegistry = createRequestDecoratorRegistry();
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #isInternal: (url: string, headers: Record<string, string>) => boolean;
  /** True while activation probes the wrapper (markSdkWrapper): its phantom request runs no decorator (review on #345). */
  #probing = false;
  readonly #target: FetchTarget;
  #captureBodies: boolean;
  #maxBodyBytes: number;
  readonly #hook: OwnedHook<FetchFn>;
  #counter = 0;

  constructor(options: FetchInterceptorOptions = {}) {
    super();
    this.#now = options.now ?? (() => Date.now());
    this.#newId =
      options.newId ??
      (() => {
        this.#counter += 1;
        return `f${this.#counter}`;
      });
    this.#isInternal = options.isInternal ?? ((_url, headers) => hasInternalHeader(headers));
    this.#target = options.target ?? globalFetchTarget;
    this.#hook = new OwnedHook<FetchFn>(
      () => this.#target.get(),
      (fn) => this.#target.set(fn),
      (value): value is FetchFn => typeof value === 'function',
    );
    this.#captureBodies = options.captureBodies ?? true;
    this.#maxBodyBytes = options.maxBodyBytes ?? 20480;
  }

  /**
   * Apply the CURRENT launch's body policy. The interceptor is a process singleton (the first caller's constructor options would win
   * forever), so every `installNetworkCapture` re-states the policy here; an omitted field means the default (the policy of a launch
   * that passes nothing), never the previous launch's value.
   */
  setBodyPolicy(policy: { captureBodies?: boolean; maxBodyBytes?: number }): void {
    this.#captureBodies = policy.captureBodies ?? true;
    this.#maxBodyBytes = policy.maxBodyBytes ?? 20480;
  }

  /** Register a request decorator (the transformer seam); returns an unsubscribe. Observe-only until one
   *  is added — with none registered the wrapped fetch is byte-identical to the unwrapped call. */
  addRequestDecorator(decorator: RequestDecorator): () => void {
    return this.#decorators.addRequestDecorator(decorator);
  }

  // Capture the RESPONSE body without disturbing the app's own consumption: clone immediately, then
  // bounded-read the clone (≤ maxBodyBytes) off the event loop and deliver the body as an `override`
  // amendment (same id) — so a slow/held-open body never delays the `complete` event. A clone failure
  // (no clone() / threw) means we can't read safely → skip (no amendment). The original response is
  // never touched. Gated by captureBodies (see onStart wiring); the provider sanitizes the raw body.
  #captureResponseBody(
    response: unknown,
    resHeaders: Record<string, string>,
    id: string,
    url: string,
    method: string,
  ): void {
    let clone: unknown;
    try {
      const cloneFn = (response as { clone?: unknown }).clone;
      clone = typeof cloneFn === 'function' ? (cloneFn as () => unknown).call(response) : undefined;
    } catch {
      clone = undefined; // body already used / not cloneable → don't risk the app's stream
    }
    if (clone === undefined || clone === null) {
      return;
    }
    const lengthHeader = headerValueCI(resHeaders, 'content-length');
    const parsed = lengthHeader === undefined ? Number.NaN : Number(lengthHeader);
    const contentLength = NumberIsFinite(parsed) ? parsed : undefined;
    void readBoundedBody(clone, this.#maxBodyBytes, contentLength).then((result) => {
      if (result === undefined) {
        return; // no body stream → nothing to amend
      }
      this.emit('complete', {
        timestamp: this.#now(),
        id,
        sequence: id,
        mechanism: 'fetch',
        url,
        method,
        type: 'complete',
        override: true,
        custom: {
          headers: resHeaders,
          ...(result.body !== undefined ? { body: result.body } : {}),
          ...(result.reason !== undefined ? { no_body_reason: result.reason } : {}),
        },
      });
    });
  }

  protected onActivate(): void {
    if (!this.#hook.attach((original) => this.#wrap(original))) {
      return; // no fetch to wrap in this runtime / target
    }
    // The wrapper's calls of `original` are the top frame of a fetch that fails for the application: the SDK's, never the grouping
    // location. Both are probed: the decorated call, and the pass-through of the SDK's own traffic (or values it cannot read). The probe
    // throws at that call, before the wrapper captures or emits anything; a registered decorator (a public seam that may count requests or
    // open a span) is skipped while probing, so it never hears of the phantom request.
    // (`quiet` also goes to the probe itself, which a sub-frame script takes later, #922: no decorator then either.)
    const quiet = (run: () => void): void => {
      this.#probing = true;
      try {
        run();
      } finally {
        this.#probing = false;
      }
    };
    quiet(() => {
      markSdkWrapper((thrower) => this.#wrap(thrower as never)('about:blank', undefined), quiet);
      markSdkWrapper(
        (thrower) =>
          this.#wrap(thrower as never)('about:blank', { headers: { 'x-bugsee-internal': '1' } }),
        quiet,
      );
    });
  }

  protected override onDeactivate(): void {
    this.#hook.detach(); // only restores while our wrapper is still the installed fetch (see OwnedHook)
  }

  #wrap(original: FetchFn): FetchFn {
    return (input, init) => {
      // Round 22: this runs INSIDE the application's fetch call, reading the application's values. Anything here that cannot be read
      // (a throwing getter, a revoked Proxy, a header value whose toString throws) leaves the call uncaptured and UNTOUCHED: never a
      // synchronous throw out of fetch (the real one rejects instead), never a decorated init the SDK could not build.
      let prepared:
        | {
            url: string;
            method: string;
            reqHeaders: Record<string, string>;
            effectiveInit: unknown;
          }
        | undefined;
      // Released while a page library wrapped over us (see OwnedHook): nothing is prepared or decorated, and the call goes through the
      // pass-through below (the call site the activation probe registered as the SDK's own frame).
      // A probe takes this path too, inert or not: one taken later may run after the source was switched off (#922).
      if (!this.inert || this.#probing) {
        try {
          const reqHeaders = requestHeaders(input, init);
          const url = resolveUrl(input);
          if (!this.#isInternal(url, reqHeaders)) {
            const method = resolveMethod(input, init);
            // Request decorators (the transformer seam) — the ONLY place piped data is altered. With none
            // registered (or none applicable), `run` returns undefined and `effectiveInit === init`, so the
            // call is byte-identical to the unwrapped fetch.
            let effectiveInit = init;
            const additions = this.#probing
              ? undefined
              : this.#decorators.run({ url, method, headers: reqHeaders });
            if (additions !== undefined) {
              ObjectAssign(reqHeaders, additions); // truthful capture: the emitted headers match the wire
              effectiveInit = {
                ...(init as Record<string, unknown> | undefined),
                headers: { ...reqHeaders },
              };
            }
            prepared = { url, method, reqHeaders, effectiveInit };
          }
        } catch {
          prepared = undefined;
        }
      }
      if (prepared === undefined) {
        return original(input, init); // the SDK's own traffic, or values it cannot read — pass through untouched
      }
      const { url, method, reqHeaders, effectiveInit } = prepared;
      const call = original(input, effectiveInit);
      const id = this.#newId();
      const startedAt = this.#now();
      let reqBody: ReturnType<typeof readRequestBody>;
      try {
        reqBody = readRequestBody(input, init);
      } catch {
        reqBody = { reason: 'cant_read_data' }; // read after fetch took it: a throw here would lose the application's promise
      }
      // Reflect the runtime-implied Content-Type only when the caller set none (so the captured headers
      // match the wire and the downstream gate keeps the body).
      if (reqBody.contentType !== undefined && !hasContentType(reqHeaders)) {
        reqHeaders['content-type'] = reqBody.contentType;
      }
      this.emit('before', {
        timestamp: startedAt,
        id,
        sequence: id,
        mechanism: 'fetch',
        url,
        method,
        type: 'before',
        custom: {
          headers: reqHeaders,
          ...(reqBody.body !== undefined ? { body: reqBody.body } : {}),
          ...(reqBody.reason !== undefined ? { no_body_reason: reqBody.reason } : {}),
        },
      });
      // What fetch returned is the application's (a mock, a polyfill): one that is not a promise is handed back as it is.
      // Its `then` is read ONCE and that value is the one called (round 23: a getter may answer differently on a second read).
      let then: unknown;
      try {
        then = (call as { then?: unknown } | null | undefined)?.then;
      } catch {
        then = undefined;
      }
      if (typeof then !== 'function') {
        return call;
      }
      return (then as Promise<unknown>['then']).call(
        call,
        (response) => {
          // Guarded (round 22): an unreadable response is the application's to have, uncaptured — never a rejection of its own.
          try {
            const res = response as {
              status: number;
              statusText: string;
              redirected: boolean;
              headers: unknown;
            };
            const resHeaders = headersToRecord(res.headers);
            this.emit('complete', {
              timestamp: this.#now(),
              id,
              sequence: id,
              mechanism: 'fetch',
              url,
              method,
              type: 'complete',
              status: res.status,
              statusText: res.statusText,
              redirect: res.redirected,
              custom: {
                headers: resHeaders,
                timings: { duration: this.#now() - startedAt },
              },
            });
            if (this.#captureBodies) {
              this.#captureResponseBody(response, resHeaders, id, url, method);
            }
          } catch {
            // uncaptured
          }
          return response;
        },
        (error: unknown) => {
          // Guarded and bounded (round 22): the application's own rejection reason is what it gets, whatever it is.
          const message = messageText(error);
          // A request the caller cancelled is an ABORT, not a failure (Android's RequestAborted stage):
          // `AbortError`, or any rejection once the caller's own signal has fired.
          let aborted = false;
          try {
            aborted = isAbortError(error) || callerSignalAborted(input, init);
          } catch {
            // unreadable: a failure
          }
          const stage = aborted ? 'abort' : 'error';
          this.emit(stage, {
            timestamp: this.#now(),
            id,
            sequence: id,
            mechanism: 'fetch',
            url,
            method,
            type: stage,
            customError: message,
            custom: { error: message },
          });
          throw error;
        },
      );
    };
  }
}

export function createFetchInterceptor(
  options?: FetchInterceptorOptions,
): Interceptor<Record<NetworkStage, NetworkEvent>> & RequestDecoratable {
  return new FetchInterceptor(options);
}
