---
'@bugsee/webview': patch
---

A page with nothing to mask (no field, no marked element, no frame) is no longer queried on every DOM change: only what the change brought is looked at.
