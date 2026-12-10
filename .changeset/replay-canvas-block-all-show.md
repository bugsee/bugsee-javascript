---
'@bugsee/replay': patch
---

`replay.blockAllCanvas: true` now records the canvases the app opts in with `.bugsee-show` / `[data-bugsee-show]`. rrweb's canvas observer tests the block selector without the unblock selector, so a bare `canvas` in the block set also blocked the opted-in canvas: it was serialized but never produced a frame. The opt-in is now part of the block selector (`canvas:not(.bugsee-show):not([data-bugsee-show])`, plus `:not(<caller unblockSelector>)` when one is given), falling back to a bare `canvas` if the browser cannot parse it. Every other canvas stays blocked.

Caller selectors (`blockSelector`, `unblockSelector`, `maskTextSelector`, `unmaskTextSelector`, `ignoreSelector`) are now also required to be self-contained: browsers auto-close an unclosed `(`, `[` or string at the end of a selector, which let a malformed selector swallow the one joined after it and silently stop it blocking or masking. Such a selector is dropped and reported through `onError`.
