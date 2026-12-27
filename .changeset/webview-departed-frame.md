---
'@bugsee/webview': patch
---

A frame that reported through its own script and then navigates to a document with no script is now masked whole instead of keeping the old document's mask rects.
