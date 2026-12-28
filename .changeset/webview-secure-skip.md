---
'@bugsee/webview': patch
---

The top frame no longer composes and posts a `secure` message for every change while native has not yet read the last one with `snapshot()`. This takes most of the work out of the top page when many iframes report at load. If a later change was held back and native did not read, the message is posted again after 0.5, 1.5 and 3.5 seconds.
