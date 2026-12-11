---
'@bugsee/protocol': patch
'@bugsee/capture': patch
'@bugsee/core': patch
'@bugsee/electron': patch
'@bugsee/webview': patch
---

The upload contract's network.json `type` enum now lists every stage the SDK emits (`abort`, `redirect`, `timing`; the unused `after`, `create` and `cancel` are gone), pinned to a new `NETWORK_STAGES` list. A `ReportHandler` (`before` / `after`) is now shown the global and request-context attributes inside `report.attributes` (Android parity) and a key it deletes is not sent. One e-mail rule, `redactEmails` / `EMAIL_ADDRESS` in `@bugsee/protocol`, now also redacts an e-mail address in an HTTP status text, a close reason, a failure message, a rejected `Response`'s crash reason and an async-origin target's error message. A forwarding client (an Electron renderer, a WebView) carries its own global attributes in the report; the ones its handler removed cross the wire as a bounded name list (Electron envelope `ad`, WebView report trigger `ad`) so the receiving side does not add its own global attribute of those names back and adds the rest. A malformed list is ignored (every global is added). WebView trust boundary: the page's attributes are a LOWER layer than the app's native ones (native wins on a conflict); in Electron the renderer's values stay above main's.
