---
'@bugsee/angular': patch
'@bugsee/web-adapter': patch
---

With zone.js in its wrapping mode (Angular 16's zone.js, or `__zone_symbol__DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION = false`), an out-of-zone unhandled rejection with a non-Error reason (a string, a DOM Event) was reported twice on Chromium and WebKit: once by the zone observer and once by the window's own `unhandledrejection`, delivered a task later. The observer now holds such a rejection back for up to 100 ms and drops it when the window reports the same reason; without a window event (Firefox) it is sent when the wait ends, or at once when the page is hidden or unloads. It holds only while the window path is live for the client (`detectCrashes` on; with it off the rejection is reported at once, as before). Errors are unaffected (reported at once). `@bugsee/web-adapter` gains `detectsWindowRejections(getClient?)` for this.
