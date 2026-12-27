---
'@bugsee/webview': patch
---

A cross-origin or same-origin iframe still loading its first document is masked whole and not read, so the engine creates no throwaway `about:blank` for it: less memory and CPU, and fewer `secure` messages, on pages with many frames.
