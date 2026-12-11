---
'@bugsee/protocol': patch
'@bugsee/capture': patch
'@bugsee/core': patch
---

The upload contract's network.json `type` enum now lists every stage the SDK emits (`abort`, `redirect`, `timing`; the unused `after`, `create` and `cancel` are gone), pinned to a new `NETWORK_STAGES` list. A `ReportHandler` (`before` / `after`) is now shown the global and request-context attributes inside `report.attributes` (Android parity) and a key it deletes is not sent. One e-mail rule, `redactEmails` / `EMAIL_ADDRESS` in `@bugsee/protocol`, now also redacts an e-mail address in an HTTP status text, a close reason, a failure message, a rejected `Response`'s crash reason and an async-origin target's error message.
