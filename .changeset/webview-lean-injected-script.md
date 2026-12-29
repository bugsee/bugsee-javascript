---
'@bugsee/webview': minor
---

The injected `bugsee-webview.iife.js` no longer carries system traces (the `url` trace included), system events or HTTP-error detection, which makes it about a fifth smaller. Its options are still accepted; asking for one of the features is reported once through `onError`. The npm package is unchanged.
