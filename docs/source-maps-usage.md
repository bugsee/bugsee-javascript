# Uploading source maps to Bugsee

Bugsee de-minifies production stack traces by matching each frame to its source map via a **debug-ID** — a
per-build UUID injected into the shipped bundle and stamped into the map. The heavy lifting is done by the Rust
**`bugsee-cli`** (packaged for npm as `@bugsee/cli`; the bundler plugins depend on it and spawn its native binary directly); the JS bundler plugins are thin conveniences that run it at
build end. See `docs/design/source-maps.md` for the architecture.

## 1. Bundler plugins (zero-config)

Add the plugin for your bundler and pass your app token. At build end it injects debug-IDs, uploads the maps, and
deletes the client `.map`s.

```js
// Vite
import { bugseeVitePlugin } from '@bugsee/vite-plugin';
export default defineConfig({
  build: { sourcemap: true },
  plugins: [bugseeVitePlugin({ appToken: process.env.BUGSEE_APP_TOKEN })],
});
```

```js
// Webpack
const { bugseeWebpackPlugin } = require('@bugsee/webpack-plugin');
module.exports = { devtool: 'source-map', plugins: [bugseeWebpackPlugin({ appToken: '…' })] };
```

Other bundlers are exported from `@bugsee/bundler-plugin-core` (same core, `unplugin`-based):
`bugseeRollupPlugin`, `bugseeEsbuildPlugin`, `bugseeRspackPlugin`. Each injects debug-IDs, uploads the maps and
deletes them at the end of the build, exactly as the Vite/webpack plugins do (Rollup: stamps in `generateBundle`, uploads in `writeBundle`; esbuild:
`onEnd`, so it works with the esbuild JS API and any tool that accepts esbuild plugins AND lets esbuild write the files; Rspack:
stamps in `processAssets`, uploads in `afterEmit`). Vite, Rollup, Rspack and webpack 5 stamp INSIDE the build, so a page whose Subresource Integrity hashes are taken in the build keeps working (list the Bugsee plugin before the SRI plugin, and have the SRI step hash the FINAL bytes: in a lazy-loading Vite app Vite rewrites a chunk after a `transformIndexHtml` SRI step has hashed it, so hash in `generateBundle` with `order: 'post'` instead; see `docs/design/source-maps.md` §7.1); esbuild stamps after emit and keeps the SRI guard that refuses an SRI build. With esbuild the plugin sets `sourcemap: 'external'` when you did not set `sourcemap` at all (external, so the
shipped bundle carries no `//# sourceMappingURL` comment pointing at a map that is deleted after upload; the CLI
pairs a bundle with its sibling `.map` anyway). An explicit value, including `false`, is left alone: with
`false` there are no maps to upload, and the plugin says so through `onNotice`.

**The esbuild plugin works on the files THIS build wrote.** It asks esbuild for the metafile and hands the CLI
exactly the build's own bundles and maps (in batches of 200 paths), never the directory. So a build only ever
touches files it wrote: nothing is deleted without having been uploaded, nothing is uploaded under another build's
options or another plugin instance's, builds sharing an output directory (an ESM + CJS pair, a worker sub-build,
two plugin instances) never wait for or affect each other, and watch mode keeps no state between rebuilds. Under
`failOnError`, a build whose own outputs contain no `.map` (for example `sourcemap: 'inline'`) fails, judged on that
build alone; without `failOnError` it is a notice. The same goes for a build whose result carries no metafile (another
plugin set `metafile: false`) and for maps of outputs that are not `.js`/`.mjs`/`.cjs` (an `outExtension` such as
`.bundle.jsx`, which the CLI does not stamp). A stylesheet-only build is a quiet no-op, and `.css.map` files are
never sent (they are deleted with the script maps after a successful upload). The upload never walks the output
directory (the one read-only exception is the Subresource-Integrity check, which looks at the `.html` files under it).
`outfile` and `outdir` behave alike, wherever they point.
Development builds do not upload and leave the local maps alone unless you set `uploadInDevelopment: true`:
Rspack states its mode (only `development` is skipped; `none` and `production` upload), esbuild states none, so only `NODE_ENV=development` marks a
dev build (a bare `esbuild --watch` without it uploads on every rebuild, so set it or disable the plugin there). Every stamp is verified (each bundle still parses, its map pointer is intact, its map carries the same debug-ID), and `.map` files are deleted only after a confirmed upload. A script map is deleted only if it carries a debug-ID and this build emitted it; this build's own stylesheet and declaration maps (`.css.map`, `.d.ts.map`), which are never uploaded and embed the source, are deleted with them.

**tsup is not covered by the esbuild plugin.** tsup always runs esbuild with `write: false` and writes the files
itself afterwards, so nothing is on disk when the plugin's end-of-build hook runs. The plugin then uploads nothing
and says so through `onNotice`. Use the CLI after the build instead, e.g. in `tsup.config.ts` (with
`sourcemap: true` and `BUGSEE_APP_TOKEN` exported):

```ts
onSuccess:
  'bugsee-cli sourcemaps inject dist && ' +
  'bugsee-cli debug-files upload dist --type sourcemaps ${APP_VERSION:+--version "$APP_VERSION"} ${APP_BUILD:+--build "$APP_BUILD"} && ' +
  'find dist -name "*.map" -delete',
```

The `${VAR:+...}` parts leave the flag out when the variable is unset (an empty `--version ""` would be sent
otherwise). The last step deletes the maps after a successful upload, which is what the plugins do by default; the
shipped bundles keep their `//# sourceMappingURL` comment, which then points at a file that is not there
(harmless; drop the line if you want the maps to ship). The same applies to any tool that calls esbuild with
`write: false`.

For **Rspack**, set `devtool: 'source-map'`: its production default is `devtool: false`, which emits no maps, so
there is nothing to upload (the plugin says so through `onNotice`).

**What these do not cover.** **Angular's builder does not accept esbuild plugins**, so `bugseeEsbuildPlugin`
cannot be used with `ng build`: use `ng add @bugsee/angular` (§2). Bun's bundler, `tsc` and `swc` have no hook
either (also §2). Next.js on webpack uses the webpack plugin.

**Where the settings come from.** The lookup order is: the **plugin option**, then the **process environment**,
then the **`.env.bugsee-build-plugin`** file. The setup wizard writes the app token to that file (kept out of
version control) in your project root, as Sentry's plugin does with `.env.sentry-build-plugin`.

- *Which settings.* Only `BUGSEE_APP_TOKEN`, `BUGSEE_APP_VERSION` and `BUGSEE_APP_BUILD` are read from the file.
  `BUGSEE_ENDPOINT`, `BUGSEE_CLI_PATH` and the others are environment / plugin-option only, on purpose: a file
  that could set them could send every upload, token included, to another host or choose which binary runs.
  (`BUGSEE_CLI_PATH` is read from the process environment only.)
- *Which file.* The nearest copy at or above the bundler's project directory (Vite `root`, webpack/Rspack
  `context`, esbuild `absWorkingDir`; the working directory for Rollup, which reports none), but only up to the
  repository or workspace root (a directory holding `.git` or `pnpm-workspace.yaml`). With no such root, only the
  project directory itself is read. The home directory and everything above it are never read, so a stray
  `~/.env.bugsee-build-plugin` cannot give a token to every project below it.
- *Format.* UTF-8 `KEY=value` lines; optional `export`, quotes, `#` comments.
- *Precedence.* The file only fills gaps: a variable the environment already carries is never overridden, and
  `process.env` is never written to. A blank (whitespace-only) environment variable counts as unset, the same
  rule the version and build already follow.
- *Failure.* A missing, unreadable or malformed file never fails the build; without a token the plugin no-ops. A
  file that is found but unusable (unreadable, UTF-16/binary, holding none of the three keys or only empty values, or sitting in the home directory when that is your project directory) is reported once
  through `onNotice`, naming the file but never its contents.
- `bugsee-cli` run by hand (§2) does NOT read this file: export `BUGSEE_APP_TOKEN` there.

**Options** (all optional except a token, which may also come from env or that file):

| option | env fallback | default | meaning |
|---|---|---|---|
| `appToken` | `BUGSEE_APP_TOKEN` (then `.env.bugsee-build-plugin`) | — | required to upload; absent ⇒ the plugin no-ops |
| `appVersion` | `BUGSEE_APP_VERSION`, then the `version` of the nearest `package.json` at or above the bundler's project directory (Vite `root`, webpack `context`, esbuild `absWorkingDir`; a nearest manifest with no version means none) | `0.0.0` | recorded on the symbol; a fallback join key. Blank or whitespace-only values count as unset. A real value is also baked into the bundle, so the app's SDK reports it (Vite, esbuild, webpack 5, Rspack and Rollup; on webpack 4 nothing can be baked, so only an explicit value is recorded). A `define` you set for `__BUGSEE_APP_VERSION__` is used as the recorded value when it is a plain string; for an expression (or on webpack 4 with no explicit value) the recorded value is left at the default and the plugin warns through `onNotice` until you set `appVersion` too |
| `appBuild` | `BUGSEE_APP_BUILD`, then the CI commit id (`GITHUB_SHA`, `VERCEL_GIT_COMMIT_SHA`, `CI_COMMIT_SHA`, `CIRCLE_SHA1`, `BUILDKITE_COMMIT`, `SOURCE_VERSION`, `RENDER_GIT_COMMIT`, `COMMIT_REF`, `CF_PAGES_COMMIT_SHA`, `GIT_COMMIT`) | `0` | recorded on the symbol; a fallback join key. A real value is also baked into the bundle, so the app's SDK reports it (same bundler coverage and `define` rule as `appVersion`) |
| `endpoint` | `BUGSEE_ENDPOINT` | `https://api.bugsee.com` | API endpoint |
| `deleteMaps` | — | `true` | delete client `.map`s after upload (privacy) |
| `dryRun` | — | `false` | run the CLI with `--dry-run` (no upload, no delete) |
| `uploadInDevelopment` | — | `false` | esbuild / Rspack only: upload from builds the bundler calls development (see §1) |
| `disabled` | — | `false` | turn the plugin off (e.g. dev builds) |
| `vcs` | — | `true` | capture the build's commit SHA / branch (see §1.1); `false` records nothing at all, even an explicit `commit` |
| `commit` | `BUGSEE_BUILD_COMMIT` | detected | explicit commit SHA for this build |
| `allowDirtyCommit` | — | `false` | report a commit even with uncommitted changes |
| `projectRoot` | — | `process.cwd()` | repository root the VCS detection inspects |
| `onNotice` | — | `console.warn` | where user-actionable notices go (distinct from `onError`, which takes failures) |

### 1.1 The build's commit SHA

> **Status: capture only.** The plugin records the commit and `dryRun` prints what it captured, but
> **nothing is uploaded with it yet** — the delivery step is not built. Turning it on today costs two
> short-lived subprocesses (`bugsee-cli vcs-metadata` plus a `git diff` dirtiness probe; up to two more
> `git` reads, in parallel, only when the tree is dirty) per output directory and changes nothing else.
> See `docs/design/source-maps.md` §9.4.

The plugin records which commit the build was made from. This exists for one reason: a source map that does
**not** embed `sourcesContent` gives the backend no way to show you the original source of a crashing frame.
Once delivery lands, a commit will let Bugsee fetch that file from the repository you connected to the app.

Most toolchains embed `sourcesContent` already — esbuild, Rollup, Vite (including their `hidden` modes) and
Next.js production builds all do it by default. The gap is `tsc --sourceMap` without `inlineSources`, bare
`terser`, and Rollup's opt-in `sourcemapExcludeSources`.

Detection is delegated to `bugsee-cli vcs-metadata`, the same resolver the Android Gradle plugin and the
iOS/fastlane agents use, so a Bugsee build looks identical whatever produced it. It reads the CI provider's
environment (GitHub Actions, GitLab CI, Bitbucket Pipelines) and otherwise falls back to `git`.

**It never fails a build.** No `git`, no repository, no commits yet, a shallow clone, a detached HEAD, a CI
container with no `.git` at all, or a `bugsee-cli` that is missing or too old — every one of those simply
means no commit is recorded.

**A dirty working tree drops the commit.** If you build with uncommitted changes to tracked files, the SHA no
longer describes what was built, and fetching source at it would show you *the wrong lines of code* for a
frame. That is worse than showing none, so the SHA is omitted (`branch`, `repo` and the rest still ship) and
the reason is printed, naming the changed files (the first 10 plus a count) and the two ways out:
`BUGSEE_BUILD_COMMIT=<sha>` (or the `commit` option) and `allowDirtyCommit: true`. Untracked files are not
counted — they change nothing about any committed file.

**On GitHub Actions, GitLab CI and Bitbucket Pipelines, a dirty tree keeps the commit** when the SHA comes from the provider (`GITHUB_SHA`,
`CI_COMMIT_SHA`, `BITBUCKET_COMMIT`) and equals the checked-out `HEAD`: CI builds often rewrite tracked
files (env files, changelogs, version stamps) before bundling, and the SHA is still what the runner checked
out. A warning lists the changed files. If the provider's SHA is not `HEAD`, or `HEAD` cannot be read, the
commit is dropped as above. Bitbucket pull-request pipelines check out a merge of the source and destination branches while `BITBUCKET_COMMIT` is the source commit, so there a dirty build normally drops the commit (use `BUGSEE_BUILD_COMMIT` if you want it recorded). Local builds, and CI systems the resolver does not recognise (Jenkins, CircleCI,
Buildkite and others, which fall back to `git`), are treated as local: a dirty tree drops the commit.

Two consequences worth knowing, because they make the drop permanent rather than occasional on a local
build (on CI with the provider's SHA equal to `HEAD` the commit is kept and only warned about):

- The check runs **after** your build has written its output, and covers the **whole repository**, not just
  `projectRoot`. So a repo that tracks generated content — a committed `dist/`, a generated `version.ts`, a
  lockfile the build refreshes — is dirty *because of the build itself*, on every build. In a monorepo, an
  unrelated dirty package also counts.
- Pass `allowDirtyCommit: true` if that describes your repo and you would rather have the approximate
  answer, or commit the generated files before building.

The check covers the whole repository even when your build runs from a subdirectory, and a rewritten
mtime (a fresh CI checkout, a restored build cache) does **not** count as a change — only real content
differences do.

**A known gap.** The check compares your tree against local `HEAD`, but on CI the SHA usually comes from the
provider's environment. If those are different commits (a checkout of an explicit `ref`, a PR merge commit
vs the branch head), the tree reads clean and the recorded SHA still is not what was built. (Only on
GitHub Actions, GitLab CI and Bitbucket Pipelines, and only when the tree is dirty, is the SHA compared
with `HEAD`; a dirty build of a different ref there loses the SHA.)

**Overriding.** A build made from an artifact rather than a checkout has no working tree to inspect; pass
`commit` (or set `BUGSEE_BUILD_COMMIT`) with the SHA. An explicit value skips the dirty check. It must be
7-64 hex characters — a branch name or tag is ignored rather than sent.

## 2. Any other target — the universal CLI step (Bun, tsup, tsc/swc, Angular, no-plugin builds)

The plugins are **not** the mechanism — `bugsee-cli` operates on a finished output directory, whatever produced
it. For toolchains without a usable plugin hook (Bun's built-in bundler, tsup, `tsc`/`swc`, custom pipelines), run
the CLI as a **post-build step**:

```bash
# 1. build with EXTERNAL source maps enabled, e.g.:
bun build ./src/index.ts --outdir dist --sourcemap=external
#   tsc --sourceMap · ng build --source-map · esbuild --sourcemap …

# 2. inject debug-IDs into the built bundles + their maps (BEFORE you deploy):
bugsee-cli sourcemaps inject ./dist

# 3. upload the maps (keyed by the injected debug-ID):
BUGSEE_APP_TOKEN=… bugsee-cli debug-files upload ./dist \
  --type sourcemaps --version "$APP_VERSION" --build "$APP_BUILD"
```

**Angular — `ng add @bugsee/angular`.** Run it once in the workspace (`ng add @bugsee/angular --app-token <token>`):

```bash
ng add @bugsee/angular
npm run build:bugsee        # ng build --configuration production, then bugsee-angular-upload
```

It turns on hidden script source maps in the production configuration
(`"sourceMap": { "scripts": true, "styles": false, "hidden": true }`), launches the SDK in `main.ts`, registers
`BugseeErrorHandler` in your providers, adds the `build:bugsee` script, and keeps the token in
`.env.bugsee-build-plugin` (added to `.gitignore`). Where it cannot find your bootstrap it changes no source and prints
the lines to add. Running it again changes nothing. A plain `ng build` does not upload; run `build:bugsee` where you
build for release, with `BUGSEE_APP_TOKEN` set (or the env file present).

`bugsee-angular-upload` is the step the script runs, and you can run it yourself after any `ng build` (it finds the
output from `angular.json`): `--project`, `--configuration`, `--dist <dir>`, `--dry-run`, `--keep-maps`,
`--fail-on-error`, `--strip-sources-content`, `--help`. The same thing is a function:
`import { uploadAngularSourcemaps } from '@bugsee/angular/sourcemaps'`. It works on both Angular builders — the
esbuild `application` builder (the default since 17, output in `dist/<project>/browser`) and the webpack
`browser` builder (`outputPath` is the browser directory) — because it only needs the finished output.

- **`subresourceIntegrity: true` is supported.** Angular writes a hash of every script into `index.html` (the lazy
  chunks in an import map, or in the runtime chunk on the webpack builder) and, with SSR, into the copy of that page
  its server serves. The step stamps the bundles,
  then re-writes those hashes to match and checks them, so the page keeps loading. (The CLI on its own refuses such a
  build; this is what `--allow-sri` assumes you do.)
- **A build with a service worker works.** `ngsw.json` (one per locale for a localized build) lists the SHA-1 of every
  file it caches and the service worker rejects a changed one, so after stamping the step re-computes those entries
  and checks them; if one cannot be reconciled it restores the build and uploads nothing.
- **If the output moved** (`ng build --output-path other`), pass `--output-path other` (or `--dist <browser dir>`). When the output is named by its browser directory (also `browser/<locale>`) and a sibling `server/` exists inside the project, the output root is re-sealed, because the server embeds the page (for one locale of several, only that locale and its `server/<locale>` pages: Angular emits identical shared scripts into every locale, and the others must keep pinning their unstamped copies); if the output root is the project root itself (or outside it) the tool says it cannot, and you should build into its own directory and use `--output-path`. A
  problem locating the output is printed and the command exits 0, so it cannot fail a pipeline whose build
  succeeded; `--fail-on-error` makes it exit non-zero.
- **Only `browser/` is uploaded.** An SSR server bundle's errors are reported by the Node SDK.
- `outputHashing: "all"` (the default in production) keeps the file names unique per build; the debug-ID, not the
  file name, is what links a frame to its map.

By hand, without the schematic (any Angular version), the same two steps are:

```bash
ng build --configuration production      # with sourceMap.scripts true in angular.json
BUGSEE_APP_TOKEN=… npx bugsee-angular-upload --configuration production
```

Do not run `bugsee-cli sourcemaps inject` yourself on an Angular build that has `subresourceIntegrity`: it refuses
(or, with `--allow-sri`, leaves a page whose hashes no longer match, which the browser blocks).

`inject` must run **before deployment** so the shipped bundle carries the debug-ID + the `_bugseeDebugIds` runtime
stub the SDK reads. This is exactly what the plugins automate; the CLI is the same engine, just invoked by hand.

## 3. What links a frame to the right map

- **`inject`** finds each bundle's map via its own `//# sourceMappingURL=` comment (or the `<bundle>.map` sibling)
  and writes the **same** debug-ID into the bundle *and* its map. The bundle is the authority on which map is its own.
- At crash time the SDK reports that debug-ID (from `_bugseeDebugIds`); the server selects the matching map. You
  never pre-pick a "final" map — the debug-ID of the code that actually ran does it. Multiple bundles/chunks coexist,
  each with its own ID.

**Correctness requirements & limits:**
- **Composed maps.** If your build has multiple transform layers (e.g. a separate post-bundler minifier), make sure
  the toolchain emits a *composed* final map (`generated` = shipped code, `sources` = original). Bundlers chain maps
  automatically; a standalone step must compose them (`source-map`'s `applySourceMap`). `bugsee-cli` trusts the final
  map on disk — it does not compose layers itself.
- **Inspect what will be picked.** Both commands take `--dry-run` — run `bugsee-cli sourcemaps inject --dry-run`
  (and `debug-files upload --dry-run`) to see the pairings/uploads without performing them.
- **Not covered: bytecode targets.** React-Native/Hermes compiles JS → bytecode, which drops the injected comment
  and stub, so the running code reports no debug-ID. That needs a Hermes-specific compose flow and is handled by the
  separate React-Native SDK, not this (web/node/bun) SDK.

## 4. Check a build: `bugsee-sourcemaps-doctor`

When a production crash does not de-minify, run the doctor against the build output you actually deployed (or are about to). It is offline: it reads the files and makes no network call. The token is only looked up (never printed) so the report can say where it comes from; a missing token is a warning, not an error.

```bash
npx --package=@bugsee/bundler-plugin-core bugsee-sourcemaps-doctor dist              # readable report, fix hint per finding
npx --package=@bugsee/bundler-plugin-core bugsee-sourcemaps-doctor dist --json       # for CI (schemaVersion 1)
npx --package=@bugsee/bundler-plugin-core bugsee-sourcemaps-doctor dist --strict     # warnings fail the step too (exit 1)
npx --package=@bugsee/bundler-plugin-core bugsee-sourcemaps-doctor dist --deployed   # the directory is served: leftover .map files warn
```

The binary ships in `@bugsee/bundler-plugin-core`, so always name the package as above (a bare `npx bugsee-sourcemaps-doctor` is only safe when it is already linked into `node_modules/.bin`, which pnpm and Yarn do for direct dependencies only; otherwise npx asks the public registry for an unrelated name).

`--strict` passes straight after a default plugin run (maps removed after upload, bundles stamped) when the directory holds only what the build emitted. Scripts copied in (Vite `publicDir`, a copy plugin) are never stamped by the plugin and are indistinguishable from a bundle that lost its stamp: exclude them by path, relative to the checked directory (Vite copies `public/` to the ROOT of the output, so `--exclude sw.js --exclude 'pdf.worker.min.mjs*'`; repeatable; listed as `output.excluded`, and a pattern that matches nothing is reported as `output.exclude-unmatched`). `--exclude` only removes files from the audit, not from what you deploy. A directory that is a project (has a `package.json`) and is the working directory is walked fenced (no `src`, `test`, dot-directories, depth > 6), and the skipped directories are listed as `output.walk-fenced`. Other options: `--ignore <id>` (repeatable; hard failures such as `output.no-js` cannot be ignored), `--project-root`, `--max-map-mb`, `--no-env`, `--`.

Exit codes: `0` ok, `1` warnings only (with `--strict`), `2` errors. The package is `@bugsee/bundler-plugin-core`; the same report is available in code as `diagnoseBuildOutput(dir, options)`.

Typical findings and what to do:

| ID | Meaning |
|---|---|
| `stamp.missing-debug-id` / `stamp.missing-registration` | A bundle is not stamped (or only has the comment, not the runtime registration). Add the plugin, or run `bugsee-cli sourcemaps inject <dir>` after the build. |
| `stamp.map-id-mismatch` / `stamp.map-no-debug-id` | The map's `debugId` is not the bundle's. A step ran after stamping; stamp last. |
| `map.ambiguous` | A bundle with no `sourceMappingURL` and no sibling `<bundle>.map` (a hidden map the bundler wrote elsewhere, e.g. `maps/[file].map`) could not be paired with exactly one map: several maps fit, or two bundles could take the same one. Its debug ID was not checked. Point the bundle at its map or keep one map per bundle name under the map directory. |
| `map.pointer-dangling` | The bundle's `sourceMappingURL` points at a map that is not on disk. A note when no `.map` is left and every bundle is stamped (maps removed after upload); otherwise a warning. Use hidden maps to avoid the 404. |
| `map.inline` | The map is a `data:` URL inside the bundle: nothing to upload, and it ships to every visitor. |
| `map.sources-unresolvable` | No `sourcesContent` and the sources are not on disk: frames will have no source lines. |
| `map.public-leftover` | `.map` files are in the directory. A note by default; a warning with `--deployed` (you serve this directory). Keep `deleteMaps` on, or remove the maps / leave them out of the deploy (`--exclude` does not help: it only hides them from this audit). |
| `sri.unstamped-hazard` / `sri.mismatch` / `sri.manifest-hashes` | Subresource Integrity hashes pin these scripts; stamping after hashing makes the browser block them. |
| `env.token-missing` | No app token is visible to the build (a warning): the plugin is disabled and uploads nothing, which is fine if you upload with `bugsee-cli` by hand. `env.token-source` says where a found token comes from, never its value. |

The doctor reports which source supplied the token (`env.token-source`: option, environment variable or `.env.bugsee-build-plugin`), never the token. It reads only regular files inside the directory you give it and checks a map's size before reading it. Checks that need the backend (is the map for this ID uploaded? does the deployed URL serve a stamped bundle?) are not part of this command yet.
