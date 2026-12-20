---
'@bugsee/browser': patch
'@bugsee/replay': patch
---

A report sent right after launch no longer waits past its bound for the replay's first snapshot. The wait for a slow-loading recorder and the wait for its first snapshot now each have their own 3 s limit, and a first snapshot that the recorder drops (for example, by the privacy guard) releases the report at once instead of holding it until the limit.
