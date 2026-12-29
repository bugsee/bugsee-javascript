---
'@bugsee/webview': patch
---

A field could stay uncovered in the video after it had moved away for an instant and come back: the host, pulling the masked areas while it was away, kept the old place. A pull that reads something else than was last posted is now followed by another check.
