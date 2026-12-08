---
'@bugsee/browser': patch
'@bugsee/bun': patch
'@bugsee/cloudflare': patch
'@bugsee/electron': patch
'@bugsee/elysia': patch
'@bugsee/hapi': patch
'@bugsee/hono': patch
'@bugsee/koa': patch
'@bugsee/node': patch
'@bugsee/webworker': patch
'@bugsee/react': patch
---

Published packages declare the `@bugsee/*` packages they import at runtime. `@bugsee/util` is a runtime dependency of browser, bun, cloudflare, electron, elysia, hapi, hono, koa, node and webworker (it was a dev dependency while its code is imported at runtime, so the build inlined a private copy), and `@bugsee/react` depends on `@bugsee/core` (its dist inlined a private copy of core, with its own module state). An install now resolves them.
