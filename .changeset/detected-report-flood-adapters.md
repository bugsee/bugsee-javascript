---
'@bugsee/core': minor
'@bugsee/web-adapter': minor
'@bugsee/adapter-kit': minor
'@bugsee/node': minor
'@bugsee/nuxt': minor
'@bugsee/vercel-edge': minor
'@bugsee/webworker': minor
'@bugsee/browser': minor
'@bugsee/webview': minor
---

**Flood control now covers the errors a framework adapter reports.** A flood bypassed it on two paths: an error handed to the client through `logException` was never limited, and the window `error` / `unhandledrejection` of the same thrown object then upgraded that report to a crash without spending any budget. So Angular's `ErrorHandler` (and the React, Vue, Svelte and Solid error hooks) next to the page's own error listener, and every server adapter (Express, Fastify, Nest, Hono, Elysia, Hapi, Koa and the Next, Nuxt, SvelteKit, Astro and Remix server hooks), uploaded one full report per failure: 25 of 25 repeated throws, 30 of 30 failing requests, instead of 5 per signature.

What an adapter reports is now a detected report (the internal `logException` option `detected: true`): it is limited like an uncaught error (5 per signature in 10 minutes, 100 an hour), the budget is spent once per incident (the crash upgrade of the same thrown object is not charged again), an incident that was dropped stays dropped when the same object reaches the window `error` as a crash (no second report, no second drop; your own `logException` of it is still filed), adapter reports use flood control's budgets instead of the 100-per-minute guard of `logException` (that guard returns when flood control is off), and the drop is told once through `onError` and noted (`Not sent (flood control)`) on the next detected report sent. The edge wrappers of `@bugsee/vercel-edge` and `@bugsee/webworker` (`withBugseeEvent`, `captureEdgeError`) are limited the same way.

By design, nothing changes for your own code: `client.logException()` (also in a `catch (e) { client.logException(e); throw e }` loop), `event()`, `trace()`, bug reports and `upload()` stay your data and are not limited. The public `logException` ignores `detected`. Only the mechanisms flood control limits (`uncaught`, `unhandledrejection`, `http-error`) are limited, so a boundary given another `mechanism` is not.
