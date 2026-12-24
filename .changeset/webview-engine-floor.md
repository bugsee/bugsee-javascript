---
'@bugsee/webview': minor
'@bugsee/core': patch
'@bugsee/protocol': minor
'@bugsee/util': patch
'@bugsee/capture': patch
---

The injectable WebView bundle now parses and runs on iOS 15.0 / WebKit 15.0 and Chromium 91 (before: it failed to parse on WebKit older than 16.4, because of regex lookbehind). The floor is declared in `manifest.json` (`engineFloor: {chromium: 91, webkit: '15.0'}`) and checked by `pnpm build` (a scan of the shipped scripts) and by a boot in a realm without the newer builtins. `@bugsee/protocol`: the raw `EMAIL_ADDRESS` regex is no longer exported (its match now includes the boundary character, so a plain `replace` with it would silently drop one); use `redactEmails`. `@bugsee/util`: `ObjectHasOwn` falls back where `Object.hasOwn` is missing.
