import {
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  isBlobBundleBody,
  isBundleBody,
} from '@bugsee/core';
import { ObjectAssign, ObjectEntries, ObjectFromEntries, reportGuarded } from '@bugsee/util';

// The browser implementation of core's HttpTransport primitive — the fetch analog of
// node-utils `httpRequest`. Wraps the platform `fetch`; non-2xx statuses RESOLVE (the caller maps
// status → outcome), only network errors and timeouts reject. Unlike the node transport it does NOT
// touch Accept-Encoding or decompress: the browser owns content negotiation and decodes the body
// automatically (and Accept-Encoding is a forbidden header). The contract lives in core.

const DEFAULT_TIMEOUT_MS = 30_000;

/** The `fetch` shape the transport calls. Injectable so tests pass a fake; default `globalThis.fetch`. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * `Content-Length` is a forbidden request header in the fetch spec: the runtime computes it from the body.
 * Core's signed-PUT uploader sets it explicitly (node's streaming transport needs it). Browsers silently
 * drop it, but a host that enforces body/header agreement (the Next.js edge sandbox over undici) rejects the
 * whole request with "invalid content-length header", so every edge bundle upload failed (#258).
 */
function withoutContentLength(headers: Record<string, string>): Record<string, string> {
  return ObjectFromEntries(
    ObjectEntries(headers).filter(([name]) => name.toLowerCase() !== 'content-length'),
  );
}

/**
 * Whether the page this realm belongs to has LEFT (round 20, item 7): its own `document` (`own`, read once, as the realm's own global
 * resolves it) is no longer the one the window shows (`scope.document`, read through `globalThis`, which is the WindowProxy).
 *
 * Measured in WebKit: a page that leaves with an upload in flight does not stop. Its pending continuations still run, and through the
 * WindowProxy its `globalThis.setTimeout` and `globalThis.fetch` are the NEXT page's: the upload pipeline's retry fired ~9 s later
 * inside the next page and delivered the incident that page had already recovered from its marker (two uploads, in up to 12 of 16
 * runs; Chromium and Firefox run nothing of a page that has left).
 *
 * Only a REAL window realm departs (round 22): `own` must be, when this is called, a `Document` of the realm (`instanceof
 * scope.Document`) whose `defaultView` IS the realm's global (`scope`). Otherwise the answer is always `false`: a realm without a
 * document (a worker, node, an edge isolate), and a server / edge app whose DOM shim (linkedom, domino, happy-dom, jsdom) assigns or
 * replaces `globalThis.document`, per render or not, which would otherwise have every upload refused. Both checks are needed, each
 * rejects a different shim (measured, happy-dom 21.0.4 on Node and Bun): a jsdom-style shim's `defaultView` is its OWN window object
 * (its document passes `instanceof` but not this), while happy-dom's GlobalRegistrator makes `defaultView === globalThis` TRUE and is
 * rejected only by `instanceof` (its document's `Document` is the shim window's own class, not `globalThis.Document`). A real departed
 * realm still passes both, because they are taken once, here, while the page is still showing (the transport is built at load, or in
 * `launch()`'s first, synchronous step); a document read later (after it left) answers `defaultView === null`. What cannot be read
 * counts as no document.
 */
export function realmDeparted(
  own: unknown = readOwnDocument(),
  scope: RealmScope = globalThis as RealmScope,
): () => boolean {
  if (!isWindowDocument(own, scope)) return () => false;
  return () => scope.document !== own;
}

/** What {@link realmDeparted} reads of a realm's global. */
export interface RealmScope {
  document?: unknown;
  Document?: unknown;
}

function readOwnDocument(): unknown {
  try {
    return typeof document === 'undefined' ? undefined : document;
  } catch {
    return undefined; // a `document` getter that throws (a shim, a revoked proxy): no document
  }
}

function isWindowDocument(own: unknown, scope: RealmScope): boolean {
  try {
    const DocumentCtor = scope.Document;
    // `defaultView` before `instanceof`: a document whose `defaultView` is not this global (a jsdom-style shim, anything else) is
    // rejected on a plain property read and never reaches an `instanceof`, which JavaScriptCore does not bound on a Proxy whose
    // prototype is itself (round 21). A happy-dom document passes this read and is rejected by the `instanceof`.
    return (
      typeof DocumentCtor === 'function' &&
      (own as { defaultView?: unknown }).defaultView === scope &&
      own instanceof DocumentCtor
    );
  } catch {
    return false; // a throwing getter or `Symbol.hasInstance`: not a document of this realm
  }
}

export interface FetchTransportOptions {
  /** Whether this realm's page has left: it then sends nothing. Default {@link realmDeparted} of this realm. */
  departed?: () => boolean;
  /**
   * Told ONCE per transport, with the refusal, the first time it refuses a request because the page has left ({@link departed}), so
   * a refusal is never silent. A throw or rejection of it is contained. Default none.
   */
  onError?: (error: unknown) => void;
}

/**
 * Build an {@link HttpTransport} over `fetchImpl` (default: a late-bound call to `globalThis.fetch`,
 * so it resolves the current global at call time and keeps fetch's required `this` binding).
 *
 * A realm whose page has left ({@link FetchTransportOptions.departed}) sends nothing: every request rejects, a retryable failure, so
 * the report keeps its marker and staged bundle, and the page that is there now recovers it once.
 */
export function createFetchTransport(
  fetchImpl?: FetchLike,
  options: FetchTransportOptions = {},
): HttpTransport {
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const departed = options.departed ?? realmDeparted();
  const onError = options.onError;
  let toldDeparted = false;

  const transport = async (
    url: string,
    options: HttpRequestOptions = {},
  ): Promise<HttpResponse> => {
    if (departed()) {
      const refusal = new Error(
        'Bugsee: the page that made this request has left; it is not sent (the next page recovers its report)',
      );
      if (!toldDeparted) {
        toldDeparted = true;
        reportGuarded(onError, refusal);
      }
      throw refusal;
    }
    const { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init: RequestInit = {
        method,
        headers: withoutContentLength(headers),
        signal: controller.signal,
      };
      if (body !== undefined) {
        // A BundleBody: a Blob-backed one goes as its Blob (the engine reads it from wherever it keeps it); anything else
        // is turned into bytes (free for an in-memory one).
        const sent =
          typeof body !== 'string' && isBundleBody(body)
            ? isBlobBundleBody(body)
              ? body.blob
              : (body.peek() ?? (await body.bytes()))
            : body;
        // lib.dom's `BodyInit` arms don't include the generic `Uint8Array<ArrayBufferLike>` shape,
        // but a string and a Uint8Array are both valid request bodies at runtime — widen safely.
        init.body = sent as BodyInit;
      }
      const response = await doFetch(url, init);
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      return {
        status: response.status,
        headers: outHeaders,
        body: new Uint8Array(await response.arrayBuffer()),
      };
    } catch (error) {
      // The timeout fires via the abort signal; surface it as a clear timed-out error regardless of
      // how the underlying fetch reports the abort. A genuine network error is rethrown untouched.
      if (controller.signal.aborted) {
        throw new Error(`request to ${url} timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  return ObjectAssign(transport, { acceptsBundleBody: true as const });
}

/** The default browser transport, over `globalThis.fetch`. */
export const fetchTransport: HttpTransport = createFetchTransport();
