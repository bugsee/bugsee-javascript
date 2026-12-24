---
"@bugsee/webview": minor
"@bugsee/capture": minor
---

WebView: native can switch capture sources off and on at runtime over `control.config.capture` (`captureNetwork`, `captureWebSocket`, `captureLogs`, `captureBreadcrumbs`, `captureSystemTraces`, `captureSystemEvents`, `detectCrashes`). The effective value is the launch value AND the control value; off stops the source from the next entry and releases the runtime hook it owns (fetch/XHR/WebSocket/console/error listeners), on resumes it. Masking has no switch. `captureSystemTraces` and `captureSystemEvents` are now typed launch options. The bridge schema documents `capture` and marks `enabledTypes` reserved. The README gains the host bootstrap contract and states that resource-timing rows are not supported. `@bugsee/capture`: `installNetworkCapture` returns `setWebSocketEnabled`, and the network umbrella can switch one leaf at runtime.
