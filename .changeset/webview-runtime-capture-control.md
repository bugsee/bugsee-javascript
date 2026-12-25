---
"@bugsee/webview": minor
"@bugsee/capture": minor
---

WebView: native can switch capture sources off and on at runtime over `control.config.capture` (`captureNetwork`, `captureWebSocket`, `captureLogs`, `captureBreadcrumbs`, `captureSystemTraces`, `captureSystemEvents`, `detectCrashes`). The effective value is the launch value AND the control value; off stops the source from the next entry and, for the sources that patch a page global or own a listener or timer (network, WebSocket, logs, crashes, system traces), releases it; breadcrumbs and system events are filtered instead (and with the separate `detectHttpErrors` opt-in on, `captureNetwork` off stops the `network` rows but not the 5xx error reports or the hooks they need). On resumes it. Masking has no switch. `captureSystemTraces` and `captureSystemEvents` are now typed launch options. The bridge schema documents `capture` and marks `enabledTypes` reserved. The README gains the host bootstrap contract and states that resource-timing rows are not supported. `@bugsee/capture`: `installNetworkCapture` returns `setWebSocketEnabled`, and the network umbrella can switch one leaf at runtime.
