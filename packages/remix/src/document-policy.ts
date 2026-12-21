// @bugsee/remix — `Document-Policy: js-profiling` for the HTML documents entry.server renders (portable half).
//
// The browser CPU profiler (`profiling: true` in the client options) only works on a page served with this header;
// only the server that renders the document can set it. Remix / React Router 7 build the document `Response` in
// `entry.server` (`handleRequest(request, responseStatusCode, responseHeaders, ...)`), so that is where it is added:
//
//   responseHeaders.set('Content-Type', 'text/html');
//   addBugseeDocumentPolicy(responseHeaders, { jsProfilingDocumentPolicy: true });
//   return new Response(body, { headers: responseHeaders, status });
//
// OFF unless `jsProfilingDocumentPolicy` is boolean `true`. APPENDED to a `Document-Policy` the headers already have
// (an existing `js-profiling` member is kept as written) and added to HTML documents only (it is decided by the
// `Content-Type` in the headers, so call it after setting that). PORTABLE (node + edge): the shared adapter-kit primitive.
import { applyJsProfilingPolicy, type HeadersLike } from '@bugsee/adapter-kit';
import { readCallerOptions, resolveFailClosedBoolean } from '@bugsee/core';

export interface BugseeDocumentPolicyOptions {
  /**
   * Serve the document with `Document-Policy: js-profiling`. Default `false`: the header is never added unless you ask.
   * Only boolean `true` turns it on; any other value stays OFF.
   */
  jsProfilingDocumentPolicy?: boolean;
}

/**
 * Add `Document-Policy: js-profiling` to the response headers of an HTML document (call it in `entry.server`, after
 * `Content-Type` is set). Returns whether the header is now present. A no-op, returning `false`, when the option is
 * not `true`, the response is not HTML, or the headers refuse the write. Never throws.
 */
export function addBugseeDocumentPolicy(
  responseHeaders: HeadersLike | null | undefined,
  givenOptions: BugseeDocumentPolicyOptions = {},
): boolean {
  const options = readCallerOptions<BugseeDocumentPolicyOptions>(
    'addBugseeDocumentPolicy',
    givenOptions,
  );
  return (
    resolveFailClosedBoolean(options.jsProfilingDocumentPolicy, false) &&
    applyJsProfilingPolicy(responseHeaders)
  );
}
