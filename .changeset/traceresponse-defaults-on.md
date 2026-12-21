---
'@bugsee/node': minor
'@bugsee/bun': minor
'@bugsee/bugsee': minor
'@bugsee/nextjs': minor
'@bugsee/nuxt': minor
'@bugsee/electron': minor
'@bugsee/express': patch
'@bugsee/fastify': patch
'@bugsee/nestjs': patch
'@bugsee/hono': patch
'@bugsee/elysia': patch
'@bugsee/hapi': patch
'@bugsee/koa': patch
---

The same-origin return headers are now ON by default on the node and bun server SDKs (every request that the incoming-server auto-instrumentation covers, which the framework adapters ride on while `instrumentIncomingRequests` is on): `traceResponse.serverTiming` and `traceResponse.traceresponse` default to `true`, so a same-origin browser `http.client` span adopts the backend span id with no configuration. Our headers are written when the response head is written: an app `Server-Timing` is kept and ours is added next to it (an app `traceresponse` is never replaced; the app's `writeHead(status, headers)` argument is never altered, so repeated `Set-Cookie` etc. behave as before; on the Bun/fetch path an existing `traceresponse` on the returned Response is kept). Already-flushed responses are left alone, and streaming/SSE responses are unaffected. Opt out per switch with `traceResponse: { serverTiming: false }` / `{ traceresponse: false }`, or entirely with `traceResponse: false`. A hand-wrapped `wrapFetchHandler(handler, options)` reads only the options passed to it, so pass `traceResponse` there to configure it. The cross-origin switches `timingAllowOrigin` and `exposeTraceresponse` stay opt-in.
