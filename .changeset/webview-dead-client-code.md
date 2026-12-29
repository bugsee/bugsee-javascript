---
'@bugsee/webview': patch
---

The injected WebView script no longer carries client code it never runs: the notify relay, the report pipeline `createClient` builds for itself and the capture recovery markers (about 11.8 KB of 368 KB). The npm entry is unchanged.
