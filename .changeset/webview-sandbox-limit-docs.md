---
'@bugsee/webview': patch
---

Document the known limit: on engines that do not inject into script-disabled frames (Android WebView / Chromium, not iOS) a frame sandboxed without `allow-scripts` can never report and is masked only with `maskSilentFrames` (#879).
