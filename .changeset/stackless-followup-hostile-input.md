---
'@bugsee/core': minor
'@bugsee/util': minor
'@bugsee/electron': minor
'@bugsee/web-adapter': minor
'@bugsee/cloudflare': minor
'@bugsee/vercel-edge': minor
'@bugsee/browser-utils': minor
'@bugsee/browser': patch
'@bugsee/node': patch
'@bugsee/bun': patch
'@bugsee/capture': patch
'@bugsee/adapter-kit': patch
'@bugsee/express': patch
'@bugsee/fastify': patch
'@bugsee/hapi': patch
'@bugsee/elysia': patch
'@bugsee/nestjs': patch
'@bugsee/hono': patch
'@bugsee/koa': patch
'@bugsee/webworker': patch
'@bugsee/react': patch
'@bugsee/vue': patch
'@bugsee/svelte': patch
'@bugsee/solid': patch
'@bugsee/angular': patch
'@bugsee/nextjs': patch
'@bugsee/nuxt': patch
'@bugsee/sveltekit': patch
'@bugsee/astro': patch
'@bugsee/bugsee': patch
'@bugsee/webview': patch
'@bugsee/trackers': patch
'@bugsee/replay': patch
'@bugsee/remix': patch
'@bugsee/opentelemetry': patch
---

**The SDK never throws into the application, and a value it cannot use costs only that value, never the report** (review rounds 19 and 20).

- `@bugsee/core`:
  - Every public `Client` method fails soft. `log` reads each argument once: a message that cannot be turned into text is not logged, a level that is not a level is `info`, and a timestamp that is not finite is now. `event` and `trace` need a string name. A filter setter refuses what is not a function or `null` and keeps the filter it had. `setReportHandler` refuses what is not an object or a function. A `flush` / `stop` timeout that is not a number is none. (A number is read by `normalizeTimeout`: `NaN` or a negative one is 0, `Infinity` or 2^31-1 ms and over is no bound.) What a log or breadcrumb filter returns is checked like its input and dropped when it is not an entry. Each refusal (a number timeout aside) is told once through `onError`.
  - The report handler's hooks are read where they are used, guarded: an unreadable handler, or a hook that is not a function, is told once and ignored.
  - Report attachments (`report.attachments`, `report.userAttachments`) fail open. Their data is read through the built-in typed-array / DataView / ArrayBuffer getters only, never the object's own, and copied once: a string, an ArrayBuffer, a typed array or a DataView of at most 64 MiB (a string is measured in UTF-8 bytes). A name must be a string of 1 to 255 characters with no control characters. A bad entry is skipped and told; the report is sent. An ArrayBuffer, DataView or any typed array now survives the crash-recovery marker, the Electron renderer hop and the WebView hop with the same bytes.
  - request.json free text is bounded: `summary` and each label, signature, email and origin at 1,024 characters, `description` at 65,536, cut with a visible `… [truncated]` marker.
  - A request context the application broke (a throwing accessor, a revoked trace, a `contextId` that is not a string) costs only that field, told once; the report is still sent.
  - A `ReportHandler.before` copy carrying an own `__proto__` key no longer changes the copy's prototype.
  - Re-exports `readCallerOptions` from `@bugsee/util`.
  - An error whose `message` cannot be read (a throwing getter) no longer loses the report: messages are read once, guarded, and bounded (1,024 characters).
  - A request-context trace is sent only as W3C ids (32 / 16 hex, not all zero; upper case is lower-cased), else dropped and told; a `contextId` over 1,024 characters is dropped and told. The same rule now applies when a trace is propagated (an upper-case id is lower-cased, an all-zero one is not propagated).
  - Attribute values (global, request-context and report) are at most 1,024 characters, a list's entries counted together (Android parity): `setAttribute` refuses a longer value, told, and the manifest leaves one out, told. A user attachment's name is cut to 1,024 characters, and a `mimeType` over 255 is ignored (told).
- `@bugsee/util`: new `readCallerOptions(method, options, keys?)`: an options argument read once, guarded. Its prototype walk is bounded (a circular or deeper-than-64-level chain is no options, told); an own key set to `undefined` is kept, so `relaunch({ onError: undefined })` clears the kept sink; a class method found on the prototype is bound to the application's object. Anything that is not an object is no options; a key that cannot be read is left out and the options' own `onError` is told once. It reads what a plain read sees (prototype getters, `#private`-backed ones included, non-enumerable keys) and never takes `__proto__` as the prototype. `resolveTimeOrigin` never throws on a hostile `performance`.
- `@bugsee/electron`: `installNativeCrashReporter` takes an `onError` option (passed by `launchMain`); a failure goes there instead of throwing. `launchMain` with an unusable `ipcMain` keeps main's own capture, tells `onError`, and connects no renderers. `launchMain`, `launchRenderer`, `registerBugseePreload` and `installNativeCrashReporter` ignore a hostile options argument. Pixel-video encoder output is read through the built-in getters.
- `@bugsee/web-adapter`: `reportError`, `setRouteName`, `setViewName`, `recordRenderSpan`, `runWithClient`, `hasClientOrPendingLaunch`, `resolveClient` and `getPerformanceApi` read their options once, guarded; `runWithClient` contains its task. Re-exports `readCallerOptions`.
- `@bugsee/browser-utils`: `createFetchTransport` takes a second, options parameter (`FetchTransportOptions`, now exported: `departed`). A silent or late marker IndexedDB no longer uploads an incident twice (the bundle replay defers a staged bundle whose incident the partial marker list does not show; a late answer runs the dead-sibling recovery once more). A page that has left sends nothing (WebKit ran the departed page's upload retry against the next page's globals). Journal tombstones no longer expire with age; they are cleared when the delete is confirmed or a complete load shows the key gone, and have their own 128 KiB share, so they never starve pending markers.
- `@bugsee/node`: the request-context store's `setAttribute` never throws on a hostile `attributes` value. `launch` / `relaunch` read their options once, guarded. A request body chunk that cannot be read is recorded as `cant_read_data`, never thrown out of `req.write` / `req.end`. A trace is propagated only as W3C ids.
- `@bugsee/capture`: a fetch response-stream chunk that cannot be read is `cant_read_data`, never an unhandled rejection.
- `@bugsee/adapter-kit`: the trace `<meta>` tag is written only from W3C ids.
- `@bugsee/express`, `@bugsee/fastify`, `@bugsee/hapi`, `@bugsee/elysia`, `@bugsee/nestjs`: a failing route stamp never costs the error report; hapi always finishes the span. These and `@bugsee/hono` and `@bugsee/koa` read their setup / middleware options once, guarded.
- `@bugsee/vercel-edge`, `@bugsee/cloudflare` (which re-exports the whole edge surface): `EdgeRequestContextStoreOptions` gains `onError`; the edge request-context store's `setAttribute` never throws (a frozen `attributes` is told once to it). `launch` / `launchEdge` / `relaunch` / `relaunchEdge`, `captureEdgeError`, `runInEdgeContext` and `withBugseeFetch` never throw or reject on a hostile argument; the handler always runs.
- `@bugsee/webworker`: `launch`, `relaunch` and `withBugseeEvent` ignore a hostile options argument.
- `@bugsee/browser`, `@bugsee/bun`, `@bugsee/bugsee`, `@bugsee/webview`, `@bugsee/nextjs`, `@bugsee/nuxt`, `@bugsee/sveltekit`, `@bugsee/astro`, `@bugsee/react`, `@bugsee/vue`, `@bugsee/svelte`, `@bugsee/solid`, `@bugsee/angular`: every public entry (launch, relaunch, error and router helpers, edge handlers) reads its options argument once, guarded.

**Round 22: an SDK listener or hook never throws into the application's own emit, and every relaunch answers with a promise.**

- `@bugsee/util`: `readCallerOptions` binds only a class METHOD found on a prototype (cached, so repeated reads return the same function); an inherited function with keys of its own (a transport carrying `acceptsBundleBody`) and a getter's answer are handed on as they are. With a key list, an own function whose own-ness cannot be checked (a throwing `getOwnPropertyDescriptor` trap) is kept unbound and the options' `onError` is told once. `Object.prototype` is recognised by identity (another realm's by its shape), so a null-prototype options object with an own `isPrototypeOf` key is read.
- `@bugsee/core`: the node and edge request-context stores apply the global `setAttribute` rule (over 1,024 characters or not an attribute value: refused, told once, the old value kept). A report attribute the manifest leaves out takes its key with it (the global or request-context value of that key is no longer sent in its place). `encodeAttachments` reads `data` once. The retry de-duplication keys on the whole message, not its first 1,024 characters.
- `@bugsee/browser-utils`: only a real window realm departs (a `Document` whose `defaultView` is the realm's global when the transport is built), so a server or edge app whose DOM shim replaces `globalThis.document` is never refused. New `FetchTransportOptions.onError`, told once per transport when it refuses. `@bugsee/browser` builds its default transport per launch with the application's `onError`.
- `@bugsee/bugsee` (node / bun / worker / workerd / edge-light), `@bugsee/bun`, `@bugsee/cloudflare`, `@bugsee/nextjs`: `relaunch` reads its options once, guarded, and always answers with a promise (a hostile options argument no longer throws synchronously; an options class's getters are no longer dropped). `@bugsee/astro`, `@bugsee/cloudflare`, `@bugsee/nextjs`, `@bugsee/nuxt`, `@bugsee/react`, `@bugsee/remix`, `@bugsee/replay`, `@bugsee/sveltekit`: the remaining public entries read their options through `readCallerOptions`.
- `@bugsee/node`: the SDK's http client `error` and `response` listeners, the incoming-server `close` subscription, the `Bun.serve` wrap and the `warning` listener read the application's values guarded and bounded; a response the application never listens for is drained again.
- `@bugsee/capture`: the fetch and XHR wrappers never throw into the application's call; an unreadable body is `cant_read_data` and the request is still sent.
- `@bugsee/express`, `@bugsee/koa`, `@bugsee/nestjs`, `@bugsee/cloudflare`, `@bugsee/nuxt`: an unreadable status, route or context costs only that detail; the request is served and the error reported. `@bugsee/koa` passes its middleware as the call-site boundary, so a stripped error's report no longer leads with the adapter's frames.
- `@bugsee/trackers`, `@bugsee/electron`, `@bugsee/webworker`, `@bugsee/astro`: listeners on application and Electron emitters report a value they cannot read instead of throwing out of the emit.

**Round 23: the SDK never decides from a listener count read inside its own listener, and every app-facing helper reads its options once.**

- `@bugsee/node`: an outgoing request no longer gets an SDK listener: a response the application read with `prependOnceListener` was drained (empty body), and a request error it handled that way was re-raised as an uncaught exception. Node now drains, throws and returns exactly as without the SDK (a non-Error value emitted as `error` with no listener throws node's own `ERR_UNHANDLED_ERROR`). An application that handles SIGTERM, an uncaught exception or an unhandled rejection with `process.once` (or `prependOnceListener`) registered before `launch()` is no longer killed by the SDK. The SDK's own `http.route` attribute is bounded to 1,024 characters. `wrapFetchHandler` reads its options once, guarded.
- `@bugsee/nextjs`: `reportNextError`, `createOnRouterTransitionStart` and `attachBugseeOtelProvider` read their options once, guarded; hostile options never throw or reject.
- `@bugsee/react`: `createBugseeErrorHandlers` and `recordReactRenderSpan` read their options (and the render profile) once, guarded.
- `@bugsee/remix`: `captureRemixErrorBoundaryError` reads its options once, guarded; a throwing `isRouteErrorResponse` is "not a route error response".
- `@bugsee/cloudflare`: `honoOnError` reads its options once at creation, guarded.
- `@bugsee/adapter-kit`: `getBugseeTraceData`, `getBugseeTraceMetaTags`, `getBugseeMetaTagTransformer` and `injectTraceIntoResponse` read their options once, guarded.
- `@bugsee/svelte`, `@bugsee/vue`, `@bugsee/angular`: `startSvelteRenderSpan`, `createBugseeVueRenderMixin` and `createBugseeRenderTracker` read their options once, guarded, and forward `onError`.
- `@bugsee/opentelemetry`: `createBugseeSpanProcessor` reads its options once, guarded.
- `@bugsee/core`: `relaunch` given a carrier host that cannot hold SDK state (a revoked Proxy, throwing traps, a frozen or sealed object never launched on) ignores it, tells `onError` once and relaunches on the remembered host; a frozen host or options object is never written to. `@bugsee/vercel-edge`: `relaunchEdge` falls back the same way.
- `@bugsee/util`: `readCallerOptions` binds only a method (a data property of a class's or constructor function's prototype); the bound method keeps its own flags such as `acceptsBundleBody`. A plain function inherited from an `Object.create()` prototype and a class passed as an option are handed on unchanged. Options made in another realm no longer pick up that realm's `Object.prototype` built-ins when the runtime removed `__proto__` (`node --disable-proto=delete`, SES lockdown).
- `@bugsee/browser`, `@bugsee/browser-utils`: a page that starts leaving while `launch()` is still opening IndexedDB, or waiting for another launch, now has its uploads refused like any departed page (the next page recovers the report).
- `@bugsee/capture`: the fetch wrapper reads the returned value's `then` once.
- `@bugsee/trackers`: Electron child-process-gone details are cut at 1,024 characters without splitting a surrogate pair.

**Round 24: the SDK no longer outlives or out-listens the application.**

- `@bugsee/node`: a second SIGTERM / SIGINT / SIGHUP after the application handled the first with `process.once` ends the process again, as without the SDK (the SDK's internal recording listener stayed behind and swallowed it). The node:http client's per-instance wrappers (`emit`, and `write` / `end` / the response's `push` with body capture) are no longer enumerable: `Object.keys` and `util.inspect` match an uninstrumented request; a request that cannot take the body wrappers is passed through instead of throwing from `http.request`. The crash flush runs only when the process is about to exit.
- `@bugsee/core`: upload retry back-offs no longer keep a Node / Bun process alive when the report is safe on disk. A report is never lost by the process ending on its own: its back-offs keep the process alive until its upload settles, unless the durable queue confirmed writing its bundle (the staging write returned or resolved, with `recover` enabled and a durable bundle store), in which case the process may exit and the next launch on the same data folder uploads it exactly once. They also hold while someone awaits delivery: a `flush()` / `stop()` caller until its answer (its timeout included), or the application's own `logException()` / `upload()` / `prepareUpload().send()` promise until it settles. So a crash the host survived no longer keeps the process running ~70 s against an unreachable endpoint when a durable queue holds it, and a report with no durable copy (memory store, `recover: false`, a failed staging write) is still delivered. `UploadPipeline` gained an optional `hold?(): () => void` (its release is spent once) and `UploadHint` an optional `persisted?: boolean | PromiseLike<boolean>`. `relaunch()` checks the carrier host the last launch used: when it has died (a revoked Proxy, a throwing trap) the relaunch rejects with a Bugsee error instead of the engine's TypeError and never relaunches an older launch on the global host; `onError` is told which host is really used. New `relaunchHost(carrierHost?)`.
- `@bugsee/vercel-edge`, `@bugsee/astro`: relaunch chooses its host by the same rule.
- `@bugsee/util`: the `readCallerOptions` documentation lists exactly which ES5 class shapes have their methods bound.
