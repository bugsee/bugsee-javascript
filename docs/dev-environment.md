# Bugsee JavaScript SDK — Dev Environment & Tooling

**Status:** v1.1 (2026-05-30) — *in use*. The repo is bootstrapped: pnpm + turbo workspace, Vitest + Biome + tsc + madge wired, 53 packages (all implemented — see `docs/PROGRESS.md`), with a GitHub Actions CI gate (`.github/workflows/ci.yml`: lint → typecheck → cycles → per-package coverage). This file consolidates the toolchain decided in `docs/design/sdk-design.md` (§12.1, §12.3, §12.5, §5.3) and `docs/implementation-standards.md` (§13). Source of truth for the live commands is the **Commands** section below.

---

## Prerequisites

| Tool | Version | Required for |
|---|---|---|
| **Node.js** | **22.18+, 24.11+ or ≥26** (not 23, not 24.0-24.10) | Development tooling runtime (tsup 9 engine range: pnpm, Vitest, Rollup, tsup, lint, type-check, builds). The *SDK runtime* floor is unchanged: Node ≥18 (see Tier-1 below) |
| **pnpm** | **≥9** | Package manager (strict node_modules, monorepo workspaces) |
| Bun | ≥1.1.13 | Building/smoke-testing `@bugsee/bun`; optional otherwise |
| Wrangler (Cloudflare) | current | Smoke-testing `@bugsee/cloudflare` (`wrangler dev`) |
| Vercel CLI | current | Smoke-testing `@bugsee/vercel-edge` |
| Playwright browsers | current | Browser e2e (`npx playwright install`) |

Node + pnpm are the only hard requirements for general development; the others are needed only when working on (or smoke-testing) their respective platform packages.

## Target runtimes

Tooling runs on Node; the SDK is **built for and smoke-tested on** each target runtime separately (coverage is measured per runtime — see Testing). Tier-1: browsers, Node ≥18, Bun ≥1.1.13. Tier-2: Cloudflare Workers, Vercel Edge, Web/Service Workers. Electron ships in v1 (`@bugsee/electron`, main + renderer + native). Module format: **ESM-only** for tier-0; **ESM+CJS** for core/platform/framework/umbrella (design §12.5).

## Package manager & monorepo

| Concern | Tool | Notes |
|---|---|---|
| Package manager | **pnpm ≥9** | Workspaces; exact-pin `@bugsee/protocol` across consumers, caret ranges elsewhere |
| Monorepo orchestration | **Turborepo** | Mandatory **remote cache** from day one (provider OPEN — R2 self-hosted vs Vercel, §18.21). Pipeline: `build:types` ∥ `build:transpile` → `build:bundle` → `build:size-check` |
| Versioning + changelog | **Changesets** | Independent per-package versioning; `--snapshot` for PR preview publishes (`pnpm add @bugsee/browser@pr-1234`) |

## Build & bundling

| Layer | Tool | Why |
|---|---|---|
| Tier-0 packages | **tsup** | Simple; no bundle-size optimization needed |
| Platform / framework / replay | **Rollup 4** + shared `@bugsee/rollup-utils` | Conditional exports, tree-shaking, `__BUGSEE_DEBUG__` replacement, sourcemaps |
| Transpiler | **swc** | Fast; native decorators/JSX |
| Minifier | **Terser** | DCEs the `DEBUG_BUILD && …` form; prod `global_defs: { __BUGSEE_DEBUG__: false }` |
| Public type rollup | `tsc --emitDeclarationOnly` + **api-extractor** | Flattens public types for `@bugsee/browser`, `@bugsee/node`, framework adapters, umbrella |

`__BUGSEE_DEBUG__` defaults to **`false`** in published npm artifacts; **`@bugsee/vite-plugin` / `@bugsee/webpack-plugin` are required at v1** to inject `define: { __BUGSEE_DEBUG__: false }`, else Vite/Next dev throws `ReferenceError` (§12.3, §18.23).

## Lint, format & static checks

| Tool | Use |
|---|---|
| **Biome** | Formatting + base lints |
| **Oxlint** | Type-aware lint rules in CI |
| **madge `--circular`** | No circular / dev-dep cycles (e.g. `@bugsee/service` must not import `@bugsee/replay`, §5.3) |

## Testing & quality

Methodology (test-first TDD + per-entity **mutator loop** + integration tests at every boundary) is binding — see `docs/implementation-standards.md`.

| Tool | Use |
|---|---|
| **Vitest** | Unit + integration; `--typecheck` for type-level contract tests |
| **Vitest + v8 coverage** | Coverage gate **100% line / ≥90% branch, per runtime** (CI-blocking); exclusions only via annotated `/* v8 ignore */` + justification |
| **Stryker Mutator** (Vitest runner) | Mutation testing — **opt-in** (on-demand/nightly), not a blocking gate |
| **Playwright** | Browser e2e |
| Per-runtime smoke harnesses | `bun test` / `wrangler dev` / Vercel CLI, under `dev-packages/` |
| **Verdaccio** + ~10 fixture apps | Framework e2e |
| Bundler tests (`dev-packages/bundler-tests/`) | Tree-shake regression across webpack/rollup/vite/esbuild/turbopack/parcel |
| **size-limit** + **bundlemon** | Bundle-size budgets (CI-blocking); PR comments |
| Wire snapshots (`dev-packages/wire-snapshots/`) | Wire-format compatibility; snapshot update requires a `backend-ref: <PR>` commit line |

## CI gates

**Blocking:** coverage (100% line / ≥90% branch, per runtime), size-limit budgets, `madge --circular`, Oxlint type-aware rules, type tests, wire-format snapshots.
**Non-blocking:** Stryker mutation run (opt-in / nightly).

**PR metrics comment (informational, never a gate):** every pull request gets one comment with the change in test coverage (totals + per-package, against the per-package gate) and in package sizes (raw + gzip of each package's ESM `dist/`), compared with the latest green `main` run. Nothing is measured twice: the CI `coverage` shards and the `typecheck` (build) job upload `metrics-coverage-<shard>` / `metrics-size` artifacts (`scripts/pr-metrics/cli.mjs collect`), and `.github/workflows/pr-metrics.yml` (a privileged `workflow_run` workflow that never checks out PR code and treats the artifacts as untrusted data) renders and upserts the comment. It runs from the default branch, so a change to that workflow only takes effect once merged. `pnpm ci:local` writes the same JSON to `metrics/`; render a comment locally with `node scripts/pr-metrics/cli.mjs render --head <dir> [--base <dir>] --out comment.md`.

## Versioning & release

Changesets, independent versioning. `@bugsee/protocol` exact-pinned by every consumer (protocol drift is dangerous); others use caret ranges. Release: `pnpm changeset` → `pnpm version-packages` → `pnpm release` (CI publishes from `main` after tag). **Releasing the version on `main`:** bump with `node scripts/bump-version.mjs <semver>` (merge the PR), then run `scripts/release.sh [--tag <dist-tag>]` from a clean `main`. It checks CI, first-publishes any package that was never on npm (trusted publishing cannot do a first publish, so that step needs your npm auth/2FA), runs the Release workflow (dry run, then real), verifies every package on the registry, and tags + creates the GitHub release. It is resumable. `--tag beta --also-latest` (workflow input `also_latest`) also points `latest` at the version, through `scripts/dist-tag-all.mjs` over OIDC; this needs "Allow npm dist-tag" enabled in each package's trusted-publisher settings on npmjs.com (off by default; `npm trust` cannot set it) and npm >= 11.21.0, which the workflow installs. Re-running it after the publish only moves the tag. It never moves `latest` to a LOWER version than it points at (the dry run checks this too); `node scripts/dist-tag-all.mjs --tag latest --allow-downgrade`, run locally with `npm login`, is the deliberate override. CDN bundles publish **SRI hashes** per release; Rollup build fails if `eval`/`Function()`/`setTimeout(string)` appears (§12.6/§12.9).

## Open / unconfirmed tooling decisions

- **Turbo remote-cache provider** — R2 self-hosted (recommended) vs Vercel free tier (§18.21).
- **`fflate`** — depend (recommended, ~13 KB MIT) vs vendor (§18.25).
- **CDN host** — `cdn.bugsee.com`? coordinate with infra (§18.26).
- **License** — open-source vs proprietary; affects contribution model (§18.27).

## Commands

Package manager: **pnpm 11.3.0** (declared in root `package.json` `packageManager`). Task runner: **turbo** (`turbo.json`). All commands run from the repo root unless noted.

### Reproducing the CI gate locally

```bash
pnpm ci:local                 # the `check` gate: lint → typecheck → cycles → coverage → unit  (~35 s)
pnpm ci:local --e2e           # also the `e2e` gate: node · bun · real frameworks       (~4 min)
pnpm ci:local --force         # ignore the turbo cache so every package really re-runs
```

**`pnpm test` is not what CI runs.** The gate runs `turbo run test:coverage` (each package enforcing its
own thresholds) plus `turbo run test:unit` (harness-owned suites that define no `test:coverage` script and
are therefore invisible to the other task). A change can pass `pnpm test` and still fail the gate — that
is how several red builds reached `main`. `scripts/ci-local.sh` mirrors `.github/workflows/ci.yml`
command for command (serially, job by job) and is kept in lockstep with it BY HAND.

**CI runs on GitHub-hosted `ubuntu-latest` runners**, as PARALLEL jobs (the repository is public, so a
self-hosted runner must never run it — see the header of `ci.yml`):

| Required check (aggregator) | Jobs it waits for |
|---|---|
| `Lint · Typecheck · Cycles · Coverage` | `lint` (biome, madge, publishable) · `typecheck` (build, consumer types, dist checks) · `tsc` × 2 · `coverage` × 5 package shards · `harness-unit` · `unit-node24` × 3 (every package's unit tests on Node 24) |
| `E2E (node · bun · real frameworks)` | `e2e-suite`: instrumentation serial-1…20 and parallel-1…2, nextjs source-maps-1…5 / clean-install / rest-1 / rest-2, nuxt, nuxt5, nuxt5-nitro2, nuxt4-legacy, sveltekit, astro, bun |

**Every job should stay under 5 minutes**, set-up (about 100 s) included.

**The instrumentation e2e shards** are computed by `packages/instrumentation-tests/test/e2e-shards.ts` from
the job's name (`E2E_SHARD`), balanced by the seconds per file in `test/e2e-times.json` (refresh from the job
logs). A file that bounds a time, or a count over a window, is listed in `SERIAL` with its reason and shares no
job's CPU; the others run `WORKERS` (3) at a time. **`WORKERS = 1` puts everything back one after another.** A
new file is picked up by itself; one that reads a clock or has an upper bound fails `e2e-shards.test.ts` until
it is listed in `SERIAL` or in `AMPLE`. A suite too long for one job is a `*.suite.ts` with one file per
engine or runtime (`slice.ts`); `packages/nextjs-e2e`'s source-maps suite is split into five parts likewise.

Branch protection requires only the two aggregator names; each aggregator runs `if: always()` and fails
unless every job it needs succeeded (failed, cancelled and skipped all fail it). The shard tables are
pinned by `packages/instrumentation-tests/test/ci-shards.test.ts`: every package with `test:coverage` /
`test:e2e` is in the tables, and each `rest` shard excludes exactly what its siblings take — so a new
package or e2e file lands in a `rest` shard, never nowhere. Rebalance by moving entries between shards (the
test fails until both sides agree). The `build` job builds every package once and saves turbo's BUILD cache
(nothing else is ever in it); every job that runs turbo waits for it and restores it, so none builds the dists
again. A pull request also restores its base commit's cache: when that commit's run saved one and the lockfile is
the same, an unchanged package is not rebuilt at all.

What differs from a developer's machine:

- **Node version.** CI pins Node `>=22.23.4 <23` (Astro 7 refuses anything older); the script warns when the local major differs. Extra CI jobs (`unit-node24`) run every package's unit tests on Node 24 (native `URLPattern`, #772).
- **OS.** CI is linux-x64; `pnpm ci:local` usually runs on macOS arm64. An OS-specific difference (paths,
  case sensitivity, a missing binary) can pass on one and fail on the other.
- **A clean machine.** Every job starts on a fresh VM, so nothing leaks between runs. The nuxt/sveltekit/astro
  harnesses bind fixed ports; `scripts/free-e2e-ports.sh` clears them before and after each e2e job (a hung
  harness within one run, or a developer's machine), and `pnpm ci:local --e2e` runs it too.

⚠️ **Never assert wall-clock durations.** Hosted runners are shared and noisy; a timing-shaped failure on CI
is not necessarily a real race, and a fast machine can lose a race a slow one always wins. Assert ratios,
not budgets.

### Install

```bash
pnpm install                              # install workspace dependencies
```

**Vendored rrweb recorder.** `vendor/rrweb-record` is a workspace package (`pnpm-workspace.yaml`), and `@bugsee/rrweb` depends on it as `workspace:*`, so `node_modules` holds a SYMLINK to it (its `rrweb` / `@rrweb/types` devDependencies exist only so its typings resolve through the symlink): editing, pulling or rebasing a change to `vendor/rrweb-record/record.js` takes effect at once, with no reinstall. (It used to be a `file:` dependency, which pnpm installs as a stale COPY; see issue #383.) The published `@bugsee/rrweb` is unaffected: tsup bundles the recorder into `dist`. A guard test in `packages/rrweb/src/index.test.ts` compares the resolved `record.js` with the vendored file and fails with a "run a clean reinstall" hint if a copy ever sneaks back in (`rm -rf node_modules packages/rrweb/node_modules && pnpm install`).

### Build

```bash
pnpm build                                # turbo run build (all packages)
pnpm --filter @bugsee/<pkg> build         # build one package
```

> Packages currently export their TypeScript source directly via `exports: { ".": { "import": "./src/index.ts" } }`, so the monorepo CONSUMES source — no build step is required to develop or test inside the repo. `pnpm build` produces `dist/` for publishing.

### Test (Vitest)

```bash
pnpm test                                 # all packages, one run
pnpm test:watch                           # vitest watch mode
pnpm test:coverage                        # all packages with coverage
pnpm --filter @bugsee/<pkg> exec vitest run             # one package
pnpm --filter @bugsee/<pkg> exec vitest run src/<file>.test.ts   # one file
pnpm --filter @bugsee/<pkg> exec vitest run -t "<test name fragment>"  # one test
pnpm --filter @bugsee/<pkg> exec vitest run --coverage  # one package with coverage
```

**Coverage gate per package (vitest v8 thresholds):** **100% line / function / statement, ≥90% branch (aggregate)**. Failing the gate fails the run.

### Type-check

**Vitest does NOT typecheck.** Always run `tsc` per package before committing.

```bash
pnpm typecheck                            # turbo run typecheck → tsc --noEmit per package
pnpm --filter @bugsee/<pkg> exec tsc --noEmit           # one package
```

### Lint & format (Biome)

```bash
pnpm lint                                 # biome check . (read-only)
pnpm lint:fix                             # biome check --write . (auto-fix safe issues; unsafe fixes — e.g. unused-import removal — stay as warnings, fix manually)
pnpm format                               # biome format --write .
```

### Cycles

```bash
pnpm check:cycles                         # madge --circular --extensions ts packages
```

### Strict consumer types

```bash
pnpm check:consumer-types                 # real framework objects vs the SDK's structural types, under exactOptionalPropertyTypes
```

Each adapter's `src/consumer-types.test-d.ts` assigns the REAL framework object (hapi `Server`, elysia app, Kit `Handle`/`sequence`, vue-router `Router`, Cloudflare `env`; for React 19 a verbatim copy of its `RootOptions`, since the workspace pins `@types/react-dom@18`) to the SDK's structural type with no cast; the plain `tsc` typecheck covers it, and a package with a `tsconfig.exact.json` is also checked under `exactOptionalPropertyTypes` by this script.

### Mutation testing (Stryker, opt-in)

```bash
pnpm mutation                             # turbo run mutation (per-package Stryker run)
```

> Mutation testing is **not** a blocking gate. The always-on discipline is the per-entity **mutator loop** in `docs/implementation-standards.md` §2 (inject a bug → confirm a test catches it → restore). Stryker is run on demand to audit test strength.

### Per-runtime smoke + Node-version matrix

- **Cross-runtime e2e:** `pnpm test:e2e` (`@bugsee/instrumentation-tests`) boots the REAL SDK in separate node (via tsx) / bun processes against a mock collector and asserts the uploaded bundles (logs/network/profile/ANR/crash/server-context/disk-recovery/off-thread-worker). A runtime whose binary is absent is skipped.
- **Cross-Node-version matrix:** `pnpm test:matrix` (`scripts/test-matrix.sh`, nvm-based, CI-agnostic) runs a vitest-free scenario smoke (`smoke.ts`) via `tsx` under each installed Node version — covering **Node 18**, where vitest 4 cannot load (`rolldown`'s `node:util.styleText`). `pnpm test:matrix 18 20` picks a subset; `--full` also runs `pnpm test` on each Node ≥ 20. (Complementary axes: `pnpm test` is the host-Node unit suite; `pnpm test:e2e` is the cross-runtime axis.)
- The Node SDK's in-process e2e coverage is also in `packages/node/src/launch.integration.test.ts` (real loopback `http.createServer`, full session → issue → signed PUT → durable-queue recovery).

### Pre-commit checklist

Before committing, run all four gates:

```bash
pnpm lint && pnpm typecheck && pnpm check:cycles && pnpm test
```

The repo currently has no git pre-commit hook installed — these gates are operated manually.

> Mirror any change to these commands into `CLAUDE.md` "Current state" so a fresh agent session sees the same picture.
