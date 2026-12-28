---
'@bugsee/webview': patch
---

The observers that follow a secure field are disconnected while the document scrolls, where each scroll event collects anyway: rebuilding them delayed the field's mask on iOS (#953).
