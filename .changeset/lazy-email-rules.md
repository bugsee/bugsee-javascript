---
'@bugsee/protocol': patch
'@bugsee/webview': patch
---

Faster start-up: the e-mail redaction rules are built at their first use, on the first text that holds `@` or `%`, instead of at load. What is redacted does not change.
