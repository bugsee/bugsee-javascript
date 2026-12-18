# Registering a JavaScript (formerly "web") build

Status: **BUILT (slices 1–4), 2026-09-23.** Written 2026-09-19. Closes §6 of
`docs/review/cli-js-flows.md` ("there is no build record for a web build").

> **What shipped, and where it departs from the design below** — read this first.
>
> - **The format is `js`, not `web`** (renamed 2026-09-23 in bugsee-appserver#44, before anything
>   was rolled out, so no data migration). A format names the ARTEFACT — Android's `aab`/`apk` are two
>   packagings of one platform, iOS's `ipa` a packaging — and a JavaScript build's artefact, bundles
>   plus maps, is the same shape whatever it runs on. This plugin registers browser bundles, SSR
>   server bundles (Vite `build.ssr`, Next/Nuxt server), Cloudflare/Vercel edge workers (esbuild),
>   bundled Node services and Electron's main process alike; `web` described only the first. The
>   runtime already lives on the APPLICATION (`type: javascript` with subtypes `browser`, `node`,
>   `service-worker`, …). If a build ever needs its own runtime — for instance to keep a client and a
>   server bundle of one package out of the same size baseline — it should be a separate field the
>   bundler states exactly (webpack `target`, esbuild `platform`, Vite `build.ssr`), never the format.
>   Unbundled Node/Bun (tsc, tsx) and Deno never reach this path: no bundler hook runs.
>   "Web build" throughout the ORIGINAL design below means this JavaScript build. The file keeps its
>   name because merged code in bugsee-appserver and bugsee-cli links to it.
>
> - **Four repos, not two.** The design put the `format: web` change in the CLI. The CLI never
>   validates `format`; it forwards the payload. The appserver's Build schema did, with
>   `enum: ['aab','apk','ipa']`, so a web registration failed Mongoose validation and was never
>   recorded — **bugsee-appserver#42** added it (as `web`, since renamed — see above) and derives the
>   baseline allowlist from the enum. **#43**: four MCP build tools restated the old list, so one web
>   build broke `list_builds` for its whole application; every consumer now reads
>   `dao.builds.getSupportedBuildsTypes()`.
>   The viewer's build list drew every non-`ipa` build as Android — **bugsee-web-viewer#64**.
>   CLI: **bugsee-cli#52** (register-only), released in **0.7.12** (bugsee-cli#54).
> - **D1 was not actually blocked.** The appserver treats `uuid` as an opaque dedup key — unique
>   index `(organization, application, uuid)`, replace-then-create, `uuid.v4()` when absent — and
>   nothing joins a crash to a build on it. So the only contract is "stable across a rebuild of the
>   same output". Built as designed with two refinements: the ids are read from the **bundles'**
>   `//# debugId=` comments rather than the maps (the maps are deleted after upload, so reading them
>   would force registration to run first — a privacy-ordering hazard), and the build id lives in its
>   **own** UUIDv5 namespace derived from the debug-id one, so the two kinds of id cannot collide. With
>   no ids (no maps, or a dry run) it falls back to the build's identity, as Android falls back to
>   manifest+variant. `build-id.ts`, `debug-ids.ts`.
> - **D2's signals were corrected against the bundlers' source.** Vite: resolved `isProduction`, not
>   `mode === 'production'` — `vite build --mode staging` defaults NODE_ENV to `production` and is a
>   production build. webpack: an UNSET `mode` is production — webpack never writes the default back to
>   `options.mode` but builds with `production = mode === "production" || !mode`
>   (`lib/config/defaults.js`), so reading the field alone would have skipped those builds.
> - **D3 starts at the build output**, not the process cwd: the nearest package.json above
>   `apps/site/dist` is the package that built it, while cwd in a monorepo is usually the workspace
>   root. `projectRoot` overrides it.
> - Verified end to end against the real 0.7.12 binary and a local mock collector: a dry run makes no
>   request; a real one makes exactly one `POST /v2/apps/<token>/builds` with the payload plus the
>   CLI's own `request_artifact_upload: false`.
>
> **Client + server outputs of one release register ONE build (#412).** Registration is still decided per
> OUTPUT DIRECTORY, but a Vite output that states it is a server (SSR) one (`consumer === 'server'` /
> `build.ssr`) no longer registers when a client output of the same lineup (token, endpoint, version,
> build, package, configuration) does: SvelteKit, Astro, React Router/Remix and Nuxt run both in one process
> and used to leave two `js` builds with different ids in one lineup. Client-first, as Next.js does it. A
> server output is HELD (`build-lineup.ts`) and registers when the process runs out of work (`beforeExit`)
> only if no client output claimed the lineup, so a server-only `vite build --ssr` keeps its record (a
> failure there sets the exit code). The role is the environment's `consumer` (Vite 6+), else `build.ssr`;
> a watch build states none and registers every build as before. A lineup registers at most ONE client output (SvelteKit builds a service worker as a second client output into the same directory). A client output with no stamped bundle (an Astro client pass without islands) registers a waiting server output that has ids instead of itself, at once (Astro exits with `process.exit`, which skips `beforeExit`); the ids are read when an output is written, not at the end. A build that will not register (`registerBuild: false`, non-release) states no role and reads nothing. A held server registration is made at the deterministic end of the build where there is one: the plugin's `buildApp` hook (`order: 'post'`) flushes it once an environment of that builder has written, which covers the frameworks that drive Vite's builder themselves, including those whose CLIs end with `process.exit(0)` (verified in their CLIs; Astro 6+ builds through `createBuilder`; Astro 5 builds through legacy `build()`, where `@bugsee/astro`'s `astro:build:done` flush is the end-of-build step (it only matters when the integration is installed yet no client script is injected, since the integration normally injects one and the client output then registers): `astro`, `@react-router/dev` and `@remix-run/dev` end with `process.exit(0)`; SvelteKit builds through the Vite CLI, and Nuxt and the Vite CLI do not exit explicitly). The flush waits while the builder still has a client-consumer environment that was asked for and is not built (a later plugin's post hook builds it: SvelteKit's service worker, `@cloudflare/vite-plugin`); then the client output claims the lineup, or `beforeExit` makes the record. Otherwise it is made at `beforeExit`. A client-consumer environment other than the default `client` (SvelteKit's service worker, which is still built when every page has `csr = false`) is treated like an empty client: it registers a waiting server output with ids, not itself. Limits: a SERVER-ONLY build driven by legacy `build()` calls (no builder, so no `buildApp` hook) in a process that ends with `process.exit()` (or never runs out of work) does not register, and says so on stderr (for example Astro 5 with `@bugsee/vite-plugin` but WITHOUT `@bugsee/astro`, on a site with no client script; a regression against the old register-at-write, accepted: at write time a later client output cannot be ruled out, and registering then would bring the double record back for every server-first legacy flow); a failed client registration (`failOnError: false`) is not retried with the server output. A held registration's `artifact_size` is measured when the output is written (#448), so it survives the framework removing the directory before the flush; the trade-off is that an output written into the SAME directory later, with no `artifactFiles` list to scope the walk, is not counted (the old flush-time read would have counted it, but also any sibling's files), and a role-stated output that is later dropped still paid for one directory walk. Source-map upload
> is untouched: every output directory still uploads. Not covered: client and server built by SEPARATE
> processes (two npm scripts) are two builds, each registered by its own process.

> **Follow-up (resolved, #183).** `@bugsee/bundler-plugin-core` now depends on `@bugsee/cli ^0.9.0`
> (the deprecated `@bugsee/bugsee-cli` pin that blocked this is gone).

Product direction (2026-09-19): **a web build SHOULD register a build, and by default only a release
one.** The Android Gradle plugin and the iOS agent are the reference for both the principles and the
wire shape; this document records what they actually do, what translates, and what has to be built
before a JS build can register at all.

## 1. What the reference implementations do

Read from `android/gradle-plugin/src/main/kotlin/...`, `ios/.../BugseeAgent`, and the CLI they both
drive. Citations are to those repos.

**Registration is ON by default, gated only on "release-like".** Neither platform asks the integrator
to opt in, neither gates on CI, and neither gates on a token being present (the CLI rejects a missing
token itself).

| | Android | iOS |
|---|---|---|
| release test | `!buildType.isDebuggable` (AGP's own flag), name fallback `!contains("debug")` — `BugseePlugin.kt:1139-1150` | `$CONFIGURATION` lowercased **starts with** `release` — `BugseeAgent:3801-3807` |
| override | `buildInfo.allBuildTypes = true` (default false) | `BUGSEE_BUILD_INFO_ALL_CONFIGURATIONS=1` |
| master switch | `buildInfo.enabled` (default **true**) | `BUGSEE_BUILD_INFO_ENABLED` (default **on**) |
| extra gate | — | archive only (`ACTION == install`), unless `BUGSEE_BUILD_INFO_ALL_ACTIONS=1` |

**Shipping the artifact's BYTES is a separate feature, default OFF.** `sizeAnalysis.enabled` /
`BUGSEE_SIZE_ANALYSIS_ENABLED` is what becomes `request_artifact_upload`. Registration without bytes
is the normal case.

**A failed registration never fails the build.** Android logs and swallows
(`BundleUploadTask.kt:770-772`); the iOS agent double-forks into a detached daemon before doing
anything, so it *cannot* fail the build. The single deliberate exception is a size-check FAIL, and it
runs AFTER the upload on purpose so the failing build still lands server-side.

**The payload** (`BundleUploadTask.kt:599-641`, `BugseeAgent:3899-3974`):
`{uuid, package_id, version, build, build_configuration, format, artifact_size,
request_artifact_upload, has_mapping?, vcs?, build_metadata?, request_*_upload?,
dependencies_summary?}`, with `dependencies.json` / `timings.json` as sidecars.

**Dedup is server-side on `uuid`** — "replace-then-create", which is why the registration POST is
retried on transport errors but never on a 5xx (`upload/build.rs:276-279`). Android's `uuid` is
deterministic (derived from `mapping.txt`, else manifest+variant+plugin version), so a rebuild of
identical bytes replaces rather than duplicates. iOS's is the linker's `LC_UUID`, so a rebuild makes
a new record. **Android's determinism is the property to copy.**

**`--sidecar NAME=PATH`** is the designed extension point — the worker tolerates unknown entry names.

## 2. What translates to a web build, and what does not

Translates cleanly: `uuid` (an opaque 32-hex string), `version`, `build_configuration`,
`artifact_size`, the whole `vcs` block (already collected — `bundler-plugin-core/src/vcs.ts`),
`build_metadata.{machine, plugin_version, build_system_version}`, and both sidecars —
`dependencies.json` maps onto a pnpm/npm lockfile, `timings.json` onto bundler phases.

Does not:

- **`format`** is only ever `aab` / `apk` / `ipa`. A web value (`web`) has to be added, and the
  size-check baseline query **hardcodes `format=ipa`** (`size_check.rs:281`), so a web build gets no
  baseline until that is parameterised.
- **`package_id`** is a reverse-DNS bundle id, and it is the size-check scoping key
  `(package_id, format, build_configuration)`. A web build has no such id. Proposal: the package name
  from the nearest `package.json` (`name`, scope included), falling back to the app token's own
  project — recorded here as **D3** because it is a backend-visible key.
- **`build`** is Android's `versionCode` / iOS's `CFBundleVersion` — a monotonic integer. The JS SDK
  already has `appBuild` (default `'0'`, from `BUGSEE_APP_BUILD`), so this slot exists; it is just
  usually unset. No change needed, but a build that never sets it registers everything under `0`.
- **`uuid`**: neither derivation exists for JS. There is no `mapping.txt` and no `LC_UUID`. See D1.
- **`has_mapping`**, **`--mapping`** (hardcoded ZIP entry `mapping.txt`), **`--icon`**: mobile-only,
  omit. (`build_sdk_version` is NOT omitted: see D7.)

## 3. The blocker: `upload build` cannot register without shipping bytes

`upload build` requires `--artifact` (clap-required, `cli/upload.rs:80-84`) and **always** sends
`request_artifact_upload: true` — `upload.rs:252-253`:

```rust
// `upload build` exists to ship the artefact — always request it.
request_artifact_upload: true,
```

The register-only mode exists in Rust (`build::Params.request_artifact_upload`) and is used by
`xcode post-action`, but **no CLI surface exposes it**. So the normal case for every other platform —
register the build, ship no bytes — is exactly the case a web build cannot express today.

That makes the CLI work a prerequisite, not an afterthought.

## 4. Decisions

**D1 — the build `uuid` is derived from the build's debug-ids.** Sorted, then UUIDv5 over the joined
list, in the same namespace `sourcemaps inject` already uses. Deterministic (the property Android
has), needs no new bundler integration (the ids are already stamped and already uploaded), and the
membership is the natural join: every JS crash frame carries a debug-id, so a backend that records
which ids belong to a build can answer "which deploy" without a new field on the crash.
**Gated on backend confirmation** — if the join is meant to be `(version, build)` instead, this
becomes a random-per-build id and D1 is moot. Filed with [#8] (the §5 commit-SHA issue) because both
are the same conversation about what a build record is keyed by.

**D2 — release detection is the bundler's own production signal**, which is the closest analog to
AGP's `isDebuggable`: Vite `config.mode === 'production'`, webpack `compiler.options.mode ===
'production'`, otherwise `process.env.NODE_ENV === 'production'`. NOT minification, and NOT a name
match on an output directory. Override: `registerBuild: 'always' | 'release' | false`, default
`'release'` — one option rather than Android's two (`enabled` + `allBuildTypes`), because a tri-state
says the same thing without a second switch to reconcile.

**D3 — `package_id` is the package name** from the nearest `package.json`, scope included
(`@acme/web-app`). It is only a scoping key for size analysis; being stable matters more than being
reverse-DNS.

**D4 — failure is contained, exactly as on mobile.** Registration runs inside the same
`try`/`onError` the source-map upload already uses, and `failOnError` opts into a hard failure. No
size-check for web in the first slice (there is no artifact to ship, so no analysis); D5 adds the scalar size and D8 the
gate on top of it.

**D5 — no artifact bytes, but an `artifact_size` (updated for #403).** `request_artifact_upload: false`
always: web bundle size ANALYSIS (shipping bytes) stays a separate feature. What IS sent is a scalar
`artifact_size`, so the Builds list shows a size and the appserver computes the size trend with no
server change (see below).

*Definition (the contract for bugsee/specs#93).* `artifact_size` is the total **raw** (uncompressed;
the one exception is a standalone compressed file, below)
bytes of the files a build emitted for ONE output directory, **excluding source maps** (`*.map`, any
case) and excluding anything the plugin deleted. It is **measured from the files on disk after the
plugin finished** (debug-id stamp, map upload, map deletion), so every bundler gives the same answer; the
debug-id stub `inject` appends is shipped bytes and is counted. Symlinks, directories and missing files
count for nothing. When nothing was measured the field is OMITTED, never sent as 0 (the backend drops
`<= 0` anyway). Compressed sizes belong to size analysis.

*Which files, per bundler* (a bundler that names no files — Rollup without a bundle, webpack without `getAssets` — falls back to the directory walk, which goes 32 levels deep and never enters `node_modules`). Whatever the list, the same three rules apply: source maps (and their compressed copies) are never counted; **anything under a `.vite/` directory inside the output** (Vite's `manifest.json` / `ssr-manifest.json`, build metadata for server integration) is not counted; and a **pre-compressed `.gz` / `.br` / `.zst` file (chained suffixes like `.gz.br` included) is not counted when its uncompressed sibling, or the copy it was made from, is also emitted** in the same listing (they are alternate encodings of one asset, so a compression plugin would otherwise inflate the size by up to ~2x), while a standalone compressed file with no sibling is shipped bytes and counts at its compressed size (a build that keeps only `.gz` and `.br` copies, with the originals deleted, therefore reports their sum: the raw size is unknowable from the output).

| Bundler | Files summed |
| --- | --- |
| Vite / Rollup | the output's bundle entries (`ownFiles`) — not `public/` copies, not a sibling output's files |
| webpack / Rspack | the compilation's assets (`ownFiles`, `?query` stripped) |
| esbuild | every `metafile.outputs` entry (css and assets too, not only scripts) |
| Next.js, webpack | the **client** compilation's assets under `.next/static` (its manifests in `.next` / `.next/server` are not served, so not counted) |
| Next.js, Turbopack | everything under `.next/static` (walk) |
| Angular | the uploader's own listing of the browser output (`ownFiles`: every file, `assets/` copies included; it skips dot-directories and the `node_modules`/`src`/`test`/`tests`/`__tests__` directories, and stops 8 levels deep) |
| Nuxt and anything else | everything under the registered output directory (walk; a `node_modules` directory is never entered, so Nitro's traced dependencies are not counted) |

*Server output.* Each registration is one output directory and measures that directory. Next.js is the
exception, because it is always a browser app with a server beside it: its `artifact_size` is **always
the browser output (`.next/static`)**; server and edge bundles (`.next/server`) are never counted, and
when the server run registers the build as a fallback (no browser maps, or on Turbopack a browser run that did not register) it still measures
`.next/static` on Turbopack and sends none on webpack (the client assets are not guaranteed to be on
disk yet). A server-only build (a Node target, the Nuxt Nitro output) therefore reports the size of the
server output it registers, under the same `format: js` lineup; the trend compares like with like
because the baseline is matched on `(application, package_id, format, build_configuration)`.

*Known limitation.* Registration happens once per output directory, so a build that registers several
outputs of one package (a Vite client + SSR pair, a webpack multi-compiler, Nuxt with both plugins and no
`registerBuild: false`) registers several builds in ONE lineup, and each one's trend is measured against
whichever registered last. That double registration predates `artifact_size` (see the header on keeping a
client and a server bundle out of the same baseline); the fix is to register once per build or to key the
lineup by output, not to change what a size means. Until then, set `registerBuild: false` on all but the
browser output.

*Backend (verified against appserver `builds.service.js`).* `sanitizeArtifactSize` accepts any finite
number `> 0` and truncates it; build creation stores it and, for a register-only build
(`request_artifact_upload` false), computes `size_diff_summary` synchronously via
`computeArtifactDiffSummary` — baseline = the latest earlier build with the same `package_id`, `format`
and `build_configuration` and `artifact_size > 0` and `size_analysis_status` in
`ready|unavailable|failed`. A register-only `js` build is `unavailable`, so it qualifies as both head and
baseline: **no server change is needed** for the trend. Anything in the appserver or viewer that still
treats `js` as register-only is tracked in bugsee/bugsee-appserver#305.

**D8 — the size-check gate (#405), mobile parity.** `sizeCheck: { enabled, warningPercent, failPercent, warningBytes,
failBytes }` with `BUGSEE_SIZE_CHECK_{ENABLED,WARNING_PCT,FAIL_PCT,WARNING_BYTES,FAIL_BYTES}` (an option wins over its
variable; off by default; `0`/unset/malformed disables a gate) — the names, trigger rule (FAIL if either fail gate is reached,
else WARN; fail wins; percent before bytes; a build that did not grow never triggers) and message of the Android Gradle
plugin and the iOS agent / `bugsee-cli` (the message is the same summary line; the CLI prefixes a WARN with `warning: `, JS does not; Android names the gate `failPercent 10%`, iOS and JS `fail threshold 10%`). It uses the same baseline call, `GET /v2/apps/<token>/builds/baseline?package_id=&
format=js&build_configuration=&exclude_uuid=` (`exclude_uuid` is the uuid about to be registered, sent only when non-blank; `{ build: null }` ⇒ first build), made BEFORE the registration so a build can never be its
own baseline, and evaluated AFTER it, so a build that fails the gate is still on the dashboard. It runs wherever a build is
registered, against the `artifact_size` D5 measured. A WARN goes to `onNotice`; a FAIL rejects the bundler build with the message
(a `SizeCheckError`, thrown regardless of `failOnError`: a threshold the user configured is the one thing meant to fail a
build). Everything infrastructural is contained, as on mobile: no baseline yet (silent), server unreachable / non-2xx / bad body
(a notice, then skip), a malformed threshold (`BUGSEE_SIZE_CHECK_FAIL_PCT=10..0`: a notice naming it, shown when the check is enabled and the build registers; that gate is off, as on Android), enabled with no threshold, no `package_id`, nothing measured, a dry run (each a notice, then skip). The
single deliberate difference from mobile: `failOnError: true` turns an unreachable baseline server into a failure (after the build is registered), because that
option already means "stop me when Bugsee cannot be reached". `@bugsee/nextjs` and `@bugsee/nuxt` rethrow a FAIL even though they otherwise contain upload errors. *Known limitations:* a re-run of a build that FAILED does not find its first attempt as its own baseline, because `exclude_uuid` names it (the uuid is derived from the debug ids, or from package/version/build/configuration when there are none, so with debug ids it matches only while the output is unchanged), and — inherited from D5 — a build that registers several outputs of one package in one lineup compares later outputs against the earlier one's size; set `registerBuild: false` on all but one output. `@bugsee/nextjs` `silent: true` also hides WARN lines. On Next **webpack with `productionBrowserSourceMaps: false`** the registration is deferred from the server compilation to Next's post-build hook (`ensureWebpackBuildRegistered`), which measures the finished `.next/static` like Turbopack, so the gate runs there too; that hook registration carries no build timings, names webpack by the Next version, and measures the whole of `.next/static` (so with `cleanDistDir: false` files left by earlier builds are counted, as on Turbopack); only a Next without that hook (< 15.4) still registers from the server compilation and skips the gate (`size check skipped: no output was measured`). *Known limitation (superseded by D8a, #438):* only the fallback for an old CLI is a direct `fetch` (no `HTTP_PROXY` support, no retry).

**D8a — the check runs through the CLI (#438, bugsee-cli >= 0.10.0).** The plugin no longer queries the baseline itself:
before registering it runs `bugsee-cli build size-check --package-id=<id> --format js [--build-configuration=<cfg>]
--artifact-size <bytes> --exclude-uuid <the uuid about to be registered> --warning-pct/--fail-pct/--warning-bytes/--fail-bytes
[--fail-on-error] --json` and reads the verdict from stdout (`pass|warn|fail|skipped`, `reason`, `message`, `delta_bytes`,
`delta_pct`, `triggered_by`), so the lookup rides the CLI's HTTP stack (proxy variables, OS trust store, retries) and the
comparison is the one `xcode post-action` uses. Exit codes: `0` pass/warn/skipped (an outage is `skipped` /
`baseline_unavailable`), `40` fail (the JSON is still on stdout; the exit code is the authority), `20` invalid input
(contained as a skip even under `failOnError`: it is about our input, not about Bugsee being unreachable), `21/30/31` only
with `--fail-on-error` (the plugin's `failOnError`; fails the build after it registered), `2` + "unrecognized subcommand" = a
CLI older than 0.10.0. Every gate is always sent (an inactive one as `0`) so the CLI never falls back to its own
`BUGSEE_SIZE_CHECK_*` variables behind an option the user turned off. The CLI is killed after 60 s (it alone allows ~4 minutes on a black-holed host); that is a skip, or a failure under `failOnError`. The token travels in the environment only and every
CLI-derived text is masked before it is logged. `@bugsee/cli` is raised to `^0.10.0` (a `^0.9` range never matched 0.10). The
direct `fetch` is kept ONLY as the fallback for a `BUGSEE_CLI_PATH` that points at an older CLI (one notice, then the D8
behaviour above); it is also the injectable `fetchBaseline` seam tests use. Differences of the CLI path, all deliberate:
the verdict is the CLI's, but the message is re-worded by the plugin's own evaluator when it reaches the same verdict (the
CLI prints percents at one decimal: a 0.27% gate would read 0.3%); a baseline answer the server gave but the CLI could not
use is exit 30, so under `failOnError` it now stops the build (the direct path contained it as "malformed"); a baseline with
no usable `artifact_size` is `baseline_has_no_size` (silent, like a first build); an artifact of 0 bytes is skipped
(`no-artifact-size`; the CLI rejects it with exit 20); a percent gate below 1e-12 is sent as off (the CLI would refuse it with exit 20 and drop the other gates); exit 20 / an unreadable answer are a contained skip even under `failOnError`.

**D6 — the sidecars come later** (`timings.json`: built, §7). `dependencies.json` from a lockfile and `timings.json` from bundler
phases are additive (the CLI's `--deps` / `--timings` flags on `upload build`; `--sidecar NAME=PATH` exists only on `upload build-info`, which makes its own registration), and neither is needed for a build to exist.

**D7 — `build_metadata` is sent, in the mobile shape** (issue #400; feeds bugsee/specs#93). The Builds page
shows it in its metadata panel. Four keys, all optional, each omitted when unknown (never guessed, never sent
empty); `timings` is not sent (a separate feature). The appserver sanitizer drops other keys and truncates a
string beyond its cap, so the values below are built to fit.

| key | cap | value | example |
| --- | --- | --- | --- |
| `machine` | 255 | the CI runner, else the host: the output of `bugsee-cli build-env machine-label`, the same cascade as Android's `BuildMachineResolver` (GitHub Actions, GitLab, Jenkins, CircleCI, Bitrise, TeamCity, each as `<provider>:<runner>`, or the bare provider when the runner name is unset; generic `CI=true` as `ci:<host>`; otherwise the hostname). Not reimplemented in JS | `github-actions:ubuntu-runner-3` |
| `plugin_version` | 64 | the version of the `@bugsee` package that ran: the integration's own (`@bugsee/nextjs`, `@bugsee/angular`, and `@bugsee/nuxt` for its Nitro server-output registration), else `@bugsee/bundler-plugin-core` (what `@bugsee/vite-plugin` and `@bugsee/webpack-plugin` re-export) | `0.1.0` |
| `build_system_version` | 32 | `<bundler> <version>`, from what the bundler itself states (below) | `vite 7.1.3` |
| `build_sdk_version` | 64 | `<framework> <version>; node <version>`, or just `node <version>` when no framework integration said which and none was detected from the Vite config. The runtime is the build process's own: `node <process.versions.node>`, or `bun <version>` under Bun (whose `process.versions.node` is only a compatibility claim) | `next 16.0.1; node 22.20.0` |

**Privacy.** Off CI the machine is the local hostname, which can be personal (`Jane-MacBook-Pro`). That is Android/iOS parity (Android's `BuildMachineResolver` falls back to `InetAddress.getLocalHost().hostName`; the CLI's `build-env machine-label` is the shared resolver), so it is sent unchanged; `registerBuild: false` sends none of the metadata. The plugin READMEs and the `registerBuild` option docs say so.

`build_system_version` is the name below, a space, and the version the bundler reports about itself. A bundler
that does not report one leaves the key out instead of sending a bare name.

| bundler | name | where the version comes from |
| --- | --- | --- |
| Vite (7 and 8) | `vite` | `this.meta.viteVersion` at `buildStart`. Older Vite does not state it, so those builds send no `build_system_version` |
| Rollup | `rollup` | `this.meta.rollupVersion` at `buildStart` |
| webpack | `webpack` | `compiler.webpack.version`; when `@bugsee/webpack-plugin` is loaded into Rspack it reports `rspack` as below |
| Rspack | `rspack` | `compiler.rspack.rspackVersion` (its `version` is the webpack release it mirrors) |
| esbuild | `esbuild` | `build.esbuild.version` (the plugin API object; older esbuild does not pass it, so no version is sent) |
| Next.js, webpack | `webpack` | as webpack (Next's own copy); `rspack` under `next-rspack` |
| Next.js, Turbopack | `turbopack (next <version>)` | Turbopack has no version of its own: it ships inside Next, so the Next version names it. When that form would exceed the 32-character cap (a long canary), it degrades to `turbopack/next <next version>`, which still says whose version it is |
| Angular builder | `angular-cli` | the installed `@angular/cli` for the workspace |

`build_sdk_version` carries the framework: `next` (the installed `next`), `nuxt` (the running Nuxt, from the Nitro server-output registration), `angular`
(the installed `@angular/core`). SvelteKit, Astro, Remix / React Router and the Nuxt browser build register through the
plain Vite plugin, which recognises them from the plugin names in the RESOLVED Vite config (`vite-plugin-sveltekit-*`,
`astro:*`, `nuxt:*`, `react-router`, `react-router:*`, `react-router/rsc`, `react-router/rsc/*`, `remix` / `remix-dot-server` / `remix-route-exports` /
`remix-virtual-modules`) and reports the version installed for the project (`@sveltejs/kit`, `astro`, `nuxt`,
`@react-router/dev`, `@remix-run/dev`). Evidence only: no matching plugin, two matching frameworks or no installed
version sends `node <version>`. An integration's own `framework` wins over a detected one. The Nuxt Nitro server output has no
version of its own, so Nuxt's server-side registration sends no `build_system_version`. An integration states its
framework through the `framework` / `pluginVersion` plugin options, which a host application may also set.

## 5. Slices

1. **CLI: `upload build --no-artifact`** (or `--register-only`) — allow registration with no artifact
   path, sending `request_artifact_upload: false`. Add `web` to the accepted `format` values and
   parameterise the size-check baseline's hardcoded `ipa`. Ships in one CLI release with slice 2.
2. **CLI: `--format web`** end-to-end, with the payload fields a web build can supply and a dry-run
   golden test. (1 and 2 are one PR; they are the same change seen from two sides.)
3. **JS: `registerBuild` in `@bugsee/bundler-plugin-core`** — D2's release detection, the payload from
   `package.json` + resolved options + the VCS metadata already collected, driven through the CLI
   after the source-map upload, contained per D4.
4. **JS: wire it into the bundler plugins** (`vite-plugin`, `webpack-plugin`) so the production signal
   is read from the real bundler config rather than an env var.
5. Later, separately: sidecars (D6), and whatever the D1 conversation decides about the join key.

## 6. Open, and deliberately not decided here

- The join key (D1) needs the backend's answer; `[#8]` carries it.
- Whether a web build should participate in the Android/iOS **producer handshake**
  (`build-actions.json`, read by the fastlane plugin to avoid double work). Nothing in the JS flow
  reads or writes it today, and no second producer exists for a web build, so it is out of scope
  until one does.

## 7. Build timings (#402; the JS vocabulary proposed for bugsee/specs#93)

**What is sent.** As on Android (`TimingsPayloadSerializer.kt`, `BuildTimingService.kt`), two things ride the
registration: the inline summary `build_metadata.timings` and the `timings.json` sidecar (schema v1:
`build_started_at_ms`, `wall_clock_ms`, `tasks[{path, category, start_ms, end_ms}]`, offsets relative to
`build_started_at_ms`, at most 10 000 tasks, the slowest kept). The sidecar goes through the CLI's own
`upload build --timings <file>`; the summary is part of the `--payload-json` body. Code: `timings.ts`
(`BuildTimer`, `buildTimingsPayload`), wired in `plugin.ts`, `resolve.ts` and `register-build.ts`.

**Summary shape.** `<category>_ms` per category (sum of the phase durations, zero omitted), `total_ms`
(the wall-clock span from the first start to the START of the source-map upload, NOT the sum: phases may overlap, and the appserver defines `total_ms` as excluding the upload task, as Android's does; the upload is in the sidecar only, whose `wall_clock_ms` runs to its end, and not in the category sums or `top_tasks`) and `top_tasks[{name,
duration_ms}]` (the 10 slowest, zero-length phases left out, as Android does).

**Categories.** The mobile ones (`managed_code`, `native`, `resources`, `packaging`) describe Gradle/Xcode work
and do not fit. Proposed JS vocabulary:

| category | meaning |
|---|---|
| `transform` | the module graph: resolve, load, transform (Rollup/Vite `buildStart` to `buildEnd`) |
| `bundle` | the bundler's rendering of that graph into chunks. Where a bundler does not split its work, the WHOLE build is one `bundle` task, and it then includes the transform and the minification |
| `minify` | reserved. No bundler hook isolates minification today, so nothing emits it; a phase that cannot be observed is not invented |
| `emit` | writing the output to disk |
| `bugsee` | the plugin's own work: debug-ID stamping and the source-map inject, upload and deletion |
| `other` | anything measured that fits none of the above |

The worker (`jobs/timings.py`, `builds/timings_helpers.py`) validates only `schema_version` and that `tasks` is a
list, never a category, so the vocabulary is free to be agreed in the spec. The appserver's `sanitizeTimings`
keeps only `managed_code`, `native`, `resources`, `packaging`, `other` and `total` for now (bugsee-appserver#307
tracks accepting JS keys), so the SUMMARY is sent whole and the JS keys start showing the day that lands. Until
then a JS build's summary shows `total_ms` (and `other_ms` when something was classed `other`, which today's
plugins do not do); the per-phase detail is in the sidecar, which the worker stores untouched, and the viewer
(bugsee-web-viewer#269) renders its categories. The plugin does not fold JS phases into `other_ms` to fill the gap:
that would lie about what the time was.

**What each bundler lets us observe** (nothing is split further than this):

| bundler | tasks | source |
|---|---|---|
| Vite, Rollup | `build:transform` (`transform`), `build:render` (`bundle`, includes minification: it is chunk rendering and `renderChunk` plugins), `build:write` (`emit`), `bugsee:stamp` | `buildStart`->`buildEnd`; `renderStart`->`generateBundle`; after our own `order: 'pre'` `generateBundle` stamp ->`writeBundle`. A multi-output build records one render/write per output |
| webpack, Rspack | `compile` (`bundle`: make, optimize and minify in one, no hook splits it), `emit`, `bugsee:stamp` | `compile`->`afterCompile`; `afterCompile`->`afterEmit`; a child compiler's `afterCompile` (it inherits the tap) is ignored; the in-build stamp is timed inside `processAssets`, so it OVERLAPS `compile` |
| esbuild | `build` (`bundle`: one pass transforms, bundles and minifies) | `onStart`->`onEnd` (plugins registered after ours still run after our `onEnd`, so they are not in the span) |
| Next.js, webpack | `next:<kind>:compile`, `next:<kind>:emit`, `bugsee:stamp` of the compilation that registers the build (client, or server when there are no browser maps) | the same hooks, per Next compilation. Next runs the client compilation last (server and edge run before it, one after another), so this is that one compilation, not the whole `next build` |
| Next.js, Turbopack | one `next:build` (`bundle`) | `runAfterProductionCompile` is handed `{projectDir, distDir}` only, no duration, so the span is measured from `next.config` load (the start of `next build`) to the hook firing, before the app's own hook runs. It includes Next's startup |
| Nuxt | client build: Vite's tasks. Nitro server output: none | `createCompiledHandler` runs on Nitro's `compiled` hook and has no start to measure from; a follow-up could time it from an earlier Nitro hook |
| Angular uploader | none | it runs AFTER `ng build` (it is handed a finished output directory), so there is no build to time |

**Nothing honest to send means nothing is sent.** Timings are registered only when at least one phase of the BUILD
(any category but `bugsee`, and taking more than zero time) was observed. The Angular uploader, a Nitro output and an esbuild without `onStart`
register without timings, because "total time" would otherwise be the upload's, mislabelled as the build's.

**The sidecar is conditional.** The CLI uploads `timings.json` only when the server signs a build-info endpoint (the org's build-info flag); otherwise it logs that the producer's legacy path covers it, exits 0, and the JS plugin, which has no such path, ends up with the summary only.

**Complete before registering.** Registration is the last thing a run does, so every phase has ended by then, the
plugin's own `bugsee:sourcemaps` (stamp is separate where the bundler stamps in-build) included. The registration
itself, and the CLI call that carries it, are not in the figure: they are after the snapshot.

**Honest limits.** Overlap (the stamp inside webpack's compile) is why `total_ms` is a span and the category sums
are not parts of it. `minify` is unobservable. A bundler other than the above (Bun, tsc, tsx) never reaches this
path (no hook runs). Rollup (its CLI and `watch`, so `vite build --watch`) writes outputs concurrently; the render phase is keyed per output by the options object `renderStart` hands over, so each output times its own. The `build:write` (`emit`) phase starts when our own `order: 'pre'` `generateBundle` ends, so later plugins' `generateBundle` (Vite's HTML build, SRI plugins) count as `emit`. Each output registers separately (one build record per output directory), carrying the build's graph phase and only its own render, stamp, write and upload phases.

**A sidecar that fails after the build registered.** `bugsee-cli upload build` POSTs the registration first and
uploads the sidecar second, and both failures exit with the same upload codes (`src/upload/build.rs`,
`error.rs`), so the exit code cannot tell them apart. The CLI does log `build registered` on stderr, and only after
the POST succeeded, so `failedAfterRegistration` (`run-cli.ts`, shared by every sidecar: timings now,
dependencies) reads it: when it is present the failure is a NOTICE, the result is `registered: true`, nothing
is retried (a second POST would double-register) and `failOnError` does not throw. The plugin sets `RUST_LOG` to include `bugsee_cli::upload::build=info` (the line's exact target, so a more specific user filter cannot win) for that call, so a user's filter cannot hide the line. When it is absent anyway (an older CLI), or the call timed out (a timeout carries no stderr), the failure is reported as a failed registration, which can wrongly look like a missing registration (Next/Turbopack would then register the server output too). A
stable signal (a distinct exit code or a JSON outcome) is asked of the CLI in bugsee/bugsee-cli.

[#8]: https://github.com/bugsee/bugsee-javascript/issues/8

## 7. Dependencies (the lockfile list, `--deps`)

The registration also carries the build's npm dependency list, which is what switches on the Dependencies tab and the
vulnerability scan. It follows Android's `DependencyPayloadSerializer` (schema v1): a sidecar
`{schema_version, truncated, collection_config, dependencies[]}` handed to `bugsee-cli upload build --deps`, plus
`dependencies_summary` inline in the registration payload. Code: `packages/bundler-plugin-core/src/deps/`.

### 7.1 The npm convention (feeds bugsee/specs#93)

Chosen by reading the consumers, not by analogy with Maven:

- The worker (`builds/vuln_scan_helpers.py::_ext_dep_to_query`) scans only `type == 'library'` entries with a name and a
  version, maps `ecosystem: 'npm'` to OSV's `npm`, and for every ecosystem other than Maven and Swift URLs sends `name`
  VERBATIM and ignores `group`. So the scope stays inside `name` (`@angular/core`), `group` is always `''`, and
  `ecosystem` is `'npm'`. `src/deps/osv-contract.test.ts` mirrors that function and asserts the exact OSV name for a scoped
  and an unscoped package.
- `id` is `<type>::<name>` (`library::@scope/name`; `project::`, `file::` likewise); `@<version>` is appended only when the same name appears at several versions.
- `type`: registry packages are `library`; workspace packages and `link:`/`portal:` are `project` (no version); `file:`,
  tarball and `exec:` are `file`; git dependencies are `library` without an ecosystem (OSV cannot resolve them), with a
  sanitised `url` (the bugsee-cli `sanitize_dep_url` rule: userinfo up to the LAST `@`, query and fragment dropped, scp-style
  `git@host:org/repo` as `ssh://host/org/repo`, the url omitted when it cannot be parsed safely; the rule is the final one of bugsee/specs `sdk/build-info/dependencies.md`,
  its 66 vectors pinned in `spec.test.ts`) and the pinned commit, which the url no longer carries, in `version`. The url of a
  local-path or `file:` / `*+file:` source is never sent (it would carry the developer's user name): the entry is kept,
  its `url` key dropped (`shareableUrl`).
- `scope` on a direct entry is the manifest section (`dependencies`, `optionalDependencies`, `peerDependencies`,
  `devDependencies`); transitives carry none. When a name sits in several sections: dependencies > optional > peer > dev.
- Scope option: `runtime` (default: dependencies, optional, and peers the lockfile resolved) or `all` (adds dev).
  `collection_config` records it, `max_count` defaults to 5000 (entries sorted direct-first, `truncated` set, dangling
  `parents` dropped).

### 7.2 Lockfiles and discovery

npm (`package-lock.json` v1/2/3, `npm-shrinkwrap.json`), pnpm (5.4, 6.0, 9.0), Yarn classic and Berry, Bun (`bun.lock`,
and `bun.lockb` through `bun bun.lockb`, skipped with an actionable notice when `bun` is absent). The directory is
walked upward from the built package to the first lockfile (stopping after a `.git`). With several managers present the
`packageManager` field wins, then the running manager's `npm_config_user_agent`, then pnpm > yarn > bun > npm. Monorepo
members resolve against the root lockfile, and the sidecar covers the built package's own graph only.

### 7.2.1 Which package owns the build (#420)

Two start points exist and they may name different packages in a monorepo (`projectRoot` set to the repository root, the
app built in `apps/web`):

- **Dependency list: the bundler's own project directory first.** Vite's resolved `root` (the working directory when none is set), webpack/Rspack `context`, esbuild
  `absWorkingDir` (else the working directory, which esbuild itself builds from), then `projectRoot`, then the output
  directory. Rollup reports no directory (the working directory is not a project the bundler states), so it keeps the old
  start. The list is the one of the app the bundler actually built, which is what the vulnerability scan must see.
- **A cwd-default is not a project.** webpack's `context` and esbuild's working directory default to the process cwd,
  which in a monorepo is usually the workspace root (an ancestor of the app). The bundler directory therefore only wins when
  its package is the one found from the old start (`projectRoot`, else the output) or lies inside it; otherwise the old
  start is kept, as before this change (`fallbackFrom` in `deps/index.ts`).
- **Registration `package_id`: unchanged** (nearest named package.json from `projectRoot`, else the output directory), so no
  existing build identity or history moves. When the two starts resolve to different packages one notice per registration says which package
  the id and the list were taken from (names only, no paths); it is silent when they agree, or when the user set `packageId`. The root is one value per plugin instance, so one instance shared by builds with different roots uses the last.
- **Framework integrations keep their own start.** `@bugsee/nextjs`, `nuxt` and `angular` call the shared upload with
  `projectRoot` already set to the framework's project directory and report no `bundlerRoot`, so their list starts at
  that directory, as before; a user who overrides `projectRoot` with the repository root there still gets the root package.
  The notice compares against a fresh `projectRoot` lookup, so a lineup-deferred registration whose manifest was removed
  meanwhile may skip it (never a wrong id or list).
- **Moving the id too is not implemented** (documented follow-up). It would touch the lineup key, `@bugsee/nextjs`'s own
  start and the size-check baseline scope (all keyed by `package_id`), so it is not cheap, and `packageId` already is the
  explicit override. Add an opt-in only if a user needs the id to follow the bundler root.

How comparable tools decide the owner (public docs only; design references, not migration sources):

| Tool | Project / owner | Monorepo handling | Dependencies |
|---|---|---|---|
| Sentry bundler plugins / sentry-cli | explicit `org`/`project` (options or `SENTRY_ORG`/`SENTRY_PROJECT`), never derived from the tree | none documented; release name from env/CI detection, else git HEAD of the cwd; `.env.sentry-build-plugin` read from the cwd | not read from lockfiles |
| Datadog build plugins / datadog-ci | explicit `service` + `version`; `--project-path` fixes the repo-relative source prefix | one upload per service, you run it per package | not read |
| Bugsnag webpack/vite plugins | API key; `appVersion` defaults to the project's package.json; `path` (cwd default) locates VCS info | none documented, set `appVersion`/`path` | not read |
| Rollbar | project access token plus `code_version` | none documented | not read |

Findings. Nobody derives the owner from directory layout: identity is an explicit token/slug, and the working directory is
only a default for version and VCS lookups. Bugsee already matches that (the app token binds the application; `package_id`
is a scoping key with an explicit `packageId` override). The competitors read no dependency graph, so there is no prior art
to copy for the list; the bundler-root rule above follows what the bundlers themselves treat as the project (Vite `root`,
webpack `context`), and what the app identity (`appVersion`) already does here. Adopted: the explicit-override stance (kept
`packageId`) and "the cwd is only a default" (the working directory is used only for esbuild, whose own base it is). Not
adopted: deriving anything from the tree beyond the existing nearest-package.json rule. The accepted direction holds.

### 7.3 Options, failure, limits

`dependencies: boolean | { enabled, scope, maxCount }`, or `BUGSEE_DEPENDENCIES_ENABLED` / `_SCOPE` / `_MAX_COUNT`
(explicit option wins). A lockfile problem is a notice, never a failed build; a `bugsee-cli` older than `--deps` (clap: `unexpected argument '--deps'`, raised before anything is registered) is
retried once without it. Any other failure is NOT retried: if the CLI printed `build registered` the build exists and the
failed sidecar is a notice (`failedAfterRegistration`, #415); otherwise it is a failed registration and reported as such. Known limitations and follow-ups:

- Marking which packages are actually in the bundle (via the module graph) is not done; the list is the lockfile graph.
- The worker's diff identity is `(type, group, name)`, so two versions of one package collide in a build diff.
- The viewer has no npm scope descriptions (its fallback says "Gradle configuration").
- A package nested in a repository but not a workspace member is read from the nearest (root) lockfile without a warning (pnpm alone refuses it).
- Registry tarballs whose URL lacks `/-/` (GitHub Packages, URLs with a query) are typed `file` for npm, Yarn 1 and `bun.lockb`, so they are not scanned.
