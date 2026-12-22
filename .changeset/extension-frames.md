---
'@bugsee/core': minor
'@bugsee/browser': minor
'@bugsee/webview': minor
'@bugsee/webworker': minor
'@bugsee/electron': minor
'@bugsee/node': minor
'@bugsee/vercel-edge': minor
'@bugsee/bun': minor
'@bugsee/cloudflare': minor
'@bugsee/bugsee': minor
---

Errors raised entirely by browser-extension scripts are no longer reported as the application's. Extension-scheme frames (`chrome-extension:`, `moz-extension:`, `safari-web-extension:`, and Safari's `webkit-masked-url://hidden/` stand-in for them) are non-user frames, and a detected error (uncaught / unhandled rejection) whose every script frame is an extension's is dropped by default (`ignoreExtensionErrors`, set `false` to report them), counted and told through `onError` at the 1st, 10th, 100th drop. `logException` is never dropped; an application that is itself an extension keeps its errors. New `ignoreScriptUrls` option (string | RegExp matched against frame URLs): drops a detected error when ALL its frames match. Note: an issue whose stack had an extension frame above application frames now groups by the first application frame, so it regroups once.
