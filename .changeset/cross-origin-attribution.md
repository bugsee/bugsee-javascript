---
'@bugsee/browser': minor
'@bugsee/webview': patch
'@bugsee/webworker': patch
---

An opaque cross-origin "Script error." (no `error`, no `filename`) now carries non-authoritative attribution in the report description: the cross-origin script hosts the page loaded (host only, at most five), ranked first when the SDK's network capture saw a failed request to the same site just before the error, plus a "likely no CORS" hint (`crossorigin="anonymous"` and `Access-Control-Allow-Origin`) for a loaded script with a zero transfer size. The single fixed `at <cross-origin script>` frame is unchanged, so grouping is unchanged.
