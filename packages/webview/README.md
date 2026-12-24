# @bugsee/webview

The JavaScript side of Bugsee for web content embedded in native app WebViews. It captures console output, network traffic, errors and user input inside the page and streams them across the WebView boundary to the Bugsee native SDK that hosts the WebView.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

This is an internal building block of the Bugsee SDK, not intended to be installed directly in your web app. The native Bugsee SDK for the host app ships this code and injects it into your WebViews for you, and the native side owns the session, the buffer and the upload. If you are building a normal website or web app, install `@bugsee/bugsee` instead.

What it contains:

- `launch(appToken, options)`, which opens a handshake with the native host and streams capture entries to it. It builds on `@bugsee/browser` capture and replaces the local store and upload pipeline with the host bridge.
- The bridge protocol and its JSON schema (`bridge-protocol.schema.json`, published with the package).
- Masking of secure areas of the page, which the native side applies to its own screen capture.

## Masking (what the bundle masks, and how the host reads it)

The bundle is the complete in-WebView mask source: it streams the rects of secure fields and `.bugsee-hide` elements and the native host paints over them in its frames. The host pulls them with `__bugsee_bridge.snapshot()` (document-absolute CSS px) and is told to pull again by every `secure` message.

- **What is masked.** Secure inputs (the shared `@bugsee/core` rule: password, card `autocomplete`, one-time code, `tel`, and so on, minus `.bugsee-show`) and every `.bugsee-hide` element, in the document and inside every open or closed shadow root, nested ones included. `type` is `text` for a secure input and for a `.bugsee-hide` `input` / `textarea` / `select`, `hidden` for any other `.bugsee-hide` element.
- **Closed shadow roots** are reachable only from the `attachShadow` call that made them, so the bundle wraps `Element.prototype.attachShadow` when it is evaluated (observation only: it returns exactly what the original returns, with the same `this`, arguments and property descriptor). A page that replaces `attachShadow` later is re-wrapped over its function on the next read (so `Element.prototype.attachShadow === theirFunction` is false from then on). What a page can see: the wrapper is a Proxy, so `Function.prototype.toString` of it reads `function () { [native code] }` whatever the original's text was. Not observable, by design of the platform: every closed root while the page defines `attachShadow` as a getter (reported through `onError` once per getter, and not at all when the getter hands out our own wrapper; it is re-checked on every read, so a lazy polyfill that later turns it into a function is wrapped from then on), a closed root made by declarative shadow DOM (`<template shadowrootmode="closed">`), and a closed root created through a page's own replacement of `attachShadow` in the gap before that recompute. Open roots are found either way: by a scan at start, over every added subtree, and again on the slow triggers (resize, fonts, the poll). Inject at document start.
- **Freshness.** Rects are recomputed on DOM mutations (document and every shadow root; a mutation that moved nothing posts nothing), scroll (including a scroller inside a shadow tree), resize, orientation, load, focus and blur, and on layout-only changes that fire no mutation: a ResizeObserver on `<html>` and `<body>`, `document.fonts` (`ready`, `loadingdone`), CSS transitions and animations (sampled every 100 ms while one runs, at most 5 s past the last start, plus one settled sample at the end), and, where ResizeObserver is missing, a 1 s poll. These triggers are coalesced to one recompute per 100 ms and post only when the set changed.
- **Secure-field focus.** The `text` area of the secure field that is the focused element of its document carries `focused: true` (it does not clear on a window or WebView blur, nor when the back button hides the keyboard without blurring the field, so it can read true with no keyboard up; that over-masks, never under-masks) (absent otherwise). Hosts that hide the soft keyboard in recorded frames read it from `snapshot()` or from the `secure` message that every focus or blur re-posts. It is part of the area, not a separate message, so it composes across sub-frames with the rects and is never ordered against them.
- **Masking cannot be switched off from the page or the wire.** No `control` message carries a capture or masking switch (unknown `config` keys are ignored; with the native-minted `controlNonce` an unauthenticated message is rejected whole, and a host that injects no nonce falls back to the weaker token scheme, so inject one); `pause` pauses the capture stream, never masking. The one native-driven end is native's own authenticated `stop`, which ends the whole session. There is no host switch either: the retired `captureObscuring` launch option is `@deprecated`, accepted for compatibility and ignored (masking stays on whatever its value), and reported once through `onError`.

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
