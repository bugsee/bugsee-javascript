---
'@bugsee/rrweb': patch
'@bugsee/replay': patch
---

Session replay records a sort or a reorder of a large list as moves instead of re-sending every moved row: sorting 500 rows of a 68,000-node table is 75 KB instead of a 5.9 MB snapshot. A large batch of changes is recorded after the browser's next frame rather than in the task that made it, and a periodic snapshot reads scroll positions only of elements that have scrolled. Text held back by a burst of changes is masked by the rules in force when it is sent. An error report includes the latest changes to the page: what the recorder still holds when the report is made is recorded first. Replays show the same page, masked and blocked as before. The record bundle grows by about 4 KB gzip.
