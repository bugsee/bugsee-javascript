---
'@bugsee/core': minor
'@bugsee/browser': minor
'@bugsee/node': minor
'@bugsee/webworker': minor
'@bugsee/webview': minor
'@bugsee/vercel-edge': minor
---

Drop reports you do not want. New `ignoreErrors` launch option (strings match as substrings, RegExps as searches; anchor for an exact match) and `ReportHandler.ignore(request)` (return `true` to drop, fails open). Both apply to crash and handled-error reports, see even an opaque cross-origin "Script error.", and run before the recovery marker, assembly and upload, so a dropped report leaves no state behind.
