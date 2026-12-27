---
"@bugsee/util": patch
"@bugsee/webview": patch
---

A library that was on the page before the SDK and replaced a built-in (Prototype.js, MooTools) no longer changes what the SDK reads from it. In the WebView script injected into a loaded page, a frame added later and still loading its first document was not masked.
