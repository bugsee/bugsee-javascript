---
'@bugsee/browser': patch
'@bugsee/replay': patch
---

A report sent right after launch no longer waits past its bound for the replay's first snapshot. The wait for a slow-loading recorder and the wait for its first snapshot now each have their own 3 s limit, and a first snapshot that the recorder drops (for example, by the privacy guard) releases the report at once instead of holding it until the limit. A report sent while the recorder restarts after its stored replay was evicted for size now waits (up to 3 s) for the restart's new snapshot and carries it, instead of shipping replay events with no snapshot to start from. The adaptive checkout interval now uses the recorder's own snapshot time (without the pauses a sliced snapshot leaves for the page), so large pages are again snapshotted less often.
