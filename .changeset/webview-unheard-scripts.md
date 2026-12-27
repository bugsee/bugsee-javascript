---
'@bugsee/webview': patch
---

A frame whose injected script receives no events (a document under a `Content-Security-Policy: sandbox` header, on iOS) is now masked as a whole rect by its parent, with the keyboard flag while it holds focus; before, its fields were placed once and went stale, and a same-origin one let the frames nested in it be placed by field. A top page under such a header (on iOS: with the document-start injection, the only one possible there) is now masked as a whole view, with the keyboard flag, and `onError` says so once; before, its cross-origin frames had no mask and its own rects could go stale.
