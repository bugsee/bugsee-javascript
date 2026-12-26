---
'@bugsee/rrweb': patch
---

The session replay recorder is rebuilt on rrweb 2.4.2 (the Bugsee-hardened fork, with upstream's iframe `srcdoc` privacy fix and the CSS `url()` whitespace fix). An iframe's `srcdoc` was already never recorded by the fork; the recorder now also leaves out the inactive `src` of an iframe whose `srcdoc` document is recorded, and it reads CSS `url( ... )` with whitespace or parentheses in a quoted file name.
