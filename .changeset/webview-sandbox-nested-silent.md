---
'@bugsee/webview': patch
---

An `<iframe sandbox>` without the `allow-scripts` token is now always masked as a whole rect (it can never run a frame script, so it never reports), whatever `maskSilentFrames` says, and `maskSilentFrames` is forwarded to the frame script (`BugseeWebViewFrame.launch({ maskSilentFrames })`) and to full-bundle sub-frames, so a silent frame nested in a scripted cross-origin frame is masked too.
