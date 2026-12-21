---
'@bugsee/performance': patch
'@bugsee/node': patch
'@bugsee/bun': patch
'@bugsee/bugsee': patch
---

The `http.client` span now verifies a backend span id (from `traceresponse`, `Server-Timing` `traceparent`, or the Resource Timing `serverTiming` entry) before adopting it. When the request propagated a `traceparent` (`propagateTrace: true`), the header's trace id must equal it: a cached or replayed response, a CDN or an unrelated server answering with another trace's ids adopts nothing, and malformed headers stay ignored. When the request propagated none (the default browser config), the link is adopted only if the matching Resource Timing entry proves a network delivery (unambiguous, `transferSize > 0`, not `deliveryType: 'cache'` where provided). That is a weaker guarantee: a CDN or shared cache replaying over the network, a 304 revalidation and a service-worker response can still be adopted; turn on `propagateTrace` for the strict check (cross-origin the backend must also be in `tracePropagationTargets`). Cross-origin, `transferSize` is 0 without `Timing-Allow-Origin`, so a deployment relying on `exposeTraceresponse` alone (no `timingAllowOrigin`, no propagation to that origin) no longer links. Node/Bun `http.client` spans have no Resource Timing, so they link only for requests that carry a `traceparent`.

Two caveats of the default-on `traceResponse` return headers: (1) the headers are added when the response head is written, so an app can no longer suppress them for a single response with `removeHeader`; opt out with `traceResponse: false` or a per-switch `false` (`serverTiming: false` / `traceresponse: false`). (2) An app-set `Timing-Allow-Origin` now also exposes our `Server-Timing` trace entry (trace id and backend span id) to the origins that policy allows.
