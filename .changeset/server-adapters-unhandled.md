---
'@bugsee/node': patch
'@bugsee/adapter-kit': patch
'@bugsee/express': patch
'@bugsee/fastify': patch
'@bugsee/nestjs': patch
'@bugsee/hono': patch
'@bugsee/elysia': patch
'@bugsee/hapi': patch
'@bugsee/koa': patch
'@bugsee/nuxt': patch
---

Request errors the server adapters catch are now filed as UNHANDLED (`crash.json` `handled: false`, never a crash: the server survives) unless the application's own recovery path is one the SDK can see. Express, Nest (interceptor and the SDK's filter), Hono, Elysia, Hapi, Koa and the incoming-request auto-instrumentation cannot tell whether the app recovered, so they file `handled: false`. Fastify files `handled: true` when the app installed its own `setErrorHandler` (read from `request.server.errorHandler`, recognised by the `bound ` name Fastify gives the stored function, which survives minification; Fastify runs `onError` before that handler, so the existence of the handler decides). `BugseeExceptionCaptured`, which wraps an app-owned Nest exception filter, files after the filter settles: `handled: true` if it returned or resolved, `handled: false` if it threw or rejected (when no other seam filed the error first; a filter that never settles, or that exits the process, files nothing). Nuxt Nitro's `error` hook (Node and edge) files `handled: false` unless the report's tags name a source known to be recovered from (`cache`, which Nitro logs and carries on from, and `async-data`, which Nuxt hands to the app through `asyncData.error`): Nitro 3 tags nothing for h3's request error, so an app's own `captureError` cannot be told from it. `reportServerThrown` gains `recovered` / `callSiteStack` options and `reportServerError` an `unhandled` option. The mechanism stays `http-error`; `shouldReport` 4xx filtering is unchanged. This regroups existing issues once; the worker drops `handled` from the JS signature (worker#218), after which it no longer splits them.
