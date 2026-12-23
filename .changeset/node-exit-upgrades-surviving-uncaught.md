---
'@bugsee/node': minor
'@bugsee/bun': minor
'@bugsee/core': minor
'@bugsee/bugsee': minor
---

A host `uncaughtException` listener that ends the process with a non-zero code (`process.exit(1)`, a graceful-shutdown handler, a non-zero `exitCode`) now has its report filed as a `crash` (`handled: false`, mechanism `uncaught`, crash default severity), not an `error`: on `exit` with a non-zero code, the last uncaught exception filed as a surviving error is upgraded, provided it has not been read for upload yet (a synchronous `process.exit` in the listener always meets that). A report already read stays an `error`, an exit code of 0 never upgrades, and no second report is ever filed. Applies to Node and Bun.
