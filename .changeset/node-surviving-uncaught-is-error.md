---
'@bugsee/node': minor
'@bugsee/bun': minor
'@bugsee/electron': minor
'@bugsee/bugsee': minor
---

An `uncaughtException` that the process SURVIVES is now reported as an UNHANDLED ERROR (issue type `error`, `crash.json` `handled: false`, mechanism `uncaught`), no longer as a `crash`. It survives when the host has its own `uncaughtException` listener or `exitOnUncaught: false` is set. "Crash" stays reserved for process death: with the default `exitOnUncaught` and no host listener the SDK still flushes and exits 1, and that report is still a `crash`. The decision is made before the report is built, from the same "will the process end" answer launch already uses for flood control. Applies to Node and Bun. Electron main always has Electron's own `uncaughtException` listener (it keeps the process running; its error dialog stays quiet while the SDK's own listeners are present), which counts as a host listener, so an Electron main exception is now always an `error`: the SDK never exited an Electron main process, and that process does survive. A report from a surviving process takes the ERROR severity default (`reportDefaultErrorPriority`), not the crash one, and a `before` handler sees `type: 'error'` (key on `source.mechanism === 'uncaught'` to tell it apart). Known edge: a host listener that itself calls `process.exit()` ends the process after the report was classified as surviving, so that report is an `error`.

A logged error (`logException`) that is then rethrown to `uncaughtException` in a surviving process is still ONE report; it turns `handled: false` and stays an error instead of becoming a crash. Consequently a `before` that vetoed the logged error also silences its rethrow. If the logged report was already read for upload, it stays as sent (`handled: true`) and the rethrow is deduped, not refiled (as for the browser, #659).
