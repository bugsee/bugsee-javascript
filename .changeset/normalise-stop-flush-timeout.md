---
'@bugsee/util': minor
'@bugsee/core': minor
'@bugsee/browser': patch
'@bugsee/node': patch
'@bugsee/webworker': patch
'@bugsee/bugsee': patch
---

**`stop(timeout)` / `flush(timeout)` normalise the timeout once** (#603). `NaN`, a negative value or `-Infinity` means "do not wait" (0); `Infinity`, or 2^31-1 ms or more (anything larger would overflow a browser timer and fire at once), means no bound. Before, the launch-recovery waits and the umbrella deadline passed the raw value to a timer. A non-number is still ignored and told through `onError`. `NaN` and `-Infinity` used to be treated that way too (no bound, told); they now mean "do not wait", silently. `Infinity` is no longer told. One shared `normalizeTimeout` in `@bugsee/util` does it, also for `relaunchWith`'s `stopTimeoutMs`.
