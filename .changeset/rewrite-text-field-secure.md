---
'@bugsee/core': patch
'@bugsee/webview': patch
---

A plain text field next to a password is no longer masked as secure after a page rewrites its document twice or more (`document.open()`/`write()`/`close()`, #884). The swap latch took the new document's inputs for the replacement of the old password because they were added to the Document node the old root had left; a removal from the Document node is now a whole-document replacement, which remembers the lost secret's keys and value (so the same field re-created as text is still latched) but hands nothing over by position.
