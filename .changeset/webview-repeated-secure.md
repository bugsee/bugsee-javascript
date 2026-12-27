---
'@bugsee/webview': patch
---

Fewer repeated `secure` messages while frames load: an unchanged set of masked areas is re-posted at most once per 250 ms (delayed, never dropped), and a frame already masked whole posts no second stale mask. A changed set goes out at once, and nothing is held while a page with something to mask is scrolling.
