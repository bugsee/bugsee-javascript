---
'@bugsee/webview': patch
---

Hardening against page script.

- **Service manifests are no longer supported in the WebView SDK.** `launch()` does not read or run the manifests on the `__BUGSEE__` carrier. The other platforms are unchanged.
- **An `onError` handler is never called from inside itself** (by one copy of the SDK). Whatever the SDK would report to it while it is running is dropped, including the errors of a `launch()` it makes with the same handler. So a handler that launches again no longer recurses, as long as it passes the same function and not a new one each time.
- An ignored `launch()` is reported once per session through each `onError` handler, not on every call (a second copy of the SDK module says it in two messages).
- A `launch()` made while a launch is still running (from a provider it starts, a listener, a getter or `onError`) is now ignored as a repeat. After `launch()` has returned you can still `stop()` and `launch()` from `onError`.
- In the top frame, once a launch in a document has thrown, `stop()` leaves `snapshot()` at `null` (mask everything) instead of `[]`.
- Once a launch has asked for `maskSilentFrames`, later launches in the same document keep it.
- A `toJSON` the page adds to `Array.prototype` or `Object.prototype` no longer changes the mask rects or the kind of a message.
