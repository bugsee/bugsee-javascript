---
'@bugsee/core': patch
'@bugsee/webview': patch
---

A plain text field next to a password is no longer masked as secure for good after a page rewrites its document twice or more (`document.open()`/`write()`/`close()`, #884). The swap latch kept the lease-masked text field's keys as a lost secret on the next rewrite, so the field was latched FOR GOOD and every rewrite renewed it; a field masked only by a lease is no longer remembered as a secret. The timed mask is unchanged (fail closed), and the WebView source now keeps sampling until the lease lapses so the smaller set is re-posted.
