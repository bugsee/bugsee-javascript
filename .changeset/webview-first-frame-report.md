---
'@bugsee/webview': patch
---

A child frame no longer sends an empty `secure` report while its document is still being parsed, so its whole-frame mask is not lifted and put back as its fields appear.
