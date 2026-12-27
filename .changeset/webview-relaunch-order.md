---
'@bugsee/webview': patch
---

Keep the wire order when the SDK is stopped and launched again from `onError` while rows held for a late native bridge are being sent (#863). The new session's `hello` could arrive before the rest of the old session's rows and its `bye`; the old session's remaining rows are now sent first.

Two limits remain, both as before: if sending the old session's `bye` fails, it is reported from inside the new `launch()`; and a native sink that ran page code synchronously during a send could still put a third session's `hello` before the second's.
