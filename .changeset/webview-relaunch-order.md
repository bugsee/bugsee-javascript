---
'@bugsee/webview': patch
---

Keep the wire order when the SDK is stopped and launched again from `onError` while rows held for a late native bridge are being sent (#863). The new session's `hello` could arrive before the rest of the old session's rows and its `bye`; the new session now waits until the old one has finished sending.
