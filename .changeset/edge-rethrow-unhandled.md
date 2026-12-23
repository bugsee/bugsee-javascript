---
'@bugsee/vercel-edge': patch
'@bugsee/cloudflare': patch
'@bugsee/sveltekit': patch
'@bugsee/astro': patch
'@bugsee/nextjs': patch
---

An error the Vercel Edge / Cloudflare wrappers (`withBugseeFetch`, the Cloudflare per-handler wrappers, Durable Object instrumentation) log and then rethrow, and an error a framework error hook reports through `captureEdgeError` / `honoOnError`, is now filed as an UNHANDLED error (issue type `error`, `crash.json` `handled: false`, mechanism `uncaught`) instead of `handled: true`. The isolate survives the throw, so it is never a crash. The SvelteKit, Astro and Next.js edge/middleware wrappers share the same invocation core, so their rethrown handler errors change the same way.
