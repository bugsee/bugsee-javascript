---
'@bugsee/webview': patch
'@bugsee/capture': patch
---

The WebView writes its resource rows after the page's `load`, a few per task in idle time, so they no longer add to the page's load time. Rows keep their own timestamps and budgets; they are written at once when the page is hidden, on `pause`, `flush` and `stop`, when network capture is switched off and before a report, and after 10 s on a page that never fires `load`. Other runtimes are unchanged.
