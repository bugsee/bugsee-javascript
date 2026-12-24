---
'@bugsee/webview': minor
'@bugsee/core': patch
---

The injectable WebView bundle is about 10% smaller (301 KB to 270 KB raw, 104 KB to 92 KB gzip): it no longer carries the shared-core code it never reaches (the zip assemblers and their compression library, the chunk capture store, bundle recovery). New: a masking-only sub-frame script, `bugsee-webview-frame.iife.js` (global `BugseeWebViewFrame`, about 9 KB), so hosts inject the full bundle into the top frame only. The package `exports` now expose `./iife`, `./frame-iife`, their `.sha256` checksums, `./manifest.json` (`{version, protocol, sizeRaw, sizeGzip, engineFloor, files}`) and `./bridge-protocol.schema.json`. `@bugsee/core`: the request and attribute snapshot helpers moved from `bundle-assembler` to `request-snapshot` (still exported from both).
