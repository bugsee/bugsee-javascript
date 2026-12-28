---
'@bugsee/core': patch
'@bugsee/webview': patch
'@bugsee/browser': patch
---

When a page adds thousands of nodes at once, the memory that keeps a replaced secret field masked now drops its oldest entries faster. What it remembers, and for how long, is unchanged.
