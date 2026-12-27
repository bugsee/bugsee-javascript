---
'@bugsee/webview': patch
---

Fewer repeated `secure` messages on pages with nothing to mask: a repeat of an empty set is delayed until 250 ms after the last post (not while a child frame has a reported field, which may be clipped out of its frame). Every other set is posted as before.
