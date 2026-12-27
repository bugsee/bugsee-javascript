---
'@bugsee/webview': patch
---

Document the known limit: a frame sandboxed without `allow-scripts` can never report and is masked only with `maskSilentFrames` (#879).
