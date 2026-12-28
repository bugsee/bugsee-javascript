---
'@bugsee/webview': patch
---

A second sub-frame script, `bugsee-webview-frame-mask.iife.js` (`@bugsee/webview/frame-mask-iife`, `files.frameMask` in the manifest), masks exactly as `bugsee-webview-frame.iife.js` does and carries no network capture, at less than half its size. A host that never captures in frames can inject it instead. The existing files are unchanged in name and behaviour (#927).
