---
'@bugsee/webview': patch
---

Faster page load with many images: the `load` of an image, script, stylesheet or input no longer reconciles the child frames, unless a tracked frame shows another document or an attach had failed.
