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

Request errors the server adapters catch are now filed as UNHANDLED (`crash.json` `handled: false`, never a crash: the server survives), unless the application's own recovery path is visible to the SDK. Express, Fastify, Nest (interceptor and the SDK's filter), Hono, Elysia, Hapi, Koa, the incoming-request auto-instrumentation and Nuxt Nitro's `error` hook (Node and edge) all see only the framework's default error response, which is not a recovery, so they file `handled: false`. `BugseeExceptionCaptured` wraps an app-owned Nest exception filter, which is a recovery path: the report is filed after the filter settles, HANDLED if it returned or resolved and UNHANDLED if it threw or rejected. `reportServerThrown` gains `recovered` / `callSiteStack` options and `reportServerError` an `unhandled` option. The mechanism stays `http-error`; `shouldReport` 4xx filtering is unchanged. This regroups existing issues once; the worker drops `handled` from the JS signature (worker#218), after which it no longer splits them.
