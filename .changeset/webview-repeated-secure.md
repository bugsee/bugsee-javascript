---
'@bugsee/webview': patch
---

Fewer repeated `secure` messages on pages with nothing to mask: a repeat of an empty set is posted at most once per 250 ms (delayed, never dropped). Every other set is posted as before.
