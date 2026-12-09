---
'@bugsee/core': patch
'@bugsee/replay': patch
---

`<input type="hidden">` is now part of the shared sensitive-input definition (`SENSITIVE_INPUT_MATCHERS` / `isSensitiveInput` in `@bugsee/core`). Session replay therefore keeps a hidden input's value (CSRF / anti-forgery tokens) masked even when the field itself carries `.bugsee-unmask` or `[data-bugsee-unmask]`: rrweb honours the input un-mask selector before it reads `maskInputOptions`, so the `hidden: true` floor alone did not hold against an explicit mark. The browser input source and the WebView obscuring source derive from the same list.

Session replay also stops replaying the default text of a cleared `<textarea>` when `maskAllText` is off. rrweb serializes a textarea's child text only when the field's live value is empty, so that text is the server-rendered default, never what the page shows. Replay now text-masks `textarea` unconditionally. This also covers `<textarea value="…">`, whose child text the vendored recorder's cleared-field fix had stopped suppressing.
