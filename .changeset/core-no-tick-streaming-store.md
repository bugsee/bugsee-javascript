---
'@bugsee/core': patch
---

A capture store can declare `needsTick: false`, and the client then starts no tick interval for it. The streaming store (WebView and Electron renderer) does, so an idle page is no longer woken every second to call a no-op.
