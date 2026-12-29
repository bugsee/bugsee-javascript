---
'@bugsee/webview': patch
'@bugsee/capture': patch
---

The injected WebView script no longer takes its wrapper stack probes at document start; they are taken by the first crash it builds. A probe taken later no longer records an empty console line.
