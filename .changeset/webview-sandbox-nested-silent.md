---
'@bugsee/webview': patch
---

An `<iframe sandbox>` without the `allow-scripts` token is now masked as a whole rect until its current window reports, whatever `maskSilentFrames` says (where nothing is injected into a script-disabled frame it never reports and stays masked whole; iOS injects and masks it by field, though those rects are refreshed only by a DOM change, not by a scroll or resize (#895), and frames nested inside such a frame are masked whole; a frame once seen like that keeps the rule when its `sandbox` attribute is later widened, because the document showing still runs no script), and `maskSilentFrames` is forwarded to the frame script (`BugseeWebViewFrame.launch({ maskSilentFrames })`) and to full-bundle sub-frames, so a silent frame nested in a scripted cross-origin frame is masked too.
