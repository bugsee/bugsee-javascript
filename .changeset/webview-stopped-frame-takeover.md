---
'@bugsee/webview': patch
---

A frame whose own script is stopped while the page stays is now picked up at once: the parent reads it if it can, and masks it whole if it cannot (another origin, or `maskSilentFrames`). Before, the frame's last reported areas could stay, over content that had since changed.
