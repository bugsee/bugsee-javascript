# Stackless follow-up (`fix/stackless-followup`): review rounds 1 to 25

Moved from `docs/PROGRESS.md` on 2026-12-06. PROGRESS keeps the final state; this is the round-by-round history. The design record is `docs/design/async-origin-capture.md` §15 (ROUND 5 to ROUND 24). Rounds 1 to 11 are written up below. Rounds 12 to 15 are recorded in §15 ROUND 12 to ROUND 15 and in the PROGRESS entry, with a short summary of 14 and 15 below. Rounds 16 to 25 have their own triage entries at the end of this file.

An audit of PR #322 found that `originOf` matched any value with no `cause` to a recorded `reject(undefined)`, and that DETECTED reports had no flood control at all (400 identical uncaught errors built 400 reports; a third-party `NS_ERROR_NOT_INITIALIZED` loop produced ~32,000 issues in 18 h together with per-load locations). Fixed test-first, then through two review rounds: the cause walk follows only an OBJECT cause (a nullish or primitive one borrowed an unrelated `reject(undefined)` / `reject('timeout')` call site); new common option `limitDetectedReports` (core `detected-report-limiter.ts`: sliding windows on `createRateLimiter`, 5 per signature (cause chain included) per 10 min and 100 detected reports per hour, NOT the storm limiter of `logException`; TWO-PHASE around `before` so a vetoed report spends nothing, and a report whose submission throws gives its note back; only detected mechanisms (`uncaught`, `unhandledrejection`, `http-error`) are limited, and the first process-fatal report, bug reports, hangs and native crashes are exempt (see Round 3 below for the corrections); drops counted via `onError` once per kind and `Not sent (flood control)` lines on the next detected report, a process-fatal one included; the sink answers `false` for a dropped report so the HTTP-error detector can report that endpoint later); `stableFrameFile` for the crash frame `trace` (no query/fragment, `blob:<origin>`, per-install extension UUIDs); Firefox `fileName`/`filename`/`lineNumber` (and JSC `sourceURL`/`line`) as a location, read only off an engine error; never-empty summaries (`errorSummary`/`errorName`, nsresult for a nameless XPCOM `Exception`, `String` for a blank string); a non-Error object is named by its OWN data `name` when that is an identifier of at most 64 characters (round 3: a minified class that sets `this.name`), else by its class, never by an inherited or accessor `name` (a `File`'s file name) nor free text; the SDK's own frames it can identify (the hook's and the network interceptors' wrappers, a Vite / webpack-vendor / Turbopack SDK file) and engine-native frames are not `user` frames (`markSdkWrapper`, a self-probe at install). Property tests, real Chromium/Firefox/WebKit e2e (`stackless-followup.browser.e2e.ts`) and real node/bun process e2e (`flood-control.e2e.ts`). WebView bundle budget raised over the rounds to 235 KiB raw / 81 KiB gzip (was 220 / 75; measured 231.0 KiB raw / 78.6 KiB gzip). Details, including the issue populations that REGROUP: the stackless section below and `docs/design/async-origin-capture.md` §15. The `mechanism: 'sendBeacon'` vs the schema's `beacon` gap noted at the time is closed by #323 (the 2026-12-05 sendBeacon entry below), not by this branch.

Round 3 (review findings, same branch): only the FIRST process-fatal report is exempt (node `createFatalLatch`, shared by the uncaught and rejection providers; a 1 ms throwing interval leaves at most 6 uploads / 6 offline incident markers, `fatal-storm` e2e); a report the full report queue refuses is a counted drop, told once, never committed (`TriggerPipeline.accepts`); a dropped HTTP-error endpoint is held 60 s, so its retries neither count as drops nor spend the backstop; Electron main limits forwarded renderer DETECTED reports too (bug / programmatic exempt); signature key parts clipped at 1024; a thenable sink answer counts as taken; "earlier occurrences" wording for an error never sent. Grouping: a frameless cause link gets a marker frame (any depth); an object's own short identifier-shaped data `name` names it (a minified class that sets `this.name`), with the residual risk documented in §15; ONE wrapper-registration API, core `markSdkWrapper`, used by the rejection hook and the fetch / XHR / WebSocket / EventSource / sendBeacon / WebTransport interceptors (real Chromium / Firefox / WebKit e2e: the application's call site is the first user frame; WebKit's stackless fetch "Load failed" excepted); Bun's `native:` / `unknown` / `<parse> (:0)` frames are not the user's (real-bun e2e `native-frames.e2e.ts`, which also found the hook's second construct site); bundler-flattened SDK file names must name a real published package (`sdk-package-names.test.ts` keeps the list in step). Not covered: pnpm-layout webpack vendor chunks are not matched. (The node `http` request / body wrappers were probed in round 4; the server adapters sit below the application's frames, see the round-4 sweep in §15.)

Round 4 (review findings, same branch): the up-front full-queue gate applies only to a report flood control LIMITS (an exempt one, e.g. the first process-fatal report, keeps its recovery marker; a limited one refused up front writes none); an Electron `render-process-gone` incident neither spends nor is refused by main's forwarded-report budget (its dump is already claimed; a crash loop is bounded only by real crashes); a renderer's noted drop count rides its forwarded report (`fn` envelope field, core `carryFloodNote` / `floodNoteCount`) and is owed again if main drops it; the React component stack is a `display_only` link APPENDED to the chain (core `markDisplayOnlyCause`), never signed (it regrouped every React error per deploy); wrapper probes added for the rejection hook's statics / `reject` / `withResolvers`, the History wrapper, the console interceptor, node `http` request / `write` / `end` and `Bun.serve`, plus core `markSdkPatch` for rrweb's DOM / CSSOM patches (provoked once after the first recording); a genuine error's own name is bounded at 64 and a spoofed `[object Error]` tag no longer counts; `SDK_PACKAGE_NAMES` is tested equal to the workspace both ways; node launch tests no longer start the real hang watchdog; the browser e2e counts uploads after a final in-page settle and flush. Regroup list extended (k)-(m) in §15. Not covered: rrweb's `customElements.define` and opt-in canvas / font patches; pnpm-layout webpack vendor chunks.

Round 5 (review findings, same branch; details in `docs/design/async-origin-capture.md` §15): probes never leave an unhandled rejection (a THENABLE result is read through its own `then`: zone.js's `ZoneAwarePromise` failed `instanceof Promise`), are placed by their caller's EXACT location with the probe frame directly above it, and are taken once per place (a relaunch adds none; 256 places); rrweb's `replace` / `replaceSync` are refused as an illegal invocation (the inert `<style>` violated a strict `style-src` CSP), the six setter hooks and the document's `adoptedStyleSheets` setter are probed too, and a launch on a still-`loading` page probes at window `load`, after rrweb installed its patches (e2e: plain / zone.js / CSP / head-script pages, Chromium / Firefox / WebKit, 96 passing); the React component stack is attached BESIDE the reported error (core `attachDisplayOnlyContext`, a WeakMap) and appended by `buildCrashJson`, never written into a cause the application may share (10 errors take it, 11 do not; a frozen error takes it); flood control counts every path that does not send a report: what main's per-window budget refuses (`noteDroppedUpstream`: 1 per detected incident + its carried `fn`), a carried note on a refused / released / ignored / vetoed report (decision: owed again, §15), a `before` copy keeps the note count, the renderer pipeline answers `accepts()`; node launch tests use a private `dataDir`, and every node and bun test file a private `TMPDIR` (bun's launch tests rely on that alone; a shared default root let one file's dead instance be recovered by another: node suite 10/10 green after). Residual: a renderer report held before a handshake that times out loses the drops its note reported; rrweb's per-shadow-root `adoptedStyleSheets` accessor is not probed.

Round 6 (review findings, same branch; `docs/design/async-origin-capture.md` §15): the PUBLISHED `@bugsee/react` inlined a private copy of `@bugsee/core` (core was a devDependency only, and tsup inlines what is not declared), so the component stack went into a registry the client never read; eight packages inlined `@bugsee/util` the same way. Core is now a real dependency of react (util of the eight), every cross-package core registry is keyed on `globalThis` through `Symbol.for` (`sharedRegistry`; ESM/CJS, two installs and the webview IIFE share it), `markDisplayOnlyCause` is removed (no caller since round 5, same defect), and CI gains `check:runtime-deps` (a runtime `@bugsee/*` import is a declared dependency or peer, every published package), `check:dist-inlining` (no built source map reaches another workspace package: 181 maps clean) and `instrumentation-tests test:dist` (the built react + built core: the component stack reaches the client; fails with core back as a devDependency). A `ReportHandler.before` that returns anything but a request, a copy or null (undefined, a primitive, a function, a thenable) drops the report before the commit and tells `onError` (round 5 threw "Invalid value used as weak map key" outside the sink's release, and such a value threw out of `logException` / `upload`). `limitDetectedReports: false` counts, notes and tells nothing on any entry point; `droppedUpstream(0)` tells nothing. A probe's repeat key is the inner stack above its caller's exact line (`probeKey`), stable under `Error.stackTraceLimit` 10/50/100. The rrweb patch probe waits for `load` plus a task, is cancelled when its recording ends and re-armed on the next (e2e: head-script page with a blackout before / across `load`, 3 engines, 4 runs). The node / bun test setups restore `TMPDIR` / `TMP` / `TEMP` after each file: `vitest --no-isolate --maxWorkers=1` went from 51/52 node files failing (ENOENT) to bun fully green and node green except the 10 `vi.mock` files (module mocks need isolation; each passes alone) and one test exposing a product defect, not fixed here: two clients whose `http.Server.prototype.emit` patches are uninstalled out of install order leave the older patch installed (each restores the `emit` it saw). Residuals: a committed renderer report that never leaves (handshake timeout, `abandon()` on stop, a `post` that throws after the handshake) loses the drops its note reported.

Round 7 (review findings, same branch; `docs/design/async-origin-capture.md` §15): a `ReportHandler.before` that returns an OBJECT that is not a request (`{}`, `[]`, the report alone, `report: null`, a field of the wrong type) is dropped and told before the commit, like the non-objects of round 6 (core `describeNonRequest`). A throwing `before` whose `onError` throws too no longer loses a forwarded report's carried count or throws into the application: the client has one guarded `onError` sink (no raw call site left) and `runFilter` contains a throwing sink. The stack app root (`setStackAppRoot`) and the debug-id registration verifier (`setDebugIdRegistrationVerifier`), both set by `@bugsee/node` and read by whichever copy of core parses a stack, are shared registries now (a sweep of core found no other module state another package writes). A React component stack applies to the ONE report it was attached for: the report path takes it (`takeDisplayOnlyContext`; `logException` before its dedup, `buildCrashJson` when not given one), and `reportReactError` passes its own with the report, so a reused error thrown uncaught or rejected later no longer shows it (new real React 18 e2e, 3 engines). `registerReplay` passing the probe's `done` is pinned by two tests; the task the patch probe waits after `load` is documented as DEFENSIVE (rrweb's `load` listener is always registered first; removing the task still passes the head-script e2e, 219/219). Hygiene: the duplicate `@bugsee/react` devDependency of `instrumentation-tests` is removed (`pnpm install --frozen-lockfile` passes), every platform README that passes `limitDetectedReports` through documents it (node, bun, electron, webworker, webview, vercel-edge, cloudflare; browser already did), the browser README says any non-request `before` return drops the report and tells `onError`, and `check-runtime-deps.mjs` / `check-dist-inlining.mjs` carry the coverage gate (`instrumentation-tests` `test:unit`; the CLI output is an exported, tested `report()`).

Round 8 (review findings, same branch; `docs/design/async-origin-capture.md` §15): a `before` that edits the request IN PLACE is judged like one that returns a copy (the problems the request arrived with are listed first; only one `before` ADDED drops it), `null` counts as absent for `email` / `summary`, and an inherited or hidden field is a problem (`attachments: null` stays refused: the marker encoder maps it). A report without a usable top-level id (Electron main's forwarded `{ source, report }`) no longer shares the marker `undefined.marker`: the client keys it by `reportIdOf` (its own id when a plain token, `isReportId`, else a generated one), the renderer provider forwards only a token id, and the node marker store refuses a non-token id. A React report held for a launch that never runs it detaches its own component stack (`runWithClient` `onDropped`, `detachDisplayOnlyContext`). The application's `onError` goes through ONE helper everywhere (util `reportGuarded`, which now also absorbs a rejected thenable; every launch entry wraps the sink once with `withGuardedOnError`; the remaining raw sites in Electron, the browser user-identifier store, Next.js, Nuxt, Astro, performance, traceparent, option validation and the umbrella fixed; a throwing AND a rejecting sink tested at each; `@bugsee/cloudflare` declares `@bugsee/util`). The client test's stopped-path case now launches before `stop()` (it never ran the stopped path; the mutant `stopped || killed ? undefined : take...` survived) and has a kill-state twin. `check-runtime-deps.mjs` / `check-dist-inlining.mjs` take their root as an optional argument and are run as subprocesses on a failing and a passing fixture (exit code and line); the v8 ignore on the CLI lines stays, naming those tests. `stableFrameFile` also drops a query / fragment that follows a file extension on a plain path. Flood control remembers a signature over 2048 chars by a digest (memory bounded). Docs: the budgets are per client (per page load in a page, a WebView and a renderer; a navigation resets them) and the issue explosion is fixed mainly by stable grouping (every platform README, §15); the WebView and Electron READMEs no longer promise a `relaunch()` they do not offer; the regroup item (g) no longer claims the unscoped `bugsee` / `bugsee_fan` / `@bugsee_fan` frames regroup (they never left the user's frames on main); a Firefox `fileName` frame's `data.source` keeps its query, cleaned only by the URL sanitizer.

Round 9 (review findings, same branch; `docs/design/async-origin-capture.md` §15 ROUND 9): every submitted report is keyed (marker, `bundle.reportId`, lifecycle events) by the client's OWN fresh id, never the request's (one object submitted twice is two copies), so two forwarded reports or a fixed-id `before` no longer share one marker (real node + bun SIGKILL e2e recovers both); both marker stores list a marker under its storage key and purge an unnameable one, so an origin/main `undefined.marker` is uploaded once and freed; a forwarded renderer report that is not a request is dropped at `RendererIncidentProvider` and an unassemblable marker is dropped by `recoverReports` (both told); Bun guards `onError` first and node builds Bun's default trace producers only for an ACCEPTED launch (`RuntimeLaunchDefaults`; real `bun test` suite in `packages/bun/bun-test`, run by the package's `test:e2e`); `stableFrameFile` cuts a query only when no `/` or `\` follows it; the cyrb53 digest and the long-signature key format are pinned; `scripts/ci-local.sh` runs the `check` job's commands (drift test `ci-local-drift.test.ts`) and `check:dist-sourcemaps` skips `"private": true` packages; `relaunch()` resetting the flood budgets is tested on browser, webworker, node, bun, vercel-edge and cloudflare.

Round 10 (review findings, same branch; `docs/design/async-origin-capture.md` §15 ROUND 10): a marker under a key that is not a token (an older SDK's `order:42` or 129-character id) is re-stored under a new key and recovered, not purged (the random key it used duplicated the incident; Round 11 makes it deterministic); only an unparseable marker, or one holding no request, is purged (node fs + IndexedDB stores, incl. a dead sibling's in browser coexistence). Recovery drops a marker only for a problem the table classes as unassemblable (`unassemblableProblems`, the same table as `requestProblems`, each class run through the real assembler); the table checked field TYPES only, so values the contract does not declare still reached request.json (fixed in Round 11). Null is absent for every optional request field; the assembler, marker codec, attachment limits, flood limiter and drop note treat it so (`ignoreErrors`, `source.origin` and the cause chain did not until Round 11). A `before` returning one fixed object gives each prepared upload its own frozen window (mutant killed). `packages/bun/bun-test` is typechecked with `@types/bun` by `pnpm typecheck` (it caught a direct `globalThis as BunHost` cast). `ci-local.sh` sets `BUGSEE_REQUIRE_OTEL3=1` on `test:unit` and installs Chromium, Firefox and WebKit; the drift test compares step `env:` and the browser set. Electron main's forwarded request carries the renderer report's id (`ReportingRequest.id` is a string again). One object submitted twice gets a copy BEFORE flood control writes into it (`resubmissionOf`), so a queued first submission keeps its own note count and description.

Round 11 (review findings, same branch; design §15 ROUND 11):

- **Legacy markers.** A legacy marker is re-stored under `legacyMarkerKey(old)`. The key is deterministic and in a `legacy.` namespace `generateReportId` never produces.
  - The marker keeps the old key as `supersedes`. The recovery replay, coexistence and the launch-recovery select match a bundle an older SDK staged under the old id, so the incident is uploaded once, not twice.
  - Removing the new key removes the old one too, so an IndexedDB re-store that keeps failing (quota) no longer uploads on every launch.
  - The node store writes the copy atomically, removes a temp file a killed write left, and guards every remove in `list()`.
  - Repros: 3000 markers SIGKILLed mid-rewrite give 3000 uploads, not 3001. Real Chromium, Firefox and WebKit upload a staged blob plus its legacy marker once.
- **Null is absent for every reader.** `ignoreErrors` read through `crash: null` / `summary: null`, failed open and SENT a report the application asked to drop. `source.origin: null` no longer reaches the wire, and a `cause: null` no longer makes a report exempt from flood control.
- **Values the upload contract does not declare.** The appserver `/issues` body is unvalidated (read-only check): an unknown issue type or an uncastable severity loses the incident, and severity 'urgent' went out as none (the server's "very low").
  - Assembly now sends the nearest valid value and tells `onError`: the type its trigger gives, that type's default severity, string labels and signatures only, `programmatic`, no origin.
  - A non-string type or severity is now assemblable, so such a marker is recovered, not dropped.
- **Docs and release.**
  - Stale text fixed: forwarded requests carry an id; the `@types/bun` note (types locked at 1.4.5, CI's Bun not pinned); `selfName` and `markSdkWrapper` in the follow-up notes above.
  - The exports this branch ADDED to `@bugsee/core` and `@bugsee/util` are `@internal`, except `DetectedReportLimitOptions`. Nine it only documented were public before the branch and stay so (round 12 removed the tag de6d90f2 had put on them): `defaultScheduler`, `describeSuppressed`, `withSuppressed`, `HarvestedDumps`, `rejectionOf`, `plainRejectionValue`, `rejectionLabel`, `unlocatedRejectionLine`, `rejectedAtDescription`.
  - Changesets added: minor for core, browser, node, bun, webworker, webview, vercel-edge, cloudflare and electron; patch for react, capture, replay, util, trackers, node-utils, browser-utils, and elysia, hapi, hono and koa (`@bugsee/util` moved to dependencies).
Known open items (reported by the round-10 review, not fixed and not re-verified on this branch): `logException` with an unreachable endpoint resolves only after ~70 s; WebKit reports an uncaught `JSON.parse` SyntaxError as `Script error.` at `<cross-origin script>`; `unhandledRejections: 'strict'` (not a valid value) is accepted silently and behaves like `'warn'`.

Round 14 (review findings, same branch; `docs/design/async-origin-capture.md` §15 ROUND 14): a recovery marker never outlives what `after` scrubbed; a crash that cannot be serialised is sent content-stripped (core `crash-wire.ts`); the email is filled in before `before`; the description's stack is scrubbed like the frames; nested crash shapes are coerced to what the worker reads; minimal reports group with the full one; the async-origin wrappers' cost is bounded without splitting a site; `report.attributes` reach the manifest (owner decision).

Round 15 (review findings, same branch; §15 ROUND 15): every crash and JSON walk is bounded (core `bounded-json.ts`; `suppressed = [e, e]` left by `after` had run a Node host out of memory); a `before` veto silences only its own report type; Electron's renderer settles the forwarded email on the wire; in browsers a logged report waits one task before assembly, so catch + log + rethrow is ONE crash report on WebKit too (it was two); eval / new Function origins and Node's decorated header are scrubbed; the WebView size check measures the shipped file; `ci-shards.test.ts` catches a step that cannot fail.

Round 16 (review findings from three reviewers, consolidated by the coordinator; same branch; §15 ROUND 16). Triage, each finding with what was done:

1. HIGH privacy: a `before` that scrubbed frames in place but left the crash over the 25,000-node JSON limit had the content-stripped ORIGINAL crash swapped in (its unscrubbed frames reached the upload and the marker). Real; fixed: the handler's own crash is stripped (`neutralizeRequest`), sync and async `before`, marker included (`client-before-limit-scrub.integration.test.ts`).
2. Stale veto: a veto merged with one from an expired dedup window and silenced a later `logException` without asking `before`. Real; fixed: a fresh claim forgets the old veto.
3. The `suppressed` loop of `strippedCrash` had no scan cap (a sparse list of 2^32-1 took ~53 s). Real; fixed, and every walker audited: the cap is 4 x 64 entries; the same pattern was found in the report LISTS (labels and signatures ~43 s, attachments never ended, a list-valued attribute and `upload({ attachments })` ran the process out of memory). `MAX_REPORT_LIST` (1,000) bounds them all before any entry is read; tripwire lists (2^32-1 and 2^53-1, undefined entries and holes) in `client-hostile-lists.integration.test.ts`. A list passed to the typed `setAttribute` is left as it is (recorded).
4. R1/R2 browser navigation: an error in the task that reloads lost its marker (IndexedDB commit after `pagehide`). Measured against origin/main first: PRE-EXISTING (main 0/8 on Chromium in every case). Fixed the safe part: a synchronous localStorage journal for markers and retire tombstones. Chromium 8/8 after (0/8 and 5/8 before); WebKit never lost, still uploaded twice in some runs (the live upload lands after the page left; needs an idempotent upload, recorded). `keepalive` / `sendBeacon`: not applicable (assembly is asynchronous before any upload). Numbers in §15 ROUND 16 (d).
5. Tests: `REASON_JSON_LIMITS` was not pinned (raising it passed); now pinned by read counts. The 200 ms wall-clock bound in `crash-wire.test.ts` is a read count. Done.
6. CI: `ci-shards.test.ts` did not read the local composite actions (`continue-on-error` on the setup action's install step was not caught). Fixed, and the PROGRESS wording.
7. Docs: (a) Electron main's identifier in renderer reports: the cost recorded; the cheap handshake copy is not correct (stale on change), so not built and reported to the coordinator. (b) U1, a stack-stripped Error grouped by message across call sites: cheap, fixed test-first (located by the caller). (c) U2, WebKit `logException; flush(); throw` files two: by design, recorded. (d) A veto is keyed by type, not mechanism: by design, recorded.
8. Eval origin under a directory with an unbalanced `(`: not trivial (needs a path grammar), recorded. UNC eval origins: trivial, fixed.
9. This entry, §15 ROUND 16 and the PROGRESS final state.

Round 17 (review findings, consolidated by the coordinator; same branch; §15 ROUND 17). Triage, each finding with what was done:

1. Privacy: a `before` that left a crash it could not use got a stripped copy of the ORIGINAL crash. Real; fixed (`1d439d60`): an UNUSABLE crash (not an object, no exception object) is replaced by a minimal crash, never the original; one that cannot be serialised is stripped from the handler's OWN copy (its names and frames), never from the original.
2. A stack-stripped Error reported through an adapter led with the SDK's own frame. Real; fixed: every adapter captures its call site for every value, and the enricher runs on the caller's frames. Tested through the REAL adapters: express, fastify, koa, hono, web-adapter, webworker and vercel-edge (`9f788f3c`). Item 9 (eager vs lazy `takeCallSite`) was settled here: the call site is parsed lazily, pinned by a test.
3. Hostile Proxy length (TOCTOU): a list answered the bound check with 1 and the walk with 2^32-1. Real; fixed. Each list is read ONCE into a bounded plain array (`snapshotList`) where the SDK first meets it: `createReportingRequest`, and `settleLists` right after `before` / `after`. Every reader a request reaches without a handler does the same: assembly, `resolveUserAttachments`, the marker codec and `neutralizeRequest`. crash-wire reads each length once (`listLength`) and stays lazy (`0d0ac704`).
4. Fail soft: a throwing index getter, a throwing `length` or a revoked Proxy lost the whole report, or threw out of `upload`. Real; fixed. Only that field is dropped: a required list is sent empty, an optional one or an attribute is left out. It is told to `onError` once and the report is sent. A frozen or Proxy report that refuses the write gets a copy, frozen where the original was (`0d0ac704`).
5. Marker journal: unbounded, never swept, and silent when storage failed. Fixed (`3e3e6963`):
   - a total budget of 256 Ki UTF-16 units per namespace (up to about 512 KiB of storage);
   - entries stamped and swept after 7 days, of every instance, oldest first while over the total;
   - an unstamped round-16 entry is stale;
   - replay goes on when IndexedDB fails to load (round 18: and when it does not answer within 2 s);
   - a refused `setItem` removes the older entry;
   - `onError` is told once when the journal is full and when localStorage is blocked.
   A downgrade to an SDK without the journal leaves its entries in localStorage (nothing reads or clears them). A downgrade to the round-16 journal reads a stamped entry as the marker's text, cannot parse it and purges it. Where IndexedDB had committed the same marker, the stamped copy shadows it, so a pending incident can be lost. Only entries still pending at the downgrade are affected. Recorded, open.
6. `persistUserIdentifier`: the report's email is in the IndexedDB marker and, until IndexedDB commits, in the localStorage journal, whatever the option says. This is case 1: the existing copies are documented (`c5c4cb69`). It stays open: the email is part of the report, and it is what the marker recovers.
7. Tests and CI:
   - (a) The browser waiters now wait for `__E2E__ !== undefined && state !== 'running'` (`8924f8b8`). The other waiters were checked and were already correct.
   - (b) The four surviving journal and coexistence mutants are now caught.
   - (c) The bundle-assembler labels tripwire counts `get` and `has`. The crash-wire tripwire answers fresh links once tripped, so an unbounded walk fails fast instead of hanging.
8. The dedup window expiring while `before` is pending: verified REAL, and test-first in the veto direction and the forget direction. The report direction passed before the fix (the earlier report's upgrade was refused anyway); it is kept as a guard. Each fresh claim now gets a token, and an occurrence's report, veto or forget writes only under its own claim (`0d0ac704`).
9. See 2.
10. Docs:
    - the WebView size comment;
    - PROGRESS: the per-case Chromium numbers (0/8, 5/8, 7/8 before, 8/8 after) and the journal's downgrade note;
    - this entry and §15 ROUND 17.
    WebView budget: raised by owner decision to 256 KiB raw / 88 KiB gzip (was 253 / 87). Measured at 261,258 B raw / 88,966 B gzip. Cost per item, raw / gzip:
    - item 1: +119 / +40;
    - item 2: +163 / +29;
    - items 3, 4 and 8: +2,347 / +1,020;
    - item 5: 0.

Round 18 (review findings, consolidated by the coordinator; same branch; §15 ROUND 18). Triage, each finding with what was done:

1. `reportChangeSignature` walked lists unbounded. Real; fixed: it reads bounded snapshots (`f656f65c`).
2. `upgradeToCrash` read the logged report's lists directly. Real; fixed: bounded snapshots and an `isPlainRecord` guard. An
   upgrade that cannot read the logged report files the crash on its own, quietly (`f656f65c`).
   - The audit of handler-reachable reads found a real bug: `neutralizeRequest` threw on a `getPrototypeOf` trap (`isPlain`).
   - Assembly now reads the request once, guarded (`readableRequest`). Direct tests of it found a double tell for an unreadable
     `labels`; a required list is now sent as `[]` and told once.
   - The fuzz (`client-hostile-fields.integration.test.ts`) sets every field to 7 hostile values through `before`, `after`,
     `logException` and `upload`, and through the crash upgrade.
3. Owner decision: the minimal crash carries ONE constant marker frame (`at <unusable crash> (<unknown>)`, `data.member`
   `<unusable crash>`, a user frame). Done in the unit tests, the e2e oracle (the exact frame), the equivalence tests, the README
   and the docs (`f656f65c`).
4. Revoked-Proxy-safe predicates: `arrayTag`, `isPlainRecord` and a guarded `isPlain` (`f656f65c`).
5. The public API never throws past the claim.
   - Options are read once, guarded; an unreadable one is told, naming only the public options.
   - A failure after the claim ends in `{ ok: false }`, is told, and releases the claim (`f656f65c`).
6. Global and request-context attributes are sanitised in the manifest. `setAttribute` refuses bad values, tells, and keeps a list
   as a copy (`f656f65c`).
7. Journal replay with a hung IndexedDB (`e6f955a7`):
   - the journal is read first;
   - IndexedDB is raced against a 2 s timeout;
   - `onError` is told once;
   - the late answer is ignored, so nothing is replayed twice.
   Still open: the coexistence bundle store and the capture `collect` sources can still wait on an all-IndexedDB hang.
8. The journal expires at write time too. The `launch.ts` wording now says an origin never visited again keeps its entry
   (`e6f955a7`).
9. Surviving mutants (`22953261`):
   - nextjs and react call-site: killed by real-client stripped-Error tests (react held across a pending launch).
   - min-handled: killed.
   - claim-det-veto-late: killed.
   - j-* defaults: now pinned as literal numbers.
   - j-size-keyonly: killed by a key-plus-value sweep test.
   - web-adapter: a condition wait replaces the fixed hops.
   - Browser waiter: one shared `bridgeSettled`, unit-tested. Restoring the old waiter fails the test.
   - One equivalent mutant is recorded: `if (typeof list === 'string') throw` in the snapshot. A string has no `.map`, so it throws
     anyway.
10. Oracle and docs:
    - `before-cases-oracle.ts` and `app/before-fail-open.ts` comments;
    - `filters.ts`;
    - item 1 of round 17 in this file;
    - the IndexedDB-wait claims;
    - PROGRESS (18 rounds, round 17 and round 18 entries);
    - this entry and §15 ROUND 18.
11. Journal perf (an in-memory key index): not built. Other tabs write the same namespace, so an index would undercount without
    `storage` events. A put happens once per report and is rate-limited. Recorded.
12. Recorded as open in PROGRESS:
    - WebKit double upload with a busy second tab (#332);
    - koa, hono and nest frames look like user frames only because the monorepo links the packages' source.
13. Another client's fresh claim ends this client's stale claim: claims belong to the realm (`f656f65c`).

WebView budget: raised under the owner's standing approval to 260 KiB raw / 90 KiB gzip (was 256 / 88). Measured at 264,381 B raw /
90,069 B gzip (`9ce3f92a`). Cost per item, raw / gzip:
- items 1, 2, 4, 5, 6 and 13: +3,041 / +1,074;
- item 3: +82 / +29;
- items 7 and 8: 0.

Round 19 (review findings, consolidated by the coordinator; same branch; §15 ROUND 19). Triage, each finding with what was done:

1. A silent marker IndexedDB uploaded an incident twice: the 2 s timeout answered from the journal, the bundle replay did not find
   the incident there and replayed its staged bundle, and a later load (or the late answer) recovered it again. Real; fixed
   (`99baf900`, e2e `bb8a5c50`):
   - the journal's load says when it is partial (`loadAllStatus()`: `{ entries, complete, late? }`), and the marker store passes
     it on as `hydration`;
   - while the markers are incomplete, the bundle replay DEFERS a staged bundle whose incident is not listed (it stays staged),
     the marker leg gets a read-only capture view, and an explicit `bundleStore` holds back every bundle naming an incident;
   - a late IndexedDB answer runs the dead-sibling recovery again, once, unawaited, skipped after `release()`;
   - one 2 s deadline per launch (it was 2 s for discovery plus 2 s for the siblings' loads).
   Real browsers, uploads per incident, 8 runs per engine and mode (before -> after):
   - hung marker database, 3 loads: Chromium, Firefox and WebKit 8 of 8 twice -> 8 of 8 once;
   - late (5 s) marker database: the same, 8 of 8 twice -> 8 of 8 once in all three.
   Not changed: a bundle database that FAILS to read (not one that is silent) can still cause a duplicate on a later launch; stopping
   the marker leg on it broke recovery around one broken database for good. Bundles an explicit `bundleStore` held back are released
   at the next launch, not by the late re-run.
2. Report attachments must fail open. Real; fixed (`43a5e3e6`): each entry's data is checked once (a string, an ArrayBuffer, a typed
   array or a DataView, at most 64 MiB) and its name (a string, 1 to 255 characters, no control characters, not `__proto__`). A bad
   entry is skipped and told; the report is sent. Before: `null` or a revoked Proxy lost the report, `{ length: 2 ** 32 - 1 }` blocked
   for about 100 s, `{ length: 1e7 }` leaked two unhandled rejections. An unreadable source type is told once.
3. Adapters lost the report on a hostile request-context `attributes`. Real; fixed: the node request-context store's `setAttribute`
   never throws (`491928d8`), and express, fastify, hapi, elysia and nestjs report even when the route stamp fails; hapi always
   finishes the span (`beecfbab`). The root fix is also tested on real Bun.
4. `neutralizeRequest` threw on an attachment entry whose `ownKeys` throws, so an ASYNC `before` lost the whole report to the minimal
   one. Real; fixed (`6ef1fcf6`): that entry alone is dropped, and a source that cannot be copied is the SDK's own. Sync / async parity
   is tested.
5. A tombstone expired with the 7-day TTL, so an incident whose IndexedDB delete never landed came back. Real; fixed (`99baf900`): a
   tombstone is cleared only when its delete is confirmed, and counts against the 256 Ki-unit budget (round 20: tombstones have their own share; one that would exceed it is not
   written, told); over budget, cleanup drops puts (oldest first) before any tombstone. Real browsers, +8 days with Playwright's
   clock: Chromium, Firefox and WebKit 2 uploads -> 1.
6. web-adapter `reportError` read `options.callSiteStack` / `onError` outside its guard. Real; fixed, with an audit of web-adapter,
   webworker, vercel-edge and electron public entry points (`866530ff`, `f9b2295b`, `11ecc021`, `4d0acb91`, `c4297228`). One util
   helper, `readCallerOptions`, reads options once, guarded, and tells an unreadable key once. Found and fixed: `reportError`,
   `setRouteName`, `setViewName`, `recordRenderSpan`, `runWithClient`, `hasClientOrPendingLaunch`, `resolveClient`,
   `getPerformanceApi`, util `resolveTimeOrigin`; webworker `launch`, `relaunch`, `withBugseeEvent`; vercel-edge `launch` /
   `launchEdge`, `relaunch`, `relaunchEdge` (rejected before starting), `rememberEdgeLaunch`, `captureEdgeError`, `runInEdgeContext`
   (rejected before the handler ran), `requestAttributes` (threw out of `withBugseeFetch`), `resolveWaitUntil`, the edge request-context
   store; electron `launchMain` (an unusable `ipcMain` threw after the node client registered: now told, main keeps its capture),
   `launchRenderer`, `registerBugseePreload`, `installNativeCrashReporter` (new `onError` option).
   Not changed (owner call): builders that take required collaborators still throw on `null` (`buildWorkerEnvironment`,
   `buildEdgeEnvironment`, electron `createElectronMainReceiver` / `createElectronMainControl` / `createElectronNativeCrashSource` /
   `createElectronRendererCaptureStore` / `createCapturePageVideoSource` / `createDisplayVideoSource` / `encodePixelVideo`): there is
   no empty object to return and no `onError` to tell. Core's `addReportAttachment` (used inside `before`, which contains its throw)
   and the carrier-level `getStatus` (its optional global-object argument) also throw on a hostile argument; recorded in PROGRESS.
7. Every public Client method fails soft. Real; fixed (`6ef1fcf6`): `log`, `addBreadcrumb`, `event`, `trace`, the filter setters,
   `setReportHandler`, the report handler's hooks (`reportHook`), `flush` / `stop` timeouts. `client-public-api.fuzz.test.ts` runs
   every public method and argument position against 13 hostile values.
8. Test gaps (a) to (e): the crash-upgrade `listCopy` sent lists and tell, a revoked-Proxy `before` in full, direct claim tests
   (`6ef1fcf6`), the journal's default `clearTimeout` and never-settling loads (`99baf900`).
9. The request-field fuzz was written by hand. Fixed (`6ef1fcf6`): it is driven from the types (`Record<keyof T, true>` maps fail
   `tsc` on a field nobody fuzzes) and covers getters and a keys-throwing Proxy. A request or report id VALUE set after `before` is
   inert (the client keys by its own id): documented in the test.
10. Docs: PROGRESS's stale `setAttribute` line (FIXED, round 18) and superseded round-14 line; the "one issue" wording (two: the
    worker hashes `handled`) in code, README, PROGRESS and §15; this file's header; the `upload` wrapper's `#private` getter (it was
    told as unreadable: options are now read with the app's object as `this`).
11. UNSURE items:
    - `forget` after a failed `logException`: kept, belt and braces (equivalent on every reachable path).
    - The marker signature's explicit throw on a string list: kept for clarity (a string has no `.map` either); recorded as
      equivalent.
    - `recordOrValue` old-value mutant: equivalent behind the guard; recorded.
    - The default `clearTimeout` assertion: added (`99baf900`).
    - The `j-norace` mutant, caught only after 151 s: the journal tests no longer await a load that may never settle; it is caught in
      0.6 s.
12. Recorded only (PROGRESS open items):
    - a TOTAL IndexedDB hang (the bundle database too): Chromium and Firefox still lose the report on the second load;
    - localStorage blocked or over quota on Chromium: 0 to 1 of 3 incidents recovered;
    - the customer esbuild ESM entry is 271,308 B raw / 93,484 B gzip (no budget).

WebView budget: raised under the owner's standing approval to 264 KiB raw / 91 KiB gzip (was 260 / 90). Measured at 267,840 B raw /
91,139 B gzip (`6ec1514a`). Cost per item, raw / gzip:
- item 2: +791 / +346;
- items 4, 7, 8, 9 and 10: +2,668 / +724;
- items 1, 3, 5 and 6: 0 (not in the WebView).

Round 20 (review findings A, B and C, consolidated by the coordinator; same branch; §15 ROUND 20). Triage, each finding with what
was done:

1. C1, a FAKE typed array in an attachment: `attachments.ts` checked only `instanceof Uint8Array` and trusted `byteLength`, and SDK
   attachments went to the zip writer unchecked. A prototype spoof lost the report with 2 to 3 unhandled rejections, a lying `length`
   blocked 30 to 125 s, a Proxy hung, a lying `byteLength` let 70 MiB past the 64 MiB limit. Real; fixed at the root (`770099fd`):
   ONE normalisation point, core `attachment-data.ts`, reads a value's buffer, offset and length only through the built-in getters
   saved at module load (`Reflect.apply`; a spoof or Proxy throws there and is refused as "not bytes") and copies the bytes once
   under the bound. Used by SDK and user attachments, the report copy, the marker / IPC / WebView hop and the content hash. A bad
   entry is dropped and told with an accurate reason; legitimate data is byte-identical (sha-checked on node, Bun and the browser
   e2e `attachment-data.browser.e2e.ts`). Hostile getters are read zero times (read-count tripwires).
2. A1, attachment types lost after a JSON hop: `encodeAttachments` base64-encoded only a `Uint8Array`. Real; fixed (`770099fd`): the
   same normalisation, bytes travel as `dataBase64`, a refusal as `dataRefused` (told and dropped on decode). ArrayBuffer, DataView,
   Uint16Array, a pooled Buffer and a cross-realm Uint8Array come back byte-identical.
3. C2, a request context with a throwing accessor lost the report on every node adapter and on Bun (`{ ok: false }`, no `onError`);
   a revoked trace lost it; a non-string `contextId` failed the collector schema. Real; fixed (`352feadb`): core `readContextIds` /
   `readContextString` read each field once, guarded; only the broken field is dropped, told once. The capture aggregator tells a
   throwing `getContext` once. Reviewer `ctx20` (7 node adapters, nestjs in 3 modes, elysia / hono / express on Bun): 9 of 10
   reports -> 10 of 10.
4. C3, the edge request-context store's `setAttribute` threw "object is not extensible" into the app on frozen attributes. Real;
   fixed (`ebd1b68f`): dropped, told once per store (vercel-edge, re-exported by cloudflare).
5. `readCallerOptions`: (a) an own `__proto__` key became the result's prototype (a revoked-Proxy `__proto__` threw synchronously
   out of seven launch entries); (b) `for...in` missed prototype getters (`#private`-backed included) and non-enumerable keys. Real;
   fixed (`78891fab`): `__proto__` skipped; own and prototype-chain names (up to `Object.prototype`), non-enumerable included, each
   read once with the object as receiver.
6. A2, tombstones never expired: with IndexedDB deletes always failing every report left a permanent tombstone, and after 2,943
   reports every put was refused. Real; fixed (`4d167a2e`): tombstones have their OWN share (`maxTombstoneChars`, 128 KiB, on top of
   the puts' 256 KiB; both in UTF-16 units), the oldest tombstones make room (told once) and never a put, the sweep bounds each kind
   separately, and a tombstone expires when a COMPLETE load shows its key absent from IndexedDB (a partial load never clears one).
   The +8 and +30 day browser cases give 1 upload in all three engines. 4,000 reports, every put journaled.
7. WebKit late / hung marker database still duplicated in the racy reload driver. The confirmed cause (instrumented every upload
   path) was neither suspect: load 1's recovery uploaded once in every run. The second copy came from LOAD 0, the page that left:
   its cancelled upload's retry (10 s backoff) still ran, and through the WindowProxy its timer and `fetch` were the next page's
   (its own `document` differed from `globalThis.document` on every such request). The late database mattered only by keeping load
   1 open past the retry. Not only the unload race (#332): fixed (`5a27bd7d`): `createFetchTransport` refuses every request of a realm
   whose `document` is no longer `globalThis.document` (a retryable failure, so the marker stays and the next page recovers it once).
   Reviewer driver, LOAD3=1, N = 16 per case, incidents uploaded twice (before -> after):
   - WebKit: baseline 1 -> 0, marker database 2.1 s late 12 -> 0, all IndexedDB 5 s late 13 -> 0, hung 9 -> 0;
   - Chromium and Firefox: 0 -> 0 in every case.
   E2e: "a page that leaves mid-upload" in `marker-journal-recovery.browser.e2e.ts` (racy; round 21 measured it: without the check WebKit uploads 18 of 96 incidents twice, so 8 runs passed without the fix about 19 % of the time. Round 21 runs it at 16 incidents and adds a deterministic case, see round 21 item 7).
   Open: a departed page can still reach the next page's `indexedDB` and timers; only network requests are refused.
8. Test gaps and mutants:
   - `ba-ctrl-7f` (DEL in a name) and `ba-str-ge` (the exact 64 MiB boundary, string and binary) killed (`770099fd`);
   - `c-handler-nofn` (a function handler with hooks) and `c-wire-ts` (a filter returning a non-finite timestamp) killed (`4a13b2a3`);
   - `j-told-every` was a survivor, now caught in 2.2 s; `j-silent-rewait` (was 271 s) and `k-await-late` (was a 300 s hang) fail at
     3 ms and 2.0 s, every silent-database await bounded to 2 s (`d57580cc`);
   - B4: the hostile-fields fuzz derives attachment entry fields from `ReportAttachment` / `ReportAttachmentInput`, so `mimeType` and
     `fileName` are fuzzed and a new field fails `tsc`; the header now names the covered types (`4a13b2a3`).
9. The string size limit counted UTF-16 characters. Decision: ENFORCED ON UTF-8 BYTES. A string longer than the bound in characters is
   refused unscanned (its UTF-8 size is at least its length); otherwise its exact UTF-8 size is measured without allocating and
   compared with `>`. Exactly 64 MiB is accepted, one byte more refused, multi-byte characters across the boundary tested
   (`770099fd`).
10. Size bounds: a 50 MB error message gave a 100 MB request.json. Fixed (`770099fd`): `summary`, each label and signature, the email
    and the origin are cut at 1,024 characters, `description` at 65,536, at a character boundary with `… [truncated]` (cut before the
    stack scrub, never over the bound). The reviewer's repro: 104,859,898 -> 68,732 bytes. Broken-attachment messages say what happened
    (not bytes, over the limit with the size, no data, malformed, unnamed). Not changed: `events.user` and logs.
11. Changesets: `.changeset/stackless-followup-hostile-input.md` covers rounds 19 and 20 (minor: core, util, electron, web-adapter;
    patch: every other package whose public behaviour changed).
12. Docs: PROGRESS said a MARKER database that fails to read can still duplicate; it is a BUNDLE database (a marker read failure only
    defers unlisted bundles). The journal budgets are in UTF-16 units (256 KiB of units is up to about 512 KiB of storage). This
    entry, PROGRESS and §15 ROUND 20.
13. Recorded: with IndexedDB deletes always failing, 1,472 tombstones (89 characters each) fill the 128 KiB share; the oldest then
    makes room, so a long flood loses the oldest deletes' protection, never a pending marker. `neutralizeRequest` with an own
    `__proto__` key: fixed (it skips the key, `770099fd`).
14. Audit sweep, holes found and fixed with regression tests:
    - node `http-interceptor` `chunkToBuffer`: a lying chunk threw out of `req.write` / `req.end`, and an own `length` of 0 slipped past
      the body cap; now `cant_read_data` (`4937cf3e`);
    - capture `fetch-interceptor`: a lying response-stream chunk was an unhandled rejection; now `cant_read_data` (`4937cf3e`);
    - electron pixel video: a spoofed encoder output reached the zip writer; now a plain view or dropped (`4937cf3e`);
    - adapter-kit `traceMetaTag` and node trace propagation read the context's trace unguarded (the meta tag was an HTML injection);
      now read once and propagated only as W3C ids (`b04dfc34`);
    - every remaining public entry read its options raw: node, bun, cloudflare, the 7 server adapters, the umbrella, browser
      launch / relaunch, nextjs / sveltekit / astro / nuxt entries, react / vue / angular / solid / svelte helpers, the webview
      launch; now `readCallerOptions` (`d5fb2843`, `e44fc840`).
    Checked and fine: core `bundle-body`, `durable-upload-pipeline`, `crash` `isOpaque`; node-utils rings and storage; capture ws,
    beacon and xhr; browser-utils idb and journal; webview host bridge, webworker, cloudflare and vercel-edge byte reads.
    Open: nested option objects (replay, canvas, performance configs) are read raw by their consumers; the node and edge stores'
    `setUser` / `setTrace` are unguarded.

WebView budget: raised under the owner's standing approval to 267 KiB raw / 92 KiB gzip (was 264 / 91). Measured at 270,452 B raw /
92,066 B gzip (`5d5d6678`). Cost per item, raw / gzip:
- items 1, 2, 9, 10 and 13: +1,179 / +509;
- items 3 and 5 and the item 14 sweep: +1,433 / +418;
- items 6, 7 and 8: 0 (not in the WebView).

Round 21 (review findings, consolidated by the coordinator; same branch; §15 ROUND 21). Triage, each finding with what was done:

1. REAL (new in round 20): `readCallerOptions` hung forever on a Proxy whose `getPrototypeOf` returns itself, or a fresh Proxy per
   level (no depth cap or visited set). It hung node / bun launch, `launchEdge`, the umbrella launch, express `requestHandler`, hono,
   electron `launchMain`, and blocked the page in browser launch in all three engines. Fixed (`e113d388`): a visited set and
   `MAX_OPTION_LEVELS = 64` (the options object and 63 prototypes, `Object.prototype` not counted, checked first so a legitimate
   64-level chain is read whole). A circular or deeper chain is no options, and the options' `onError` is told when one guarded read
   reaches it. Calls with a key list never walk. Tested with trap-count tripwires in util, node `launch` / `relaunch`, the four express
   entries, and `options-walk.browser.e2e.ts` (three engines; on the base code the trap counts reach the tripwire in all three; a real
   64-level chain uploads through its deepest-level endpoint). Sweep: every `readCallerOptions` call site and every other prototype or
   own-key walk on caller values is bounded (key-list calls never walk; `client.ts` option and report-field reads one level; `isPlain`
   one guarded `getPrototypeOf`; `bounded-json` depth, budget and ancestors; cause chains depth-limited; `cloudflare/instrument-class`
   one level; `deep-merge` unused).
2. REAL (since round 19): `errorText` read `error.message` unguarded, so an Error whose `message` getter throws lost the report
   (`upload` -> `{ ok: false }`, no bundle); the same at `crash-wire.ts` and twice in `client.ts`. Fixed (`df6478fb`): one helper,
   core `text-bound.ts` `messageText` (guarded, a non-empty string only, cut at 1,024 characters, never the object's `toString`, else a
   fallback). Attachments fail per entry.
3. A context trace that is not a W3C id reached request.json and failed the upload-contract schema. Fixed (`df6478fb`): ONE rule,
   `w3cId` (exact length, hex, not all zero; upper case lower-cased; else dropped and told once), in `readContextIds`, shared by
   request.json, capture stamping, node propagation, the SSR `<meta name="traceparent">` and `parseTraceparent`. Two round-20
   behaviours changed with it: an upper-case id is propagated lower-cased (was refused), and node no longer propagates an all-zero id.
   request.json is checked against `upload-contract.schema.json` with ajv (`request-context-contract.test.ts`).
4. Unbounded ids and names. Fixed (`df6478fb`): a `contextId` over 1,024 characters is DROPPED and told (a cut id is a different id,
   and two long ids sharing a prefix would merge); an attachment name is cut to 1,024 characters with `… [truncated]`; a `mimeType`
   over 255 (RFC 6838) is ignored, told; `fileName` was already capped at 128. Attribute values (global, request-context, report) are
   at most 1,024 characters, a list's entries counted together (Android `CUSTOM_ATTRIBUTE_MAX_LENGTH_LIMIT`), REFUSED never cut:
   `setAttribute` tells and keeps the old value, the manifest leaves one out, told by count. Open: attribute KEYS are unbounded, and
   Android's 25,600-character total across all attributes is not applied.
5. `encodeAttachments` copied the caller's own `dataRefused` / `dataBase64`. Fixed (`df6478fb`): the encoder never copies `data`,
   `dataBase64` or `dataRefused`; tested through encode, a JSON hop, decode and `buildReportMembers`. Re-checked in this round: dropping
   any of the three names from the exclusion is caught.
6. `readCallerOptions` semantics. Fixed (`e113d388`): (a) an OWN key set to `undefined` stays in the result, so `relaunch({ onError:
   undefined })` clears the kept sink again, as the raw `{ ...kept, ...options }` spread did before round 19 (tested on node and
   browser relaunch); an inherited `undefined` or an absent key is dropped. (b) A function found on a prototype (a class method) is
   bound to the application's object, so `this.#field` works; an own function is passed on unbound, keeping its identity (the guarded
   sink cache and callers' `===`). Not changed: the browser's kept lifecycle listener lives in the carrier, and `lifecycleEventsListener:
   undefined` never cleared it, before or after.
7. The departed-page e2e was weak: measured with the refusal disabled, WebKit uploaded 18 of 96 incidents twice, so 8 runs passed
   without the fix about 19 % of the time (round 20 wrote "2 uploads in 4 of 8"); Chromium and Firefox never run the departed realm.
   Fixed (`7849c8fe`, `1a828518`): the racy case runs at least 16 incidents (about 4 % false pass), and a DETERMINISTIC case
   (`app/departed-frame-browser-scenario.ts`) holds load 0's requests in an iframe, lets load 1 recover the incident, then fails load
   0's request as the navigation would: without the fix WebKit uploads twice in 32 of 32; with it, 1 upload in 16 of 16 in every engine,
   and the departed retry is asserted to have happened on WebKit (the case cannot pass vacuously). The refusal is proven RETRYABLE
   end to end: core's real upload pipeline over the real fetch transport settles `ok: false`, not permanent, not fatal
   (`fetch-transport.pipeline.integration.test.ts`), and the real browser launch over one fake IndexedDB shared by two "pages" keeps
   the bundle staged and recovers the incident exactly once, in both orders (`launch.departed-page.test.ts`). Mutations of the
   refusal (no check, a permanent verdict, KILL_SDK, PUTs only, once only) are caught by both.
8. Surviving mutants, each now caught (re-run in this round): cut-before-scrub in `bounded` (a counting transform sees at most the
   bound); fetch-interceptor `releaseReader` on `cant_read_data` (`cancel` asserted); `readCallerOptions` built with `defineProperty`
   (a setter planted on `Object.prototype` must not run); a function-valued context trace; upper-case hex in adapter-kit (lower-cased,
   as item 3).
9. Changeset levels: `@bugsee/browser-utils` (`createFetchTransport`'s options parameter; `FetchTransportOptions` now exported),
   `@bugsee/vercel-edge` (`EdgeRequestContextStoreOptions.onError`) and `@bugsee/cloudflare` (re-exports the edge surface) are minor
   (`a9b86ddf`); round 21's public changes are in the notes (`464fc0b3`).
10. Recorded (PROGRESS open items): node http body capture can differ from the wire bytes for a chunk that lies about its length
    (`http-interceptor.ts`); a tombstone can in theory be cleared by another tab's complete load while this tab's put is in flight
    (`marker-journal.ts`); bfcache, iframe window reuse and the Electron renderer are not exercised for the departed-page refusal.

Found while fixing, not in the batch: `instanceof` / `isPrototypeOf` is unbounded in JavaScriptCore (Bun, WebKit) on a Proxy whose
`getPrototypeOf` returns itself, so `isGenuineError` (`core/error-like.ts`, `value instanceof Error`) hangs when such a Proxy is
thrown or passed as an error (V8 throws a stack overflow instead). 61 `instanceof` / `isPrototypeOf` sites in `src`. Open, proposed
as a new item. Also seen under full-suite load: `koa-integration.test.ts` "stripped-Error crash ... never an SDK frame" failed once and
passes alone (flaky, not changed); `@bugsee/bundler-plugin-core` "pairing is not quadratic" exceeded its timing ratio once on Node 22.

WebView: 271,440 B raw / 92,414 B gzip (item 2 to 5: +988 / +348; items 1 and 6: 0, the WebView does not import
`readCallerOptions`), within the 267 KiB / 92 KiB budget, which is unchanged.

Round 22 (review findings, consolidated by the coordinator; same branch; §15 ROUND 22). Triage, each finding with what was done:

1. REAL: eight relaunch entries (the umbrella node / bun / worker / workerd / edge-light entries, `@bugsee/bun`, `@bugsee/cloudflare`,
   `@bugsee/nextjs/server`) handed the application's options to `relaunchWith` raw and read `options?.carrier` first: a revoked Proxy
   or a throwing `carrier` getter threw synchronously out of `relaunch()`, and the spread dropped an options class's getters. Fixed
   (`5d23996c`): each reads once through `readCallerOptions` and is async. The sweep of every public entry fixed more raw reads the
   same way (astro, cloudflare, nextjs, nuxt, react `withBugseeProfiler`, remix `createHandleError`, replay `registerReplay`,
   sveltekit). Repo guard `packages/instrumentation-tests/test/caller-options.guard.test.ts`: it scans every public package's
   exported entries and fails on a read of the options parameter other than through `readCallerOptions`, following whole-object
   hand-offs into resolvable callees; exceptions are listed with reasons; probes prove a reintroduced raw relaunch read is reported.
2. REAL: node http-interceptor's ClientRequest `error` listener (added before the application's) read `error.message` /
   `instanceof` / `name` / `code` unguarded, so a throwing getter or a revoked Proxy threw out of `req.emit('error')` and the
   application's listener never ran; a 50 MB message was copied whole. Fixed (`4bf4e572`): `messageText` (guarded, 1,024) and a
   guarded `isAbortError`; the sole-listener re-raise still throws the original value. Sweep of every SDK listener, wrapper and hook
   on an application emitter: node (`2c4995ae`: `response` listener guarded, prepended and transparent, so a response nobody listens
   for is drained again; incoming-server `close`; `Bun.serve`; `warning`), capture fetch / XHR (`0e22451c`), express / koa / nestjs /
   cloudflare / nuxt hooks (`0576f4e6`), trackers / electron / webworker / astro listeners (`80af674e`). `96dd986c`: the node
   hostile-request test answers node 22's own pre-emit read of `req.headers`.
3. REAL: `realmDeparted()` refused every upload of a server / edge app whose DOM shim assigns or replaces `globalThis.document`,
   silently (the reviewer's t8 through `launchEdge`: 0 uploads, `logException` unsettled). Fixed (`3b17fd5d`): only a real window
   realm now departs: the realm's own document must be a `Document` of the realm whose `defaultView` is `globalThis` when the
   transport is built (`defaultView` first, then `instanceof`); otherwise it never refuses. New `FetchTransportOptions.onError`: told
   once per transport when it refuses. `@bugsee/browser` builds its default transport per launch with the app's `onError`.
   vercel-edge and webworker keep the shared `fetchTransport`, which cannot refuse there. Kill-check: with the `defaultView` gate
   disabled, WebKit uploads twice (macOS and Linux). Red at base on Bun (`bun-test/edge-doc-shim.test.ts`, the real `launchEdge`).
4. REAL: `readCallerOptions` bound every function found through a prototype, so an inherited transport lost `acceptsBundleBody`
   (streamed uploads fell back to bytes) and a class-method `onError` was a new function on every read. Fixed (`23171c17`): only a
   class METHOD is bound (a prototype data property below `Object.prototype` with no own keys beyond a plain function's), cached per
   (object, key); a getter's answer and a function with its own keys are handed on as they are.
5. REAL: with a key list, an own function needed `Object.hasOwn`, so a throwing `getOwnPropertyDescriptor` trap silently lost an own
   `onError`. Fixed (`23171c17`): the plain read is kept, unbound, and the options' `onError` is told once.
6. REAL: the node and edge request-context stores' `setAttribute` had no 1,024 bound, and a report attribute left out of the
   manifest let the global / context value of the same key go out as the report's. Fixed (`4bf4e572`): one rule,
   `settableAttribute` (core, shared with the client: refused over 1,024 or not an attribute value, told once per store, old value
   kept, a list copied); a report attribute left out takes its key with it. The browser README and the `setAttribute` JSDoc now say
   "refused", not "cut".
7. REAL: `encodeAttachments` read `data` twice (a getter could answer differently). Fixed (`4bf4e572`): read once, the
   encoder-owned fields skipped unread. `Object.prototype` was recognised by an own `isPrototypeOf` key, so a null-prototype options
   object with one read as no options. Fixed (`23171c17`): by identity, another realm's by shape.
8. (a) `messageText`'s doc said "own message"; it reads own or inherited; the doc is fixed. The retry dedupe keyed on the message cut
   at 1,024, so two messages sharing their first 1,024 characters collided; it now keys on the whole message (`messageKey`, cyrb53 +
   length) (`4bf4e572`). (b) Item 8, test side: the departed-page launch test settles on page B's `stop()` instead of a 50 ms wait
   (`3b17fd5d`; a second enqueue 100 ms later is caught by the new settle and survived the old wait). (c) The deterministic
   departed-frame e2e was run on Linux WebKit (Playwright 1.65.1 noble image, arm64, Docker): the departed retry runs every time
   (8 of 8), so its hard precondition stays on every platform. The WebView budget history in `webview-bundle.e2e.ts` now carries
   rounds 21 and 22.
9. (a) The koa "flaky" test was cwd-dependent, not load-dependent: it failed every time from the repo root and was vacuous per
   package (a frame's `source` is relative to the working directory). Fixed (`9bbce21a`): the koa middleware passes itself as the
   call-site boundary, and the SDK-frame check resolves `source` against the working directory (koa, express, fastify).
   (b) bundler-plugin-core "pairing is not quadratic" compares process CPU time, best of 3 interleaved (`472dc9e7`): ratio 1.76 to
   1.98, 5 of 5 with every core busy; a per-bundle suffix-index rebuild is still caught (6.3x).
   (c) Open, pending an owner decision: `instanceof` / `isPrototypeOf` on a Proxy whose `getPrototypeOf` returns itself never ends in
   JavaScriptCore (Bun, WebKit); 61 sites in `src`, `isGenuineError` among them. (d) Open: attribute KEYS are unbounded, and
   Android's 25,600-character total across all attributes is not applied.

WebView: 272,532 B raw / 92,873 B gzip (+1,092 / +459: items 2, 4, 5, 6, 7 and 8a; item 3 is 0, browser-utils is not in the
WebView), within the 267 KiB / 92 KiB budget, which is unchanged.

Round 23 (review findings, consolidated by the coordinator; same branch; §15 ROUND 23). Triage, each finding with what was done:

1. REAL (regression from round 22, `2c4995ae`): the node:http client's SDK `response` listener was prepended and drained the
   response when `listenerCount('response') <= 1`, a count read INSIDE the listener. An application listener added with
   `prependOnceListener` had already run and removed itself, so the SDK drained a response the application was reading (100,000
   bytes -> 0 on Node 26 and Bun), and `emit('response')` returned true where node returns false. Fixed (`e34418a4`): the
   interceptor adds NO listener to a ClientRequest; it observes `response` / `error` through a per-request wrap of that request's
   own `emit` (`#observeEmit`, marked with `markSdkWrapper`), whose capture can never throw into the emit. Node itself drains,
   throws and returns exactly as uninstrumented. An `emit` that cannot be wrapped leaves the request uncaptured. Tests: body
   byte-identical for `prependOnceListener` / `prependListener` / `on` / `once`, a late consumer, fire-and-forget still drained
   with a one-socket agent not starved, the emit result; on Node (vitest) and real Bun (`bun-test/http-client-listeners.test.ts`).
2. REAL (since `106473d5`): the same in-listener count for `error`: an application handling a request error with
   `prependOnceListener` crashed with an uncaught exception (ECONNREFUSED: handled, then uncaught). Fixed by (1): node decides;
   an error nobody handles throws the same object (a non-Error value as node's own `ERR_UNHANDLED_ERROR`, as uninstrumented).
   Sweep: the same decision was found in the process policy, fixed (`b2456b27`): an application's `process.once('SIGTERM')`
   registered before launch was killed mid-graceful-shutdown (Node exit 143; Bun cut off before the shutdown finished), and a
   `process.once('uncaughtException' | 'unhandledRejection')` handler before launch still exited 1. Wrapping `process.emit` was
   measured NOT to work (node binds a signal's emit when its first listener is added; Bun dispatches process events natively).
   The decision now comes from a Bugsee-owned sentinel listener kept FIRST in line for the event (prepended; put back in front a
   microtask after anything is prepended before it, via `newListener`), which records the foreign listeners before any other
   listener runs (`recordForeignListeners` / `foreignListenersBeforeEmit`, process-policy.ts). It exists only next to a Bugsee
   handler of the same event, is released on `stop()`, never counts as a remaining handler, and is dropped before a signal is
   re-raised. With no host handler both runtimes match running without the SDK (Node 143 / 1 / 1, Bun 0 / 1 / 1). Pinned by
   `once-handlers.e2e.ts` (real node and bun processes, 12 cases) and `bun-test/process-once-handlers.test.ts`. Checked, no
   in-listener count: `http-server-interceptor.ts` `close`, `detection-providers.ts`, `system-events.ts` exit / beforeExit /
   warning, `local-variables.ts`, `event-loop-watchdog.ts`, `packages/bun/src`.
3. REAL: the round-22 guard matched only some entry names and missed app-facing helpers that read options raw and threw into the
   app. Fixed (`8e7fbcb6`): `reportNextError` (rejected despite "never rejects"), `createOnRouterTransitionStart`,
   `attachBugseeOtelProvider`, `createBugseeErrorHandlers`, `recordReactRenderSpan` (options and the profile),
   `captureRemixErrorBoundaryError`, `honoOnError`, adapter-kit `getTraceparent` (behind `getBugseeTraceData` /
   `getBugseeTraceMetaTags` / `getBugseeMetaTagTransformer` / `injectTraceIntoResponse`), `startSvelteRenderSpan`,
   `createBugseeVueRenderMixin`, `createBugseeRenderTracker` (the three render helpers now forward `onError`), `wrapFetchHandler`,
   opentelemetry `createBugseeSpanProcessor` (found by the new guard, `d065f848`). The guard is now exhaustive (`d065f848`),
   correcting round 22's description: it scans EVERY runtime export of every public package (re-exports, `export default`,
   consts holding functions, class constructors, functions returned by factories, callbacks given to an unresolvable factory),
   checks every non-plain parameter whatever its name and every `arguments[i]`, and allows only `readCallerOptions`, `typeof`,
   identity comparison, a call, or a hand-off to a resolvable function that passes the same check. Everything else is on an
   explicit allow-list: 285 `package:export#param` keys under 11 one-line reasons; 16 internal packages skipped with a reason; a
   stale entry fails. Built-in mutation check: 14 guarded entries rewritten as raw reads, each reported under its own key; by
   hand, 16 of 16. Also found by the reviewer's `relaunch-hostile.mts` and fixed (`965bb9f8`): `relaunchWith` given a carrier host
   that cannot hold SDK state (a revoked Proxy, throwing traps, a frozen / sealed object never launched on) ignores it, tells
   `onError` once and relaunches on the remembered host, never writing to a frozen host or options object; `relaunchEdge` falls
   back the same way (Node 33 bad of 220 -> 0; Bun 39 of 260 -> 0).
4. REAL (new in round 22): `@bugsee/browser` built its default transport, and with it the departed-page decision, after awaiting
   an in-flight launch and the device id's IndexedDB open; a page that had begun leaving answered `defaultView === null` and the
   refusal never engaged. Fixed (`7e622385`): built in `launchCore` before its first await. Tests: a fake whose `defaultView`
   turns null after departure (kills per-request and late evaluation), a `Symbol.hasInstance` spy proving `instanceof` is not
   reached when `defaultView` does not match, and a launch whose realm departs during the IndexedDB open (fetch was called 4
   times before the fix). Survivors killed (`0be79041`): `descriptor.value === value` by a get trap that swaps the function;
   `typeof proto.set === 'function'` removed with the `__proto__` check (5c).
5. LOW (`0be79041`, `readCallerOptions`): (a) a class method carrying its own `acceptsBundleBody` is bound (its `#private` works)
   and the bound function carries the method's own keys (copied as descriptors, nothing called). (b) Only a METHOD is bound: a data
   property of a constructor's prototype (a class or an ES5 constructor function, so down-compiled apps keep working) that is not
   itself a class; a function on an `Object.create(proto)` prototype and a class kept as an option keep identity and `.prototype`.
   (c) Another realm's `Object.prototype` is recognised by its shape without `__proto__` (no prototype; own `hasOwnProperty`,
   `isPrototypeOf`, `toString`, `valueOf` functions of those names; own `constructor` named `Object` whose `prototype` is it):
   under `node --disable-proto=delete` a vm realm's built-ins no longer leak as options (tested in-process and in a spawned
   `--disable-proto=delete` node, Node 26 and 22).
6. NIT (`0b1d31ac`, `237099bc`): the fetch wrapper reads the returned value's `then` once and calls that value. The Electron
   ProcessTracker's gone-details are cut at 1,024 on a code point; `@bugsee/trackers` sits below core with no dependencies, so
   core's `cutAt` rule is restated there.
7. NIT (`e34418a4`): the SDK's own `http.route` write is bounded to 1,024 characters (`bounded`), so a long path no longer trips the
   attribute refusal and tells the application's `onError`.
8. INVESTIGATED, no SDK change: `launchEdge` on Bun with happy-dom's GlobalRegistrator "never settling" is the repro restoring the
   runtime's native `fetch` after `register()` while happy-dom's `AbortController` / `AbortSignal` stay. The transport hands a
   happy-dom signal to the native fetch, which rejects it at once (Bun: `TypeError: signal is not of type AbortSignal.`; Node:
   `Expected signal … to be an instance of AbortSignal`); the SDK treats that as any fetch TypeError, a retryable network failure,
   exactly as with an unreachable collector (`logException` pending, `onError` untold). Bisect (globals restored after register):
   none -> 1 upload; `fetch` -> pending; `fetch` + `AbortController` -> 1 upload; `AbortController` + `AbortSignal` -> 1 upload. A
   minimal no-SDK repro rejects in 0 ms. CORRECTION to round 22 (`3b17fd5d`'s message): happy-dom's `GlobalRegistrator.register()`
   sets `document.defaultView === globalThis` (and `window === globalThis`); the departed gate rejects it only because `document
   instanceof globalThis.Document` is false (the document's `Document` is the window's own class). A jsdom-style shim is the
   reverse. The comments in `fetch-transport.ts` and the test names are corrected (`7e622385`).

Open: `instanceof` / `isPrototypeOf` on a self-referencing Proxy never ends in JavaScriptCore (61 sites; owner decision). Attribute
KEYS are unbounded and Android's 25,600-character total is not applied. `@bugsee/node` server-instrument's
`openServerContext` / `openServerRequest` / `runServerRequest` / `startServerSpan` / `getActiveServerSpan`,
`createOtlpTraceExporter` (reads per export) and `getStatus(carrier)` still read their argument raw; they are on the guard's
allow-list (SERVER_INSTRUMENT, EXPORTER, CARRIER). No `arguments[0]` read remains outside the allow-list.

WebView: 272,534 B raw / 92,874 B gzip on the merged tree (+2 / +1; each helper branch measured 272,532 / 92,873 alone); budget unchanged at 267 / 92 KiB.

Round 24 (review findings, consolidated by the coordinator; same branch; §15 ROUND 24). Triage, each finding with what was done:

1. REAL (new in round 23, `b2456b27`): after the host handled the first SIGTERM / SIGINT / SIGHUP with `process.once`, both Bugsee
   handlers stood down and the recording sentinel stayed as the ONLY listener, swallowing the next signal: an app's "Ctrl-C again"
   or an orchestrator's repeated SIGTERM no longer killed the process (Node 26 / 22, Bun: exit 0 after "graceful done",
   listenerCount 1; uninstrumented 143 / 130 / 129, 0). Fixed (`c40b830e`, `8230530b`): `releaseSignalToDefault` drops the
   sentinel whenever no Bugsee handler for the signal remains, on a stand-down as well as before a re-raise, reading the sentinel's
   record first; the next record installs a fresh sentinel; the `newListener` watch leaves with the last sentinel; a stale release
   no longer retires a newer recorder. Tests: unit (node, bun) and e2e double-signal for SIGTERM / SIGINT / SIGHUP (host handler
   before and after launch) asserting listenerCount 0 and death by the signal; the no-host SIGTERM control now asserts 143. With the
   drop removed, all 10 double-signal e2e cases fail on node and bun. After: 143 / 130 / 129 on Node 26, Node 22 and Bun.
2. LOW, RECORDED LIMIT (option (b)): an application `prependOnceListener` followed by a throw or a `process.emit` in the SAME
   synchronous turn reaches the host listener before the sentinel is back in front (it returns one microtask later), so the SDK keeps
   node's outcome for an unhandled event (exit 1 / 143) although the host handled it. Option (a) was measured NOT transparent: on
   Node 26 / 22 the listener methods are inherited and identical to `EventEmitter.prototype`'s, so a wrapper is an own property of
   `process` (visible to `Object.hasOwn` / `ownKeys`, the method identity changes) or a patch of the prototype every emitter shares,
   and `EventEmitter.prototype.prependListener.call(process, …)` bypasses an own wrapper; Bun's process methods are not the
   `node:events` ones. The comment ("nothing is delivered in between") is corrected and the limit pinned by tests (policy, launch,
   Bun). A real signal is never affected.
3. LOW (new in round 23, `965bb9f8`): `relaunchWith` / `relaunchEdge` used the remembered host unchecked; launched on a carrier Proxy
   revoked later, `relaunch({ carrier })` told onError "using the remembered host" and rejected with the engine's revoked-Proxy
   error, and so did a plain `relaunch()`. Fixed (`f8e7bbb0`): one rule, core `relaunchHost` (shared with `relaunchEdge`): the told
   host if usable, else the remembered host if usable, else `globalThis` when none is remembered. DEVIATION from the batch's
   "relaunch on a fresh in-memory host": a dead remembered host held the app token and the client, so a fresh host could only fail
   as "called before launch()" and `globalThis` could restart an older, different launch; the relaunch therefore REJECTS with its
   own error ("the carrier host the last launch used cannot hold the SDK state any more"). onError says what is really used
   ("using the remembered host" / "using the global host" / "the remembered host cannot hold it either"). astro picked its relaunch
   host the same unchecked way and now uses `relaunchHost` (`ec123f56`); no other package does (grep). Open: a LAUNCH on an
   already-revoked carrier still throws the engine error from core's launch path (e.g. node `launch('tok', { carrier: revoked })`).
4. NIT (`7649930b`): the node:http client's per-instance wrappers were own ENUMERABLE keys: `emit`, and with body capture (the
   default) `write` / `end` and the response's `push`, so `Object.keys`, a spread, JSON and `util.inspect` listed them. `setOwnMethod`
   defines an inherited method's wrapper as an own non-enumerable, writable, configurable property; an own property already there is
   assigned, keeping its attributes. A prototype `emit` patched after a request exists is shadowed on that request (as before). Also
   found: a request that cannot take the body wrappers (non-extensible, read-only `write`) threw out of `http.request`; it is passed
   through, body uncaptured. Parity tested on Node (unit and a real request) and Bun.
5. DOC (`e1025ff4`): which shapes `readCallerOptions` binds, checked against real compiler output (TypeScript 5.9 ES5 `__extends`,
   Babel 7.26 preset-env spec and loose) and `util.inherits`. Bound: class methods (also on a Proxy-wrapped class's instance),
   in-place extended ES5 prototypes, TS / Babel ES5 output, `util.inherits`, a replaced prototype that sets `constructor`, an
   `Object.create` child that resets `constructor`. Not bound: own methods of an `Object.create(Base.prototype)` child without a
   `constructor` reset (the base's methods still are), a prototype replaced by an object literal without `constructor`, an inherited
   or accessor `constructor`, a Proxy used as the prototype. Contrary to the batch's (c), a Proxy-wrapped class or a native
   constructor (`Map`) kept as an option ON a class prototype IS bound and loses its `prototype` (the class test reads source
   text); a non-writable-`prototype` test instead would stop binding every frozen ES5 method, so this is documented as the
   trade-off. In the JSDoc; pinned both ways in `read-options.es5.test.ts`.
6. TEST GAPS: (a) `??=` vs `=` on the sentinel record is caught (two emits with different foreign counts; node and Bun).
   (b) the emit wrapper's `markSdkWrapper` registration is pinned (node's `ERR_UNHANDLED_ERROR` made inside emit; a throwing app
   `response` / `error` listener): removing it is caught. (c) H5 (receiver) killed (`.call(other)`, `Object.create(req)`); the new
   survivors `original.apply` / `.call` killed by an original with its own throwing `apply` / `call`. H9: its definition was not in
   the batch's materials; the two candidates found (`[event, ...args]` vs `arguments`; descriptor `!== undefined` vs
   `Object.hasOwn`) are equivalent by construction. U4 killed (`2a863aab`, `83a779bf`): the bound function's own `length` /
   `name` are pinned, and no `arguments` / `caller` are copied (Node 22's sloppy functions carry their own).
7. SDK FAULT, fixed (`53ee22b5`, `566f9564`, `a25a5337`): with an unreachable endpoint, a crash the host survived kept Node / Bun
   alive ~70 s (uninstrumented: ~50 ms): core's upload retry back-off sleep was a ref'd timer (3 retries, ~10 / 20 / 38 s; since
   `62b2799a`, not new in round 23; independent of `once` / `on` and of before / after launch). Retry back-offs are now unref'd;
   `UploadPipeline.hold()` refs them while someone awaits delivery: a `flush()` / `stop()` caller until its answer (its timeout
   included), or the application's own `logException()` / `upload()` / `prepareUpload().send()` promise until it settles. Reports
   the SDK files itself (detected crashes, adapters) never hold. Node's clean-stop observer uses the internal `stopDrain()` (observes
   without holding); the node crash flush runs only before an exit. Nothing is lost ONLY WITH A DURABLE QUEUE (corrected in round 25,
   item 1): e2e "a report still retrying when the host has nothing left to do" (node and bun, disk store) exits by itself with 0
   uploads, and the next launch uploads the report exactly once; a ref'd back-off makes it fail. Without a durable queue (memory store,
   `recover: false`, a failed staging write) round 24 LOST such a report; round 25 holds the back-offs of every bundle that is not
   persisted. After: ~1 s on Node 26 / 22 / Bun. Trade-off: a fire-and-forget `void client.logException(e)` from app
   code still holds until its retries end (~70 s), as before; an awaited call cannot be told from a non-awaited one.
8. RECORDED (pre-existing, measured on Node 26 / 22 / Bun, unchanged): (a) a library's `process.emit('SIGTERM')` with the SDK as the
   only handler exits 143, where uninstrumented it returns false (a manual emit cannot be told from a real signal); (b) signal-exit
   v4 `onExit` registered BEFORE launch sees `(0, null)` instead of `(null, 'SIGTERM')`; registered after launch it now matches
   uninstrumented; (c) `process.listeners('SIGTERM')` shows the sentinel and two SDK handlers (`[sentinel, host, systemEvents,
   flush]`), and the host's listener is no longer first. Inherent to listening on the process.
9. The caller-options guard: `withBugseeFetch#client` and `withBugseeEvent#client` moved from SEAM to a new reason, CLIENT_HANDLE (the
   launched client the app passes back: never read at wrap time, every use per invocation guarded), verified by reading and a
   hostile-handle run (`428a5105`).

WebView: 272,740 B raw / 92,959 B gzip (+206 / +85, item 7's hold and unref in core), within the unchanged 267 / 92 KiB budget
(about 0.65 KiB raw / 1.2 KiB gzip headroom left).

Round 25 (final, narrow; review findings consolidated by the coordinator; same branch). Triage, each finding with what was done:

1. REAL (regression from round 24, `53ee22b5`): a report the SDK files itself was LOST when there was no durable queue and its first
   upload attempt failed (one 503): a crash the host survived, `exitOnUncaught: false` with no host handler, http-error reports, and
   rejections under `unhandledRejections: 'warn'` / `--unhandled-rejections=warn`. "No durable queue" means `capturedDataStore:
   'memory'`, `recover: false`, a default root that fell back to memory, or a staging write that failed. The process ended on its own
   in about 0.1 to 0.3 s with 0 uploads (Node 26 / 22 and Bun); before round 24 it was delivered after the first back-off (~10 s).
   Fixed (`4ad60b67`): the durable wrapper tells the pipeline per bundle whether it is persisted (`UploadHint.persisted`: the staging
   verdict, true / false / the write's promise; true for recover / pump replays), and the upload pipeline holds the back-offs of every
   upload whose bundle is not persisted until it settles, or until its write answers true. Chosen over "unref only in durable
   pipelines" because it is right per bundle (a durable launch whose staging write fails still holds that report) and adds no new
   mechanism (one more holder of the counted `hold()`).

   | runtime | store | pre-round-24 (`NOUNREF=1`) | round 24 | round 25 |
   |---|---|---|---|---|
   | Node 26 | memory | 9.3 s, 1 upload | 0.30 s, 0 (lost) | 9.5 s, 1 upload |
   | Node 26 | recover:false | 10.6 s, 1 | 0.17 s, 0 (lost) | 10.6 s, 1 |
   | Node 26 | disk | 10.5 s, 1 | 0.19 s, 0; next launch 1 | 0.18 s, 0; next launch 1 |
   | Node 22 | memory | 11.2 s, 1 | 0.36 s, 0 (lost) | 10.7 s, 1 |
   | Node 22 | recover:false | 9.8 s, 1 | 0.20 s, 0 (lost) | 10.4 s, 1 |
   | Node 22 | disk | 11.0 s, 1 | 0.22 s, 0; next launch 1 | 0.22 s, 0; next launch 1 |
   | Bun | memory | 14.1 s, 1 | 0.20 s, 0 (lost) | 11.1 s, 1 |
   | Bun | recover:false | 14.1 s, 1 | 0.10 s, 0 (lost) | 10.9 s, 1 |
   | Bun | disk | 14.5 s, 1 | 0.10 s, 0; next launch 1 | 0.10 s, 0; next launch 1 |

   The audited paths (`exitOnUncaught: false`, http-error, `'warn'` rejections on Node) follow the same pattern: lost in round 24
   without a durable queue, delivered after ~10 s in round 25, disk unchanged. Fire-and-forget, awaited, `stop()` / `flush()` flows are
   unchanged. The exact condition, now: a report is never lost by the process ending on its own, unless the durable queue confirmed
   its bundle on disk, in which case the process may exit and the next launch on the same data folder uploads it exactly once.
   Tests: core unit and integration, node `launch.test.ts` (memory, recover:false, disk), `bun-test/retry-hold.test.ts`, e2e
   `once-handlers.e2e.ts` (`eb47fefc`: disk, memory, recover:false, exitOnUncaught:false on node and bun; round 24's pipeline fails
   the three without a durable queue). 25 mutants on the new code, all caught; "always hold" is equivalent in the node / e2e tests
   (node stages crash bundles asynchronously) and caught by the core unit tests.
   Known, OLDER, not fixed: on Bun a rejection that is the process's last event exits at ~30 ms before the SDK attempts any upload, in
   every mode (also before round 24); the disk store recovers it at the next launch, a memory store loses it.
2. TEST GAP (`3de2bb55`): `relaunchEdge` remembering the launch on the told (dead) carrier instead of the host it ran on passed every
   test. New case: launch on a host with seam A remembered, `relaunchEdge({ carrier: <revoked Proxy | frozen object>, launch: B })`:
   B ran, the host's `edgeLaunch` is B, and the next plain relaunch runs B. The reported mutant and 3 more are caught.
3. NITS (`4ad60b67`, `eb47fefc`): (a) the always-true `uploadsAfterSeed === 0` is gone; the seed points at a 503 front that counts
   requests (disk: exactly 1 attempt, 0 delivered). (b) The double-signal cases moved to "a second signal while a host once handler
   shuts down slowly". (c) The `holders === 1` / `=== 0` equivalents are restructured away: `hold()` and its release re-apply ref /
   unref to every pending timer, and a release is spent once.
4. Docs: this entry; round 24's "Nothing is lost" corrected to the durable-queue condition; the changeset names `UploadPipeline.hold?()`
   and `UploadHint.persisted`.

WebView: 272,740 B raw / 92,959 B gzip, unchanged from round 24 (the upload pipeline is not in the IIFE); budget unchanged at 267 /
92 KiB, about 0.65 KiB raw / 1.2 KiB gzip of headroom.
