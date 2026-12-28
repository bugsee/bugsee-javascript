# WebView sub-frame network capture (parity with the legacy mobile scripts) - design

**Status:** APPROVED (owner and iOS session). Decisions: one extended frame script with capture dormant unless native passes `capture` (single mobile resource); no strict size cap (the frame budget growth to about 66 KiB is approved, raised measured and dated); protocol 2 as in 3.3; Android needs `WEB_MESSAGE_LISTENER` with no fallback, registered through the same androidx / reflection tiers as its document-start script; no nonce-script split is required (it is already guarded by `window === window.top`). Amendments folded in: derived message-size limit, LRU key table, outcome-worded flood rule with stage handling, request-atomic JS budgets, known limit for already-loaded pages. Section 9 below is superseded by these decisions. The design was settled before any code (sizes in section 5 were measured with throwaway prototypes, not committed).

Paths are relative to the repository root unless they start with `ios:` (bugsee-cocoa, `BugseeDev/BugseeLib/BugseeLib/Interception/WebView/`),
`android:` (`android/sdk/library/src/main/java/com/bugsee/library/interception/webview/`) or `legacy:` (`webview-inject-script/src/`).

## 0. Scope and the finding that sets it

The iOS session corrected the issue: the legacy iOS script never hooked console. Verified in three places:

- `legacy:index.ts:7-8, 28-35` builds exactly two features, `NetworkFeature` and `ViewsFeature`; `legacy:communication/index.ts:42-60` is its only sink (`BugseeJsListener`). `grep console` over `legacy:network|common` finds only the script's own `console.warn` of its own failures (`logging.ts:5-9`).
- The compiled iOS copy `ios:../injectScript.js` calls `console.warn` only for its own diagnostics; it hooks no console method.
- `.docs/2026-12-25-webview-injectable-bundle.md` (ios-387, "Behaviour changes") states the loss as "network and console", but the legacy script had no console source. On Android console never came from the script either: it came from native `WebViewChromeClientWrapper.onConsoleMessage` (`android:WebViewChromeClientWrapper.java:240-249`), which Chromium delivers for every frame.

So v1 scope is: **fetch, XHR and WebSocket rows (the `network` FileType) from same-origin, cross-origin and nested frames.** Console is out of v1; section 5 prices it.

**Android answer to "same regression?"**
- Legacy script: it ran in sub-frames when video capture was on (all-origins `{"*"}` document-start registration of the legacy script, gated only by `CaptureVideo`; `android:WebViewWrapper.java:1238` on `origin/main`). Its auto-launch (`legacy:index.ts:57-99`) installs network and views hooks in whichever frame evaluates it, and it posted through `BugseeJsListener` (`android:WebViewJSListener.java`), a `@JavascriptInterface` that every frame can reach with no frame identity. So legacy Android captured sub-frame network rows (video on).
- Current Android (`android:` paths are `origin/main` at ff519a46a, after Android #891; an earlier draft of this doc read a stale checkout): `WebViewUtils.getAdvancedWebViewScript` builds ONE all-frames script that wraps the full bundle and its bootstrap in a strict `if (window === window.top)` guard with a try/catch (`WebViewUtils.java:586-637`); every other frame runs only `bugsee-webview-frame.iife.js` (masking). The full bundle goes into every frame only when the frame script is missing or a placeholder (`:604-606`). It is registered for all origins (`WebViewWrapper.java:1200`). So Android has the same regression as iOS: a sub-frame masks but captures no network. The nonce TEXT is still part of the script every frame receives (the platform offers no per-frame text), but no code that reads it runs in a sub-frame (`WebViewUtils.java:603-605`), and the Android session's e2e `WebViewRealBundleFrameSplitE2ETest.aHostileSubFrame_cannotReadTheNoncesOrTokenThatSitInTheScriptText` passed with beta.11. **#828 does not rely on the nonce text being absent from sub-frames:** the frame script carries no nonce and `BugseeFrame` needs none.

## 1. Transport

### 1.1 Options

**(a) Relay through the parent chain by `postMessage`.** Rejected.

- Privacy: `window.postMessage` delivers to every `message` listener of the receiving window. Any script of any ancestor (the embedding page, an ad iframe that embeds your frame, a third-party tag) reads the child's URLs, headers, bodies. A payment or OAuth frame's traffic would leak to its embedder. The legacy script never exposed that (it posted straight to native). The existing secure bubble is allowed to use `postMessage` with `targetOrigin '*'` precisely because it carries only non-PII rectangles (`packages/webview/src/obscuring-composer.ts:35-36`); network rows are the opposite.
- No private channel exists: a `MessageChannel` port must itself be transferred through a `postMessage` that the parent sees; a cross-origin parent cannot be made to hide a port from its own scripts; intermediate frames of other origins sit in the chain for nested frames.
- Reliability: capture would depend on the top frame being alive and on every ancestor running our script. A frame under an uninstrumented ancestor (allowlist, failed injection) would capture nothing.
- It also needs a hardened receiver in the top frame (forged rows from any window that holds a reference: `opener`, siblings), with the same main-thread flood cost already open as #784 for the bubble.
- Unforgeable attribution is impossible: `event.source` identifies the window but the data is self-declared, and the nonce cannot be given to the child (requirement 4).

**(b) Each frame posts directly to native; native authenticates by platform frame info instead of a nonce.** Chosen.

### 1.2 Decision and shape

A **second, distinct sink** named `BugseeFrame` (the existing `BugseeBridge` sink is untouched and is never used by the frame script), carrying a **distinct envelope kind `frame`**. The frame script never receives `captureNonce` or `controlNonce`, never calls `BugseeBridge`, and sends no hello, control, secure or report.

Native rule (both platforms): accept a message from the `BugseeFrame` sink only if the platform says it did NOT come from the main frame, parse it as kind `frame`, require `t == "network"`, apply its own redaction and limits, and attach platform-verified origin. Everything else stays behind the nonce.

Defence in depth (recommended, both platforms): reject every `BugseeBridge` message whose platform frame info says it is not the main frame (iOS: free; Android: impossible on the `@JavascriptInterface`, see 1.4), and reject kind `frame` arriving on `BugseeBridge`.

### 1.3 iOS native changes (all APIs exist at the iOS 15 floor)

| Change | API | Available |
|---|---|---|
| Register a second handler on the same controller: `addScriptMessageHandler:name:@"BugseeFrame"` (page content world, same as `BugseeBridge`, `ios:BGSWebViewScriptInjector.m:27-28, 119-121`). It is reachable from every frame of the controller's web views. | `WKUserContentController` | iOS 8 |
| In `didReceiveScriptMessage:` (`ios:BGSWebViewInterceptor.m:1029-1040`, which today reads only `name`, `body`, `webView`) read `message.frameInfo`: `isMainFrame` (drop when YES on the `BugseeFrame` handler), `securityOrigin` (`protocol`, `host`, `port` of the SENDING document, set by WebKit, not by the page), `request.URL` (document URL, for display; origin for opaque documents). | `WKFrameInfo` | `isMainFrame`, `request` iOS 8; `securityOrigin` iOS 9 |
| `message.webView` selects the per-web-view session, nonce state and switches (shared controllers carry several web views, `ios:BGSWebViewInterceptor.m:1036-1040`). | `WKScriptMessage.webView` | iOS 8 |
| Injection flag: none. PR #393 already injects the frame script with `forMainFrameOnly:NO` at document start (`ios:BGSWebViewScriptInjector.m:128-134` shows the same pattern for the bundle). Only the frame script's launch call changes: it gains a `capture` option (2.1). | `WKUserScript` | iOS 8 |
| Optional later (slice 5): fresh options and an off switch per frame via `WKScriptMessageHandlerWithReply` (reply goes only to the sender frame) and `evaluateJavaScript:inFrame:inContentWorld:` with the sender's `WKFrameInfo`. | | iOS 14 |

`WKFrameInfo` has no stable public frame id, so native keys a frame by `(webView, securityOrigin, f)` and dedupes rows by `s` within that key and never trusts `f` for anything but collision avoidance.

**Tracked keys (duplicate suppression).** `f` is minted per document, so an iframe reload or ad rotation mints a new key. Native keeps a bounded table of keys per web view (recommend 64) and **never refuses key 65**: it evicts the least-recently-used key, and clears all keys when the main frame commits a new document. Accepted cost: a late duplicate from an evicted key may get through (it is a duplicate of the sender's own row, not a forgery of anyone else's).

### 1.4 Android native changes

The existing sink is `@JavascriptInterface` (`android:BridgeJsListener.java:21-32`, `WebViewJSListener.java`): it is reachable from every frame and tells the receiver NOTHING about which frame called. So (b) cannot ride it; it needs `addWebMessageListener`, which hands the receiver the platform-verified source. Android does NOT depend on androidx.webkit at runtime (`androidx.webkit:webkit:1.14.0` is `compileOnly`, `android/sdk/library/build.gradle.kts:620-623`): document-start registration is tiered, androidx only when the host bundles it, otherwise through boundary-interface reflection and then impl-class reflection (`android:WebViewDocumentStartInjector.java:17-30`, tiers at `:70-78`). `addWebMessageListener` must go through the same tiers, with the same feature test, or sub-frame capture stays off.

| Change | API | Available |
|---|---|---|
| Feature test: `WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)`; register `addWebMessageListener(webView, "BugseeFrame", rules, listener)` (androidx `WebViewCompat` when the host bundles it, else the boundary-interface reflection tier, as for the document-start script). `rules` = the same `{"*"}` (or the allowlist mapping, `android:WebViewDomainAllowlist.java:37-54`) the document-start script uses. Remove with `removeWebMessageListener` on destroy (same tiers). | androidx.webkit `WEB_MESSAGE_LISTENER` | androidx.webkit 1.3.0 (verified: `WebViewFeature.WEB_MESSAGE_LISTENER` javadoc, "Added in 1.3.0"; it "covers `addWebMessageListener` and `removeWebMessageListener`"). The minimum WebView (Chromium) version is UNVERIFIED: the javadoc does not state one; native must gate on `isFeatureSupported` at runtime and confirm on an emulator |
| Listener `onPostMessage(view, message, sourceOrigin, isMainFrame, replyProxy)`: drop when `isMainFrame`; require a string message (`message.getData()`); use `sourceOrigin` (a `Uri`, set by the browser process; for opaque origins expect "null", verify on device) as the attributed origin. Chromium injects the JS object `window.BugseeFrame` into every frame matching `rules` at document start, so the frame script posts with `window.BugseeFrame.postMessage(string)`. | same | same |
| Document-start injection already exists (Tier 1 androidx `addDocumentStartJavaScript` only when the host bundles androidx.webkit; Tier 2 boundary-interface reflection; Tier 3 impl-class reflection; else top-frame-only; `android:WebViewDocumentStartInjector.java:17-30`). | `DOCUMENT_START_SCRIPT` | androidx.webkit 1.9.0 (verified: `WebViewFeature.DOCUMENT_START_SCRIPT` javadoc, "Added in 1.9.0"); minimum WebView version UNVERIFIED (not stated by the javadoc); SDK minSdk 21 (`android/sdk/build.gradle.kts:94`) |
| Nothing to split: the all-frames script already runs only the frame script in sub-frames (see section 0). The frame script's launch call (the `capture` option, no nonce) is generated into that branch. | none | n/a |
| Optional later (slice 5): `replyProxy.postMessage(String)` answers the sender frame privately (fresh options, off switch); it lives as long as the frame. | `JavaScriptReplyProxy` | with `WEB_MESSAGE_LISTENER` |

**Degradation.** A host where `WEB_MESSAGE_LISTENER` is unsupported, or where no tier (androidx, boundary reflection) can register the listener, does not pass the `capture` option, and the frame script then captures and posts nothing. No fallback to `BugseeBridge` and no fallback to the parent chain, by design (the fallbacks are exactly the leaky or unauthenticated paths).

**Android notes agreed with the Android session (against `origin/main`).**
1. **Tiers.** For `addWebMessageListener` only two tiers are promised: the androidx tier and the boundary-interface reflection tier. The third tier (impl-class reflection) is best-effort for one-way calls and the listener callback is NOT built on it. Without one of the first two, sub-frame capture stays off.
2. **Order and the ring.** The frame script pins `window.BugseeFrame` at document start, so the listener object must exist before the script runs; Android verifies that order on an emulator (the boundary-interface tier included). The frame script keeps a small ring (64 rows) for a not-yet-attached object as the fallback and flushes it when the object appears after launch; the JS tests an object that appears after launch.
3. **Stop and relaunch on a loaded page.** Android keeps one listener per WebView (it does not remove and re-add it), so a frame may keep posting while the SDK is stopped, and native drops those rows. `BugseeFrame` is one-way: the JS never treats silence or a missing acknowledgement as an error, and has no path that waits for one.
4. **Defence in depth on Android.** Rejecting non-main frames on `BugseeBridge` is impossible (1.4). Kind `frame` arriving on `BugseeBridge` is rejected implicitly as an unknown kind and stays so.

**Android threading.** `onPostMessage` runs on the main thread: parse, check and enqueue only; do the capture-store write off-thread. This is the flood cost to budget for.

### 1.5 Threat model

Attacker model: any script that runs in some frame of the WebView (the page, an ad, a compromised third-party tag), possibly in a cross-origin frame, possibly a window that merely holds a reference to a frame.

| Threat | (b) outcome | Residual / required native behaviour |
|---|---|---|
| Forged rows from any reachable window | A window can post only from its OWN frame: the platform attaches the SENDER frame (`frameInfo` / `sourceOrigin`), not something the sender names. A frame cannot post "as" another origin. Same-origin frames can forge each other's rows, which they could already do by calling `fetch` themselves (same-origin = mutually trusted by the web platform). | A frame forges rows of its own traffic only. Exposure equals the legacy script's. |
| Forged rows from the TOP frame page script (no nonce on this sink) | `isMainFrame == true` on `BugseeFrame` is dropped; the top frame keeps its nonce on `BugseeBridge`. | Native MUST check the flag before parsing. |
| Cross-origin nested frames | Each nested frame posts directly with its own verified origin; no ancestor sees the data (the property (a) lacks). | none |
| Row spoofing (a frame claims a URL or id belonging to another frame) | Row `url`/`id` are content, not identity. Native keys by `(webView, platform origin, f)` and attaches the platform origin; the viewer never derives frame identity from the row. A frame colliding with another frame's `f` collides only inside its own origin key. | Native MAY attach the verified origin to the stored row (attribute); the stored row keeps the top-frame schema (requirement 1). |
| Forged types (`crash`, `events.user`, `log`, `secure`, control) | `t` must be `network`; kinds other than `frame` are not parsed on this sink; control and secure stay on `BugseeBridge` behind the nonce. | Native: enum check before routing. |
| Replay | No session secret exists on this sink, so replay is not a distinct attack: a frame can already send any row it wants, now or later. | Native drops `s <= last s` per `(webView, origin, f)` (cheap duplicate suppression; LRU table, see 1.3). |
| Flood / DoS (evict the real capture; main-thread cost) | Cost is paid by whoever floods, but eviction or starvation of top-frame capture is the real harm (same worry as `packages/webview/src/host-bridge.ts:59-66`). | Outcome required of native: **frame rows must not evict or starve top-frame rows** (iOS keeps time-based parts, not a count ring, so no "share of the ring" number is specified). Example mechanism: a per-web-view token bucket for `BugseeFrame`, separate from the top frame's. Native rejects a message over the limit it derives from the `maxNetworkBodySize` it passed (iOS: `max(1 MiB, cap x 6 + 64 KiB)`, since one body byte can take 6 JSON characters and the cap goes up to 1 MiB; Android's fixed `MAX_RAW_MESSAGE_CHARS` of 1 Mi chars, `android:WebViewBridgeConnection.java:98, 269`, must be derived the same way for frame messages). Stage rule: when a request's start row is dropped, native drops its later stages; when a start row was accepted, its completion must pass, so a request never looks stuck. The frame script's own budgets agree with this (6.1), and the frame never sends a row over the limit: a row over it that carries a body is re-sent WITHOUT the body (`custom.body: null`, `custom.no_body_reason: "size_too_large"`, the top frame's marker, `gateNetworkBody` in `packages/protocol/src/sanitize.ts`), so an admitted request's completion is never lost; a row that is STILL over the limit even without a body (response headers of a request whose start row nearly filled the ceiling) is re-sent REDUCED: every scalar field (url, status, ...) and the timings, no headers, no body, no error text, with the same `size_too_large` marker, so the request still completes and never looks stuck. Only a row over the limit even when reduced (a giant URL, which every stage of the request carries) is dropped, and then as a whole request when it was the first stage. |
| The nonce reaching a sub-frame | The frame script is built without any nonce, token, app token or session; the frame bootstrap is generated without those parameters (iOS `BGSBridgeBootstrap`, Android `appendAdvancedBootstrap`). The frame script never touches `BugseeBridge`. On Android the nonce text still sits in the all-frames script but no code reading it runs in a sub-frame (section 0); #828 does not depend on that. | Verified by a shipped-boot test that the frame bootstrap text contains no nonce. |
| A frame page reads the options | Options are baked into the launch call and readable by that frame. They contain no secrets by construction (2.1). | Schema-level: unknown keys are ignored silently (a newer native may pass more, e.g. `captureResourceTiming`) and secret-looking ones are never produced by native. |
| Hostile `window.BugseeFrame` / `webkit` replacement | The frame script resolves and pins the sink at launch (document start, before page scripts), declared transport only, no probing (same discipline as `packages/webview/src/host-bridge.ts:88-107, 173-182`). | none |
| Redaction bypass (`red: true` claimed) | `red` from a frame is self-declared. | Native MUST run its own redaction on frame rows regardless of `red` (as it does for top-frame rows, `host-bridge.ts:90-92`). |
| Forged timestamps (`ts`, `o`) from an unauthenticated frame | Frames carry no nonce, so `ts`/`o` are self-declared. | Native CLAMPS `ts` to the current time and DROPS a row whose `o` is outside the JS date range (`|o| > 8.64e15`). Real rows are unaffected: the frame runtime emits finite, in-range values only (a required unit test of the frame runtime, §7). iOS requirement. |
| Stale rows (a row replayed or held back) | A frame row is posted at the moment it is captured (a synchronous post from the interceptor's own callback; `ts` is stamped in the same callback). The only place a row can wait is the frame's small ring while the native object is not attached yet (1.4, Android). | Native MUST accept a non-`resource` `BugseeFrame` row up to 5 s old (the age is `now - ts`, the row's own timestamp, stamped in the same callback that posts it); Android today accepts only about 1-2 s, so it must exempt frame rows up to 5 s; dropping a row older than 5 s is a MAY (iOS does). Mechanism `resource` rows are exempt from the age rule. The frame side never sends what native may drop: when the ring flushes, rows older than 4 s (a 1 s margin) are DROPPED instead of sent (`FRAME_RING_MAX_AGE_MS`, `frame-sink.ts`, unit-tested). |
| HTTP-error report flood from forged 5xx rows | Frame rows are unauthenticated; where the host enabled HTTP-error detection, forged 5xx responses could flood a project with reports. | The cap is enforced in the DETECTOR (the report consumer), keyed by the verified origin: at most 5 reports per origin and 20 per SDK session (iOS; RECOMMENDED for Android). A row over the cap is still recorded in `network.json`; it just does not trigger a report. The bridge only passes the verified origin along. |

Native also logs/counts drops per reason for diagnostics (not user-visible).

## 2. Options, limits and redaction

### 2.1 How they reach a frame

Native bakes a JSON object into the frame script's launch call at injection, exactly as it does for the top bootstrap but WITHOUT secrets:

```js
BugseeWebViewFrame.launch({
  onError,                       // as today
  capture: {                     // absent => capture off (today's behaviour)
    transport: 'webkit' | 'android',   // REQUIRED, declared, never probed
    captureNetwork: true,
    captureWebSocket: true,
    captureNetworkBodies: true,
    maxNetworkBodySize: 163840,        // bytes; same fitting rule as the top bootstrap
    captureNetworkBodyWithoutType: false,
    captureNetworkDefaultSanitizer: true,   // iOS maps sanitizeNetworkData to this
    detectHttpErrors: false            // not supported in frames in v1 (no reports from frames)
  }
});
```

- These are the same option NAMES and defaults the top frame resolves (`packages/webview/src/launch.ts:190-222` for the options; body policy read at `:915-923` through `installNetworkCapture({captureBodies, maxBodyBytes, captureWebSocket})`; the redaction policy is applied in `packages/capture/src/network-provider.ts:171-222`: `CaptureNetworkDefaultSanitizer` fails closed to ON unless the value is boolean `false` (`:215-216`), body gating `:183-193`).
- No `appToken`, no nonces, no `reportTrigger`, no function-valued options (filters, `urlSanitizer`) cross: those are JS-only hooks that cannot be baked as JSON; frames use the DEFAULT sanitizer unless `captureNetworkDefaultSanitizer:false` is baked. Native then re-redacts anyway.
- **The application's `networkFilter` and other function-valued hooks do not run in frames (accepted limitation).** They are JS closures and cannot be baked into a frame. A page-JS-only filter therefore does NOT apply to iframe rows: an iframe event the application's JS filter would drop is still sent by the frame. To keep parity with top-frame rows, native MUST run its own host network filter/sanitizer (the native SDK's network-event filter delegate) on `BugseeFrame` rows, exactly as it does on top-frame rows, and drop what it vetoes. Default redaction (`red`/native redaction) is not a substitute for a veto.
- Fail closed: the frame resolves booleans with the existing `resolveFailClosedBoolean` rule: an invalid value turns the SOURCE off, never redaction off.
- `capture` is read once, guarded (getters / Proxies, like `frame.ts:131-143` reads only `onError` today). Only this object is added to what a page-reachable `launch` reads; the seams (`window`, `document`) stay unreadable from options (`frame.ts:136-142`).

### 2.2 Staleness and turning capture off (the #390-style runtime switches)

Baked options go stale (a reused content controller keeps the first launch's options: `.docs` ios-387 round-1 item 9). There is no control channel to a sub-frame (`evaluateJavascript` targets the top frame, `launch.ts:841-844`). Decision:

1. **Native-side gating is authoritative and mandatory.** Native drops `network` rows from `BugseeFrame` when its effective `captureNetwork` is off (the same state it applies to the top frame's `control.config.capture`, `packages/webview/WIRE-CHANGELOG.md` #730), per web view. The frame cannot override this. It ALSO drops frame WebSocket rows (`mechanism` `ws`) when the per-web-view `captureWebSocket` switch is off: the top frame lets that switch change independently of `captureNetwork`, and the frame keeps its launch-time hooks, so the gate must be native too.
2. The JS keeps capturing while native drops (cost: hook CPU, bounded by the frame budgets). This is acceptable for v1 and documented.
3. Optional slice 5 (efficiency, not correctness): native tells a frame to stop. iOS: reply handler / `evaluateJavaScript:inFrame:`; Android: `JavaScriptReplyProxy`. The frame exposes `BugseeWebViewFrame.setCapture({captureNetwork:false})`, which can only REDUCE below the launch value (effective = launch AND control, like `packages/webview/src/capture-switches.ts`); it needs no token because a page can already disable its own frame's capture by restoring `fetch`. It only reaches frames that already posted (native holds their reply handle), so it is never the gate.

4. **Fresh options for frames created later (REQUIRED native behaviour).** The bootstrap that carries the `capture` option is registered once per content controller (which may be shared by several web views: its bootstrap then carries the UNION of what its web views need, and the per-web-view native gating of items 1-2 drops what a given web view has off), so a controller first configured with capture absent or off would keep that bootstrap, and a later enabled web view would get no frame rows (native gating cannot enable hooks that never started). When the EFFECTIVE capture options change, native MUST re-register the frame bootstrap so frame documents created afterwards get fresh options, while a disabled configuration still installs no hooks. iOS: `WKUserContentController.removeAllUserScripts()` (it also removes the host app's own user scripts, and the controller has no per-script removal): snapshot `userScripts` first and re-add all of them in their original order (order matters at document start), with the new bootstrap in its place; Android: remove the registered document-start script (`ScriptHandler.remove()`) and add a new one with the new options (`WebViewCompat.addDocumentStartJavaScript`, or the reflection tiers of 1.4 on a host without androidx). iOS delivers this with bugsee-cocoa #390 (runtime switches, for the main and sub frames together); until then, on iOS a source that was off when the content controller was first prepared stays off in its iframes, while a source switched off later is dropped natively at once. KNOWN LIMIT: frames that already exist keep the options they were created with (native-side gating, items 1-2, stays authoritative for them); no row of a switch that is off is ever STORED (an existing frame may still SEND one; native drops it).

Masking has no switch in any of this (it never did): the `capture` object has no masking key, and the masking composer starts before and independently of the capture start.

## 3. Collision-free ids and the wire change

### 3.1 Why ids collide today

Network ids are per-interceptor counters (`f1`, `f2` ... in `packages/capture/src/fetch-interceptor.ts:290-296`; beacon `send-beacon-interceptor.ts:112`), restarting at 1 in every document. The top-frame row stream has a per-session `s` (`launch.ts:631-633`); iOS composes `<router uuid>-<page timeOrigin>-<wire id>`. Two frames of one page can share `timeOrigin` at coarsened timer resolution, and every frame starts counters at 1.

### 3.2 Decision: a self-declared random `f` in the envelope, wire ids untouched

- `f`: 16 lowercase hex chars (64 bits) from `crypto.getRandomValues`, minted once per frame document at launch (not a counter, per the iOS session). It is for collision avoidance only; with no CSPRNG the frame falls back to a mix of `Date.now`, `performance.timeOrigin`, a counter and `Math.random` (acceptable because `f` carries no trust; contrast `control-token.ts:1-16` where the same fallback would be wrong).
- The row's own `id`/`sequence` (inside `p`) is NOT rewritten: native composes `<router uuid>-<timeOrigin>-<f>-<wire id>` itself, so before/complete/error stages of one request still share an id inside one frame and the top frame's ids stay byte-identical.
- `s`: a per-frame monotonic counter from 0 (the top frame's `s` is per session; sharing it is impossible without a channel). Ordering across frames uses `ts`/`mono`+`o`, as native already maps time bases for entries.

### 3.3 Wire diff (precise)

New JS-to-native kind `frame`, on the `BugseeFrame` sink ONLY. Same member names as `entry` where they mean the same thing; no `n` (no nonce); adds `f`.

```json
{"b":2,"k":"frame","f":"9f3c1a0b7d2e44a1","t":"network","s":0,"ts":1766700000123,"mono":812.4,"o":1766699999000.5,"red":false,"p":{ ...the same payload a top-frame network entry carries... }}
```

| Field | Type | Required | Meaning |
|---|---|---|---|
| `b` | integer, current = 2 | yes | protocol version |
| `k` | const `"frame"` | yes | the distinct kind |
| `f` | string `^[0-9a-f]{16}$` | yes | random per-document frame id (self-declared) |
| `t` | const `"network"` | yes | v1 admits only `network`; the schema's `t` is the const `"network"` and is widened by a later wire version, not by receivers guessing |
| `s` | integer >= 0 | yes | per-frame sequence |
| `ts`, `mono`, `o`, `red` | as `entry` | yes | time base and provenance (`red` is advisory only) |
| `p` | object | yes | exactly the `entry` `network` payload (`{timestamp,data}`), so one native decoder serves both |

Not on the wire from a frame: `hello`, `control`, `secure`, `report`, `batch`, `bye`, `blackout`, `n`, `tok`, `tr`.

**Version bump.** `PROTOCOL_VERSION` 1 -> 2 (`packages/webview/src/protocol.ts:32`; `build/release-info.ts:54` reads it into `manifest.json.protocol`, which iOS's vendor script verifies). Compatibility evidence: both native receivers require only `b > 0` and ignore unknown kinds (`android:BridgeMessageParser.java:35-64`, `ios:BGSBridgeMessageParser.m:189-212`), and the handshake negotiates `min(hello.b, native)` (`android:BridgeHandshake.java:15, 39`, `ios:BGSBridgeHandshake.m:50-58`), so an older native that receives `b:2` hellos accepts version 1 and ignores `frame` (it also never opts in to frame capture, so no frame message is ever sent to it). Because opt-in is by the native `capture` option, no handshake capability is needed. `bridge-protocol.schema.json` gets a `frame` definition (`additionalProperties:false`, `t` const `"network"`) in `oneOf`, the top description's kind list, and the conformance harness gets a frame round-trip. `WIRE-CHANGELOG.md` gets the entry under "Next release".

Native may negotiate 1 when it does not know 2; the top-frame kinds are unchanged apart from `b`, and native that negotiated 1 parses them as before.

### 3.4 Several rows in one message (#915)

**Why.** Every message is work for the host's main thread. A page with 20 iframes making 400 requests posts 1,200 `frame` messages; with a 50 ms window 281, with 100 ms 217 (desktop Chromium, synthetic page). Holding with no delay (same task) gives 880, so the window is what helps. Saving on the phone: to be measured with a native prototype; the clearest benefit expected is shorter bursts.

**Opt-in.** `capture.frameBatchMs`, 1 to 250 (50 suggested). Absent or 0: the `frame` messages of 3.3, byte for byte. Native passes it only when it reads `frames`, so `b` stays 2.

**Wire.** `{"b":2,"k":"frames","f":..,"t":"network","o":..,"at":..,"end":true,"e":[{"s":..,"ts":..,"mono":..,"red":..,"p":{..}},..]}`. The shared members once; 1 to 64 rows in send order, the content of `e` at most 200,000 UTF-16 units (the envelope, under 200 units, comes on top: a native cap on the whole message must allow for it). `at` is `performance.now()` at posting; a `resource` row takes its age from `at`. `end` is true when some row ends a request (`complete`, `error`, `abort`, `close`), absent otherwise, and before `e`. **`f`, `at` and `end` are the frame's own claims and carry no trust**: `end` may choose a priority, never lift a limit.

**Rows in a list.** `s` rises across `frame` and `frames` together. The `before` and `complete` of a resource pair are adjacent (iOS remembers only the latest pair of a frame).

**Flush.** After the window (normally: see below); when the next row would exceed a limit; right after an `error` row or a `status` of 400 or higher (itself included), since native may open a report on it; on `pagehide`; when the document becomes hidden; on `stop`; and, if the timer never fired, with the first row after the window (or with the next row at all, where the page broke the clock so that the window cannot be told: in the list this costs an early send or a time stamp, never a row. Outside it, capture still reads the page's clock unguarded, and the sink's ring, which drops rows older than 4 s, cannot tell a finite jump of the page's `Date.now` from a real wait).

**Not held** (plain `frame`): while the document is hidden (timers slow to about 1 s and iOS would lose the row) or after `pagehide` until `pageshow`; without a `setTimeout` (one that throws or is not a function is found out by the first row, which leaves as a list of one); a row or pair over 200,000 units; and while `BugseeFrame` is not attached. The last one is why the sink's pre-attach ring still holds single rows: it counts 64 rows and ages each by its own time, and a list in it would carry an `at` from before the wait. Once attached the sink stays pinned, so a held list never meets a missing sink. `setTimeout` is taken at capture start, before page scripts. If the page breaks `performance.now` while rows are held, `at` is the newest held row's `mono` (a wait of about zero) and the list still leaves.

**Unchanged:** admission, the per-row ceiling and `s` are decided per row before it is listed. The sink carries no nonce and nothing about masking.

**How long a row really waits.** Normally the window: with 50 ms, a cross-origin iframe scrolled out of view waited 52 ms (median) and 53 ms (max) in headless Chromium and WebKit, the same as in view (not measured on a phone or a headed browser). There is no upper bound: **a blocked frame holds its rows for as long as the block lasts** (the timer cannot run), and they leave at the first chance after it, with the `ts` and `mono` of their capture. A second trigger would not help: the SDK runs only when the page lets it, and a row added to an overdue list already sends it.

**Accepted loss.** Rows still held are lost with the renderer, and a report native starts does not have them: normally at most the window. The frame has no channel from native, so there is no flush on request. A row held through a block reaches native late, where today it would have been posted before the block: iOS drops a network row whose `ts` is before its oldest open part (about 1 s) unless it accepts late frame rows as it does `resource` rows, which is **a condition for passing `frameBatchMs` on iOS**; beyond 5 s both natives drop a request's start.

**Native.** Android refuses `resource` rows on this sink today, so `at` only has a use there once it takes them; iOS ignores `end`. A list over 64 rows is dropped whole by both, and every row is charged to the budgets. `at` is always finite (a bad one would cost only `resource` rows). Parse `frames` and contain a bad element; apply age, budgets, `s` and row minimums per element; limits applied before parsing count one message, so keep a row cap and a character cap; a text search for the first `"type":"` sees only the first row, so use `end`.

## 4. Interaction with the sub-frame masking path (secure bubble, #784, #785)

- Masking is unchanged and independent: `frame.ts` still starts the composer first and stays fail-closed; the capture start happens after it, in its own `neverThrow`, so a capture failure can never stop or delay masking, and `stop()` of capture never stops masking (the only stop is the owner handle's, as today, `frame.ts:111-124`).
- The bubble stays the only frame-to-parent postMessage and stays non-PII (`obscuring-composer.ts:35-36, 41, 582`). Network rows never use it.
- No new switch: the `capture` option has no masking key, `captureObscuring` stays deprecated and ignored (`launch.ts:607-614`), and no code path may make masking depend on `capture`. A test asserts the composer starts with `capture` absent, present, invalid and throwing.
- #784 (OPEN: `onMessage` scans all frame roots before the cheap `isDirectChild` check, `obscuring-composer.ts:609-613`) is the same class of forged-message cost the parent-chain relay (a) would have multiplied; (b) adds NO new `message` listener on any window, so it does not make #784 worse and does not depend on it. Fixing #784 stays separate.
- #785 (CLOSED, composer start failure keeps the whole-frame mask): preserved. The capture runtime is started only after `composer.start()` and a thrown capture start leaves masking running and reports through `onError`.

## 5. Bundle shape and sizes

Baseline (this worktree, `pnpm --filter @bugsee/webview build`): full 297,402 B raw / 102,366 B gzip; frame script 18,764 B / 7,465 B (the README's "about 10 KB" is stale; budgets are `FRAME_RAW_BUDGET` 19.5 KiB / `FRAME_GZIP_BUDGET` 7.75 KiB, `packages/instrumentation-tests/test/webview-bundle.e2e.ts:303, 308`).

Option A, full bundle in a "sub-frame capture mode" (297 KB raw / 102 KB gzip parsed in every ad frame, plus the bridge, hello, control and client code that must never run in a sub-frame). Rejected: it contradicts the existing decision to keep Bugsee out of third-party content (`docs/design/webview-bridge.md` D9, sub-frame note at lines 360-372) and the `webview-shipped-boot` guard that the frame script carries none of the SDK.

Option B, extend the frame script with a capture-only runtime. Chosen. Measured with esbuild (minified, ES target chrome91/safari15, same entries, scratch prototype; the shipped tsup build is a few percent larger):

| Entry | raw B | gzip B | vs frame script |
|---|---:|---:|---|
| frame script as shipped logic (`src/iife-frame.ts`) | 19,061 | 7,668 | baseline |
| network capture alone (`installNetworkCapture`, all leaves, sanitizer included) | 41,991 | 14,343 | |
| **frame + network capture (v1)** | **60,139** | **21,387** | **+41.1 KB raw / +13.7 KB gzip** |
| network + console (`createConsoleInterceptor` + log provider + `parseStack`) | 67,284 | 23,897 | |
| frame + network + console | 85,757 | 31,163 | +66.7 KB raw / +23.5 KB gzip |

Estimate for the shipped v1 script: about 60 KB + 3 to 4 KB of glue (options resolver, frame id, `frame` encoder, sink pinning, budgets) = about 64 KB raw / 23 KB gzip, about 21 % of the full bundle (the frame script is 6 % today). By package (network-only prototype): capture 31 KB, protocol 16 KB (the sanitizers), core 14 KB (provider base, options container), util 3 KB, trackers 2 KB.

**Console, for the iOS owner's question: not free.** It adds about 25 KB raw / about 9.8 KB gzip on top of v1, mostly `parseStack` and the console interceptor, plus a second row type and the same per-frame forgery/flood surface for `log`. It would also need a wire change (`t` enum gains `log`) and native acceptance of `log` from frames. Cheap in code (the providers exist), not cheap in bytes or in privacy (console text is the field most likely to carry PII), so it needs a product decision; it is not in v1.

Packaging decision (DECIDED: one script): ONE frame script with capture dormant unless `capture` is passed (recommended: one artifact for both natives, one launch call, matches "only the launch call changes"), versus a separate third artifact `bugsee-webview-frame-capture.iife.js` that keeps the masking-only script at 19 KB for hosts that disable sub-frame capture. The masking code is shared in either case. Budget consequence: the frame budget rises from 19.5/7.75 KiB to about 66/24 KiB. This exceeds the standing +4 KiB-per-raise approval (#523 brief) and is a deliberate feature-sized growth, and the owner approved it (no strict size cap, only minified; the budget is raised measured and dated at slice 3) (and the "frame script carries none of the SDK" assertion in `packages/instrumentation-tests/test/webview-shipped-boot.e2e.ts:304` is rewritten to: no client, no bridge, no control/hello/handshake code, no nonce parameters, no `BugseeBridge` name).

Amended 2026-12-28 (#927): BOTH are shipped. The one script keeps its name and behaviour, and `bugsee-webview-frame-mask.iife.js` is added beside it for hosts that never capture in frames (49 KiB against 104 KiB; the masking is one source, `frame-launch.ts`). A host picks at injection, so a host that may turn capture on later injects the full one from the start.

## 6. How the frame runtime is built (for slice planning)

- Reuse, do not copy: `installNetworkCapture` and the network provider run unchanged. The providers need only `init({captureAggregator:{addEntry}})` and `start(optionsContainer)` (`packages/core/src/capture-provider-base.ts:23-60`); the frame supplies a 15-line aggregator that encodes `frame` envelopes and a tiny options container built from `capture`. No `createClient`.
- Sink: `createHostBridge` generalised by a `name`/shape (iOS `webkit.messageHandlers.BugseeFrame.postMessage`, Android `window.BugseeFrame.postMessage`), declared transport only, no nonce stamping, eager pin at launch, small ring (64) for a not-yet-attached Android object.
- Frame guards: the existing `isTopFrame` check (`frame-role.ts:11-21`) keeps the full bundle's role split; the capture runtime refuses to start in the top frame (the top frame's capture is the full bundle's).
- Per-frame JS budgets (advisory, not a trust boundary) are **request-atomic**: the budget decision is made when a request's first stage (`before`) is seen, and the frame remembers the verdict by request id. A request admitted keeps every later stage (`complete`, `error`, `abort`, amendments) even when the budget has since run out; a request refused drops all of its stages. So the frame never splits a request across its own drops and a request never looks stuck. The verdict tables never strand a STARTED request to make room: an HTTP request's verdict is forgotten only once it has finished (`complete`, `error`, `abort`) or has been silent for `INFLIGHT_TTL_MS` (5 minutes), a connection's (WebSocket, SSE, WebTransport, classified by the `mechanism` of its first row, which is `before`) only at its `close`; when a table is full of live entries a NEW start is refused (capture fails closed, nothing started is lost). Streamed `message` rows have a token bucket and byte budget of their own, separate from the request budget. The row-size ceiling agrees with the native derivation: the frame fits a row to `max(1 MiB, maxNetworkBodySize x 6 + 64 KiB)` characters, and `maxNetworkBodySize` is the same value native passed. The numbers (rows per second, bytes per document lifetime) are fixed in slice 2 from measurement.
- Hooks are installed through the existing carrier-singleton leaves (`install-network-capture.ts`, "patched exactly once") and the existing hook-release rules, so a page library that wraps `fetch` after us is handled as in the top frame (README "A page library that wrapped over the bundle is left alone").

**Known limit: pages already loaded when the SDK launches.** `evaluateJavascript` / `evaluateJavaScript` reaches only the main frame, so iframes that already exist at launch get capture from their next load; only frames created by a navigation or insertion after the document-start script is registered are covered.

**Agreed defence in depth (iOS and the coordinator):** native rejects `BugseeBridge` messages from non-main frames, and rejects kind `frame` arriving on `BugseeBridge`. Runtime gating (#390) is native-side (2.2).

## 7. Test plan

**Unit (vitest, jsdom/DOM tests next to the code; test-first and the mutator loop per standard):**
- frame envelope encoder: exact bytes, no `n`, `f` shape, `s` monotonic per frame, `t` only `network`.
- `f` minting: CSPRNG, all-zero draw handling, fallback path, two launches differ.
- `capture` option parsing: absent => inert and nothing posted; invalid value => that source off (never redaction off); hostile getter/Proxy options; `transport` missing => inert (no probing); unknown or secret-looking keys ignored.
- Sink pinning at launch: page replaces `window.BugseeFrame` / `webkit` afterwards => rows still go to the pinned sink; throwing getter on either name does not stop masking.
- Masking independence: composer starts and keeps its bubble whether `capture` is absent, invalid, throws at start, or capture `stop`s.
- Emitted `ts` and `o` are always finite and inside the JS date range (a hostile `performance.timeOrigin` is replaced by the wall clock); a row over the size limit that carries a body is re-sent with `custom.body: null` and `no_body_reason: "size_too_large"`, and one that is over the limit even without a body is dropped (the whole request when it was the first stage).
- Native-side requirements are native tests, listed for the receivers: the per-web-view `captureWebSocket` gate, the host network filter on frame rows, bootstrap re-registration on option change.
- Top frame: capture runtime refuses to start; full-bundle sub-frame path unchanged.
- Protocol: `PROTOCOL_VERSION` 2 in every builder; schema validates `frame` (positive and negative: `t:"log"`, `n` present, bad `f`, extra fields); the frame-id pattern equals the schema's `f` pattern.
- Budgets and shipped-boot: the frame script boots in a fresh isolate, exposes `BugseeWebViewFrame.launch`, contains no `BugseeBridge`, nonce, hello, control; floor scan (`scan-floor`) passes on the larger script.

**Real-browser Playwright (`packages/instrumentation-tests`, Chromium and WebKit, pattern of `async-origin.apis.browser.e2e.ts`):**
- Stand-in for native frame info: `page.exposeBinding` for the sink, whose `source.frame` is the true Playwright `Frame` (this models `WKFrameInfo.isMainFrame` / Android `isMainFrame` and origin faithfully: the page cannot influence it); the test's "native" applies the real native rules (drop main frame, `t == network` only, per-origin keys).
- Same-origin frame: fetch, XHR and WebSocket rows arrive with the top-frame network schema; ids prefixed by `f`.
- Cross-origin frame (two origins on different ports): same rows; the TOP frame's `message` listener, instrumented by the test, receives nothing (the privacy property that rejects (a)).
- Nested frames (top > A (origin 1) > B (origin 2) > C): rows from each level; an intermediate frame's listener sees nothing.
- Two sibling frames starting simultaneously: ids never collide after composition.
- Forgery: a frame script posts a `frame` row with `t:"crash"`, a forged `f` equal to a sibling's (same origin and `s` already seen: dropped by the `s` dedupe; a DIFFERENT platform origin with `s:0` is simply a new `(webView, origin, f)` key, accepted and attributed to ITS OWN origin, so it cannot touch the sibling's rows), and a 2 MiB message: native-side rules drop them; the top frame's page script posting on the frame sink is dropped (`isMainFrame`).
- Nonce: the frame's realm never contains either nonce (scan `window` own properties and the frame bootstrap text).
- Masking regression: the existing frame-mask scenarios still pass with capture on, and with capture failing at start.
- Off switch: `captureNetwork:false` baked => no hook installed; native gating drops rows while the frame still captures.

**Mobile e2e expectations (to hand to the mobile sessions):**
- iOS: a real page with a cross-origin iframe doing fetch/XHR/WebSocket yields `network` rows with mechanism `webview`; a nested frame too; the frame's rows carry the verified `securityOrigin`; `BugseeBridge` messages with `isMainFrame == NO` are rejected; frame rows rejected when `captureNetwork` is off for that web view; a flood from one frame does not evict top-frame rows; iOS 15 minimum is untested in CI today (`.docs` ios-387: "iOS 15 NOT run").
- Android: the same, through `addWebMessageListener`; a device/emulator without `WEB_MESSAGE_LISTENER` captures no sub-frame network and still masks; the frame bootstrap contains no nonce; `onPostMessage` with `isMainFrame == true` is dropped; opaque-origin frames (sandboxed `srcdoc`) are attributed "null" and still captured.

## 8. Slice plan and rough effort (JS side)

| Slice | Content | Effort |
|---|---|---|
| F0 | This design, decided: one script, budget growth, protocol 2 (owner and iOS session) | review only |
| F1 | Protocol: `frame` schema, builders, `PROTOCOL_VERSION` 2, WIRE-CHANGELOG, conformance round-trip | 0.5 day |
| F2 | Frame capture runtime: options resolver, aggregator shim, `f`/`s`, sink (`BugseeFrame`), budgets; wired into `launchFrame` after the composer; unit tests + mutator loop | 2 days |
| F3 | Bundle: frame script grows, budgets raised with the dated log entry, shipped-boot guard rewritten, floor scan, size report, README bootstrap contract updated | 0.5 day |
| F4 | Playwright e2e (same-origin, cross-origin, nested, forgery, privacy listener, masking regression), Chromium + WebKit | 1.5-2 days |
| F5 (optional) | Per-frame fresh options / off switch (`setCapture`, reply handler, reply proxy) | 1 day JS, native work separate |
| Review | Opus review loop (a feature of this size will take 2-3 rounds) | 1-1.5 days |

Roughly 5.5-7 working days of JS for F1-F4 plus review; F5 and console (a `log` row type, +25 KB, a product decision) are extras. Native work (not estimated here): iOS one handler + frame-info checks + gating + quotas; Android `addWebMessageListener` (through the reflection tiers) + the same checks.

## 9. Open questions (all closed: see the Status line)

1. One extended frame script (recommended) or a separate capture artifact?
2. Approve protocol 2 and the frame budget growth (about +45 KB raw / +14 KB gzip over today's frame script, beyond the standing +4 KiB approval).
3. Android: sub-frame network capture needs `WEB_MESSAGE_LISTENER`, registered through the same androidx / reflection tiers as the document-start script, with no fallback (DECIDED). The nonce-text split is NOT required (it is already guarded, section 0).
4. Native frame-row policy (token bucket values, the LRU table size) is native's; the required outcomes are stated in 1.3 and 1.5, and the JS budgets are advisory.
5. Console in frames: out of v1; if wanted later, it is a `t` enum widening (a further wire version) and +25 KB.
