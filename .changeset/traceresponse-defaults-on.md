---
'@bugsee/node': minor
'@bugsee/bun': minor
'@bugsee/bugsee': minor
---

The same-origin return headers are now ON by default on every server SDK (node, bun, and the framework adapters via the shared server-instrument core): `traceResponse.serverTiming` and `traceResponse.traceresponse` default to `true`, so a same-origin browser `http.client` span adopts the backend span id with no configuration. An app's own `Server-Timing` header is kept and ours is appended, already-flushed responses are left alone, and streaming/SSE responses are unaffected. Opt out per switch with `traceResponse: { serverTiming: false }` / `{ traceresponse: false }`, or entirely with `traceResponse: false`. The cross-origin switches `timingAllowOrigin` and `exposeTraceresponse` stay opt-in.
