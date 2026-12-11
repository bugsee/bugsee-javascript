---
'@bugsee/protocol': patch
'@bugsee/capture': patch
'@bugsee/core': patch
'@bugsee/electron': patch
'@bugsee/webview': patch
---

The upload contract's network.json `type` enum now lists every stage the SDK emits (`abort`, `redirect`, `timing`; the unused `after`, `create` and `cancel` are gone), pinned to a new `NETWORK_STAGES` list. A `ReportHandler` (`before` / `after`) is now shown the global and request-context attributes inside `report.attributes` (Android parity) and a key it deletes is not sent. One e-mail rule, `redactEmails` / `EMAIL_ADDRESS` in `@bugsee/protocol`, now also redacts an e-mail address in an HTTP status text, a close reason, a failure message, a rejected `Response`'s crash reason and an async-origin target's error message. A forwarding client (an Electron renderer, a WebView) always carries its own global attributes in the report; the attribute names its handler removed cross the wire as a bounded list (Electron envelope `ad`, WebView report trigger `ad`) so the receiving side does not add those back and adds the rest of its globals. A malformed list is ignored (every global is added); a key over 256 characters or past the 1000th is not listed. Electron: main honours `ad` (the renderer is app code, its values stay above main's). WebView trust boundary: native IGNORES an `ad` name that is one of its own global attributes, the page's attributes are a LOWER layer than native's (native wins on a conflict).
