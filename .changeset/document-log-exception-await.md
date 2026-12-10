---
'@bugsee/core': patch
'@bugsee/bugsee': patch
---

Documents that `await client.logException()` (and `upload()` / `send()` of `prepareUpload()`) in a client that uploads itself, against an unreachable collector, resolves `{ ok: false }` after about 70 s or longer (retry back-off of about 10 s, 20 s and 40 s, plus request timeouts), so it should not be awaited on a path a user is waiting on. A bounded `stop(timeout)` that gives up ends the retries. In such a client the final failure is not reported through `onError` (apart from the collector disabling the SDK); read the result or the `LifecycleEvents.ReportUploadFailed` events. An Electron renderer or a WebView settles on hand-off and fires no such events. Documentation only; behaviour is unchanged.
