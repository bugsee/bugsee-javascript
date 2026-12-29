// The IIFE entry for the SELF-CONTAINED injectable single-string build.
// Native ships this bundle as a resource and injects it at document-start; the bundler's `globalName` turns these
// named exports into the `BugseeWebView` global, and the native bootstrap activates the SDK from native-pushed
// config via `BugseeWebView.launch(appToken, options)`. This is a THIN entry — npm/ESM consumers import the
// package root (`@bugsee/webview` → index.ts) instead; only the injectable build uses this entry so its surface
// (and thus the global) stays minimal.
// `VERSION` is re-exported from the single source of truth (`launch.ts` `SDK_VERSION`, also the handshake
// `sdkVersion` default) so the global's version can never drift from what the SDK actually reports.
export { launch, SDK_VERSION as VERSION } from './launch';

import { deferSdkProbes } from '@bugsee/core';
import { getShadowTracker } from './shadow-roots';

// No wrapper stack probe at document start (as the frame scripts, #922): each is put by and taken by the first crash built, which
// marks the same frames. Lost only if the page has broken `Error` by then (`Error.stackTraceLimit` lowered, `Error` or
// `prepareStackTrace` replaced): that wrapper's frames then count as the application's.
deferSdkProbes();

// Document start: wrap `attachShadow` NOW, as the bundle is evaluated, not when native later calls `launch()`. A closed
// shadow root is reachable only from the `attachShadow` call that made it, so every root a page builds between
// injection and `launch()` must already be seen. Idempotent; `launch()` asks for the same per-realm tracker.
getShadowTracker();
