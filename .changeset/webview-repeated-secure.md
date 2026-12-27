---
'@bugsee/webview': patch
---

Fewer repeated `secure` messages on pages with nothing to mask: a repeat of an empty set is delayed until 250 ms after the last post. Every other set is posted as before.
