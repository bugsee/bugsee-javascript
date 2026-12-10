---
'@bugsee/protocol': patch
'@bugsee/capture': patch
'@bugsee/core': patch
---

The upload contract's network.json `type` enum now lists every stage the SDK emits (`abort`, `redirect`, `timing`; the unused `after`, `create` and `cancel` are gone), pinned to a new `NETWORK_STAGES` list. An e-mail address in an HTTP status text is redacted from network entries and from an HTTP-error report (summary, crash reason and `http_status_text`). The `ReportHandler.before` documentation says how to keep a global attribute out of one report.
