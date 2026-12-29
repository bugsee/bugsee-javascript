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
//
// The SIZE is measured on the SHIPPED artifact (round 15): `dist/bugsee-webview.iife.js` as the package's own tsup config builds it
// (the IIFE target of `packages/webview/tsup.config.ts`, run through tsup's API into a temporary directory). The independent esbuild
// re-bundle above came out about 2.3 KB smaller than what ships (tsup's own transforms), so the budget held a file nobody ships: the
// shipped one was already over it. The self-containment and loadability checks run on the shipped artifact too; the re-bundle is kept
// only for its source inputs (the Electron exclusion).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
// Raised again, on purpose (2026-12-05), to 225 KiB raw and 77 KiB gzip: the stackless follow-up puts more shared core into every
// runtime's client, the WebView's included: flood control of detected reports (`detected-report-limiter`, its option and its
// diagnostics), the never-empty summary / class labels (`errorName` / `errorSummary`, nsresult) and the grouping-stable trace file.
// A page inside a WebView floods exactly like any other, so the limiter is kept. The bundle measured 228,725 bytes raw (223.4 KiB) /
// 75.7 KiB gzip against 224,710 / 74.3 KiB when that budget was set; by the end of that round (the engine-error gate, the extension and
// SDK-frame rules) a review measured 224.8 KiB raw / 76.2 KiB gzip: 0.2 KiB of raw headroom.
// Raised again, on purpose (2026-12-05), to 230 KiB raw and 78 KiB gzip: the follow-up's review round adds the cause chain to the
// flood-control signature, the exempt-report note and its release, the sink's drop answer, the class-only naming of non-Error objects
// and the Vite / webpack SDK file forms, all shared core. Measured 231,074 bytes raw (225.7 KiB) / 78,362 bytes gzip (76.5 KiB): the
// new budgets leave 4.4 KiB raw and 1.5 KiB gzip of headroom, enough for a fix, not for a new feature.
// Raised again, on purpose (2026-12-05), to 235 KiB raw and 81 KiB gzip: rounds 4 to 6 of the follow-up add the wrapper and patch
// probes (`markSdkWrapper` / `markSdkPatch`, their placement and repeat key), the display-only context beside an error, flood
// accounting on every path (carried notes, the off gate), the `before` result check and the `globalThis`-keyed core registries (the
// webview IIFE is itself a copy of core, so it must share them), all shared core; and main's sendBeacon mechanism change (#323).
// Measured on main + the follow-up: 236,504 bytes raw (231.0 KiB) / 78.6 KiB gzip.
// Raised again, on purpose, to 237 KiB raw (gzip stays 81 KiB), approved by the owner on 2026-12-06: round 12 of the follow-up adds
// the fail-open `before` repair (`snapshotRequest` / `repairRequest`), the configured default severities and the one-diagnostic
// assembly with its retry dedupe, all shared core. Measured 239,789 bytes raw (234.2 KiB) at the end of round 11; 241,466 bytes raw
// (235.8 KiB) / 80.5 KiB gzip after round 12.
// Raised again, on purpose (2026-12-06, under the owner's standing decision to raise it), to 239 KiB raw and 82 KiB gzip: round 13
// replaces that repair with `neutralizeRequest` / `requestSkeleton` (a broken `before` result is sent from what the handler
// produced, never restored: a privacy fix) and has assembly leave out a content field of the wrong type, all shared core. The three
// measurements so far: 239,789 bytes raw (234.2 KiB) after round 11 -> 241,466 (235.8 KiB) / 80.5 KiB gzip after round 12 (the
// repair, default severities, one-diagnostic assembly) -> 242,920 (237.2 KiB) / 81.0 KiB gzip after round 13 (neutralisation and
// assembly coercion). About 1 KiB of headroom on each, no more.
// Raised again, on purpose (2026-12-06, owner decision), to 245 KiB raw and 84.5 KiB gzip. The four measurements: 241,466 bytes raw
// (235.8 KiB) after round 12 -> 242,920 (237.2 KiB) after round 13 -> 242,920 (237.2 KiB) at the start of round 14 -> 249,734
// (243.9 KiB) after round 14's fixes: the new `crash-wire.ts` (+3.3 KB: the serialisable, worker-shaped crash.json and the
// content-stripped crash) and growth in `reporting.ts` (+0.9 KB: the crash check, deep detach), `attachments.ts` (+0.9 KB: the
// tolerant marker encoding), `client.ts` (+0.6 KB: the email before `before`, the `after` neutralisation, the marker
// retire), `stack.ts` (+0.5 KB: the description scrub), the assembler (+0.3 KB: the trigger enum) and protocol (+0.1 KB). The
// owner set 244 KiB for that; the report-attributes fix the owner asked for in the same round (`report.attributes` written into
// the manifest, sanitised) adds 0.5 KB more: 250,215 bytes raw (244.4 KiB) / 83.4 KiB gzip, so 245 KiB. The WebView carries
// assembly code it never runs (it forwards reports to the native host); making `client.ts` take the assembler from its caller
// is the known way to win about 4-5 KB back (a follow-up option, not done).
// Main, in parallel (2026-12-05, PR #324): raised there, on purpose, to 222 KiB raw and 76 KiB gzip for one thrown object is one
// report: the shared-core instance dedup across logException and the detectors, its propagation window and the crash upgrade of a
// still-unread logException report, in every runtime, the WebView included (its window error provider meets the same rethrown
// objects). Measured there 225,483 bytes raw (220.2 KiB) / 74.6 KiB gzip against 224,710 raw; its review rounds (the upgrade filtering a
// detached candidate, adopting it field by field with per-write revert, the re-entrancy guard and the non-enumerable fields) took it
// to 226,630 raw / 76,830 gzip: about +1.9 KB raw / +0.7 KB gzip on that base.
// Raised again, on purpose (2026-12-06), to 247 KiB raw and 85 KiB gzip when main (#324, #325) was merged into the follow-up: the
// merge carries #324's dedup and crash upgrade on top of round 14, plus the reconciliation (the upgrade's email rule, the shared marker
// rewrite with its retire, `forget` for a claim that ends in no report). Measured 252,185 bytes raw (246.3 KiB) / 84.1 KiB gzip against
// 250,215 (244.4 KiB) / 83.4 KiB before the merge: +1.9 KB raw, matching #324's own growth. Reported to the coordinator.
// Raised again, on purpose, to 253 KiB raw and 87 KiB gzip, approved by the owner on 2026-12-07, and now measured on the SHIPPED tsup
// artifact (round 15, finding 7; see the header). Round 15's fixes (bounded crash and JSON walks, the type-gated veto, the settled
// email, the eval-origin / decorated-header / debugId scrub, the one-task hold of a logged report) took the shipped file to 257,891
// bytes raw (251.8 KiB) / 87,637 bytes gzip (85.6 KiB); the esbuild re-bundle the old budget measured was about 2.3 KB smaller. About
// 1 KiB of headroom on raw, about 1.4 KiB on gzip. Round 16 took it to 258,629 raw / 87,877 gzip (443 B of raw headroom left).
// Raised again, on purpose, to 256 KiB raw and 88 KiB gzip, approved by the owner on 2026-12-07 (round 17). Measured on the shipped
// artifact, commit by commit, from 258,629 raw / 87,877 gzip:
// - item 1, a minimal crash for one a handler left unusable: +119 raw / +40 gzip;
// - item 2, the stripped-Error call site: +163 / +29;
// - items 3, 4 and 8, each report list read once into a bounded snapshot (`list-snapshot.ts`, `settleLists`), fail-soft drops told
//   once, and the claim-keyed dedup writes: +2,347 / +1,020;
// - item 5, the marker journal: 0 (browser-utils is not in the WebView).
// Now 261,258 bytes raw (255.1 KiB) / 88,966 bytes gzip (86.9 KiB): about 0.9 KiB of headroom on raw, 1.1 KiB on gzip.
// Raised again, on purpose, to 260 KiB raw and 90 KiB gzip under the owner's standing approval (2026-12-07, round 18). Measured on the
// shipped artifact from 261,258 raw / 88,966 gzip:
// - items 1, 2, 4, 5, 6 and 13: +3,041 raw / +1,074 gzip. These are the hostile-value hardening (non-throwing predicates, the
//   guarded single read of the request, bounded snapshots in the change signature and the crash upgrade), options read once with
//   the claim released on failure, realm-wide claims, and `setAttribute` / manifest attribute checks;
// - item 3, the minimal crash's constant marker frame: +82 / +29;
// - items 7 and 8, the journal: 0 (browser-utils is not in the WebView).
// Now 264,381 bytes raw (258.2 KiB) / 90,069 bytes gzip (88.0 KiB): about 1.8 KiB of headroom on raw, 2.0 KiB on gzip.
// Raised again, on purpose, to 264 KiB raw and 91 KiB gzip under the owner's standing approval (2026-12-07, round 19). Measured on
// the shipped artifact, commit by commit, from 264,381 raw / 90,069 gzip:
// - item 2, report attachment data and names checked once, an unreadable source type told once: +791 raw / +346 gzip;
// - items 4, 7, 8, 9 and 10, every public Client method failing soft (argument checks, guarded report-handler hooks, filter
//   results checked) and the keys-throwing-Proxy-safe async detach: +2,668 / +724;
// - items 1, 3, 5 and 6, the journal, node / server adapters, and the web-adapter / webworker / vercel-edge / electron argument
//   guards: 0 (none of them is in the WebView).
// Now 267,840 bytes raw (261.6 KiB) / 91,139 bytes gzip (89.0 KiB): about 2.4 KiB of headroom on raw, 2.0 KiB on gzip.
// Raised again, on purpose, to 267 KiB raw and 92 KiB gzip under the owner's standing approval (2026-12-07, round 20). Measured on
// the shipped artifact from 267,840 raw / 91,139 gzip:
// - items 1, 2, 9, 10 and 13, attachment bytes read through the intrinsic getters and copied once, strings bounded on UTF-8 bytes,
//   request.json free text bounded: +1,179 / +509;
// - items 3 and 5 (and the item 14 sweep), the request context and every caller's options read once, guarded: +1,433 / +418;
// - items 6, 7 and 8, the journal and the departed-page transport: 0 (browser-utils is not in the WebView).
// Now 270,452 bytes raw (264.1 KiB) / 92,066 bytes gzip (89.9 KiB): about 2.9 KiB of headroom on raw, 2.1 KiB on gzip.
// Round 21, no raise: 271,440 raw / 92,414 gzip (+988 / +348; items 1 and 6 cost 0, the rest is the shared option and text bounds).
// Round 22, no raise: 272,532 raw (266.1 KiB) / 92,873 gzip (90.7 KiB), +1,092 / +459: the options reader binding only class
// methods and finding Object.prototype by identity, the guarded listeners, the bounded store attributes, `data` read once and the
// collision-safe retry dedupe key. The departed-page transport costs 0 (browser-utils is not in the WebView). About 0.9 KiB of
// headroom left on raw, 1.3 KiB on gzip. Linux WebKit was checked in Docker (Playwright 1.65.1 noble image, arm64): 8 of 8.
// Round 23, no raise: 272,534 / 92,874 (+2 / +1). Round 24, no raise: 272,740 raw (266.3 KiB) / 92,959 gzip (90.8 KiB), +206 / +85
// for the upload pipeline's unref'd back-offs and `hold()`. Round 25, no raise: 272,740 / 92,959 (0). About 0.65 KiB of headroom
// left on raw (273,408 allowed), 1.2 KiB on gzip (94,208 allowed).
// Raised again, on purpose, to 270 KiB raw (gzip stays 92 KiB) under the owner's standing approval (2026-12-09, the #345 / #346
// review fixes): 274,349 raw (267.9 KiB) / 93,404 gzip (91.2 KiB), +1,609 / +445 on round 25. The fetch probe that runs no decorator
// and probes the pass-through call (capture), resubmissions that share no nested value, the async `after` detached and told, the
// fatal exemption spent on send and the waiter's process hold (all shared core). About 2.1 KiB of headroom on raw, 0.8 KiB on gzip.
// The artifact size stays logged by the test below.
// Raised again, on purpose, to 94 KiB gzip (96,256 B): owner-approved 2026-12-10: covers #361, #362, #369, #366; trimming
// tracked in #354. Raw raised to 272 KiB for the code/key URL privacy hardening in the shared @bugsee/protocol tier (closed compound
// lists, header / Refresh scanning, the bounded nested scan, bracket segments) plus its replay / node-locals / span surfaces.
// Raised again, on purpose, gzip to 98 KiB (100,352 B) under the owner's standing approval for the Web API audit series (2026-12-21,
// #625): 285,632 B raw / 98,193 B gzip on main to 288,306 B raw / 99,172 B gzip (+2,674 / +979) with the extension-frame and
// `ignoreScriptUrls` filters: the report-path URL filter module, its two option definitions and the extension-scheme frame
// classification, all in the shared core client the WebView bundles. No structural fix: the filter runs in the client's report path.
// (2026-12-27, #843 after merging #858: measured 319,258 B raw / 110,771 B gzip full, 82,076 B raw / 29,795 B gzip frame; full gzip 109 to 110 KiB (112,640 B), full raw 313 to 314 KiB (321,536 B))
// (2026-12-27, #843 after merging #862: measured 322,046 B raw / 111,767 B gzip full, 84,696 B raw / 30,734 B gzip frame; full raw 314 to 317 KiB (324,608 B), full gzip 110 to 111 KiB (113,664 B))
// (2026-12-27, #847 after merging #843: measured 325,632 B raw / 113,161 B gzip full, 84,696 B raw / 30,734 B gzip frame; full raw to 320 KiB (327,680 B), full gzip to 112 KiB (114,688 B))
// (2026-12-27, #853 after merging #847: measured 329,133 B raw / 114,439 B gzip full, 88,143 B raw / 31,949 B gzip frame; full 324 KiB raw (331,776 B) / 113 KiB gzip (115,712 B), frame 88 KiB raw (90,112 B) / 33 KiB gzip (33,792 B))
// (2026-12-27, #866 maskSilentFrames merged with main 783d0f6aa / #853, measured) full 332,421 B raw / 115,553 B gzip, frame 91,181 B raw / 32,913 B gzip (main alone 329,133 / 114,439 and 88,143 / 31,949): full raw 324 to 327 KiB (334,848 B, 2,427 B of headroom), full gzip 113 to 114 KiB (116,736 B, 1,183 B), frame raw 88 to 91 KiB (93,184 B, 2,003 B), frame gzip 33 to 34 KiB (34,816 B, 1,903 B)
// (2026-12-28, built-ins replaced by a library before load) full 346,985 B raw / 121,357 B gzip to 348,321 / 121,907 (+1,336 / +550), frame 101,326 / 36,848 to 102,579 / 37,306
// (+1,253 / +458): the load-time checks of five `@bugsee/util` aliases and our own definitions. Full raw 340 to 342 KiB (350,208 B, 1,887 B of headroom), frame raw 100 to 102 KiB (104,448 B, 1,869 B).
// (2026-12-28, ONE change of limits for everything on its way: #959 (this: old libraries, unreadable bodies), #960 (JSON carried as text, about
// +2.1 KB raw / +0.85 gzip in each script), #962 (about +1.1 KB full, +0.2 frame), #964 and the second latch fix.) Measured with #959 on main
// 025886c82: full 357,751 B raw / 124,972 B gzip, frame 109,661 / 40,022. Limits: full 356 KiB raw (364,544 B), gzip 126 KiB (129,024 B); frame
// 112 KiB raw (114,688 B), gzip 42 KiB (43,008 B). When candidate 3 is built, these go down to what it measures plus 2 KiB.
const GZIP_BUDGET = 104 * KB; // (2026-12-29, #1044: see above RAW_BUDGET) // (2026-12-29, #1021 part A: see above RAW_BUDGET) // (2026-12-28, #959 and what follows: see above GZIP_BUDGET) // (2026-12-27, #913: see the dated entry above RAW_BUDGET) // (#863: see the dated entry above RAW_BUDGET) // LOWERED from 105 KiB to 94 (#730 size entry below), raised to 96 by the #730 C2 entry, to 97 by the #767 entry, to 98 by the #775 entry, to 99 by the #792 entry, to 100 by the #773 entry, to 101 by the #803 part 2 entry (2026-12-26), to 106 by the #831 entry (2026-12-26), to 109 by the #838/#840 merge-with-#831 entry (2026-12-26) // (2026-12-27, #859 merged with main 4b26683d9 / #867, measured on the merge) full 334,114 B raw / 116,247 B gzip, frame 91,747 B raw / 33,184 B gzip (main alone 332,421 / 115,553 and 91,181 / 32,913: +1,693 / +694 and +566 / +271); headroom per policy: full raw 327 to 328 KiB (335,872 B, 1,758 B), full gzip 114 to 115 KiB (117,760 B, 1,513 B), frame raw 91 to 92 KiB (94,208 B, 2,461 B), frame gzip stays 34 KiB (34,816 B, 1,632 B)
// Raw raised again to 276 KiB (282,624 B), owner-approved 2026-12-11, for #337 (the attribute decision registry and the shared
// e-mail rule in core / protocol): 278,293 B on main (after #366) to 280,014 B with it (272 KiB
// was 278,528 B). Gzip raised 94 KiB (96,256 B) to 96 KiB (98,304 B), owner-approved 2026-12-11: this PR measures 96,390 B.
// Raised again, on purpose, to 278 KiB raw (284,672 B) / gzip unchanged (96 KiB) under the owner's standing approval for the Web API
// audit series (2026-12-21, #501): 282,365 B raw / 97,161 B gzip on main (after #513 / #541) to 283,480 B raw / 97,513 B gzip with the
// bfcache restore + discarded-tab events (+1,115 / +352): the `pageshow` stage of the shared ApplicationTracker, the
// `notRestoredReasons` allow-list sanitizer, and the guarded navigation-entry / `wasDiscarded` reads in the browser system-events
// source, all of which the WebView launch bundles. 277 KiB would leave 168 B, so 278 KiB (1.1 KiB headroom) keeps a parallel
// audit PR from tripping it; no structural fix exists (the code is the feature, not browser-only tooling).
// Raised again, on purpose, to 279 KiB raw (285,696 B) / gzip unchanged (96 KiB) under the owner's standing approval for the Web API
// audit series (2026-12-21, #519): 284,372 B raw on main (after #584 / #586) to 284,820 B with the scheduler seam (+448 raw; gzip 97,752 -> 97,928 B, +176, 376 B under the 96 KiB limit): the two
// optional `Scheduler` members' use in core (the deferred, queue-once, generation-checked capture tick and the time-sliced read loop
// of the streaming assembler with its failure-proof `yieldOf`). The browser scheduler itself is in @bugsee/browser, not the WebView.
// Raw raised again to 283 KiB (289,792 B) for the same #625 growth (see the gzip entry above); 288,306 B measured, 1,486 B headroom
// (gzip: 1,180 B under 98 KiB).
// Raised again, on purpose, to 285 KiB raw (291,840 B), gzip unchanged (98 KiB), under the owner's standing approval for this
// series (2026-12-23, #629): the framework error-hook classification adds the `unhandled` report option, the rejection handled
// rule and the eight framework mechanism names to the shared core / protocol the WebView bundles. 289,981 B raw / 99,847 B gzip
// measured on the PR (the previous 283 KiB limit was 289,792 B); 1,859 B raw and 505 B gzip headroom.
// Raised again, on purpose, to 286 KiB raw (292,864 B) / 99 KiB gzip (101,376 B) under the owner's standing approval for the Web API
// audit series (2026-12-23, #654): 290,589 B raw / 100,082 B gzip on main (after #670) to 292,407 B raw / 100,798 B gzip with the `data:`
// frame redaction (+1,818 / +716; 457 B of headroom on raw, 578 B on gzip; 286 KiB is the smallest raw step that fits, and
// 98 KiB gzip (100,352 B) no longer fits): the eval-origin redaction pass, the multi-line (Bun) `data:` frame
// handling, the `data:` file and `fn@data:` separator checks and the debug-id join skip in the shared crash-frame scrubber
// (`core/stack.ts`, `core/debug-id.ts`) that the WebView bundles. No structural fix: it is the report-path frame scrubber, not
// browser-only code.
// Raised again, on purpose, to 287 KiB raw (293,888 B) / gzip unchanged (99 KiB, 101,376 B) under the owner's standing approval for the
// Web API audit series (2026-12-21, #681): the fail-closed `data:` span end (`dataSpans`, the body-follows / any-mime open rule) in the
// shared crash-frame scrubber (`core/stack.ts`) that the WebView bundles takes the shipped artifact to 293,154 B raw / 101,116 B gzip
// (the previous 286 KiB raw limit was 292,864 B; main was under it); 734 B of raw headroom, 260 B on gzip. No structural fix: it is
// the report-path frame scrubber, not browser-only code.
// Raised again, on purpose, to 288 KiB raw (294,912 B) / 100 KiB gzip (102,400 B) under the owner's standing approval for the Web API
// audit series (2026-12-21, #688): 293,288 B raw / 101,184 B gzip on main to 294,066 B raw / 101,498 B gzip (+778 / +314; the previous
// 287 KiB raw limit was 293,888 B and 99 KiB gzip 101,376 B, both exceeded by the merge result); 846 B of headroom on raw, 902 B on
// gzip. The growth is the scrub-before-cut fix in the shared report path the WebView bundles: `scrubStackTextBounded` (the fail-closed
// input bound, opener / split-line rules), `withoutPartialRedaction`, and the scrub-first `clip` of thrown-value descriptions
// (`core/stack.ts`, `core/crash.ts`). No structural fix: it is report-path scrubbing, not browser-only code.
// Raised again, on purpose, to 290 KiB raw (296,960 B) / 101 KiB gzip (103,424 B) under the owner's standing approval for the Web API audit
// series (2026-12-24, #707): 294,492 B raw / 101,647 B gzip on main (after #706) to 296,398 B raw / 102,339 B gzip (+1,906 / +692; the previous
// limits were 294,912 B raw and 102,400 B gzip; 562 B of raw headroom, 1,085 B on gzip; 289 KiB raw, 295,936 B, does not fit, and 100 KiB gzip
// would leave 61 B). The growth is the console capture's stack-shaped gate (`capture/stack-shaped.ts`: the anchor search and frame-line shape
// rules, which keep ordinary log text away from the scrubber) and the nested scrub (`scrubNested`, the `mapValue` hook of `jsonSafeStringify`) in
// the console interceptor the WebView bundles. No structural fix: the console interceptor is shared by every runtime, not browser-only code.
// Raised again, on purpose, to 294 KiB raw (301,056 B) / 102 KiB gzip (104,448 B) under the owner's standing approval for the Web API audit
// series (2026-12-24, #729): 296,772 B raw / 102,486 B gzip on main to 300,783 B raw / 104,063 B gzip (+4,011 / +1,577; the previous limits
// were 296,960 B raw and 103,424 B gzip, both exceeded; 273 B of raw headroom, 385 B on gzip). The growth is the masking parity code in
// `@bugsee/webview` itself: the `attachShadow` observer and shadow-root registry (`shadow-roots.ts`), the per-root mutation observation
// and open-root discovery, the change-gated freshness sampler (ResizeObserver, `document.fonts`, CSS motion, the no-ResizeObserver
// backstop) and the secure-field `focused` flag. No structural fix: it is the in-WebView mask source, which has no other home.
// Raised again, on purpose, to 295 KiB raw (302,080 B), gzip unchanged (102 KiB, 104,448 B), under the owner's standing approval for the Web API
// audit series (2026-12-24, #729 review round on the PR): 300,783 B raw / 104,063 B gzip to 301,251 B raw / 104,216 B gzip (+468 / +153; the
// 294 KiB raw limit was 301,056 B; 829 B of raw headroom, 232 B on gzip). The growth is review-driven masking code in `@bugsee/webview`: observing
// roots whose host is not in the page yet, scroll inside a shadow tree, the open-root rescan of tracked roots, the change gate on the mutation
// path and the bubble baseline reset. No structural fix: it is the in-WebView mask source.
// Final measured head of #729: 301,341 B raw / 104,237 B gzip (739 B raw / 211 B gzip headroom). The 295 KiB raw (and 102 KiB gzip) limit is
// owner-approved 2026-12-24, beyond the 4 KiB standing raise (#727 merges after and needs its own combined raise, about 299 / 104 KiB, already approved).
// LOWERED, on purpose (2026-12-24, #730 size): the injectable bundle no longer carries the shared-core modules it never reaches (the zip
// assemblers and fflate, the chunk capture store behind the default stores, bundle recovery: three modules swapped for loud stubs in the
// IIFE build only, `packages/webview/build/lean-core-plugin.ts`; the shipped-boot e2e proves none is ever reached). Measured on the shipped
// artifact, same code on main (after #727, the base of this change): 307,980 B raw / 107,073 B gzip to 277,025 B raw / 94,734 B gzip (-30,955 / -12,339). The limits
// follow it down from the #711 raise (301 KiB raw / 105 KiB gzip): to 272 KiB raw (278,528 B; 1,503 B of headroom) and 94 KiB gzip (96,256 B; 1,522 B of
// headroom). Re-measured 2026-12-24 after rebasing onto #727 (its console-capture growth of about +6.6 KB raw stays; only the unused core went). The headroom is deliberately small: freed space is not spendable by the next feature without a measured, dated raise here.
// Engine floor (#730 PR B, 2026-12-25), measured on the shipped artifact after rebasing onto main (#741, #743, #745): 277,477 B raw / 94,891 B
// gzip (the lookbehind-free rules cost +246 / +107 on the PR's own base; the esbuild target itself costs 0 B). The limits do not move: 1,051 B raw /
// 1,365 B gzip of headroom remain.
// The sub-frame script (below) has its own, much smaller budget.
// Raised again, on purpose, to 273 KiB raw (279,552 B), gzip unchanged (94 KiB, 96,256 B), under the owner's standing approval for the Web API audit
// series (2026-12-25, #734, measured after rebasing onto #735 / #741 / #743 / #745): 277,025 B raw / 94,734 B gzip at the #735 measure to 278,780 B raw /
// 95,534 B gzip with this change (the 272 KiB raw limit, 278,528 B, exceeded by 252 B). 772 B of raw headroom, 722 B on gzip. Re-measured after rebasing onto #748 / #751: 279,295 B raw / 95,751 B gzip, 257 B of raw headroom, 505 B on gzip (main's own growth; limits unchanged). The growth is the serializer's
// size / depth / string bounds in `@bugsee/util` `jsonSafeStringify` (`boundWidth`, the wrapper brand checks, the depth, object-count and string-length
// tracking) that the console interceptor bundles. No structural fix: shared by every runtime.
// Raised again, on purpose, to 275 KiB raw (281,600 B), gzip unchanged (94 KiB, 96,256 B: 18 B of headroom left), under the owner's standing approval for the Web API audit series (2026-12-25,
// #756, measured on the shipped artifact after rebasing onto #752 / #754): origin/main was already at 280,402 B raw / 96,120 B gzip (850 B over the 273 KiB raw limit,
// from #752 and #754, whose own e2e runs did not complete), and this change adds +203 B raw / +118 B gzip: 280,605 B raw / 96,238 B gzip. The growth is real feature
// code in the shared `scrubTokens` (the url userinfo and nested-url rules of `stack-reflow.ts`, every runtime), no structural alternative: the console interceptor bundles it.
// Raised again, on purpose, to 278 KiB raw (284,672 B) and 96 KiB gzip (98,304 B) for #730 PR C2 (runtime capture control, 2026-12-25), measured with this
// test on the shipped artifact after rebasing onto #760 (main's own limit there: 275 KiB raw, 94 KiB gzip). The feature adds about +3 KB raw / +1.0 KB gzip
// on top of main (this PR measures 283,584 B raw / 97,126 B gzip): `@bugsee/webview` `capture-switches.ts` (the control values, the provider /
// detection-provider gates, the relay source, the failed-stop retry and the detector report-sink guard) and the network umbrella's per-leaf switch in
// `@bugsee/capture`. 1,088 B of raw headroom, 1,178 B on gzip (the 275 KiB raw / 94 KiB gzip limits no longer fit). No structural fix: the gates are the
// feature, and every one of them is reached from the WebView launch.
// Raised again, on purpose, to 279 KiB raw (285,696 B), gzip unchanged (96 KiB), under the owner's standing approval for the Web API audit series (2026-12-25, #759,
// measured on the shipped artifact after rebasing onto #758): 283,584 B raw / 97,126 B gzip on main to 285,246 B raw / 97,730 B gzip with this change (+1,662 / +604; the
// 278 KiB raw limit, 284,672 B, exceeded by 574 B); 450 B of raw headroom, 574 B on gzip. The growth is real feature code in the shared `scrubTokens` (the nested-url
// rules, the bracketed host and the data: pre-pass of `stack-reflow.ts`, every runtime) and the `file:` / `webpack:` password rule of the shared `scrubFramePath`; no
// structural alternative: the console interceptor bundles them.
// Raised again, on purpose, to 280 KiB raw (286,720 B), gzip unchanged (96 KiB), under the owner's standing approval for the Web API audit series (2026-12-25, #762,
// measured on the shipped artifact after rebasing onto #771): 285,532 B raw / 97,815 B gzip on main (164 B under the 279 KiB limit) to 286,051 B raw / 97,997 B gzip with
// this change (+519 / +182; 355 B over the old raw limit); 669 B of raw headroom, 307 B on gzip. The growth is real feature code: the generation-tagged detector sink, the
// shut aggregator of `gateCaptureProvider` and the rollback report in `capture-switches.ts`, and the reentrancy-safe per-leaf slots of the network umbrella; no structural alternative.
// Raised again, on purpose, to 282 KiB raw (288,768 B) and to 97 KiB gzip (99,328 B), under the owner's standing approval for the Web API audit series (2026-12-25, #755,
// measured on the shipped artifact after rebasing onto #765): 287,602 B raw / 98,556 B gzip with this change on main at 5752fa9d6 (the 280 KiB raw limit, 286,720 B, exceeded by 882 B, the
// 96 KiB gzip limit, 98,304 B, by 252 B); 1,166 B of raw headroom, 772 B on gzip; +2 KiB raw and +1 KiB gzip for this PR in all. The growth is real feature code in the shared `scrubTokens` (the
// file: / webpack: pre-pass, the nested-authority skip of the url segment, the extra slashes, the path-token split, the glued-userinfo name, the data:// extent) and the `file:` / `webpack:`
// password seam of `scrubFramePath`; no structural alternative: the console interceptor bundles them. Re-measured after rebasing onto #776 (1bddd8e67): 288,064 B raw / 98,745 B gzip (704 B / 583 B of headroom, no further raise).
// Raised again, on purpose, to 283 KiB raw (289,792 B), gzip unchanged (97 KiB, 99,328 B), under the owner's standing approval for the Web API audit series (2026-12-25, #767,
// the raise #768 shares; measured on the shipped artifact after rebasing onto #769, 1e27d94f4): 288,064 B raw / 98,745 B gzip on main to 288,912 B raw / 99,040 B gzip with
// #767 (+848 / +295; the 282 KiB raw limit, 288,768 B, exceeded by 144 B). The growth is real feature code in the shared composer (`obscuring-composer.ts`: the per-child and
// total area caps, the collapse-to-iframe-rect pass, the focus-preserving fallbacks and the non-finite bound), which both the full bundle and the sub-frame script run. No
// structural alternative: the caps are the feature. Headroom left for #768's frame resolution: 880 B raw, 288 B gzip.
// Raised again, on purpose, gzip to 98 KiB (100,352 B), raw unchanged (283 KiB, 289,792 B), under the owner's standing approval for the Web API audit series (2026-12-25, #775,
// measured on the shipped artifact on main at 9a81b3ee8, the #768 merge): 289,397 B raw / 99,247 B gzip on main to 289,702 B raw / 99,397 B gzip with #775 (+305 / +150; the 97 KiB gzip
// limit, 99,328 B, exceeded by 69 B). Real feature code in the shared composer: the stored-focus rule behind every whole-frame fail-closed answer, the focused whole-frame constant and
// the once-per-episode failure report. 955 B of gzip headroom (and 90 B of raw) left; #783 (border and padding offset) shares what is left.
// Raised again, on purpose, to 285 KiB raw (291,840 B), gzip unchanged (98 KiB, 100,352 B), under the owner's standing approval for the Web API audit series (2026-12-25, #770, measured
// on the shipped artifact after rebasing onto #786, 349012702): 289,762 B raw / 99,446 B gzip on main (90 B of raw headroom under 283 KiB) to 290,805 B raw / 99,816 B gzip with this change
// (+1,043 / +370; the 283 KiB raw limit, 289,792 B, exceeded by 1,013 B); 1,035 B of raw headroom, 536 B on gzip. The growth is real feature code: the show-password latch moved out of
// `@bugsee/webview` into the shared `@bugsee/core` sensitive-input helper (the shared WeakSet, the `.bugsee-show` release with its fail-closed read, the type-flip record check) so replay and
// the browser input / breadcrumb sources use the SAME latch, plus `@bugsee/browser`'s new `sensitive-latch-watch.ts` (the full IIFE bundles the browser input and breadcrumb sources; the
// frame script does not). No structural alternative: the WebView needs the latch, and one definition is the rule.
// Raised again, on purpose, raw to 287 KiB (293,888 B) and gzip to 99 KiB (101,376 B), under the owner's standing approval for the Web API audit series (2026-12-25, #792, measured on the shipped
// artifact on main at 7ed479f06, the #794 merge): 291,666 B raw / 100,208 B gzip on main to 292,990 B raw / 100,808 B gzip with this change (+1,324 / +600; the 285 KiB raw limit, 291,840 B,
// exceeded by 1,058 B, and the 98 KiB gzip limit, 100,352 B, by 430 B). Real feature code in the shared composer: `isTransformed` (the bounding size against the untransformed offset size, and the
// computed `transform` / `rotate` / `scale` / `offset-path` read on the frame and every ancestor through slots and shadow hosts, an SVG ancestor, a closed-root light child and an over-deep chain
// failing closed), the whole-frame collapse of a scaled, zoomed, turned or mirrored frame, and its term in the layout signature. 898 B of raw headroom, 568 B of gzip left.
// Raised again (2026-12-25, #773): 292,990 B raw / 100,808 B gzip on main to 294,737 B / 101,480 B at the final head (+1,747 / +672); the 287 KiB raw limit, 293,888 B, exceeded by 849 B (gzip is 12 B under its 99 KiB limit, so it is raised to 100 KiB, 102,400 B). The new `latchSensitiveReplacements` in `@bugsee/core` (a secret field removed in a mutation batch hands its latch to the input that replaces it) and its `childList` wiring in the obscuring source.
// Raw to 289 KiB (295,936 B): 1,199 B of headroom. Includes the cross-batch memory of a swap (an animated swap lands in two batches) and the whole-subtree latch.
// Raised to 292 KiB (299,008 B) (2026-12-26, #803 part 2, measured on the shipped script): 295,574 B on the part-1 head to 297,359 B (+1,785): the matcher with no cache (ancestry walk, fresh reads on every call while a loss is live, 256-holder cap with a holds re-check, quiet-period sweep, bound clock). 1,649 B of headroom. Gzip 101,782 B to 102,367 B, over the old 100 KiB: raised to 101 KiB (103,424 B, 1,057 B of headroom).
// Raised again (2026-12-26, #803 item 3): 299,067 B raw / 102,966 B gzip at the final head against 298,229 / 102,366 on main (+838 / +600): the same latch helper. Raw 292 to 293 KiB (300,032 B, 965 B of headroom); gzip stays at 101 KiB (103,424 B, 458 B of headroom).
// (2026-12-26, #803 item 3, final head) 300,403 B raw / 103,432 B gzip against 299,067 / 102,966 at the previous measure (main 298,229 / 102,366 before this change): raw 293 to 294 KiB (301,056 B, 653 B of headroom), gzip 101 to 102 KiB (104,448 B, 1,016 B of headroom).
// Raised again, on purpose, raw to 295 KiB (302,080 B) under the owner's standing approval for the Web API audit series (2026-12-21, #848, measured on the shipped artifact, branch rebased on origin/main 180ca58ab):
// 300,697 B raw / 103,497 B gzip on main to 301,113 B / 103,635 B (+416 / +138; the 294 KiB raw limit, 301,056 B, exceeded by 57 B; gzip stays under its 102 KiB limit). Real feature code in the obscuring
// source: the head-only batch classification that coalesces `<head>` churn onto the sampler, and `followRoots`, which lets go of a replaced / removed `<html>` / `<body>` in the ResizeObserver and takes the new one.
// 967 B of raw headroom. The sub-frame script carries the same obscuring source: 68,210 B raw / 24,390 B gzip on main to 68,617 B / 24,501 B (+407 / +111), still under its budgets (68 KiB raw, 24 KiB gzip),
// but only 75 B of gzip headroom is left there: the next change to that script will need a raise. No structural alternative: the logic is the masking source itself.
// Raised to 296 KiB raw (303,104 B) (2026-12-26, #838, measured on the shipped script, rebased on origin/main cb5d66022): 300,403 B raw / 103,432 B gzip on main to 302,233 B / 104,235 B (+1,830 / +803; the 294 KiB raw limit, 301,056 B, exceeded by 1,177 B; gzip stays under its 102 KiB limit, 104,448 B, by 213 B). Real feature code: the session-tagged held-rows ring (`pending-ring.ts`), the late-attach retry timer, the age drop at flush, the session/transport ownership and the guarded clock. 871 B of raw headroom.
// Re-measured (2026-12-26, #838, rebased on origin/main after #837 aec566050, ring review fixes included): 302,956 B raw / 104,445 B gzip, inside 296 KiB raw (303,104 B) and 102 KiB gzip (104,448 B, 3 B of headroom).
// Raised (2026-12-26, headroom for the switch-beta PRs landing together; owner's no-strict-cap rule): measured 302,956 B raw / 104,445 B gzip (#838 on main after #837) -> raw 298 KiB (305,152 B, +2,196 B), gzip 103 KiB (105,472 B, +1,027 B), so each merge does not force a re-measure cycle. The frame-vs-top 1/4 ratio guard compares measured sizes, not budgets, and is untouched.
// (2026-12-26, #803 item 8) 301,142 B raw / 103,712 B gzip against 300,403 / 103,432 on main (+739 / +280): the ancestor walk (platform getters bound at load, fail closed) and the platform-first input read. Raw 294 to 295 KiB (302,080 B, 938 B of headroom); gzip stays at 102 KiB (104,448 B, 736 B of headroom). Owner decision 2026-12: no strict WebView cap, minification stays on.
// (2026-12-26, #803 item 8, switch-beta budget policy: measured + about 2 KiB raw / 1 KiB gzip so the PRs landing together need no re-measure each) measured 301,648 B raw / 103,813 B gzip after merging main aec566050: raw 295 to 297 KiB (304,128 B, 2,480 B of headroom), gzip 102 to 103 KiB (105,472 B, 1,659 B of headroom).
// Raised to 300 KiB (307,200 B) (2026-12-26, #831, measured on the shipped script; the owner set no strict cap): 297,359 B on main (the #803 part 2 entry) to 304,955 B raw / 105,580 B gzip with sub-resource
// rows (+7,596 raw; the 292 KiB limit, 299,008 B, exceeded by 5,947 B, and the 101 KiB gzip limit, 103,424 B, by 2,156 B). Real feature code: the Resource Timing source (observer, claim tables for the SDK's own
// transports and failed loads, the token bucket and caps, the row builder with the 17 timing keys), its install helper, and the synchronous pure-JS SHA-256 behind the bridge-only `custom.urlKey` (no
// `crypto.subtle` on http pages). 2,245 B of raw headroom, 2,964 B of gzip.
// Raised to 302 KiB (309,248 B) (2026-12-26, #831 review fixes, measured on the shipped script): 304,955 B to 307,249 B raw (+2,294) from the pair-integrity and failure-claim fixes, the wall-clock anchor for stored rows and the bounded detector hold. 1,999 B of headroom; gzip stays under 106 KiB.
// Re-measured after merging main (#803 item 3, 300,403 B raw / 103,432 B gzip) with #831: 310,545 B raw, 304 KiB (311,296 B) leaves 751 B of headroom.
// (2026-12-26, #831, after merging main 59af416f1 with #803 item 8 / #846): 312,789 B raw / 108,347 B gzip measured; raw 306 to 308 KiB (315,392 B, 2,603 B of headroom), gzip stays at 107 KiB (109,568 B, 1,221 B of headroom). Sub-frame 78,143 B / 28,545 B: within its limits (1,729 B / 1,151 B of headroom).
// (2026-12-26, #848, switch-beta policy: measured + ~2 KiB raw / ~1 KiB gzip, merged with origin/main c4f4f813e + #852) main 313,899 B raw / 108,698 B gzip to 314,586 B / 108,941 B with the head-only
// batch coalescing, the input-aware classification and root following (+687 / +243; real feature code in the obscuring source). Full bundle: raw 308 to 310 KiB (317,440 B, 2,854 B of headroom), gzip 107 to 108 KiB
// (110,592 B, 1,651 B of headroom); sub-frame 79,208 B raw / 28,846 B gzip on main to 79,888 B / 29,071 B (+680 / +225; the 78 KiB raw limit, 79,872 B, exceeded by 16 B): raw 78 to 80.5 KiB (82,432 B, 2,544 B of
// headroom), gzip 29 to 30 KiB (30,720 B, 1,649 B of headroom).
// Re-measured after merging #834 (#831) into #838 (2026-12-26, headroom for the switch-beta PRs landing together): main alone 312,789 B raw / 108,347 B gzip; with the held-rows ring 316,641 B raw / 109,848 B gzip (+3,852 / +1,501). Raw to 312 KiB (319,488 B, +2,847 B of headroom), gzip to 109 KiB (111,616 B, +1,768 B). The frame budgets and the 1/4 ratio guard (79,208 x 4 = 316,832 against 316,641 measured: see below) are untouched.
// (2026-12-26, #843 after merging #860: measured 317,961 B raw / 110,303 B gzip full, 81,273 B raw / 29,530 B gzip frame; 313 KiB = 320,512 B, frame 82 KiB = 83,968 B)
// (2026-12-27, #893 stale parent-side attachments, measured on the merge with main ac168b340) full 334,812 B raw / 116,474 B gzip, frame 92,413 B raw / 33,407 B gzip (main alone 334,114 / 116,247 and 91,747 / 33,184: +698 / +227 and +666 / +223); headroom per policy (owner: no strict cap): full raw 328 to 329 KiB (336,896 B, 2,084 B), frame raw 92 to 93 KiB (95,232 B, 2,819 B), full gzip stays 115 KiB (117,760 B, 1,286 B), frame gzip stays 34 KiB (34,816 B, 1,409 B)
// Raised again, on purpose, raw to 332 KiB (339,968 B; gzip unchanged at 115 KiB) (2026-12-27, #904, measured on the shipped script): 336,506 B raw / 117,077 B gzip on main to 337,351 B / 117,415 B (+845 / +338; the 329 KiB limit exceeded by 455 B). Real feature code in the shared composer: the unheard marker and its whole-frame rule, the top frame's parser check, whole-view mask and recovery. Measured + about 2 KiB of headroom (2,617 B).
// (2026-12-27, #863 relaunch order, measured by CI on the merge with main c7df7b0f9) full 337,128 B raw / 117,374 B gzip; headroom per policy (owner: no strict cap): full raw 329 to 331 KiB (338,944 B, 1,816 B), full gzip 115 to 116 KiB (118,784 B, 1,410 B). The frame bundle does not include this change; its budgets stay
// (2026-12-27, #904 merged with main 1a0702c41 / #905, measured on the merge) full 338,235 B raw / 117,835 B gzip, frame 95,319 B raw / 34,486 B gzip; full raw stays 332 KiB (339,968 B, 1,733 B headroom), full gzip 116 KiB (118,784 B, 949 B); frame budgets unchanged
// (2026-12-27, #911 empty repeats held) full 339,528 B raw / 118,299 B gzip to 340,086 / 118,569 (+558 / +270), frame 96,031 / 34,742 to 96,583 / 34,964; full raw 332 to 334 KiB (342,016 B, 1,930 B headroom), frame gzip 34 to 35 KiB (35,840 B, 876 B)
// (2026-12-27, #921 frames still loading are not read, on #911) full 340,086 B raw / 118,569 B gzip to 341,035 / 118,950 (+949 / +381), frame
// 96,583 / 34,964 to 97,540 / 35,345 (+957 / +381); full gzip 116 to 117 KiB (119,808 B), frame raw 95 to 96 KiB (98,304 B)
// (2026-12-27, #914 fps bursts, measured on the merge with main 08ca523c1 / #928) full 343,199 B raw / 119,789 B gzip against 341,035 / 118,950 on main (+2,164 / +839): the burst/active state machine, the input listeners and the stall-aware rate in the UI tracker. Full raw 334 to 336 KiB (344,064 B, 865 B of headroom), full gzip 117 to 118 KiB (120,832 B, 1,043 B); frame budgets are #921's
// (2026-12-27, #913 secure-field watch, measured on the merge with main f977ad13e / #925) full 343,199 B raw / 119,789 B gzip to 346,250 / 121,083 (+3,051 / +1,294),
// frame 97,540 / 35,345 to 100,605 / 36,588 (+3,065 / +1,243): the observers that post a field moved by a stylesheet edit (`secure-watch.ts`), with the root-size measure,
// the rebuild on rotation and keyboard, the partial-clip observers and the one-frame wait that keeps a script's scroll from posting twice. Switch-beta policy (measured plus
// about 2 KiB): full raw 336 to 340 KiB (348,160 B, 1,910 B of headroom), full gzip 118 to 120 KiB (122,880 B, 1,797 B); frame raw 96 to 100 KiB (102,400 B, 1,795 B), frame gzip 35 to 37 KiB (37,888 B, 1,300 B).
// (2026-12-28, one change of limits for #943, #907 and #915, merged close together; each share is against main 650d2e0f7, which measures full
// 348,875 B raw / 122,083 B gzip, frame 103,179 / 37,553) full raw / gzip, frame raw / gzip: #943 (time zone id read after load) +1,073 / +389,
// none in the frame script; #907 (pinned DOM reads, the push-path net, `Map` / `Set` as loaded) +2,027 / +1,017, +2,009 / +1,045; #915
// +1,360 / +533, +95 / +28. The sum plus at least 2 KiB: full raw 342 to 348 KiB (356,352 B), full gzip 120 to 124 KiB (126,976 B),
// frame raw 102 to 105 KiB (107,520 B), frame gzip 37 to 40 KiB (40,960 B).
// (2026-12-28, #912 / #935 old libraries on the page and bodies that fail closed, on main c54072ea1) full 350,902 B raw / 123,100 B gzip to
// 352,835 / 123,832 (+1,933 / +732), frame 105,188 / 38,598 to 107,077 / 39,317 (+1,889 / +719). With #915 (+1,360 / +533, +95 / +28) frame raw
// would keep 348 B under 105 KiB: raised to 107 KiB (109,568 B). The other three limits keep more than 1.6 KiB and stay.
// (2026-12-28, #915 rows in one message, on main 486a48545; minified, owner decision: no strict cap) the frame script goes from 115,424 to
// 116,862 B raw (+1,438: the list and its `frames` encoder), 126 B over 114 KiB: frame raw 114 to 115 KiB (117,760 B). The full script is
// byte-identical without and with it. Frame gzip: CI measures 43,008 B, exactly 42 KiB: 42 to 43 KiB (44,032 B).
// (2026-12-29, #1000, a parent takes over a frame whose own script stopped; on main 0761e5012) the full script goes from 364,526 to 365,037 B
// raw (+511: the farewell from stop() and the takeover), 493 B over 356 KiB: full raw 356 to 357 KiB (365,568 B). The other limits keep their headroom.
// (2026-12-29, #1021 part A, what may still be painted stays masked; on main b7fb4f3c0) the full script goes from 365,037 to 367,924 B
// raw (+2,887, gzip 128,550 to 129,635, +1,085; approved up to +3.6 KB / +1.45 KB; the frame scripts carry no trail, +179 B for the
// two-frame helper): full raw 357 to 360 KiB (368,640 B).
// (2026-12-29, #1044) LOWERED, raw 360 to 288 KiB and gzip 127 to 104 KiB: the injected full script no longer carries system traces, the
// url trace, system events or HTTP-error detection. 287,804 B raw / 103,629 B gzip measured (7,108 B and 2,867 B of headroom).
// (2026-12-29, #1001, the batch entry of the replacement latch, on main 23cfb0609) full 287,740 to 290,436 B raw / 104,197 to 105,202 B gzip
// (+2,696 / +1,005): both limits stay (4,476 B and 1,294 B of headroom).
const RAW_BUDGET = 288 * KB; // (2026-12-28, #959 and what follows: see above GZIP_BUDGET) // (2026-12-28, built-ins replaced before load: see above RAW_BUDGET) // (2026-12-27, #913: see above) // (2026-12-26, #831, switch-beta policy: measured + ~2 KiB headroom) measured 311,3xx B raw; 306 KiB is 313,344 B // (2026-12-26, #831, after merging #828 part 2 / main aec566050: 311,313 B raw / 107,843 B gzip against 300,697 / 103,497 on main; 305 KiB is 312,320 B) // (2026-12-27, #859 merged with main 4b26683d9 / #867, measured on the merge) full 334,114 B raw / 116,247 B gzip, frame 91,747 B raw / 33,184 B gzip (main alone 332,421 / 115,553 and 91,181 / 32,913: +1,693 / +694 and +566 / +271); headroom per policy: full raw 327 to 328 KiB (335,872 B, 1,758 B), full gzip 114 to 115 KiB (117,760 B, 1,513 B), frame raw 91 to 92 KiB (94,208 B, 2,461 B), frame gzip stays 34 KiB (34,816 B, 1,632 B)
// The sub-frame script: the SAME masking code (composer, source, shadow-root tracker) in a file that carries none of the SDK, so a cross-origin
// frame parses 10 KB, not 270. Measured 2026-12-24 (the raw limit is 10.5 KiB, up from the first measure of 10 KiB, because the bounded attachShadow chain added about 330 B): 10,203 B raw / 4,232 B gzip; limits 10.5 KiB raw (551 B of headroom) / 4.5 KiB gzip (381 B).
// Raised again, on purpose, to 12 KiB raw / 5 KiB gzip, under the owner's standing approval for the Web API audit series (2026-12-25, #767, shared with #768): 10,594 B raw /
// 4,368 B gzip on main (#771) to 11,427 B raw / 4,646 B gzip with #767 (+833 / +278; the 10.5 KiB raw limit, 10,752 B, exceeded by 675 B, and the 4.5 KiB gzip limit, 4,608 B, by 38 B). Real feature code: the composer's caps. The rest of the new headroom is for #768.
// Raised to 12.5 KiB raw (12,800 B) under the same approval (2026-12-25, #770): 12,250 B to 12,507 B (+257 B; 219 B over the 12 KiB limit) for the shared latch helper in `@bugsee/core`
// (see the full-bundle entry above); 293 B of headroom.
// Raised again (2026-12-25, #783 with #789 and #793, measured on the shipped sub-frame script after merging main at 2f1b4f909, the #781 merge): 12,507 B raw / 5,090 B gzip on main to
// 13,343 B raw / 5,477 B gzip with this change (+836 / +387; the 12.5 KiB raw limit, 12,800 B, exceeded by 543 B, and the 5.25 KiB gzip limit, 5,376 B, by 101 B): raw to 13.5 KiB
// (13,824 B, 481 B left), gzip to 5.5 KiB (5,632 B, 155 B left). Real feature code in the shared composer (`obscuring-composer.ts`): the content-origin inset (computed border + padding) read
// per child and carried in the layout signature, outward rounding, the clip to the frame rect with its focus-keeping, and the stop() / compose-failure guards. The full IIFE needed no raise:
// 291,666 B raw / 100,208 B gzip against 285 KiB / 98 KiB (174 B / 144 B left).
// Raised again (2026-12-25, #792, same measure): the same composer code in the sub-frame script, 13,343 B raw / 5,477 B gzip on main to 14,584 B raw / 6,049 B gzip (+1,241 / +572; the 13.5 KiB raw
// limit, 13,824 B, exceeded by 702 B, and the 5.5 KiB gzip limit, 5,632 B, by 383 B): raw to 14.5 KiB (14,848 B, 264 B left), gzip to 6 KiB (6,144 B, 95 B left).
// Raised again (2026-12-25, #773, same measure): 14,584 B raw / 6,049 B gzip on main to 16,446 B / 6,710 B at the final head (+1,862 / +661): the shared latch helper `latchSensitiveReplacements` is in the sub-frame script too
// (14.5 KiB, 14,848 B, exceeded by 1,598 B; 6 KiB gzip, 6,144 B, by 566 B). Raw to 17 KiB (17,408 B, 962 B of headroom), gzip to 6.75 KiB (6,912 B, 202 B of headroom).
// Raised again (2026-12-26, #803 part 2, same measure): 17,062 B raw / 6,960 B gzip to 18,718 B / 7,444 B (+1,656 / +484): the same matcher. Raw to 19.5 KiB (19,968 B, 1,250 B of headroom, the owner's ceiling for this PR), gzip to 7.75 KiB (7,936 B, 492 B of headroom); the 1/15 ratio guard in the shipped-boot e2e still holds (18,718 x 15 = 280,770 < 297,359).
// Raised again (2026-12-26, #803 item 3, measured on the shipped scripts): sub-frame 19,582 B raw / 7,708 B gzip on main + the first cut to 20,406 B / 8,014 B at the final head, the toggle-shape rule (a lone field swapped for a lone field is latched for good), the
// kept lost fields and the lease in the shared latch helper (the owner lifted the strict cap, minification stays on). Raw to 20.5 KiB (20,992 B, 586 B of headroom).
// Raised again (2026-12-26, #803 item 3, final head, review round 3 of the narrow review: the toggle is classified by FIELD ROW SHAPE (no form or submit control, a bounded walk, text controls counted by visibility, per-call verdicts): 20,406 B raw / 8,014 B gzip to 21,718 B / 8,474 B at the final head, after merging main (+1,312 / +460): raw to 22 KiB (22,528 B, 810 B of headroom), gzip to 9 KiB (9,216 B, 742 B of headroom).
// Raised again, on purpose (2026-12-26, #828), to 66 KiB raw / 24 KiB gzip under the owner's approval (no strict size cap, only minified; the sub-frame network
// capture is a feature-sized growth, approved in the #828 design): 18,764 B raw / 7,465 B gzip on main to 63,107 B / 22,604 B at the final head (+44,343 / +15,139). The growth is the real network capture in the
// sub-frame script (the fetch / XHR / sendBeacon / WebSocket / SSE / WebTransport interceptors, the network provider with its default sanitizer and body policy, the protocol's sanitizers, the frame encoder, the
// frame id, the sink and the request-atomic budget); the masking code is unchanged and shared. Raw to 66 KiB (67,584 B, 4,477 B of headroom), gzip to 24 KiB (24,576 B, 1,972 B of headroom). The 1/15 ratio guard
// in the shipped-boot e2e became 1/4 (63,107 x 4 = 252,428 < 297,415), the measured ratio being 1/4.7.
// Re-measured after rebasing on origin/main cb5d66022 (2026-12-26, #828): main's own sub-frame growth (#803 item 3, 21,718 B raw) is in the number now: 68,128 B raw / 24,341 B gzip at the final head. Raw to 68 KiB (69,632 B, 1,504 B of headroom); gzip stays at 24 KiB (24,576 B, 235 B of headroom).
// (2026-12-26, #803 item 8, same policy) sub-frame 69,140 B raw / 24,715 B gzip measured: raw 68 to 70 KiB (71,680 B, 2,540 B of headroom), gzip 25 to 26 KiB (26,624 B, 1,909 B of headroom).
// Raised (2026-12-26, #831, measured on the shipped sub-frame script after merging main aec566050): 68,210 B raw / 24,390 B gzip on main to 77,092 B / 28,217 B (+8,882 / +3,827). The frame
// script carries `installNetworkCapture`, which now statically includes the Resource Timing source (and the pure-JS SHA-256 for the bridge `urlKey`); the frame does not enable it yet, and the
// frame slice of #831 (R5) will. Moving it behind a separate entry is possible later; the owner set no strict cap. Raw to 76 KiB (77,824 B, 732 B of headroom), gzip to 28 KiB (28,672 B, 455 B).
// (2026-12-26, #856 final head: the liveness probe, the document stamp, the attach wiring) 82,569 B raw / 29,965 B gzip measured: raw 80.5 to 83 KiB (84,992 B, 2,423 B of headroom), gzip 30 to 31 KiB (31,744 B, 1,779 B).
// (2026-12-27, #803 item 4 shadow walk in the sub-frame bundle, switch-beta policy: measured 80,011 B + ~2 KiB headroom; 81 KiB is 82,944 B)
// (2026-12-26, #831 R5, switch-beta policy) the frame starts the Resource Timing provider (pair admission, lowest priority budget, pagehide flush): 80,478 B raw / 29,275 B gzip measured against 79,208 / ~29,000 on main: raw 78 to 81 KiB (82,944 B, 2,466 B of headroom), gzip 29 to 30 KiB (30,720 B, 1,445 B of headroom). Owner decision: no strict size cap, minification stays on.
// (2026-12-26, #856 merged with main #831 R5, measured on the merge) frame 83,794 B raw / 30,399 B gzip: raw 83 to 84 KiB (86,016 B, 2,222 B of headroom); the full bundle 317,161 B raw / 109,840 B gzip: raw 310 to 312 KiB (319,488 B, 2,327 B), gzip stays 108 KiB (110,592 B, 752 B).
// (2026-12-27, #856 merged with main 7be4f8fc0 / #803 item 4, measured on the merge) frame 84,696 B raw / 30,734 B gzip: raw 84 to 85 KiB (87,040 B, 2,344 B of headroom), gzip stays 31 KiB (31,744 B, 1,010 B); full bundle 318,419 B raw / 110,320 B gzip: raw 312 to 313 KiB (320,512 B, 2,093 B), gzip 108 to 109 KiB (111,616 B, 1,296 B).
// Raised again, on purpose (2026-12-28, #969, PR #993), frame raw 112 to 114 KiB (116,736 B): closing a redaction gap (batch request/response bodies),
// +1,224 B raw on the sub-frame script (113,316 to 114,540); with #985, #988 and #989 merged too it is expected at about 115,385 B. No strict cap while the
// scripts stay minified (owner decision). The gzip budget and the other limits stay.
// Raised again, on purpose (2026-12-29, #780), frame raw 115 to 116 KiB (118,784 B): a child frame that cannot be placed no longer masks the page when it has
// nothing to hide, and a sub-frame says when its empty list is not that (masking code). 117,681 B on main to 117,986 B (+305 B). No strict cap while the
// scripts stay minified (owner decision). The gzip budget and the other limits stay.
// (2026-12-29, #1001, a batch that removes nothing enters only the adds the books keep, where the engine's own members are read: less time
// while a large page is parsed) sub-frame 118,593 to 121,260 B raw / 43,614 to 44,576 B gzip: frame raw 116 to 121 KiB (123,904 B), gzip 43 to
// 45 KiB (46,080 B).
const FRAME_RAW_BUDGET = 121 * KB; // (2026-12-28, #915: see the entry above RAW_BUDGET) // (2026-12-28, #969: see the entry above) // (2026-12-28, #959 and what follows: see above GZIP_BUDGET) // (2026-12-28, #912: see above RAW_BUDGET) // (2026-12-28, built-ins replaced before load: see above RAW_BUDGET) // (2026-12-27, #913: see the dated entry above RAW_BUDGET) // (2026-12-27, #904: the unheard marker and probe) frame measured 95,319 B raw on main bd61e9754; 95 KiB is 97,280 B, 1,961 B headroom // (2026-12-26, #848 / #831 R5 / #856: see the entries above; re-measured on the merge) // (2026-12-27, #859 merged with main 4b26683d9 / #867, measured on the merge) full 334,114 B raw / 116,247 B gzip, frame 91,747 B raw / 33,184 B gzip (main alone 332,421 / 115,553 and 91,181 / 32,913: +1,693 / +694 and +566 / +271); headroom per policy: full raw 327 to 328 KiB (335,872 B, 1,758 B), full gzip 114 to 115 KiB (117,760 B, 1,513 B), frame raw 91 to 92 KiB (94,208 B, 2,461 B), frame gzip stays 34 KiB (34,816 B, 1,632 B)
// Re-measured with #775 (2026-12-25), no raise: 12,250 B raw / 5,016 B gzip (38 B / 104 B of headroom under 12 KiB / 5 KiB); #783 will need to raise it.
// Raised to 5.25 KiB gzip (5,376 B) under the same approval (2026-12-25, #770): 5,016 B to 5,090 B (+74 B; 30 B of headroom under the old 5 KiB) for the same latch helper; 286 B of headroom.
// Raised again (2026-12-26, #803, measured on the shipped sub-frame script): 16,706 B raw / 6,777 B gzip on main to 17,063 B / 6,923 B (+357 / +146), the returned-replacements set, the modifier-token list and the monotonic clock
// in the shared latch helper. The 6.75 KiB gzip limit (6,912 B) was exceeded by 11 B: gzip only, to 7 KiB (7,168 B, 245 B of headroom). Raw stays at 17 KiB (17,408 B, 345 B of headroom).
// (2026-12-26, #803 item 3) gzip 7.75 to 8 KiB (8,192 B): 8,014 B measured, 178 B of headroom.
// (2026-12-26, #803 item 8, after merging main aec566050 with #837): 69,140 B raw / 24,715 B gzip against 68,128 / 24,341 on main (+1,012 / +374): the ancestor walk and the platform-first read in the shared latch helper. gzip 24 to 25 KiB (25,600 B, 885 B of headroom); raw stays at 68 KiB (69,632 B, 492 B of headroom). Owner decision: no strict WebView cap, minification stays on.
const FRAME_GZIP_BUDGET = 45 * KB; // (2026-12-28, #915: see the entry above RAW_BUDGET) // (2026-12-28, #959 and what follows: see above GZIP_BUDGET) // (2026-12-28, #907: see the entry above RAW_BUDGET) // (2026-12-27, #913: see the dated entry above RAW_BUDGET) // (2026-12-26, #848 / #831 R5 / #856: see the entries above; re-measured on the merge)

// (2026-12-28, #927: the masking-only sub-frame script, 49,879 B raw / 18,972 B gzip measured on main 6473d33be: about 2 KiB of headroom each)
// (2026-12-28) RAW 51 to 54 KiB (55,296 B): 51,854 B with #959 and #968 in, #964 adds 823 B (measured) and #973 will add some. It
// goes down to measured + 2 KiB with the others when candidate 3 is built. Gzip stays at 21 KiB.
// (2026-12-29, #1001, the same change) 54,614 to 57,281 B raw / 20,708 to 21,667 B gzip: raw 54 to 58 KiB (59,392 B), gzip 21 to 22 KiB (22,528 B).
const FRAME_MASK_RAW_BUDGET = 58 * KB;
const FRAME_MASK_GZIP_BUDGET = 22 * KB;
/** Everything the masking-only script is made of. A module that is not here needs a reason to be in every frame (#927). */
const FRAME_MASK_MODULES = [
  'core/carrier',
  'core/crash',
  'core/native-reads',
  'core/never-throw',
  'core/sensitive-input',
  'core/sensitive-latch-cover',
  'core/sensitive-replacement',
  'core/shared-registry',
  'util/intrinsics',
  'util/pinned-global',
  'util/report-guarded',
  'util/unpatched-timer',
  'webview/dom-reads',
  'webview/frame-attach',
  'webview/frame-boot',
  'webview/frame-launch',
  'webview/frame-mask',
  'webview/frame-role',
  'webview/iife-frame-mask',
  'webview/listener-guard',
  'webview/obscuring-composer',
  'webview/obscuring-source',
  'webview/secure-watch',
  'webview/shadow-roots',
  'webview/unnested-sink',
];

import {
  buildShipped,
  FRAME_MASK_NAME,
  FRAME_NAME,
  IIFE_ENTRY,
  type Shipped,
} from './webview-shipped';

describe('@bugsee/webview injectable IIFE bundle guard', () => {
  let outDir = '';
  let shipped: Shipped;
  let frame: Shipped;
  let mask: Shipped;
  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-iife-'));
    shipped = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    mask = await buildShipped(outDir, FRAME_MASK_NAME);
  }, 120_000);
  afterAll(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('the SHIPPED artifact is self-contained, node-free, and within the size budget', () => {
    // Self-contained AND node-free in one property: the artifact is a single string injected into a WebView
    // that has no module loader and no node builtins, so ANY surviving import of any kind — a workspace
    // package left external, a `node:*` builtin, a bare dependency — means it cannot run. The metafile lists
    // exactly those and nothing else, so this asserts the real property rather than a proxy for it.
    expect(shipped.externalImports).toEqual([]);

    console.info(
      `[webview iife, shipped] ${shipped.bytes} B (${(shipped.bytes / KB).toFixed(1)} KiB) raw / ${shipped.gzipBytes} B (${(shipped.gzipBytes / KB).toFixed(1)} KiB) gzip`,
    );
    expect(shipped.bytes).toBeLessThan(RAW_BUDGET);
    expect(shipped.gzipBytes).toBeLessThan(GZIP_BUDGET);
  });

  it('does not bundle @bugsee/electron at all (the Electron trace tables live there, not in the WebView bundle)', async () => {
    const { inputs } = await bundleEdgeEntry(IIFE_ENTRY, 'iife', 'BugseeWebView');
    expect(inputs.length).toBeGreaterThan(50); // the metafile really lists the bundled sources
    expect(
      inputs.filter((f) => /(^|\/)electron\/src\//.test(f) || f.includes('@bugsee/electron')),
    ).toEqual([]);
  });

  it('evaluates in a fresh isolate and exposes BugseeWebView.launch (loadable artifact)', () => {
    const { code } = shipped;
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

  it('the SHIPPED sub-frame script is self-contained, node-free and within its own size budget', () => {
    expect(frame.externalImports).toEqual([]);
    console.info(
      `[webview frame iife, shipped] ${frame.bytes} B (${(frame.bytes / KB).toFixed(1)} KiB) raw / ${frame.gzipBytes} B (${(frame.gzipBytes / KB).toFixed(1)} KiB) gzip`,
    );
    expect(frame.bytes).toBeLessThan(FRAME_RAW_BUDGET);
    expect(frame.gzipBytes).toBeLessThan(FRAME_GZIP_BUDGET);
  });

  it('the sub-frame script evaluates in a fresh isolate and exposes BugseeWebViewFrame.launch', () => {
    const sandbox: Record<string, unknown> = { console };
    sandbox.globalThis = sandbox;
    createContext(sandbox);
    runInContext(frame.code, sandbox);
    const api = sandbox.BugseeWebViewFrame as { launch?: unknown; VERSION?: unknown };
    expect(typeof api.launch).toBe('function');
    expect(typeof api.VERSION).toBe('string');
    expect(sandbox.BugseeWebView).toBeUndefined(); // one global per script: the two can be injected side by side
  });

  /** A metafile path as `<package>/<path from src, without extension>`. */
  const moduleName = (input: string): string =>
    input.replace(/^.*?([^/]+)\/src\/(.*)\.ts$/, '$1/$2');

  // This is also why the browser e2e runs only a short list against the masking-only script
  // (`webview-frame-mask.browser.e2e.ts`): both sub-frame scripts are built from the SAME masking modules (what of each the
  // bundler keeps is not compared here), so the long masking suite runs against the script with capture only.
  it('the masking-only script is made of the masking modules and nothing else, none of them capture (#927)', () => {
    expect(mask.externalImports).toEqual([]);
    expect(mask.inputs.map(moduleName).sort()).toEqual(FRAME_MASK_MODULES);
    // one source: beyond its own entry, it is made of what the script with capture is made of
    const own = ['webview/iife-frame-mask', 'webview/frame-mask'];
    const full = new Set(frame.inputs.map(moduleName));
    expect(FRAME_MASK_MODULES.filter((m) => !full.has(m)).sort()).toEqual([...own].sort());
  });

  it('the masking-only script is within its own size budget and loads as BugseeWebViewFrame (#927)', () => {
    console.info(
      `[webview frame-mask iife, shipped] ${mask.bytes} B raw / ${mask.gzipBytes} B gzip`,
    );
    expect(mask.bytes).toBeLessThan(FRAME_MASK_RAW_BUDGET);
    expect(mask.gzipBytes).toBeLessThan(FRAME_MASK_GZIP_BUDGET);
    const sandbox: Record<string, unknown> = { console };
    sandbox.globalThis = sandbox;
    createContext(sandbox);
    runInContext(mask.code, sandbox);
    const api = sandbox.BugseeWebViewFrame as { launch?: unknown; VERSION?: unknown };
    expect(typeof api.launch).toBe('function');
    expect(typeof api.VERSION).toBe('string');
  });
});

describe('the injected script carries no code for paths a WebView never takes (#923)', () => {
  it('has no notify relay, capture export or report pipeline in the shipped file', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-dead-'));
    try {
      const { inputs, code } = await buildShipped(outDir);
      // The recovery markers are inline in client.ts: hold them by the option's name, which the minifier keeps.
      expect(code).not.toMatch(/\b(reportMarkers|notifySender)\b/);
      expect(inputs.filter((path) => /core[\\/]src[\\/]client\.ts$/.test(path))).toHaveLength(1); // the list names core's files
      expect(
        inputs.filter((path) =>
          /core[\\/]src[\\/](notify-relay|capture-exporter|trigger-pipeline)\.ts$/.test(path),
        ),
      ).toEqual([]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 180_000);
});

describe('the injected script leaves out system traces, system events and HTTP-error detection (#1044)', () => {
  let outDir = '';
  let shipped: Shipped;
  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-lean-'));
    shipped = await buildShipped(outDir);
  }, 120_000);
  afterAll(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('has none of their modules', () => {
    expect(shipped.inputs.length).toBeGreaterThan(50);
    expect(shipped.inputs.filter((path) => /[\\/]src[\\/]client\.ts$/.test(path))).toHaveLength(1);
    expect(
      shipped.inputs.filter((path) =>
        /trackers[\\/]src[\\/](browser[\\/][a-z-]+-tracker|tracker-registry)|(browser|capture)[\\/]src[\\/](trace-producers?|url-producer|navigation-source|system-traces-provider|screen-producer|system-events|system-events-provider|http-error-provider)\.ts$/.test(
          path,
        ),
      ),
    ).toEqual([]);
    expect(shipped.code).not.toMatch(/process_started|main_thread_lag_ms|pushState/);
  });

  it('declares neither stream in `hello`, and says so once to a launch that asks', () => {
    const posted: string[] = [];
    const errors: string[] = [];
    const sandbox: Record<string, unknown> = {
      console: { ...console },
      BugseeBridge: { post: (raw: string) => posted.push(raw) },
      performance,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {},
    };
    sandbox.globalThis = sandbox;
    createContext(sandbox);
    runInContext(shipped.code, sandbox);
    const api = sandbox.BugseeWebView as {
      launch(token: string, options: object): { stop(): Promise<unknown> };
    };
    const client = api.launch('tok', {
      captureSystemEvents: true,
      captureNetwork: false,
      onError: (error: Error) => errors.push(error.message),
    });
    const hello = JSON.parse(posted[0] as string) as { k: string; caps: string[] };
    expect(hello.k).toBe('hello');
    expect(hello.caps).toContain('log');
    expect(hello.caps.filter((cap) => cap.endsWith('.system'))).toEqual([]);
    expect(errors.filter((message) => message.includes('does not include'))).toEqual([
      'Bugsee: the injected WebView script does not include captureSystemEvents; ignored.',
    ]);
    return client.stop();
  });
});
