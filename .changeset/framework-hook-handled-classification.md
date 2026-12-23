---
'@bugsee/protocol': minor
'@bugsee/core': minor
'@bugsee/web-adapter': minor
'@bugsee/angular': minor
'@bugsee/react': minor
'@bugsee/vue': minor
'@bugsee/svelte': minor
'@bugsee/solid': minor
'@bugsee/astro': minor
'@bugsee/browser': minor
'@bugsee/node': minor
'@bugsee/vercel-edge': minor
'@bugsee/webworker': minor
'@bugsee/webview': minor
'@bugsee/electron': minor
'@bugsee/bun': minor
'@bugsee/cloudflare': minor
'@bugsee/bugsee': minor
'@bugsee/nuxt': patch
'@bugsee/nextjs': patch
'@bugsee/remix': patch
'@bugsee/sveltekit': patch
---

Framework error-hook reports are classified by recovery path, and labelled by the hook that saw them. Until now every Angular, React, Vue, Svelte, Solid and Preact hook report was `handled: true` and carried `Mechanism: uncaught`, so one fault became two issues depending on whether zone.js routed it to Angular's `ErrorHandler` (handled) or to `window.onerror` (`handled: false`). The rule (Sentry's): an error is UNHANDLED when the app supplied no recovery path, HANDLED when it did. An unhandled hook report is an `error` report with `crash.json` `handled: false` (never the crash type, like an unhandled rejection). `window.onerror` is unchanged.

- Angular `ErrorHandler` (`angular.error_handler`): always unhandled.
- React `BugseeErrorBoundary` (`react.error_boundary`): handled when it has a `fallback`, else unhandled; a `handled` prop overrides. Preact runs this same boundary through `preact/compat`. React 19 root hooks `createBugseeErrorHandlers` (`react.root_error`): `onUncaughtError` is unhandled unless the app passes its own callback (chained after the report); `onCaughtError` is handled (a boundary caught the error) and files one microtask late, so a `BugseeErrorBoundary` in the same tree (which React calls second) keeps its own classification. `reportRouteError` (`react.route_error`): handled (the route's error element is the recovery UI).
- Vue (`vue.error_handler`): handled when the app already had its own `errorHandler` (chained), else unhandled; Nuxt's own default handler (`__nuxt_default`, Nuxt 4.4.3+) does not count, and `@bugsee/nuxt` passes `handled: false` explicitly (Nuxt 3 / older Nuxt leave the default unmarked), so `@bugsee/nuxt` Vue errors are unhandled; an earlier user plugin's `errorHandler` is chained but also counts as unhandled there.
- Next.js (`error.tsx` / `global-error` / `_error`, via `reportNextError`) and Remix / React Router (`bugseeOnError`, `captureRemixErrorBoundaryError`): handled (the error page is the recovery UI), `react.error_boundary`.
- SvelteKit CLIENT hook `handleErrorWithBugsee` (`@bugsee/svelte`, re-exported by `@bugsee/sveltekit/client`; the server-side hook is unchanged) (`svelte.handle_error`): handled when the app passes its own `handleError`, else unhandled.
- Solid `solidErrorHandler` (`solid.error_boundary`): handled (it is wired into an `ErrorBoundary` fallback / `catchError`); `handled: false` overrides. Astro hydration errors (`astro.hydration`): unhandled.
- The new mechanisms are in the upload contract (`FRAMEWORK_REPORT_MECHANISMS`) and are flood-controlled and script-URL-filtered like a window error.
- Unhandled promise rejections (`unhandledrejection`) stay `handled: false` errors, never crashes, now including the zone.js rejections `@bugsee/angular` reports (they were `handled: true`). Known limit: a thrown primitive (`throw 'x'`) has no instance to dedup on, so a `BugseeErrorBoundary` and the root `onCaughtError` can each file it (as before this change), now with their own `handled` flags. Known limit: inside NgZone zone.js routes a rejection to Angular's `ErrorHandler`, so it is reported as `angular.error_handler` (unhandled) and `reportUnhandledRejectionsAsHandled` does not apply to it; only rejections outside the zone carry `unhandledrejection`. New launch option `reportUnhandledRejectionsAsHandled` (default `false`) reports them as handled instead (never for the rejection that ends a Node process; an Electron renderer's own setting wins).

Direct calls of `reportError` (`@bugsee/web-adapter`), `reportReactError`, `reportVueError`, `reportSvelteError` and `reportSolidError` follow the same defaults: unhandled unless `handled: true` is passed (`reportSolidError` is handled by default). A throwing app `onCaughtError` is rethrown asynchronously (an uncaught error), as React does.

Upgrade note: the worker hashes `handled` into the issue signature, so existing framework-hook issues (formerly `handled: true`) regroup once when this ships. A worker follow-up will drop `handled` from the JS signature.
