import {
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
import { randomId, readCallerOptions } from '@bugsee/util';

// The Hapi adapter.
// Hapi is a PEER (structural types only). setupHapi registers two request-lifecycle extensions over the
// shared server-instrumentation core (@bugsee/node):
//   onRequest      — opens the per-request context + http.server transaction via `openServerRequest`
//                    (enterWith, since the extension returns before the route handler) — or REFINES the
//                    node:http-layer owner's span when that auto-instrument also runs (first-owner-wins
//                    re-entrancy). The span is held per-request on a WeakMap; a client disconnect cancels it.
//   onPreResponse  — runs for BOTH success and error; if the response is a Boom error, reports it
//                    (logException directly — Hapi reports server (5xx, isServer) Boom, skips client (4xx);
//                    direct reporting captures the active owner context under re-entrancy and supports the
//                    standalone extension the tests pin). Then finishes the transaction (route name + status).
// Hapi extensions are additive. Fully defensive: a failure never breaks the request; h.continue is returned.

/** Minimal structural Hapi request. Hapi lowercases the method and the header names. */
export interface HapiRequestLike {
  method: string;
  path: string;
  /** The matched route pattern (`/users/{id}`), available once routing has run. */
  route?: { path?: string };
  headers: Record<string, string | undefined>;
  /** The response in flight, or a Boom error (when the handler threw / returned an error). */
  response?: unknown;
  /** Per-request event emitter; `disconnect` fires on a client abort (onPreResponse will NOT fire then). */
  events?: { once(event: string, listener: () => void): unknown };
}
/** Minimal structural Boom error. */
export interface HapiBoomLike {
  isBoom?: boolean;
  /** True for 5xx (server) errors; false for 4xx (client) errors. */
  isServer?: boolean;
  output?: { statusCode?: number };
}
/** Minimal structural Hapi response (a non-Boom one): the headers set so far and the payload. */
export interface HapiResponseLike {
  statusCode?: number;
  /** The headers set on the response (lowercase names). Hapi adds its default Content-Type only when it writes. */
  headers?: Record<string, unknown>;
  source?: unknown;
  header?(name: string, value: string): unknown;
}
/** Minimal structural Hapi response toolkit (the extension returns `h.continue`). */
export interface HapiToolkitLike {
  continue: unknown;
}
export type HapiExtension = (request: HapiRequestLike, h: HapiToolkitLike) => unknown;
/** The minimal Hapi server surface setupHapi needs. */
export interface HapiServerLike {
  /**
   * Deliberately loose: Hapi's `server.ext` is overloaded (and generic over the app state), so a precise
   * structural signature rejects the real `Server`. The adapter narrows it internally (`extOf`).
   */
  ext(event: never, method: never, options?: never): unknown;
}

export interface HapiAdapterOptions {
  /** Extract the end-user identity for reports. Privacy-safe default: OFF. */
  user?: (request: HapiRequestLike) => string | undefined;
  /** Resolve the active client; default the process-singleton carrier client. Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Mint a context id; default a portable random id. Injectable for tests. */
  newContextId?: () => string;
  /** Override the report decision. Default: report Boom server errors (5xx), skip client (4xx) Boom. */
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

/** Narrow the deliberately-loose `ext` back to the one overload the adapter calls. */
const extOf = (
  server: HapiServerLike,
): ((event: 'onRequest' | 'onPreResponse', method: HapiExtension) => unknown) =>
  server.ext.bind(server) as unknown as (
    event: 'onRequest' | 'onPreResponse',
    method: HapiExtension,
  ) => unknown;

const resolveStore = (client: Bugsee): RequestContextStore | undefined =>
  client.getServiceProvider(RequestContextStoreToken).getImmediate({ optional: true }) ?? undefined;

const defaultGetClient = (): Bugsee | undefined => getCarrierClient<Bugsee>();

const methodOf = (request: HapiRequestLike): string => request.method.toUpperCase();
const nameRoute = (request: HapiRequestLike): string => request.route?.path || request.path;

export const requestName = (request: HapiRequestLike): string =>
  `${methodOf(request)} ${nameRoute(request)}`;

/** The HTTP status of the in-flight response (Boom output status, or the response statusCode, else 0). */
export const responseStatus = (response: unknown): number => {
  const r = response as (HapiBoomLike & { statusCode?: number }) | null | undefined;
  if (r?.isBoom === true) {
    return r.output?.statusCode ?? 500;
  }
  return r?.statusCode ?? 0;
};

/** Default report policy: report a Boom SERVER error (5xx, `isServer`); skip client (4xx) Boom. */
export const defaultShouldReport = (err: unknown): boolean =>
  (err as { isServer?: unknown } | null | undefined)?.isServer === true;

// Portable id (global crypto is undefined on Node 18; node:crypto is absent on edge) — see @bugsee/util.
const newRandomId = (): string => randomId();

const toOptions = (options: HapiAdapterOptions): ServerInstrumentOptions => ({
  ...(options.getClient !== undefined
    ? { getClient: options.getClient }
    : { getClient: defaultGetClient }),
  ...(options.newContextId !== undefined
    ? { newContextId: options.newContextId }
    : { newContextId: newRandomId }),
});

/** A payload hapi transmits as a 204: null (hapi stores no payload as null), an empty string, an empty Buffer. */
const isEmptyPayload = (source: unknown): boolean =>
  source === null || source === '' || (source instanceof Uint8Array && source.byteLength === 0);

/**
 * Add `js-profiling` to a response that is an HTML document. Hapi writes its DEFAULT Content-Type only when the
 * response is sent, so here it is derived the way hapi will: an explicit `Content-Type` wins, else a string payload is
 * `text/html` and anything else (an object, which is JSON) is not. A redirect or a bodyless status is not a document.
 */
function addDocumentPolicy(response: HapiResponseLike | undefined): void {
  if (response === undefined || response === null || (response as HapiBoomLike).isBoom === true) {
    return; // a Boom error is an error body (JSON), not a document
  }
  if (!isDocumentStatus(response.statusCode ?? 200)) return;
  if (isEmptyPayload(response.source)) return; // an empty payload is sent as a 204 when it is transmitted: no document
  const explicit = response.headers?.['content-type'];
  const type = explicit ?? (typeof response.source === 'string' ? 'text/html' : undefined);
  if (!isHtmlContentType(type)) return;
  const existing = response.headers?.['document-policy'];
  const merged = mergeDocumentPolicy(existing);
  if (merged !== existing) {
    response.header?.('document-policy', merged);
  }
}

/** Register the Bugsee Hapi lifecycle extensions. Call once on the server before start. */
/**
 * CONTAINED. This runs at SERVER BOOTSTRAP, walking a host-supplied app/server object and calling its
 * registration methods. An unguarded throw here does not cost one report — it stops the application
 * starting at all, which is the most severe form of the failure this guard exists to prevent.
 *
 * The failure is routed to `onError`, NOT swallowed. Containing a bootstrap failure silently would trade
 * this crash for a defect that silently disables a feature; reporting it keeps the
 * app alive AND tells anyone who wired a sink that instrumentation did not install.
 */
export function setupHapi(server: HapiServerLike, givenOptions: HapiAdapterOptions = {}): void {
  // Read ONCE, guarded (round 20): `options.onError` itself was read raw, so `null` or a revoked Proxy threw out of bootstrap.
  const options = readCallerOptions<HapiAdapterOptions>('setupHapi', givenOptions);
  neverThrow(() => setupHapiUnsafe(server, options), options.onError);
}

function setupHapiUnsafe(server: HapiServerLike, options: HapiAdapterOptions = {}): void {
  const opts = toOptions(options);
  const getClient = options.getClient ?? defaultGetClient;
  const shouldReport = options.shouldReport ?? defaultShouldReport;
  // Per-request span, keyed by the request object (GC'd with it; no request mutation).
  const spans = new WeakMap<object, ServerRequestSpan>();

  const ext = extOf(server);
  if (resolveJsProfilingDocumentPolicy(options.jsProfilingDocumentPolicy, options.onError)) {
    ext('onPreResponse', (request, h) => {
      neverThrow(
        () => addDocumentPolicy(request.response as HapiResponseLike | undefined),
        options.onError,
      );
      return h.continue;
    });
  }
  ext('onRequest', (request, h) => {
    try {
      const user = options.user?.(request);
      const route = request.route?.path; // usually undefined at onRequest (pre-routing); refined later
      const traceparent = request.headers.traceparent;
      const info = {
        method: methodOf(request),
        url: request.path,
        ...(route !== undefined ? { route } : {}),
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...(user !== undefined ? { user } : {}),
      };
      const span = openServerRequest(info, opts); // enterWith + own/refine + txn
      spans.set(request, span);
      // A client disconnect skips onPreResponse — cancel the transaction (still delivered) rather than leak.
      request.events?.once('disconnect', () => {
        try {
          const s = spans.get(request);
          if (s !== undefined) {
            spans.delete(request);
            s.cancel();
          }
        } catch {
          // never break the abort lifecycle
        }
      });
    } catch {
      // never break the request
    }
    return h.continue;
  });

  ext('onPreResponse', function bugseeHapiOnPreResponse(request, h) {
    try {
      const client = getClient();
      const response = request.response;
      if (
        client !== undefined &&
        (response as HapiBoomLike | null | undefined)?.isBoom === true &&
        shouldReport(response)
      ) {
        // Report the Boom directly against the active context (the owner's under re-entrancy).
        try {
          resolveStore(client)?.setAttribute('http.route', request.route?.path ?? request.path);
        } catch {
          // The route stamp is enrichment, not the report: a context that refuses it must not cost the report.
        }
        reportServerThrown(client, response, bugseeHapiOnPreResponse);
      }
    } catch {
      // never break Hapi's response lifecycle
    }
    // Finishing is independent of reporting: a throw anywhere above (a user `shouldReport`, a broken client)
    // must never leave the transaction open.
    try {
      const span = spans.get(request);
      if (span !== undefined) {
        spans.delete(request);
        span.setRoute(nameRoute(request)); // route now parametrized; refines the txn name
        span.finish(responseStatus(request.response));
      }
    } catch {
      // never break Hapi's response lifecycle
    }
    return h.continue;
  });
}
