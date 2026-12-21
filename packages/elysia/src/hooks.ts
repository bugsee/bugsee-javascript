import {
  applyJsProfilingPolicyToRecord,
  type HeaderRecord,
  isDocumentStatus,
  isHtmlContentType,
  mergeDocumentPolicy,
  resolveJsProfilingDocumentPolicy,
} from '@bugsee/adapter-kit';
import { getCarrierClient } from '@bugsee/core';
import {
  type Bugsee,
  neverThrow,
  openServerRequest,
  type RequestContextStore,
  RequestContextStoreToken,
  reportServerThrown,
  type ServerInstrumentOptions,
  type ServerRequestSpan,
} from '@bugsee/node';
import { sanitizeUrlPath } from '@bugsee/protocol';
import { ObjectKeys, randomId, readCallerOptions } from '@bugsee/util';

// The Elysia adapter.
// Elysia is a PEER (structural types only). setupElysia adds three hooks over the shared
// server-instrumentation core (@bugsee/node):
//   onRequest    — opens the per-request context + http.server transaction via `openServerRequest`
//                  (enterWith, like @bugsee/fastify) — or REFINES the node:http-layer owner's span when that
//                  auto-instrument also runs (first-owner-wins re-entrancy). The span + outcome are kept
//                  per-request on a WeakMap.
//   onError      — Elysia classifies the throw via `code`; we report server errors (UNKNOWN/5xx), skip the
//                  rest (NOT_FOUND/VALIDATION/4xx), via logException directly (the decision is CODE-based,
//                  not error-shape-based, so it does not flow through the span's shouldReport). `set.status`
//                  is unreliable here, so the txn status is derived from the code.
//   mapResponse  — fires LAST for BOTH success and error — finishes the transaction with the EXPLICIT
//                  outcome (decoupled from the recorded status) + the route-parametrized name.
// Fully defensive: a failure in any hook never breaks the request.

/** Minimal structural Elysia request (a Fetch Request). */
export interface ElysiaRequestLike {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
}
/** Minimal structural Elysia context. */
export interface ElysiaContextLike {
  request: ElysiaRequestLike;
  set: { status?: number | string; headers?: HeaderRecord };
  /** The handler's result (a `Response`, or a value Elysia is about to turn into one); present in `mapResponse`. */
  response?: unknown;
  /** The matched route pattern (`/users/:id`), available once routing has run. */
  route?: string;
}
/** Elysia onError context — adds the classified `code` + the thrown `error`. */
export interface ElysiaErrorContextLike extends ElysiaContextLike {
  code: unknown;
  error: unknown;
}
/** The minimal Elysia application surface setupElysia needs (hooks are chainable; we ignore the return). */
export interface ElysiaAppLike {
  /**
   * Deliberately loose (`never` handler): Elysia's hook methods are heavily generic over the app's schema
   * and context types, so any precise structural handler signature rejects the real `Elysia` instance
   * under strict TypeScript. The adapter narrows them internally (`hooksOf`).
   */
  onRequest(handler: never): unknown;
  onError(handler: never): unknown;
  mapResponse(handler: never): unknown;
}
interface ElysiaHooks {
  onRequest(handler: (c: ElysiaContextLike) => unknown): unknown;
  onError(handler: (c: ElysiaErrorContextLike) => unknown): unknown;
  mapResponse(handler: (c: ElysiaContextLike) => unknown): unknown;
}
/** The loose app, viewed as the precise hook surface the adapter actually calls. */
const hooksOf = (app: ElysiaAppLike): ElysiaHooks => app as unknown as ElysiaHooks;

export interface ElysiaAdapterOptions {
  /** Extract the end-user identity for reports. Privacy-safe default: OFF. */
  user?: (c: ElysiaContextLike) => string | undefined;
  /** Resolve the active client; default the process-singleton carrier client. Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Mint a context id; default a portable random id. Injectable for tests. */
  newContextId?: () => string;
  /**
   * Override the report decision. Default: report Elysia "server" errors (a plain throw / a 5xx status),
   * skip framework control flow (NOT_FOUND, VALIDATION, a 4xx status, …).
   */
  shouldReport?: (err: unknown) => boolean;
  /**
   * Where an SDK-internal failure in the adapter is reported. It is never thrown into the host: setup runs
   * at server bootstrap, where a throw would stop the app starting. Without a sink the containment is
   * silent, which is why this exists — the other five backend adapters inherit it from
   * `ServerInstrumentOptions` and these two did not.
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

const resolveStore = (client: Bugsee): RequestContextStore | undefined =>
  client.getServiceProvider(RequestContextStoreToken).getImmediate({ optional: true }) ?? undefined;

const defaultGetClient = (): Bugsee | undefined => getCarrierClient<Bugsee>();

/** The HTTP status an Elysia error `code` maps to, or undefined when it is not a server-classifiable code. */
export const codeToStatus = (code: unknown): number | undefined => {
  if (typeof code === 'number') {
    return code;
  }
  if (code === 'UNKNOWN' || code === 'INTERNAL_SERVER_ERROR') {
    return 500;
  }
  return undefined; // named framework codes (NOT_FOUND, VALIDATION, PARSE, …) → client control flow
};

/** Whether an Elysia error `code` represents a SERVER error (→ report + transaction ERROR). */
export const isElysiaServerError = (code: unknown): boolean => {
  const status = codeToStatus(code);
  return status !== undefined && status >= 500;
};

const requestPath = (c: ElysiaContextLike): string => {
  try {
    return sanitizeUrlPath(new URL(c.request.url).pathname);
  } catch {
    return sanitizeUrlPath(c.request.url); // defensive: a malformed URL still yields something, without a query
  }
};

const nameRoute = (c: ElysiaContextLike): string => c.route || requestPath(c);

export const requestName = (c: ElysiaContextLike): string => `${c.request.method} ${nameRoute(c)}`;

// Portable id (global crypto is undefined on Node 18; node:crypto is absent on edge) — see @bugsee/util.
const newRandomId = (): string => randomId();

const toOptions = (options: ElysiaAdapterOptions): ServerInstrumentOptions => ({
  ...(options.getClient !== undefined
    ? { getClient: options.getClient }
    : { getClient: defaultGetClient }),
  ...(options.newContextId !== undefined
    ? { newContextId: options.newContextId }
    : { newContextId: newRandomId }),
});

/** The status an unmatched route resolves to; `codeToStatus` leaves named framework codes undefined. */
const NOT_FOUND_STATUS = 404;

interface RequestState {
  span: ServerRequestSpan;
  outcome: 'OK' | 'ERROR';
  /** The true status derived from the error `code` (e.g. 503), since `c.set.status` is unreliable here. */
  status?: number;
}

/** Elysia lets `set.status` be a status NAME (it maps it to the number later): the redirect / bodyless ones. */
const NOT_DOCUMENT_STATUS_NAMES: ReadonlySet<string> = new Set([
  'Multiple Choices',
  'Moved Permanently',
  'Found',
  'See Other',
  'Not Modified',
  'Temporary Redirect',
  'Permanent Redirect',
  'No Content',
  'Reset Content',
]);

const isResponseLike = (value: unknown): value is Response =>
  typeof (value as { headers?: { get?: unknown } } | null | undefined)?.headers?.get === 'function';

/** A value `status(code, value)` returned: Elysia hands the hook this wrapper, not the value. */
const unwrapCustomStatus = (
  response: unknown,
): { status: number | undefined; response: unknown } => {
  const wrapped = response as { code?: unknown; response?: unknown } | null | undefined;
  // Elysia clears `response` for the bodyless codes (101/204/205/304/307/308), so the key's presence is the test.
  return typeof wrapped?.code === 'number' && 'response' in wrapped
    ? { status: wrapped.code, response: wrapped.response }
    : { status: undefined, response };
};

/** The string value of a `set.headers` entry whose name matches ignoring case, or `undefined`. */
const setHeader = (headers: HeaderRecord | undefined, name: string): string | undefined => {
  const key = headers && ObjectKeys(headers).find((k) => k.toLowerCase() === name);
  const value = key === undefined ? undefined : headers?.[key];
  return typeof value === 'string' ? value : undefined;
};

/**
 * Add `js-profiling` to an HTML document, judged the way Elysia will send it: a `status(code, value)` result is
 * unwrapped, a `set.status` the route moved off its default of 200 overrides a returned Response's own status, and a Response without a Content-Type or
 * `Document-Policy` inherits them from `set.headers` (a name the Response has wins over `set.headers`, so a policy
 * is extended on the Response itself). A Response with immutable headers (a proxied `fetch()` result) is left exactly
 * as it is: Elysia cannot merge `set.headers` into it (it fails while streaming the body), and a `mapResponse` hook
 * that returns a replacement stops the later ones (the SDK's own finish, the app's). Any other result is typed
 * through `set.headers`.
 */
function addDocumentPolicy(c: ElysiaContextLike): void {
  const unwrapped = unwrapCustomStatus(c.response);
  const { response } = unwrapped;
  // Elysia's own precedence (`mergeStatus`): a Response status other than 200 stands, else the `status(code, …)` code,
  // else a `set.status` the route moved off its default of 200 (it starts at 200 on every request).
  const own = isResponseLike(response) ? response.status : undefined;
  const status =
    (own === 200 ? undefined : own) ??
    unwrapped.status ??
    (c.set.status === 200 ? undefined : c.set.status) ??
    own ??
    c.set.status;
  if (
    !isDocumentStatus(status) ||
    (typeof status === 'string' && NOT_DOCUMENT_STATUS_NAMES.has(status))
  ) {
    return;
  }
  if (!isResponseLike(response)) {
    if (c.set.headers !== undefined) applyJsProfilingPolicyToRecord(c.set.headers);
    return;
  }
  const type = response.headers.get('content-type') ?? setHeader(c.set.headers, 'content-type');
  if (!isHtmlContentType(type)) return;
  const existing =
    response.headers.get('document-policy') ?? setHeader(c.set.headers, 'document-policy');
  try {
    response.headers.set('document-policy', mergeDocumentPolicy(existing));
  } catch {
    // immutable headers: nothing is added to this response (see above)
  }
}

/** Register the Bugsee Elysia hooks. Call on the instance that owns your routes. */
/**
 * CONTAINED. This runs at SERVER BOOTSTRAP, walking a host-supplied app/server object and calling its
 * registration methods. An unguarded throw here does not cost one report — it stops the application
 * starting at all, which is the most severe form of the failure this guard exists to prevent.
 *
 * The failure is routed to `onError`, NOT swallowed. Containing a bootstrap failure silently would trade
 * this crash for a defect that silently disables a feature; reporting it keeps the
 * app alive AND tells anyone who wired a sink that instrumentation did not install.
 */
export function setupElysia(app: ElysiaAppLike, givenOptions: ElysiaAdapterOptions = {}): void {
  // Read ONCE, guarded (round 20): `options.onError` itself was read raw, so `null` or a revoked Proxy threw out of bootstrap.
  const options = readCallerOptions<ElysiaAdapterOptions>('setupElysia', givenOptions);
  neverThrow(() => setupElysiaUnsafe(app, options), options.onError);
}

function setupElysiaUnsafe(app: ElysiaAppLike, options: ElysiaAdapterOptions = {}): void {
  const opts = toOptions(options);
  const getClient = options.getClient ?? defaultGetClient;
  // Per-request span + outcome, keyed by the request object (GC'd with it; no context mutation).
  const states = new WeakMap<object, RequestState>();
  const hooks = hooksOf(app);

  // `mapResponse` runs after every `onAfterHandle` (so a plugin such as `@elysiajs/html` has already set its
  // Content-Type) and before the result is turned into a Response: where "is this an HTML document" is final.
  if (resolveJsProfilingDocumentPolicy(options.jsProfilingDocumentPolicy, options.onError)) {
    hooks.mapResponse((c) => neverThrow(() => addDocumentPolicy(c), options.onError));
  }

  hooks.onRequest((c) => {
    try {
      const user = options.user?.(c);
      const traceparent = c.request.headers.get('traceparent') ?? undefined;
      const info = {
        method: c.request.method,
        url: requestPath(c),
        route: nameRoute(c), // c.route || path — refined again at mapResponse once routing has run
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...(user !== undefined ? { user } : {}),
      };
      states.set(c.request, { span: openServerRequest(info, opts), outcome: 'OK' });
    } catch {
      // never break the request
    }
  });

  hooks.onError(function bugseeElysiaOnError(c) {
    try {
      const client = getClient();
      if (client === undefined) {
        return;
      }
      const serverError = isElysiaServerError(c.code);
      const state = states.get(c.request);
      if (state !== undefined) {
        state.outcome = serverError ? 'ERROR' : 'OK';
        state.status = codeToStatus(c.code); // the true status (e.g. 503), for the transaction
      }
      // Reporting is independent of the NOT_FOUND finish below: a throwing user `shouldReport` must not leave
      // the transaction open.
      try {
        const report = options.shouldReport ? options.shouldReport(c.error) : serverError;
        if (report) {
          try {
            resolveStore(client)?.setAttribute('http.route', c.route ?? requestPath(c));
          } catch {
            // The route stamp is enrichment, not the report: a context that refuses it must not cost the report.
          }
          reportServerThrown(client, c.error, bugseeElysiaOnError);
        }
      } catch {
        // never break Elysia's error handling
      }
      // WAVE 6.8 — a NOT_FOUND is the ONE code Elysia short-circuits, so mapResponse never runs and the
      // transaction was left open forever. Probed on Elysia 1.4 (`app.handle`), per-request hook order:
      //   matched route      → onRequest | mapResponse
      //   UNMATCHED (404)    → onRequest | onError NOT_FOUND            ← no mapResponse
      //   wrong METHOD (404) → onRequest | onError NOT_FOUND            ← no mapResponse
      //   VALIDATION (422)   → onRequest | onError VALIDATION | mapResponse
      //   PARSE (400)        → onRequest | onError PARSE | mapResponse
      // Everything except NOT_FOUND reaches mapResponse, which is where the real response status is known,
      // so only this code is finished here — finishing the others too would double-count every 5xx.
      //
      // The consequences were bounded but real: nothing accumulated (states is a WeakMap keyed by the
      // Request, and the perf controller holds a single `active` slot), but 404 traffic produced NO
      // transaction at all, and the `active` slot was left pointing at a dead request until the next
      // startTransaction — so any span created in that window attached to a transaction that would never
      // be finished, and was silently dropped.
      if (state !== undefined && c.code === 'NOT_FOUND') {
        finish(state, c, NOT_FOUND_STATUS);
      }
    } catch {
      // never break Elysia's error handling
    }
  });

  hooks.mapResponse((c) => {
    try {
      const state = states.get(c.request);
      if (state === undefined) {
        return; // already finished (a short-circuited NOT_FOUND), or never opened
      }
      // Prefer a numeric c.set.status, then the code-derived status (e.g. 503), then 200. The OUTCOME is
      // explicit: a server error finishes ERROR even when the recorded status is not >= 500.
      finish(state, c, typeof c.set.status === 'number' ? c.set.status : (state.status ?? 200));
    } catch {
      // never break the response lifecycle
    }
  });

  /**
   * Finish a request's transaction, exactly once.
   *
   * Removing the state FIRST is what makes it idempotent: whichever hook gets there first wins, and the
   * other takes its `state === undefined` early return. That keeps the NOT_FOUND finish above safe against
   * an Elysia version that stops short-circuiting and starts calling mapResponse for a 404 too.
   */
  function finish(state: RequestState, c: ElysiaContextLike, status: number): void {
    states.delete(c.request);
    state.span.setRoute(nameRoute(c)); // route now parametrized; refines the txn name
    state.span.finish(status, state.outcome);
  }
}
