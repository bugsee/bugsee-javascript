---
'@bugsee/protocol': patch
'@bugsee/adapter-kit': patch
'@bugsee/node': patch
'@bugsee/nestjs': patch
'@bugsee/elysia': patch
'@bugsee/performance': patch
---

Privacy: a server request's QUERY STRING no longer reaches the bundle through the report description, a transaction name or a consumed span. Next.js (`onRequestError`'s `request.path`) and Nuxt (Nitro's `event.path`) hand the adapter the path INCLUDING `?token=…`, and the server-error attribution wrote it verbatim into `request.json` (`path: /api/boom?token=…`) while `http.url` was redacted. The attribution now reduces every `path`/`pathname` value to the bare request path with the new shared `sanitizeUrlPath` (`@bugsee/protocol`): query, fragment and any `scheme://user:pass@host` authority are dropped, a matrix parameter (`;jsessionid=…`) is redacted, an encoded `%3F` stays (it is path data). The same helper now names the node server `http.server` transaction / `http.route` fallback (it previously kept a fragment and the authority of an absolute-form target), the NestJS pre-routing transaction name, and Elysia's malformed-URL fallback. A second leak of the same class: on Next 15 the consumed OpenTelemetry request span is named `GET /api/boom?token=…` and carries it in `http.target` / `next.span_name` (shipped in `performance.json`); the default span sanitizer now strips an address's query and fragment from a span name/operation and from `http.target` / `url.path` / `next.span_name`, redacts `url.query`, and gives `http.url` / `url.full` / `url.original` the SDK URL policy. Unchanged by design: `http.url` keeps its existing sensitive-value redaction (a denylisted key such as `token` becomes `<redacted>`; other query values stay), and a user-supplied span filter or `sanitizeSpans: false` replaces the default sanitizer as before.
