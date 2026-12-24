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

Request errors the server adapters catch are now filed as UNHANDLED (`crash.json` `handled: false`, never a crash: the server survives) unless the application's own recovery path is one the SDK can see. Express, Nest (interceptor and the SDK's filter), Hono, Elysia, Hapi, Koa and the incoming-request auto-instrumentation cannot tell whether the app recovered, so they file `handled: false`. Fastify files `handled: true` when the app installed its own `setErrorHandler` (read from `request.server.errorHandler`; Fastify runs `onError` before that handler, so the existence of the handler decides). `BugseeExceptionCaptured`, which wraps an app-owned Nest exception filter, files after the filter settles: `handled: true` if it returned or resolved, `handled: false` if it threw or rejected (when no other seam filed the error first). Nuxt Nitro's `error` hook (Node and edge) files `handled: false` for h3 request errors and process-level errors and Nuxt render failures (tags `request`, `unhandledRejection`, `uncaughtException`, `ssr`), and keeps `handled: true` for an error the app reported itself through `captureError` or that Nitro recovered from (`cache`, `plugin`, `ssr` + `async-data`). `reportServerThrown` gains `recovered` / `callSiteStack` options and `reportServerError` an `unhandled` option. The mechanism stays `http-error`; `shouldReport` 4xx filtering is unchanged. This regroups existing issues once; the worker drops `handled` from the JS signature (worker#218), after which it no longer splits them.
