---
'@bugsee/replay': patch
---

`replay.blockAllCanvas: true` now records the canvases the app opts in with `.bugsee-show` / `[data-bugsee-show]`. rrweb's canvas observer tests the block selector without the unblock selector, so a bare `canvas` in the block set also blocked the opted-in canvas: it was serialized but never produced a frame. The opt-in is now part of the block selector (`canvas:not(.bugsee-show,[data-bugsee-show],…)`, with the caller's `unblockSelector`), falling back to a bare `canvas` if the browser cannot parse it. Every other canvas stays blocked.
