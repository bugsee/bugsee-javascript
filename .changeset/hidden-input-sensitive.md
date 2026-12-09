---
'@bugsee/core': patch
'@bugsee/replay': patch
---

`<input type="hidden">` is now part of the shared sensitive-input definition (`SENSITIVE_INPUT_MATCHERS` / `isSensitiveInput` in `@bugsee/core`). Session replay therefore keeps a hidden input's value (CSRF / anti-forgery tokens) masked even when the field itself carries `.bugsee-unmask` or `[data-bugsee-unmask]`: rrweb honours the input un-mask selector before it reads `maskInputOptions`, so the `hidden: true` floor alone did not hold against an explicit mark. The browser input source and the WebView obscuring source derive from the same list.
