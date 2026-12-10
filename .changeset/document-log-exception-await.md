---
'@bugsee/core': patch
'@bugsee/bugsee': patch
---

Documents that `await client.logException()` (and `upload()` / `send()`) in a client that uploads itself, against an unreachable collector, resolves `{ ok: false }` after about 70 s or longer (retry back-off of about 10 s, 20 s and 40 s, plus request timeouts), so it should not be awaited on a path a user is waiting on. A bounded `stop(timeout)` that gives up ends the retries. The final failure is not reported through `onError`; read the result or the `ReportUploadFailed` lifecycle events. Documentation only; behaviour is unchanged.
