---
'@bugsee/webview': patch
---

While a sub-frame navigates, the engine keeps the old document on screen until the new one has painted. The frame is now masked whole until then, instead of being narrowed to the new document's fields as soon as that document reports or can be read (#965). The first document of a frame is masked as before.
