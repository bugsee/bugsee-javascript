---
'@bugsee/capture': minor
'@bugsee/browser': minor
'@bugsee/webworker': minor
'@bugsee/webview': minor
'@bugsee/protocol': minor
'@bugsee/util': minor
'@bugsee/core': minor
---

Sub-resource network rows (#831). The browser SDK, the Electron renderer and web workers now write `network` rows for what the page loads by itself (scripts, stylesheets, images, fonts, frames), taken from Resource Timing: two rows per resource (`mechanism: "resource"`, a required `initiator`), no headers or bodies, URLs redacted like every other row, and a load the failed-resource detector already reports is not written twice. ON by default; `captureResourceTiming: false` opts out. Bounded by a token bucket, 5,000 rows per session and about 3% of `maxDataSize`. The WebView SDK carries the same rows over the bridge (with a `finish` on the `before` and a `custom.urlKey`) but stays OFF until the native host opts in with `captureResourceTiming: true`.
