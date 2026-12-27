---
"@bugsee/util": patch
"@bugsee/webview": patch
---

A library on the page before the SDK that replaced `Array.from`, `Object.keys` / `values`, `startsWith` or `bind` (Prototype.js, MooTools) no longer changes what the SDK gets from them. In the WebView script injected into a loaded page, a frame added later and still loading its first document was not masked. (`toJSON` on prototypes is a separate fix, #912.)
