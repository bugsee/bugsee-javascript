# @bugsee/webview

The JavaScript side of Bugsee for web content embedded in native app WebViews. It captures console output, network traffic, errors and user input inside the page and streams them across the WebView boundary to the Bugsee native SDK that hosts the WebView.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

This is an internal building block of the Bugsee SDK, not intended to be installed directly in your web app. The native Bugsee SDK for the host app ships this code and injects it into your WebViews for you, and the native side owns the session, the buffer and the upload. If you are building a normal website or web app, install `@bugsee/bugsee` instead.

What it contains:

- `launch(appToken, options)`, which opens a handshake with the native host and streams capture entries to it. It builds on `@bugsee/browser` capture and replaces the local store and upload pipeline with the host bridge.
- The bridge protocol and its JSON schema (`bridge-protocol.schema.json`, published with the package).
- Masking of secure areas of the page, which the native side applies to its own screen capture.

## Shipped files (what a host embeds and verifies)

Import them through the package `exports`, or read them from `dist/` of the tarball:

| Subpath | File | Inject into |
|---|---|---|
| `@bugsee/webview/iife` | `dist/bugsee-webview.iife.js` (global `BugseeWebView`) | the TOP frame, at document start |
| `@bugsee/webview/frame-iife` | `dist/bugsee-webview-frame.iife.js` (global `BugseeWebViewFrame`) | every OTHER frame, at document start |
| `@bugsee/webview/iife.sha256`, `@bugsee/webview/frame-iife.sha256` | `<file>.sha256` (`sha256sum` format: `shasum -a 256 -c` verifies it from `dist/`) | build-time verification |
| `@bugsee/webview/manifest.json` | `dist/manifest.json`: `{version, protocol, sizeRaw, sizeGzip, engineFloor, files}` | build-time verification and the size per release |
| `@bugsee/webview/bridge-protocol.schema.json` | the wire schema | native receiver tests |

`manifest.json` carries the version, the bridge `protocol` number (`b` on every message), the full script's `sizeRaw` / `sizeGzip` (top level), and `files.iife` / `files.frame` with each script's own size and `sha256`. `engineFloor` is `{chromium, webkit}`: the engine floor below. A host build compares the checksum of the script it embeds with `files.<name>.sha256` and fails on a mismatch.

**The sub-frame script.** Masking has to run in every frame (an ad, an OAuth or payment frame holds secure fields too), but the full bundle is the whole SDK. `bugsee-webview-frame.iife.js` is the masking only: the same composer, source and shadow-root tracker the full bundle runs in a sub-frame (the code is shared, not copied), in a file with no client, bridge or capture (about 10 KB, a twenty-seventh of the full bundle). Inject the full bundle into the top frame and this script into the others, then call `BugseeWebViewFrame.launch({ onError })` once per frame. It opens no handshake and takes no control (a sub-frame never receives control); it posts its secure rects to its parent frame, which the top frame composes into its `secure` message. Called in the top frame by mistake it masks nothing (`launch()` returns `{ active: false }`; the full bundle masks there); evaluating it only starts observing `attachShadow`. A page cannot give it a window or document of its own: only `onError` is read from its options. A host that still injects the full bundle into every frame keeps working: its sub-frame path is unchanged. Injecting BOTH scripts into one frame is not needed (the full bundle already masks a sub-frame it is injected into) and is not recommended, but is safe: the two share one `attachShadow` wrapper chain, and the frame composes the same rects twice at worst. A repeat `BugseeWebViewFrame.launch()` is ignored and reported, and its handle cannot stop the masking; only the first caller's handle can.

**Size per release.** `pnpm --filter @bugsee/webview build` prints the full and sub-frame sizes, writes the manifest, and `pnpm --filter @bugsee/webview size:report` prints where the bytes of each script come from, per package and per module. Release notes quote the manifest. The bundle guard (`packages/instrumentation-tests/test/webview-bundle.e2e.ts`) holds the budgets; wire changes per release are listed in [WIRE-CHANGELOG.md](./WIRE-CHANGELOG.md).

**What the full bundle leaves out.** It does not carry the shared-core code the WebView never takes a path into: the zip assemblers (and fflate), the chunk capture store behind the default stores, and bundle recovery. Reports cross to native as messages and nothing is persisted here. Those modules are swapped for stubs that throw a distinctive error if ever reached, in the IIFE build only (`build/lean-core-plugin.ts`); the `webview-shipped-boot` e2e boots the shipped artifact and fails if one is. Measurements: `docs/research/webview-bundle-size.md`.

## Engine floor

Both scripts are built to parse and run on **iOS 15.0 / WebKit 15.0** and **Chromium 91** (Android System WebView 91, May 2021) and everything newer. The iOS system WebView carries the OS's WebKit, so the iOS version is the WebKit version. The floor is declared once (`build/engine-floor.ts`) and read by the build target, `manifest.json` (`engineFloor`), the checks below and this section.

- **Why not lower.** Chromium 91 is the oldest Chromium esbuild accepts without rewriting `?.` into a ternary chain (it works around a V8 optional-chaining bug before 91), which costs +9.4 KB raw / +2.2 KB gzip on this bundle. Android System WebView updates through Google Play, so a device older than 91 has not been updated for years.
- **Syntax.** No regex lookbehind (WebKit has none before 16.4, and a script that fails to parse captures and masks nothing): the seven address / URL / surrogate rules that had one are written without it and are tested against the lookbehind originals on generated input. No class static blocks and no `v`-flag regexes (the `d` flag is inside the floor).
- **Builtins newer than the floor** (`Array.prototype.at`, `Object.hasOwn`, `structuredClone`, `findLast`, `toSorted`, `crypto.randomUUID`, ...) are not called unguarded: the SDK's `Object.hasOwn` alias falls back to the spec definition, and `randomUUID` is called only inside the branch of a positive probe of the same object (`if (c?.randomUUID)`, `typeof c.randomUUID === "function"`, `c && c.randomUUID && ...`).
- **How it is checked.** `pnpm --filter @bugsee/webview build` runs `scan-floor` over both shipped scripts and fails on a lookbehind (in a regex literal, a string or a template literal; a pattern assembled at run time is not seen), a regex flag or static block beyond the floor, a script that does not parse as ES2022, or an unguarded post-floor builtin. The scan is deliberately strict about guards: an early-return guard (`if (!c?.randomUUID) return …`), an optional call (`c.randomUUID?.()`) or a `typeof structuredClone` probe is reported (rewrite it as a positive probe, or extend the scan). The scan reads names, so a builtin reached through a computed or aliased name (`const f = a.findLast`) can slip past it, and `at` / `any` / `timeout` count only when called (`{ at: t }` is a plain object in this bundle). The shipped-boot e2e boots both scripts a second time in a realm from which the post-floor builtins in `webview-shipped.ts` (`POST_FLOOR_BUILTINS`) are removed (arrays that jsdom builds in Node's own realm, such as mutation records, still have `.at`, so that boot is a second net, not a proof). What is NOT proven: a real iOS 15 WebKit or Chromium 91 (CI has current engines only); a builtin newer than the floor that is not in the scan's list is caught only if the boot reaches it. A builtin found in the field is added to `BUILTINS_AFTER_FLOOR` (the scan) and `POST_FLOOR_BUILTINS` (the boot). One known degradation: on Chromium 91-92 `Error` has no `cause`, so the `cause` of an SDK-internal error is dropped (nothing else changes).

## Capture switches (one per source)

Pass these to `BugseeWebView.launch(token, options)` (the host's bootstrap). Each is a plain boolean, every one is on by default, and a host maps its own per-source setting onto it. The WebView reads the option NAMES below; the canonical `com.bugsee.option.*` keys are what the effective options report carries, they are not accepted as launch input here.

| Source | Launch option | Canonical key | FileTypes it controls |
|---|---|---|---|
| network | `captureNetwork` | `com.bugsee.option.capture.network` | `network` (fetch, XHR, sendBeacon, WebSocket, SSE, WebTransport). `detectHttpErrors` (default off) is a separate option that listens to the same feed: with it on, switching `captureNetwork` off at runtime stops the `network` rows but not the 5xx `error` reports or the hooks they need |
| WebSocket | `captureWebSocket` | none: a launch option of this SDK, not a native key | the WebSocket part of `network`; a leaf UNDER `captureNetwork` (no effect while it is off). `false` turns it off, and so does any non-boolean value (reported through `onError`, like every capture switch); the page's `WebSocket` is then never wrapped |
| logs | `captureLogs` (+ `captureLogsLevel`) | `com.bugsee.option.capture.logs` | `log` for the page's console output. The application's own `client.log()` is not gated by `captureLogs` (only by `captureLogsLevel`) and still streams |
| breadcrumbs | `captureBreadcrumbs` | `com.bugsee.option.capture.breadcrumbs` | `breadcrumbs` (the application's own `addBreadcrumb` calls and the SDK's `ui.*` trail). Default **true** (mobile hosts default to false): a host passes it explicitly |
| errors | `detectCrashes` | `com.bugsee.option.detect.crash` | the page's uncaught-error detectors (window `error`, `unhandledrejection`), so the `crash` entries they stream. It does NOT suppress an explicit `logException()`, which still streams its `crash` entry; every other report the SDK files (an HTTP 5xx under `detectHttpErrors`, an `upload()` bug report) also crosses as a `crash` entry, whatever this switch says. A host ANDs its global crash-detection option with the WebView's errors option into this one switch. An invalid value (not a boolean) keeps detection ON and is reported (`'false'` does NOT turn it off): pass a real boolean |
| system traces | `captureSystemTraces` | `com.bugsee.option.capture.system-traces` | `traces.system` |
| system events | `captureSystemEvents` | `com.bugsee.option.capture.system-events` | `events.system` |
| view hierarchy | not supported | | The WebView streams no `viewtree`. A host leaves its view-hierarchy option inert for a WebView |

### Switching a source at runtime (`control.config.capture`)

A host changes these switches after the page has loaded (an option changed, a per-WebView override set by a wrapper) by sending a `control` message whose `config` carries a `capture` map, keyed by the launch option names:

```json
{"b":1,"k":"control","tok":"<controlNonce>","config":{"capture":{"captureLogs":false,"captureWebSocket":false}}}
```

- **Keys:** `captureNetwork`, `captureWebSocket`, `captureLogs`, `captureBreadcrumbs`, `captureSystemTraces`, `captureSystemEvents`, `detectCrashes`. Values are booleans. The schema (`bridge-protocol.schema.json`) accepts exactly these.
- **Effective value = launch value AND control value.** Every control value is true until the host sends one. A source launched OFF is never started, so no message turns it on; a source launched ON runs only while its control value is true. Turning it back on resumes it, with the options it was launched with.
- **From the next entry.** A source that goes off records nothing from then on (the console provider, not the application's own `client.log()`, which is not gated by `captureLogs`). Requests are recorded per stage, so around an off / on cycle a request can leave a lone `before` row (it finished while the source was off). A wrapper the bundle left installed (see below) is inert while the source is off: it records neither stage.
- **A page library that wrapped over the bundle is left alone.** Releasing a hook (`fetch`, `XMLHttpRequest` open / send / setRequestHeader, `sendBeacon`, `WebSocket`, `EventSource`, `WebTransport`, each console method) puts back the original ONLY when the bundle's own wrapper is still the installed one. If a page library wrapped the same global AFTER the bundle did, the release leaves the page's wrapper in place and keeps the bundle's wrapper underneath it as an inert pass-through (it formats, captures and decorates nothing). Turning the source back on re-adopts that wrapper instead of wrapping the page's wrapper again, so a call is captured once, never twice; a switch-off after the page removed its own wrapper restores the original as usual. Consequence: while the source is off, the hook chain is not the original, but no data is recorded and no request is altered. The same holds at the end of a session (`stop()`): the page library keeps working, and the bundle's inert wrapper stays in its chain. If the page replaced the hook with an unrelated function that does not call the bundle's wrapper (or swapped `console` for another object), that source records nothing until the hook is the bundle's wrapper or the original again.
- **Partial maps are fine.** A key not sent keeps its value. Several messages compose. A key the SDK does not know is ignored (a newer host may send more); a `capture` that is not an object is ignored whole. A value that is not a boolean turns that source OFF and is reported once per source through `onError`. This is stricter than the launch option for `detectCrashes`, where an invalid value keeps detection ON.
- **Per-WebView values travel only over `control`.** Several WebViews can share one injected bootstrap script (iOS does when WebViews share a `WKUserContentController`); each is sent its own map. A shared bootstrap carries ONE set of launch values, and because the result is an AND, it must carry the most permissive value any WebView that shares it needs. Control values start ALL ON on every page load and every launch, until the host's reply arrives: send the full map in every handshake reply (and again whenever it changes), and decide natively what to do with entries that arrive before the reply (send `pause` first, or drop them). `pause` drops the capture stream only: a page error still crosses as a `crash` entry while paused (the incident is always streamed), so drop those natively before the reply if they must not be kept.
- **The effective-options view of a report** (`getLaunchOptions`) shows the LAUNCH values; a runtime switch is not reflected in it.
- **Authenticated like every control message.** With the native-minted `controlNonce`, an untokened message is rejected whole and switches nothing.
- **Masking is out of reach.** `secure` and `snapshot()` have no key; no message, however authenticated, switches masking off (unknown keys, `obscuring` among them, are ignored).
- **Stopped is stopped.** A source switched on after the client was stopped does not come back.
- **Not switchable at runtime:** `input`, `events.user`, `traces.user` (see below), and the launch-only options (`captureLogsLevel`, `captureNetworkBodies`, the filters).
- `config.enabledTypes` is RESERVED: the schema accepts it and the SDK ignores it. Use `capture`.

Notes for the host's mapping. (1) The launch options are read once, at launch; runtime changes go through the map above. (2) The hello `caps` list does not follow these switches (it is fixed, apart from `obscuring`), and native decides nothing from it. (3) `traces.user` (the application's own `client.trace()`) streams although it is not declared in `caps`.

FileTypes with no switch: `input` (the pointer / key interactions; `captureInteractions` is not a WebView option, so passing it does nothing), `events.user` and `traces.user` (the application's own `client.event()` / `client.trace()` data: the SDK never writes them), and masking (the `secure` message is not a FileType: it can never be switched off, by an option or by `control`).

## Bootstrap contract (what a host passes, expects and sends)

**1. Inject** `dist/bugsee-webview.iife.js` into the top frame at document start and `dist/bugsee-webview-frame.iife.js` into every sub-frame (the full bundle in a sub-frame is unnecessary: the small script only takes part in masking; call `BugseeWebViewFrame.launch({ onError })` once there). Verify both against `dist/manifest.json` (sizes, checksums, protocol number, engine floor).

**2. Call** `BugseeWebView.launch(appToken, options)` once per page. The options a host should pass:

| Option | Mobile default | Why |
|---|---|---|
| `transport` | `'android'` (a `@JavascriptInterface` host) or `'webkit'` (a `WKScriptMessageHandler` host) | MUST be declared: each native leaves the other interface name vacant and page-writable, so omitting it makes the SDK probe |
| `controlNonce` | a secret minted by native, fresh per WebView where the host can inject per WebView (a shared bootstrap shares it) | authenticates every `control` message; without it the channel falls back to the weaker JS-minted token |
| `captureNonce` | a second secret minted by native, the same way | stamped on every outgoing message; native drops what does not carry it |
| `captureNetwork`, `captureWebSocket`, `captureLogs`, `captureBreadcrumbs`, `captureSystemTraces`, `captureSystemEvents`, `detectCrashes` | the host's per-source effective values (breadcrumbs: pass it explicitly, the SDK default is true, mobile defaults to false) | the table above; each is later changeable over `control.config.capture` |
| `reportTrigger` | `false` | whether a page error may OPEN a native report; native may flip it in the handshake reply. The error always streams as a `crash` entry |
| `onError` | optional | invalid options and rejected control messages are reported here |

**3. Expect** a `hello` message first (`sdk`, `caps`, `session`), then `entry` messages, `report` triggers, `secure` (masking areas), `blackout` and a final `bye`. The shapes are in `bridge-protocol.schema.json`.

**4. Reply** to the handshake by calling `__bugsee_bridge.control(raw)` once, where `raw` is the JSON TEXT of one `control` message (a JavaScript object is not parsed and the message is silently ignored), for example `__bugsee_bridge.control(JSON.stringify({ b: 1, k: 'control', tok: controlNonce, session: nativeSessionId, config: { reportTrigger: false } }))`. The message carries `b`, `k:"control"`, `tok`, optionally `session`, `config`; `accept` is in the schema but the SDK does not read it). The FIRST message that carries `session` or `config` is treated as the handshake reply, so make it complete (`blackout` included): a capture-only `config` sent first, while a blackout announcement is pending, makes the SDK report that native has not declared blackout support. `config` may carry `reportTrigger`, `blackout` (native applies `blackout` messages to its own video), `hostOwnedTraces` (the system trace names native writes itself, which the WebView then does not), and `capture` (above). Send further `control` messages with a `config` whenever a setting changes.

**5. Commands** are `control` messages with `command`: `pause` / `resume` (drop / resume the capture stream; masking is never paused), `flush`, `snapshot` (re-push the masked areas, when the SDK's masking probe passed; they can also be PULLED synchronously with `__bugsee_bridge.snapshot()`), and `stop` (end the session; the SDK posts `bye`). Unknown commands are ignored.

Every `control` message carries `tok` = the `controlNonce` the host injected (a host that injects none gets the weaker JS-minted token in `hello.tok`: inject one). Host-facing wire changes per release are in `WIRE-CHANGELOG.md`.

## Resource timing rows: not supported

The older injected script reported non-intercepted sub-resources (scripts, styles, images) from `PerformanceObserver('resource')` as network rows. This bundle does NOT: `network` carries what the SDK intercepts (fetch, XHR, sendBeacon, WebSocket, SSE, WebTransport), not what the browser loads by itself. There is no option for it. A host that needs those rows takes them from its native sub-resource hook (`WebViewClient.shouldInterceptRequest` on Android; on iOS `WKURLSchemeHandler` covers custom schemes only and cannot be registered for `https`, so HTTPS sub-resources need another iOS mechanism, such as the host's own network stack for the requests it makes). Reasons: the entries would carry URLs and timings but no headers, bodies or status, so they fit neither the `network` schema nor its redaction; and the SDK already pays a size and CPU cost on every navigation in every injected frame.

## Masking (what the bundle masks, and how the host reads it)

The bundle is the complete in-WebView mask source: it streams the rects of secure fields and `.bugsee-hide` elements and the native host paints over them in its frames. The host pulls them with `__bugsee_bridge.snapshot()` (document-absolute CSS px) and is told to pull again by every `secure` message.

- **What is masked.** Secure inputs (the shared `@bugsee/core` rule: password, card `autocomplete`, one-time code, `tel`, and so on, minus `.bugsee-show`) and every `.bugsee-hide` element, in the document and inside every open or closed shadow root, nested ones included. `type` is `text` for a secure input and for a `.bugsee-hide` `input` / `textarea` / `select`, `hidden` for any other `.bugsee-hide` element.
- **Closed shadow roots** are reachable only from the `attachShadow` call that made them, so the bundle wraps `Element.prototype.attachShadow` when it is evaluated (observation only: it returns exactly what the original returns, with the same `this`, arguments and property descriptor). A page that replaces `attachShadow` later is re-wrapped over its function on the next read (so `Element.prototype.attachShadow === theirFunction` is false from then on). What a page can see: the wrapper is a Proxy, so `Function.prototype.toString` of it reads `function () { [native code] }` whatever the original's text was. Not observable, by design of the platform: every closed root while the page defines `attachShadow` as a getter (reported through `onError` once per getter, and not at all when the getter hands out our own wrapper; it is re-checked on every read, so a lazy polyfill that later turns it into a function is wrapped from then on), a closed root made by declarative shadow DOM (`<template shadowrootmode="closed">`), and a closed root created through a page's own replacement of `attachShadow` in the gap before that recompute. Open roots are found either way: by a scan at start, over every added subtree, and again on the slow triggers (resize, fonts, the poll). Inject at document start.
- **Freshness.** Rects are recomputed on DOM mutations (document and every shadow root; a mutation that moved nothing posts nothing), scroll (including a scroller inside a shadow tree), resize, orientation, load, focus and blur, and on layout-only changes that fire no mutation: a ResizeObserver on `<html>` and `<body>`, `document.fonts` (`ready`, `loadingdone`), CSS transitions and animations (sampled every 100 ms while one runs, at most 5 s past the last start, plus one settled sample at the end), and, where ResizeObserver is missing, a 1 s poll. These triggers are coalesced to one recompute per 100 ms and post only when the set changed.
- **Secure-field focus.** The `text` area of the secure field that is the focused element of its document carries `focused: true` (it does not clear on a window or WebView blur, nor when the back button hides the keyboard without blurring the field, so it can read true with no keyboard up; that over-masks, never under-masks) (absent otherwise). Hosts that hide the soft keyboard in recorded frames read it from `snapshot()` or from the `secure` message that every focus or blur re-posts. It is part of the area, not a separate message, so it composes across sub-frames with the rects and is never ordered against them.
- **Masking cannot be switched off from the page or the wire.** No `control` message carries a masking switch (the `capture` map names the seven capture sources only, and unknown `config` keys are ignored; with the native-minted `controlNonce` an unauthenticated message is rejected whole, and a host that injects no nonce falls back to the weaker token scheme, so inject one); `pause` pauses the capture stream, never masking. The one native-driven end is native's own authenticated `stop`, which ends the whole session. There is no host switch either: the retired `captureObscuring` launch option is `@deprecated`, accepted for compatibility and ignored (masking stays on whatever its value), and reported once through `onError`.

## Flood control (`limitDetectedReports`)

Detected reports are the ones the SDK detects itself in the page: uncaught errors, unhandled rejections and HTTP errors (with `detectHttpErrors`). Detected reports are flood-controlled by default; your own `logException`, a bug report and `upload()` never are (the errors a framework adapter or a server adapter reports for you, an error hook or a request error, are detected reports and are limited). With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet for the window `error` of the same object (one incident); the first report that ends a Node process is still filed. At most 5 reports of one signature (same report type, exception name, reason and first application frame, through the cause chain) in any 10 minutes, and at most 100 detected reports in any hour (both sliding windows). A budget is spent only by a report that is really sent (one your `before` handler vetoes costs nothing). Drops are counted: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description. The WebView SDK has no `relaunch()`: the budgets belong to one page load, so a navigation or a reload of the page in the WebView starts them over. Flood control bounds what one page load sends, not how many issues reports make: the same error in many page loads is kept to one issue by its stable grouping location (no per-load query, fragment or blob id in a frame's file), not by these budgets. An invalid value keeps flood control on and is reported through `onError`; an invalid field keeps that field's default.

```ts
launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/webview
- Bugsee: https://bugsee.com

## The `url` trace

The WebView writes the embedded page's sanitized address as the `url` trace, exactly as `@bugsee/browser` does (see its README): on by default, `captureUrl: false` turns it off, `urlSanitizer` is your own hook run after the default. The sanitizer rules, limits and the hook contract are the browser package's (see its README).

## License

MIT. See the LICENSE file.
