---
'@bugsee/rrweb': patch
'@bugsee/replay': patch
---

Session replay no longer holds the page for one long task on a large page. The recorder takes its full snapshots in 30 ms slices; it records a change that makes most of the page new as one fresh snapshot; it emits a sustained burst of changes once per 150 ms; and it sends a large batch of changes in parts. On a 68,000-node page, starting the recording or taking a checkout no longer makes a long task (it was about 150 ms), and inserting 500 rows makes one 105 ms task instead of 314 ms. Replays show the same page, masked and blocked as before. Elements are no longer recorded when they are added to a blocked element through a detached container, and `unblockSelector` is honoured by every recorder decision. The record bundle grows by about 7 KB gzip.
