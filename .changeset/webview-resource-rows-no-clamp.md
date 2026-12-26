---
'@bugsee/webview': patch
---

The WebView bridge no longer clamps resource rows to the page SDK session start: entries that finished before the bundle started (a page already open at injection) are sent as whole before/complete pairs, sent newest-finish first and bounded by the burst (100 resources) and the 5,000-row session cap. Native applies the session start.
