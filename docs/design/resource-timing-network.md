# Sub-resource network rows from Resource Timing - design (DRAFT, phase 1, no production code)

**Status:** APPROVED with the amendments in section 13, which supersede any conflicting text below (issue #831). Decision it implements (owner, relayed 2026-12-26): "capture this regardless of the underlying platform or runtime". It reverses `packages/webview/README.md:107` ("Resource timing rows: not supported").
Paths are relative to the repo root; `legacy:` = `/Volumes/External2TB/Projects/Bugsee/webview-inject-script/src/`, `viewer:` = `/Volumes/External2TB/Projects/Bugsee/viewer/src/app/` (read-only), `android:` = `origin/main` of `/Users/alexeykarimov/Projects/Bugsee/android/sdk` (read-only). Every number marked "measured" came from throwaway Playwright / node / bun probes (not committed) run for this design on Playwright 1.65.1 Chromium, Firefox, WebKit.

## 0. Summary of decisions

1. One portable source, `createResourceTimingSource` in `@bugsee/capture`, a live `PerformanceObserver({type:'resource', buffered:true})`, behind a presence check. It is built by `installNetworkCapture` but reaches the client through a SECOND network provider (`createNetworkSourceProvider('network-resource-timing', ...)`, the #492 precedent), never through the umbrella, so the HTTP-error detector and APM spans never see these rows.
2. Dedupe by `initiatorType`, not by time: `fetch`, `xmlhttprequest`, `beacon` entries are skipped outright (they are exactly the transports the SDK intercepts). `other` entries (SSE everywhere, sendBeacon on Firefox/WebKit) are matched against a small table of URLs the SDK's own sse/beacon/webtransport/ws leaves and the #492 resource-error source already reported. A 2 ms window is measured to be unusable (section 2).
3. Two rows per resource (a `before` and a `complete`, same id), emitted together. A complete-only row renders wrongly in the viewer (section 3).
4. Marker: `mechanism: 'resource'` plus `custom.initiator` (the `initiatorType`). This is a contract change (one `NETWORK_MECHANISMS` value, the open `custom` object gains keys) and needs owner approval. Natives must forward it (Android re-tags everything `"webview"` today).
5. Everything goes through the unchanged provider: absolutize, body gate, user filter XOR default sanitizer.
6. Budgets: a token bucket and a per-session cap in the source, request-atomic, sized so resource rows stay under about 3 % of `maxDataSize` per recording window; in WebView frames the same rows are the lowest-priority class of the #828 frame budget.
7. Option `captureResourceTiming` (default true), a leaf under `captureNetwork` exactly like `captureWebSocket`. No new runtime switch key in v1.
8. Node and Bun do NOT install it (measured: nothing to see there). Workers install it (near-zero yield, but free). Edge self-skips.
9. Zero WebView bridge wire diff beyond payload content; no new FileType or system name; +about 3 KB raw / +1.3 KB gzip per bundle.

## 1. Where it lives and which runtimes get it

### 1.1 Placement

- `@bugsee/capture` is runtime-portable and already holds every network leaf plus the provider (`packages/capture/src/install-network-capture.ts`). The new file `packages/capture/src/resource-timing-source.ts` takes its environment (`PerformanceObserver`, `performance`, `now`, scheduler) as injected arguments, reached through `globalThis as unknown as {...}` casts like every other shared-tier file (CLAUDE.md "Runtime-adapter pattern"). No `node:*`, no DOM import.
- It extends `InterceptorBase<Record<NetworkStage, NetworkEvent>>` like the leaves (`packages/capture/src/sse-interceptor.ts:48`), so subscriber-presence drives activation: the observer exists only while the provider is started and is disconnected on stop (this is what makes the `captureNetwork` runtime switch release it).
- Why a second provider and not a umbrella leaf: the umbrella is what the HTTP-error detector (`createHttpErrorDetectionProvider(network.interceptor)`, `packages/webview/src/launch.ts:927`, `packages/browser/src/launch.ts` same) and APM http spans (`packages/performance/src/http-spans.ts:8`) subscribe to; a 5xx image would open a `http-error` report and a spurious APM span. The browser already solved this for failed element loads: `packages/browser/src/launch.ts:1907` registers `createNetworkSourceProvider('network-resource-errors', resourceErrorSource)` and the rationale is the file header `packages/browser/src/resource-error-source.ts:5-9`. The provider seam exists for exactly this (`packages/capture/src/network-provider.ts:281-286`; it inherits `controllingOption = CaptureNetwork`, `:165`, so the `captureNetwork` launch gate applies for free).
- `installNetworkCapture` gains an option `captureResourceTiming` (off unless exactly `true`; each launcher passes its own default) and returns an optional `resourceTiming: { source, provider }` next to `provider` (undefined when the option is not true or the engine has no resource observer). Launchers register it beside `network.provider` with the same gate. This keeps the #828 frame script cheap: the frame runtime already reuses `installNetworkCapture` "unchanged" (`docs/design/webview-subframe-capture.md` section 6 on branch `feat/828-frame-protocol`), so frames inherit the source by registering one more provider.

### 1.2 Per runtime

Each runtime calls `installNetworkCapture` in exactly one place today:

| Runtime | Install site | Gets resource rows? | Measured / reasoned yield |
|---|---|---|---|
| Browser top window | `packages/browser/src/launch.ts:1893` | Yes | `link`, `script`, `img`, `css`, `iframe`, `audio/video`, `other` (worker scripts) in all three engines |
| Electron renderer | runs `@bugsee/browser`'s `launchCore` (`packages/electron/src/launch-renderer.ts:12`) | Yes, free | same as browser; rows stream up over the existing renderer IPC path |
| WebView top frame | `packages/webview/src/launch.ts:916` (gate `:923`) | Yes | same as browser; native owns the ring (streaming store), see section 5 |
| WebView sub-frames | #828 frame script (not on `main`; `docs/design/webview-subframe-capture.md` sections 3.3, 6) | Yes, after #828 slice F2 | each frame has its OWN performance timeline (measured: the parent never lists the iframe's images), so only a frame-side observer can see them |
| Dedicated/shared/service worker | `packages/webworker/src/launch.ts:525` | Yes, nearly empty | measured: a worker's own observer sees its `fetch()` as `initiatorType:'fetch'` (skipped, the worker's own fetch leaf intercepts it); only `importScripts`/sub-worker (`other`) remain |
| Cloudflare / Vercel edge | `packages/vercel-edge/src/launch.ts:530` (Cloudflare re-exports it, `packages/cloudflare/src/launch.ts:16`) | Self-skips | workerd/edge runtimes expose no `PerformanceObserver`; presence check (`PerformanceObserver.supportedEntryTypes` includes `'resource'`) returns "unsupported". Not measured (no workerd locally) |
| Node | `packages/node/src/launch.ts:1251` | NO | measured on Node 24.14: `supportedEntryTypes` lists `resource`, and undici `fetch` produces entries, but ONLY `initiatorType:'fetch'` (already intercepted); `node:http` produces none. Installing an observer would observe a stream that is 100 % skipped |
| Bun | re-exports the Node composition (`packages/bun`) | NO | measured on Bun 1.5.0: `supportedEntryTypes` = `mark,measure,resource`, but a `fetch` and an `http.get` delivered ZERO resource entries |

So Node/Bun launchers simply do not register `resourceProvider` (a launcher decision, not a runtime probe, because Node advertises support it cannot usefully deliver). The owner's "regardless of platform" is honoured where resource timing has anything to say; the table is the evidence for the rest, and the doc should be revisited if Node ever times `http`.

### 1.3 Relation to APM and cross-origin attribution (do not double-observe wastefully)

- APM holds one live `PerformanceObserver('resource')` only when active APM is on (`packages/performance/src/resource-server-timing.ts:245` through `web-vitals/observe.ts`, which sets `buffered: true` itself). Everything else reads the BUFFER: `packages/performance/src/page-load.ts:128`, `web-vitals/lcp.ts:101`, `packages/browser/src/cross-origin-attribution.ts:153`, `packages/browser/src/stackless-error-context.ts:105`, `packages/browser/src/resource-error-source.ts:147,239`.
- v1 adds exactly one more observer. Entries are shared objects, observers each get their own queue, so the added cost is one callback per batch. Measured: observers do not interfere (an observer sees all 20 of 20 entries while another consumer shrinks the buffer, section 7).
- Recommended follow-up, NOT v1: lift the observation into a per-realm `resource-timing` tracker in the root of `@bugsee/trackers` (portable, registry-singleton like `packages/trackers/src/tracker-registry.ts:30`) that APM, attribution and this source subscribe to. `@bugsee/capture` does not depend on `@bugsee/trackers` today (`packages/capture/package.json:31-34`), so doing it now would add a dependency edge and an APM refactor to a feature slice. Record it as a follow-up issue.

## 2. Dedupe against intercepted requests

### 2.1 What the legacy script did and why it is not enough

`legacy:network/index.ts:156-208`: a captured fetch/XHR (`storeEntryForTiming`, `:210-229`, only `fetch`/`xmlhttprequest` starts are remembered) matches an entry when URL and `initiatorType` are equal and `|startTime diff| <= PERFORMANCE_CAPTURE_TIME_DISCREPANCY` (2 ms per the issue). A match becomes a `timing` stage for the intercepted id; everything else becomes a fresh `complete` row (`sendRequestTiming`, `:91-150`). Beacon, SSE, WebSocket were never matched.

Measured gap between the instant our wrapper would note a `fetch` and the entry's `startTime` (60 same-URL fetches, idle page): Chromium median 0.1 ms, max 2.3 ms (1 of 60 over 2 ms); Firefox p95 3 ms, max 16 ms (3 of 60 over 2 ms); WebKit median 1 ms, p95 5 ms, max 7 ms (24 of 60 over 2 ms, 40 %). A 2 ms window therefore produces a duplicate row for every missed pairing, i.e. up to 40 % of all polled API calls on WebKit, and the table of open requests must also outlive long polls. APM's own matcher uses 50 ms plus an ambiguity refusal (`packages/performance/src/resource-server-timing.ts:100-107`) and still has documented known limits (`:30-37`). A time window is the wrong tool for "do not double-report".

### 2.2 The rule (initiator first, URL table for `other`)

For every entry:

1. `initiatorType` in {`fetch`, `xmlhttprequest`, `beacon`}: SKIP. Those are the SDK's fetch, xhr and sendBeacon leaves (`packages/capture/src/install-network-capture.ts:92-116`). This also guarantees the SDK's own uploads never produce a row: browser uploads are `fetch` (and the SDK does not call `sendBeacon` anywhere in `packages/browser/src` or `packages/browser-utils/src`; checked by grep), so no `X-Bugsee-Internal` logic is needed (resource entries carry no headers anyway).
2. `initiatorType === 'other'` (SSE on Chromium and Firefox, sendBeacon on Firefox and WebKit, but also worker scripts, favicon): look the normalized absolute URL (fragment stripped, base = the realm base used by `absolutizeUrl`, `packages/capture/src/absolutize-url.ts`) up in a bounded LRU table (256 URLs, same bound class as `RESOURCE_ERROR_MAX_URLS`, `packages/browser/src/resource-error-source.ts:40`) fed by `onAny` on the sse, sendbeacon, webtransport and websocket leaves (through the umbrella: it is active whenever the provider is, so there is no extra patching) AND on the #492 resource-error source. Entry whose URL is in the table and whose `startTime >= noted performance.now() - 50 ms`: SKIP.
3. Failure-looking entries (`responseStatus >= 400`, or `0` with `transferSize === 0` on a same-origin URL) are held for one short scheduler tick (100 ms, injectable `Scheduler`) before the table lookup, because the #492 source reports the same failure and the ORDER of the `error` event and the observer callback is engine-dependent (measured, 404 `<img>`: Chromium observer first by 1 ms, Firefox and WebKit interleaved). After the tick the table decides. Without this hold the #492 row, our `before` and our `complete` would all appear for one broken image.
4. Everything else: emit.

Measured on the probe page (fetch same-origin, fetch cross-origin, XHR, sendBeacon, EventSource, WebSocket, worker fetch, service-worker-answered fetch, plus script/css/img/iframe/404 img):

| Engine | Entries delivered to the page | Skipped by rule 1 | Deduped by rule 2 | Emitted (true sub-resources) |
|---|---|---|---|---|
| Chromium | 14 | fetch x3 (incl. SW-answered and cross-origin), xhr, beacon (5) | sse (`other`) | link, 3 img (one 404, one cross-origin status 0), script, css, iframe, worker script `w.js` (`other`) |
| Firefox | 17 | fetch x3, xhr (4) | beacon (`other`), sse (`other`) | link x2, script, 3 img, css, iframe, `w.js`, `favicon.ico` (the browser's own request) |
| WebKit | 14 | fetch x3, xhr (4) | beacon (`other`) | link, script, 3 img, css, iframe, `w.js`, `sw.js` |

WebSocket never produced an entry in any engine (so there is nothing to dedupe; the SDK's ws leaf owns it). WebKit produced no SSE entry in the probe. Not measured: WebTransport (the rule covers it through the table anyway).

### 2.3 False-dup and false-drop risk (stated, not hidden)

- False drop (a real sub-resource we do not report): a `fetch`/XHR the SDK could not intercept (a library that captured the native `fetch` before launch, an XHR created in a same-origin child iframe) is skipped by rule 1, so it is NOT reported. Accepted, documented, bounded: it is the same coverage the existing fetch leaf has; the alternative (windowed matching) trades it for the measured 40 % duplicate rate. A cross-origin or same-origin `other` entry sharing a URL with an SSE connection within 50 ms is dropped: vanishingly rare.
- False dup: an `other` entry for a transport we intercept but whose URL string we noted differently (a redirect changes the final URL but `name` stays the requested one per the spec, so the requested URL is what both sides hold). A sendBeacon from a child frame is not in the parent's table (and not in the parent's timeline either).
- The service worker: a page `fetch` answered by a SW is `initiatorType:'fetch'` (measured, all three engines) and skipped; an `<img>` answered by a SW is `img` and emitted (`deliveryType` shows the cache when the engine provides it).

## 3. Row shape

### 3.1 What the viewer needs (read-only code reading; not run in a browser)

- `viewer:features/recording/shared/recording-network-types.service.ts:293` (and `:239`): when a request has no `before` stage, the group's timestamp is `constructDataWithNoFirstStage(timeStart)`, i.e. the START OF THE RECORDING, and `method` is never set (`constructDataFromBeforeStage` is the only place it is read, `:332`). Duration is `last.timestamp - this.timestamp` (`:487`), so a complete-only resource row is drawn as a bar from recording start to its completion with no method. That is the legacy iOS behaviour ("iOS synthesised the start row") and is why the issue asks for start + completion.
- With a `before` and a `complete`: offset and duration come from the two timestamps (`:487-512`); `custom.timings.duration` is only the fallback when the timestamps give a zero span (`:492-497`; it reads no other timing key anywhere: `viewer:core/types/recording.ts:246` types `timings` as `Record<string, number>` and nothing else reads it).
- Status: `statusCode = +responseStage.status` (`:307`); absent/0 gives `level 0` and the "n/a" text (`:133`, `:586-590`). So a MISSING status renders as n/a, never as an error (an error is `status 900` only for an `error` stage, `:310`). This is why an absent status must be OMITTED, not sent as 0 (0 also reads as falsy there, but on the wire and in the user filter an explicit 0 is a claim).
- `mechanism` is an opaque badge string (`viewer:features/recording/elements/network/elements-recording-network.component.html:51-54`) and only `ws`/`sse`/`webtransport` change the code path (`js-sdk-resource-normalize.ts:46-48`). A new value `resource` renders as a badge and takes the HTTP path with NO viewer change. `custom.initiator` and `custom.protocol` are unknown `custom` keys the viewer ignores today.
- Size: `sizeIn = max(complete.size)` (`:535`).

Viewer changes needed: none for correctness. Optional and out of scope: show `custom.initiator` and `custom.timings.*` (DNS/connect/TTFB breakdown) in the request details.

### 3.2 Emitted events (per entry that survives section 2)

Both events share `id`/`sequence` = `p<n>` (prefix `p`: `f`,`x`,`b`,`s`,`w`,`t` are taken by the leaves, and `r` by the #492 source, `packages/browser/src/resource-error-source.ts:538`, which would collide in one stream). `mechanism: 'resource'`, `method: 'GET'` (resource timing cannot tell; the legacy used GET, `legacy:network/index.ts:98`), `url` = entry `name`.

```
before   { timestamp: wall(startTime),   type: 'before',   ... }
complete { timestamp: wall(responseEnd), type: 'complete', size?, status?,
           custom: { initiator, timings, protocol?, renderBlocking?, delivery? } }
```

- Time base: `wall(t) = now() - (performance.now() - t)`, i.e. the injectable `now` that every other leaf stamps with (`packages/capture/src/fetch-interceptor.ts:482`) minus the monotonic age of the entry's own time. This is the same wall clock as the neighbouring rows (the legacy used a static `timeOrigin + startTime`, which drifts against `Date.now` after sleep or NTP steps, a hazard `packages/performance/src/resource-server-timing.ts:19-24` already documents) and is deterministic under injected clocks. `responseEnd` falls back to `startTime + duration` when it is 0.
- `before` is stamped at `startTime`, not `requestStart`: `requestStart` is 0 whenever Timing-Allow-Origin blocks detail (measured: cross-origin image, all timings 0), `startTime`/`responseEnd` are always exposed. `docs`/spec `network.md` allows a stack that cannot see the header-write moment to stamp `before` earlier and says the measured time then includes connection setup; the spec's `timings` object carries the breakdown.
- Emission is retroactive: the entry arrives after the resource finished, so both rows are posted at observation time with backdated timestamps (up to the resource duration, and for the `buffered` replay up to the page age). The chunk store tolerates this (`packages/core/src/chunk-capture-store.ts:337-352` appends to the current part and only clamps activity); the WebView `entry` envelope's `ts` is the record timestamp and `mono` is the post time (`packages/core/src/streaming-capture-store.ts:86`), and Android's router uses the entry timestamp verbatim (`android:library/.../BridgeCaptureRouter.java:400,427` "the JS event time is preserved"), but natives MUST NOT assume `ts` is monotonic per type (relay, section 8). Entries older than the recording window (resolved `duration`, default 60 s) are not emitted, so the start-of-page replay cannot push stale rows into a fresh window.
- `status`: set only when `responseStatus > 0`. Absent, 0, or `undefined` (WebKit, measured: `responseStatus` undefined in Playwright WebKit 1.65; Chromium 102+, Firefox 129+ supply it; cross-origin without TAO supplies 0 on most paths) leaves the key off. `statusText` is never set (the API has none).
- `size`: `encodedBodySize` when > 0 else `transferSize` when > 0, else omitted (never 0). `transferSize` includes headers and is 0 for cache and cross-origin-without-TAO, so the body size is the comparable number to the Content-Length-like `size` the other rows carry.
- `custom.timings` (ms doubles, the spec's `custom.timings`): the Android set, `android:.../WebViewWrapper.java:858-885` (`startTime, duration, connectStart, connectEnd, domainLookupStart, domainLookupEnd, requestStart, responseStart, responseEnd, secureConnectionStart, fetchStart, redirectStart, redirectEnd, transferSize, encodedBodySize, decodedBodySize`) plus `workerStart`; only finite numbers, no `timeOrigin` (the timestamps already carry the base). Size on the wire per resource: about 780 bytes for both events with all keys (measured, `before` 179 B + `complete` 599 B); about 350 B for the `complete` with the six informative keys. Decision: send the full set, they are what the Android script forwarded and what iOS wants; revisit if budgets bite.
- `custom.initiator` (string, `entry.initiatorType`, always), `custom.protocol` (`nextHopProtocol`, when non-empty), `custom.renderBlocking` (`renderBlockingStatus`, when `'blocking'`; measured: Chromium only, `blocking` for the stylesheet and script, `non-blocking` for images; undefined on Firefox/WebKit), `custom.delivery` (`deliveryType`, when `'cache'`, Chromium). None of these is read by the viewer or by Android's `fillCustom` (`android:.../BridgeCaptureRouter.java:521-545` copies only `headers`, `body`, `no_body_reason`, `error`, `timings`).
- No `custom.headers`, no `body`, no `no_body_reason` (not `null`: the whole subobject keys that do not apply are omitted, the spec says only `custom.timings` is allowed to be absent; the existing interceptors that omit them for connection rows set the precedent, `docs/design/sdk-design.md:855-880`).

### 3.3 Contract impact (needs owner approval; the pipeline brief says STOP on protocol changes)

- `NETWORK_MECHANISMS` (`packages/protocol/src/constants.ts:78-86`) gains `'resource'`, and `packages/protocol/upload-contract.schema.json:327` (`networkEntry.mechanism` enum) gains it; the drift test `packages/protocol/src/upload-contract.test.ts` pins the pair. The backend spec calls `mechanism` free-form (`specs` `sdk/reporting/bundle/network.md:9`), so no backend change; a `bugsee/specs` PR documents `resource` and `custom.initiator|protocol|renderBlocking|delivery` in `network.md` and `platforms/javascript.md`.
- `NetworkEvent.custom` (`packages/protocol/src/wire.ts:215-221`) gains four optional string fields; the schema's `custom` is already an open `object` (`upload-contract.schema.json:384-386`).
- Fallback without the contract change: reuse `mechanism: 'fetch'` like the #492 source (`packages/browser/src/resource-error-source.ts:536-545`) and carry the marker only in `custom.initiator`. Not recommended: a `fetch` mechanism row that was never fetched is exactly the confusion the marker exists to prevent, and `mechanism` is the discriminator the viewer already shows.

## 4. Redaction and filters

No bypass is added; the rows enter the unchanged provider (`packages/capture/src/network-provider.ts`):

- `absolutize` (`:66`): entry `name` is already absolute; `data:` URLs never appear in resource timing, `blob:` can.
- Body gate (`gateBody`, `:176`): no body present, a no-op.
- User filter XOR default sanitizer (`:210-222`): `setNetworkEventFilter` sees both events and REPLACES the default sanitizer, exactly as for every row (the per-stage veto granularity comment at `:196-210` applies: a filter vetoing by URL must veto both the `before` and the `complete`; document it in the README section that replaces `packages/webview/README.md:107`). Default sanitizer: `sanitizeUrl` over `url` (the strings an `<img src="...?token=...">` or a signed CDN URL carries: query params, `user:pass@`, matrix params, JWT/long-token shapes, `packages/protocol/src/url.ts:9-14`), `sanitizeServerText` over `statusText` (unused). `captureNetworkDefaultSanitizer:false` is honoured by the same code path.
- `captureNetwork:false` stops the provider, so the observer disconnects; the browser's own early buffer for #492 (`packages/browser/src/launch.ts:1093`) is unrelated.
- Residual risk to test, not to design around: resource URLs often carry identifiers in the PATH (avatars, `/users/42/...`), same class as fetch URLs; `urlSanitizer` (the public hook for `url` traces) does not apply to network rows today and is out of scope.
- Not applied: the `isInternal` header predicate (resource entries have no headers; the SDK's own requests are `fetch` and skipped by rule 1; the SDK's own `<script>` load, if it was loaded by tag, is a normal script row).

## 5. Volume and budgets

- Rows per resource: 2 events, about 0.8 KB together with the full timing set (measured JSON). A page with 300 images is about 240 KB.
- Today nothing in the store is per-kind: the chunk store evicts the OLDEST CLOSED PART across all types once the byte cap is hit (`packages/core/src/chunk-capture-store.ts:223-240`, browser default `maxDataSize` 20 MB, `packages/browser/src/launch.ts:231`; node 50 MB, `packages/node/src/launch.ts:196`; edge 10 MB). So "resource rows never evict intercepted rows" cannot rely on the store; it must be ensured at the source by keeping resource rows to a small share, and by priority where a second budget exists (frames).
- Source budget (request-atomic: both events of an entry are admitted together or not at all, so no row ever looks stuck, the same rule #828 uses, `docs/design/webview-subframe-capture.md` section 6):
  - token bucket: burst 100 resources, sustained `rate = clamp(0.03 * maxDataSize / (duration * 0.8 KB), 1, 10)` resources/s, i.e. at most about 3 % of `maxDataSize` per recording window (default browser: 10/s, 480 KB per 60 s window, 2.4 %); `maxDataSize` and `duration` come from the resolved options already read in the launchers (`packages/browser/src/launch.ts:303`);
  - per-session cap: 5,000 resources (about 4 MB cumulative emitted; the store window evicts what is old). Past the cap the source stays connected but drops, so a long-lived SPA keeps rows only for its first 5,000 sub-resources: if that proves wrong the cap becomes "per page navigation". Owner decision needed (section 11);
  - dropped rows are counted; the first drop per session is reported through the internal log, not `onError` (a flood is not an error).
- Priority: resource rows are the lowest class. In the browser/Electron/Node stores the 3 % ceiling is the mechanism. In WebView top the stream goes straight to native (`packages/webview/src/host-bridge-capture-store.ts:1-8`, the ring is native's), so native must treat `mechanism == 'resource'` as the first thing to drop under its own budget (relay, section 8). In WebView sub-frames (after #828) the frame budget is request-atomic per frame (section 6 of the #828 doc); this design adds a class to its `admit()`: a resource request is admitted only while the frame's used budget is below 50 %, intercepted requests are admitted up to 100 %, so a frame under pressure refuses resource rows first and never at the expense of intercepted ones. Frame rows are counted in the frame's rows-per-second and bytes-per-lifetime counters like any other `t:"network"` row.
- Buffered replay at start can deliver up to the 250-entry timing buffer at once; the burst of 100 plus the age filter bound that.

## 6. Gating and option name

- Launch value: new option `captureResourceTiming` (default `true`), a leaf under `captureNetwork`, in the exact shape of `captureWebSocket` (`packages/capture/src/install-network-capture.ts:55-60`, `packages/webview/src/launch.ts:194-199`, the fail-closed boolean resolve at `:906-914`). "Capture by default regardless of platform" is the default; the leaf is the opt-out. Rejected names: `captureNetworkResources` (ambiguous with request bodies/`captureNetworkBodies`), `detectResourceErrors` is the unrelated #492 option.
- Runtime switch: `captureNetwork` only (`control.config.capture`, `packages/webview/src/capture-switches.ts:27-35`; the `gateCaptureProvider` at `packages/webview/src/launch.ts:923` is applied to `resourceProvider` too, so native turning `captureNetwork` off stops the observer). No `captureResourceTiming` key in `CAPTURE_SWITCHES` and no change to `bridge-protocol.schema.json:314` in v1 (adding it later is additive: unknown keys are ignored by existing SDKs, `capture-switches.ts` header).
- Frames: the baked `capture` object of #828 (section 2.1) gains an optional `captureResourceTiming`; ABSENT means true, so a native that already bakes `captureNetwork:true` gets the rows without any native change. Staleness and the native-side authoritative gate are #828's (its section 2.2).
- Surfaces that mirror the option (all listed in the same style as `captureWebSocket`): `@bugsee/browser` launch options (`packages/browser/src/launch.ts:558`), `@bugsee/webview`, `@bugsee/webworker`, the `@bugsee/bugsee` umbrella options, docs.

## 7. buffered replay and the timing-buffer-full problem

- One observer with `buffered: true` replaces `getEntriesByType` at start; no second pass, no dedupe table needed for it (measured: Chromium and WebKit deliver each entry once; Firefox delivers `a.css` twice with start times 1 ms apart, a REAL second request by Firefox, so the two rows are correct and no key-dedupe is applied).
- `resourcetimingbufferfull` (default buffer 250): measured with `setResourceTimingBufferSize(5)` and 20 images in all three engines: the live observer received 20 of 20 (Firefox 21 incl. favicon), the buffer stopped at 5, a LATE `buffered:true` observer got only the first 5, and the `resourcetimingbufferfull` event fired 13/16/1 times. So the live observer is unaffected by the buffer being full; only the `buffered` replay and every `getEntriesByType` reader (the consumers listed in 1.3) are. The SDK therefore: never calls `setResourceTimingBufferSize`, never `clearResourceTimings`, never listens to `resourcetimingbufferfull` (the buffer belongs to the app; resizing or draining it would break APM, attribution and the #492 status lookup, which are the readers that can be starved by a full buffer today).
- A page that is full when the SDK launches late replays only the first 250 entries: documented limit (same as `docs/design/webview-subframe-capture.md` "already loaded pages").

## 8. WebView wire diff and native relays

Bridge messages: NONE. `p` is the `{timestamp,data}` network payload; `mechanism`/`custom` content is not constrained by `packages/webview/bridge-protocol.schema.json` (the schema validates the envelope; `p` is the payload object). `PROTOCOL_VERSION` stays as #828 sets it. `WIRE-CHANGELOG.md` gets an additive "Next release" note (new rows, new `mechanism` value). Frames reuse #828's `frame` envelope (`t:"network"`, section 3.3 of its doc) unchanged.

Native relays (for the mobile sessions via the owner; nothing is sent from here):

1. Android's router discards the JS mechanism (`android:.../BridgeCaptureRouter.java:43, 427, 473`: every row is tagged `MECHANISM = "webview"`) and copies only a fixed key set, so the marker is LOST until native forwards it: forward `mechanism` verbatim when it is `resource`, and `custom.initiator` (the spec's `custom` has no such key yet). Without it, rows still work, they just look like any other WebView row (degraded, not broken). iOS needs the same check (its router was not read here).
2. Do not assume `ts` is monotonic per type (rows are backdated by up to the resource duration).
3. Treat `mechanism == 'resource'` as the first class to drop under native budgets and in the frame flood policy (`docs/design/webview-subframe-capture.md` section 1.5: "frame rows must not evict or starve top-frame rows").
4. The legacy native `timing` stage handling stays for the legacy script; the bundle never emits `timing` stages here.

Bundle size (estimate, prototype measured): a bare prototype of the mapper (observer, skip rule, two events, 17-key timing copy) minifies to 1,207 B raw / 684 B gzip with esbuild. With the claim table, the deferral, the token bucket, the age filter and the intrinsic aliases the estimate is about 3.0 KB raw / 1.2-1.3 KB gzip in a real build. Shared dependencies (`absolutizeUrl`, the provider, the sanitizer) are already in both bundles (`docs/design/webview-subframe-capture.md` section 5 measured network capture alone at 41,991 B raw).
- Top bundle: +about 3 KB raw, inside the standing +4 KiB approval (`pipeline-brief.md`); `RAW_BUDGET` 292 KiB / `GZIP_BUDGET` 101 KiB, `packages/instrumentation-tests/test/webview-bundle.e2e.ts:167,286`; measure on a rebased branch and add the dated log entry.
- Frame script: the same +about 3 KB lands on top of #828's approved growth (frame budget about 66 / 24 KiB, to be set by #828 slice F3); it needs no approval of its own if the two land in the right order, but whichever lands second re-measures.

## 9. Spec and registry implications

- No new FileType (`packages/protocol/src/constants.ts` FileType list; `upload-contract.schema.json` pair): rows go to `network.json`.
- No `traces.system`/`events.system` name: `spec-drift.test.ts` does not apply.
- One protocol-pin change: `NETWORK_MECHANISMS` + `upload-contract.schema.json` (section 3.3), plus `custom` key types in `wire.ts`. This is the single item the brief classes as "STOP and report" until approved. A `bugsee/specs` PR documents it (`network.md`, `platforms/javascript.md`).

## 10. Test plan

Unit (Vitest, node + jsdom-free fakes; each entity through the mutator loop):
- Skip rule table: every `initiatorType` x {fetch, xmlhttprequest, beacon skipped; script, img, link, css, iframe, other emitted}; the `other` table hit/miss with relative, absolute, fragment-carrying URLs; the 50 ms start guard; LRU bound.
- Deferral: failure entry held, #492 row arriving before/after the tick, no row vs one row; injectable scheduler.
- Mapper: both events, shared id with prefix `p`, `status` omitted for 0/undefined/missing and present for 200/404, `size` precedence, `responseEnd` fallback, finite-only timings, absent `protocol/renderBlocking/delivery`, no `statusText`, no `headers/body`, wall-time derivation with an injected `now` and `performance.now`, age filter.
- Budgets: bucket refill, burst, per-session cap, request-atomicity (never a lone `before`), the 3 % derivation including tiny `maxDataSize`.
- Provider integration: gate by `captureNetwork`, observer disconnect on stop, restart after stop (no leaked observer), user filter replacing the sanitizer sees both events, `sanitizeUrl` on a token-bearing URL (reuse the detector URL corpus, `packages/capture/src/detector-url-sanitizer.corpus.test.ts`), `captureNetworkDefaultSanitizer:false` honoured, absolutize.
- Isolation: HTTP-error detector and APM span builder receive NOTHING from a 500 image (the reason for the second provider); the umbrella leaf set is unchanged.
- No PerformanceObserver / unsupported `resource` type / observe throws: no row, no throw, `resourceProvider` undefined.
- `captureResourceTiming:false` and the launcher matrix: browser, webview, webworker register it; node, bun, edge do not (an assertion per launcher test).
- Type tests: `NetworkEvent.custom` additions; `upload-contract` pair test for the new mechanism.

Real browser (Playwright in `@bugsee/instrumentation-tests`, Chromium, Firefox, WebKit; the probes in this design are the seed): the section 2.2 page, asserting per engine the emitted set from the table above (no fetch/xhr/beacon/sse/ws duplicates, one `before` + one `complete` per resource, status omitted where the engine/TAO gives none), a 404 `<img>` giving exactly one logical failure row in the presence of the #492 source (the ordering race, repeated), a cross-origin image without TAO (no status, no breakdown, still a row with a duration), a SW-answered `<img>`, `captureNetwork:false`, the 250-buffer-full page (live observer still complete, SDK never touches the buffer), a launch after load (buffered replay, age filter).

WebView: conformance e2e (`packages/instrumentation-tests/test/webview-conformance.e2e.ts`): the bridge messages stay schema-valid with `mechanism:'resource'` rows; `control` `captureNetwork:false` stops them and `true` resumes; the shipped-bundle boot guard (`webview-shipped-boot.e2e.ts`) still passes; bundle budget entries. Frames: after #828, a frame test posting resource rows over `BugseeFrame` with the budget class (refused first, atomic), and the baked `capture` object with and without `captureResourceTiming`.

## 11. Slice plan (effort, JS side)

| Slice | Content | Effort |
|---|---|---|
| R0 | This design, owner decisions (section 12), specs PR text | review only |
| R1 | Protocol pin: `'resource'` mechanism, `custom` key types, schema + drift test, `bugsee/specs` PR | 0.5 day (needs approval first) |
| R2 | `resource-timing-source.ts` + provider wiring in `installNetworkCapture`; skip rule, claim table, deferral, mapper, budgets; unit + integration + mutator loop | 2 days |
| R3 | Launchers: browser, webview top, webworker (and Electron renderer free), option `captureResourceTiming` on every option surface, `@bugsee/bugsee`; Node/Bun/edge assertions; README rewrite replacing `packages/webview/README.md:107`; WIRE-CHANGELOG | 1 day |
| R4 | Playwright e2e on 3 engines, webview conformance, size entry | 1.5 days |
| R5 | Frames (DEPENDS on #828 F2 landing: its `BugseeFrame` sink, `capture` options, request-atomic budget): add the `captureResourceTiming` bake key and the budget class, frame tests, frame size entry | 1 day |
| R6 | Fresh Opus review loop to zero findings, PR, CI | 1 day |
| Follow-up | trackers-level shared resource observer (APM + attribution + this), optional viewer detail view | separate issues |

Total about 7 days for the JS side. R1-R4 do not depend on #828; R5 does. The cocoa session wants this in the same beta as #828, so R2-R4 can ship on `main` first and R5 follows #828, with the top-frame behaviour usable on its own.

## 12. Open questions for the owner

1. Approve the contract change (`mechanism: 'resource'`, `custom.initiator|protocol|renderBlocking|delivery`), or choose the `fetch` fallback (section 3.3).
2. Skip `fetch`/`xmlhttprequest`/`beacon` outright (recommended; accepts that an un-intercepted fetch is not reported) versus windowed matching (measured 40 % duplicate risk on WebKit).
3. Per-session cap of 5,000 resources versus per-navigation; the 3 % share of `maxDataSize`.
4. Node/Bun excluded by measurement: agree.
5. v1 without a runtime `captureResourceTiming` switch key: agree.

## 13. Approved amendments (owner, iOS and Android reviews, 2026-12-26)

Specs PR: bugsee/specs#122 (merges first). Supersedes sections 3 and 6 where they differ.

- **Marker field.** `initiator` is a REQUIRED top-level field of the network event for `mechanism: "resource"` (iOS has no `custom` carriage; custom keys are dropped there). It replaces `custom.initiator`. `protocol`, `renderBlocking`, `delivery` stay in `custom` (optional, platforms may drop). `custom.timings` stays optional in `custom`.
- **Status.** Bridge: absent = unknown, never 0. Stored `network.json` for `resource`: omit when unknown; the viewer shows an absent status as n/a (`viewer recording-network-types.service.ts:133,586`). Other mechanisms' status-0 behaviour is a follow-up, not changed here.
- **Breadcrumbs.** `resource` rows never create breadcrumbs, HTTP-error reports or APM spans, on any platform (deliberate difference from the legacy iOS script). JS check: no path derives a breadcrumb from a network row (`grep` over `packages/*/src`: only `browser/src/signal-reports.ts` consumes network events, and it subscribes to the resource-ERROR source, not this one); rows travel through the second provider, never the umbrella. A test pins both.
- **Native de-dup key (`custom.urlKey`).** BRIDGE-ONLY: emitted only by the WebView launcher (an option of the source, off elsewhere), never in a report the SDK writes itself (browser, Electron, worker); native must not store or upload it. Value: first 16 lowercase hex chars (64 bits) of SHA-256 over the UTF-8 of `entry.name` with the fragment removed (from the first `#`), no other normalisation. `@bugsee/util` `sha256Hex` (`packages/util/src/sha256.ts:37`) is async and needs `crypto.subtle` (not on http pages), so a small synchronous pure-JS SHA-256 for short strings is added to `@bugsee/util`; the spec carries test vectors that unit tests reuse. iOS ignores the key. `before.timestamp` = the resource start; `status` present whenever `responseStatus > 0`. A test pins that a browser-capture bundle never contains `urlKey` and that the provider/store path does not add it.
- **Failed loads (implementation decision, supersedes the earlier "error stage" idea).** An entry the #492 resource-error source reported failing is DROPPED here, whatever its status (status >= 400, 0 or hidden), after the 100 ms hold. Writing it as an `error`-stage resource row would duplicate the #492 row (a refused connection is status 0 in Chromium, so the common failure would always double). An unclaimed hidden-status entry is a `complete` with NO status (the viewer shows n/a). In a WebView there is no #492 source, so nothing is claimed there. (bugsee/specs#122 documents this.)
- **Android legacy.** Legacy wrote one `complete` per resource (ts = start), native stored `webview` and dropped the initiator: the marker is new on Android, and the viewer now sees two stages with a real duration. Native-side dedupe against its own failed/host-answered rows uses `urlKey`.
- **Default.** One constant per launcher: owner decision 2026-12-26: `captureResourceTiming` default `true` in the browser, Electron renderer and workers (`false` opts out); `false` in the WebView (native opts in once it implements the timing model).
- **Caps** as approved: bucket burst 100 / 10 per s, 5,000 rows per session, about 3 % of `maxDataSize` per window; the cap is reported once via the SDK internal logger.
- **Frames (R5).** `s` increases in SEND order regardless of the backdated `ts` (native drops `s <= last s`); a test pins it.

- **Review round 1 amendments (2026-12-26).** (a) The 5,000 cap counts ROWS (two per resource). (b) The cap message goes through the launcher `onError` (capture has no internal logger); bucket drops are silent. (c) A claim keeps the time its request began (`at`, reset only by a new `before`) and a failure keeps its own `failedAt`, so a long-lived EventSource stays claimed. (d) Every held entry has its own 100 ms deadline. (e) A re-activation (WebView runtime switch off/on) ignores buffered entries that ended before it.

- **Native age check (coordinator, 2026-12-26).** Backdated rows are NOT safe on any platform today: iOS drops a network row older than about one part (roughly 1 s). Requirement (stated in bugsee/specs#122): native MUST accept `mechanism: "resource"` rows older than its current capture window, keeping their own time (clamping to the SDK session start is allowed); native keeps its strict age check for intercepted requests, which JS keeps stamping near send time (this change touches none of that path: the resource source is a separate provider). For frame rows (#830/#832) native clamps `ts` to now and drops rows whose `o` is outside the JS date range (|o| > 8.64e15).

- **Timing model (coordinator, iOS + Android agreed; full text in bugsee/specs#122 `network.md` "Timing model").** One clock: `before.ts = o + startTime`, `finish = o + responseEnd`, `complete.ts = finish`, `o = performance.timeOrigin` (injectable `timeOrigin` in the env; the fake clock in tests derives it from `now() - performance.now()`); `Date.now()` is not mixed in ON THE BRIDGE (native anchors it with the shared `mono`); STORED rows (browser, Electron renderer, worker) are anchored on the wall clock at write time instead, `ts = Date.now() - (performance.now() - entry time)` from one reading of both clocks per pair (specs#122 review: `o + time` drifts after sleep or a clock step against the neighbouring wall-clock rows). The detector hold (100 ms, img/script/link/media only) is capped at 256 held entries: the oldest beyond that is written at once, never dropped. `flushHeld()` releases every held entry at once (subject to the usual token bucket and caps) on `pagehide` (browser, Electron renderer) and on `stop()` (browser, worker); an abrupt kill still loses at most 100 ms of held entries. The `before` carries a REQUIRED top-level `finish` (schema: `if mechanism resource and type before then required finish`). The pair is posted back to back with ONE `mono` (core `pairedMono`: the WebView store marks a resource `before` as `open` and its `complete` as `close`; no other entry shares a reading); budgets and the user network filter admit or drop the pair as a unit (the provider makes a `complete` follow its `before`'s decision, drops a lone `complete`). The source applies NO session-start rule (clamp-off, 2026-12-26): native applies the session start in native time, and the WebView bridge sends every buffered entry, bounded by the burst and the session cap; the first (buffered) delivery is handled newest-finish first so the burst goes to the entries most likely inside native's session. Browser/Electron/worker keep the buffered waterfall. Today `mono` is already read at send time for every entry (`packages/core/src/streaming-capture-store.ts`, `mono: monoFor(record.type)`; `o` is the constant `performance.timeOrigin` there), so only `ts` is back-dated.
- **Review round 2 (2026-12-26).** A failure source never makes a later successful `other` load look claimed; claims and failures keep separate subscription maps; claim URLs are canonicalised with `new URL(...).href`; only `sse` and `beacon` claim (`ws`/`webtransport` never appear in Resource Timing); hold deadlines run on `performance.now()`; workers pass `maxDataSize`.
- **Review round 3 (2026-12-26).** A user filter that rewrites a resource `before` into an invalid one (no finite `finish`, `finish` < `timestamp`, changed `id`) drops the pair; the written `complete` always carries the `finish` the `before` sent as its timestamp and the pair's id. README/comment fixes (filter semantics, ws/webtransport do not claim, capture-switch row).
- **Coordinator decisions (2026-12-26, later).** (a) WebView default is OFF (`RESOURCE_TIMING_DEFAULT = false`): the native host opts in with `captureResourceTiming: true` once its SDK implements the timing model (an SDK without it stores the rows as `webview` and drops the back-dated ones); browser / Electron renderer / worker defaults are ON (owner decision, later the same day). (b) `finish` is BRIDGE-ONLY like `urlKey` (one `urlKey` source option adds both): the stored `network.json` schema does not declare it, and browser/Electron/worker bundles never write it (the complete carries the time); the provider validates `finish` only when a `before` carries it. (c) SUPERSEDED (2026-12-26, clamp-off): the WebView bridge no longer applies the session-start rule; native applies it in native time, and the bridge sends every buffered entry, bounded by the burst and the session cap. (Android measured style.css/pixel.svg finishing before the bundle existed being lost.)
