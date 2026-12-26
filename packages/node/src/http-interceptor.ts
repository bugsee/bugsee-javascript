import { Buffer } from 'node:buffer';
import http from 'node:http';
import https from 'node:https';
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
  ObjectDefineProperty,
  ObjectEntries,
  ObjectGetOwnPropertyDescriptor,
  ObjectKeys,
  ReflectApply,
} from '@bugsee/util';

// Node-native HTTP capture SOURCE (mechanism 'http'). Wraps node:http and node:https
// `request`/`get`; libraries like axios / got / node-fetch issue requests through these and so bypass
// global `fetch`. Same metadata-first shape as the fetch source — url / method / request+response
// headers / status / timing; bodies deferred — emitting before → complete | error. The wrap is
// installed only while ACTIVE (subscriber-presence / explicit start, via InterceptorBase) and removed
// when idle. Patching both `request` and `get` never double-captures: node's `get` calls its
// lexically-scoped `request`, not the patched `exports.request`. This is a @bugsee/node source folded
// into capture's NetworkInterceptor umbrella via installNetworkCapture({ additionalSources }).

/** A node:http-like ClientRequest: the `emit` we wrap per-instance to observe its `response`/`error` events + the body-writing
 * methods (`write`/`end`) we wrap per-instance to capture the OUTGOING request body. */
interface ClientRequest {
  emit(event: unknown, ...args: unknown[]): unknown;
  write(...args: unknown[]): unknown;
  end(...args: unknown[]): unknown;
}
type RequestFn = (...args: unknown[]) => unknown;
/** The subset of a node:http(s) module we patch — its `request` and `get` factories. */
export interface HttpModule {
  request: RequestFn;
  get: RequestFn;
}
/** The node:http and node:https modules to patch — the real ones by default, fakes in tests. */
export interface NodeHttpTarget {
  http: HttpModule;
  https: HttpModule;
}

interface HttpRequestOptions {
  protocol?: string;
  hostname?: string;
  host?: string;
  port?: string | number;
  path?: string;
  method?: string;
  headers?: unknown;
}
interface IncomingMessage {
  statusCode: number;
  statusMessage: string;
  headers: unknown;
  // The Readable producer hook the HTTP parser feeds body chunks into (push(null) = EOF). We wrap it
  // per-instance to PASSIVELY observe the response body without consuming the stream or changing its
  // flow mode (a `.on('data')` would force flowing mode and break a paused / async-iterating consumer).
  push(chunk: unknown, encoding?: unknown): boolean;
}

// Node header bags map a name to a string, a number, or a string[] (multi-value). Flatten arrays to a
// comma-joined string; ignore non-object bags (undefined/null/primitive) → {}.
const normalizeHeaders = (headers: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (headers === null || typeof headers !== 'object') {
    return out;
  }
  for (const [key, value] of ObjectEntries(headers as Record<string, unknown>)) {
    out[key] = ArrayIsArray(value) ? value.map(String).join(', ') : String(value);
  }
  return out;
};

// Reconstruct the request URL from an options object when no explicit url/URL was passed.
const buildUrl = (options: HttpRequestOptions | undefined, secure: boolean): string => {
  const protocol =
    typeof options?.protocol === 'string' ? options.protocol : secure ? 'https:' : 'http:';
  const host =
    (typeof options?.hostname === 'string' && options.hostname) ||
    (typeof options?.host === 'string' && options.host) ||
    'localhost';
  // Truthy guard so an unset/empty/0 port is omitted (port 0 = "any", not a real target).
  const port = options?.port ? `:${options.port}` : '';
  const path = typeof options?.path === 'string' ? options.path : '/';
  return `${protocol}//${host}${port}${path}`;
};

// node:http(s) request/get accept (url), (url, options), (options) — each optionally trailed by a
// callback. Tease out the url (string or URL.href), method and headers; callbacks are ignored.
const resolveRequest = (
  args: readonly unknown[],
  secure: boolean,
): { url: string; method: string; headers: Record<string, string> } => {
  let urlArg: string | undefined;
  let options: HttpRequestOptions | undefined;
  const first = args[0];
  if (typeof first === 'string') {
    urlArg = first;
  } else if (first !== null && typeof first === 'object') {
    const href = (first as { href?: unknown }).href;
    if (typeof href === 'string') {
      urlArg = href; // a URL (or URL-like) object
    } else {
      options = first as HttpRequestOptions; // an options object
    }
  }
  if (options === undefined) {
    const second = args[1];
    if (second !== null && typeof second === 'object') {
      options = second as HttpRequestOptions; // (url|URL, options[, cb])
    }
  }
  const method = typeof options?.method === 'string' ? options.method.toUpperCase() : 'GET';
  return {
    url: urlArg ?? buildUrl(options, secure),
    method,
    headers: normalizeHeaders(options?.headers),
  };
};

/** Default self-isolation: skip the SDK's own outbound requests, tagged X-Bugsee-Internal. */
const hasInternalHeader = (headers: Record<string, string>): boolean =>
  ObjectKeys(headers).some((key) => key.toLowerCase() === 'x-bugsee-internal');

/** Case-insensitive header lookup over a normalized record. */
const headerValueCI = (headers: Record<string, string>, name: string): string | undefined => {
  const lower = name.toLowerCase();
  for (const [key, value] of ObjectEntries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
};

// A body chunk from node:http write/end/push is a string, a Buffer, or any ArrayBufferView (Uint8Array,
// etc.). Copy a view's RAW bytes (don't String() it — that would capture "104,105" instead of the
// bytes); a string is encoded with its declared encoding (default utf8). Never mutates the input.
// Round 20: the bytes are located through the INTRINSIC getters (`byteView`), never the chunk's own `buffer`/`byteOffset`/
// `byteLength`/`length` (a subclass that lies threw a RangeError out of the application's `req.write`; a Buffer whose own `length`
// said 0 slipped past the cap), and copied only when they fit in `room` (`undefined`: they do not). Throws on a chunk that is neither
// a string nor bytes (node refuses one too; an object with the Buffer prototype has no bytes, and is never read).
const chunkToBuffer = (chunk: unknown, encoding: unknown, room: number): Buffer | undefined => {
  let bytes: Uint8Array | undefined = byteView(chunk);
  if (bytes === undefined) {
    if (typeof chunk !== 'string') throw new TypeError('not a body chunk');
    bytes = Buffer.from(
      chunk,
      typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8',
    );
  }
  return bytes.length > room ? undefined : Buffer.from(bytes);
};

interface BodyAccumulator {
  /** Observe a body chunk (null/undefined and anything after the cap is ignored). Never throws: it runs inside the app's call. */
  add(chunk: unknown, encoding: unknown): void;
  /** size_too_large if over cap, cant_read_data if a chunk could not be read; undefined if there was no body; else the `{ body }`. */
  result(): { body?: string; reason?: NoBodyReason } | undefined;
}

// Accumulate body chunks up to a byte cap; over-cap drops the whole body (size_too_large), and so does a chunk that cannot be read
// (cant_read_data: the rest would be a body with a hole in it). Shared by the request (write/end) and response (push) observers.
const createBodyAccumulator = (maxBytes: number): BodyAccumulator => {
  const chunks: Buffer[] = [];
  let total = 0;
  let dropped: NoBodyReason | undefined;
  return {
    add(chunk, encoding) {
      if (dropped !== undefined || chunk === null || chunk === undefined) {
        return;
      }
      let buf: Buffer | undefined;
      try {
        buf = chunkToBuffer(chunk, encoding, maxBytes - total);
      } catch {
        dropped = 'cant_read_data';
        chunks.length = 0;
        return;
      }
      if (buf === undefined) {
        dropped = 'size_too_large';
        chunks.length = 0; // the whole body is over-cap
        return;
      }
      total += buf.length;
      chunks.push(buf);
    },
    result() {
      if (dropped !== undefined) {
        return { reason: dropped };
      }
      if (chunks.length === 0) {
        return undefined;
      }
      return { body: Buffer.concat(chunks).toString('utf8') };
    },
  };
};

export interface NodeHttpInterceptorOptions {
  /** Wall-clock source; injectable for tests. Default Date.now. */
  now?: () => number;
  /** Per-request id (shared by a request's before/complete/error events). Default a counter. */
  newId?: () => string;
  /** Returns true to SKIP capturing a request (SDK self-isolation). Default: X-Bugsee-Internal header. */
  isInternal?: (url: string, requestHeaders: Record<string, string>) => boolean;
  /** The node:http / node:https modules to patch — the real ones by default, fakes in tests. */
  target?: NodeHttpTarget;
  /** Capture the request body (observed via write/end). Default true; off skips the wrap entirely. */
  captureBodies?: boolean;
  /** Max captured request-body size in bytes (over-cap → size_too_large). Default 20480. */
  maxBodyBytes?: number;
}

interface Patch {
  module: HttpModule;
  key: 'request' | 'get';
  original: RequestFn;
}

/** node's `AbortSignal`-driven cancellation: `AbortError`, code `ABORT_ERR`. Never throws (round 22: it reads the application's value
 * inside the SDK's 'error' listener, which runs before the application's own; a throwing `name`/`code` getter or a revoked Proxy is
 * not an abort). */
const isAbortError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  try {
    return (
      (error as { name?: unknown }).name === 'AbortError' ||
      (error as { code?: unknown }).code === 'ABORT_ERR'
    );
  } catch {
    return false;
  }
};

class NodeHttpInterceptor extends InterceptorBase<Record<NetworkStage, NetworkEvent>> {
  readonly name = 'node-http';
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #isInternal: (url: string, headers: Record<string, string>) => boolean;
  readonly #target: NodeHttpTarget;
  #captureBodies: boolean;
  #maxBodyBytes: number;
  #patches: Patch[] = [];
  #counter = 0;

  constructor(options: NodeHttpInterceptorOptions = {}) {
    super();
    this.#now = options.now ?? (() => Date.now());
    this.#newId =
      options.newId ??
      (() => {
        this.#counter += 1;
        return `h${this.#counter}`;
      });
    this.#isInternal = options.isInternal ?? ((_url, headers) => hasInternalHeader(headers));
    this.#captureBodies = options.captureBodies ?? true;
    this.#maxBodyBytes = options.maxBodyBytes ?? 20480;
    // The real node modules expose the same request/get factories we patch; their precise overload
    // types aren't structurally assignable to our minimal RequestFn, so widen through unknown.
    this.#target = options.target ?? ({ http, https } as unknown as NodeHttpTarget);
  }

  /**
   * Apply the CURRENT launch's body policy. The interceptor is a process singleton (the first launch's constructor options would win
   * forever, even across stop()), so every launch re-states the policy here: the same seam (name, signature, defaults) as the fetch / XHR leaves in
   * `@bugsee/capture` (#837). An omitted field means the default (what a launch that passes nothing gets), never the previous launch's value.
   * Read per request, so it takes effect for the next request without re-patching.
   */
  setBodyPolicy(policy: { captureBodies?: boolean; maxBodyBytes?: number }): void {
    this.#captureBodies = policy.captureBodies ?? true;
    this.#maxBodyBytes = policy.maxBodyBytes ?? 20480;
  }

  protected onActivate(): void {
    for (const [module, secure] of [
      [this.#target.http, false],
      [this.#target.https, true],
    ] as const) {
      for (const key of ['request', 'get'] as const) {
        const original = module[key];
        this.#patches.push({ module, key, original });
        module[key] = this.#wrap(original, secure);
      }
    }
    // Each wrapper's call of node's own function is the top frame of what node throws for the application's arguments (an invalid
    // URL, a chunk of the wrong type): the SDK's, never the grouping location, even bundled with the application. Probed over a
    // thrower, which throws before the wrapper reads or emits anything.
    markSdkWrapper((thrower) => this.#wrap(thrower as unknown as RequestFn, false)());
    markSdkWrapper((thrower) => this.#probeBody(thrower).write());
    markSdkWrapper((thrower) => this.#probeBody(thrower).end());
    // The emit wrapper is on the stack of what node's own emit throws (an error nobody handles, a throwing application listener).
    markSdkWrapper((thrower) => {
      const req = { emit: thrower } as unknown as ClientRequest;
      const ignoreEvent = (): void => {};
      this.#observeEmit(req, { response: ignoreEvent, error: ignoreEvent });
      return req.emit('error');
    });
  }

  /** A throwaway request whose write/end are `thrower`, with the body wrappers on: no chunk, so nothing is ever captured. */
  #probeBody(thrower: unknown): ClientRequest {
    const req = { write: thrower, end: thrower } as unknown as ClientRequest;
    this.#captureRequestBody(req, '', '', '', {});
    return req;
  }

  protected override onDeactivate(): void {
    for (const { module, key, original } of this.#patches) {
      module[key] = original;
    }
    this.#patches = [];
  }

  #wrap(original: RequestFn, secure: boolean): RequestFn {
    return (...args: unknown[]) => {
      const req = original(...args); // always call through, unchanged
      // Round 22: the arguments are the application's, read a second time here (node read them first). One that cannot be read now (a
      // getter that throws, a header value whose toString throws) leaves the request uncaptured: never a throw out of `http.request`
      // for a request that is already on its way.
      let resolved: ReturnType<typeof resolveRequest>;
      try {
        resolved = resolveRequest(args, secure);
      } catch {
        return req;
      }
      const { url, method, headers } = resolved;
      if (this.#isInternal(url, headers)) {
        return req; // the SDK's own traffic — pass through without capturing
      }
      const id = this.#newId();
      const startedAt = this.#now();
      this.emit('before', {
        timestamp: startedAt,
        id,
        sequence: id,
        mechanism: 'http',
        url,
        method,
        type: 'before',
        custom: { headers },
      });
      if (this.#captureBodies) {
        this.#captureRequestBody(req as ClientRequest, id, url, method, headers);
      }
      this.#observeEmit(req as ClientRequest, {
        response: (response) => {
          const res = response as IncomingMessage;
          const resHeaders = normalizeHeaders(res.headers);
          this.emit('complete', {
            timestamp: this.#now(),
            id,
            sequence: id,
            mechanism: 'http',
            url,
            method,
            type: 'complete',
            status: res.statusCode,
            statusText: res.statusMessage,
            custom: {
              headers: resHeaders,
              timings: { duration: this.#now() - startedAt },
            },
          });
          if (this.#captureBodies) {
            this.#captureResponseBody(res, id, url, method, resHeaders);
          }
        },
        error: (error) => {
          // `messageText` reads the value guarded (a throwing getter, a revoked Proxy: its fallback) and bounds it (a 50 MB message
          // was copied whole into the event).
          const message = messageText(error);
          // A request the caller cancelled (`signal`/AbortController) is an ABORT, not a failure.
          const stage = isAbortError(error) ? 'abort' : 'error';
          this.emit(stage, {
            timestamp: this.#now(),
            id,
            sequence: id,
            mechanism: 'http',
            url,
            method,
            type: stage,
            customError: message,
            custom: { error: message },
          });
        },
      });
      return req;
    };
  }

  /**
   * Observes the request's `response` / `error` events through its OWN `emit` (wrapped per instance), adding NO listener. Round 23:
   * the SDK's listeners decided "does the application listen?" from a count read INSIDE the listener, and an application listener
   * added with `prependOnceListener` had already run and removed itself — the SDK drained a response the application was reading and
   * re-raised an error it had handled. With no listener of ours, node itself decides both exactly as uninstrumented: it drains a
   * response nobody listens for (`if (!req.emit('response', res)) res._dump()`), throws an error nobody handles, and `emit` returns
   * what it returns without the SDK. The observers run BEFORE the application's listeners and never throw into the emit (an
   * unreadable value is left uncaptured). A request whose `emit` cannot be wrapped (not a function, frozen) is left uncaptured.
   */
  #observeEmit(
    req: ClientRequest,
    observers: { response: (arg: unknown) => void; error: (arg: unknown) => void },
  ): void {
    try {
      const original = req.emit;
      if (typeof original !== 'function') return;
      // `original` is read now: a prototype `emit` patched AFTER this request exists (a later APM agent) is shadowed on it by this
      // own wrapper, which calls the emit the request had when it was made. The receiver is the caller's (`this`), not `req`.
      setOwnMethod(
        req,
        'emit',
        function emit(this: unknown, event: unknown, ...args: unknown[]): unknown {
          if (event === 'response' || event === 'error') {
            try {
              observers[event](args[0]);
            } catch {
              // uncaptured
            }
          }
          return ReflectApply(original, this, [event, ...args]);
        },
      );
    } catch {
      // the request refuses the wrap: uncaptured
    }
  }

  // Emit a body OVERRIDE amendment (same id) carrying the headers (so F.1's Content-Type gate works)
  // plus the body XOR no_body_reason. `before` for the request body, `complete` for the response body.
  #emitBodyAmendment(
    stage: 'before' | 'complete',
    id: string,
    url: string,
    method: string,
    headers: Record<string, string>,
    result: { body?: string; reason?: NoBodyReason },
  ): void {
    this.emit(stage, {
      timestamp: this.#now(),
      id,
      sequence: id,
      mechanism: 'http',
      url,
      method,
      type: stage,
      override: true,
      custom: {
        headers,
        ...(result.body !== undefined ? { body: result.body } : {}),
        ...(result.reason !== undefined ? { no_body_reason: result.reason } : {}),
      },
    });
  }

  // Capture the OUTGOING request body by wrapping the ClientRequest's own write/end (per-instance, not
  // the prototype) — observe each chunk, then call through unchanged (the body the app sends is never
  // altered). The body is known only once end() is called, so it is delivered as a `before` override
  // amendment (the request headers carry the Content-Type). Bounded by maxBodyBytes. A body-less request
  // emits no amendment. node:http does not imply a Content-Type (unlike fetch/xhr), so none is synthesized.
  #captureRequestBody(
    req: ClientRequest,
    id: string,
    url: string,
    method: string,
    headers: Record<string, string>,
  ): void {
    const acc = createBodyAccumulator(this.#maxBodyBytes);
    let finalized = false;
    const finalize = (): void => {
      if (finalized) {
        return;
      }
      finalized = true;
      const result = acc.result();
      if (result !== undefined) {
        this.#emitBodyAmendment('before', id, url, method, headers, result);
      }
    };
    // A request that refuses the wrap (cannot take a new property, a read-only write/end) keeps its body uncaptured: never a throw
    // out of `http.request` for a request that is already on its way.
    try {
      const originalWrite = req.write.bind(req);
      const originalEnd = req.end.bind(req);
      setOwnMethod(req, 'write', (...args: unknown[]): unknown => {
        acc.add(args[0], args[1]);
        return originalWrite(...args);
      });
      setOwnMethod(req, 'end', (...args: unknown[]): unknown => {
        // end() may be called as end(), end(cb), end(chunk[, encoding][, cb]) — only a non-function first
        // arg is a body chunk.
        if (typeof args[0] !== 'function') {
          acc.add(args[0], args[1]);
        }
        finalize();
        return originalEnd(...args);
      });
    } catch {
      // the request refuses the wrap: its body is uncaptured
    }
  }

  // Capture the RESPONSE body by PASSIVELY wrapping the IncomingMessage's own `push` (the producer hook
  // the HTTP parser feeds body chunks into) — observe each chunk, then call through. This never adds a
  // consumer or forces flowing mode, so the app reads the stream exactly as it would uninstrumented.
  // push(null) is EOF → the body is delivered as a `complete` override amendment. A Content-Encoding
  // body (gzip/br/…) is still-encoded on the wire and can't be read as text via push → cant_read_data
  // (fetch captures decoded bodies via undici; node:http does not). Bounded by maxBodyBytes; a body-less
  // response emits no amendment.
  #captureResponseBody(
    res: IncomingMessage,
    id: string,
    url: string,
    method: string,
    headers: Record<string, string>,
  ): void {
    const encoding = headerValueCI(headers, 'content-encoding')?.trim().toLowerCase();
    if (encoding !== undefined && encoding !== '' && encoding !== 'identity') {
      this.#emitBodyAmendment('complete', id, url, method, headers, { reason: 'cant_read_data' });
      return;
    }
    const acc = createBodyAccumulator(this.#maxBodyBytes);
    let finalized = false;
    const originalPush = res.push.bind(res);
    setOwnMethod(res, 'push', (chunk: unknown, enc?: unknown): boolean => {
      if (chunk === null) {
        if (!finalized) {
          finalized = true;
          const result = acc.result();
          if (result !== undefined) {
            this.#emitBodyAmendment('complete', id, url, method, headers, result);
          }
        }
      } else {
        acc.add(chunk, enc);
      }
      return originalPush(chunk, enc);
    });
  }
}

/**
 * Put the SDK's per-instance wrapper of a method on `owner` without it showing: an object that inherits the method gets an own
 * NON-enumerable, writable, configurable property, so `Object.keys`, a spread, `JSON.stringify` and `util.inspect` list exactly what
 * they list uninstrumented, and the application can still replace or delete it. An OWN property already there (an application's
 * own wrap) is assigned, keeping its attributes (an enumerable one stays listed, as it was). Throws where an assignment would: a
 * read-only property, an object that cannot take a new one; every caller leaves that object uncaptured.
 */
function setOwnMethod(owner: object, key: string, method: unknown): void {
  if (ObjectGetOwnPropertyDescriptor(owner, key) !== undefined) {
    (owner as Record<string, unknown>)[key] = method;
    return;
  }
  ObjectDefineProperty(owner, key, {
    value: method,
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

export function createNodeHttpInterceptor(
  options?: NodeHttpInterceptorOptions,
): Interceptor<Record<NetworkStage, NetworkEvent>> {
  return new NodeHttpInterceptor(options);
}
