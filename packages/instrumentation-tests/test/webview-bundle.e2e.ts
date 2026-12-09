// WebView injectable-bundle guard (slice 6).
//
// Native ships @bugsee/webview as a SELF-CONTAINED IIFE single-string resource and injects it at document-start;
// the bundle defines the `BugseeWebView` global (the native bootstrap calls `BugseeWebView.launch`). This guard
// bundles the same entry with the SAME esbuild config the injectable target uses (browser platform, `node:*`
// external, minified, globalName) — an INDEPENDENT re-bundle (matching the edge X2 precedent), not the package's
// `tsup` output — and asserts the artifact is:
//   - self-contained AND node-free: the output imports NOTHING — every workspace dep is inlined into the
//     single string and no node builtin is reachable (@bugsee/util is WebCrypto-only), so a WebView
//     needs no loader and no builtins,
//   - within a size budget (a regression catch — the bundle ships fixed in the native binary, so size matters),
//   - LOADABLE: it evaluates in a fresh isolate and exposes `BugseeWebView.launch`.
// NOTE: self-containment is read from esbuild's METAFILE, not by searching the minified source.
//
// It used to be a literal-substring check — `not.toContain('@bugsee/')` and `not.toContain('node:')` — chosen
// because an ESM-shaped regex would pass vacuously against an IIFE (esbuild lowers an external import to a
// minified require-helper CALL like `i("@bugsee/util")`, not to an `import"…"` statement). That reasoning was
// right about regexes and wrong about substrings: it cannot tell an IMPORT from a STRING THAT MERELY LOOKS
// LIKE ONE. `@bugsee/core`'s `isUserFrame` classifies stack frames by path and so contains the literals
// `'/@bugsee/'` and `'node:'`; the day it landed, this guard failed a bundle that was — and the metafile
// proves still is — perfectly self-contained. `edge-bundle.ts` had already learned the same lesson for node
// imports, for the same reason, and this now uses the same mechanism.
// The full handshake/entry/control protocol round-trips against a mock native receiver are slice 7.

import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { bundleEdgeEntry } from './edge-bundle';

const KB = 1024;
// The budget is a regression catch for a bundle that ships fixed inside the native binary: an un-minified build, a
// duplicate-bundled or heavy new dep. It tracks real growth, so it is raised on purpose, never silently: it was 64 KiB while
// the bundle was ~22 KB gzip, and is now 68 KiB (69,632 bytes) because the bundle has grown to ~64-65 KB gzip with the route
// and view traces, the wire-name registry and the host-owned trace suppression (the live set, its table and the handshake
// field cost ~340 bytes gzip). Raised again, on purpose (2026-11-01), to 69 KiB gzip / 204 KiB raw: the shared core grew by about
// 1 KB raw (~0.2 KB gzip) with the per-source visual lanes (lane routing in the chunk store, the per-lane members in the bundle
// assembler, the lane in the part meta), which the webview bundles but does not use; the bundle measured 201.0 KB raw / 67.8 KB
// gzip against the old 200 / 68 limits. Raised again, on purpose (2026-11-21), to 71 KiB gzip / 208 KiB raw: the browser tier's
// failed-module-import context (stackless-error-context: the failed module's frame, the page route and the recently loaded scripts
// for Safari's nameless `Importing a module script failed.`) is shared with the WebView's error providers and adds about 3.0 KB raw
// / 1.0 KB gzip; the bundle measured 206.2 KiB raw / 69.7 KiB gzip against 203.2 / 68.7 before it. A web page inside a WebView hits
// the same failure, so the context is kept rather than split out. Raised again, on purpose (2026-11-29), to 210 KiB raw (gzip budget
// unchanged): the browser tier's environment gaps (UA-CH / permissions / WebGPU / navigator hints, `environment-extras`) and the
// stackless-frame enricher now wired into the WebView client together took the bundle to 208.1 KiB raw against 208, by 119 bytes.
// Raised again, on purpose (2026-11-29), to 72 KiB gzip / 214 KiB raw: the attribution for an opaque cross-origin "Script error."
// (`cross-origin-attribution`: candidate third-party script hosts, a recent failed request, a missing-CORS hint) is shared with
// the WebView's window error provider and added about 2.7 KB raw / 0.5 KB gzip (210.9 KiB / 71.4 KiB measured). A page inside a
// WebView loads the same third-party widgets, so it is kept rather than split out.
// Raised again, on purpose (2026-11-30), to 73 KiB gzip (raw budget unchanged): the `ignoreErrors` option and the
// `ReportHandler.ignore` hook (`report-ignore`, in the shared core) took the bundle to 73,994 bytes gzip (72.3 KiB) against 72.
// Both the option and the hook are part of the public launch surface on every runtime, so they are kept in the WebView too.
// Raised again, on purpose (2026-12-04), to 215 KiB raw (gzip budget unchanged): the capture store's overdue-tick rule (#313,
// shared core, every runtime) added about 160 bytes raw (219,292 against 219,136), which the WebView store needs as much as any other.
// Raised again, on purpose (2026-12-05), to 220 KiB raw and 75 KiB gzip: stackless reports (PR #322) put the
// shared-core pieces every runtime needs into the WebView too: any-realm `isErrorLike`, the message-named marker frame and cause
// handling in `crash.ts`, the rejection structure label / `Rejected at:` description, and the call-site stack capture. The bundle
// measured 224,710 bytes raw (219.4 KiB) / 76,116 bytes gzip (74.3 KiB) against 219,292 raw / under 73 KiB.
// Raised again, on purpose (2026-12-05), to 222 KiB raw and 76 KiB gzip: one thrown object is one report (PR #324)
// puts the shared-core instance dedup across logException and the detectors, its propagation window and the crash
// upgrade of a still-unread logException report into every runtime, the WebView included (its window error provider
// meets the same rethrown objects). Measured 225,483 bytes raw (220.2 KiB) / 74.6 KiB gzip against 224,710 raw; the review
// rounds (the upgrade filtering a detached candidate, adopting it field by field with per-write revert, the re-entrancy
// guard and the non-enumerable fields) took it to 226,630 raw / 76,830 gzip, 30 bytes over the old 75 KiB gzip budget.
// Raised again, on purpose (2026-12-09), to 233 KiB raw and 80 KiB gzip for part 3 of the stackless follow-up (#345): the grouping
// and attribution core every runtime's client carries (the SDK wrapper / patch frame registries shared through `globalThis`, the
// never-empty summary and class labels, the grouping-stable trace file, the engine-location frame) is in the WebView too. Measured
// 236,959 bytes raw (231.4 KiB) / 78.7 KiB gzip. Part 4 (#346) replaces this measure with the shipped tsup artifact and its own budget.
// The artifact size stays logged by the test below.
const GZIP_BUDGET = 80 * KB;
const RAW_BUDGET = 233 * KB;

const IIFE_ENTRY = fileURLToPath(new URL('../../webview/src/iife.ts', import.meta.url));

describe('@bugsee/webview injectable IIFE bundle guard', () => {
  it('bundles self-contained, node-free, and within the size budget', async () => {
    const bundle = await bundleEdgeEntry(IIFE_ENTRY, 'iife', 'BugseeWebView');

    // Self-contained AND node-free in one property: the artifact is a single string injected into a WebView
    // that has no module loader and no node builtins, so ANY surviving import of any kind — a workspace
    // package left external, a `node:*` builtin, a bare dependency — means it cannot run. The metafile lists
    // exactly those and nothing else, so this asserts the real property rather than a proxy for it.
    expect(bundle.externalImports).toEqual([]);

    console.info(
      `[webview iife] ${(bundle.bytes / KB).toFixed(1)} KB raw / ${(bundle.gzipBytes / KB).toFixed(1)} KB gzip`,
    );
    expect(bundle.bytes).toBeLessThan(RAW_BUDGET);
    expect(bundle.gzipBytes).toBeLessThan(GZIP_BUDGET);
  });

  it('does not bundle @bugsee/electron at all (the Electron trace tables live there, not in the WebView bundle)', async () => {
    const { inputs } = await bundleEdgeEntry(IIFE_ENTRY, 'iife', 'BugseeWebView');
    expect(inputs.length).toBeGreaterThan(50); // the metafile really lists the bundled sources
    expect(
      inputs.filter((f) => /(^|\/)electron\/src\//.test(f) || f.includes('@bugsee/electron')),
    ).toEqual([]);
  });

  it('evaluates in a fresh isolate and exposes BugseeWebView.launch (loadable artifact)', async () => {
    const { code } = await bundleEdgeEntry(IIFE_ENTRY, 'iife', 'BugseeWebView');
    // A minimal browser-ish sandbox: the SDK is runtime-portable (reaches globals lazily via globalThis casts),
    // so module-init only needs console + a self-referential globalThis. Booting launch() against a mock native
    // receiver is slice 7; here we only prove the bundle LOADS and publishes its global API.
    const sandbox: Record<string, unknown> = { console };
    sandbox.globalThis = sandbox;
    createContext(sandbox);
    runInContext(code, sandbox);

    const api = sandbox.BugseeWebView as { launch?: unknown; VERSION?: unknown };
    expect(typeof api.launch).toBe('function');
    expect(typeof api.VERSION).toBe('string');
  });
});
