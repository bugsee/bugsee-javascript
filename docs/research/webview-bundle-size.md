# What the injectable WebView bundle carries, and what it does not use

Measured 2026-12-24 for #730 (size). Method: esbuild's metafile (`bytesInOutput` per input) of the same IIFE build the package ships (`packages/webview/tsup.config.ts`), minified. Reproduce with `pnpm --filter @bugsee/webview build && pnpm --filter @bugsee/webview size:report`. The shipped artifact (`tsup`) is about 3.4 KB larger than a bare esbuild run of the same entry, so the tables below, which are esbuild's, are used for relative numbers and the headline figures for the shipped file.

## Headline (the shipped file, what native embeds)

| | raw | gzip |
|---|---:|---:|
| main (after #729) | 301,341 B | 104,237 B |
| main (after #733, the base of this change) | 307,980 B | 107,073 B |
| this change, full bundle (`bugsee-webview.iife.js`) | 277,025 B | 94,734 B |
| change | -30,955 B (-10.1%) | -12,339 B (-11.5%) |
| this change, sub-frame script (`bugsee-webview-frame.iife.js`) | 10,203 B | 4,232 B |
| after the engine floor (#730 PR B): full bundle | 277,271 B | 94,841 B (277,477 / 94,891 once rebased onto main) |
| after the engine floor (#730 PR B): sub-frame script | 10,203 B | 4,229 B |

(The gzip figure of the full bundle on main, 107,073 B, and this change's 94,734 B are both `zlib` default level, as the bundle guard and `manifest.json` measure.)

## What the full bundle carried but the WebView never reaches

The WebView builds its client with `createClient` and always passes its own `triggerPipeline` (every report crosses to native as a message) and its own streaming `captureStore`, and persists nothing. `createClient` still *mentions* the platforms' default pipeline and stores, so a bundler cannot drop them. The reachable-but-dead modules, from the metafile of main:

| Module (bytes in output on main) | Why it was there | Reached in the WebView? |
|---|---:|---|
| `fflate` (12,403) | the zip writer of the assemblers | no: bundles are assembled by native |
| `core/src/bundle-assembler.ts` (7,762) | zip assembly of a report bundle | no (its request/attribute snapshot helpers are, and moved to `request-snapshot.ts`) |
| `core/src/disk-pressure-backend.ts` (5,218) | the persistent store's pressure hook | no: nothing is persisted |
| `core/src/bundle-stream-assembler.ts` (4,107) | streaming zip assembly | no |
| `core/src/chunk-capture-store.ts` (3,141) | the ring/part store behind the memory and file stores | no: the WebView passes its own store |
| `core/src/recovered-bundle.ts`, capture/launch recovery, file store | rebuilding a bundle after a crash | no |

Three modules are swapped for throwing stubs in the IIFE build (`bundle-stream-assembler`, `chunk-capture-store`, `recovered-bundle`); with them gone the bundler drops the rest on its own (the assembler body, fflate, the disk-pressure backend, the file store, recovery) because nothing reaches them. Stubbing the other candidates as well changed nothing (measured: identical output size). Experiment, same esbuild config, base 297,742 B raw / 103,751 B gzip:

| Stubbed | raw | gzip |
|---|---:|---:|
| nothing | 297,742 | 103,751 |
| the three modules (the helper split applied) | 266,146 | 91,035 |
| the three plus disk-pressure-backend, file-capture-store, capture-recovery, launch-recovery | 266,146 | 91,035 |

## What the full bundle still carries, by package (this change)

| Package | bytes | share |
|---|---:|---:|
| core | 103,432 | 38.8% |
| browser | 42,199 | 15.8% |
| trackers | 36,479 | 13.7% |
| capture | 36,463 | 13.7% |
| webview | 22,851 | 8.6% |
| protocol | 20,361 | 7.6% |
| util | 2,827 | 1.1% |
| service | 1,721 | 0.6% |

The largest modules: `core/client.ts` 29,528 (the kernel), `webview/launch.ts` 10,382, `core/crash.ts` 9,895 (the error path), `trackers/browser/environment-tracker.ts` 8,316, `trackers/browser/ui-tracker.ts` 8,180, `capture/detector-url-sanitizer.ts` 8,139, `browser/trace-producers.ts` 8,072, `core/reporting.ts` 7,190, `core/stack.ts` 7,096, `browser/input-source.ts` 6,350. These are used by the WebView's capture, so they are not "carried but unused"; shrinking them is a different kind of change (a per-source split of the capture tier), left for the owner to prioritise.

## The sub-frame script

The masking path (`obscuring-composer`, `obscuring-source`, `shadow-roots`) is about 7 KB of the full bundle. `bugsee-webview-frame.iife.js` is that code, shared with the full bundle's sub-frame path (not copied), plus the small pieces it needs from `@bugsee/util` (intrinsics, the guarded sink), `@bugsee/core` (the sensitive-field matchers, `neverThrow`) and the frame launcher itself: 10,203 B raw / 4,232 B gzip shipped. `pnpm --filter @bugsee/webview size:report` lists the modules. A cross-origin frame that used to parse the full 270 KB now parses 10 KB. A guard (`webview-shipped-boot.e2e.ts`) asserts the script carries none of the client, capture, browser, protocol or bridge modules, and that it stays under a twentieth of the full bundle.
