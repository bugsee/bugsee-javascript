---
'@bugsee/performance': patch
'@bugsee/node': patch
'@bugsee/bun': patch
'@bugsee/bugsee': patch
---

The `http.client` span (browser, and Node/Bun outgoing calls; on Node/Bun only fetch calls to `tracePropagationTargets`, or requests where the app sets a `traceparent`, can be verified) now adopts a backend span id (from `traceresponse`, `Server-Timing` `traceparent`, or the Resource Timing `serverTiming` entry) only when that header's trace id equals the trace id of the `traceparent` the request itself propagated. A cached or replayed response, a CDN or an unrelated server answering with another trace's ids adopts nothing; so does a request that propagated no `traceparent` (the browser default, `propagateTrace: false`: enable it, plus `tracePropagationTargets` cross-origin, to get the link), and malformed headers stay ignored.

Two caveats of the default-on `traceResponse` return headers: (1) the headers are added when the response head is written, so an app can no longer suppress them for a single response with `removeHeader`; opt out with `traceResponse: false` or a per-switch `false` (`serverTiming: false` / `traceresponse: false`). (2) An app-set `Timing-Allow-Origin` now also exposes our `Server-Timing` trace entry (trace id and backend span id) to the origins that policy allows.
