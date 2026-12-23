# Async origin capture — giving stackless rejections a call site

Status: IMPLEMENTED in PR #176; this is the design that was built, and §11-§14 record where building it differed and what real engines taught. The as-built parts cite files (`packages/capture/...`, `scripts/async-origin/...`, `packages/astro/src/hydration.ts`, and so on) that exist once #176 has merged; this document and #176 are meant to land together, #176 first. Trigger: staging report BGSVIEWER-14 — an `unhandledrejection` whose
reason is `NotSupportedError: The element has no supported sources.` with `crash.json.exception.frames = []`.

## 1. The problem is real, and it is not in the SDK's parsing

`HTMLMediaElement.play()` on an element that cannot load rejects **from a media task, with no JavaScript on the stack**. The
`DOMException` is a genuine `Error` but its `.stack` is `undefined` (Chromium 156) — there is nothing to parse and nothing to
recover at detection time. The only place the call site exists is **the moment the API is called**.

It is not specific to `play()`. Measured with `probe.mjs` (this directory; headless Chromium 156.0.8078.4 and Firefox 151; WebKit
was not part of this probe; it was run later in the e2e, §12):

| Reason of the rejection | Chromium | Firefox |
|---|---|---|
| User code: `async` throw / `Promise.reject(new Error)` / `new Promise` + `reject(new Error)` | frames, call site named | frames, call site named |
| User code: `Promise.reject('str')` / `Promise.reject()` / `Promise.reject({..})` | **no stack** (not an Error) | **no stack** |
| Platform API, rejected **synchronously** during argument validation (bad constraints, bad URL, bad algorithm name, bad key data, `OffscreenCanvas(0,0).convertToBlob`, `RTC.setRemoteDescription(bad)`, `permissions.query(bogus)`) | frames, call site named | frames, call site named |
| `fetch` network failure (`TypeError: Failed to fetch`) | frames, call site named | frames, call site named |
| Platform API that fails **later, asynchronously** | see §2 | fewer, see §2 |

**Conclusion: user-code rejections of `Error`s need no Promise patching** — their stack is created in user code and survives to
`unhandledrejection`. Only (a) non-`Error` user rejections and (b) platform async failures lack a location.

## 2. The stackless set (measured)

`frames = 0` means the reason's `.stack` is absent or only `Name: message`.

| API | Reason | Chromium | Firefox |
|---|---|---|---|
| `HTMLMediaElement.play` | NotSupportedError | **stackless** | has call site |
| `Clipboard.readText` / `writeText` (and `read`/`write`) | NotAllowedError | **stackless** | (did not reject in the probe) |
| `WakeLock.request` | NotAllowedError | **stackless** | (did not reject) |
| `ServiceWorkerContainer.register` | TypeError | **stackless** | **stackless** |
| `RTCPeerConnection.addIceCandidate` (state error) | InvalidStateError | **stackless** | has call site |
| `FileSystemDirectoryHandle.getFileHandle` (after an `await`) | TypeError | **stackless** | has call site |
| `HTMLImageElement.decode` | EncodingError | **stackless** | **stackless** |
| `BaseAudioContext.decodeAudioData` | EncodingError | **stackless** | **stackless** |
| `FontFace.load` | NetworkError | **stackless** | **stackless** |
| `FontFaceSet.load` (bad shorthand) | SyntaxError | **stackless** | has call site |
| `MediaDevices.getUserMedia` (device not found) | NotFoundError | **stackless** | **stackless** |
| `Worklet.addModule` (`CSS.paintWorklet`) | AbortError | **stackless** | (threw synchronously) |
| `createImageBitmap` (undecodable) | InvalidStateError | **stackless** | **stackless** |
| `Body.json` (invalid JSON) | SyntaxError | (no rejection seen) | **stackless** |
| dynamic `import()` failure (404 / syntax error) | TypeError / SyntaxError | **stackless** | **stackless** |
| `WebAssembly.compile` / `instantiate` | CompileError | 1 frame, **no user frame** | has call site |
| `structuredClone` inside a `.then` | DataCloneError | 1 frame, **no user frame** | has call site |

The pattern: **the more asynchronous the failure (media tasks, permission prompts, network/decoder work, workers), the less
likely a stack exists, and Chromium is much worse than Firefox.** WebKit was measured later, in the e2e (§12): `HTMLMediaElement.play()` is stackless there too (Chromium-like: the e2e's call-site frames come from the wrapper, not from the engine), and WebKit also eliminates tail calls, which is why the e2e scenarios are non-tail on purpose. Do not read it as "like Firefox", whose `play()` row above has a call site.

The last two rows are NOT part of the set the wrapper fixes: `structuredClone` is synchronous (its `DataCloneError` is thrown inside the
caller's own `.then`, not from a platform task), and a `WebAssembly.*` failure has a frame, only none of the application's. Neither is
wrapped.

`import()` is syntax, not a function — it **cannot be patched**. Its message already carries the URL
(`Failed to fetch dynamically imported module: <url>`), which is the useful part.

## 3. The complete candidate list

Every promise-returning method declared in TypeScript's `lib.dom.d.ts` (6.0.3): **80 interfaces, 187 methods** (the generator also finds
the stream readers/writers, `ReadableStream.cancel/pipeTo` and `LockManager.request`, which the hand-made list below omits; all eleven are
classified `off`). The list below is the original hand-made one; the generated snapshot is `packages/capture/spec/dom-promise-methods.snapshot.json`
and the classified table is `packages/capture/src/async-origin-table.ts`. A method that can
reject without a stack is any of these whose failure is not argument validation. This list is the patch table's source of truth
and must be regenerated, not hand-maintained (§5).

```
AudioContext: close,resume,suspend
AudioDecoder: flush            AudioEncoder: flush
BaseAudioContext: decodeAudioData
Blob: arrayBuffer,bytes,text
Body: arrayBuffer,blob,bytes,formData,json,text            (mixin → Request.prototype, Response.prototype)
CSSStyleSheet: replace
Cache: add,addAll,delete,keys,match,matchAll,put
CacheStorage: delete,has,keys,match,open
Clipboard: read,readText,write,writeText
ClipboardItem: getType
CookieStore: delete,get,getAll,set
CookieStoreManager: getSubscriptions,subscribe,unsubscribe
CredentialsContainer: create,get,preventSilentAccess,store
CustomElementRegistry: whenDefined
Document: exitFullscreen,exitPictureInPicture,hasStorageAccess,requestStorageAccess
Element: requestFullscreen,requestPointerLock
FileSystemDirectoryHandle: getDirectoryHandle,getFileHandle,removeEntry,resolve
FileSystemFileHandle: createWritable,getFile
FileSystemHandle: isSameEntry
FileSystemWritableFileStream: seek,truncate,write
FontFace: load                 FontFaceSet: load
GPU: requestAdapter            GPUAdapter: requestDevice
GPUBuffer: mapAsync            GPUDevice: createComputePipelineAsync,createRenderPipelineAsync,popErrorScope
GPUQueue: onSubmittedWorkDone  GPUShaderModule: getCompilationInfo
GamepadHapticActuator: playEffect,reset
HTMLImageElement: decode
HTMLMediaElement: play,setMediaKeys,setSinkId
HTMLVideoElement: requestPictureInPicture
IDBFactory: databases
ImageCapture: getPhotoCapabilities,getPhotoSettings,grabFrame,takePhoto
ImageDecoder: decode
LockManager: query
MIDIPort: close,open
MediaCapabilities: decodingInfo,encodingInfo
MediaDevices: enumerateDevices,getDisplayMedia,getUserMedia
MediaKeySession: close,generateRequest,load,remove,update
MediaKeySystemAccess: createMediaKeys
MediaKeys: getStatusForPolicy,setServerCertificate
MediaSession: setCameraActive,setMicrophoneActive
MediaStreamTrack: applyConstraints
NavigationPreloadManager: disable,enable,getState,setHeaderValue
Navigator: requestMIDIAccess,requestMediaKeySystemAccess,share
NavigatorBadge: clearAppBadge,setAppBadge
NavigatorLogin: setStatus
OfflineAudioContext: resume,startRendering,suspend
OffscreenCanvas: convertToBlob
PaymentRequest: abort,canMakePayment,show
PaymentResponse: complete,retry
Permissions: query
PushManager: getSubscription,permissionState,subscribe
PushSubscription: unsubscribe
RTCPeerConnection: addIceCandidate,createAnswer,createOffer,getStats,setLocalDescription,setRemoteDescription
RTCRtpReceiver: getStats
RTCRtpSender: getStats,replaceTrack,setParameters
ReadableStreamGenericReader: cancel
RemotePlayback: cancelWatchAvailability,prompt,watchAvailability
Scheduler: postTask,yield
ScreenOrientation: lock
ServiceWorkerContainer: getRegistration,getRegistrations,register
ServiceWorkerRegistration: getNotifications,showNotification,unregister,update
StorageManager: estimate,getDirectory,persist,persisted
SubtleCrypto: decrypt,deriveBits,deriveKey,digest,encrypt,exportKey,generateKey,importKey,sign,unwrapKey,verify,wrapKey
VideoDecoder: flush            VideoEncoder: flush            VideoFrame: copyTo
WakeLock: request              WakeLockSentinel: release
WebTransport: createBidirectionalStream,createUnidirectionalStream
WindowOrWorkerGlobalScope: createImageBitmap,fetch         (mixin → Window / WorkerGlobalScope)
Worklet: addModule
```

Not in `lib.dom.d.ts` but real: `window.show{Open,Save}FilePicker`, `showDirectoryPicker`, `queryLocalFonts`, `Notification.requestPermission`,
`Document.fonts.ready`, `ServiceWorker`/`Client.postMessage` (no promise), `WebAssembly.{compile,instantiate,*Streaming}`,
`navigator.{bluetooth,usb,hid,serial}.*`, `Atomics.waitAsync`, `Response`/`Request` bodies, `structuredClone` (sync).
Add them by hand with a source note.

## 4. Design (v2 — revised after an independent review, §9)

There is no hook at the origin other than the call (`ReportingObserver`, `PerformanceObserver`, `console.createTask`,
`Error.prepareStackTrace` were checked: none yields anything for a media-task rejection), so the SDK wraps each listed method.

### 4.1 The wrapper

The trap that shapes everything: **attaching ANY reaction to a promise marks it handled**, so a side branch
(`p.then(noop, record)`) silently disables `unhandledrejection` for the app. The wrapper therefore returns a derived promise through a **pristine `then`**, and falls back to a no-reaction mode only when no
pristine `then` exists (§4.1a):

```ts
// derived mode: return a DERIVED promise (same reason object) built with a PRISTINE then; key the origin by reason
const origin = { error: new Error(), target: this, method };      // stack formatted lazily, only on failure
const p = original.apply(this, args);
if (!isThenable(p)) return p;
const then = pristineThen(p);                                     // §4.1a — NEVER the global Promise.prototype.then
if (then !== undefined) return then.call(p, undefined, (r) => { if (isObject(r)) byReason.set(r, origin); throw r; });

// fallback (no pristine then available): attach NO reaction; key the origin by the returned promise
const p = original.apply(this, args);
if (isObject(p)) byPromise.set(p, origin);
return p;                                                         // look up with event.promise
```

Why this shape (measured, Chromium 156 and Firefox 151):
- With zone.js 0.14.10 / 0.16.3 loaded, plain `p.then` returns a `ZoneAwarePromise` and the derived promise's rejection **never reaches
  `unhandledrejection`**; a bare native `play()` rejection still does. A pristine `then` (§4.1a) gives a native derived promise, the
  event fires with the same reason object, and the lookup by reason succeeds (Chromium and Firefox, bare and native `await`).
- The no-reaction fallback only locates a **bare** `p` (`event.promise === p`). `await v.play()`, `play().then(...)` and a
  downleveled `__awaiter` all surface a different `event.promise`, so the lookup misses (measured everywhere). It is a last resort,
  not a peer mode.
- The derived promise settles one microtask later than the original.

Not used: a `Proxy` (apply trap +3.3 µs in Firefox, 20 µs cold), `Error.stackTraceLimit` tuning (capture cost is flat across limits;
20% memory only, and it contradicts `packages/core/src/stack.ts:283-285`), side-branch reactions.

### 4.1a Obtaining a pristine `then` (measured; changes the earlier design)

Capturing `Promise.prototype.then` **from the global** and calling it on the platform's promise is wrong whenever the global `Promise` was
replaced: with zone.js, core-js forced over a deleted native `Promise`, Bluebird (its UMD overwrites `window.Promise`), es6-promise
and RSVP, the captured `then` throws a `TypeError` **synchronously inside the wrapped `play()`** ("Incompatible receiver",
"this._then is not a function", "reading 'push'"). A wrapper must never be able to break the app call, so:

1. Per call, take the `then` from the promise the platform returned, in this order: `p.__zone_symbol__then` (zone.js stores the native
   one on native promises), else a `then` captured **at install**: the ENGINE INTRINSIC (the prototype of the promise an `async`
   function returns, which no library can replace), else the global one if it is still native, else a hidden iframe's, else none. A
   `toString`-based "is it native" test on the GLOBAL is not trusted: core-js patches `Function.prototype.toString` so its own `then`
   reads native (§12). The mode is chosen once at install and each step is covered by a unit test.
2. Call it inside a `try`; if it throws or returns a non-thenable, return the original `p` untouched (no origin recorded) — a
   failed wrapper degrades to no wrapper, never to a broken call.
3. Install order matters: if the SDK loads before zone.js, capturing at install is enough; after, rely on `__zone_symbol__then` or
   the iframe realm. Without a document (worker) only the first two apply.

Plain `p.then` under zone is the regression to avoid: the native event is lost for a bare `play()`, and the reason only reaches
`NgZone.onError` / `ErrorHandler`.

### 4.2 Capture and retention

- `new Error()` at call time (about 0.7 µs in Chromium, 2 µs in Firefox), then `Error.captureStackTrace(holder, wrapper)` where the
  engine supports it, so the wrapper's own frame is not in the stack. Formatting `.stack` (2.7-3.8 µs) happens only when a
  rejection with no frames is reported.
- Retained per origin: about 600 B (Chromium, depth 8). The origin is the VALUE of a `WeakMap` keyed by the reason, so it lives as long
  as the reason does (not only until the promise settles); the `target` it references (a media element) is kept alive the same way,
  which matters to an app that keeps a rejected `DOMException` in a list.
- `remember` stores only a reason that is an object **without usable frames**; nothing is retained for a rejection that already
  has a stack. "Usable frames" means the browser's stack parser finds at least one frame (V8 indented `at` lines; Firefox/Safari
  `name@url:line:col`); a header-only stack (`NotAllowedError: msg`, Chromium's async DOMExceptions) is stackless, and header text that
  merely contains an `@` or starts "at least" is not a frame. The recorder takes that predicate from the parser (one definition, §14).
- An API that rejects with a stack made INSIDE the call (argument validation) has the wrapper as the top frame of that stack, which as the
  top `user` frame would decide grouping; the enricher drops frames at the wrapper's own call site (found by a probe, §12).

### 4.3 What is reported: the call site AND the target

For `play()` the call site is the weaker signal; **`this` carries the root cause**. After the failure, in Chromium the element held
`networkState = 3`, `error.code = 4` and `error.message = "PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN: FFmpegDemuxer: open context failed"`; in Firefox `"Failed to open media"`. So the origin keeps `target` (a strong reference, held as long as the origin is, §4.2) and the report adds a
description read **at report time** (the media `error` event fires before the rejection in Chromium and after it in Firefox, so
never at call time): tag/id, scrubbed `currentSrc`, `networkState`, `readyState`, `error.code/message`. Per-API describers are a
small table next to the method table (media element, image, font face, audio context, service worker container, ...); an API with
no describer reports the call site only.

~~A zero-cost complement: one capture-phase `error` listener on `document` recording failing media/image loads as a system event.~~ Dropped (see §7, step 6): it would need a new spec event name and adds timeline noise for little over the Target line.

### 4.4 Gating: arm on first failure, not a rate breaker

The earlier proposal stopped capturing above ~200 calls/s. That is inverted: in a hot loop the first calls are usually the
successful ones, and the breaker trips exactly when failures begin.

- **Rare set** (play, clipboard, wakeLock, getUserMedia, `serviceWorker.register`, pickers, worklet, `decodeAudioData`,
  file-system handles): always capture.
- **AS BUILT (step 4):** an `armed` row is not wrapped at all until `recorder.arm()` is called, which the provider does on the first
  stackless rejection nobody could locate. That is cheaper than the pass-through below (zero cost before the first failure, not one
  boolean) and needs no per-call reaction to learn that a method failed. The trade-off: arming is for ALL armed rows at once, not the
  one that failed, so afterwards the hot rows pay for capture too (on every call: the per-method budget of 200 a minute was removed in
  round 13, see §15 ROUND 13). Verified in headless Chromium 156 with and without zone.js: a bare `play()` still raises
  `unhandledrejection`, the origin is found by reason, and the recorded stack starts at the caller's frame.
- **Every other row: armed after the first stackless rejection nobody could locate** (mechanism: `recorder.arm()`, called by the
  enricher, which every report path runs; arming covers all armed rows at once). Before that an armed row is not wrapped at all. The
  accepted price: the FIRST stackless rejection of an armed API is reported without a call site (and without a target line, which
  needs an origin), because nothing was recording yet; from the next one on the call site is captured. That is what buys zero cost before
  any failure; the rare rows (`always`) have no such gap. A rejection that the application handles and never reports does not arm: there is
  nothing to locate. Arming happens when a stackless reason reaches ANY report (`unhandledrejection`, window `error`, `logException`,
  a framework error channel), through the enricher.
- ~~A per-method **capture budget** (a counter reset by one shared 60 s timer) bounds the cost when an armed method fails in a loop.~~
  REMOVED in round 13: past the budget a call passed through unrecorded, so its rejection was located another way and one site
  signed as two issues. Every call of a wrapped method is captured (cost in §15 ROUND 13), until it has settled 1,024 times in a row
  with no stackless rejection: then only one call in 1,024 is (round 14, §15 ROUND 14 (g)); one that fails stackless is recorded
  for good.

### 4.5 How the origin reaches `crash.json` (the seam)

`syntheticFrames` is **not** the seam. It is read only when the thrown value is not an `Error`
(`syntheticException` in `packages/core/src/crash.ts`), and a `DOMException` is an `Error` in both engines, so BGSVIEWER-14 takes
`buildException` (`packages/core/src/crash.ts`), where `parsed = []` and the only extension point is `enrichFrames`
(`type FrameEnricher`, `crash.ts:97`; chained by `composeFrameEnrichers`, `crash.ts:110`).

- Add an `asyncOriginEnricher: FrameEnricher` that returns the origin's frames when `parsed.length === 0` (and the reason has an
  origin), tagged `origin: 'call'` (DECIDED, §8; carried by `StackFrame`, `CrashFrame` and `toCrashFrame`). Frames an enricher supplies get their `debug_id` in `buildCrashJson`, because the worker symbolicates before it signs (§13).
- Thread it into the **browser** `crashOf` the way node already does (`packages/node/src/detection-providers.ts:44-54` passes
  `enrichFrames`); as built, the browser providers pass `enrichFrames` (`packages/browser/src/detection-providers.ts`), as does the browser `launch()` for `logException`.
- There are TWO `describeError`s and both need the fallback (origin frames + the §4.3 target description) or the report has frames but a
  bare description: the browser provider's (`packages/browser/src/detection-providers.ts`, for `unhandledrejection` and window `error`) and
  core's (`packages/core/src/client.ts`, which `logException` uses and so every framework adapter, §10.3). The core one also takes the target
  line through a `describeTarget` option, and puts the call site BEFORE a linked `cause` (React's component stack).
- The same enricher must run on the **handled** path (`logException` / `captureException`, `packages/core/src/client.ts`), and on
  every framework adapter that captures an error instead of letting it reach `unhandledrejection` (§10): a stackless rejection that
  a framework swallows into its own error handler is exactly as useless as BGSVIEWER-14.
- The origin LOOKUP walks `reason.cause` (a few levels, bounded; `originOf`) when the reason itself has none. That recovers a call site
  only for a wrapper that keeps the original platform error as `.cause` (ky, ofetch); axios's XHR adapter has no `.cause` and Mithril's
  `m.request` wraps in a new `Error` with none, so those stay unlocated (§10.4).
- **One origin per reason: the FIRST wins.** Two pending wrapped calls that reject with the same object (an app re-rejecting a cached
  error) share one entry, and the report names the first call site recorded, not necessarily the call that produced this rejection. Accepted
  and documented; keeping a collection per reason would cost memory for a case that is rare.
- Lookup at report time is **by reason, everywhere** (the reason object is the only thing that survives every path below); by
  `event.promise` only in the fallback mode, bare call only.
- Paths that carry the same stackless reason without ever raising `unhandledrejection` (measured, §10): Vue `app.config.errorHandler`
  (Vue attaches a `.catch` to promises returned by handlers/hooks/watchers), React 19 `use()` and error boundaries
  (`onCaughtError`, `componentDidCatch`), Alpine and a React root with no boundary (the window `error` event →
  `crashOfErrorEvent`, `detection-providers.ts:54`), TanStack Query (thrown to the caller), zone.js chains (`NgZone.onError`).
  `buildCrashJson` must therefore get the origin on **every** Error path, not only the `unhandledrejection` provider.

### One factory for every method, and what it costs (measured)

All patched methods go through ONE factory, `wrapPromiseMethod(prototype, name, options)`, which does the lookup, the guarded
define, the idempotency mark, the `toString` delegation, the restore and the wrapper above. A new API is then one table row, not
new code. The table row carries only data: `{ iface, methods, mode, targets?, why }`, with `mode` one of `always` / `armed` / `off` (§4.4); `targets` names the constructors for a WebIDL mixin.

Measured with `bench.mjs` (this directory) on a cheap real async call (`crypto.subtle.digest`, 20 000 calls, median of 5):

| | Chromium 156 | Firefox 151 |
|---|---|---|
| native call | 1.2 µs | 4.3 µs |
| wrapper (`apply` + `.then`), no `Error` | 1.37 µs | 6.7 µs |
| **wrapper + `new Error()` (proposed)** | **2.33 µs** | **9.05 µs** |
| hand-written specialised wrapper + `Error` | 2.11 µs | 9.05 µs |
| `new Error()` alone / `new Error().stack` | 0.71 / 1.66 µs | 1.44 / 1.60 µs |

- **The unified factory costs nothing measurable** over a hand-written wrapper (2.33 vs 2.11 µs Chromium; identical in Firefox): the
  JIT specialises the closure per method. Unifying is free, and it is also the only way to keep the table maintainable.
- **Where the overhead goes** (independent measurements): in Chromium the derived `then` is about +10 ns and `new Error()` about +0.7 µs. In
  Firefox the derived `then` itself costs +2.4 µs and `new Error()` about +4 µs more, so a no-reaction mode is about 3x cheaper there
  (+0.7 µs). Reading `.stack` is paid only on a rejection that has no frames.
- That is noise for `play`, `getUserMedia`, clipboard, `decode` (a few calls per page) and visible only for APIs called thousands of
  times a second, which is exactly why those rows are `armed` (§4.4) and not `always`. Moving a row between the three modes is a data change in the table,
  not code.
- Not measured: real-page effects of the extra microtask, and the retained-`Error` memory under very many pending promises.

### Which listed methods can sit in a tight loop

Judged from how apps use them (not measured per app); the SDK's own loops use
`ReadableStreamDefaultReader.read()` (fetch/bundle body streaming) and `blob.arrayBuffer()` once per bundle, and those rows are `off`. The
SDK's own calls to a wrapped (`always`/`armed`) method are rare and one-off (the disk-pressure watch calls `navigator.storage.estimate()`
periodically, an `always` row): they pass through the wrapper like the application's and pay one capture each.

| Class | Methods | Where the loop comes from | Default |
|---|---|---|---|
| **Hot** (per frame / per chunk / per task) | `Scheduler.postTask`, `Scheduler.yield`; `FileSystemWritableFileStream.write/seek/truncate`; `GPUBuffer.mapAsync`, `GPUQueue.onSubmittedWorkDone`, `GPUDevice.popErrorScope`; `ImageCapture.grabFrame`, `ImageDecoder.decode`, `VideoFrame.copyTo`, `Video/AudioDecoder/Encoder.flush`; `OffscreenCanvas.convertToBlob`; `createImageBitmap` | frame-rate media/GPU pipelines, cooperative schedulers, chunked file writes | **`armed`** (§4.4): not wrapped until the first stackless rejection nobody could locate, then captured on every call (as built, every row in this class is `armed`, including `createImageBitmap`, measured stackless in both engines) |
| **Hot in bulk** | `SubtleCrypto.*` (hashing/verifying many chunks or tokens), `Blob.arrayBuffer/bytes/text` and `Body.*` (`slice().arrayBuffer()` per chunk; `response.json()` per request on chatty apps), `Cache.*` / `CacheStorage.match` (a service worker's fetch handler runs per request) | loops over thousands of items | **off** (opt-in). `Body.json` is measured stackless on Firefox (§2) and is deliberately NOT wrapped: it is hot in bulk, so that one gap is accepted. `fetch` itself is covered by the network interceptor, never wrapped twice |
| **Bursty** | `HTMLImageElement.decode` (galleries), `CustomElementRegistry.whenDefined`, `CSSStyleSheet.replace` (one per component at startup), `FontFaceSet.load` (per text measure in some canvas libs), `RTCPeerConnection.getStats/addIceCandidate/replaceTrack/setParameters`, `CookieStore.*`, `MediaStreamTrack.applyConstraints` (per slider tick) | hundreds in a burst, then quiet | `armed` (§4.4) for the measured-stackless ones (`decode`, `FontFace.load`, `addIceCandidate`) |
| **Rare** | `HTMLMediaElement.play`, `Clipboard.*`, `WakeLock.request`, `getUserMedia`, `ServiceWorkerContainer.register`, `Permissions.query`, `FileSystem*Handle.get*Handle`, `Worklet.addModule`, `decodeAudioData`, picker APIs | user-driven, a few per page | **on** |

**Gating replaces the breaker (see §4.4).** Frequency is a property of the app, not the API, so a static list is always wrong for
someone. Hot and bursty rows are armed only after the first stackless rejection nobody could locate, so a loop of successful calls pays
nothing, and a loop that starts failing pays the capture cost on every call from then on (no per-method budget since round 13; a
method that never fails stackless stops recording after 1,024 quiet calls since round 14). In a pure tight loop over the cheapest native call
the capture alone roughly doubles the per-call cost (1.2 to 2.3 µs in Chromium); that is the case the arming exists for.

### Cost and risk (what could make this a bad idea)
1. **Per-call overhead** of `new Error()` (microseconds). Fine for `play`, `getUserMedia`, `clipboard`; wrong for hot APIs — `fetch` (the network interceptor already wraps it; reuse its capture, don't add a second), `Scheduler.postTask/yield`, `FileSystemWritableFileStream.write`, `Blob/Body.*`, `SubtleCrypto.*` in loops, `ReadableStream` readers. The patch table's `mode` column decides (`always` / `armed` / `off`, §3-§4.4); there is no separate `denyHot` list.
2. **One-microtask delay** and a new promise identity: code comparing `video.play() === ...` or relying on exact microtask order can change. Rare, documented.
3. **Detectability:** `Function.prototype.toString` on a patched method is not `[native code]`; libraries that feature-detect natively can misjudge. Mitigate by wrapping with a `toString` that delegates to the original; still not a guarantee.
4. **Third-party patchers**: zone.js patches `then`, not `play`, so "compose with patchers" is not enough — it needs the pristine-`then` derived promise of §4.1/§4.1a (a measured regression otherwise). For other patchers of the same methods: wrap idempotently, mark ours with a symbol, and compose rather than replace.
   Patches are per realm: iframes and workers are not covered unless the SDK installs there too; `HTMLMediaElement` and `Clipboard` do not exist in workers, `FontFace`, `Cache` and `SubtleCrypto` do — install only where `globalThis[ctor]?.prototype[method]` exists.
5. **Memory:** an origin holds one `Error` (stack formatted lazily) and the `target`; it is released when the REASON is garbage-collected (§4.2).
6. Must not throw, must survive a frozen/non-writable prototype (guarded define), and must restore on `stop()`.

## 5. Keeping the table honest

- (BUILT) `scripts/async-origin/extract.mjs` generates the candidate list from `lib.dom.d.ts` (`pnpm async-origin:refresh`); a WebIDL mixin is an interface with no `declare var`; the drift test is `packages/instrumentation-tests/test/async-origin-drift.test.ts` (it lives there, not in capture, because it reads files and capture is runtime-portable).
- Generate the candidate list from `lib.dom.d.ts` (or `@webref/idl`, the real WebIDL) in a script; mixins (`Body`,
  `WindowOrWorkerGlobalScope`) resolve to the concrete prototypes that expose them.
- A **drift test** (same pattern as `spec-drift.test.ts`): generated list vs the committed table, so a new TypeScript release that
  adds an API forces a decision (always / armed / ignore).
- Install only where `globalThis[ctor]?.prototype[method]` exists (workers differ: `HTMLMediaElement` and `Clipboard` are absent,
  `FontFace`, `Cache`, `SubtleCrypto` present — measured).
- **Tests.** Factory unit tests: `this`/`length`/`name`/`toString` fidelity, idempotency symbol, restore on stop, frozen prototype,
  synchronous throw and non-thenable passthrough, mode selection. Provider tests for both lookups (by reason, by promise). Real-browser
  e2e in `@bugsee/instrumentation-tests` (headless, Chromium **and** Firefox): per always-on API, trigger an asynchronous rejection and
  assert the report has the origin frame naming the test's call-site function plus the target description. A **zone.js composition
  e2e** (serve the `zone.js` UMD from the repo's pnpm store) asserting a bare `play()` rejection still produces a report; and a
  composition test for each custom Promise implementation found in §10.

## 6. Non-`Error` user rejections

`Promise.reject('x')`, `throw 'x'` in an async function, `reject({code})`: no stack anywhere, both engines. Patching the global
`Promise` constructor to capture a stack on every `reject()` is far more invasive than §4 (it touches every promise in the page
and every library) and is **not recommended**. Cheaper and sufficient: (a) describe the value (`typeof`, constructor name, a
bounded JSON preview) in the summary/description instead of `String(value)`; (b) optionally wrap only the **static**
`Promise.reject` to record a stack for non-`Error` reasons (a static, rarely hot). Executor-style `reject('x')` stays unlocated.

## 7. Plan

1. **Non-`Error` description** (§6a) — independent, can land first.
2. **Table + generator + drift test**, no behaviour change.
3. **`wrapPromiseMethod` factory with the pristine-then derived mode (no-reaction fallback), arming and budget** (browser-only shell; runtime-portable core in `@bugsee/capture`),
   option `captureAsyncOrigins` (default on for the always-on set, opt-out), install/restore by the browser/webworker/electron-renderer
   `launch`.
4. **`asyncOriginEnricher`** + browser `crashOf` + `describeError` + `logException` (§4.5), and the per-API target describers (§4.3).
5. **Framework adapters** (§10): route the enricher through every adapter path that captures a rejection itself. **DONE, with no per-adapter code:** every client-side adapter reports through `reportError` in `@bugsee/web-adapter`, which calls `client.logException(error)` with the ORIGINAL error object, and `logException` applies the enricher (step 5). Proven in real Chromium and Firefox for React 18 (`BugseeErrorBoundary`) and Vue 3 (`errorHandler`) in `test/async-origin.adapters.browser.e2e.ts`; Angular, Solid and Svelte use the same funnel (not run in a browser); Next/Remix/Nuxt/SvelteKit re-export React/Vue/Svelte. Server-side `reportServerError` is Node and out of scope.
6. ~~`document` capture-phase `error` listener → system event.~~ **DROPPED (owner, 2026-11-03):** it needs a new `events.system` name in the platform spec for a timeline-only signal; the call site and the Target line (steps 1-5) already cover the failing `play()`/decode case.
7. e2e (§5) - **BUILT for `HTMLMediaElement.play()`** (`test/async-origin.browser.e2e.ts`: headless Chromium AND Firefox, plain page and zone.js-first page; unhandled and `logException` paths). Later also built: WebKit, Bluebird and core-js, nine other APIs, React and Vue adapters (§12). Viewer: no change needed (§13): the call site is the primary stack.

## 8. Open questions
- **Protocol (DECIDED, owner 2026-11-02):** a new optional `origin: 'call'` field on the frame ("this is where the API was called, not
  where an exception was thrown"). Not a fixed marker frame name. The viewer will adopt the field. The schema gets the field plus a drift test.
- Default-on vs opt-in: measured value is high (BGSVIEWER-14 itself) and the always-on set is rare-call; recommend ON with opt-out.
- WebKit: measured since, in the e2e (§12).
- `Function.prototype.toString` on a wrapped method is not `[native code]` unless the wrapper delegates; it remains detectable.
- Per-realm: iframes are not covered; workers need their own install.
- RESOLVED: under zone.js the origin is found BY REASON (the derived promise rejects with the same reason object), verified in the e2e on a
  zone.js-first page in three engines. Only the no-reaction fallback (keyed by promise) misses awaited chains.
- Node/Bun/Deno: native promise APIs there reject with stacks created in JS; not measured and out of scope here.

## 9. Independent review (what changed from v1)

An independent review (a second model, its own measurements) agreed that wrapping is the only hook and found these defects in v1,
all now reflected above: (1) the derived-promise wrapper loses `unhandledrejection` under zone.js (measured) → pristine-`then` derived promise, §4.1/§4.1a (the first review proposed two modes; the framework survey, §10, showed capturing the global `then` itself breaks `play()` when `Promise` is replaced);
(2) `syntheticFrames` is the wrong seam for a `DOMException` → `enrichFrames`, §4.5; (3) the rate breaker is inverted → arm on first
failure plus a budget, §4.4; (4) Firefox's cost is the derived `then` as much as the `Error` → a no-reaction mode, §4.1; (5) `Proxy` and
`stackTraceLimit` tuning buy nothing, §4.1; (6) the target (`this`) is the stronger signal for `play()` and v1 discarded it, §4.3.


## 10. Frameworks and custom Promise implementations (measured, headless Chromium 156 / Firefox 151)

Question: do React, Vue, Svelte, Solid, Preact, Angular and the replacement-Promise libraries change what the wrapper and
`unhandledrejection` see? **No per-library code path is needed**, provided (a) the wrapper uses a pristine `then` and can never throw
into the app call (§4.1a), (b) the origin is looked up **by reason** at every consumer (§4.5), and (c) the SDK's framework adapters
pass the origin through the same crash builder.

### 10.1 What each library does to a platform promise

| Library | What it does to promises | Effect on `unhandledrejection` | Extra handling |
|---|---|---|---|
| Plain native; core-js with native present | does not replace `Promise` | fires, same reason | none |
| core-js forced over a deleted native `Promise` | own `Promise`; dispatches an untrusted synthetic event for its own promises | fires for its own; for the native `p`, `p.then` is native | never use the global `then` |
| Bluebird | UMD replaces `window.Promise`; own untrusted event | `Bluebird.resolve(p)` handles `p`; its event carries the same reason, not `p` | lookup by reason |
| es6-promise, RSVP | global replaced only if the app does it; **no DOM event** | silent for those chains (baseline gap: the SDK sees nothing) | none for the wrapper |
| zone.js (0.14.10, 0.16.3) | `ZoneAwarePromise`; patches native `then`; reports to console and `NgZone.onError` | native `p` unhandled: fires. Zone chains: **never fires** (also for a derived promise made with plain `p.then`) | pristine then (§4.1a); lookup is by REASON, which a derived promise preserves (the promise identity changes, the reason does not) |
| zone.js with `__zone_symbol__DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION=false` | wraps zone rejections | event fires for zone chains, but `event.reason` is then a wrapper object `{rejection, promise, zone, task}` with the DOMException on `.rejection` | pristine then keeps the promise path working; the by-reason lookup on `event.reason` misses: **not recoverable, accepted** (opt-in zone flag; the default does not wrap) |
| Vue 3 dev, with `errorHandler` | `callWithAsyncErrorHandling` runs `.catch` on handler/hook/watcher promises | **does not fire**; `errorHandler` gets the same reason | lookup by reason |
| Vue 3 dev, no `errorHandler` | `logError` rethrows | fires, same reason | none |
| Vue 3 prod, no `errorHandler` | `console.error` only | **does not fire → invisible** | the adapter is required |
| React 18/19 event handler | ignores the returned promise | fires, same reason | none |
| React 19 `use()` | attaches `then`, rethrows in render | does not fire; boundary gets the same reason; no boundary → window `error` | lookup by reason |
| TanStack Query | handles the promise internally | unhandled `fetchQuery`: fires; caught/observer errors: same reason | none |
| Redux Toolkit `createAsyncThunk` | serializes the error | `unwrap()` rejects with a **plain object, not the reason**: identity lookup misses | not recoverable: a serialised object has no identity link to the reason, so a name+message match cannot be built on a `WeakMap` store; accepted gap |
| jQuery 4 | `$.when`/`Deferred` pass the same reason to `.fail`; adopted native promises are handled | no event | none |
| Alpine | `.catch` → `setTimeout(throw)` | window `error` event, same reason; no `unhandledrejection` | `crashOfErrorEvent` |
| Solid | `castError` keeps Errors; `createResource` handles | reaches `ErrorBoundary` | none |
| Svelte 5 `{#await}` (source) | no `catch` block rethrows from the `then` callback | fires, same reason; silent with a `catch` block | none |
| Next.js / Nuxt client | listeners only check redirects / show a dev overlay; none `preventDefault` | no effect | the React / Vue adapters |
| Angular | `NgZone.onError` → `ErrorHandler`; `provideBrowserGlobalErrorListeners()` is opt-in and `preventDefault`s | native event still fires without it; zoneless is the v22 default (`core.mjs:1994`) but `samples/angular-spa` ships zone.js ~0.14.10 | pristine then; `NgZone.onError` carries the same reason object, so the by-reason lookup succeeds |

### 10.2 "Custom Promise implementations"

They fall into three groups, and none needs bespoke wrapper code:
- **They replace `globalThis.Promise`** (Bluebird by default, core-js when forced, zone.js's `ZoneAwarePromise`): the only hazard is the
  wrapper calling the captured global `then` on a native promise — fixed by §4.1a. The platform keeps returning **native** promises, so the
  wrapper still sees a native `p`.
- **They produce thenables or chains that never reach `unhandledrejection`** (es6-promise, RSVP, jQuery `Deferred`, Vue's handler
  `.catch`, React's `use`): the reason is delivered through the library's or the framework's own channel. That is the SDK adapters'
  job (§10.3); the wrapper's contribution is only that the **same reason object** carries the origin.
- **Transpiled async** (`__awaiter`, regenerator): changes which promise `event.promise` is, which is why the lookup is by reason, not by promise.

### 10.3 SDK adapter paths that must apply the enrichment

Every one of these is a route by which a stackless reason arrives; each must reach `buildCrashJson` with the origin lookup
(`asyncOriginEnricher`, §4.5):

| Path | Where |
|---|---|
| `unhandledrejection` provider | `packages/browser/src/detection-providers.ts` |
| `error` event provider (Alpine, React root with no boundary) | `crashOfErrorEvent`, `detection-providers.ts:54` |
| `logException` / `captureException` | `packages/core/src/client.ts` |
| React error boundary / `reportReactError` | `packages/react/src/error-boundary.ts` |
| Vue `installBugseeErrorHandler`; Nuxt chains its own `errorHandler` (`entry.js:43`) | `packages/vue`, `packages/nuxt` |
| Angular `BugseeErrorHandler` (`reportError` → `logException`) | `packages/angular/src/error.ts` |
| Solid `solidErrorHandler`; SvelteKit `handleErrorWithBugsee` | `packages/solid`, `packages/sveltekit` |

**Vue is the one that needs a documented requirement (now in `packages/vue/README.md`):** in production with no `app.config.errorHandler`, Vue only `console.error`s and
the SDK sees nothing, with or without this work; the adapter must be installed.

### 10.4 The remaining frameworks and libraries (measured: headless Chromium 156, ~17 key cases also Firefox 151)

**Answer: no library replaced the reason object on the platform-rejection path (`play()`), and none replaced `Promise` or
`Promise.prototype.then`** (NPO only when the native `Promise` is deleted first; the pristine-then wrapper still tagged the reason
there). Two kinds of extra handling emerge, neither library-specific code:

1. **Identity breakers — network-error wrappers.** `axios` (1.21.0), `ky` (2.2.0), `ofetch` (1.5.1) and Mithril `m.request` wrap the
   `fetch`/XHR failure in their own class; the original is only on `.cause` (axios with its **XHR adapter has no `.cause` at all**,
   so the original is lost; Mithril `m.request` wraps in a new `Error`). These wrap *network* errors, not platform promises like
   `play()`, but a stackless `TypeError: Failed to fetch` behind them is the same problem. **The origin lookup walks `reason.cause` a few
   levels deep** as a fallback to the by-reason lookup; it helps only where the original is kept on `.cause` (ky, ofetch), not for axios's XHR
   adapter or Mithril.
2. **Invisible-error gaps — the library swallows the error and the SDK sees nothing, with or without this work.** Listed in §10.5 so the
   adapters/docs can address them.

| Library (version) | Method | Effect on the promise | `unhandledrejection` | Same reason reaches its own channel? | SDK path / gap |
|---|---|---|---|---|---|
| Svelte 3.59.2, 4.2.20 | run | `{#await}` calls `.then(ok, err)`; with no `{:catch}` it rethrows (`await_block.js:70`) | fires with no `{:catch}`; silent with one; `onMount(async)`, `on:click(async)`, `$:` async fire | yes (`{:catch}`) | `packages/svelte` (no `{#await}` hook) |
| Lit 3.3.3 + `@lit/task` 1.0.3 | run | Task catches into state | **silent** with no `render({error})`/`onError`; `until()` and async lifecycles fire | yes (`render`, `onError`, `.error`) | **GAP** (no Lit adapter) |
| Ember 7.4.0 / RSVP 4.8.5 | run (bundled ember-source modules, not a full app) | `RSVP.resolve(p)` adopts `p`; the default `RSVP.on('error')` handler throws in a backburner microtask | fires with a **different `event.promise`**, same reason; `Ember.onerror` gets the same reason instead and nothing fires | yes; later-added `RSVP.on('error')` handlers never run | **GAP** (no Ember adapter) |
| Preact 11.1.1 + compat + preact-iso 2.12.2 | run | compat `lazy` rethrows into the boundary; **iso `lazy` hangs and fires twice** (derived promises, same reason) | handlers fire; compat `lazy` with no boundary → window `error` | yes for compat `lazy`, `useErrorBoundary`, `componentDidCatch`; **no** for iso `lazy` (`ErrorBoundary.onError` never called) | `packages/react` (preact-compat test exists) |
| SWR 2.5.1 | run | catches into hook state | none unless unhandled (`mutate(key, p)`, `trigger()`, `preload` fire) | yes (`onError`, `error`, Suspense) | `packages/react` |
| React Router 7.18.5 | run | data router catches loader/action/lazy errors | none | yes (`useRouteError`, `useAsyncError`, `onError`) | `packages/remix` (`bugseeOnError`) |
| React Router 6.30.4 / Remix 2.17.5 | router run; Remix runtime source only | as RR7; **no `onError` prop in v6** | none (console.error only without an `ErrorBoundary`) | yes | **GAP** (needs a route `ErrorBoundary`) |
| Astro 7.4.4 | source, not run | island hydration errors are caught and re-dispatched as a cancelable `astro:hydration-error` `CustomEvent` (`detail.error` is the same object) plus `console.error` | none | yes (`detail.error`) | **FIXED** (§10.5): `packages/astro` listens for it |
| Q 1.5.1 / 2.0.3 | run | Q-owned chains; adopts `p` on `Q.resolve` | none for `Q.resolve(p)`+`.then` (v2: `Q.resolve(p)` alone fires) | yes (`.fail`, `.done`, `Q.onerror`) | **GAP** |
| NPO 0.8.1 | run | no-op if native exists; with native deleted it installs its own `Promise` | normal with native; silent with native deleted (`.catch` gets the reason) | yes | **GAP** |
| Alpine 3.17.5 | run | evaluator catches, warns, rethrows via window `error` | window `error` (and `unhandledrejection` for a returned promise), same reason | yes | `crashOfErrorEvent`; the two events for one reason are not deduped (§10.5) |
| htmx 2.0.11, Stimulus 3.2.2 | run | ignore the returned promise (Stimulus `handleError`: sync throws only) | fire | n/a | browser provider |
| Mithril 2.3.8 | run | handlers ignore it; **`m.route` `onmatch` rejection swallowed** (redirect + `console.error`); `m.request` wraps | handlers fire; `onmatch` silent | handlers yes; `onmatch` no; `m.request` no | **GAP** (`m.request` wraps with no `.cause`) |
| Inferno 10.0.0, Knockout 3.5.3, Backbone 1.6.1, Underscore 1.13.8, jQuery 4.0.0 | run | no promise machinery in the tested paths | async handlers fire | n/a | browser provider |
| p-queue 10.0.0, p-retry 8.0.1 | run | pass the same reason through | fires if unhandled | yes | n/a |
| axios 1.21.0, ky 2.2.0, ofetch 1.5.1 | run (network failure) | wrap in `AxiosError`/`NetworkError`/`FetchError` | fires with the wrapper type | **no**, except via `.cause` (axios XHR: none) | the lookup walks `.cause` (not for axios XHR) |
| RxJS 7.8.2 | run | `from(p)` forwards to `subscribe` | none (error → window `error` with no callback); `firstValueFrom` unhandled fires | yes, in all 9 cases (`config.onUnhandledError` too) | n/a |
| Qwik 1.20.3, Stencil 4.45.2, Marko 6.4.7 | source only | Qwik passes the same reason to `onRejected`; **Stencil: a rejecting async `componentWillLoad/Render` goes to a bare `console.error` and bypasses `setErrorHandler`**; Marko not traced | not run | Qwik yes, Stencil yes | **GAP** |

### 10.5 Invisible-error gaps found (independent of this feature)

These swallow the error so the SDK sees nothing today; the origin work does not change that, but each is worth an adapter hook or a
documented requirement:
- **Lit `@lit/task`** with no `render({error})`/`onError`; **SWR** with no `onError`; **React Router 6 / Remix v2** with no `ErrorBoundary`
  (`console.error` only); **Mithril `onmatch`**; **Q**; **Stencil** async lifecycle; **Vue production** without `errorHandler` (§10.3).
- **Astro:** the cancelable `astro:hydration-error` event carries the same reason and nothing listened for it. **FIXED:** `listenForAstroHydrationErrors` in `packages/astro/src/hydration.ts`, installed by `registerClient`; it reports the event's error (same object) without cancelling it.
- **Ember:** the default `RSVP.on('error')` throws before later handlers run; `Ember.onerror` is the usable channel.
- **Preact-iso `lazy` and Alpine:** two events carry the same reason (a double `unhandledrejection`; a window `error` plus `unhandledrejection`). `logException` dedupes an Error INSTANCE, but the detection providers do not dedupe across events today, so such a pair reports twice. That is independent of this feature and is not addressed here.

### 10.6 Unverified
Ember routes (`Route#model()`, router_js) ran as source only, not in a full Ember app; the Remix v2 browser runtime (`RemixBrowser`,
single-fetch) is source-read only; Astro, Qwik, Stencil and Marko were not run in a browser (Marko `<await>`/`<try>` only skimmed).
Angular itself was not run in a browser (the zone paths were measured, Angular source read). WebKit was measured later in the e2e (§12).

## 11. Known limitations of the first build (review round 1, accepted)

- **A second recorder in the same realm is inert.** Install is idempotent through `Symbol.for('bugsee.asyncOrigin')`: a method already
  wrapped is skipped, so a second copy of the SDK (two bundles, HMR) or a re-launch after a `launch()` that threw after installing
  records nothing, and the first recorder's lookup does not see it. `launchCore` has no rollback for any of its interceptors, so this
  is the same property fetch/XHR capture already has; a page reload clears it.
- **Static methods are not patched** (`Notification.requestPermission`, `PublicKeyCredential.is…Available`, `*.isConfigSupported`, …).
  They are one-off capability probes. The drift test lists them (`ASYNC_ORIGIN_UNPATCHED_STATICS`) so a new one forces a decision.
- **A hostile or non-native `then`** that succeeds but returns a non-thenable leaves the derived promise dangling; native engines never
  do this, and the recorder degrades to the untouched promise.
- **The derived promise settles one microtask after the platform's**, and is not the platform's promise object (identity, subclass
  species). Inherent to keeping `unhandledrejection` alive (§4.1).
- **`describeThrown` serialises the whole object before clipping** to 256 characters. Contents of a thrown object appear in the report
  summary as well as in `exception.reason` (where they already were); nothing redacts them beyond the existing report-level rules.
- **Target line:** the browser `launch()` passes the target describer to the core client (`describeTarget`), so `logException` (and every
  framework adapter) gets the `Target:` line like the detection providers; media error messages go through the message sanitiser,
  source URLs through `sanitizeUrl` with the query and fragment dropped entirely. Page-controlled text (element id, font family) goes
  through `sanitizeErrorMessage`: token shapes are redacted; email addresses are not part of that shared definition and this does not add
  a second one.
- ~~**The budget counts calls, not failures.**~~ Gone with the budget (round 13): every call is captured, so a hot method that fails in
  a loop pays one stack capture per call (§15 ROUND 13 has the measurement); a method that never fails stackless stops paying after
  1,024 quiet calls (§15 ROUND 14 (g)).
- **Retention.** A recorded origin holds its target (a media element) and, on V8, a lazily formatted stack until `.stack` is read; an
  app that keeps a rejected `DOMException` keeps both alive. The entry is dropped with the reason (WeakMap).
- **Drift guard limits.** The extractor matches a return type literally named `Promise`, so `Promise<X> | undefined`, `PromiseLike` and
  property-signature methods are not seen (none exist in the pinned lib.dom.d.ts); a mixin target is checked to be a real
  constructor, not to carry the method (a wrong target wraps nothing, silently).
- **Path tokens.** `sanitizeUrl` redacts `key=value` and `;matrix` secrets, not a bare path segment such as `/signed/<token>/clip.mp4`.

## 12. Found by running real engines (replacement Promise, platform-API batch, WebKit)

- **core-js disguises its `Promise`.** It patches `Function.prototype.toString` so its own `Promise` and `then` read `[native code]`; a
  toString check on the GLOBAL then trusts a `then` that throws on the engine's own promises, no reaction is attached, and the reason
  is never recorded. The pristine `then` now comes first from the engine intrinsic (the prototype of an async function's result, which no
  library can swap); the global one and the hidden iframe remain as fallbacks for a native `then` patched in place (zone.js).
  native-promise-only is not supported at all (no `Promise.allSettled`, which the SDK itself needs).
- **"Has a stack" means "has frames".** Chromium's async DOMExceptions for `Clipboard.readText` and `createImageBitmap` have a stack that is
  only the header line, so a non-empty-string test skipped them. A stack counts only if it has an `at ...` or `name@url:line:col` line.
- **The wrapper is on top of a reason's own stack.** An API that rejects with a stack made inside the call (a `TypeError` from argument
  validation) has the SDK's wrapper as its top frame, and a top `user` frame decides issue grouping. Every wrapper (and a probe) is
  created by one function, so the `original.apply` line is one source location; the recorder exposes the probe's stack, and the enricher
  drops frames at that location (the first non-native frame after the probe's thrower, found by position, not by name).
- **WebKit eliminates tail calls** (strict mode): `return video.play()` removes the calling function's own frame from the stack, so an
  application function written that way is not in the call site on Safari. Nothing to fix; the e2e scenarios are non-tail on purpose.
- **Arming is verified for real:** after one unlocated stackless rejection (which is itself reported with a marker frame), `HTMLImageElement.decode`,
  `FontFace.load` and `createImageBitmap` get call sites in Chromium, Firefox and WebKit.
- **The wrapper site is found by position, not by name.** The probe throws from its own first frame, so the wrapper's call site is the next
  non-native frame of the probe stack; the thrower's name does not survive a minifier. `hasFrames` is anchored so header text like
  `user@host:8080` or a message line starting "at least" does not count as a frame.
- **Limits left alone:** a consumer that downlevels `async`/`await` to the global Promise defeats the intrinsic `then` (the global is then
  the only source, and a core-js `then` that disguises itself would be trusted); the Astro listener's stop function is not kept (it lives
  as long as the page).

## 13. Grouping signature and presentation (owner, 2026-11-03)

The captured call site is the report's PRIMARY exception data: `exception.frames` of `crash.json`, not a side channel. That settles two
things.

- **Signature.** The worker signs on `name` + `reason` + the first non-hidden `user` frame's trace (`worker/crash/managed/common.py`),
  after symbolicating each frame by its `debug_id` (`worker/crash/javascript.py`). A report with no frames had no signature at all (the
  location is `None`), so every BGSVIEWER-14 event was its own issue. With the call site as the frames: the top frame is `user` and not
  `hidden`; the same call site gives the same signature and a different call site a different one (run through the worker's own
  `get_crash_signatures` on `crash.json` from real Chromium, Firefox and WebKit). Frames an enricher supplies get their `debug_id` in
  `buildCrashJson` (both the Error and the non-Error path), because they are parsed after the stamp; without it a minified production
  build would sign on the minified position, which changes every deploy.
- **Presentation.** Nothing to change in the viewer: the frames render as any stack. `origin: 'call'` stays on the frame as information
  for a consumer that wants to tell a call site from a throw site; the viewer change that renders a heading and a chip (viewer branch
  `feat/async-origin-call-frames`) is therefore NOT being pushed.
- `skipFrames` hides the top N frames of whatever frames are reported, call site included; no SDK path or adapter passes it by default.

## 14. Review round 4 (PR #176 threads)

- **One definition of "has frames".** The `@`-dialect parser accepted any line containing `@`, so header text like
  `NotAllowedError: connect user@host:8080 failed` became a bogus frame (and the grouping location); it now needs `:line:col` (or
  Safari's `[native code]`). `parseV8Stack` ignores an unindented line that merely starts with "at " (message text). The recorder's
  predicate is injectable (`hasFrames`), and the browser passes `parseStack(stack).length > 0`.
- **Arming covers every report path and only the reported error.** The enricher (run by `unhandledrejection`, window `error`,
  `logException`, framework error channels) arms; `FrameEnricher` gets `{ depth }`, so a frameless Error in a `cause` chain (React's
  component stack) does not arm. The recorder is also released when the collector switches the SDK off (a detection provider whose
  `stop()` releases it), and `event.promise` links a fallback-mode origin (keyed by promise) to the reason.
- **`logException` description:** header, then the call site, then the `Caused by:` chain, then the `Target:` line; a linked cause no
  longer suppresses the call site.
- **A frameless non-Error reaches the enricher too** (`syntheticException` used to skip it), so a cross-realm `DOMException` (not
  `instanceof Error`) gets its call site in `crash.json` and therefore a grouping signature; `composeFrameEnrichers` forwards `info`.
- **Astro:** the hydration listener attaches before `launch()` resolves and queues (newest 20) what arrives in the LAUNCH WINDOW only: the
  window opens at a registration and is closed by the flush `registerClient` runs in a `finally` (so a failed `launch()` ends it too);
  afterwards an error with no client is dropped, not queued. A later registration (relaunch) opens a new window and replaces the
  `onError` the listener uses.

## 15. Stackless follow-up (audit of PR #322, 2026-12-05)

- **No cause is not `undefined`, and text is not identity.** The rejection hook's `originOf` walked `.cause`; for a value without one it
  then looked up `undefined`, which is the ring key of any `reject(undefined)` recorded in the last 30 s, so an unrelated stackless value
  (a thrown object, a stack-stripped Error, a failed import, an NS_ERROR) got that call site, merged into its issue, and the platform
  recorder never armed (it believed the value located). The same held for ANY primitive cause: `{ cause: 'timeout' }` borrowed an
  unrelated `reject('timeout')`. Only an OBJECT cause (found by identity) is followed now; a primitive REASON is still found at depth 0
  by its own key, and a wrapper whose cause IS a recorded object still resolves (`rejection-origin.ts` `originOf`).
- **Flood control of detected reports** (`@bugsee/core` `detected-report-limiter.ts`, option `limitDetectedReports`). The storm limiter
  and the instance dedupe ran only in `logException`; the detection sink bypassed both. Limited: the DETECTED mechanisms
  (`FLOOD_CONTROLLED_MECHANISMS`: `uncaught`, `unhandledrejection`, `http-error`; `console-error` is a wire value nothing produces, so
  it is not listed). Exempt, each for an explicit reason (`floodControlExemption`): a bug report, any other mechanism (`programmatic`,
  `hang`, ...), a native crash, and a request marked with `exemptFromFloodControl`: the FIRST report that ends the process (Node's
  `uncaughtException` / `unhandledRejection` when the exit policy will exit; asked per report with the same predicate the policy uses,
  behind ONE per-client latch `createFatalLatch` shared by both providers, so an interval that throws every millisecond inside the
  shutdown flush window gets one exempt report, and every later one is limited like any detected report: measured, about 2,600 throws
  leave at most 6 uploads, or at most 6 incident markers offline) and an Electron `render-process-gone` incident with its claimed
  minidump. An Electron renderer's DETECTED incident forwarded to main is limited in main too (the renderer's own client limited it
  first; main bounds what many renderers send together); its bug reports and programmatic reports stay exempt. A renderer counts the
drops its note reports as noted when it forwards the report; if main's limiter then drops that report, the count would be lost, so the
renderer sends it as an envelope field (`fn`), main attaches it (core `carryFloodNote`, a positive whole number of at most 1,000,000;
anything else is ignored) and a dropped report makes it owed again, noted on the next detected report sent (core `floodNoteCount`
records what an admitted report's note counted). A `render-process-gone` incident neither spends nor is refused by main's per-window
forwarded-report budget (10 a minute): its minidump is claimed before the provider sees it, so a refusal lost the crash and the dump; a
process dies once, so a crash loop sends one report per real crash (RESIDUAL: such a loop is bounded only by how fast renderers can
crash and relaunch). Two bounds, both SLIDING windows on `createRateLimiter`: per SIGNATURE
  (the backend's grouping inputs: report type, then the exception's name, reason clipped at 1024 and first non-hidden user frame's trace,
  else the first non-hidden frame, as `_get_crash_location`, then the same three for each link of its `cause` chain, at most 10, ending
  at a `display_only` link as the worker does) at most 5 in any 10 minutes (a burst of 5, then nothing until the oldest leaves, then a
  fresh burst; 256 signatures remembered); and at most 100 detected reports in any hour (`maxReports` / `maxReportsWindowMs`: never the
  life of the client, so a later report always carries the count). Detected reports do NOT share the client's 100/60 s storm limiter with
  `logException` (round 1 did: 100 distinct uncaught errors in a minute starved the application's own reports and the server adapters',
  and `false` did not remove the coupling); `false` now turns flood control off entirely. TWO-PHASE: the sink DECIDES after the ignore
  filters (an ignored report is never counted) and before `ReportHandler.before` (which sees the note), asking every bound before
  spending any (`RateLimiter.canAcquire`; the cap first, so when both are spent the cap is the kind told), and COMMITS whenever the
  report is sent: only a `before` that vetoes with `null` spends nothing and leaves the drop count owed (ROUND 12 (a): a throwing
  `before` no longer vetoes; it fails open and the report is sent and committed). A committed report whose
  submission throws RELEASES what its commit marked noted. A drop is counted: the first drop of each kind goes to `onError` once, and
  the next DETECTED report sent carries `Not sent (flood control): N ...` lines (the two lines overlap: a dropped repeat of that error is
  counted in both, and the second line says so; for an error none of whose occurrences was ever sent the line reads `N earlier
  occurrence(s) of this error`). Drops after the LAST detected report sent are counted but go unnoted (nothing later carries them). A
  report the full report QUEUE refuses (`TriggerPipeline.accepts`, asked before commit) is a drop too: counted, told once (`queue`), and
  noted like the others, never committed as sent. That up-front queue gate applies ONLY to a report flood control limits (with flood
  control on): an exempt report (the first process-fatal one, a hang, a bug report, a renderer-gone incident) keeps the old path, its
  recovery marker written first and kept by the overflow for the next launch. A limited report refused up front writes no recovery marker. A MARKED detected report (the first
  process-fatal crash) is not limited but does carry the note and clear it once committed. The sink answers `false` when flood control
  dropped a report, by its budget OR because the full queue refused it (`DetectionReportSink`, `DetectionProviderBase.handleReportingRequest`), so the HTTP-error detector, which reports
  each endpoint once per session, forgets an endpoint whose report was dropped (it used to stay silent for the whole session); a report
  the application filtered out stays final. A dropped endpoint is HELD for 60 s: its retries in that window neither reach the limiter
  (so they are not counted as drops) nor spend the detector's own backstop (asked with `canAcquire`, spent only when the report is
  taken), and after the hold it is reportable again (holds are bounded by `maxEndpoints`, oldest evicted). `relaunch()` builds a new client, so every budget starts over. Server / edge framework
  adapters report a request's error through `logException`, so those get only its storm limiter.
  SCOPE (round 8). The budgets belong to ONE client. In a browser page, a WebView page and an Electron renderer that is one page LOAD: a
  navigation or a reload builds a new client and starts them over (the WebView and Electron offer no `relaunch()`); a worker's are its
  own; a Node / Bun process's last as long as its client; Electron main's last as long as the main process's client and bound every
  window together across reloads. Nothing spans users. So flood control bounds what one page load or process SENDS (at most 5 per
  signature per 10 minutes, 100 per hour); it does not bound how many ISSUES a population makes. The ~32,000-issue explosion is fixed
  MAINLY by stable grouping (load-stable frame files, never-empty summaries and names, no borrowed call sites, the SDK's frames not
  the user's), which puts those reports into one issue; flood control only keeps each load from sending hundreds of them. MEMORY: at
  most 256 signatures; a signature can still be 11 links x 3 parts x 1024 chars after clipping (tens of MB for 256 held whole), so
  one longer than 2048 chars is remembered by a `#<length>:<two 53-bit digests>` key (`rememberedSignatureKey`; both lookups, the
  limited and the marked path, use it; nothing on the wire changes).
  ROUND 5, every path that does not send a report counts what it carried. A forwarded report's carried count (`fn`) is owed again, ONCE,
  whenever main does not send it: dropped, refused by the full queue (`refused(request)`: 1 + the carried count), released after a
  throwing submit, ignored by the ignore filters or vetoed by main's `before` (`notSent`). DECISION for the veto / ignore case: the
  carried drops are OTHER reports the renderer dropped, so the application's verdict on this one does not cover them; they stay owed,
  as main's own note stays owed when a report is vetoed (the vetoed report itself is not a drop and nothing is told). What main's
  per-window budget (10 a minute) refuses is told to main's flood control (`RendererIncidentProvider` `onDropped` -> internal
  `noteDroppedUpstream`): 1 for a detected error (0 for a bug or `logException` report) plus its carried count, told once
  (`dropping incidents a renderer window forwards beyond 10 a minute`), read from the undecoded incident. A `before` that returns a COPY
  keeps the count its note reports (`inheritFloodNote`; it was lost, so a renderer forwarded `fn: 0`). The renderer pipeline answers
  `accepts()` (deliverable now, or room in its pre-handshake hold of 10), so a detected report over a full hold is counted and noted
  instead of committed and then failed. RESIDUALS, all in the Electron renderer, where a committed report can still fail to leave and
  nothing tells the renderer's limiter, so the drops its note reported are lost: (1) a report HELD before the handshake that then times
  out (the handshake normally completes at launch); (2) a report held when the client stops, resolved `{ ok: false }` by the pipeline's
  `abandon()` (`renderer-report-pipeline.ts`); (3) a `post` that throws AFTER the handshake (the IPC channel gone): `send` answers
  `{ ok: false }` and tells `onError`, but the report was committed. The accumulated count of drops is a plain number (each carried count
  is at most 1,000,000; their sum is not bounded): it costs no memory and only changes the number the next note's text says.
  ROUND 6. OFF (`limitDetectedReports: false`) now means NOTHING is counted, noted or told by any entry point: round 5 still added the
  carried counts of `notSent` / `refused` / a release and the `noteDroppedUpstream` counts, so the next report carried a "Not sent"
  note and `onError` heard of drops with the feature off (one gate, `owe`, in the limiter). `droppedUpstream` with nothing to count (0,
  or not a positive whole number) tells nothing either. A `ReportHandler.before` that returns anything but a request, a copy of it or
  null (`undefined` from a forgotten return, a primitive, a function, a THENABLE: an async `before`) DROPS the report and tells
  `onError`, BEFORE the admission commits (no budget spent, the note stays owed; a thenable's rejection goes to `onError` too). Round 5
  ran `inheritFloodNote` after the commit with that value, and the WeakMap threw outside the sink's release, losing the note; such a
  value also threw out of `logException` and `upload` into the application (pre-existing). (Superseded by ROUND 12 (a): such a return
  is told and the ORIGINAL request is sent; the same for ROUND 7's objects and ROUND 8's in-place edits below.)
  ROUND 7. The same holds for an OBJECT that is not a request: `{}`, `[]`, `r => r.report`, `{ ...r, report: null }`, a field the SDK
  reads set to the wrong type (core `describeNonRequest` checks the source and its type, the report and the type of every field the
  SDK reads, optional ones when present, and the id only when present: Electron's main forwards a renderer's report as
  `{ source, report }`; a field that cannot be read makes it not a request). Only what `before` RETURNED is judged (ROUND 8: against
  what the request ARRIVED with, below), never the request the SDK built or forwarded itself (a first cut judged that too and dropped every forwarded renderer report; caught by the full run). Round 6 judged only `typeof`,
  so such an object passed: nothing could be uploaded, `onError` heard unrelated TypeErrors and, on the detected path, the admission had
  committed. Every shape is in the variants table, on the detected path, `logException` and `upload`. And a throwing `before` whose
  `onError` throws too: `runFilter` called the application's callback raw, so the second throw skipped the bookkeeping after it (a
  forwarded renderer report's carried count was lost instead of staying owed) and reached the application from `logException` /
  `upload`. The client now has ONE guarded sink (its `onError` IS the guarded wrapper of the callback, so none of its dozen other call
  sites can throw either: invalid `logException` options, `notify`, the launch refusal, the tick timer, promise callbacks), the filter
  store the capture providers share carries it, and `runFilter` contains a throwing sink itself. Tests: the three paths with the
  carried count still owed, plus `logException`'s invalid options and `notify`.
  ROUND 8. (1) An edit IN PLACE was not judged: `before` mutating the request and returning it (`r.report.signatures = undefined`)
  skipped the shape check that a copy got. Now the problems the request ARRIVED with are listed before `before` runs
  (`requestProblems`) and the result is dropped only for a problem `before` ADDED (`describeNonRequest(handled, arrived)`): the same
  object and a copy are judged alike, and a forwarded report is never held to more than it arrived with. (2) The check is fair both
  ways: `null` counts as absent for `email` and `summary` (assembly reads them so; the limiter's key part too), and a field must be
  the request's OWN enumerable property (`Object.create(request)`, a class getter or a hidden field is "inherited or hidden":
  `JSON.stringify` and the marker encoder would lose it). `attachments: null` stays refused: the marker encoder maps any value but
  `undefined`. (3) A report with no usable top-level id (Electron main forwards a renderer's report as `{ source, report }`) got the
  recovery marker `undefined.marker`, shared by every such report: the client now keys lifecycle events, `bundle.reportId` and the
  marker by `reportIdOf` (the request's own id when it is a plain token, `isReportId`, else one generated once per request,
  `generateReportId`); the renderer incident provider sends the renderer's id only when it is a token; the node marker store refuses
  to `put` an id that is not a token and ignores such a `remove`. (4) A React report HELD for a launch that never runs it (the
  backlog is full, the launch has no client, a newer report supersedes it) left its component stack attached to the error: the
  web adapter's `runWithClient` now tells an `onDropped` on every path that drops the task, and React detaches only its OWN context
  (`detachDisplayOnlyContext`). (5) The application's `onError` was still called raw on SDK paths outside the client (Electron IPC
  receiver and control channel, renderer incident provider, user-identifier store, Next.js OTel provider, Nuxt edge Nitro plugin, Astro
  hydration, performance extension and controller, traceparent decorator, option validation, the umbrella's OTLP URL check). One
  helper, util `reportGuarded`, now also absorbs a rejected thenable (a sink that returns a rejected promise left an unhandled
  rejection: fatal under `--unhandled-rejections=strict`), and every launch entry wraps the sink once (`withGuardedOnError` /
  `guardedSink`, idempotent), so every part of the SDK it is handed to calls a guarded one. Left raw on purpose: the bundler plugin's
  build-time `onError` (a build callback; one that throws fails the build, as `@sentry/webpack-plugin`'s `errorHandler` does), and
  React's `ErrorBoundary` `onError` prop (the component's own callback, not a diagnostics sink).
  ROUND 9 (corrections to round 8). (a) Round 8's (3) was not enough: a request's own id, even a plain token, is not unique (two
  Electron renderers forward the same one, a `before` returns a fixed one, a provider fires one object twice, the next launch reuses
  it), and two submissions sharing a key shared ONE marker that the first to settle removed while the other was in flight (a crash
  then lost it). The client now keys EVERY submission (marker, `bundle.reportId`, lifecycle events, the marker's removal) by an id of
  its own, `generateReportId()` (time plus random, so unique across processes and restarts), never the request's id; one object
  submitted again goes on as a copy (with its flood note). Electron main's forwarded request carries no top-level id at all (ROUND 10
  (f): it now carries the renderer report's own id, for handlers; it still names nothing). Tests
  include a real-runtime e2e (node + bun): a `before` gives two incidents one id, SIGKILL, and the next launch delivers both. (b) A
  marker is LISTED under the key it is stored by (`ReportMarkerStore.list` sets `request.id` to the file name / IndexedDB key, and
  purges, telling `onError`, one no id can name): an origin/main `undefined.marker` had no `request.id`, so recovery removed nothing
  and re-uploaded it on every launch; the IndexedDB store, like the node one, refuses to `put` a non-token id. (Corrected by ROUND 10
  (a): purging threw away recoverable incidents. Only a marker that cannot be PARSED, or holds no request, is purged; a readable one
  under a key that is not a token is re-stored under a fresh `generateReportId()` key and listed under it.) (c) A forwarded report
  that is not a request (`signatures: null` could not be assembled, so its marker failed the same way on every launch; `labels: 'x'`
  uploaded as a string) is dropped by `RendererIncidentProvider` (core `requestProblems`, told once, its note owed again), and
  `recoverReports` drops and tells a marker whose stored request is not one instead of retrying it forever. The client itself still
  sends what a provider submits as it is (every SDK provider builds a whole request). (d) Round 8's (5) said every launch entry wraps
  the sink once: Bun's did not, and it built its default trace producers, which rebind the process-wide tracker, with the RAW sink
  BEFORE node decided to accept the launch, so a repeat launch or one without a token handed the live client's sampling its own raw
  sink and scheduler (an unhandled rejection on Bun 1.4.5). Bun now guards first and hands node its gates
  (`launchCore`'s internal third argument, `RuntimeLaunchDefaults.systemTraceDefaults`); node builds the producers only for a launch
  it accepts (a real `bun test` suite, `packages/bun/bun-test`, covers a throwing and a rejecting sink, a repeat and a tokenless
  launch).
  ROUND 10 (corrections to round 9). (a) A marker stored under a key that is not a token (an older SDK's `order:42.marker`, a
  129-character id, `undefined.marker`) is an incident, not garbage. Both marker stores now purge, and tell, only a marker they cannot
  parse or that holds no request. A readable one is re-stored under a fresh `generateReportId()` key: the node store writes the new
  file before it removes the old one, and a failed write keeps the old file and tells. IndexedDB lists it under the new key at once,
  and removes the old key after the new one is written. The marker is then recovered once and freed. This also holds for a dead
  sibling's marker in the browser coexistence store. (Corrected by ROUND 11 (a): the random key duplicated the incident, three ways.)
  (b) `recoverReports` dropped markers that assembly handles. Every problem class of `requestProblems` was fed through the real
  decoder and assembler. It throws on these: no source object, no report object, labels or signatures missing or null. A wrong-typed
  type, severity, source type, summary, description, email, labels, signatures or crash assembles, but writes it into request.json or
  crash.json against the upload contract. Assembly ignores the request id, the report id and the report's attributes. It drops an
  attachment list that is not one, with a diagnostic. So the ONE definition (`requestShapeProblems`) records, per problem, whether
  assembly still builds a contract-valid bundle. The live path and Electron's main still judge every problem (`requestProblems`).
  Recovery drops a marker only for one that assembly cannot handle (`unassemblableProblems`); its test runs each class through the
  real assembly. (Not the whole truth, corrected by ROUND 11 (c): the table checked TYPES only. A string that is no severity name or
  issue type, a non-string label, an undeclared mechanism or a non-string origin passed it and reached request.json against the
  contract, on the live path too.)
  (c) Null is absent for every optional field (`id`, `summary`, `description`, `email`, `crash`, `attachments`, `userAttachments`),
  wherever the definition is used. Every reader honours it: the assembler omits a null description and writes no crash.json for a
  null crash, the marker codec and the attachment limits leave a null list alone, the flood limiter keys a null crash as absent, and
  the drop note replaces a null description instead of producing `"null\n…"`. (Not every reader, corrected by ROUND 11 (b):
  `ignoreErrors`, `source.origin` and the flood signature's cause chain did not.)
  (d) Prepared uploads whose `before` returns one fixed object each carry their own frozen window (the surviving mutant
  `frozenCaptures.set(submitted, …)` is killed).
  (e) The real-Bun tests are typechecked: `packages/bun/bun-test` has its own tsconfig with `@types/bun` (`^1.4.5`, locked at 1.4.5,
  the Bun the local e2e runs; CI's `oven-sh/setup-bun@v2` sets no `bun-version`, so CI's Bun is the latest release, not pinned:
  corrected in round 11), and the package `typecheck` runs it. That found `bun-serve-interceptor`'s direct `globalThis as BunHost` cast, which Bun's
  real `Bun.serve` type rejects; it now goes through `unknown`. `ci-local.sh` runs `test:unit` with the step's
  `BUGSEE_REQUIRE_OTEL3=1` and installs Chromium, Firefox and WebKit as CI does (without the runner's Linux `--with-deps`). The drift
  test compares each step's `env:` and the browser set.
  (f) `ReportingRequest.id` is typed a string and handlers read it. Electron main's forwarded request now carries the renderer
  report's own id (checked a string first), the relation `createReportingRequest` gives every request. It names no marker or blob: the
  client keys each submission by its own key.
  (g) One object submitted again (a detector firing it twice, a `before` returning a fixed object) is now copied before flood control
  writes into it. The copy has a report of its own, keeps the exemption mark, and has the description the object had before the
  earlier note (core `resubmissionOf`). Previously the second admission overwrote the queued first submission's note count, which an
  Electron renderer reads when it finally posts, and appended its note to the report both submissions shared. A real renderer client
  holding both before the handshake posts counts 1 and 2, each with its own note.
  ROUND 11 (corrections to round 10). (a) A re-stored legacy marker duplicated its incident three ways.
    - The bundle an older SDK staged under the old id (`order:42`) no longer matched the marker, which was re-keyed before the replay
      read it, so both legs uploaded it.
    - The IndexedDB store listed the new key before its write succeeded, so a write that kept failing (quota) uploaded the incident
      on every launch.
    - A process killed between writing the new file and removing the old one left two markers: 3000 legacy markers, 3001 uploads.

    Now:
    - The new key is `legacyMarkerKey(old)`. It is deterministic (two 53-bit digests and the length) and in a `legacy.` namespace
      `generateReportId` cannot produce, so the next launch rewrites the same entry.
    - The marker carries the old key as `supersedes`. The marker-aware replay matches a staged bundle by either key, withholds both
      from the marker leg and retires the marker by the key it is stored under. Coexistence and the launch-recovery select read this
      through `skipReportIds` / `pendingReportIds`.
    - Removing the new key also removes the old one: for node, the file its latest `list()` read, once; for IndexedDB, the key it was
      hydrated from.
    - The node store writes the copy atomically (temp file + rename) and removes a temp file a killed write left. Every remove inside
      `list()` is guarded and told.
    - Repros: 3000 markers SIGKILLed mid-rewrite give 3000 uploads. A failing IndexedDB put gives one upload over three launches. In
      real Chromium, Firefox and WebKit, a staged blob plus a legacy marker give one upload.
  (b) Null is absent for every reader. `ignoreErrors` read through a `crash: null` / `summary: null` (forwarded JSON); the throw failed
  the filter open and a report the application asked to drop was SENT. Only string summaries, reasons and names are matched now.
  request.json no longer carries `source.origin: null`. A `cause: null` ends the flood signature's cause chain; before, it made the report
  unreadable and so exempt.
  (c) Values the contract does not declare. Checked read-only against appserver: the `/issues` body is not validated; it goes straight
  to a Mongoose `create`. An unknown issue type fails the enum, and a severity string that is no number fails the cast. Either way the
  incident is lost, answered HTTP 200 `ok:false`. A label `1` or a mechanism `42` is cast to a string, and a `null` origin is stored.
  Severity 'urgent' left the SDK as no severity at all, which is the server's default, "very low".
  Assembly (both assemblers, so the live path, recovery and Electron's forwarded reports) now sends the nearest valid value and tells
  through `context.onError`. It never drops the incident:
    - an unknown type becomes the one its trigger gives;
    - an unknown severity becomes the default for that type (a name in another case is the same severity);
    - labels and signatures keep their strings;
    - an undeclared mechanism becomes `programmatic`;
    - a non-string origin is left out.

  A non-string type or severity is therefore no longer unassemblable: such a marker is recovered and told. On the live path a `before`
  result that newly holds one is told, and since ROUND 12 (a) sent repaired (`requestProblems` is unchanged). Not normalised: a `source.type` outside the trigger enum (the
  server stores any string, and there is no runtime list of the enum yet).
  (d) The `@types/bun` note in (e) above is corrected: the types are locked at 1.4.5, and CI's Bun is not pinned.
  ROUND 12 (owner decisions 2026-12-06, and review findings).
  (a) `ReportHandler.before` FAILS OPEN. This replaces the fail-closed contract of rounds 6 to 8 and matches Android's
  `BugseeIssueReportingCoordinator.dispatchReportHandlers`, which wraps each handler so a failing one never loses the report.
    - Only an explicit `null` vetoes.
    - A throw is told, and the request is sent as `before` left it in place.
    - A return that is not a request (undefined, a primitive, a thenable, `{}`, a broken field) is told ONCE, and the ORIGINAL request
      is sent.
    - A field the SDK reads that the in-place edits broke is restored from a shallow pre-`before` snapshot into a new object (core
      `snapshotRequest` / `repairRequest`). The snapshot is three object spreads, taken only when a `before` is set. (SUPERSEDED by
      ROUND 13 (a): restoring a field put back what a scrubber had removed. Nothing is restored any more.)
    - Flood control commits on every path that sends.

    The same holds on Electron main's forwarded path and on every launch entry. Real-runtime e2e: node, bun, Chromium, Firefox and
    WebKit. ACCEPTED TRADE-OFF: a scrubbing `before` that throws half-way can send partially scrubbed data. An application that must
    never send unscrubbed data should wrap its scrubber and set the fields to safe values in `finally` (ReportHandler docs, browser
    README).
  (b) The rejection hook's per-minute capture cap (200, `maxCapturesPerMinute`) is removed. After the cap, every rejection was located by
  a marker frame instead of its call site, so one site signed two ways. That split it into two issues and gave it two flood-control
  bursts (2 signatures and 10 reports become 1 and 5). Cost (corrected in round 13; the round-12 figures measured a shallow stack only):
    - node: (corrected in round 14, Node 22) +2.4 µs (shallow stack) to +4.6 µs (40 frames) per stackless rejection in a tight loop;
      sustained at about 4,350 a second for 20 s, 2.0% of a core (shallow) and 3.3% (40 frames), against 0.8% / 0.9% with the cap
      and 0.6% / 0.7% with no hook;
    - memory flat, EXCEPT in developer mode: with DevTools or another CDP client attached, every retained reason keeps its call site,
      about 360 B per rejection (72 MB per 200,000 rejections, against 8.7 MB with the cap);
    - bun: about +1 µs per rejection, heap +1 MB, RSS +~4 MB (round 12, 20,000 rejections).

    Origins live in a WeakMap keyed by the reason or promise, or in the bounded primitive ring. Real e2e on node, bun and three
    browser engines. Regroup item (n) below.
  (c) The node marker store lists a legacy marker whose re-store fails under its new key and keeps the old file. Tested with the real
  `recoverInstances` and ENOSPC. The re-stored marker also registers the id written inside it as a `supersedes` alias, because HFS+
  stores the file name in NFD. The IndexedDB store's keys are not rewritten, so it needs no such alias.
  (d) Recovery sends a marker's attributes that are not an object as `{}` and drops a user identifier that is not a string, in one
  diagnostic (core `markerScope`). A seeded fuzz of 450 markers against the upload contract is committed
  (`instrumentation-tests/test/marker-fuzz.test.ts`).
  (e) Severities and diagnostics:
    - An undeclared severity falls back to the CONFIGURED `reportDefault*Priority` (`BundleAssemblyContext.defaultSeverities`). A
      recovered marker, whose context has none, uses the built-in default.
    - Each assembly tells ONE diagnostic.
    - When the bundle is rebuilt after a failed stream assembly, the repeat diagnostics are suppressed.
  (f) Repros:
    - `marker-rewrite.e2e.ts`: real node and bun children are SIGKILLed while they re-store legacy markers, until a kill leaves both
      files. Result: N uploads for N markers.
    - `legacy-marker.browser.e2e.ts`: a dead tab's staged blob and legacy marker in real IndexedDB give one upload in Chromium,
      Firefox and WebKit.
  (g) The nine exports that were public before this branch are no longer tagged `@internal`. The WebView size budget is raised to 237 KiB
  raw, with gzip staying at 81 KiB (approved by the owner on 2026-12-06). Round 12 measures 241,466 bytes raw (235.8 KiB) and
  80.5 KiB gzip.
  ROUND 13 (review findings).
  (a) PRIVACY: round 12's repair restored a field the handler had scrubbed. A scrubber that returned a copy with one bad field had
  the ORIGINAL request sent; one that set `crash = '[REDACTED]'` or `summary = 0` in place had the original crash and summary put
  back. FIX PRINCIPLE: what is sent is built ONLY from what the handler produced, and nothing it changed or removed is ever put back.
    - What it produced: the COPY it returned when that is an object other than the request and its report; else the request as its
      in-place edits left it. A copy that is a whole request (problems it arrived with excepted) is sent as returned.
    - Otherwise core `neutralizeRequest(produced, requestSkeleton(request))` builds a new request from it: a field the SDK reads that
      fails its check is LEFT OUT (summary, description, email, crash, attachments, userAttachments) or sent EMPTY (labels,
      signatures, attributes). Only STRUCTURAL strings, which hold no user content, come from the skeleton taken before `before` ran:
      the ids, the report type and severity, the source's type and mechanism (never its origin). A copy without a report (`{}`), or
      a request whose report was deleted, sends a MINIMAL report: the SDK's defaults (summary `Error`), no crash.json.
    - Told ONCE. A throw is told by the throw only.
    - Electron main applies the same rule to a forwarded renderer report that is not a whole request: sent neutralised and told
      once; only one assembly cannot build (no source type, no report object) is dropped (`unassemblableProblems`).
    - Committed LEAK ORACLE: `instrumentation-tests/test/before-leak.fuzz.test.ts`, 3 seeds x 120 random scrubbers each for `before`
      (in place, report replaced, copy, frozen copy, partial copy, async, a throw half-way, garbage after in-place edits) and for
      `after`, every field seeded with its own secret, through the REAL client and assembly: no replaced or removed secret in any
      bundle file, every report sent once, request.json and manifest.json contract-valid, told at most once. Real runtimes: the shared
      `app/before-fail-open.ts` scrub cases (a copy with one bad field, in-place crash and summary of the wrong type, a copy with the
      attributes dropped; a list since round 14) on node, bun, Chromium, Firefox and WebKit (`judgeBeforeCases`), and once on the express adapter path
      (`express-integration.test.ts`, real express and `@bugsee/node`).
    - WHAT CAN STILL BE PARTIAL (documented in the `ReportHandler` docs and the browser README): a `before` that throws half-way
      sends the fields it had not scrubbed yet; an `async` one sends what it scrubs after its first `await` (see (b)); one that
      returns garbage sends its in-place edits as far as they went. `report.attributes` is never written to the bundle at all
      (corrected by ROUND 14 (h): they are).
  (b) An ASYNC `before` is not awaited. Its edits after the first `await` reached the request the SDK was assembling (`labels = 5`
  made assembly throw and lost the report). The report is now sent as the request stood when `before` returned, as a DETACHED
  copy (`neutralizeRequest(..., detach)`: lists copied, records JSON-cloned), told once (`ReportHandler.before returned a promise:
  the report was sent without waiting for it`). Its settling, a rejection included, is swallowed.
  (c) `after`, an async `before` still editing, a forwarded report and a recovered marker all meet in ASSEMBLY, so a broken field is
  handled there, once, for all of them (chosen over re-checking after `after`, which would miss the other three): `buildRequestJson`
  leaves out labels or signatures that are not a list, a summary that is not a string (the SDK's default is sent), a description or
  email that is not a string (email falls back to the user identifier), a crash that is not a plain object (no crash.json), attachments
  or userAttachments that are not a list, all told in ONE diagnostic; `buildReportMembers` skips them the same way. Such fields are
  no longer unassemblable, so recovery sends those markers instead of dropping them. The same fuzz oracle covers `after`.
  (d) A hostile marker alias: a marker file is JSON anyone could write, so a `supersedes` (or the id written inside a legacy file)
  could name ANOTHER marker's real key and steal its staged blob. `createMarkerAwareBundleReplay` registers every real key first and
  an alias only when no key answers to it yet (the first marker listed keeps it); the node store registers the inner id as an alias
  only when it is not a valid key (the NFD case is a name no id can take). Tested with the real node store, replay and `recoverReports`.
  (e) The cost figures for the removed rejection-hook cap in ROUND 12 (b) were a shallow stack only; corrected there.
  (f) The async-origin wrapper's per-method budget (200 captures a minute) is removed for the same reason as the rejection hook's: past
  it, a call passed through unrecorded and one site signed two ways. Every call of a wrapped method is captured (bounded again by
  ROUND 14 (g): a method that never fails stackless stops recording). Measured in node
  (V8, the engine Chromium shares) over 100,000 calls of a method that rejects stackless: +1.4 µs (shallow stack) to +2.0 µs
  (40 frames) per call; heap flat when the reasons are dropped (+1.1 MB); when the application RETAINS every rejected reason, each
  keeps its origin alive, about 410 to 700 bytes more per reason (45.7 MB against 4.9 MB at 100,000 shallow). Chromium e2e: 400
  `AudioContext.close()` calls on a closed context from one site give ONE signature (the cap restored makes it fail).
  (g) Test gaps: `marker-rewrite.e2e.ts` now asserts a kill landed between the two steps (kills bounded by time, 75 s, since 150
  node kills still missed about one run in twelve); the client's rebuilt-bundle diagnostics are tested with a problem only the
  retry reaches (an attachment named like a bundle member), which the `told.size === 0` mutant survived.
  (h) The WebView size budget is raised to 239 KiB raw and 82 KiB gzip (the owner's 2026-12-06 decision to raise it): neutralisation and
  assembly coercion took the bundle to 242,920 bytes raw (237.2 KiB) / 81.0 KiB gzip, 232 bytes over 237 KiB.
  ROUND 14 (review findings).
  (a) A recovery marker never outlives what `after` scrubbed. The marker is rewritten when `after` changed the request (the change
  signature now includes the source) or when what is sent is not the request itself; a rewrite that fails (a throw or a rejected
  store) REMOVES the marker at once, so a crash before the upload never sends the pre-`after` request. `encodeRequestForMarker` is
  tolerant: it always returns a NEW plain JSON-safe object, the crash as `wireCrash` sends it, any value JSON cannot hold left out
  where it sits, never running the request's, the source's or the report's own `toJSON`. Leak fuzz: the last marker and the bundle
  the next launch recovers from it are judged by the same oracle as the live bundle.
  (b) A crash that cannot be serialised (a cycle, a BigInt, a throwing `toJSON` or getter) made assembly throw and lost the report.
  Core `crash-wire.ts`: `wireCrash` sends a JSON copy, or the CONTENT-STRIPPED crash with ONE diagnostic. An `after` that deletes the
  report or the source has the request NEUTRALISED like `before`'s (a minimal report with the stripped crash), told once
  (`ReportHandler.after left the request unsendable (...)`). An `after` that leaves a crash that cannot be serialised costs only the
  crash (corrected in round 15: the text said neutralised): the full report is sent as `after` left it, its crash stripped, told once
  by assembly (`Report crash cannot be serialised (...): sent stripped to its exception names and frames`), because a crash problem
  is assemblable. An Electron renderer's report that
  cannot be serialised is delivered, stripped. A `source.type` outside the trigger enum (`REPORTING_TRIGGER_TYPES`, protocol) is
  sent as the type's trigger (crash, error, `unknown` for a bug), told.
  (c) `report.email` is filled in BEFORE `before` runs (the request context's user, else the global identifier), so what the handler
  sees is what is sent: deleting it or setting it to null sends no email. Markers carry no user identifier any more; the report
  carries its email. A throwing `before` is told twice: its error, then `ReportHandler.before threw: the report was sent as the
  request stood when it threw`.
  (d) The description's stack is scrubbed like the crash frames (`scrubStackText`: a V8 `at` line's and a Firefox/WebKit `fn@url`
  line's location through the same `scrubLocation`; message lines untouched): a token in a script URL's query and a Node absolute
  path (the home directory) reached request.json there. The worker never signs on the description (managed workers even clear it).
  (e) Nested crash shapes are coerced at assembly to what the worker reads (`crash/javascript.py`, `crash/managed/common.py`): a frame
  that is not an object with a string `trace`, a frame field of the wrong type, a reason or domain that is not a string, a cause or
  suppressed link that is not an object, a `frames` that is not a list (sent as `[]`), a name that is not a string (sent as
  `"Error"`), a signatures list with a non-string; one diagnostic. Open for the backend team: the worker should wrap
  `process_crash_report` to fail soft on a malformed crash.json from any SDK.
  (f) Minimal reports (a copy without a report, a deleted report, a broken crash) carry the CONTENT-STRIPPED crash (`strippedCrash`:
  every link's name and frames, the frames' structural fields only; never a reason, a domain, a local or a source line), so they
  group with the full report (`sha1_noreason`) instead of opening a new issue. Tested: no secret, and the structure equals the full
  report's.
  (g) The async-origin wrappers' CPU cost is bounded again, without splitting a site: each wrapped method stops recording after 1,024
  settled calls in a row with no stackless rejection (fulfilled, or rejected WITH a stack), then records one call in 1,024 (a
  probe); a stackless rejection while recording makes the method recorded FOR GOOD, and `arm()` (an unlocated stackless rejection)
  records every quiet method again. A method that fails stackless therefore signs every failure at its call site, and
  `scheduler.yield` / `postTask`, which never do in practice, cost nothing after their first 1,024 calls. The trade-off: a method
  that succeeded 1,024 times and then starts failing stackless has its first failures (until a probe or an `arm()`) located the
  other way. Measured (the reviewers' 14k calls/s page, 2 runs each, busy ms per 16 ms frame): Chromium 1.35 / 1.61 against 1.22 /
  1.34 with the old cap (+11% / +20%; round 13's uncapped 1.68 / 1.83); Firefox 3.01 / 2.96 against 3.04 / 3.11 with the cap (round
  13: 4.63 / 4.75). `scripts/async-origin/bench.mjs` (none against the SDK, 15 s): Chromium +9%, Firefox +13%, WebKit +1%. Node 22
  tight loop (a method that rejects stackless, so always recorded): +2.1 µs (shallow) to +4.0 µs (40 frames) per call; Chromium
  sustained 5,000/s for 300 s about +2.6 µs per call; about 475 B per reason the application retains. E2E on Chromium, Firefox and
  WebKit: 400 `AudioContext.close()` of a closed context, and 400 `decodeAudioData()` of bytes that are not audio, from one site
  give ONE signature, and one more call from another site signs apart (`stackless-followup.browser.e2e.ts`).
  (h) `report.attributes` were never written into the bundle (pre-existing: the manifest `attrs` came only from the global and
  request-context attributes, so the HTTP-error detector's `http_*` attributes were lost too). Owner decision 2026-12-06: they are
  written into the manifest `attrs` OVER both (global < request context < report), as the report handlers left them: attribute
  values only (a string, a finite number, a boolean, a list of strings), the rest left out and told once by COUNT (the names are the
  application's); absent or null means none, untold (`attributes` is now an optional field), never restored. #337 (Android parity: `IssueReportingRequest.initializeReport` copies the global attributes into the report before its handlers run): when a `before` or `after` handler is set, the global and request-context attributes are merged INTO `report.attributes` first (the report's own winning), so a handler sees them and a key it deletes is not sent; such a request is marked, and assembly and the recovery marker add neither layer again. The worker reads
  `attrs` as an object and only special-cases `bugsee.device_name`; its size limits (1 KB a pair, 25 KB in all) apply. Marker and
  recovery keep them; the leak fuzz plants a secret in them. E2E: a real 503's `http_status_code` / `http_method` / `http_url` /
  `http_status_text` reach the uploaded manifest on node, bun and Chromium (`instrumentation.e2e.ts`,
  `report-attributes.browser.e2e.ts`).
  (i) `marker-rewrite.e2e.ts` is deterministic: the child kills itself in the node store's `afterRestore` seam (between writing the
  re-stored copy and removing the old file) at re-store 1, 17 and 60; a bounded random-kill smoke (8 rounds) keeps kills inside the
  atomic write covered. The exactly-once recovery assertion runs in both, always.
  (j) Scope, unchanged and documented: console, network and log capture are not scrubbed by `before` (the event filters are), and a
  native crash recovered on the next launch passes no report handler (`native-crash-recovery.ts`).
  (k) The WebView size budget is raised to 245 KiB raw and 84.5 KiB gzip (owner decision 2026-12-06: 244 KiB for the 249,734 bytes
  measured after (a) to (g); the attributes fix (h) adds 0.5 KB, 250,215 bytes / 83.4 KiB gzip). The WebView carries assembly code
  it never runs (it forwards reports to the native host): making `client.ts` take the assembler from its caller is the known way to
  win about 4-5 KB back (a follow-up option, not done).
  ROUND 15 (review findings).
  (a) Every crash and JSON walk is bounded. JSON re-expands a shared part at every reference, so `exception.suppressed = [e, e]` (or a
  fan-out tree, or a getter that makes a fresh object on every read) was 2^64 visits: an `after` handler leaving it took a Node host
  down with "heap out of memory". Core `bounded-json.ts`: `jsonTree` is JSON's own copy (it throws what JSON throws) under a budget of
  nodes (25,000), characters (16 MiB) and depth (256), past which it throws `JsonLimitError`; `lenientJsonTree` leaves out what it
  cannot copy. `wireCrash`, the crash check, the async-`before` detach, the marker encoding (ONE budget across a marker's fields), the
  change signature and a thrown object's reason (cut and marked `…`) all go through it. `strippedCrash` keeps 64 links IN ALL, each
  object once, 256 frames per link out of the first 1,024 it scans; `fitException` names the first 32 fixes and counts the rest; the
  flood limiter's key reads the first 1,024 frames of a link. Tested through a real client with `before`, `after` and an async
  `before` (fan-out 2 and 3, 1M-deep chains, 1M lists, cycles, fresh-getter trees, proxies): each report is sent.
  (b) A `before` veto is TYPE-GATED (the owner rule: only an explicit null vetoes THAT report). The dedup remembers which types were
  vetoed for a thrown object: a report of a vetoed type stays quiet behind it, one of another type (on Node, the crash a vetoed error turns
  out to be, or the rejection or logged error of a vetoed crash) is filed through its own filters. Since #659 a page's window `error` is an
  `error` too (an unhandled one), so in a browser the logged error and the uncaught error of one object silence each other. An accepted report keeps the
  one-object-one-report dedup.
  (c) Electron: the renderer's pipeline marks a forwarded report's email as SETTLED on the wire (`es: 1`, core `settleEmail`), so
  main does not fill in its own user identifier where the renderer's `before` removed it. An envelope without the marker (an older
  renderer) keeps main's fill.
  (d) In browsers a `logException` report of an OBJECT, logged as handled, waits ONE task before assembly reads it (core
  `holdLoggedReport`, browser `nextTask`: a `MessageChannel` message, which a background tab does not throttle). WebKit runs the
  queued microtasks before it fires the window `error` event, so in `catch (e) { logException(e); throw e }` the logged report was
  already in assembly and the crash was filed beside it (two issues: the worker signs `handled`). Now the same task's detection still
  reaches it: a crash upgrades it (Node), and since #659 a page's window `error` flips it to `handled: false` (it stays an `error`). `flush()` and `stop()` end every hold at once, and every report logged before them that has not reached assembly
  (a page hide flushes, a relaunch stops); a hold that rejects or throws ends at once. Considered instead: upgrading an assembled,
  unsent bundle (rewriting it in the upload queue), rejected for its reach (the durable queue, the marker, the bundle bytes) against
  one task of latency. Real-engine e2e (`catch-log-rethrow.browser.e2e.ts`): setTimeout, rAF, a listener, the app's own `error`
  listener, React 18 production without a boundary, zone.js propagate and catch-log-rethrow give ONE report (an unhandled error, #659) on Chromium,
  Firefox and WebKit; without the hold 9 of its cases fail on WebKit (Chromium and Firefox pass either way). A logged report never
  rethrown is sent as the error, an awaited `logException` resolves promptly, and a page hide sends a report whose task never comes
  (`launch.test.ts`).
  (e) Stacks: an eval / new Function frame names its ORIGIN (`eval at fn (<origin>:l:c), <anonymous>`); a LOCAL origin (`file://`, an
  absolute POSIX or Windows path, a directory's own balanced parentheses included) is now scrubbed like any frame location, in the
  parser and in `scrubStackText` (it carried the install directory into the trace, `data.source` and the description, and changed the
  signature with it). `scrubStackText` sets formatStack's ` debugId=` suffix aside before it scrubs (a sensitive LAST query parameter
  swallowed `:line:col)`). Node's decorated header (`<file>:<line>`, the source line and a caret, above the message of an error thrown
  in code compiled from a named file: vm with a `filename`) is scrubbed as a location, found by the new real-node test. Real node
  (`eval-frames.integration.test.ts`) and bun (`bun-test/eval-frames.test.ts`): no install directory in crash.json or request.json,
  the same application frames from two install directories; Chromium e2e: the eval origin's script URL is sanitised.
  (f) The WebView size check measures the SHIPPED artifact: the package's own tsup IIFE target, built through tsup's API into a
  temporary directory; self-containment and loadability are checked on it too. The esbuild re-bundle it measured was about 2.3 KB
  smaller than what ships.
  (g) Tests adopted from the reviewers: a crash while the logged report's enqueue is pending is filed (K30), a flood-control drop
  forgets the claim, the email removed by the error's `before` stays removed on the crash upgrade (K3), a vetoed logged crash.
  CI: `ci-shards.test.ts` fails on `continue-on-error` on any job or step of `ci.yml`, a job-level `if` other than the aggregators'
  `always()`, and a step-level `if` outside its allowlist; since round 16 also on any step of the local composite actions the jobs use
  (`.github/actions/*/action.yml`, with their own allowlist of input switches). The React reused-error e2e flushes the boundary's report before the rethrow (its count
  depended on how far assembly had got). Docs: `after` leaving an unserialisable crash costs only the crash (ROUND 14 (b)
  corrected).
  ROUND 16 (review findings).
  (a) Privacy: a `before` that scrubbed the frames in place but left the crash over the JSON limit (`crash.context = Array(30000)`)
  had the crash replaced by the content-stripped crash of the ORIGINAL request, taken before `before` ran: the scrubbed frames reached
  the upload and the marker. A crash the handler left that cannot be serialised is now stripped from ITS crash, as `after` is at
  assembly; content is never restored (sync and async `before`, marker included).
  (b) A veto belongs to its occurrence: a fresh dedup claim (the window expired) starts a new one, so a veto of an earlier window no
  longer silences a later `logException` of the same object without asking `before`.
  (c) Every walk of a list a report carries reads its LENGTH first. Holes cost the bounded JSON walkers nothing, so a sparse list of
  length 2^32-1 left by a handler was walked to its length (labels and signatures about 43 s, attachments never ended, an attribute
  value spread into an array that did not fit in memory). `MAX_REPORT_LIST` (1,000) bounds labels, signatures, attachments,
  userAttachments and a list-valued attribute: a longer one is a problem of its own (not assemblable, so `before` and `after` both
  neutralize it), sent as none and told. `upload({ attachments })` is bounded where it is read too. `strippedCrash` scans at most
  4 x 64 entries of a `suppressed` list. `REASON_JSON_LIMITS` (4,096 nodes / 64 KiB) is pinned by read counts.
  (d) Browser navigation (R1/R2): an error in the same task as `location.reload()` issued its marker put a few milliseconds before
  `pagehide` and the IndexedDB transaction never committed. Pre-existing (origin/main the same or worse). The marker store is now
  journaled synchronously in localStorage (browser-utils `marker-journal.ts`: a put and a remove's tombstone are written at the call,
  cleared once IndexedDB commits, overlaid on load). Measured, N=8 per case, headless, uploads per run (main / branch before / after):
  Chromium throw + reload 0/8, 0/8, 8/8 one crash; Chromium logException + reload + throw 0/8, 5/8 as `error`, 8/8 one crash;
  Chromium logException + reload 0/8, 7/8, 8/8. WebKit is never lost; runs with a DUPLICATE upload: throw + reload 8/8, 4/8, 5/8;
  logException + reload + throw 8/8 (main files the error AND the crash, a third upload in 5/8), 3/8, 3/8; logException + reload
  6/8, 1/8, 2/8 (the after/before difference is within run-to-run noise at N=8). Remainder,
  recorded open: on WebKit the live upload reaches the server after the page left, so its retire never runs and the next load
  recovers it again (only an idempotent upload, keyed by the report id, closes it). Not done: `keepalive` / `sendBeacon` for the
  upload, because the bundle is assembled asynchronously through IndexedDB before any upload starts, so there is nothing to send
  when the page leaves.
  (e) U1: an Error whose stack was stripped (or emptied) is located by the CALLER's frames, as a thrown non-Error is (its message
  marker alone grouped every call site of one message together); an adapter's call site ships behind the marker; its causes keep
  their markers. The call site is taken only when the Error has no frames of its own.
  (f) A Windows UNC eval origin (`\\server\share\...`) is scrubbed like a drive-letter one.
  Recorded, not changed: (1) Electron: main's user identifier no longer reaches a renderer's reports (the renderer always settles
  its email, `es: 1`); the cost is that an application setting the user only in main sends renderer reports without one. A
  handshake copy is cheap but goes stale when main changes the user later; a correct sync needs a control broadcast on every change
  and puts main's identifier into every renderer, including ones that host remote content. Not built. (2) WebKit
  `logException(e); flush(); throw e` files two reports: `flush()` ends the hold by design. (3) A veto is keyed by report TYPE, not
  mechanism: a vetoed rejection also silences a later `logException` of the same object (both are `error`). (4) An eval origin
  under a directory with an UNBALANCED `(` is not scrubbed (the origin cannot be delimited without a path grammar).
  ROUND 17 (review findings).
  (a) Privacy: a crash that a `before` leaves UNUSABLE (not an object, no exception object) is replaced by a MINIMAL crash, never by
  a stripped copy of the original. A crash it leaves that cannot be serialised is stripped from the handler's OWN copy (its names and
  frames), never from the original. Round 18 (owner decision): the minimal crash is `Error` with ONE constant marker frame
  (`at <unusable crash> (<unknown>)`, `data.member` `<unusable crash>`, a user frame; no file, line or content), so the worker signs
  it (with no frame it made no signature, and each was an issue of its own). Round 19 correction: such reports of an app group
  into TWO issues, handled and not, because the worker hashes `handled` into the signature (until bugsee-background-worker#218 drops it for JavaScript) (`worker/crash/managed/common.py`,
  `crash/javascript.py`), not into one.
  (b) A stack-stripped Error reported through an adapter (express, fastify, koa, hono, the web adapter, webworker, vercel-edge) is
  located by the adapter's call site; the SDK's own frame never leads. The call site is parsed lazily, only when the Error has no
  frames.
  (c) Each list is read ONCE. A Proxy could answer `length` with 1 to a bound check and 2^32-1 to the walk. Each list a report
  carries is now read once into a bounded plain array (core `list-snapshot.ts`: `snapshotList`, `listLength`) where the SDK first
  meets it: `createReportingRequest`, and `settleLists` right after `before` / `after`, before any shape check. Only that copy is
  checked, copied and sent. The readers a request reaches without a handler do the same: assembly, `resolveUserAttachments`, the
  marker codec and `neutralizeRequest`. crash-wire reads each length once and peeks at entries lazily.
  (d) Fail soft. A list that cannot be read drops only its field: a throwing index getter, a throwing `length` or a revoked Proxy.
  A required list is sent empty; an optional one or an attribute is left out. It is told once ("Report lists left out (...): the
  report was sent without them"), and the report is sent. `upload` never throws on one. A report that refuses the write gets a
  copy, frozen where the original was.
  (e) The marker journal heals itself:
  - at most 256 Ki UTF-16 units per namespace (up to about 512 KiB of storage; round 20: tombstones have their own 128 Ki share);
  - entries are stamped (`<ms>|<text>`, a tombstone `<ms>`) and swept after 7 days, of every instance, then oldest first while
    over the total;
  - replay goes on when IndexedDB fails to load (round 17); round 18: the journal is read FIRST and IndexedDB is waited for at
    most 2 s (`loadTimeoutMs`), so one that never answers (an open that hangs) no longer holds the replay, the marker store's
    `whenReady` or a dead sibling's recovery forever; its late answer is ignored (what it holds is recovered at a later launch);
  - a refused `setItem` removes the older entry;
  - `onError` is told once when the journal is full and when localStorage is blocked (round 18: and when IndexedDB is silent);
  - round 18: a put also expires stale entries, and never counts them against the total. localStorage expires nothing by itself:
    an origin the app never runs on again keeps its entries until the browser clears the site's data.
  Downgrade:
  - An SDK without the journal leaves the entries in localStorage.
  - The round-16 journal reads a stamped entry as the marker's text. That text cannot be parsed, so the marker is purged. Where
    IndexedDB had committed the same marker, the stamped copy shadows it, so that incident is lost too. Only an entry still
    pending at the downgrade is affected (7 days at most). Recorded, not changed.
  (f) Claims: what an occurrence leaves for a thrown object (its report, its veto, or a forget) is keyed by ITS dedup claim. A
  `before` that outlived the window while the object was taken again (a new claim) used to write onto the newer claim. Concretely:
  - an earlier veto split the newer error's crash into a second report;
  - a drop forgot the newer claim's veto.
  Each fresh claim gets a token; writes happen only under the current token.
  Recorded, not changed: `persistUserIdentifier: false` keeps the identifier STORE empty. A report's email still lives in its
  incident marker, in the journal until IndexedDB commits, and in the upload queue (documented in `launch.ts`).
  ROUND 18 (review findings).
  (a) Hostile values anywhere a handler reaches. Every predicate the report path judges a request with is non-throwing
  (`list-snapshot.ts` `arrayTag` / `isPlainRecord`: `Array.isArray` throws on a revoked Proxy; `isPlain` guards
  `Object.getPrototypeOf`). Assembly reads the request ONCE, guarded, into plain objects (`readableRequest`): what cannot be
  read is left out and told in the one diagnostic. The marker change signature (run before `after`) and the crash upgrade read
  each list once, bounded. A crash upgrade that cannot read the logged report files the crash on its own, quietly (the logged
  report's assembly tells it). A fuzz (`client-hostile-fields.integration.test.ts`) sets request fields to 7 hostile values
  through 5 handler paths for `logException` and `upload`, and through the crash upgrade: no hang, no throw, sent, told once.
  Round 19 correction: that list was written by hand and was NOT every field. It is now driven from the request's types (see
  ROUND 19 (b)).
  (b) Public calls never throw past the claim: `logException` / `upload` / a prepared upload read each option once, guarded
  (an unreadable one is left out, told once, naming only the public options); a seam that throws after the claim (an injected
  stack parser) ends in `{ ok: false }`, told, and RELEASES the claim, so the rethrow's detector files the report.
  (c) Claims are the realm's (`dedup.ts` `currentClaim` / `releaseClaim`): another client's fresh claim ends this client's.
  (d) `setAttribute` refuses a value an attribute cannot be (a cycle, a BigInt, a revoked Proxy, NaN, a list holding a
  non-string), told, the attribute left as it was; a list is kept as a copy. The manifest checks the global and request-context
  attributes like the report's own (told once per report).
  (e) The minimal crash's marker frame, and the journal's IndexedDB timeout and write-time expiry: see ROUND 17 (a) and (e).
  (f) Recorded, not changed:
  - Under an all-IndexedDB hang, the coexistence bundle store and the capture `collect` sources can still wait. Only the
    journal's replay is bounded.
  - The journal recounts localStorage on each put. An in-memory index would undercount what other tabs write unless it listened
    to `storage` events, and puts are once per report and rate-limited.
  - WebKit double upload with a busy second tab (#332).
  - koa, hono and nest frames look like user frames only through the monorepo's source links.
  WebView: 264,381 B raw / 90,069 B gzip against a new 260 / 90 KiB budget. Item 3 costs +82 / +29; the rest of the round
  +3,041 / +1,074.
  ROUND 19 (review findings).
  (a) A silent marker database no longer uploads an incident twice. The journal's load says when it is PARTIAL (browser-utils
  `loadAllStatus()`: `{ entries, complete, late? }`; a failed load is incomplete too), and the marker store carries it as
  `hydration`. While the markers are incomplete, recovery does only what it can retire: the bundle replay
  (`createMarkerAwareBundleReplay`, `complete: false`) defers a staged bundle whose incident is not listed (it stays staged), listed
  incidents and incident-less bundles go on as before, the marker leg reads capture through a read-only view (no sweep of capture an
  unread marker needs), and an explicit `bundleStore` holds back every bundle that names an incident. A LATE answer runs the
  dead-sibling recovery once more, in full, unawaited (a database that never answers cannot hold `stop()`), skipped after
  `release()`. Loads running together share ONE 2 s deadline per launch. Real browsers, uploads per incident, 8 runs each: hung
  database over 3 loads and late (5 s) database, Chromium / Firefox / WebKit 8 of 8 TWICE -> 8 of 8 ONCE
  (`marker-journal-recovery.browser.e2e.ts`). Open: a bundle database that fails to READ can still lead to a duplicate later, and a
  hung BUNDLE database still holds recovery open.
  (b) The request-field fuzz is driven from the TYPES. `Record<keyof T, true>` maps of the request, source, report, crash and
  exception fail `tsc` when a field is added and not fuzzed; each field is also tried as a throwing getter, and each list's single
  entries are fuzzed. It found `neutralizeRequest` listing an attachment entry's keys unguarded: a Proxy whose `ownKeys` throws passed
  every check, and an ASYNC `before` lost the report to the minimal one. Now that entry alone is dropped and a source that cannot be
  copied is the SDK's own (sync / async parity tested). A request / report id VALUE set after `before` is inert.
  (c) Report attachments fail open: each entry's data (a string, ArrayBuffer, typed array or DataView, at most 64 MiB) and name (1 to
  255 characters, no control characters, not `__proto__`) are checked once; a bad entry is skipped and told, the report sent.
  (d) Every public Client method fails soft (`log`, `addBreadcrumb`, `event`, `trace`, filter setters, `setReportHandler`, the
  handler's hooks read where used, `flush` / `stop` timeouts), fuzzed per argument position. The platform entry points read their
  options once, guarded (util `readCallerOptions`): web-adapter, webworker, vercel-edge, electron. Builders with required
  collaborators still throw (no empty object to return, no `onError`).
  (e) A tombstone no longer expires: it is cleared only when its IndexedDB delete is confirmed, and is bounded by counting against the
  journal budget (one that would exceed it is not written, told; cleanup drops puts first). Real browsers, +8 days: 2
  uploads -> 1 in all three engines. Round 20: tombstones have their own share and expire on a complete load, see ROUND 20 (e).
  (f) Adapters: the node request-context store's `setAttribute` never throws; express, fastify, hapi, elysia and nestjs report
  despite a route-stamp failure.
  (g) Recorded, not changed: under a TOTAL IndexedDB hang Chromium and Firefox still lose the report on the second load; with
  localStorage blocked or over quota Chromium recovers 0 to 1 of 3; the customer esbuild ESM entry is 271,308 B raw / 93,484 B gzip
  (no budget).
  WebView: 267,840 B raw / 91,139 B gzip against a new 264 / 91 KiB budget. (c) costs +791 / +346; (b) and (d) +2,668 / +724; the
  rest 0.
  ROUND 20 (review findings).
  (a) Caller-supplied bytes are never measured or read through their own properties. Core `attachment-data.ts` saves the built-in
  TypedArray, DataView and ArrayBuffer getters at module load and calls them through `Reflect.apply`, so a prototype spoof, a lying
  `length` / `byteLength` or a Proxy throws there and is refused as "not bytes"; bytes are copied once into a plain Uint8Array after
  the bound check (64 MiB). A string is refused unscanned when longer than the bound in characters, else measured exactly in UTF-8
  bytes. It is the ONE normalisation point: SDK and user attachments, the report copy, the content hash, and the JSON hop (bytes as
  `dataBase64`, a refusal as `dataRefused`, told and dropped on decode), so live, marker, Electron and WebView paths send the same
  bytes. Interceptors use the no-copy `byteView` and turn an unreadable chunk into `cant_read_data` (node request body, fetch response
  stream); Electron pixel video likewise.
  (b) request.json free text is bounded: `summary`, each label / signature, the email and the origin at 1,024 characters,
  `description` at 65,536, cut at a character boundary with `… [truncated]` before the stack scrub. Logs and `events.user` are not.
  (c) Host-boundary reads. A request context and an options argument belong to the application: read at most once, guarded. A context
  field that cannot be read or has the wrong type is told once and left out (`readContextIds` / `readContextString`); the report is
  still produced, and a trace is propagated (node, the adapter-kit meta tag) only as W3C ids. Every public entry reads its options
  through util `readCallerOptions`: not an object is no options, `__proto__` is never taken as the prototype, prototype getters are
  read with the object as receiver, non-enumerable keys are seen, unreadable keys are named once. The edge store's `setAttribute`
  never throws.
  (d) A departed browser realm sends nothing. WebKit keeps running a page's pending continuations after it left, and through the
  WindowProxy its `globalThis` timers and `fetch` are the NEXT page's: a cancelled upload's 10 s retry re-sent the incident from the
  old page while the new page recovered it too (the round-19 "late marker database" duplicates; the late database only kept the new
  page open past the retry). `createFetchTransport` refuses every request of a realm whose own `document` is not
  `globalThis.document`, as a retryable failure, so the marker stays and the next page recovers once. WebKit (N = 16 per case):
  baseline 1 -> 0, marker database 2.1 s late 12 -> 0, all IndexedDB 5 s late 13 -> 0, hung 9 -> 0 duplicates; Chromium and Firefox
  0 -> 0. Open: a departed page can still reach the next page's `indexedDB` and timers.
  (e) The journal bounds pending puts (`maxTotalChars`, 256 Ki UTF-16 units) and tombstones (`maxTombstoneChars`, 128 Ki) separately;
  neither is swept for the other. A tombstone goes when its delete commits, or when a COMPLETE load shows its key absent; past its
  share the oldest go (told once). With deletes always failing, 1,472 tombstones fill the share. +8 and +30 days: 1 upload.
  (f) Recorded, not changed: nested option objects (replay, canvas, performance) are read raw by their consumers; the node and edge
  stores' `setUser` / `setTrace` are unguarded; nine lower-level builders still throw on `null` / a revoked argument (ROUND 19 (d));
  the customer esbuild ESM WebView entry is 274,708 B raw / 94,537 B gzip (no budget).
  WebView: 270,452 B raw / 92,066 B gzip against a new 267 / 92 KiB budget. (a) and (b) cost +1,179 / +509; (c) +1,433 / +418; (d)
  and (e) 0.
  ROUND 21 (review findings).
  (a) `readCallerOptions` walks the prototype chain with a visited set and at most 64 levels (`Object.prototype` not counted); a
  circular or deeper chain is no options, told when `onError` can be read. An own `undefined` key is kept (relaunch clears a kept
  seam with it); a prototype function is bound to the application's object, an own one passed on as is (identity kept).
  (b) Every message read from a thrown value goes through ONE guarded, bounded reader (`text-bound.ts` `messageText`).
  (c) ONE W3C id rule (`w3cId`: exact length, hex, not all zero, lower-cased) for request.json, capture stamping, node propagation,
  the SSR meta tag and `parseTraceparent`; anything else is dropped, told. Ids are dropped when too long, never cut (a cut id is
  another id); free text (attachment names) is cut with the marker; attribute values over 1,024 characters are refused (Android).
  (d) The departed-page refusal is a retryable failure (core pipeline: `ok: false`, not permanent), proven through the real
  launch over a shared IndexedDB, and by a deterministic iframe e2e in which WebKit's departed realm always retries.
  (e) Open: `instanceof` on a self-referencing Proxy never ends in JavaScriptCore (`isGenuineError`); bfcache, iframe reuse and
  the Electron renderer are not exercised for (d).
  WebView: 271,440 B raw / 92,414 B gzip, within the unchanged 267 / 92 KiB budget ((b) and (c): +988 / +348).
  ROUND 22 (review findings).
  (a) Every public entry reads its options ONCE through `readCallerOptions`, relaunch included (eight relaunch entries read
  `options?.carrier` raw and threw synchronously); every relaunch is async. A repo guard
  (`instrumentation-tests/test/caller-options.guard.test.ts`) fails on a raw read of an entry's options parameter.
  (b) `readCallerOptions` binds only a class METHOD (a prototype data property below `Object.prototype` with no own keys beyond a
  plain function's), cached per (object, key); an inherited function with its own keys (a transport's `acceptsBundleBody`) keeps
  its identity. An own function whose own-ness cannot be checked is kept, unbound, and told. `Object.prototype` is found by
  identity (another realm's by shape), never by an own `isPrototypeOf` key.
  (c) An SDK listener, wrapper or hook on an application emitter never throws into the emit: node http client `error` /
  `response` (prepended, transparent: an unlistened response is drained again), incoming-server `close`, `Bun.serve`, `warning`;
  capture fetch / XHR; express / koa / nestjs / cloudflare / nuxt hooks; trackers, electron, webworker, astro listeners. A message
  read there goes through `messageText`.
  (d) A realm departs only if, when the transport is built, its own `document` is a `Document` of the realm whose `defaultView` is
  `globalThis` (a DOM shim never is, so a server / edge app is never refused). A refusal is told once to the new
  `FetchTransportOptions.onError`. Linux WebKit (Docker, Playwright 1.65.1 noble, arm64) runs the departed retry 8 of 8, so the
  deterministic e2e's hard precondition holds on every platform; with the `defaultView` gate disabled WebKit uploads twice.
  (e) The node and edge request-context stores apply the client's attribute rule (`settableAttribute`: refused over 1,024, told
  once, old value kept). A report attribute left out of the manifest takes its key with it. `encodeAttachments` reads `data` once.
  The retry de-duplication keys on the whole message (`messageKey`: cyrb53 + length), not on its first 1,024 characters.
  (f) The two "flaky" tests: the koa stripped-Error test was cwd-dependent (vacuous per package, failing from the root); koa now
  passes its middleware as the call-site boundary and the SDK-frame check resolves against the working directory (koa, express,
  fastify). bundler-plugin-core "pairing is not quadratic" compares CPU time, best of 3.
  (g) Open, pending an owner decision: `instanceof` / `isPrototypeOf` on a Proxy whose `getPrototypeOf` returns itself never ends
  in JavaScriptCore (Bun, WebKit); 61 sites in `src`, `isGenuineError` among them. Attribute KEYS are unbounded; Android's
  25,600-character total is not applied.
  WebView: 272,532 B raw / 92,873 B gzip, within the unchanged 267 / 92 KiB budget (+1,092 / +459: (b), (c), (e); (d) is 0).
  ROUND 23 (review findings).
  (a) No SDK decision about an application emitter is taken from a listener count read INSIDE the SDK's listener (an
  application `once` listener has already removed itself by then). node:http client: no listener at all, a per-request wrap of
  the request's `emit` observes `response` / `error` and node decides. Process policy (signals, uncaught exception, unhandled
  rejection): a Bugsee sentinel listener kept first in line records the foreign listeners before any runs; it exists only next
  to a Bugsee handler of the same event and is dropped before a signal is re-raised (wrapping `process.emit` does not reach node
  signals bound earlier, nor Bun's native dispatch).
  (b) The caller-options guard scans every runtime export of every public package and every non-plain parameter and
  `arguments[i]`; anything not read through `readCallerOptions` is on a reasoned allow-list. Relaunch ignores a carrier host that
  cannot hold SDK state.
  (c) The departed-page decision is taken before `launch()`'s first await. `readCallerOptions` binds only methods of a
  constructor's prototype (flags carried), and finds another realm's `Object.prototype` by shape (no `__proto__` needed).
  (d) happy-dom: `defaultView === globalThis`; only `instanceof` rejects it (corrects (d) of ROUND 22's wording in the commit
  message). Mixing native `fetch` with happy-dom's `AbortSignal` is rejected by the runtime: a retryable failure, not an SDK hang.
  (e) Open: the JavaScriptCore `instanceof` hang on a self-referencing Proxy (owner decision); attribute keys unbounded; node
  server-instrument entries, `createOtlpTraceExporter` and `getStatus(carrier)` allow-listed raw readers.
  WebView: 272,534 B raw / 92,874 B gzip (+2 / +1), within the unchanged 267 / 92 KiB budget.
  ROUND 24 (review findings).
  (a) The recording sentinel lives exactly as long as a Bugsee handler of its event: `releaseSignalToDefault` drops it when the
  last Bugsee handler leaves, whether it re-raises or stands down, so after a stand-down nothing of Bugsee listens and a later
  signal meets the runtime's default. Limit: it is restored to the front one microtask after a prepend, so a listener prepended
  and fired in the same synchronous turn (an exception or a manual `process.emit`, never a real signal) runs before it uncounted;
  wrapping `process.prependListener` was measured observable and not taken.
  (b) Process liveness: the upload pipeline's waits are unref'd; `UploadPipeline.hold()` refs them while a caller awaits delivery
  (`flush()` / `stop()` until answered, an application report promise until settled). SDK-filed reports never hold; on node the
  durable queue keeps them for the next launch. Platforms without timer refs are unaffected.
  (c) Relaunch host choice (`relaunchHost`): the told host if it can hold the SDK state, else the remembered one if it still can,
  else `globalThis` when none is remembered; a dead remembered host rejects (its token and client lived there).
  (d) Per-instance wrappers on a node:http request are own non-enumerable properties.
  WebView: 272,740 B raw / 92,959 B gzip (+206 / +85, (b)), within the unchanged 267 / 92 KiB budget.
- **A grouping-stable location.** The worker signs on `trace` when no map remapped the frame, and a page URL's query / fragment or a blob
  URL's per-load UUID made every load a new signature. The crash frame `trace` now uses `stableFrameFile` (query and fragment dropped,
  `blob:<origin>/<uuid>` -> `blob:<origin>`; round 8: on a PLAIN path too, `/srv/main.js?v=3` -> `/srv/main.js`, but only where the
  `?` / `#` follows a file extension (a letter first), so `a?b.js`, `c#/` and `v1.2#` stay and the first `?` / `#` decides; round 9:
  and only when nothing after it holds a `/` or `\`, so a `?` / `#` in a DIRECTORY name (`/srv/a.b?c/app.js`, `C:\x.y#z\app.js`)
  cuts nothing; vite's `?v=`, webpack's `?[hash]`, `file://` and Firefox eval forms are in the table); `data.source` keeps the full file, so the `file -> debug_id` join is unchanged. No
  digit normalisation of anything. ACCEPTED COLLISIONS (no stable way to tell them apart without the query): scripts distinguished only
  by their query (`load.php?modules=a` vs `?modules=b`, a Vue SFC's `?type=script` vs `?type=template`) share a trace when the same
  function sits at the same line:column, and two blob workers of one origin share a file.
- **Firefox locations.** `engineLocationFrame` also reads Firefox's `fileName` (Error) / `filename` (XPCOM `Exception`) with
  `lineNumber` / `columnNumber`; `''` / 0 (an exception raised by native code) is no location. Read ONLY off an engine error (engine tag
  `[object Error]` / `[object DOMException]` / `[object Exception]`): an application object with fields of those names (a rejected
  record, a `cause` object, a JSC-style `sourceURL` / `line` record) is the application's data and is never turned into a frame (it
  would group on it and ship it). Such a frame's `data.source` is the engine's `fileName` WITH its query: like every URL frame it is
  cleaned only by the URL sanitizer (`scrubFramePath` -> `sanitizeUrl`), which redacts a sensitive-named parameter (`token=` ->
  `%3Credacted%3E`) and leaves the rest as they are (`email=`, `sig=`, measured). Only the `trace` drops the query.
- **Extension UUIDs.** `moz-extension://<uuid>/` and `safari-web-extension://<uuid>/` hosts are per INSTALL; the trace reads
  `moz-extension://extension/...` (the path and `data.source` stay). A Chrome extension id is the same everywhere and is kept.
- **The SDK's wrapper frames and the runtime's frames are not the user's (where the SDK can identify them).** An SDK wrapper on the
  application's path (the rejection hook's `construct` trap and executor wrapper, its forwarded statics `all` / `allSettled` / `any` /
  `race` / `resolve` / `try`, its `reject` (bound or not) and `withResolvers`; the fetch, XHR `open` / `setRequestHeader` / `send`,
  WebSocket constructor / `send`, EventSource constructor / `close`, sendBeacon and WebTransport interceptors; the History
  `pushState` / `replaceState` wrapper where the engine has no Navigation API; the console interceptor; node's `http` / `https`
  `request` / `get` and the per-request `write` / `end` wrappers; the `Bun.serve` patch) sits on top of every error
  the function it wraps raises; bundled with the application (one file) it was `user: true` and the FIRST user frame, so the backend
  grouped on SDK code. ONE registration API, core `markSdkWrapper(invoke)`: at install each wrapper is called with a thrower exactly
  where it calls what it wraps; the stack inside is kept, and resolved lazily (by the next report's parser, or by `isUserFrame` with the
  V8 parser for a caller that judges frames without a report, as node's local variables do) into the exact locations of the frames
  between the thrower and `markSdkWrapper` itself (`markSdkFrames`, only frames with a line AND a column). A parser that cannot place a
  probe is not asked again; at most 64 probes wait. A probe's PLACE (core `probeKey`) is the inner stack's lines ABOVE the caller of
  the probe function, found by its exact line (the first line of the outer stack present in the inner one, below its first line; blank
  lines skipped; none found: the whole inner), so a second install at the same place (a relaunch) is not taken again (at most 256 places
  remembered). Round 5 cut the common suffix of the two stacks instead; V8 cuts each at `Error.stackTraceLimit` frames from the top (10
  by default) and the inner one is deeper, so the ends no longer lined up and every caller depth was a new place (tested under limits
  10, 50 and 100). The boundary is the caller frame found at its EXACT function / file / line / column, with the probe frame directly above
  it; anything else registers nothing. A wrapper or patch whose call returns a THENABLE (zone.js replaces the global `Promise` with
  `ZoneAwarePromise`, so `instanceof Promise` was false and a rejected `CSSStyleSheet.replace` probe went unhandled) is read through its
  own `then`, with a no-op for the fulfilled side, so a probe never leaves an unhandled rejection. Probes that would emit run under `InterceptorBase.silently`. The hook's trap
  constructs at ONE site for every executor, so the native refusal of a non-function executor (`new Promise(5)`) is covered too. Each
  wrapper is built by ONE factory over the function it calls, so the probe runs the same source location the application's call does.
  The replay recorder's rrweb patches hold each native in rrweb's own closure, so no thrower can be swapped in: core `markSdkPatch(provoke)`
  instead provokes the PATCHED method so the native throws (or rejects with an error created at the call) and registers every frame above
  the probe, the top one included (same 64-probe bound, same lazy resolution). `@bugsee/replay` provokes `Element.attachShadow`,
  `CSSStyleSheet` `insertRule` / `deleteRule` / `replace` / `replaceSync`, `CSSGroupingRule` `insertRule` / `deleteRule`,
  `CSSStyleDeclaration` `setProperty` / `removeProperty`, rrweb's SETTER hooks (`HTMLInputElement` `value` / `checked`,
  `HTMLSelectElement` `value` / `selectedIndex`, `HTMLTextAreaElement` `value`, `HTMLOptionElement` `selected`; rrweb's `hookSetter`
  calls the native setter synchronously, so a refusal such as a file input's `value` passes through it) and the observed document's
  `adoptedStyleSheets` setter (rrweb's own accessor calls the native first, so `= null` throws through it) once, on objects the
  recorder never records (a detached element, an unadopted constructed sheet, a computed style, an illegal receiver), so nothing
  reaches the replay. `replace` / `replaceSync` are refused as an ILLEGAL INVOCATION (called on a plain object): the round-4 probe added
  an inert document's `<style>` element, which a page with a strict `style-src` CSP reports as a violation. The probe runs after rrweb
  installed its patches: rrweb defers its init to the window `load` while the document is `loading`, so a launch from a head script
  probes at `load` (round 4 probed before the patches existed, which registered nothing). Round 6: the probe waits for `load` AND one
  task more. Round 7 corrects the reason given for that task: it is DEFENSIVE. rrweb installs its patches synchronously in its own
  window `load` listener, which `record()` registers before the recorder calls the probe; a recording that ends cancels its probe, so
  a restarted one also registers its probe after its own `record()`; and listeners on one target run in registration order, so
  rrweb's runs first on every path. Removing the task still passes the head-script e2e in all three engines, and no real case
  needing it was found; it is kept as a guard against a future path that registers them the other way, and a unit test
  (`patch-probe.test.ts`) pins it so it is kept or removed deliberately. A recording that ends while it waits (stop, a blackout, a checkout: every path goes through the recorder's halt) CANCELS it; the next recording
  starts it again, and only a probe that ran (or threw) is final. Round 5 consumed it on the first recording, so a blackout begun and
  ended before `load`, or one across `load`, left every refusal through rrweb's patches located on the patch (e2e, both, in all three
  engines). Measured on four pages in Chromium / Firefox /
  WebKit (plain, zone.js, `style-src 'self'` CSP, a head-script launch on a still-loading page): no unhandled rejection, no
  `securitypolicyviolation`, and every probed refusal (seven cases, incl. a file input's `value` and `adoptedStyleSheets = null`) is not
  the first user frame. The six setters share ONE rrweb closure location, so any one of them registers it (removing only the
  `HTMLInputElement.value` provoke is not caught by the e2e, as expected); each is provoked anyway, at no cost. SWEEP
  of every other SDK wrapper on an application-called API (round 4): the async-origin wrappers have their own probe and their enricher
  drops the wrapper frame; the node `http` server `emit` patch, `wrapFetchHandler`, the framework adapters, the NestJS filter and the
  Vue `errorHandler` sit BELOW the application's frames (the runtime or framework calls them), so they are never above an application
  call; the SDK patches no timer; round 5 added rrweb's setter hooks and `adoptedStyleSheets` accessor (above).
  `isUserFrame` also treats as not the user's: the engine's native frames (`[native code]`, V8's position-less `<anonymous>`, Bun's
  `native:1:11` builtins, `unknown` host functions and `<parse> (:0)` JSON parser, measured on Bun 1.4.5), `node:` modules, and the
  SDK's files as bundlers name them: `/@bugsee/` (and `%40`), and three FLATTENED forms that must name one of the SDK's published
  packages (`SDK_PACKAGE_NAMES`, kept equal to the workspace by `instrumentation-tests` `sdk-package-names.test.ts`): a Turbopack chunk
  `node_modules_%40bugsee_<name>_...` (named by the common path prefix of its modules, checked on a Next build's source maps), a Vite
  pre-bundled dependency `/.vite/deps/@bugsee_<name>.js`, and a webpack VENDOR chunk `vendors-node_modules_bugsee_<name>_...`. A webpack
  chunk that mixes application modules, a customer's `bugsee-*` / `@acme/bugsee-*` / unscoped `bugsee` / `bugsee_fan` package and
  another `@bugsee_fan` scope are not matched. Measured (`stackless-followup.browser.e2e.ts`, `native-frames.e2e.ts`): Chromium and
  Firefox show the wrapper frame on all five network failures, WebKit on three, and none is the first user frame; on node and bun the
  trap and the runtime's frames are never the first user frame. Also measured: the hook's statics and `reject` in all three engines and
  node / bun (Bun and WebKit omit the forwarding wrapper's frame under `all` / `race`), the History wrapper in all three engines (the
  page hides the Navigation API), five rrweb refusals in all three engines (WebKit shows the CSSOM Proxy traps as native), and
  `http.request('not a url')` on node and bun. NOT covered (so not guaranteed): WebKit's fetch rejection ("Load failed") has no stack
  at all (the report is located by its marker; fetch has no async-origin wrapper); rrweb's `customElements.define` patch (rrweb emits
  a replay event for every call, so it is not provoked), the `adoptedStyleSheets` accessor rrweb installs on each SHADOW ROOT it
  observes (per root, after the probe ran; not provoked) and its opt-in canvas / font patches; webpack chunks under a pnpm layout
  (`vendors-node_modules_pnpm_...`) were not measured and are not matched. Not investigated: with the load deferral removed, WebKit
  failed only 2 of the head-script page's cases (Chromium and Firefox 6 each).
- **One core state across every copy of core (round 6).** A package that imported `@bugsee/core` at runtime but declared it only as a
  devDependency got a private copy of core inlined into its published dist (tsup externalizes exactly the declared dependencies; in the
  monorepo every package resolves to `src`, so no test saw it): the published `@bugsee/react` wrote the component stack into its copy's
  registry and the client read its own, so the stack was shown nowhere (round 4's `markDisplayOnlyCause` had the same defect; it is
  removed, as nothing calls it since round 5 keeps the context beside the error). Fixed three ways: core is a real dependency of react
  (and `@bugsee/util` of eight packages that inlined it); every cross-package core registry (frame locations, pending / taken probes,
  display-only contexts, flood-control marks / note counts / carried notes, derived severity, and since round 7 the stack app root
  `setStackAppRoot` and the debug-id registration verifier `setDebugIdRegistrationVerifier`, both set by `@bugsee/node`'s launch and
  read by whichever copy parses the stack, each in a holder object) is held through `sharedRegistry`, keyed
  `Symbol.for('com.bugsee.registry.v1.<name>')` on `globalThis` (non-enumerable; a frozen global gets a private one, never a throw), so
  ESM and CJS builds, two installs and the webview IIFE share them; and two release gates: `scripts/check-runtime-deps.mjs` (every
  runtime `@bugsee/*` import of a published package is a declared dependency or peer) and `scripts/check-dist-inlining.mjs` (no built
  dist's source map reaches into another workspace package), plus `instrumentation-tests` `test:dist`, which resolves every `@bugsee/*`
  to its BUILT dist and proves the published react's component stack reaches the published core's client (it fails with core back as a
  devDependency). Left module-local on purpose, each checked in round 7 by a sweep of every module-level `let` / `Map` / `Set` /
  `WeakMap` / static field in core: the webview carrier's sealed lifecycle (security: a `Symbol.for` slot is page-reachable, and the
  webview is one self-contained bundle), a limiter's own notes (written and read by that limiter), the frame-URL sanitize cache (a
  pure cache: a miss only costs a sanitize), and constant lookup sets; the instance dedupe mark is a private `Symbol` ON the error, so
  two copies dedupe separately (a re-capture through another copy is reported again: never a lost report). Round 7: both release
  gates carry the repo's coverage gate (`instrumentation-tests` `vitest.unit.config.ts`, like `spec-snapshot/parse.mjs`); their
  command-line output and exit code are an exported `report()`, tested in-process, so only the one-line entry guard is excluded.
- **Never-empty labels, and never the application's data as a name.** `errorSummary` / `errorName` (core) replace `message || name` in
  every detection provider and `logException`; an empty `{}` / `[]` JSON is no reason (the class labels it); a nameless Firefox
  `Exception` is `Exception 0x<nsresult>`; a blank thrown string is summarised as `String`. Firefox's own `Exception.toString` (which
  names the script location) is never used. A NON-Error object's `name` is application data (a `File`'s file name, a form field's name,
  a model's `name` getter): it is never the exception name, the marker or the summary label; the class is (`File`,
  `HTMLInputElement`, `Person`). The `name` counts only when the value names itself: an error of any realm (`isGenuineError`: `instanceof`,
  `Error.isError`, a DOMException tag, or the `[object Error]` tag only when the value has no string `Symbol.toStringTag` of its own, so
  a plain object cannot claim it) or a Firefox XPCOM `Exception`, verbatim up to 64 characters (a longer one: the class); or ANY object whose OWN DATA property `name` is a string
  shaped like an error class name (`ERROR_CLASS_NAME`) of at most 64 characters (a serialised error, a minified class `e` that sets
  `this.name = 'ApiError'`). A getter, an inherited `name` (a `File`, a DOM element) or a longer or non-identifier string is never read.
  RESIDUAL RISK, accepted: an application object whose own `name` field holds an identifier-shaped value (`{ name: 'Jane' }`) is named
  `Jane`, so that word becomes the exception name and the summary label (it was already in the reason / marker / summary as part of the
  object's own-field JSON, pre-existing). A class name taken from a minified build is as unstable as the build: a new build may rename
  `e` and regroup those issues (only when the object does not name itself).
- **Every link is locatable.** A cause link with no frames of its own, at any depth, gets a marker frame (its message, else its name),
  as frame 0 always did: the worker signs each link's top location, and a frameless link signed as nothing (property test: 300
  deterministic nestings up to depth 10, cross-realm, getter-throwing and React-like unparseable causes).
- **The React component stack is display-only.** It was linked IN FRONT of the error's cause chain as a real Error, so the worker signed
  it: React 18 production writes it in V8 format with the deployed script URLs, so every redeploy regrouped every React error (and
  Firefox's format split them by browser). It is now shown as the LAST link of the chain, `display_only` (shown, never signed), after
  the whole signed chain. Round 4 wrote it into the `cause` of the chain's last error; that error is often one the application REUSES
  (a module-level `new Error('offline')`), so one component's stack then showed on every later report through it, and a second
  component's stack was never linked. Round 5: NOTHING is written into the application's errors. Core `attachDisplayOnlyContext(reported,
  context)` keeps the context beside the reported error (a WeakMap; it travels with that instance whichever path files it; attached
  again, the latest wins), and `buildCrashJson` appends it after the last link it built (the context object itself is not marked, so
  where it is a real cause elsewhere it stays signed); the report description shows it as its last `Caused by`, while the
  description's own 5-link bound has room, never twice. It fits while the shown chain has room: an error with 9 causes (10 errors) takes
  it as the 11th exception, one with 10 causes (11 errors) does not, and `reportReactError` then puts the stack in the description text.
  A chain that ends in a non-Error value or is cyclic takes it after its last shown link; a frozen / sealed error takes it too.
  Round 7: a context applies to the ONE report it was attached for. Round 5 left it on the instance, so a reused error (reported by a
  boundary, then thrown uncaught or rejected) showed the component's stack on every later report, and a second boundary's stack
  replaced the first's while both reports were held for a launch. Now the report path TAKES it (`takeDisplayOnlyContext`):
  `buildCrashJson` takes it when no `displayContext` option is given (the detection providers), and `logException` takes it before
  anything else (a stopped client, the instance dedup and the rate limit included, so a report that files nothing still takes it)
  and shows the same context in crash.json and the description. `reportReactError` also passes its context WITH the report
  (`displayContext`, through `@bugsee/web-adapter` `reportError`), so a held report shows its own component's stack. It still
  attaches it beside the error first, so a window `error` replayed at launch start files it. Tests: core (consumed on the first
  build, explicit context wins, a deduped / stopped `logException` still takes it), browser launch (boundary, then window `error`,
  then `unhandledrejection` on the same instance: only the first shows it) and `react-reused-error.browser.e2e.ts` (real React 18,
  three engines: a boundary, a second boundary on the same instance (deduped), a window `error` and an `unhandledrejection`; only the
  boundary report shows CartA's stack, none shows CartB's). The second boundary's report does not exist: logException's instance
  dedup drops the same instance, so "each component's own stack" holds for held reports (React unit test), not for a second filed one.
- **XPCOM values group by the vendor's URL path (accepted).** A nameless Firefox `Exception` raised in vendor code (reCAPTCHA) is located
  by its `filename`, which carries the vendor's release and locale in the path: such an issue splits by release / locale. Accepted: no
  stable key exists without normalising the path, which this change does not do.
- **Tests.** A property test (`stackless-grouping.fuzz.test.ts`) over many shapes, both providers, with and without `Error.isError`:
  the same shape twice gives the same summary / name / reason / frame 0, and no report ships `frames: []`. Real-browser e2e
  (`stackless-followup.browser.e2e.ts`, Chromium / Firefox / WebKit): `reject(undefined)` and `reject('timeout')` before other stackless
  values (none borrows either call site, including values whose cause is the text `'timeout'`), an NS_ERROR-like value, the SDK's own
  frames (present in every engine, never the user's), and a flood in a tight loop and across timers (exactly 5 + 5 + 1 reports; the drops
  are counted on later reports). The flood e2e waits until the page has SEEN every flood event (its own listeners run after the SDK's in
  each dispatch) before the last error; a fixed sleep raced a loaded machine (`late=2` reproduces it: 108 of 110 drops noted). The exact
  upload counts are taken only after the page settles and flushes once more (`flush` resolves after every report built has uploaded),
  so a late extra report cannot arrive after the count (a quiet window could miss it). Real-process e2e (`flood-control.e2e.ts`, node and bun): 120 distinct
  non-fatal rejections send 100, the uncaught throw that ends the process is sent with "20 detected reports" and exits 1, `onError` is
  told once; with the default `'preserve'` the first rejection still ends the process (exit 1, one report).
- **Issue populations that REGROUP after this change** (their signature changes once, then is stable):
  (a) unsymbolicated frames whose file had a `?query`, a `#fragment`, a `blob:` UUID or a per-install extension UUID;
  (b) a thrown `{}` / `[]` or an empty-JSON class instance (was reason `{}` + marker `{}`; now no reason + marker `Object` / `Array` /
  the class name);
  (c) error-likes with no string `name`, or an EMPTY-string `name` (was `Error`; now the class name, or `Exception 0x<nsresult>` for a
  nameless XPCOM exception);
  (d) stackless Firefox Errors / Exceptions with a `fileName` (was the message marker; now `file:line:col`);
  (e) stackless values that had borrowed an unrelated `reject(undefined)` call site, or a `reject('<text>')` one through a primitive
  `cause`;
  (f) stripped-stack Error causes in Firefox (now located by their own `fileName`);
  (g) stacks whose first user frame was the SDK's hook or a network wrapper, any other SDK frame in a `%40bugsee` / Turbopack-named /
  Vite-deps / webpack vendor file or a case-variant `@Bugsee` path, or an engine-native frame (`[native code]`, V8 `at X (<anonymous>)`,
  Bun `native:` / `unknown` / `:0`): they now group on the application's frame (an application frame in an unscoped `bugsee` /
  `bugsee_fan` package or an `@bugsee_fan` scope was the user's on main and still is: nothing regroups there);
  (h) non-Error objects whose `name` was NOT their own short identifier-shaped data (a `File`, a DOM element, a prototype-accessor
  `name`, a `name` longer than 64 or not identifier-shaped): the exception name, marker and summary label are now the class (an object
  whose own `name` IS such a string keeps it, with or without a `message`);
  (i) application objects with JSC-style `sourceURL` / `line` (or Firefox-style `fileName` / `lineNumber`) fields: they used to get a
  frame at that location, and now get the marker;
  (j) chained errors whose cause link had no frames (now a marker frame, so the link signs by it);
  (k) native refusals raised through the rejection hook's statics / `reject` / `withResolvers`, the History wrapper, rrweb's DOM / CSSOM
  patches and (round 5) its input / select / textarea / option setter hooks and `adoptedStyleSheets` accessor, the console interceptor, node's `http` request / body wrappers or the `Bun.serve` patch, when the SDK is bundled with or run
  from the application's source (installed from npm, the package path already excluded them): they now group on the application's
  call site;
  (l) React errors reported with a component stack: the stack is no longer a signed link, so they group on the error and its own cause
  chain only (and stop splitting per deploy and per browser);
  (m) genuine errors whose own `name` is longer than 64 characters (now the class), and plain objects that spoofed `[object Error]`
  through their own `Symbol.toStringTag` (now named by their class unless their own `name` qualifies as above);
  (n) (round 12) stackless rejections from one call site beyond the 200th in a minute: they were located by a marker frame instead of
  the call site, a second issue for the same bug. They now join the call site's issue.

## 16. Rejection origins under zone.js (#634)

The rejection-origin hook (`rejection-origin.ts`) wraps the global `Promise` in a Proxy, and stays out when the page's `Promise` is not the
engine's. Under zone.js (Angular's default runtime, and what `@bugsee/angular` runs on) it therefore never located an app-raised
`reject(null)` / `reject('x')`, and the report fell back to the marker frame. Wrapping `ZoneAwarePromise` instead is NOT possible:
`Zone.assertZonePatched()`, which Angular's `NgZone` calls, throws when `global.Promise !== ZoneAwarePromise`.

What zone.js already does, and the hook reads (`rejection-origin-zone.ts`, measured on zone.js 0.16.3; the same code exists back to 0.8):
when a ZoneAwarePromise is rejected and nothing has handled it yet, `resolvePromise` builds `new Error('Uncaught (in promise): ...')` AT THE
REJECTING CALL (its stack holds the call site) and `push`es it onto `Promise[Zone.__symbol__('uncaughtPromiseErrors')]`, which it drains when
the microtask queue empties. The hook gives that array an own `push` (the prototype is untouched), reads the Error zone.js made, and calls the
real `push`: no promise is touched, no reaction is attached, timing and zone.js's own reporting are unchanged, and `Promise` stays zone's.
`Promise.reject`, an executor's `reject` and `withResolvers().reject` all go through that one place.

- **zone.js's own frames** (`resolvePromise`, its resolver closures, `new ZoneAwarePromise`) would otherwise lead the stack and become the
  issue's grouping location. At install the hook rejects throwaway promises (through an executor and through the static `reject`) from a
  function of its own, learns zone.js's frame locations and resolver file from those stacks (see the "Chains" bullet), and drops them from
  every real stack. If the probe cannot be read, the hook stays out. The V8 header (`Error: <message>`) is cut by its exact text, so a reason whose text looks like a frame cannot forge one.
- **The stack is read once, at the call** (the hook's holder is lazy, the recorder reads it at once; then the Error is released: it also holds the promise, the zone and the task).
- **Frames that reach the report with a stackless reason are its caller's.** In NgZone the rejection arrives at `ErrorHandler.handleError`,
  whose call-site frames are zone.js's drain loop. The hook also patches the list's `shift`: an entry zone.js drains was unhandled for good
  (a handled one is removed, never drained), and only then is the origin marked `stackless`, so a `logException(sameText)` for an unrelated
  failure whose earlier same-text rejection was HANDLED keeps its own frames (see the limits below for the drained case, which is accepted). The enricher (`async-origin-report.ts`) now puts a recorded stackless origin
  (`AsyncOrigin.stackless`, set by the zone variant only, and only for a value with no stack of its own: an Error reaching the report through a `cause` keeps its own top frames) FIRST and keeps the caller's frames behind it. A platform API's origin
  keeps the old rule (an error's own frames win).
- **Chains and `throw` in a `then`:** zone.js records EVERY link of a `.then` chain that rejects unhandled, the derived ones from its own
  microtask drain, and a `throw` in a callback the same way. In Chromium and WebKit such a stack has no application frame once zone.js's
  are cut: it is no call site, so nothing is recorded (a derived promise is lent its reason's origin). Firefox (and V8, for `await`ed native promises) append the stack of whatever
  SCHEDULED the work after an ASYNC boundary (`promise callback*fn@url`, `FrameRequestCallback*fn@url`, `at async fn`; a function whose name itself looks like a label, e.g. `a b*c`, is an accepted limit): the stack is read only up to that boundary, because past it
  the frames are those of a timer or of zone.js's own drain (and, with DevTools or Playwright attached, of the SDK's install probe), not of the
  rejecting call. zone.js's frames are cut by LOCATION (`file:line:col`, learned by a probe of the executor and static paths: V8 names a
  frame by how it was called, `reject`, `Object.reject`, `Def.r`, so whole lines do not match) and, as the leading run, by the FILE of its
  resolver (and `node:` / native frames). With the SDK and zone.js in ONE file the hook stays out (it could not tell zone.js's drain frames from a call site, and a derived link would
  replace the application's record); with zone.js and the application
  in one file the leading cut takes the application's frames too: the first frame of ANOTHER file (the caller) becomes the call site, or, with none, nothing is recorded (the marker frame stands). Every stack is read at once so
  the zone.js Error (it holds the promise, zone and task) is not retained by the ring or by a long-lived reason. The newest call site of a
  repeated primitive wins, as on a wrapped Promise.
- **Not located:** zone.js loaded AFTER the SDK (the Proxy is installed, then zone.js replaces `Promise` and the zone hook is never installed;
  pre-existing). `stackless` is set only by this variant; the Proxy variant leaves a framework's or `logException`'s own frames leading.
- **Limit:** only a rejection with no reaction attached at the moment of the call is recorded (that is what zone.js records). A promise that
  already had a `.then` when it was rejected is not located; neither is a `throw` inside an `async` function that is a plain native one (no `reject` call exists). Angular's build down-levels async/await into a helper (esbuild `__async`, TypeScript `__awaiter`, Babel `asyncGeneratorStep`) that DOES call `reject(error)`: such a `throw` is recorded at the HELPER's frame (a minified one-letter name in production), not at the application function. That is accepted: it groups no worse than the marker frame that stood before (every unlocated value of one text is one issue), and a name list of helpers would cut application frames called `step` / `next` / `rejected` and fail on minified names.
- **Other replaced Promises** (Bluebird, core-js, es6-promise) have neither a `Zone` global nor that array, so the hook stays out exactly as
  before; zoneless Angular has the engine's Promise and takes the Proxy path.
- **Evidence:** `zone-rejection.browser.e2e.ts` (real zone.js 0.16.3 in Chromium, Firefox and WebKit): executor, static, `withResolvers`,
  `null`, an object reason and an NgZone-handled one are each located at the app function; `Zone.assertZonePatched()` passes after launch.
- **Known limits of the zone variant (accepted):** (1) a derived link with no call site of its own confirms (drain) the origin recorded for
  the same reason text, so an unrelated unhandled failure with the identical text within the 30 s ring can mark a HANDLED rejection's origin
  as leading, and once a rejection was DRAINED (unhandled for good) its origin keeps leading the caller's own frames of an unrelated `logException(sameText)` for the rest of the 30 s ring (the ring is keyed by text); (2) an application function that synchronously runs a zone task can become the call site of a derived link (or of a `throw` inside a `.then` callback), e.g. a click listener dispatched synchronously with `el.click()`; (3) a reason whose own `toString` / `toJSON` / `stack` getter THROWS makes zone.js's message code throw the app's error instead, so the recorded stack starts at that method and keeps zone.js's resolver frames below it (rare; the unstringifiable reasons of the engine's own kind, a circular object or a BigInt, ARE cut); (5) zone.js and the APPLICATION in one bundle file with the SDK in ANOTHER: the learned `zoneFiles` then contain the app's file, so the leading-run cut also removes the app's frames, the call site comes out empty and the report falls back to the marker frame (safe, never wrong). Affected: zone.js imported from the app entry (`import 'zone.js'` in `main.ts`) while the SDK is split out (a vendor/shared chunk, a dynamic `import()`, a separate script tag). Not affected: zone.js in its own file (a `zone.js`/`zone.min.js` script, a separate polyfills bundle), and zone.js, app and SDK all in ONE file (the hook stays out by design, see above). Angular CLI's application builder (esbuild) emits zone.js in a separate `polyfills-*.js` and the app, with `@bugsee/angular`, in `main-*.js` / shared chunks, so the default Angular setup is NOT affected (from the builder's documented output layout; not re-verified in this repo, which has no Angular CLI build); (4) the install
  probes make zone.js queue two extra (empty) drains (one per probe), so the first zone microtask after install may run ahead of native microtasks queued
  earlier in the same tick (once, at install; `stop()` restores the list; nothing is attached to any promise afterwards).
