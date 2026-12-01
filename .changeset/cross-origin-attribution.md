---
'@bugsee/browser': minor
'@bugsee/webview': patch
'@bugsee/webworker': patch
---

An opaque cross-origin "Script error." (no `error`, no `filename`) now carries non-authoritative attribution in the report description: the cross-origin script hosts the page loaded (host only, at most five), ranked first when the SDK's network capture saw a failed request to the same site just before the error, plus a hedged "likely no CORS / Timing-Allow-Origin" hint (`crossorigin="anonymous"` and `Access-Control-Allow-Origin`) for a script with a finish time but zero transfer and body sizes (a failed no-cors load can look the same). A recent failed request to an unrelated host is named on its own line. Failure ranking is active only when `captureNetwork` is on. The single fixed `at <cross-origin script>` frame is unchanged, so grouping is unchanged.
