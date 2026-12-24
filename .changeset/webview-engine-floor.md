---
'@bugsee/webview': minor
'@bugsee/core': patch
'@bugsee/protocol': patch
'@bugsee/util': patch
'@bugsee/capture': patch
---

The injectable WebView bundle now parses and runs on iOS 15.0 / WebKit 15.0 and Chromium 91 (before: it failed to parse on WebKit older than 16.4, because of regex lookbehind). The floor is declared in `manifest.json` (`engineFloor: {chromium: 91, webkit: '15.0'}`) and checked by `pnpm build` (a scan of the shipped scripts) and by a boot in a realm without the newer builtins. `@bugsee/protocol`: `EMAIL_ADDRESS` and `ROUTE_EMAIL_ADDRESS` now capture the boundary character as group 1 and the address as group 2; `replaceRouteEmails` is the route replace. `@bugsee/util`: `ObjectHasOwn` falls back where `Object.hasOwn` is missing.
