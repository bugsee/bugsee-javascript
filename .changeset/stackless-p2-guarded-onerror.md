---
'@bugsee/util': patch
'@bugsee/core': patch
'@bugsee/browser': patch
'@bugsee/node': patch
'@bugsee/webworker': patch
'@bugsee/webview': patch
'@bugsee/vercel-edge': patch
'@bugsee/cloudflare': patch
'@bugsee/electron': patch
'@bugsee/capture': patch
'@bugsee/performance': patch
'@bugsee/bugsee': patch
'@bugsee/astro': patch
'@bugsee/nextjs': patch
'@bugsee/nuxt': patch
---

The application's `onError` is called through one guard (`@bugsee/util` `guardedSink` / `withGuardedOnError`, internal) at every SDK call site: every platform launch, Astro hydration, the Next.js OTel provider, the Nuxt edge Nitro plugin, the performance extension and controller, the traceparent decorator, the browser user-identifier store, the umbrella's OTLP URL check and the Electron IPC receiver and control channel. An `onError` that throws, or that returns a promise which rejects, no longer reaches the application (a rejected one was an unhandled rejection, fatal under `--unhandled-rejections=strict`). `reportGuarded` absorbs a rejected thenable too.
