---
'@bugsee/webview': patch
---

A stylesheet edit by script that moves an `<iframe>` holding secure fields (or masked whole) now posts it again where it went (#913). Frames with nothing secure are not observed, nothing is observed before the page's load, and a frame still loading is left as before.
