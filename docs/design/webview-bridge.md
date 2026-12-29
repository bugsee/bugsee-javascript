# WebView bridge — advanced JS SDK ↔ native mobile SDK (Android-first) — design

**Status:** **BUILT (JS side) + on `main`** — slices 1–7 complete (skeleton, protocol, host bridge, capture-store
swap, control commands, obscuring D10 + sub-frame composition D9, redaction D3, IIFE build D7, conformance
harness). The **Android native receiver (slice 8)** is code-complete in the `android/sdk` repo; remaining
cross-repo work = publish `@bugsee/webview` to npm + bump `webview-version.txt`. Design captured 2026-06-30
(brainstormed + decision-locked). The protocol + architecture for
running the new `@bugsee/*` JavaScript SDK inside an embedded native WebView and streaming its capture up to the
hosting native Bugsee SDK (Android first; iOS / HarmonyOS / Cordova deferred). Replaces / supersedes the thin
`webview-inject-script` once the obscuring capability is ported (see D10). Android is the canonical reference
(the existing native bridge lives in `android/sdk` `com.bugsee.library.interception.webview`).

## 1. Context & goal

Mobile Bugsee SDKs (iOS/Android) embed web content in WebViews. Today a thin **inject script**
(`webview-inject-script` repo) captures a NARROW surface — network (fetch/xhr/ws/sse + resource timing) +
**secure-area view rects** (so native can mask sensitive fields in its rendered frames); console logs are
captured separately by native (`WebChromeClient`). It carries no JS errors-with-stacks and no performance data.
Its wire protocol (`{source, timestamp, sequence, data}`, sources `network`/`views`) has **no versioning and no
capability handshake**, and rides a transport cascade (Cordova → Android `@JavascriptInterface` `BugseeJsListener`
→ iOS WKScriptMessageHandler → MessageChannel `@@BGSMSG@@` → a 50-entry network-only fallback ring).

**Goal:** use the new, far richer JS SDK (`log, network, traces.*, events.*, viewtree, performance, profile,
crash` + redaction filters + cross-project `trace_id`) inside the WebView and report its data **upward** across
the WebView boundary, where the native SDK picks it up and merges it into its session/timeline and reports. This
doc defines: (a) the **versioned wire protocol** across the boundary, (b) **where it plugs into** the JS SDK, (c)
the **native-side receiver contract**, (d) the **control plane** (gating, config, lifecycle), and (e) an
**Android-first slice plan**.

## 2. Understanding summary

- A WebView is, to the SDK, a **browser environment whose output sink is the native host instead of the
  network**. So the work is a new platform package `@bugsee/webview` that reuses `@bugsee/browser`'s capture and
  **replaces the storage/export/upload tail with a bridge sink**.
- Data crosses as a **live stream of capture entries**; **native is the ring buffer + the bundler**. The JS side
  assembles no bundles, persists nothing, uploads nothing.
- The native SDK owns the **session, the report trigger (by default), the canonical redaction config, and the
  pixel masking**. The WebView enriches whatever the native side does.
- The protocol is **new + versioned**, with a **capability handshake** the legacy protocol lacks. The handshake
  was once also how native decided whether to keep loading the legacy thin script for obscuring — **superseded
  by D-A7**: `caps` arrives from the page, so a capability claim cannot be allowed to REDUCE masking. Native
  masks regardless and unions the two sources. See D10 below.
- First milestone is **Android only**; the envelope is transport-agnostic so each later platform is "+1 channel
  + 1 native receiver".

## 3. Assumptions

- Bugsee owns the native iOS/Android/HarmonyOS receivers → coordinated native changes are in scope.
- The native side knows each WebView/frame's URL at load time (for domain-allowlist gating).
- `performance.timeOrigin` + `performance.now()` + wall-clock are sufficient for time-correlating WebView entries
  into the native monotonic timeline (as the legacy bridge already does via `timeOrigin`).
- The advanced SDK ships **bundled in the native binary** as a resource and is injected by native (D7).
- Passive capture (observing console/network/errors/DOM) does **not** alter the embedded app's behavior — a hard
  binding constraint inherited from the SDK (interceptors must be observe-only).

## 4. Decision log

| # | Decision | Rationale |
|---|---|---|
| **D1** | **New versioned protocol** (not the legacy `{source,data}` envelope). | The legacy envelope can't carry errors-with-stacks or performance; versioning + capability negotiation are first-class. |
| **D2** | **Stream entries; native merges.** The JS SDK emits each `CaptureDataEntry` live; native folds it into its session/timeline. No JS-side bundling. | Matches today's network/views model, gives ONE unified native report with web data inline, and removes the entire upload/persistence tail from the WebView. |
| **D3** | **Native redacts by default; layered when JS filters are set.** JS streams un-redacted unless the embedder configured JS-side filters, in which case JS redacts before crossing AND native re-applies. | Native owns the canonical filter config; a `redacted` provenance flag per message lets native know a JS pass ran (it re-applies regardless — safe). |
| **D4** | **Full taxonomy parity** carried across the bridge. | The whole point is the richer capture; the envelope is `FileType`-tagged + extensible, so unknown types are forward-compatibly ignored. |
| **D5** | **WebView-originated report TRIGGERING is gated behind a launch option, default OFF.** Errors/exceptions still stream up as entries (timeline breadcrumbs with stacks); what's gated is *emitting a `report` trigger* (a WebView error / `logException` causing native to open a bug). | In an embedded WebView, native is the authority on when a bug is opened; you don't want every third-party JS error to spawn a report. Delivered via the handshake config. |
| **D6** | ~~**Android only** for the first milestone.~~ **iOS is now in scope** (`host-bridge.ts` speaks both `window.BugseeBridge.post` and `window.webkit.messageHandlers.BugseeBridge.postMessage`); Cordova / HarmonyOS remain deferred. | The transport-agnostic envelope made it additive exactly as intended: the WKWebView host is one more sink shape behind the same pinning + nonce-stamping choke point, with zero wire change. The handler deliberately reuses the Android interface NAME so the two natives share one protocol, one schema and one conformance harness — and is deliberately NOT the legacy `BugseeJsListener`, which speaks the old envelope and coexists during migration. |
| **D7** | **The advanced JS SDK ships bundled inside the native SDK** (resource, modern analog of `R.raw.bugsee_inject_script`), injected by native as a tiny **bootstrap/loader** + the heavy `@bugsee/webview` bundle. | One shipping artifact; the bootstrap (document-start, cheap) activates the heavy SDK from native-pushed config. |
| **D8** | **`advancedWebViewCapture` native option defaults ON (opt-out).** | Get the value by default; embedders disable per need. The SDK ships in the binary regardless (size NFR). |
| **D9** | **Domain allowlist** native option: host + wildcard (`*.example.com`), **default = all**, evaluated **per-frame incl. cross-origin subframes** at load time. | Don't inject Bugsee into third-party content (OAuth/payment/ads) when restricted; per-frame because WebViews embed cross-origin iframes. |
| **D10** | ~~Obscuring drives the legacy relationship, negotiated by the capability handshake.~~ **SUPERSEDED by D-A7 (`webview-bridge-auth.md`).** The negotiation was the defect: `caps` arrives on a page-reachable interface, so any script could claim `obscuring` and make native stand its own masking down. A decision that REDUCES masking cannot be authorised by the party being masked. Native now masks unconditionally and applies the UNION of its own rects and the bridge's; `caps` is recorded nowhere and decides nothing. `@bugsee/webview` still supplies obscuring — it just adds to the mask rather than replacing it. | Kept for the reasoning. Any hand-over of masking ownership must be decided from something native controls (e.g. the resolved bundle version stamped in at build time), never from the wire. |

## 5. Architecture — the streaming-source inversion

`@bugsee/webview` composes `@bugsee/browser`'s capture (console→log, network umbrella, error/unhandledrejection
detection, user-input, viewtree, `@bugsee/performance`) and **replaces the storage/export/upload tail** at the
`CaptureStoreToken` seam.

```
  sources (interceptors/providers)  →  capture aggregator  →  [CaptureStoreToken]
  ── browser tier (reused) ──────────────────────────────────┘        │
                                                                       ▼
                                                      HostBridgeCaptureStore   (the swap)
                                                         store.add(entry)  →  serialize → post across boundary
```

- The aggregator calls `store.add(entry)`; the **`HostBridgeCaptureStore`** serializes that `CaptureDataEntry` to
  a protocol `entry` message and posts it across the boundary **immediately** — no local ring, no bundle
  assembler, no upload pipeline, no IndexedDB. **Native is the ring + the bundler.**
- Detection (`logException` / uncaught errors) flows up as entries (always) plus an optional `report` trigger
  message (gated by D5).
- Net effect: the WebView SDK is a **pure streaming source** — it reuses ~all of `@bugsee/browser` and drops
  everything below the aggregator. New WebView-specific pieces: the bridge transport, the handshake/control
  channel, the obscuring source (D10), and the `report`-trigger gate.

## 6. The wire protocol

### 6.1 Envelope (transport-agnostic, JSON)

```jsonc
{ "b": 1,            // bugsee protocol version — presence also tags the msg as ours on shared channels
  "k": "entry",      // kind: hello | entry | batch | report | control | bye
  "t": "network",    // FileType (entry/report); see §6.4
  "s": 42,           // seq — monotonic per session (ordering + dedup)
  "ts": 1719000000123,        // wall ms
  "mono": 12345.6,            // performance.now() at capture
  "o": 1719000000000,         // performance.timeOrigin (also sent in hello)
  "tr": { "t": "<traceId>", "s": "<spanId>" },  // optional trace join (FE↔native↔backend)
  "red": false,      // redaction provenance: did a JS filter pass run? (D3)
  // (no attribute-removal field, #337: a JS handler's result is FINAL for the page's own attributes; native adds ITS globals, which win.)
  "p": { ... } }     // the entry's payload INLINE as a JSON value (serialize ONCE on JS, ONE parse on native) — see below
```

**`p` shape decision (DECIDED — `p` is the entry's payload INLINE as a JSON value; serialize once, parse once).**
Each `CaptureDataEntry` already self-serializes to its canonical per-type JSON form (`entry.serialize()`), and the
store receives that as `StoredEntry.serialized`. The envelope embeds that payload **as a nested JSON value** — an
object for `log`/`network`/`report`, an array for `secure` — **not** as a quoted string. **Mechanism (no extra
work on either side):** the JS host neither re-serializes nor re-parses; it `JSON.stringify`s only the small
primitive envelope and **splices the already-serialized payload bytes in verbatim** as the raw `p` value
(`head.slice(0,-1) + ',"p":' + serialized + '}'`). So JS serializes exactly **once** (the aggregator's
`serialize()`), never walks/escapes the payload, and cannot throw on the hot path; native then does exactly
**one** `JSON.parse` of the whole message and reads the payload directly as `p` (a nested object/array) — no
second parse. **This corrects the earlier `p:string` decision, whose rationale wrongly assumed the object form
required re-parsing the payload on the JS thread. Splicing avoids that, so inline `p` is strictly LESS total work
(one serialize + one parse) than the doubly-encoded string (one serialize + an escaping pass on JS, then TWO
parses on native).** Batch (`e[]`) splices each element's `p` the same way; `control` (native→JS) already carries
its `config` inline, so it is single-serialize already. The native→JS `control` message ALSO carries `b` (the
version tag) so a foreign message on a shared inbound channel (WebMessageChannel) is rejected, not just one with
the wrong `k`.

### 6.2 Kinds

- **`hello`** (JS→native, once per page/handshake) — `{k:"hello", b, sdk:"<version>", caps:[<FileTypes + features
  e.g. "obscuring">], session:"<jsSessionId>", tok?:"<controlToken>"}`. Opens capability negotiation.
  `tok` is **superseded** (`webview-bridge-auth.md` D-A10): native MUST NOT retain or echo it. It is minted
  by the JS SDK and announced here, so native cannot tell it from a token a page script minted — it
  authenticated nobody. Native mints its OWN secret and delivers it inside the bundle it injects; see
  `control` below. The field remains only for an SDK that predates D-A10.
  Every JS→native message additionally carries `n`, the CAPTURE nonce (D-A11) — native drops anything
  without it, since `BugseeBridge.post` is reachable from every frame.
- **`control`** (native→JS, via `evaluateJavascript` → `__bugsee_bridge.control(msg)`) — the handshake reply +
  ongoing control (§7). Carries `tok` = the secret NATIVE minted (D-A10), on EVERY control message from the
  first. Not derived from `hello.tok`, and distinct from `n` — `n` travels the wire, so sharing them would
  let a script tapping the outgoing stream send commands.
- **`entry`** — one streamed `CaptureDataEntry`, routed by `t` (§6.4).
- **Envelope order.** Native may route by text, so the members before the payload are fixed: `n`, `b`, `k`, `t` in an `entry`; `n`, `b`,
  `k` in a `batch`, followed by `"t":"network"` when every element is a network row. The first `"k":"` of a message is the envelope's.
- **`batch`** — `{k:"batch","e":[<entry>,…]}` coalescing many entries into one crossing (logs/network can be
  high-volume; one bridge hop beats N). **`batch` carries `entry` messages ONLY** — never `report`s (reports are
  rare + gated, so they cross individually).
- **`report`** (gated by D5) — carries the serialized `ReportingRequest` in `p` so native opens a bug/crash.
- **`bye`** — JS signals teardown so native can finalize. Posted only by `stop()`; a page that is hidden or unloaded
  sends none.

**Incident model native MUST implement (entry ↔ report correlation — decide before the slice-8 receiver).**
A detected incident / `logException` produces, in the SAME session, a `t:"crash"` **`entry`** (ALWAYS — the
timeline breadcrumb) and — only when `reportTrigger` is on — a **`report`** (the open-a-bug trigger). They carry
the **byte-identical `p`** (`JSON.stringify({source, report})`). **They are ONE incident, not two:**
- Correlate them by **`p.report.id`** (the `ReportingRequest` id), NOT by `s` — the entry and the report get
  DISTINCT seqs (each wire message gets its own ordering slot), and NOT by timestamp (fragile).
- Native MUST NOT double-count: the `crash` entry is the breadcrumb; the matching `report` is the trigger.
- **The exception STACK is a pre-formatted human STRING in `p.report.description`** (via the SDK's
  `formatStack`), with the message in `p.report.summary`, type in `p.report.type` (`crash`/`error`), severity in
  `p.report.severity`. It is NOT a structured frame array and there is NO dedicated `stack` field. If native's
  exceptions model needs structured frames, that is a payload-shape change to settle NOW (it is expensive after
  the receiver ships).
- `report` resolution is `{ok:true}` = "posted to the bridge" (handed off — native owns the bundle), NOT a
  native acknowledgement; v1 has no ack channel.

### 6.3 Handshake / capability negotiation (the gap the legacy protocol has)

1. Native injects bootstrap + bundle (gated by D8/D9) + a seed config.
2. JS auto-launches → posts `hello` with `caps` (declares `obscuring` if present — D10) + protocol version.
3. Native replies via `__bugsee_bridge.control({ k:"control", b, accept:<version>, tok:"<native-minted secret>",
   session:"<nativeSessionId>", config:{ reportTrigger:false } })`.

   > **As-built vs aspirational.** Only the keys above are implemented and accepted. The `timeBase`,
   > `bodyLimits`, `sampling`, `redaction` and `config.skip` keys this step used to show are NOT built:
   > `bridge-protocol.schema.json` sets `additionalProperties:false` on `control` and `control.config`, so a
   > receiver written from the old text emits a message that FAILS the shipped schema, and JS silently drops
   > the extra config (it reads only `reportTrigger` and `session`). `config.enabledTypes` is accepted by the
   > schema but likewise not applied — see the SEV2 list in `docs/review/webview.md`.
4. Native records `caps` nowhere and suppresses nothing (**D-A7**). It masks unconditionally and unions its own
   rects with the bridge's, because a page script can declare any capability it likes. `config.skip` may still
   narrow non-privacy overlap; it must never be derived from a claim that reduces masking.
5. Version skew: native accepts the highest protocol version it speaks ≤ JS's; unknown `t` types are ignored
   (forward-compat); a JS newer than native degrades to the accepted version.

### 6.4 FileType → native consumer map

| `t` (FileType) | Native consumer | v1 (Android) |
|---|---|---|
| `network` | `NetworkEventConsumer` (tagged source `webview`) | ✅ (parity) |
| `log` / `log.internal` | `LogEventConsumer` | ✅ |
| `crash` / error entry | exceptions list (+ gated `report` trigger, D5) | ✅ |
| `performance` | native performance/APM metrics | ✅ |
| `traces.user` / `traces.system` | native spans/APM | ✅ |
| `events.user` / `events.system` | native user/system events | ✅ |
| `viewtree` (DOM hierarchy) | native view-hierarchy inspector | ✅ |
| secure-areas (obscuring rects, D10) | `BugseeSecureViewsManager` (pixel masking) | ✅ |
| `input` (device presses: pointer/key) | native input records | ✅ |
| `breadcrumbs` | native breadcrumbs — the app's own `addBreadcrumb()` **plus** the SDK's `ui.change`/`ui.submit`/`ui.focus`/`ui.invalid`/`ui.dialog`/`ui.popover` trail (state-change DOM signals are breadcrumbs, not input — they are not members of Android's `InputEventStage` and both native receivers drop them off `input`) | ✅ |
| `profile` | native (JS CPU profile) | deferred |
| `replay` / `screenshot` / `attachment` | native owns frames | deferred |

The injected single-string script sends no `traces.system` or `events.system` and detects no HTTP errors (#1044; see the WebView README, "What the injected script leaves out"). Where this document describes them, it means the npm package.

**Binary user attachments in a `crash`/report payload.** JSON cannot carry bytes, so a `userAttachments[]` (and
any SDK `attachments[]`) element whose data is binary is sent as `{ ..., "data": "", "dataBase64": "<base64>" }`;
string data stays in `data`. A native receiver that wants the bytes must decode `dataBase64` (standard base64);
one that ignores the field sees an empty string. Native attachment handling is itself still deferred (table above),
so no receiver reads the field yet.

### 6.5 Time, session & trace correlation

JS stamps each entry with `ts` (wall) + `mono` (`performance.now()`) + `o` (`timeOrigin`); native maps to its
monotonic timeline (as today). Entries inherit the native `session` from the handshake. The optional `tr` join
unifies WebView ↔ native ↔ backend into one trace (the new SDK already mints W3C-compatible trace ids).

## 7. Native → JS control channel

Native drives JS via `evaluateJavascript` → a frozen `__bugsee_bridge.control(msg)` the bootstrap exposes:

- **`config`** — push/update `{enabledTypes, bodyLimits, sampling, redaction, reportTrigger, skip}` (handshake
  reply + on change).
- **`pause` / `resume`** — native app backgrounded / WebView offscreen → stop/resume capture.
- **`flush`** — drain batched entries up NOW (native calls this right before capturing a frame or opening a
  report so the timeline is current).
- **`snapshot`** — return the current secure-area rects **synchronously via `evaluateJavascript`'s result** (native
  needs them at frame-capture time to mask — the analog of today's `viewState()`).
- **`setSession`** — the native session id; re-sent on session rotation.
- **`stop`** — eject all interceptors (WebView destroyed / Bugsee stopped natively).

JS→native bridge object (Android): a NEW `@JavascriptInterface` `window.BugseeBridge.post(json)` (distinct name
from legacy `BugseeJsListener`, so both coexist during migration) + a `WebMessageChannel` (API 26+) richer
fallback; the 1-entry-at-a-time vs `batch` choice is the SDK's, transparent to native routing.

## 8. Redaction (D3 + D10)

- **Content redaction:** JS `FilterStore` is empty by default → content streams un-redacted (`red:false`) → native
  applies its canonical filters on receipt. If the embedder sets JS-side filters via webview launch options, JS
  runs them before crossing (`red:true`) AND native re-applies → the union of both filter sets is enforced.
- **Visual masking (obscuring):** JS only streams the secure-area **rects** (it cannot redact native-rendered
  pixels); native masks the frame (scale + scroll-offset mapping, per `BugseeSecureViewsManager`). This is the
  one redaction that MUST be native. (`caps` no longer decides legacy coexistence — D-A7.)

## 9. Packaging, loading & gating

- **Bundle (D7):** native ships the `@bugsee/webview` IIFE as a resource + a tiny **bootstrap**. The bootstrap is
  injected at **document-start** (`WebViewDocumentStartInjector (reflection tiers; androidx's addDocumentStartJavaScript is not used)` where available, else page-ready), so
  interceptors beat app scripts; it activates the heavy SDK from native-pushed config.
- **Gate 1 — `advancedWebViewCapture` (D8, default ON):** native decides per-WebView whether to inject at all.
- **Gate 2 — domain allowlist (D9, default all):** native checks each frame's origin (incl. cross-origin
  subframes) at load; non-matching frames are skipped. The bootstrap also re-checks `location` against the
  pushed allowlist (belt-and-suspenders for a full-navigation between native's gate and activation).
- **Legacy coexistence:** NOT decided by `hello.caps` (**D-A7**). Native masks regardless and unions both
  sources; a page-supplied claim can only ever add masking, never withdraw it.
- **Builds:** an **IIFE single-string** (native resource, strict size budget) + an **npm/ESM** entry (for web
  apps that detect-and-adapt, and for tests).

## 10. Lifecycle (Android)

Inject at document-start → JS `hello` → native `control({config, session, timeBase})`. Re-inject + re-handshake
on full navigation (the Android bootstrap guards on `'BugseeWebView' in window`; the iOS one evaluates the bundle unguarded, see below); SPA route changes are tracked in-SDK
(Navigation API). `pagehide` → JS hands over the held sub-resource rows, and sends no `bye`
(only `stop()` does); native `flush`/`stop` before `WebView.destroy()`. Native app
background → `pause`; foreground → `resume`; native session rotation → `setSession`.

**A page that rewrites its document** (`document.open()` / `document.write()` on a loaded document / `document.close()`). Measured in
real WebKit (iOS 18.5/27.3) and Android WebView (109/145), and covered in real Chromium + WebKit (`webview-rewrite.browser.e2e.ts`, top frame and a
same-origin srcdoc frame):
- The HTML spec ERASES every event listener on the document, its nodes and the window. Observers (MutationObserver, ResizeObserver) and
  wrapped globals (fetch, XHR, console) survive, the bridge survives. So everything the bundle had on `window`/`document` died silently:
  masking still worked (observers) but focus/keyboard hiding, input capture, error/unhandledrejection detection, pagehide flushing, visibility,
  the composer's `message`/`load` listeners did not.
- WebKit and Android also RE-RUN the document-start script after the rewrite, in the SAME window, with the same nonces, then call `launch()`.
- `listener-guard.ts` records the SDK's own registrations on `window` and `document` during `launch()` (a synchronous window in which only SDK
  code runs) and re-adds them when the page rewrites its document. The rewrite is noticed three ways, none depending on the script re-run
  (Chromium does not re-run): wrappers on the document's `open`/`write`/`writeln`/`close` that probe afterwards (a sentinel listener that no
  longer fires means they are gone; a probe that cannot run counts as not heard), and a MutationObserver on the document's children (`document.open()` removes them) for a page that wraps
  or replaces `document.open` itself.
- A re-run is a repeat launch that re-arms the running copy through `window.__bugsee_guard`: a NON-CONFIGURABLE, non-writable, frozen handle, so
  a page cannot swap it (the same rule as `__bugsee_bridge`). It is not found once the launch stopped, and the new launch then runs for real.
  Delegating the second copy's `launch` to the page-writable `BugseeWebView` global is deliberately NOT done: a page could swap `launch` and
  receive the app token and both nonces from the bootstrap's call.
- Sub-frame script: a second evaluation that finds the marker re-arms the running copy and starts NO network capture (fetch is wrapped once,
  one `f` per document; without that, one fetch was reported twice under two frame ids). It still starts its OWN masking: the marker is a claim by
  whatever sits on `window` (a same-origin parent can plant one in an about:blank frame, and the window is reused when that frame navigates), and a
  claim must never switch masking off. NO retirement: nothing on `window` may stop masking, and the marker is on `window` (a same-origin parent can reach a child frame's), so any "retire the older copy" door a newer copy could call, the page could call too (a reviewed attempt, `supersede`, was exactly that and was removed). The older copy's composer and guard therefore stay alive and a frame that is rewritten N times carries N+1 composers (each posts the same rects) and N+1 `document.open`/`write`/`writeln`/`close` wrappers (one probe pair per live guard per write). MEASURED (a srcdoc frame with a password field; per batch of 50 DOM insertions + one scroll + one focus/blur, after 0/1/5/20 rewrites each followed by a re-run of the frame script; script time is Chromium headless via CDP, the post counts are the same in WebKit, timing was not measured there): script time per batch 0.58 / 0.96 / 2.2 / 9.7 ms, posts to the parent per batch 4.5 / 9 / 27 / 94.5, layout flat (about 0.24 ms). The cost is LINEAR: about 0.45 ms and 4.5 posts per stacked composer per such batch, because every composer posts on every event (the parent keeps only the last set per child, so the extras are redundant, not wrong), plus one probe pair per live guard per `document.write`. A cap needs a signal a page cannot forge (follow-up #861: a native-passed per-document token). Not measured: the iOS and Android WebViews themselves. Real pages rewrite their document rarely, but a frame that does it in a loop pays this per rewrite. A copy whose composer cannot be CREATED leaves the older copy running (it is re-armed and nothing is retired).
- The marker follows the running copy (`adopt`: later copies find and re-arm the newest one), so a copy launched after the first one STOPPED in the same window is found like any other. The handle offers only `alive`, `rearm` and `adopt`: a planted marker's `adopt` is handed an entry that can report alive and re-arm, never stop anything. Neither mobile SDK stops and re-injects in one window; that case is covered by unit tests only.
- The full bundle's second copy reports its refused bridge define plus the repeat notices through `onError` (three reports, in order).
- Known limits: a listener the SDK attaches to the window or document AFTER `launch()` returned (a capture switch turned back on, which re-adds
  listeners with new closures) is not recorded and is lost to a later rewrite; a listener the SDK REMOVES after launch (a capture switch turned off) is still re-added by a later rewrite until stop, because a remove wrapper
  that outlived the launch would pin `removeEventListener` and skip zone.js-style prototype patches; a guard still recording at the next
  microtask (a `launch` that threw) is torn down whole; a copy of a DIFFERENT version has its own carrier slot, so it
  is not a repeat (a full second launch whose `__bugsee_bridge` define fails, masking fails closed); the repeat check reads the page-reachable
  `carrier.client`; and a page that pins `window.BugseeWebView` non-writable makes the re-run's `var` a silent no-op, so the bootstrap's call
  reaches the page's object (pre-existing, same page-trust class).

### Fail-closed pull before and after a failed launch

`__bugsee_bridge` is published at the start of `launch()` and is immutable, so its session starts as NOT_LAUNCHED: `snapshot()` answers `null` (unreadable: native masks the whole view; Android from #891, iOS from #393), `control()` ignores, `sink()` is `"none"` (`"port"` once a doorbell port was adopted), `drain()` is `null` without the drain secret (which a launch pins early, so it can already be set when a later step threw). A launch swaps in its own session once it is built; a launch that throws puts the slot back to NOT_LAUNCHED (only the session that launch installed, or the stopped one, is taken back: a session that was already live, as for a merely ignored repeat launch, is left alone). From then on, in that document's TOP frame, `stop()` also leaves the slot at NOT_LAUNCHED (`snapshot()` is `null`, not `"[]"`): what made the launch throw may be page code (a carrier getter, say), and the session that stops next may be the page's own `launch()`. A host that retries after a failed launch masks by field while the retry runs, and stays fully masked after its `stop()` (#878). This does not hold for the full bundle launched in a SUB-frame: a launch that finishes there answers `"[]"` again. Native evaluates `snapshot()` in the main frame only, so it never reads that answer. Known limit: a throw AFTER the session is built (for example a page that makes the carrier write throw) also cuts native `control` off from the already-running capture, until the next navigation; masking fails closed. `"[]"` is only for a session that ran: running with nothing to mask, stopped, a finished sub-frame launch, a window without a DOM. Covered in `launch.test.ts` and `webview-shipped-boot.e2e.ts`.

## 11. Non-functional requirements

- **Binary size:** the bundled IIFE adds fixed cost to the native binary (ships even when D8 is off). Strict size
  budget; measure per release.
- **Performance:** `batch` to minimize JS↔native crossings; sampling + `enabledTypes` from native config; capture
  must stay observe-only (no app-behavior change).
- **Privacy:** D3 (native-default + optional JS layer) + D10 (native pixel masking); allowlist (D9) keeps Bugsee
  out of restricted/3rd-party frames.
- **Version skew:** handshake-negotiated; forward-compatible unknown-type handling.
- **Resilience:** a missing/late bridge → bounded buffer + `flush`/drain pull (richer than legacy's 50-entry
  network-only ring); bridge post failures never throw into the embedded app.

## 12. Slice plan (Android-first; each: test-first → mutator loop → 100% cov → multi-agent review)

0. **This design doc** + an envelope JSON schema + the `FileType`→native-consumer map (done: this doc).
1. **`@bugsee/webview` skeleton** — package scaffold; reuse `@bugsee/browser` capture + `HostBridgeCaptureStore`
   (`CaptureStoreToken`) serializing each entry to the envelope + an injectable bridge transport (Android channel
   detection: `BugseeBridge` @JsInterface / `WebMessageChannel`) + the `hello` handshake + `__bugsee_bridge.control`
   global. **No upload pipeline / bundle store / IndexedDB.** `launch()` returns the client. `reportTrigger` gate
   (D5, default off) suppresses the `report` kind.
2. **Full-parity entry serialization** — each captured `FileType` → its envelope `entry` payload (log, network,
   error/crash, performance, events.*, viewtree, traces.*); `batch`; seq/time/trace stamping; the `red` flag.
3. **Control channel** — `__bugsee_bridge.control` handling config/pause/resume/flush/snapshot(sync rects)/
   setSession/stop. **(Commands DONE: `pause`/`resume` drop+resume the capture stream — incidents still report;
   `flush` awaits the client's pending work; `stop` ejects everything; `snapshot` re-pushes the secure-area rects
   (slice 4). `batch` carries the Resource Timing rows of one observer callback (#915), sent as the callback
   returns; every other entry posts immediately, so nothing waits on a timer and `flush` has no batch to drain.)**
4. **Obscuring / secure-area source (D10) — DONE.** Ported the legacy secure-input (`input[type=password]` /
   `autocomplete*="cc-"` → `text`) + `.bugsee-hide` (`hidden`) rect tracking as a **read-only** source
   (`obscuring-source.ts` — MutationObserver + window scroll/resize/orientation + document focus/blur; the legacy
   auto-added a `.bugsee-hide` class, which we DON'T — interceptors must not alter app behavior) + an
   `obscuring-channel.ts` that streams a `secure` envelope on change and answers native's synchronous pull
   `__bugsee_bridge.snapshot()` (serialized rects) + the `snapshot` control command (async re-push). Adds
   `obscuring` to `hello.caps` ONLY when a DOM is present (the former `captureObscuring` opt-out was retired 2026-12-24: masking is not switchable) — so
   native does NOT drop its legacy masking for any claim the page makes (D-A7) — it unions both sources.
   `secure` wire message + builder added to the protocol. 100% cov, mutator-looped.
   **Moves with no record (#913).** A stylesheet edited by script moves a field with no mutation and, for an out-of-flow one, no resize.
   `secure-watch.ts` follows each rect the source posts: an IntersectionObserver rooted at the document with `rootMargin` shrinking the
   viewport onto the rect (leaving or outgrowing it is a callback) and one plain IntersectionObserver for all (a field coming into view
   or getting a box). No ResizeObserver per field: a page that sizes a field from its own would get a "loop completed with undelivered
   notifications" error on `window`. The plain observer is rooted at the document too: its `rootBounds` is the true root size, which the page's numbers are not on a
   mobile page wider than the screen or a quirks page whose `body` scrolls. A change of viewport size rebuilds all of them; a partly
   clipped field gets its visible share as a threshold and a second, unshrunk observer for sliding further into view (corrected at most 4
   times per collected rect). A signal waits one animation frame (a timer behind it,
   at once without either; the request is cancelled when the timer wins) and is dropped if a collection happened meanwhile, so a script's scroll adds no post. Constructors are pinned at load; 64 fields of a frame are watched, those with a box first (the rest behave as before); move observers are rebuilt
   at most every 100 ms; a signal arriving while the sampler is pending is dropped before anything is read. A pull (`snapshot()`) does not
   re-arm: it tells the pushed side nothing. A rule that moves an `<iframe>` is seen only by its parent: the composer runs a second watch over the frame elements its last
   `compose()` masked (reported secure areas, or whole and not still loading), with the rects that compose read, from the page's
   `load` on. It is held with the field watch while this document scrolls (#953), and the composer posts what moved when the hold ends
   (the same set twice where a field moved as well), arming no sample. A pull follows the frames as an emit does; where that moves the watch on, it also clears the change gate, so that the way back is posted. A frame partly in view gets a second observer, as a field does.
   Open: a frame still loading; in Chromium mobile, a page made wider
   only by a stylesheet rule keeps observers for the old root size; a field moved away and back within about 50 ms is bare at its old
   place until the 100 ms sample (83-91 ms measured on the pushed rects, 40-43 ms without the watch). Carrying the left rect in the push
   was tried and dropped: both native hosts discard the pushed payload and pull `snapshot()`.
   **Held while the document scrolls (#953).** Rebuilding the per-field observers under a scroll, and keeping the plain one,
   delayed the mask on iOS (mean uncovered per scroll 150 -> 80 ms on 18.5, 201 -> 116 ms on 27.3 with both held). The source's
   scroll handler calls `hold()` BEFORE it collects: all observers disconnect, the collections arm nothing, and one timer, moved
   by each event, re-arms them 100 ms after the last (events come 16-20 ms apart; ending early costs one rebuild) with one
   fresh collection, posted only if something moved. No periodic collection: every scroll event collects, and without events the
   hold ends.
5. **Redaction wiring (D3) — DONE.** Webview launch options `networkFilter`/`logFilter`/`breadcrumbFilter`/
   `reportHandler` install into the core `filters` service (via the facade `set*`), so the capture providers +
   the report path run them before crossing. A `redaction-provenance.ts` helper maps each crossing to its `red`
   flag PER ENTRY TYPE (a `log` entry is `red` iff a log filter is set, `network` iff a network filter, etc.;
   system traces/events are always `red:false` — only native redacts them) and PER REPORT (`red` iff a report
   handler with a `before` pass is set). The provenance reads the `filters` service LIVE (lazy), so a filter set
   on the returned client after launch is honored. `host-bridge-capture-store` (`redactedFor(type)`) +
   `webview-report-pipeline` (`redacted()`) stamp the flag; native still re-applies its canonical filters (the
   union). 100% cov, mutator-looped.
6. **Injectable IIFE build — DONE.** `src/iife.ts` is the injectable entry (re-exports `launch` + `VERSION`);
   the package's `tsup` config emits TWO targets — the dual ESM+CJS npm/ESM entry (externalized deps) AND a
   SELF-CONTAINED minified **IIFE single-string** (`dist/bugsee-webview.iife.js`) that bundles every `@bugsee/*`
   dep and defines the `BugseeWebView` global (the native bootstrap calls `BugseeWebView.launch`); only `node:*`
   builtins stay external (guarded dynamic imports, dead in a WebView). Current size **~60 KB raw / ~22 KB gzip**.
   A guard in the e2e harness (`instrumentation-tests/test/webview-bundle.e2e.ts`) bundles the entry with esbuild
   and asserts it is self-contained (no `@bugsee/*` specifier), node-free (no static `node:` import), within a
   size budget (64 KB gzip / 200 KB raw), and LOADABLE (evaluates in a fresh isolate → exposes
   `BugseeWebView.launch`). The full boot + protocol round-trips against a mock native receiver are slice 7.
7. **E2E conformance harness — DONE.** `instrumentation-tests/test/webview-conformance.e2e.ts` (jsdom) boots the
   REAL `@bugsee/webview` SDK against a MOCK NATIVE RECEIVER + a real DOM and drives a full session — handshake
   → control reply (session + `reportTrigger` toggle) → each capture FileType (log / traces.system / events.* )
   → incident (crash entry always + gated report) → obscuring (`secure` message + the sync `snapshot()` pull) →
   pause/resume → `bye` on stop — asserting BOTH the exact semantic round-trips AND that **every** message
   validates against the machine-checkable JSON Schema **`bridge-protocol.schema.json`** (shipped in the package,
   `oneOf` over hello/entry/report/secure/batch/bye/control, `additionalProperties:false`). A meta-test proves
   the validator discriminates (rejects a bad FileType / extra field / unknown kind), and the harness is
   mutation-verified (a malformed emitter message fails it). **The schema + this scenario ARE the reference spec
   handed to the Android team** (the protocol TS types, the schema, and the harness are kept in lockstep).
8. **Android native receiver** (in the `android/` repo, coordinated) — a new v1 receiver alongside legacy
   `BugseeJsListener`, switched by the handshake; new consumers for performance/traces/events/errors; the gated
   `report` handling; per-frame D8/D9 injection gating. (D10's capability-driven legacy suppression is
   SUPERSEDED — D-A7: native masks regardless and unions both sources.) We supply the
   conformance harness + this spec.

## 12a. Rows held while the sink is absent (#838)

When `BugseeBridge` (or the iOS handler) is not attached at post time, every wire message is STAMPED (capture nonce) and held in a
256-row ring (`packages/webview/src/pending-ring.ts`). Rules:

- **Delivery.** A retry timer (250 ms, at most 40 tries for the LIFE of a launch's bridge, quiet when it gives up) flushes the ring as
  soon as the sink appears, even if the page never posts again; a post flushes it too, so after the tries are spent a held row still
  leaves with the next post once the sink exists. A timer that cannot be set (throws, or answers `false`/`undefined`) leaves the next
  post free to try again; one that is set but never fires is replaced once it is overdue. A sink that re-enters `post` during a flush
  does not interleave: the new row waits its turn.
- **Age = HOLD time.** A held row is aged by the stamp taken when it was pushed, never by the row's own `ts`. A `resource` row is never aged
  (a `before`/`complete` pair cannot be split by age), so it is exempt from the bound. Native's age rule differs per kind (Android's answer, 2026-12-26; its aggregator accepts a row into the open 1 s
  part or the previous one, judged on the envelope `ts`, so about 1-2 s, with these exceptions), so the hold bound is per kind:

  | Kind | Android | iOS | Held bound here |
  |---|---|---|---|
  | `log`, `events.user` | re-stamped on arrival (kept) | 5 s | 4 s (`RING_MAX_AGE_MS`) |
  | breadcrumbs, crash marker | kept (clamped) | 5 s | 4 s |
  | `network` (read through `drain()`) | accepted up to 5 s (the late-transport branch) | 5 s | 4 s |
  | `resource` (a network row with `mechanism: "resource"`, read from the parsed row) | no age check | 5 s | never aged (a `before`/`complete` pair cannot be split by age); still the first rows evicted when the ring is full |
  | `input` | about 1-2 s, ON PURPOSE (a late input is judged against the wrong secure areas) | 5 s | 1 s (`RING_INPUT_MAX_AGE_MS`) |
  | `hello`, `bye`, `blackout`, `report`, `secure` | not aged | not aged | never aged |

  So a CAPTURE row (`entry`, `batch`, ...) held longer than its bound is DROPPED when taken (flush or drain), not sent, and counted in
  `stale_rows_dropped`. That age check is native's for capture rows only, so `hello`, `bye`, `blackout`, `report` and `secure` are never aged out: a dropped `blackout a:true` would
  leave native recording a page that asked to be dark, a `report` is a whole error/crash report a late attach must not lose, and `secure` is
  masking state (fail closed). `secure` is COALESCED: only the latest per session is held, so it cannot fill the ring. The drop count is
  reported once per flush through `onError` as the plain object `{kind:'stale_rows_dropped', count}` (a diagnostic, not an `Error`).
  The clock is the `Date.now` pinned at load (a page that replaces it afterwards does not steer ageing). A reading that fails (it throws or is
  not a finite number) is UNKNOWN, not zero: a row stamped then is of unknown age and is never aged out, and nothing is aged while the clock
  cannot be read at flush time. So a hostile clock can only keep stale rows, never drop fresh ones, and nothing throws out of `post`.
- **Per-global, session-tagged.** The ring lives on the per-global bridge slot (`launch.ts` `BridgeSlot.ring`), so it outlives
  `stop()` and a later `launch()`. Every row carries the session it was posted in (`RingSession`, owned by the bridge that began it: a
  duplicate or late `stop()` from a stale handle ends only its own session and holds nothing for itself). A take returns rows of ONE
  session only (oldest first), so the leftovers of a stopped session and the next session's rows (whose first row is its `hello`) are
  never in the same take; a flush hands the takes over one after another. A stopped session's `hello`/`bye` are delivered only when a
  later launch (or the page) flushes the ring: the stopped bridge runs no timer.
- **Transport.** A session records the declared transport of its bridge (`android`, `webkit`, or `probe`). Starting a session of another
  transport DROPS the earlier rows: they were stamped with a nonce for a sink the new launch may not use, and handing them to a
  probing launch could carry the nonce to a page-planted sink.
- On `stop()`, after `bye`, the stopped session's held capture, `secure` and `blackout` rows are dropped (native discards them); `hello`,
  `bye` and a held `report` stay.
- Eviction when full: the oldest capture row first, never a `hello`, the newest `blackout`, a `report`, a `secure` or a `bye`. A `blackout`
  that a newer one supersedes is coalesced away before anything else protected (`blackout` is latest-wins state, so nothing is lost and no
  overflow is reported). Only when nothing but protected rows is left does one go: the NEWEST `report` (the oldest are kept), then a `bye`,
  then the oldest that is neither a `hello` nor the newest `blackout`, and the host is told once per bridge through `onError` as
  `{kind:'held_rows_overflow'}`. Rows are classified with a `RegExp.prototype.exec` pinned at load, so a page that replaces it afterwards can neither make a
  row unreadable nor forge its kind (a page that tampered with built-ins BEFORE the bundle loaded is the stated limit).
- `post` never throws: the nonce splice is inside the same boundary as the send (a page that broke `String.prototype` makes the stamp fail:
  the failure is reported ONCE per bridge through `onError` and the row is NOT sent unstamped, which native would drop as forged anyway). The
  page's `setTimeout` is read inside the guard when a timer is wanted, never at construction (a throwing getter is reported and no timer is set). Rows left behind by a flush WITH a sink present (re-entrant rows) are re-armed from a budget of their own (40, refilled by a
  clean flush), outside the late-attach budget, so a sink that appears after the tries were spent still gets them and a sink that keeps
  failing cannot spin. `end()` (a stop, also from inside `onError` during a flush) delivers a held `bye` at once when a sink exists.
- One flush takes at most the rows held when it started; rows pushed during it (a failing sink whose `onError` logs, which the SDK
  captures and posts again) wait for the next flush (armed from the end of this one), so a flush cannot loop forever, and a post made
  during or right after it queues behind them to keep the order. Only one retry chain runs: an overdue replacement retires the old one. A retry that fires from INSIDE a flush (a page timer run
  synchronously by the sink) does not flush again, so a second session's rows never interleave with the batch being sent. A `stop()` from
  inside a flush does not recall the rows that flush already took: they are still delivered, ahead of the `bye` that waits behind them. The
  retry chain of a stopped bridge ends at its next tick (`retry` returns once `end()` ran; old behaviour): its held `hello`/`bye` leave with the next launch's flush, or at
  once from `end()` when a sink exists.
- **A relaunch from inside a flush (#863).** The ring is shared by the bridges of a page and records the flush under way. A flush of another bridge,
  which is reached from inside it (a stop and relaunch in its `onError`, or a sink that re-enters synchronously), first finishes what the old flush still owes (its batches, and the
  in-flight row if its session ended), through the OLD bridge's sink, then takes the ring as usual: the old session's `bye` and then the new `hello`.
  Nothing is deferred to a later callback, so a host's own re-entry guard covers every send it covered before. A send or a stamp of an owed row (a
  batch, or the in-flight row) that fails while another bridge is doing this is reported by the old flush after control returns to it, not from inside
  the new `launch()`. A failure of the new client's OWN sends during its `launch()` is reported from inside it: the client carries on, and a
  `launch()` from there is ignored as a repeat (#878). On a different declared transport the new bridge still drops the old session's held `bye`
  (`beginSession`), as before.
- **Known limit (#863), same as before it: a held old `bye` is the new bridge's to send.** It was held during the old flush, so the new bridge takes it
  from the ring after finishing that flush, just ahead of its own `hello`. If that send fails, the NEW bridge's `onError` gets it, from inside the new
  `launch()`, where a `launch()` is that ignored repeat: the new client carries on. The same holds for any old row no flush under way owes.
- **Known limit (#863), same as before it: it takes a sink that re-enters synchronously.** If such a sink stops the new bridge while it is finishing
  the old flush, the old `bye` then fails, and a third client is launched from that report, the third `hello` reaches native before the second.
  `@JavascriptInterface` and `WKScriptMessageHandler` do not run page code during a send.

## 12b. The late transport: pull + doorbell (#840)

**Problem.** On Android `addJavascriptInterface` and `addWebMessageListener` only take effect at the NEXT page load. When the SDK first
sees a page that is already loaded, native injects the bundle with `evaluateJavascript` but `BugseeBridge` never appears in that
document, so there is no sink to flush the held rows (12a) to. Wire frozen 2026-12-26 with the Android and iOS sessions (iOS has no need:
its handler works at any time). Rows never travel over a port: a page listener registered before ours can see native's handshake event
first, call `stopImmediatePropagation` and post the same token with its own port, and `isTrusted` is true for page-posted events too.

**Bundle API** (on the closed `__bugsee_bridge` binding, next to `control` and `snapshot`):

- `sink()` returns `"bridge"` (the native sink is attached; after `stop()` the session is inert and it answers `"none"` or `"port"`), `"port"` (it is absent and a doorbell port was adopted) or `"none"`. Never throws.
- `drain(controlNonce, maxChars)` (amended 2026-12-26) returns the JSON text `{"m":["<wire message>",...],"more":<bool>}`, oldest first,
  REMOVING what it returns. **Every element of `m` is a JSON STRING** that holds the exact text `BugseeBridge.post` would have received
  (capture nonce included), so native hands each element to its post receiver UNPARSED (same size limit, same nonce check). Example (one
  `hello` and one `blackout`; the elements are strings, so the quotes inside them are escaped):

  ```
  {"m":["{\"n\":\"N\",\"b\":2,\"k\":\"hello\",\"sdk\":\"0.1.0\",\"caps\":[\"log\"],\"session\":\"S\"}","{\"n\":\"N\",\"b\":2,\"k\":\"blackout\",\"a\":false,\"ts\":1}"],"more":false}
  ```

  A committed answer of the REAL drain with hostile text (quotes, backslashes, newline, an emoji, a raw U+2028) is
  `packages/webview/fixtures/late-drain-answer.json`; a test regenerates it and compares. `maxChars` bounds the WHOLE answer: the envelope
  (`{"m":[` and `],"more":false}`, 21 characters at most) plus every element AS ENCODED (the quotes and escapes count) plus one comma between
  elements is at most `maxChars`; the re-quoting `evaluateJavascript` applies to its own result comes on top. Native passes 262144; a
  missing, non-finite or non-number value means 262144, and so does one that floors to 21 or less. A `maxChars` that cannot hold the envelope (21 or less) is not a limit: it means 262144. A single message whose encoding does not
  fit with the envelope can never be returned: it is dropped and reported
  (`onError({kind:'drain_message_too_large', count})`, told ONCE per launch: the page chooses how often it drains). That drop applies to
  `hello`, `bye`, `blackout`, `report` and `secure` too (a native that passes a small `maxChars` loses them). `more` is true when rows remain. A drain **never mixes sessions**: it returns the
  oldest session's rows only (the leftovers of a stopped session, then the new session whose first row is its `hello`), so native keeps
  `hello` rows by kind when it discards a drain after a relaunch. The 4 s hold-time age drop (12a) is applied at drain, only capture rows age out (`hello`, `bye`,
  `blackout`, `report` and `secure` are exempt), and the first drop is reported as `{kind:'stale_rows_dropped', count}` (once per launch). A stopped launch
  hears no more reports from a pull. It never throws (an error answers
  `{"m":[],"more":false}`).
- The queue is the 12a ring. It exists whenever `BugseeBridge` is absent, with or without a token; the control token stays withheld from
  `hello` there (12a; `webview-bridge-auth.md` D-A1, "Withheld when no sink is attached").

**Handshake and doorbell.** Launch option `latePortToken` (a one-time 128-bit base64url string) appears ONLY in the copy native injects
with `evaluateJavascript`, never in a document-start script; absent means no listener and no port. While no sink is attached the bundle
listens (capture phase; and only while the bundle owns `__bugsee_bridge`, so a page-planted binding gets no doorbell) for a window `message` whose data is EXACTLY the token (constant-time compare), whose `origin` is `""`, whose
`source` is `null` and that carries a port. The first such event is adopted, its propagation stopped (listeners after ours do not see the token or the port), the listener removed, and the token is worthless; there is
no second adoption on that page (the port survives `stop()` and a relaunch: one handshake per page). `origin === "" && source === null` is
a cheap filter, NOT security (a page can read the token if it listens first). An event that carries the token but fails the filter is
reported once per launch (`{kind:'late_port_rejected', reason}`) and the bundle keeps listening; any other page message is ignored
silently. The bundle never reads from the port. It posts the string `"1"` through a `MessagePort.prototype.postMessage` PINNED at module
load when the queue goes from empty to non-empty (re-armed by a drain that empties it), and at once at adoption if rows are waiting. No
rows, no nonce and no secret ever go over the port; control stays on `evaluateJavascript`.

**Native.** After injecting the bundle it calls `sink()`: `"bridge"` is done; `"none"` means create a `WebMessageChannel` and
`postWebMessage(token, [port1])` to the main frame (API 26+). On a doorbell it drains repeatedly while `more` (at most about 4 reads a
second, parsing off the main thread). It ALSO drains on a slow timer (about 1 s, under the 4 s age drop) while `sink()` is `"port"` or
`"none"`, so a hijacked or blocked doorbell costs latency only and API < 26 gets row capture with no channel. On `stop` native ignores
doorbells and stops polling but keeps the channel. If a host relaunches the bundle that is still in the page, `sink()` is `"port"`, native
reuses the channel, discards one full drain (the stopped session's leftovers, its `bye` included) and goes on; the relaunch emits a fresh
`hello` with a new session id, which a drain returns in a separate read. Android does not relaunch a running bundle. On a document change
the channel is closed and the new document restarts at `sink()`.

**The drain secret (amended 2026-12-26).** `drain` takes a `controlNonce` as its first argument, the secret that guards `control()`: it
reaches the bundle only from native (the injected options), is never posted and is held only in the bundle's closure (compared through
intrinsics pinned at load, so a replaced `String.prototype.charCodeAt` does not see it). The compare is constant time. A missing, wrong or
non-string argument (the `latePortToken` included), or a document with no accepted launch that carried a non-empty `controlNonce`, answers `null`, removes nothing
and is reported once per launch through `onError` as `{kind:'drain_rejected'}`.

*Which nonce.* The secret is the `controlNonce` of the FIRST launch of the document that the bundle ACCEPTED with a non-empty nonce, pinned
for the life of the document: it outlives `stop()` (native drains the stopped session's leftovers) and a later `launch` (the page's, or a
relaunch with another nonce) cannot replace it. A second copy of the bundle in the same document (an `evaluateJavascript` copy next to the
document-start copy, each given its OWN nonce) does not change that, and it is NOT a working second SDK. Each copy bundles its own core, but
the carrier (`window.__BUGSEE__`, keyed by SDK version) is shared: the second copy's first `launch` THROWS `TypeError: Cannot redefine
property: lifecycleListener` (the carrier's lifecycle slot is already sealed by the first copy) before its options are read, so its nonce is
never adopted, and `__bugsee_bridge` (a non-configurable binding) stays the first copy's. So native passes to `drain` the nonce it gave the
copy whose launch ran FIRST in that document: with the document-start copy first and an injected copy later, the document-start copy's
nonce (the injected copy's own nonce gets `null` and `{kind:'drain_rejected'}` on the first copy's `onError`); with an injected copy first
(no document-start copy ran), the injected copy's. If the first copy was stopped and the second copy launches again (a retry after the
throw), that launch runs live but its rows land in its own private ring and can never be drained: `__bugsee_bridge`, `drain`, `control` and
`sink` stay the first copy's (stopped, inert) session. Native must not inject a second copy to restart capture in a document whose first
copy was stopped; a navigation (a new document, new bundle state) is the way. The bundle assumes one drain nonce per DOCUMENT, not per
WebView and not per copy. `control()` uses the current launch's token, which is the same nonce while native does not relaunch with another.

**Stated limits.** `drain` encodes with the `JSON.stringify` the bundle captured when it was evaluated: on a late page a `JSON.stringify` the page replaced BEFORE injection can make it fail (the answer is then the empty one while rows remain). A page that ran before the bundle may have tampered with built-ins or planted a fake `BugseeBridge` or
`__bugsee_bridge` (already true for late injection). `sink()` is callable by any page script, like `snapshot()`, and only says which transport is in use; `drain` needs the `controlNonce`, so a page that
has not seen the injected options cannot read or consume held rows. What a page does AFTER the bundle loaded cannot reach them either: the held rows live in a null-prototype list read with counted loops, the options are copied into null-prototype bags, rows are classified with string methods pinned at load before they are stamped, and the secrets are compared and built without any page-patchable built-in (section 12c). A page that tampered with built-ins (`Object.keys` and the like) BEFORE a late copy was injected can still see the options object as that copy reads it (the stated limit above; native's nonce and origin checks are the backstop), and a page-planted sink on a late Android page could still receive new rows. Where the host declares a `webkit` transport the sink exists from the start and nothing is held, so there is nothing to drain. A forged doorbell costs one rate-limited read.

## 12c. Threat model for the page: what is defended, and the stated limit (#859)

**Defended.** A script of the PAGE runs in the SDK's realm and owns every built-in. The bundle defends against what the page does AFTER it loaded (true of a
document-start copy, which runs before any page script). The nonces (the capture nonce stamped as `"n"` on every row, the control nonce, the native secret, the drain
secret), the JS-minted control token published on `hello`, the held rows, the ring, the per-global bridge slot, the host bridge handle and the live client are never handed to
page-patchable code. The rules the code follows on that path:

- No `for...of`, spread, destructuring of arrays, array/string/Object/JSON/Function method call, `RegExp`, or template coercion on a value that holds or is derived from a secret: counted loops, a null-prototype
  `SlotList` for the ring, rows classified with pinned string methods BEFORE they are stamped (a regex match updates the realm-wide `RegExp.lastMatch`/`$_`, readable with no patching at all).
- Prototype methods that must touch such a value are pinned at load as `@bugsee/util` intrinsics (`StringPrototype*`, `FunctionPrototypeBind`, `WeakMapPrototype*`, `ObjectPrototypePropertyIsEnumerable`) and applied with `ReflectApply`.
- Any object the SDK builds that holds a secret is null-prototype (options bags through `ownOptions`, the hello message, the bridge slot, the `launch()` progress record, the resolved launch options), so a read of an absent member, or a write of a new one, cannot reach a getter or setter the page planted on `Object.prototype`.
- Bindings a page can re-point after load are pinned: the global object (`PinnedGlobalThis`), the `Uint8Array` constructor, `crypto` and its `getRandomValues` (control token).

The proof is `packages/webview/src/launch-page-patch.test.ts`: the whole session (launch, held rows, flush, drain, control, late-port adoption, relaunch, stop) runs under traps
installed after the modules were loaded, and no trap may ever see a nonce, a secret member, a held-rows holder or the host bridge handle.

**The mask serialization** (the `snapshot()` pull and the `secure` payload) is built one prototype-less rect at a time, so a `toJSON` on `Array.prototype` or `Object.prototype` does not decide what native masks. The COLLECTION of the rects is not hardened against a page that patched array methods or DOM prototypes after load (`Array.prototype.map`, `getBoundingClientRect`, ...): that is not defended yet (#907), and is outside what this section defends.

**Stated limit.** An EVALUATED or late copy (injected after page script ran) runs after the page and cannot be protected from a page that patched built-ins beforehand; the pinned references it captures are
already the page's. Native's own checks (the nonce on every row, the origin checks on the late doorbell, the one-time token) are the backstop there. Also not defended: a page that supplies its own `BugseeBridge` before
native.

**Service manifests are not supported in the WebView SDK (#878).** `launch()` does not read the service manifests on the page-writable `__BUGSEE__` carrier. On the other platforms the application registers them; here the host is native and its script launches before any page code, so whatever a late copy would find there is the page's.

`maskSilentFrames`, once any launch of the document asked for it, holds for the later ones. The mask rects, and the envelope of each message down to its kind, are serialized without consulting a `toJSON` the page added to a prototype. That does not cover what is inside them: the payload of a capture row (`log`, `events.user`, `crash`, ...) and nested values such as `caps` in `hello` still consult it (#912). `launchWithSeams` is the seam entry, exported for embedders and tests: the page-facing `launch()` strips the seams and hands it a null-prototype bag.

**Not defended:** the blackout flag and its owner live on the page-writable carrier, and a page that patched `Map.prototype.get` or `set` can reach the SDK's blackout service (#906); the collection of mask rects relies on array and DOM built-ins (#907).

### When a `launch()` is ignored, and what `onError` hears of it (#878)

A `launch()` is a repeat, ignored, in two cases: (1) while another `launch()` of the same copy of the SDK module is still running, wherever the call comes from (a provider's `start`, a lifecycle listener, a carrier getter, `onError`); (2) after a launch has succeeded, until its `stop()` has released the session (a call from `onError` while `stop()` is still handing on held reports is therefore a repeat). Otherwise it starts a session: in particular a host may `stop()` and `launch()` from `onError` once `launch()` has returned.

**An `onError` handler is never called from inside itself.** This is enforced where the sink is wrapped, for every report the SDK makes in the WebView, not only those about ignored calls. It is kept per handler function: the same function given to two launches is one handler, and a different one (a page's `launch()` with its own) neither silences it nor is silenced by it. The guard is per copy of the SDK module: two copies that share one handler can each call it once from inside the other. **The cost:** whatever the SDK would report to your handler while it is running is DROPPED and not repeated: for example, every error of a `launch()` your handler itself makes with itself as `onError`. The work after a dropped report still runs. A report made after an `await` in the handler is not nested, and is delivered. Four reports that are otherwise made only once (`drain_rejected`, `late_port_rejected`, a rejected unauthenticated control message and the blackout warning) do not count as made when dropped: the next occasion reports them. The other once-only reports do.

**An ignored `launch()` is reported once per session through each `onError` handler.** A session ends with `stop()`, with a `launch()` that threw, or with the next accepted `launch()` (a second copy of the SDK module says it in two messages). Per handler, so that a `launch()` from page code, with no handler or one of its own, does not use up the application's report; after 100 different handlers in a session nothing more is told. One dropped inside the same handler does not count. The sub-frame script follows the same rules.

**Stated limits.** A handler is recognised by its function, so one that passes a NEW function as `onError` on every relaunch is not protected: make the handler once and pass that. Nor can the SDK end a loop that goes through a NEW report on each turn after your handler has returned. Two are known: a handler that calls, after an `await`, a method the repeat client refuses (each call is reported); and a handler that launches again after every failed launch, where the failing launch reports from a later task (a throwing `removeEventListener` during teardown does). Do not relaunch from `onError` without a limit. Also, a report made with the stack nearly full (page script can arrange that) may not reach the handler, and a once-only one then counts as made.

## 13. Deferred / open

- **Cordova, HarmonyOS** receivers + channels (D6). The **iOS (WKScriptMessageHandler) channel is BUILT on the
  JS side** — `createHostBridge` resolves a WKWebView handler with the same pin-on-first-resolve discipline as
  the Android interface; what remains is the iOS NATIVE receiver (`ios/sdk`, see `webview-bridge-ios.md`).
- **`profile` / `replay` / `screenshot`** streaming (native owns frames for now).
- **Originating-session re-propagation** + WebView↔native trace stitching polish.
- **Obscuring fidelity** parity audit vs legacy (edge cases: nested scroll, transforms, fixed elements).
  - **Coordinate convention — DECIDED (slice 4, refined by D9 composition):** `secure` rects are
    **document-absolute**. The obscuring SOURCE now produces pure VIEWPORT rects; the obscuring COMPOSER applies
    the offsets — the top frame's floored page scroll (`Math.floor(scrollX/scrollY)`), plus, for rects bubbled up
    from a sub-frame, that sub-frame's `<iframe>` offset (read fresh each compose). Legacy does the same, so the
    existing native masker (which subtracts `scrollX/scrollY`) maps them correctly. The slice-8 native receiver
    MUST treat incoming rects as document-absolute (not viewport).
  - **`.bugsee-show` opt-out — PORTED (slice 4):** the auto-detect secure-input selector excludes
    `.bugsee-show` so an app can keep a password/cc field visible, matching legacy.
- **Bundle-size budget number** (TBD once slice 1 lands).
- **Sub-frame secure-rect composition (D9 obscuring) — DONE.** Obscuring now runs in EVERY injected frame (the
  legacy `VIEWS_BUBBLE` port — `obscuring-composer.ts`): a sub-frame `postMessage`s its composed VIEWPORT rects up
  to `window.parent` (a JS↔JS bubble, distinct from the JS↔native bridge; `targetOrigin:'*'` is safe — rects are
  non-PII; accepted ONLY from a DIRECT child window, `source.parent === window`, or from a window a frame element of this frame holds (a same-origin child may replace its own `parent`), the latter looked up in a cache rebuilt only on start, a DOM mutation (or the backstop poll where there is no ResizeObserver) or a `load` heard at the document, with a cheap re-read of frames that had no window yet (an `<object>`), so a forged bubble costs at most one scan after each such change and none after (#784); one that cannot be placed on a frame element is masked whole unless its last report is literally empty, carries `h: 1` and neither `b` nor `m`, came in a real message event, and the frame is not stale; a sub-frame marks its own empty list `m: 1` while a child of its own may hold fields that list does not show, #780), each frame re-maps a child's rects by
  that iframe's offset (read FRESH each compose, so an intermediate scroll never goes stale; a removed iframe is
  GC'd), and ONLY the TOP frame adds the page scroll → document-absolute → posts `secure` + declares the
  `obscuring` capability. So the top frame reports the whole-page UNION, which native adds to its own mask.
  **A frame still loading its first document (#921).** Reading `contentWindow` of an iframe that has not navigated yet makes the engine create its temporary `about:blank`, where an injected frame script then runs for nothing (WebKit footprint and Chromium CPU grow with the frame count). Such a frame is **pending**: an `iframe` of the document itself (not in a shadow root, where its `load` can go unheard) with an `http(s)` `src`, no `srcdoc`, no `sandbox`, added after the script started, never yet read, with no `load` and no report. It is masked whole, and nothing is read from it. The first report from its window, or its own trusted `load`, ends that for good, and the reconciliation below runs in the same step; a document that cannot be read and has not reported by `load` is masked until it reports. A frame script in the initial `about:blank` marks its bubble (`b: 1`, between frame scripts only, not on the native wire), and such a bubble with no areas ends nothing: it may be handled after the real document has committed. One with areas (the page wrote fields into the blank, as after a `204`) is placed by field. Once pending, later attribute changes, a move or a second `start()` do not end it. If the frames cannot be listed at start, the rule is off.

  **A frame script's first report (#926).** An EMPTY set reported while the frame's document is still being parsed lifted the parent's
  whole-frame cover, and the fields put it back a moment later. Such a report is not sent: the first one leaves with a field, at
  `DOMContentLoaded` (heard on the window, capture phase, ahead of the page's listeners), at `load` (the browser's own events only, and the
  document is read again at that moment), or after 3 s. The bound keeps a parser stalled on a script, or a `document.open` never closed,
  from leaving the frame masked for good. A timer watches it, and any check of the page past the bound sends the report too. A page that
  cleared the timer (`clearTimeout` over every id), or replaced `setTimeout` before this script ran again after `document.open`, keeps a
  stalled frame covered until the parser gets on or something on the page changes. No animation frame is asked for: a pending request keeps
  an off-screen frame rendering in WebKit (#937). Not held: a parsed document, a script that receives no events (it must say
  `h: 0` at once), a parent-side attachment, and any report after the first.
  Where the wait cannot be set up, the report leaves at once.

  Limits. A frame nested in the held one is masked whole while it loads (#921), and that area counts as the first one: if the nested frame
  then turns out to hold nothing, the empty set leaves while the outer document may still be parsing (its fields are reported as they are
  found, as before #926). A field that exists only inside a `srcdoc` frame may
  not be parsed yet when the outer document is, so an empty set can leave first (also after a rewrite that writes such a frame). Also as
  before #926, for one message the set that ends the hold can lack a field already in the page: when it is composed while frames beside the
  field are still being reconciled (a loading frame next to a blank or `srcdoc` one), and after a rewrite whose field sits in a declarative
  shadow root or was written into an already attached frame.

  After a navigation the frame is masked whole from the old document's farewell (#896) until the new one reports; the previous document's
  areas are only left where no `pagehide` ran, which covers more, never less.

  **Same-origin frames with no script (#856) and their replacement documents (#893).** A readable child document that no script bubbled for is
  attached to from the parent, and the attachment speaks for THAT document only: a report from the window while it shows another (or an
  unreadable) document releases the attachment and is accepted, and a report for the same readable document is ignored (#881). An
  attachment whose frame turned unreadable, or whose window fired a trusted `pagehide`, is stale: the frame is masked whole until a report
  of its current document arrives (or a new same-origin document is attached to, or a back/forward-cache restore brings the attached one back);
  old areas are never kept. The same holds for a frame that reported through its OWN script (#896): its farewell (`pagehide`), honoured in every
  mode, masks it whole until a report of its next document, which may run no script at all (a readable one is attached to and lifts it; a farewell
  that arrives after that attachment, from a slower process, is ignored). KNOWN LIMIT, older than #896: where the browser stops waiting for a busy
  old process (measured in Chromium with a 1.5 s task), no `pagehide` runs, and an unreadable next document with no script keeps the old areas. With `maskSilentFrames` the
  parent does not attach at all (an attachment is no report: it cannot see into a closed shadow root or know a text input was a password).
  BEHAVIOUR CHANGE in the default mode (#893): a frame the parent had attached to, which then shows an unreadable document with no script of
  ours, is now masked whole until it reports. It used to be legible.
  KNOWN LIMIT: a framed page whose own earlier `pagehide` listener calls `stopImmediatePropagation()` hides the departure from the parent
  (Chromium runs window listeners in registration order, so a capture listener added later does not get ahead of it); if the frame then commits any document with no script (unreadable, or a readable same-origin one) and holds `load` back, the old areas stay
  pushed until a `load`, a DOM change or a pull. WebKit runs a later capture listener first and was measured correcting itself in about
  110-120 ms.
  Composition only ADDS rects → a malicious bubble can only OVER-mask, never leak. Native does **not** drop its
  legacy masking on the strength of that coverage (**D-A7**): the claim arrives from the page, so it cannot be
  allowed to reduce masking. Tested by `obscuring-composer.test.ts` + a real-iframe scenario in the
  conformance harness.
- **One `secure` message per pull (#962) — DONE.** Natives read the areas only with `snapshot()`; the message is a signal. While one is unanswered (at most 500 ms)
  the top frame neither composes nor posts for a change; the pull does all of it. If something was held back and no pull came, it re-signals 0.5, 1.5 and 3.5 s
  after the first signal, then stops. Fail-closed answers, the `snapshot` command and `pageshow` (persisted) are not held, and nothing is held before a page timer
  has been seen to run. Costs: a lost signal delays the mask by up to 500 ms when a later change was held back behind it (with none, nothing is posted again); a host that never pulls gets about one message per 500 ms on a changing page; a page that itself calls `snapshot()` or clears all timers cancels the re-signals;
  a lost follow-up pull or lost answer can only be closed by native.
- **Repeated EMPTY `secure` messages (#911) — DONE.** Native pulls on every `secure`, and frames loading made the top post the same set over and over.
  A `secure` message whose set is EMPTY, repeating an empty set native already has, is delayed until 250 ms after the last post or `snapshot()` answer, and posted then (an answer given while one is already waiting does not move it). Any other set is posted at once (except while a `secure` message is unanswered, #962 below), and the native `snapshot` command always posts at once. A fresh read, as a pull makes it (the same-origin child documents reconciled, the page's own fields re-read), must be empty too. Where page timers are missing or throwing, or the clock is broken, it is posted at once. A delayed post is lost only if the page clears or disables its own timers; the next compose after 250 ms then posts. A `snapshot()` answer counts as what native has. **Why only the empty set:** a repeat makes native pull again, and that later pull can read
  a newer position than the compose did; with anything to mask, holding repeats left fields bare longer (measured: 211 against 42 ms per CSS
  transition; on iOS a fixed field during a scroll). An empty set has nothing that can move, unless a child frame reported a field that is clipped out of its frame: then it is not held. **Why delayed, not dropped:** a lost or failed pull of the
  empty set can leave a host masking the whole view on a static page; the delayed post gives it another pull. The saving is therefore only on pages
  with nothing to mask.
- **Sandboxed frames and nested silent frames (#879) — DONE.** An `<iframe sandbox>` whose sandbox attribute lacks the `allow-scripts` token
  (case-insensitive, split on ASCII whitespace only as browsers do, an unreadable attribute fails closed) is masked whole UNTIL ITS CURRENT WINDOW
  REPORT WITH PROOF, in EVERY mode (the `maskSilentFrames` release rule plus the proof: a load or a farewell re-masks, a newer proven report lifts).
  **The proof (#895, owner decision: option 1).** iOS WKWebView runs injected user scripts even in a script-disabled frame but delivers them no events
  or timers (measured on 18.5 and 27.3: `dispatchEvent` does not throw and its listener is never called; no `scroll`, `message` or `setTimeout`
  arrives; `requestAnimationFrame` fires on 18.5 but not on 27.3; promises and observers do), so field rects reported from there cannot be kept
  fresh. Nothing on this path may rely on timers or `requestAnimationFrame`. A
  child composer fires a private event at its own window; only if it HEARS it does each report carry `h: 1`. A sandboxed or held frame is released
  only by a report carrying exactly that; a missing or other value (an older frame script included) keeps it whole. No option or platform check: an
  engine that delivers events gets field-by-field masking by itself. `h` travels between frames only, never to native (no wire change).
  **An unheard script says so (#904).** A frame's report from such a script carries `h: 0`, and the parent masks that frame whole, focus signal
  included, until a later report lifts it (only the number 0 marks, so an older or missing marker changes nothing for a normal frame). The
  parent accepts it even for a same-origin frame it had attached to (the unheard script fails the liveness probe, which is why it was dropped before).
  A page controls only what is said about its own frame: a document sandboxed without `allow-scripts` cannot run page script, so it cannot forge
  anything, and a page that can already reports what it likes about itself.
  **The late mark.** The parent reads the frame's document when a report is HANDLED, so with a busy parent an `h: 0` can be applied to the NEXT
  document of that frame (reproduced in WebKit). A readable document therefore stays whole against its own reports, EXCEPT one that carries the
  proof `h: 1` from ANOTHER script instance than the marked one (one instance asks whether it is heard once, so it never says both). Remaining
  case, over-masks only: the next document has no frame script (or one with no way to probe), so nothing proves it; it stays whole until the frame's
  next navigation to a document that reports or that the parent reads (a cross-origin one with no script stays whole).
  **The top frame (#904, owner decision).** An unheard TOP script publishes the whole view (one full-view area, `focused: true`, on push and pull, not
  offset by the scroll), reported once through `onError`. A real WKWebView refuses a page-world `evaluateJavaScript` there (`WKErrorDomain` code 4;
  measured on macOS and iOS, Playwright's `evaluate` is not refused): the host treats that as unreadable and masks the whole view (iOS does, #393).
  A bundle cannot be injected late into such a page at all, so on iOS this behaviour applies to the document-start copy only. A wrong verdict there blanks the whole video, so it needs TWO independent signs: the probe
  goes unheard, and the HTML parser says the document runs no scripts (`innerHTML` of a `<noscript>` yields an element only then; measured reliable in
  Chromium and WebKit at document start, in a late evaluated copy and after `document.open()`). The parser is asked once, and only in a `text/html`
  document (the XML parser of an XHTML page always makes elements). Where it cannot be asked (XHTML, or Trusted Types refusing `innerHTML`) the
  `(scripting: none)` media feature answers, asked again at each compose and once more when the document has loaded (WebKit answers no at document
  start). Wrapping or replacing event APIs does not satisfy the second sign. The first trusted `message`, `scroll`, `resize`, `focus`, `blur`, `load`, `pointerdown` or
  `keydown` proves the script is heard: the mask lifts and the field rects are pushed.
  A script that is NOT heard (reachable through a `Content-Security-Policy: sandbox` document, which shows the parent no attribute) also masks the
  frames nested in it whole, attaches to none of them (it would read one once, often its `about:blank`, and never hear it change) and, since no
  window `load` reaches it, watches `readyState` from `IntersectionObserver` callbacks on a detached element and posts once more at `complete`
  (bounded). Where nothing is injected (Android WebView / Chromium) such a frame never reports and stays masked whole (the known limit of
  document-start injection applies only to engines that do not inject into script-disabled frames). The parent-side attachment never reads a
  sandboxed frame (a same-origin one without scripts would otherwise "report" through the attachment and lift its own mask). The browser applies
  a changed `sandbox` attribute only at the frame's next navigation, so the composer follows a MORE restrictive attribute at once and holds a
  frame it has seen without `allow-scripts` under the rule above for as long as it keeps that browsing context, whatever the attribute says later
  (a proven report unmasks it by field; an element re-inserted in a later task is judged afresh). A `load` does not release the hold: Chromium commits an already started
  navigation with the old flags. Cost: such a frame, widened and then navigated to a document that nothing reports from, stays masked whole.
  A restriction added and widened again within one task is taken from the mutation records' old values. A `load` of the same document (a fragment
  navigation) counts as a load: a reporting frame stays whole until it next reports. Limit: a restriction widened before the composer started
  observing (before launch) is not known. The frame's own CSP
  (`Content-Security-Policy: sandbox`) is invisible to the parent; see the unheard marker above.
  `maskSilentFrames` is forwarded to the frame script (`launch({ maskSilentFrames })`, baked by
  native, any value but `undefined`/`false` is ON) and to full-bundle sub-frames, so a silent frame nested in a scripted cross-origin frame is masked.
  Silent, sandboxed or held, and stale (#893) frames are ONE set masked whole until a report covers them, with one coverage rule for the push, the
  layout check and the focus signal: no report covers a stale frame, and none without the proof covers a sandboxed or held one.
  Under `maskSilentFrames`, non-document `<object>`/`<embed>` (an image, a PDF) are masked whole too and never report (over-masking, accepted;
  follow-up #889).
- **Entry/origin attribution for sub-frame capture (logs/network) — DECIDED 2026-08-20: NOT NEEDED, because
  sub-frames do not capture. SUPERSEDED for `network` by `webview-subframe-capture.md` (#828): opt-in sub-frame network capture on its own sink, native-authenticated by frame info.** The question was posed before the sub-frame branch landed and is moot against
  the architecture that shipped: `launch()` returns early in any frame that is not the top one
  (`packages/webview/src/launch.ts`, "SUB-FRAME: obscuring only, and nothing else"). A sub-frame posts no
  `hello`, mints no control token, starts no capture, and reports `isLaunched() === false`. Its entire job is
  contributing secure-area rects to the top frame's composed union, and those travel frame-to-frame by
  `postMessage`, never to native. So there are no sub-frame log/network entries on the wire to attribute, and
  no `frame`/origin field is required in the envelope.

  Two reasons that is also the RIGHT shape, not merely the current one. D9 exists to keep Bugsee out of
  third-party content, and running a capture stack inside every ad / OAuth / payment iframe is the opposite
  of that. And each frame keeps its own `seq` from 0, so entries from N frames would collide in the ordering
  and dedup the sequence exists to provide.

  IF per-frame capture is ever wanted, the envelope field is the smallest part of the work: a sub-frame
  cannot receive control (`evaluateJavascript` targets the top frame), so it would have to stream entries UP
  to the top frame by `postMessage` — the obscuring bubble's shape — with the top frame re-stamping `seq`
  and forwarding. That is a design change, not a field addition, and it should be driven by a real request
  for per-frame attribution rather than by this note.
- **Machine-checkable envelope schema — DONE (slice 7).** The envelope's TS types live in
  `packages/webview/src/protocol.ts`; the cross-language artifact is `packages/webview/bridge-protocol.schema.json`
  (JSON Schema draft-07, shipped in the package), validated end-to-end by `webview-conformance.e2e.ts`. The
  per-`p`-payload INNER shapes (the serialized JSON inside each entry's `p`, keyed by FileType) remain
  TS-specified for now — a follow-up may add per-FileType payload sub-schemas if the native team wants them
  machine-checked too.
