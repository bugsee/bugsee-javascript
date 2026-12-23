---
'@bugsee/core': minor
'@bugsee/browser': minor
'@bugsee/webview': minor
'@bugsee/webworker': minor
'@bugsee/electron': minor
'@bugsee/bugsee': minor
---

A JavaScript error that reaches `window.onerror` (or a worker's global `error` event) while the page or worker stays alive is now reported as an UNHANDLED ERROR (issue type `error`, `crash.json` `handled: false`, mechanism `uncaught`), no longer as a `crash`. "Crash" is reserved for process death: an abnormal tab termination, an Electron `render-process-gone` or native (Crashpad) crash, and a Node/Bun/Electron-main `uncaughtException` that ends the process, all unchanged. This matches what the surveyed vendors do (Sentry, Bugsnag, Datadog, Rollbar and others) and Bugsee's own rejection and framework-hook reports: a live page's JS error is an error, not a crash.

What customers will see:

- Browser crash-free sessions/users go UP: page-alive JS errors no longer count as crashes.
- "Crash" notification subscriptions no longer fire for page-alive JS errors; subscribe to error notifications for them.
- Existing issues keep their type. New reports of an old fault file as `error`; when issues merge, the backend keeps the more severe type (bugsee/bugsee-appserver#440).
- Your `before` handler, ignore rules and any other code that tells reports apart by `report.type === 'crash'` now see a window error as `type: 'error'` (with `source.mechanism: 'uncaught'` and `crash.handled === false`). A filter that dropped window errors by `type === 'crash'` silently stops dropping them: key it on `source.mechanism === 'uncaught'` instead.
- A Service Worker handler wrapped with `withBugseeEvent` that rethrows is an unhandled error too (the worker survives the throw).
- The severity default of such a report is now the ERROR default (`reportDefaultErrorPriority`, `high`), not the crash default. `reportDefaultCrashPriority` therefore no longer changes anything for uncaught errors in the WebView and Web Worker runtimes (they file no crash); in the browser it still sets the severity of the abnormal-termination crash.
- A logged error (`logException`) that then reaches `window.onerror` is still ONE report; it now turns `handled: false` (unless it was already read for upload, when it stays as sent) and stays an error, instead of becoming a crash. It keeps its own mechanism, and `before` is not asked a second time: a `before` that vetoed the logged error now also silences its rethrow, and one that vetoed the uncaught error now also silences the application's own `logException` of that object (they are the same report type), where the rethrow used to be filed through `before` as a crash.
- Electron: a renderer's JS error is an unhandled error; only the renderer dying (`render-process-gone`) is a crash.

Ship with or after the worker change bugsee/bugsee-background-worker#218 (`handled` is no longer part of the JS signature).
