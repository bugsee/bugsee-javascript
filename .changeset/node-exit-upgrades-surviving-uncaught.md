---
'@bugsee/node': minor
'@bugsee/bun': minor
'@bugsee/core': minor
'@bugsee/electron': minor
'@bugsee/bugsee': minor
---

A host `uncaughtException` listener that ends the process with a non-zero code (`e => { log(e); process.exit(1) }`) now has its report filed as a `crash` (`handled: false`, mechanism `uncaught`, crash default severity), not an `error`: on `exit` with a non-zero code, the last uncaught exception filed as a surviving error is upgraded, provided it has not been read for upload yet (a synchronous `process.exit` in a listener registered after `launch()` always meets that), and the exit comes within 3 s of the exception. A report already read stays an `error`, an exit code of 0 never upgrades, and no second report is ever filed. Only a synchronous exit is reliable: a delayed one (a non-zero `exitCode` the loop drains, `server.close(() => process.exit(1))`) usually finds the report already read and stays an `error`. Applies to Node and Bun, and to Electron main (the SDK never exits it; `app.quit()` exits 0 and changes nothing).
