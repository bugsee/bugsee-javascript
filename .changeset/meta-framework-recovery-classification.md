---
'@bugsee/nextjs': patch
'@bugsee/sveltekit': patch
'@bugsee/svelte': patch
'@bugsee/remix': patch
'@bugsee/astro': patch
'@bugsee/adapter-kit': patch
'@bugsee/web-adapter': patch
'@bugsee/core': patch
'@bugsee/util': patch
'@bugsee/cloudflare': patch
---

Request and render errors filed by the meta-framework hooks are now classified by the app's recovery path, never as a crash. `@bugsee/nextjs` `onRequestError`, `@bugsee/remix` `handleError` and the `@bugsee/astro` middleware file UNHANDLED (`handled: false`): the SDK sees no app recovery path there. SvelteKit `handleErrorWithBugsee` (server and client) now files its report after the app's own `handleError` settles: handled if it returned, unhandled if it threw or rejected, and unhandled when no handler is given. 4xx / `shouldReport` filtering is unchanged. This regroups existing issues once (worker#218 drops `handled` from the JS signature, so it will not split them again after that ships).
