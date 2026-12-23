---
'@bugsee/protocol': patch
'@bugsee/core': patch
'@bugsee/web-adapter': patch
'@bugsee/angular': patch
'@bugsee/react': patch
'@bugsee/vue': patch
'@bugsee/svelte': patch
'@bugsee/solid': patch
'@bugsee/astro': patch
'@bugsee/browser': patch
'@bugsee/node': patch
'@bugsee/vercel-edge': patch
'@bugsee/webworker': patch
'@bugsee/webview': patch
---

Framework error-hook reports are classified by recovery path, and labelled by the hook that saw them. Until now every Angular, React, Vue, Svelte, Solid and Preact hook report was `handled: true` and carried `Mechanism: uncaught`, so one fault became two issues depending on whether zone.js routed it to Angular's `ErrorHandler` (handled) or to `window.onerror` (`handled: false`). The rule (Sentry's): an error is UNHANDLED when the app supplied no recovery path, HANDLED when it did. An unhandled hook report is an `error` report with `crash.json` `handled: false` (never the crash type, like an unhandled rejection). `window.onerror` is unchanged.

- Angular `ErrorHandler` (`angular.error_handler`): always unhandled.
- React `BugseeErrorBoundary` (`react.error_boundary`): handled when it has a `fallback`, else unhandled; a `handled` prop overrides. Preact runs this same boundary through `preact/compat`. React 19 root hooks `createBugseeErrorHandlers` (`react.root_error`): unhandled unless the app passes its own `onUncaughtError` / `onCaughtError` (chained after the report), which makes that hook handled. `reportRouteError` (`react.route_error`): handled (the route's error element is the recovery UI).
- Vue (`vue.error_handler`): handled when the app already had its own `errorHandler` (chained), else unhandled.
- SvelteKit `handleErrorWithBugsee` (`svelte.handle_error`): handled when the app passes its own `handleError`, else unhandled.
- Solid `solidErrorHandler` (`solid.error_boundary`): handled (it is wired into an `ErrorBoundary` fallback / `catchError`); `handled: false` overrides. Astro hydration errors (`astro.hydration`): unhandled.
- The new mechanisms are in the upload contract (`FRAMEWORK_REPORT_MECHANISMS`) and are flood-controlled and script-URL-filtered like a window error.
- Unhandled promise rejections (`unhandledrejection`) stay `handled: false` errors, never crashes, now including the zone.js rejections `@bugsee/angular` reports (they were `handled: true`). New launch option `reportUnhandledRejectionsAsHandled` (default `false`) reports them as handled instead.

Upgrade note: the worker hashes `handled` into the issue signature, so existing framework-hook issues (formerly `handled: true`) regroup once when this ships. A worker follow-up will drop `handled` from the JS signature.
