---
'@bugsee/node': minor
'@bugsee/bun': minor
'@bugsee/bugsee': minor
---

The same-origin return headers are now ON by default on the node and bun server SDKs (every request that the incoming-server auto-instrumentation covers, which the framework adapters ride on while `instrumentIncomingRequests` is on): `traceResponse.serverTiming` and `traceResponse.traceresponse` default to `true`, so a same-origin browser `http.client` span adopts the backend span id with no configuration. Our headers are written when the request opens: an app `Server-Timing` already on the response is kept and ours is appended (Bun/fetch path: appended to the returned Response), `appendHeader` adds to ours, and an app that REPLACES the header with `setHeader` wins (never altered). Already-flushed responses are left alone, and streaming/SSE responses are unaffected. Opt out per switch with `traceResponse: { serverTiming: false }` / `{ traceresponse: false }`, or entirely with `traceResponse: false`. A hand-wrapped `wrapFetchHandler(handler, options)` reads only the options passed to it, so pass `traceResponse` there to configure it. The cross-origin switches `timingAllowOrigin` and `exposeTraceresponse` stay opt-in.
