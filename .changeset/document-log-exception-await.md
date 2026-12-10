---
'@bugsee/core': patch
'@bugsee/bugsee': patch
---

Documents that `await client.logException()` (and `upload()` / `send()`) against an unreachable collector resolves `{ ok: false }` only after about 70 s (retry back-off of about 10 s, 20 s and 40 s), so it should not be awaited on a path a user is waiting on. A bounded `stop(timeout)` that gives up ends the retries. Documentation only; behaviour is unchanged.
