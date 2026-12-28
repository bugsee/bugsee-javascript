---
'@bugsee/webview': patch
---

A second sub-frame script, `bugsee-webview-frame-mask.iife.js` (`@bugsee/webview/frame-mask-iife`, `files.frameMask` in the manifest), masks exactly as `bugsee-webview-frame.iife.js` does and carries no network capture, at less than half its size. A host that never captures in frames can inject it instead. The existing files keep their names and behaviour; one warning of the sub-frame script is reworded, to "network capture is not started by a second script in this window" (#927).
