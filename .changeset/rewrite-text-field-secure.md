---
'@bugsee/core': patch
'@bugsee/webview': patch
---

A plain text field next to a password is no longer masked as secure for good after a page rewrites its document twice or more (`document.open()`/`write()`/`close()`, #884). A field masked only by the swap lease, removed again beside a real secret, was counted and remembered (keys and value) as a lost secret, so the next page's field was latched FOR GOOD and every rewrite renewed it; it is now a weak loss that hands on a lease only. The timed mask is unchanged (fail closed), and the WebView source now keeps sampling until the lease lapses so the smaller set is re-posted.
