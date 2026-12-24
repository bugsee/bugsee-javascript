---
'@bugsee/webview': minor
'@bugsee/capture': minor
---

`@bugsee/webview`: a per-source capture switch for each source the hosts map. New `captureWebSocket` (a leaf under `captureNetwork`: `false`, or any non-boolean value, leaves the page's `WebSocket` unwrapped, no websocket entries), and `detectCrashes` is now typed and documented for the WebView (it stops the page-error detectors, not an explicit `logException`). The README has the table of which launch option controls which FileType, and states that the WebView streams no view hierarchy and has no `input` switch. Fixed: a stopped sub-frame client kept receiving the shadow tracker's error reports (#740); a masking composer whose `stop()` could not remove a listener (a page-patched `removeEventListener`) kept publishing rects and threw out of `stop()` (#744). `@bugsee/capture`: `installNetworkCapture({ captureWebSocket: false })` leaves the WebSocket leaf out.
