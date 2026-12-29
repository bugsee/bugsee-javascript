---
'@bugsee/webview': patch
---

A screenshot shows the last painted frame, while the masked areas are read from layout. A field that moved, was hidden or was removed is now also masked where it was, until two animation frames have run (#1021).
