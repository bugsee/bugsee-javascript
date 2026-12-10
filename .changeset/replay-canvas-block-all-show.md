---
'@bugsee/replay': patch
---

`replay.blockAllCanvas: true` now records the canvases the app opts in with `.bugsee-show` / `[data-bugsee-show]`. rrweb's canvas observer tests the block selector without the unblock selector, so a bare `canvas` in the block set also blocked the opted-in canvas: it was serialized but never produced a frame. The opt-in is now part of the block selector (`canvas:not(.bugsee-show):not([data-bugsee-show])`, plus `:not(<caller unblockSelector>)` when one is given), falling back to a bare `canvas` if the browser cannot parse it. Every other canvas stays blocked.

A caller `unblockSelector` that is valid alone but not inside `:not()` (a pseudo-element, or an unclosed bracket a browser would auto-close over the block fragments joined after it) is dropped from the canvas selector and reported through `onError`; the built-in `.bugsee-show` / `[data-bugsee-show]` opt-in stays. Every caller selector is the last part of its joined selector, so only the canvas fragment needs this check.
