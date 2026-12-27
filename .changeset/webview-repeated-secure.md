---
'@bugsee/webview': patch
---

Fewer repeated `secure` messages on pages with nothing to mask: a repeat of an empty set is delayed until the last post is 250 ms old. Every other set is posted as before.
