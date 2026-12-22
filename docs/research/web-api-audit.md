# MDN Web API audit — what the browser SDK can still use (2026-12-20)

Audit of every API family on <https://developer.mozilla.org/en-US/docs/Web/API> (149 entries) against what the
SDK already collects, to find what is still worth using for data and state collection.

**Builds on `docs/research/capture-apis/` (Sept 2026).** That study's verdicts stand unless this file says they have
changed. The main reason they change here is browser compatibility that shifted in the last three months.

## Status (2026-12-22)

This is a point-in-time audit, written against `main` on 2026-12-20. The tiers below were the plan at that time. Every
item was filed as an issue (#492–#522, tracked in #523), and all but two are now built. Descriptions of what the SDK
"does not capture today" refer to the code at the time of the audit.

| Item | Issue | PR |
|---|---|---|
| A1 | #493 | #530 |
| A2 | #494 | #526 |
| A3 | #492 | #527 |
| A4 | #495, #496 | #528, #540 |
| A5 | #497 | #524 |
| A6 | #498 | #525 |
| A7 | #499 | #533 |
| A8 | #500 | #536 |
| A9 | #501 | #532 |
| A10 | #502 | #570 |
| A11 | #503 | #529 |
| A12 | #504 | #531 |
| A13 | #505 | #534 |
| B1 | #506 | #549 |
| B2 | #507 | open: needs bugsee-appserver#415 |
| B3 | #508 | #550 |
| B4 | #509 | #538 |
| B5 | #510 | #547 |
| B6 | #511 | #560 |
| B7 | #512 | #584 |
| B8 | #513 | #541 |
| B9 | #514 | #585 |
| B10 | #515 | #594 |
| B11 | #516 | #562 |
| B12 | #517 | #556 |
| C1 | — | #479, #489 (before the audit) |
| C2 | #518 | open: needs bugsee-appserver#416 |
| C3 | #519 | #588 |
| C4 | #520 | #561 |
| C5 | #521 | #591 |
| C6 | #522 | #548 |

## Method

- **API list**: the 149 entries in MDN's "Specifications" index, fetched 2026-12-20.
- **Support data**: `@mdn/browser-compat-data` **8.1.14 (2026-12-17)**, the dataset behind MDN's compat tables, queried
  locally. Versions below are first-shipping versions in the form `Chrome / Firefox / Safari`. `no` = not shipped.
- **What the SDK already does**: searched `packages/*/src` (no tests, no build output), then read the relevant
  producers (`browser/src/system-events.ts`, `trace-producers.ts`, `environment-extras.ts`, `trackers/src/browser/*`,
  `performance/src/web-vitals/*`, `detection-providers.ts`).
- Each "not built" claim below was checked by searching for the API name and found absent from `src`.

## What changed since the September study

| Change (BCD 8.1.14) | Effect |
|---|---|
| **`ReportingObserver` in all four engines** (Firefox 149, Safari 16.4; CSP report bodies Safari 18.4) | It was not part of the September tiers. It is now a cross-browser source (see A1). |
| **Navigation API is Baseline**: Firefox 147, Safari 26.2 | `navigateerror` and `NavigationActivation` now reach every user (A8). |
| **Event Timing `processingStart` and LCP `.element` in Safari 26.2** | The INP split and LCP attribution (T1 in September) now work in all four engines. |
| **`window.crashReport` / `CrashReportContext` shipped in Chrome 145** | September listed the crash report as T2 with an unknown ship version. It is now real (B2). |
| **Soft navigations (`PerformanceSoftNavigation`) shipped in Chrome 151** | September rejected it in T4 as origin-trial only. That reason no longer holds (B5). |
| `deliveryType` in all engines (Firefox 158, Safari 26.4); `finalResponseHeadersStart` and `firstInterimResponseStart` in all engines (Safari 26.4) | The "free fields on resource spans" item (T3) has grown and is now cross-browser (A4). |
| `CookieStore` in all engines (Firefox 140, Safari 18.4) | Cookie-change observation is now possible everywhere (B11). |
| `URLPattern` in all engines (Firefox 142, Safari 26) | Usable inside the SDK for route templating (C4). |

## Already used by the SDK (no work needed)

Page Visibility, Page Lifecycle (`freeze`/`resume`, `pagehide`), History, and Navigation (`navigate` for SPA route
detection). Network capture covers Fetch, XMLHttpRequest, WebSockets, server-sent events, WebTransport and Beacon.
Storage covers Web Storage, IndexedDB, Storage (`estimate`, `persisted`, quota), Cookie Store (device ID) and Web Locks
(multi-tab coexistence). The SDK also uses Broadcast Channel and Channel Messaging, Web Crypto, Encoding, Streams,
Console, Network Information, Battery Status, Device Memory, Idle Detection, User-Agent Client Hints, Permissions
(queried, never prompting), Screen Orientation, CSSOM View (`visualViewport`, `devicePixelRatio`) and `matchMedia`
(color scheme, display mode).

Performance APIs in use: `navigation`, `resource`, `paint`, `largest-contentful-paint`, `layout-shift`, `event`,
`first-input` and `longtask` entries, plus `performance.memory` and `interactionCount`. Workers: Web Workers and the
`webworker` package. Input: Pointer, Touch, UI Events and Keyboard. Visual capture: Canvas (replay-canvas), Media
Recording (Electron video) and DOM / Mutation Observer (replay, WebView obscuring). WebGPU is used for adapter info in
the environment. Timezone, language and private-mode hints are captured too.

## The list — what we can use

Tiers: **A** = cross-browser, passive and cheap, build next. **B** = high value but Chromium-only, opt-in, or needing
backend or customer setup. **C** = for the SDK's own machinery, not data collection.

Every new `events.system`/`traces.system` name follows the existing rule: spec first, then `pnpm spec:refresh`, then
register in `system-names.ts`.

### Tier A — build next

| # | API | Support | What it gives | Where it goes | Cost / privacy |
|---|---|---|---|---|---|
| A1 | **Reporting API `ReportingObserver`** (`deprecation`, `intervention`, `csp-violation`; `buffered: true` catches reports from before `launch()`) | 69 / 149 / 16.4 (which report types exist varies by engine) | The browser's own warnings: "you called a deprecated API that stops working in M…", "the browser blocked or slowed your code" (intervention), and CSP violations. Each report has `sourceFile`/`lineNumber`. | New breadcrumb kind, or `events.system` (`browser_deprecation`, `browser_intervention`). | One observer; fires rarely. URLs go through `sanitizeUrl`. |
| A2 | **`securitypolicyviolation` event** (on `document`) | 41 / 63 / 10 | `blockedURI`, `effectiveDirective`, `disposition`, `sourceFile:line`, `sample` (first 40 characters). Trusted Types violations also arrive here. | Breadcrumb ("a script from x.example was blocked by CSP"). Dedupe against A1, because Chromium delivers both. | **Drop `sample` by default**: it can contain the inline script or the value that was injected. Was T1 in September and is still not built. |
| A3 | **Resource-load failures**: a capture-phase `error` listener on `window` for `<img>`, `<script>`, `<link rel=stylesheet>`, `<video>`/`<audio>`/`<source>`, plus `MediaError.code`/`.message`; status from `PerformanceResourceTiming.responseStatus` | Event: all engines. `responseStatus`: 109 / 129 / **no** | A broken image, a missing CSS file, a 404 on a third-party script, an unsupported media codec. **Not captured at the time of the audit**: the window `error` listener in `detection-providers.ts` was registered without `capture`, and element errors do not bubble. | `network` entry (failed) or breadcrumb. The resource URL plus `MediaError.code`. | One listener. URLs go through `sanitizeUrl`. Throttle per URL, because a broken image in a list fires N times. |
| A4 | **Resource Timing fields we already have but do not read**: `serverTiming`, `nextHopProtocol`, `deliveryType`, `finalResponseHeadersStart`, `firstInterimResponseStart` (103 Early Hints), `renderBlockingStatus`, `contentEncoding` | `serverTiming` all engines (TAO needed cross-origin). The others vary by engine (see the BCD row in "What changed since the September study"). | **`serverTiming`**: the backend span ID returned cross-origin, which closes the BE→FE trace link. At the time of the audit, `http-spans.ts` still called this "the deferred passive path". The rest: cache hit, protocol downgrade, early hints, whether a resource blocked rendering. | Existing `http.client` / `resource.*` span attributes. | Zero new observers; field reads on entries already iterated. |
| A5 | **INP split** (`PerformanceEventTiming.processingStart`/`processingEnd`) | 76 / 89 / 26.2 | Splits each slow interaction into input delay, handler time and presentation delay. That answers "was the main thread busy, or was my handler slow?" | Existing INP / `interact` data. | Two field reads. T1 in September; now cross-browser. |
| A6 | **LCP element and CLS source attribution** (`LargestContentfulPaint.element`/`.url`/`.size`, `LayoutShift.sources[].node`) | LCP 77 / 122 / 26.2. CLS sources Chromium only. | Which element was the LCP and which nodes shifted. That turns a number into something a developer can fix. | Existing `web_vital.*`, through the masked `describeTarget`. | The entries are already kept; nothing reads these fields. |
| A7 | **`rejectionhandled`** | 49 / 69 / 11 | A rejection we already reported as unhandled was caught later. | Mark or retract the earlier crash entry (less noise). | Negligible. |
| A8 | **Navigation API `navigateerror`** + `navigation.activation` (`entry`/`from`/`navigationType`) | 102 / 147 / 26.2 | A failed SPA navigation, with its `error`, for apps that route through `intercept()`. Also the load type (`reload`, `traverse`, `push`), so "user hit reload after the error" becomes visible. | Breadcrumb; error context for the failure. | `navigation-source.ts` already listens on `navigation`. |
| A9 | **Page restore and discard facts**: `pageshow.persisted` (bfcache restore), `document.wasDiscarded`, `notRestoredReasons` (Chromium) | `persisted` everywhere. The others Chromium only. | "The page came back from bfcache" (a JS state mismatch is a common bug source). "The tab was discarded and reloaded" (lost in-memory state). Why bfcache was denied. | `events.system` (new names: `page_restored`, `page_discarded`). | Negligible. Today `wasDiscarded` and `pageshow` only feed web-vitals. |
| A10 | **Graphics context loss**: `webglcontextlost`/`restored` and 2D `contextlost` (capture-phase listener); `GPUDevice.lost` plus `uncapturederror` (wrap `requestDevice`) | WebGL everywhere. 2D 99 / 125 / no. WebGPU 113+ / 141 (partial) / 26. | The "canvas went black" class of bugs (GPU reset, driver crash, memory pressure), with the reason (`destroyed`/`unknown`) and the WebGPU validation message. | `events.system` and/or a non-fatal error report. | A listener plus a one-time wrap. No pixels. |
| A11 | **Form and UI state events**: capture-phase `invalid` (constraint validation failed), `<dialog>` `close`/`cancel`, popover `toggle` | `invalid` everywhere. Dialog 37 / 98 / 15.4. Popover 114 / 125 / 17. | "The user hit submit and a required field failed validation". "The modal was dismissed with Esc". Both are useful in repro steps. | `ui.*` breadcrumbs (`ui-breadcrumb-source.ts`). | Field **identity** only, through `describeTarget` and `isSensitiveInput`. Never the value or `validationMessage` (it can echo the input). |
| A12 | **User Timing**: observe the app's own `mark`/`measure` entries | All engines | Teams instrument with `performance.measure()` already; those spans appear in the trace for free. | `@bugsee/performance` spans (opt-out). | Skip the SDK's own marks. Do **not** upload `detail` by default (arbitrary app data). |
| A13 | **`FontFaceSet` `loadingerror`** (`document.fonts`) | 35 / 41 / 10 (partial) | Web fonts that failed to load, a classic CORS-on-CDN mistake. | Breadcrumb / failed `network` entry. | Negligible. |

### Tier B — valuable, but Chromium-only, opt-in or needing setup

| # | API | Support | What it gives | Where it goes | Caveat |
|---|---|---|---|---|---|
| B1 | **Long Animation Frames** (`long-animation-frame`, `PerformanceScriptTiming`) | 123 / no / no | For each janky frame: the script `sourceURL`, `sourceFunctionName`, `invoker`, `blockingDuration`, forced-layout time. The browser counterpart of ANR blame. | Attached to the `ui.long-task` span; context for UI-freeze reports. | Chromium-only. Reveals bundle structure, not end-user data. |
| B2 | **Crash Reporting API** (`window.crashReport` / `CrashReportContext.set`) | 145 / no / no | Context (session ID, last route) that the browser attaches to a tab-crash report (`oom`, `unresponsive`), **delivered after the page's JS is dead**. The browser counterpart of the Electron minidump correlation. | New collector endpoint plus `Reporting-Endpoints` header guidance. Joins the dead session server-side. | Needs a backend ingestion route and customer header setup. The only way to see browser OOM crashes. |
| B3 | **JS Self-Profiling** (`new Profiler({sampleInterval, maxBufferSize})`) | 94 / no / no | Sampled JS stacks in production: the same `profile.json` the Node rolling profiler gives. | Existing `profile` FileType. | Needs a `Document-Policy: js-profiling` response header. Opt-in. Some sampling overhead. |
| B4 | **Compute Pressure** (`PressureObserver`, `cpu`) | 125 desktop / no / no | `nominal`/`fair`/`serious`/`critical` CPU and thermal pressure. | **Existing** `thermal_state` / `cpu_speed_limit` trace names (Electron already emits them), so no new wire name. | Chromium desktop only. Bucketed values, low privacy risk. |
| B5 | **Soft navigations** (`soft-navigation` entries, per-route LCP/INP) | 151 / no / no | The browser's own SPA navigation detection, with per-navigation paint timing. | Validation and enrichment for `navigation-source.ts` transactions. | Experimental in BCD. Keep our own detection as the primary source. |
| B6 | **Navigation `confidence`** (`PerformanceNavigationTiming.confidence`) | 145 / no / no | Chrome's flag that a page-load's timings are unreliable (cold start, contention). | Attribute on the page-load transaction, to filter outliers. | Chromium-only. |
| B7 | **Service Worker lifecycle**: `controllerchange`, `updatefound`, `statechange` (`redundant`), plus `messageerror` on window, `ServiceWorkerContainer` and `Worker` | All engines (`Worker.messageerror` not in Chrome) | "A new SW took control mid-session" explains stale-asset and chunk-404 bugs. `messageerror` = a `postMessage` payload failed to deserialize. | `events.system` (`sw_controller_changed`, `message_deserialize_failed`). | Negligible. |
| B8 | **Report-time snapshots**: `navigator.locks.query()` (held/pending locks), `navigator.userActivation` (`hasBeenActive`/`isActive`) | Locks 69 / 96 / 15.4. Activation 72 / 120 / 16.4. | Cross-tab lock deadlocks. Why autoplay, fullscreen, clipboard or popup failed with `NotAllowedError` (no user activation). | `ReportSnapshotSource` / crash context. | Lock names are app-defined, usually harmless. Async read at report time. |
| B9 | **Media playback health** (opt-in): `getVideoPlaybackQuality()` (dropped/total frames), `waiting`/`stalled` events, `MediaCapabilities.decodingInfo` | All engines | Stutter and buffering on media-heavy apps. | `traces.system` sample per active `<video>`; breadcrumbs. | Only useful for media apps; needs per-element discovery. |
| B10 | **WebRTC health** (opt-in): `connectionstatechange` (`failed`), `icecandidateerror`, periodic `getStats()` summary (RTT, packet loss, jitter) | All engines (`icecandidateerror` Firefox 150) | Why a call dropped. | Breadcrumbs plus traces, by wrapping `RTCPeerConnection` (already in the async-origin table). | ICE candidates contain **IP addresses**: never ship candidate strings. |
| B11 | **CookieStore `change`** (opt-in) | 87 / 140 / 18.4 | "The session cookie was deleted, so the user was logged out", with the cookie name only. | Breadcrumb. | **Names only, never values.** Opt-in, because cookie names can reveal the vendor stack. |
| B12 | **Minor UI state**: `fullscreenchange`, `beforeprint`/`afterprint`, PiP enter/leave, Wake Lock `release`, `screen.isExtended` (multi-monitor; Chromium, no permission) | Mostly all engines | Context for layout bugs ("happened while printing / in fullscreen / on the second monitor"). | `events.system` / `displays` trace. | Cheap; low priority. |

### Tier C — for the SDK's own machinery (not new data)

| # | API | Support | Use |
|---|---|---|---|
| C1 | **`CompressionStream('gzip')`** | 80 / 113 / 16.4 | **Done on `main`** (#479, #489): native gzip for `replay.bin` and the file stream encoder, with `fflate` as the fallback. |
| C2 | **`fetchLater()`** | 135 / no / no | Final flush on unload that survives tab close without `sendBeacon`'s 64 KB limit. Feature-detect and fall back to the current path. |
| C3 | **`scheduler.postTask` / `scheduler.yield`** | 94 / 142 / no | Run SDK work (snapshots, serialization) at `background` priority so it does not hurt the customer's INP. `yield` is already referenced in `async-origin.ts`. |
| C4 | **`URLPattern`** | 95 / 142 / 26 | Route templating for transaction names and URL allow/deny rules (with a fallback for older Safari). |
| C5 | **Storage Buckets** (`navigator.storageBuckets`) | 122 / no / no | A dedicated, separately-evicted IndexedDB bucket for the capture buffer, so the app's quota pressure cannot evict our crash-recovery data. |
| C6 | **Trusted Types compliance** (audit item) | 83 / 148 / 26 | Under `require-trusted-types-for 'script'` a page throws on `innerHTML` sinks. **Checked: no `innerHTML`/`insertAdjacentHTML` in `browser`, `replay` or `webview` `src`.** Kept that way by the lint rule from #522 (`scripts/lint/no-trusted-types-sinks.grit`, run by `pnpm lint`). |

## Not usable — grouped, with the reason

| Group | APIs | Why not |
|---|---|---|
| **Hardware / device access** (permission plus user gesture, picker UI) | Web Bluetooth, WebUSB, WebHID, Web Serial, Web NFC, Web MIDI, Gamepad, Geolocation, Device orientation, Sensor APIs, Media Capture (camera/mic), Screen Capture, MediaStream Image Capture, Contact Picker, EyeDropper, Local Font Access, Window Management (`getScreenDetails`), Idle Detection (already used, permission-gated) | An SDK must never trigger a permission prompt. Where the app already holds the permission, the data (location, camera) is PII with no debugging value. Gamepad input could feed `input` for games; not worth it now. |
| **Actions / output, not observation** | Badging, Vibration, Notifications, Push, Web Share, Clipboard (read), Fullscreen (request), Pointer Lock, Wake Lock (request), Picture-in-Picture / Document PiP, Presentation, Remote Playback, Payment Request / Payment Handler, Web Speech, Audio Output Devices, Audio Session, Media Session, Launch Handler, Window Controls Overlay, Invoker Commands, Popover (API) | They make the page do something; there is no state worth sampling beyond the events in A11 and B12. |
| **Identity / security** | Credential Management, WebAuthn, FedCM, WebOTP, Private State Tokens, Storage Access (beyond the existing read) | Authentication flows. Wrapping them to log failures risks touching credentials. Leave them to the app's own `client.log`. |
| **Privacy Sandbox / ads** | Topics, Attribution Reporting, Shared Storage (removed), Fenced Frames | Ad-tech plumbing. Reading Topics would be a privacy regression. |
| **On-device AI** | Prompt, Summarizer, Translator / Language Detector | Not observation APIs. |
| **Authoring / rendering primitives** | Canvas (used by replay-canvas), WebGL/WebGPU (only context loss, A10), WebCodecs, Web Audio (its `error` event is Chrome 128 only, B9 family), Web Animations, View Transitions, CSS Painting / Typed OM / Properties & Values / Font Loading (only `loadingerror`, A13) / Custom Highlight, Houdini, SVG, Geometry, WebVTT, Media Source, Encrypted Media Extensions, Insertable Streams, Ink, EditContext, HTML Sanitizer, Selection (content is user text), HTML Drag and Drop, Web Components, Viewport Segments, Device Posture, VirtualKeyboard (`geometrychange` fires only with `overlaysContent`; `visualViewport` already covers it), User Preferences (`navigator.preferences`, behind a flag), WebXR, WebVR (deprecated), Force Touch (non-standard) | Building blocks the app uses. They expose no runtime-health signal beyond the specific events already listed. |
| **Background / install APIs** | Background Fetch, Background Sync, Periodic Background Sync, Content Index, Speculation Rules (we read the result through `prerendering`/`activationStart`), Background Tasks (`requestIdleCallback`, already used) | They run in service-worker context. Failure capture there belongs to `@bugsee/webworker` SW support, not page capture. |
| **Generic infrastructure** | DOM, HTML DOM, CSSOM, URL, Encoding, Streams, File, File System, File and Directory Entries, Channel Messaging, Observable, Intersection Observer, Resize Observer, URL Fragment Text Directives | Utilities. Already used where needed (Resize Observer in detection providers, Streams in network bodies). Intersection Observer would help only a future "element visible" heuristic. |

## Suggested order (as planned on 2026-12-20; see Status for what was built)

1. **A3, A1, A2** (resource-load failures, Reporting API, CSP). These are whole classes of incident the SDK cannot see
   today, are cross-browser, and each needs one listener.
2. **A4–A7** (fields on entries we already observe: serverTiming, INP split, LCP/CLS attribution, rejectionhandled).
   Near-zero runtime cost; mostly wiring.
3. **A8–A13** (navigation errors, restore/discard, graphics context loss, form/UI state, User Timing, fonts).
4. **B2 and B3** need a product decision first: a backend crash-report endpoint and customer response headers.
   **B4** reuses existing wire names and is cheap.
5. **C1 and C3** whenever the browser bundle size or INP impact next comes up.
