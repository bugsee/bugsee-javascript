// @bugsee/astro — the request middleware (Astro's `onRequest`).
//
// Astro has NO `onRequestError` hook, so the middleware WRAPS `next()` in a try/catch to report a thrown
// route/render error (the moat's server-error path), then RETHROWS so Astro still renders its error page.
// Because the middleware wraps `next()`, it is also where the trace `<meta>` is injected (an HTML
// response-rewrite before `</head>`) so the client pageload adopts the server trace (FE↔BE join). On node
// the per-request context comes from @bugsee/node's `node:http` emit-patch; the `@bugsee/astro/edge`
// middleware additionally opens the context.
//
// The Astro Integration wires this via `addMiddleware({ entrypoint: '@bugsee/astro/middleware', order:
// 'pre' })`. RUNTIME-PORTABLE (adapter-kit + core) + fully defensive — never breaks the response.
import {
  applyJsProfilingPolicy,
  isDocumentStatus,
  isHtmlContentType,
  reportServerError,
  type TraceDataOptions,
  traceMetaTag,
} from '@bugsee/adapter-kit';
import { readCallerOptions, resolveFailClosedBoolean } from '@bugsee/core';

/** The subset of Astro's middleware `context` (`APIContext`) we read (structural; no `astro` import). */
export interface AstroMiddlewareContext {
  request: Request;
}

/** Astro's middleware `next` — resolves the downstream `Response`. */
export type AstroMiddlewareNext = () => Promise<Response>;

/** An Astro `onRequest` middleware. */
export type AstroMiddleware = (
  context: AstroMiddlewareContext,
  next: AstroMiddlewareNext,
) => Promise<Response>;

export interface CreateBugseeMiddlewareOptions extends TraceDataOptions {
  /**
   * Serve every rendered HTML page with `Document-Policy: js-profiling`, which the browser CPU profiler
   * (`profiling: true` in the client options) needs: without it the `Profiler` constructor throws and profiling stays
   * off. Default `false`: the header is never added unless you ask. It is APPENDED to a `Document-Policy` the
   * response already has (an existing `js-profiling` member is kept as written), and only HTML documents get it, not
   * JSON endpoints, assets or redirects. Only boolean `true` turns it on; anything else stays OFF. A prerendered
   * (static) page is not served by this middleware: set the header at the host (see the package README).
   */
  jsProfilingDocumentPolicy?: boolean;
}

/**
 * Add `js-profiling` to the `Document-Policy` of an HTML response (merged with an existing policy). Returns the
 * response it was given, or, when its headers are immutable (a proxied `fetch()` response), an equivalent copy with
 * the header set. A response that cannot be handled is returned as it came. Never throws. Exported so the edge
 * middleware (`@bugsee/astro/edge`) reuses it.
 */
export function withJsProfilingDocumentPolicy(response: Response): Response {
  try {
    if (!isDocumentStatus(response.status)) return response;
    if (
      applyJsProfilingPolicy(response.headers) ||
      !isHtmlContentType(response.headers.get('content-type'))
    ) {
      return response;
    }
    const copy = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
    return applyJsProfilingPolicy(copy.headers) ? copy : response;
  } catch {
    return response;
  }
}

/** The request path (no query string — report attributes don't pass the redaction pipeline, so a secret in
 *  `?token=…` must not leak), best-effort. */
function safePath(url: string | undefined): string | undefined {
  try {
    // `new URL(undefined)` throws too, so the catch covers both a missing and a malformed url.
    return new URL(url as string).pathname;
  } catch {
    return undefined;
  }
}

/** Report a thrown Astro route error with method/path attribution. Fully defensive. */
function reportAstroError(
  error: unknown,
  context: AstroMiddlewareContext,
  options: TraceDataOptions,
  boundary: (...args: never[]) => unknown,
): void {
  const path = safePath(context?.request?.url);
  reportServerError(error, {
    ...(options.getClient !== undefined ? { getClient: options.getClient } : {}),
    callSiteBoundary: boundary,
    attribution: {
      name: 'astro.request-error',
      params: {
        ...(context?.request?.method !== undefined ? { method: context.request.method } : {}),
        ...(path !== undefined ? { path } : {}),
      },
    },
    mechanism: 'http-error',
    unhandled: true, // the error is rethrown to Astro's own error page; no app recovery path is visible, so UNHANDLED, never a crash (#697).
  });
}

/** Statuses the fetch spec forbids a body on — reconstructing a Response with one throws TypeError. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/** Does the `content-type` declare an encoding we can round-trip? Injecting buffers the body through
 *  `Response.text()`, which decodes as UTF-8 UNCONDITIONALLY — the fetch spec ignores the `charset`
 *  parameter — and the reconstruct re-encodes as UTF-8. So a response declaring any other encoding comes
 *  back with every non-ASCII byte replaced by U+FFFD (`0xE9` → `EF BF BD`, measured): silent, irreversible
 *  corruption of a page the app rendered correctly. An absent charset means UTF-8 (Astro's own output, and
 *  the HTML5 default), so only an EXPLICIT non-UTF-8 charset is declined. */
function isUtf8Encoded(contentType: string): boolean {
  const charset = /;\s*charset\s*=\s*"?([^;"\s]+)/i.exec(contentType)?.[1];
  return charset === undefined || /^utf-?8$/i.test(charset);
}

/** Inject the trace `<meta>` into an HTML response before its FIRST `</head>`. Returns the ORIGINAL response
 *  object when there is nothing safe to do: a null-body status, a non-HTML content type, a declared non-UTF-8
 *  charset, or no active trace. (A traced HTML response with no `</head>` has already had its body read, so
 *  it comes back RECONSTRUCTED — same status/headers/bytes, a different object.) Rewriting buffers the body
 *  (Astro's response is not streamed here) + drops the now-stale `content-length`. Exported so the edge
 *  middleware (`@bugsee/astro/edge`) reuses the exact same injection. */
export async function injectTraceIntoResponse(
  response: Response,
  options: TraceDataOptions,
): Promise<Response> {
  // A NULL-BODY status forbids a body per the fetch spec, so RECONSTRUCTING one throws:
  // `new Response('', { status: 304 })` is a TypeError (measured). A 304 legally echoes the cached
  // entity's `Content-Type: text/html`, so an ordinary conditional GET — the browser's cached-page path —
  // reached the reconstruct below, threw out of the middleware, and Astro rendered its 500 page. There is
  // nothing to inject into a bodyless response anyway.
  if (NULL_BODY_STATUSES.has(response.status)) return response;
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/html')) return response;
  // Never rewrite what we cannot re-encode losslessly — see isUtf8Encoded. A missing trace `<meta>` costs a
  // correlation link; a mangled page costs the user their page.
  if (!isUtf8Encoded(contentType)) return response;
  const tag = traceMetaTag(options);
  if (tag === '') return response;
  const html = await response.text();
  if (!html.includes('</head>')) return new Response(html, response); // body already read → reconstruct
  const headers = new Headers(response.headers);
  headers.delete('content-length'); // the body length changed
  return new Response(html.replace('</head>', `${tag}</head>`), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Build an Astro `onRequest` middleware: report a thrown route error (then rethrow) and inject the trace
 * `<meta>` into the HTML response.
 */
export function createBugseeMiddleware(
  givenOptions: CreateBugseeMiddlewareOptions = {},
): AstroMiddleware {
  // Read ONCE, guarded (round 22): `options.getClient` was read raw on EVERY request, so a revoked Proxy turned each route error into a
  // TypeError and each HTML response into a throw out of the middleware; an options class's getter is read with its instance.
  const options = readCallerOptions<CreateBugseeMiddlewareOptions>(
    'createBugseeMiddleware',
    givenOptions,
  );
  const documentPolicy = resolveFailClosedBoolean(options.jsProfilingDocumentPolicy, false);
  return async function bugseeAstroMiddleware(context, next) {
    let response: Response;
    try {
      response = await next();
    } catch (error) {
      reportAstroError(error, context, options, bugseeAstroMiddleware);
      throw error; // rethrow so Astro renders its error page
    }
    const injected = await injectTraceIntoResponse(response, options);
    return documentPolicy ? withJsProfilingDocumentPolicy(injected) : injected;
  };
}

/** The ready-made middleware bound to the carrier client. `export const onRequest = onRequest`. */
export const onRequest: AstroMiddleware = createBugseeMiddleware();
