---
'@bugsee/trackers': patch
'@bugsee/browser': patch
---

The `fps` trace no longer keeps a frame loop running on an idle page. It is now measured in a 0.5 s burst every 5 s, and continuously (one value a second) while the user is acting or the page is scrolling. Every value is still a measured frame rate. A stall with no user input shows only if it overlaps a burst.
