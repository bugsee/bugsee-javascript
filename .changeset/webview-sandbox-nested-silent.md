---
'@bugsee/webview': patch
---

An `<iframe sandbox>` without the `allow-scripts` token is now masked as a whole rect, whatever `maskSilentFrames` says, until its current window sends a report proving that its script receives events (where nothing is injected it never reports; iOS injects a script that receives no events and so cannot follow a scroll, so the frame stays masked whole there too). A frame once seen like that keeps the rule when its `sandbox` attribute is later widened, because the document showing still runs no script. The frame script now takes `maskSilentFrames` (`BugseeWebViewFrame.launch({ maskSilentFrames })`), and a full bundle launched in a sub-frame honors it, so a silent frame nested in a scripted cross-origin frame is masked too. Each launch reads its own option: the host passes it to every one.
