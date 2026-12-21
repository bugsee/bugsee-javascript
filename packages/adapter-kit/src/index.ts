// @bugsee/adapter-kit — runtime-portable primitives shared by the SSR meta-framework adapters
// (@bugsee/{nextjs,remix,nuxt,sveltekit,astro}).
// The shared kit: the server-error bridge and the trace-data primitive. Depends only on @bugsee/core; no runtime-
// specific imports, so it is safe in node, edge, and browser graphs alike.
export {
  applyJsProfilingPolicy,
  applyJsProfilingPolicyOnWriteHead,
  applyJsProfilingPolicyToRecord,
  applyNitroDocumentPolicy,
  DOCUMENT_POLICY_HEADER,
  type HeaderRecord,
  type HeadersLike,
  isDocumentStatus,
  isHtmlContentType,
  JS_PROFILING_POLICY,
  mergeDocumentPolicy,
  type NitroEventLike,
  type NitroResponseLike,
  type NodeResponseLike,
  resolveJsProfilingDocumentPolicy,
} from './document-policy';
export {
  type ReportServerErrorOptions,
  renderAttribution,
  reportServerError,
} from './report-server-error';
export {
  getTraceparent,
  type TraceDataOptions,
  traceMetaEntries,
  traceMetaTag,
} from './trace-data';
