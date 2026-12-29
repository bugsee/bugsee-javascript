#!/usr/bin/env bash
# Run the GitHub Actions CI gate locally, step for step.
#
#   pnpm ci:local            # the `check` gate (lint → typecheck → cycles → coverage → unit)
#   pnpm ci:local --e2e      # also the `e2e` gate (node · bun · real frameworks), ~5 min
#   pnpm ci:local --force    # ignore the turbo cache, so every package really re-runs
#   pnpm ci:local --no-install
#
# WHY THIS EXISTS: `pnpm test` is NOT what CI runs. The gate runs `turbo run test:coverage`
# (each package enforcing its own thresholds) and `turbo run test:unit` (harness-owned suites that
# define no test:coverage script and are therefore invisible to the other task). A change can pass
# `pnpm test` and still fail the gate.
#
# Kept in lockstep with .github/workflows/ci.yml, and CHECKED: packages/instrumentation-tests/test/ci-local-drift.test.ts (part of
# the gate) compares the steps below, in order and with their environment, with the run steps of the workflow's `check` jobs
# (`lint`, `typecheck`, `tsc`, `coverage`, `harness-unit`; NOT the Node 24 lane `unit-node24`, which needs a second Node: run
# `pnpm exec turbo run test --concurrency=2` under Node 24 to reproduce it: the lane bounds turbo at 2 packages, #814) and its install with .github/actions/setup; and the e2e part's commands and
# browsers with the `e2e-suite` shards. A step added there fails until it is added here.
# The workflow runs each gate as several PARALLEL jobs (two aggregator jobs carry the required check names); this
# script runs the same commands serially, job by job in the workflow's order, and unsharded: the coverage and e2e
# shards together are exactly `turbo run test:coverage` / `turbo run test:e2e` (packages/instrumentation-tests/
# test/ci-shards.test.ts holds them to that).
set -uo pipefail

cd "$(dirname "$0")/.."
# CI names a shard per job; one left in the environment would run that shard alone and report the whole gate as passed.
unset E2E_SHARD

RUN_E2E=0
FORCE=""
INSTALL=1
for arg in "$@"; do
  case "$arg" in
    --e2e) RUN_E2E=1 ;;
    --force) FORCE="--force" ;;
    --no-install) INSTALL=0 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
red() { printf '\033[31m%s\033[0m\n' "$1"; }
green() { printf '\033[32m%s\033[0m\n' "$1"; }
yellow() { printf '\033[33m%s\033[0m\n' "$1"; }

# The runner uses Node 22 (pinned in the workflow; the `unit-node24` lane alone uses 24). A different major here is a real source of
# divergence — a syntax or API difference can pass locally and fail there, or vice versa.
#
# CI runs on GitHub-hosted Linux (ubuntu-latest) and this script usually runs on macOS, so an
# OS-specific difference (paths, case sensitivity, a missing binary) can pass here and fail there.
# The Node major is the other thing that can diverge.
CI_NODE_MAJOR=22
LOCAL_NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$LOCAL_NODE_MAJOR" != "$CI_NODE_MAJOR" ]; then
  yellow "! Node v$LOCAL_NODE_MAJOR locally, v$CI_NODE_MAJOR on the runner — results can differ."
fi

# Astro 7 refuses to build below Node 22.23.4, so a 22.x older than that fails astro-e2e here too.
if [ "$LOCAL_NODE_MAJOR" = "22" ] && ! node -e 'const [a,b,c]=process.versions.node.split(".").map(Number);process.exit(b>23||(b===23&&c>=4)?0:1)'; then
  yellow "! Node v$(node -p 'process.versions.node') is below the 22.23.4 floor CI uses (Astro 7) — astro-e2e will fail."
fi

FAILED=()
STEP_TIMES=()

step() {
  local name="$1"; shift
  bold "── $name"
  local started
  started=$(date +%s)
  if "$@"; then
    STEP_TIMES+=("$(( $(date +%s) - started ))s  $name")
    green "   ok"
  else
    STEP_TIMES+=("$(( $(date +%s) - started ))s  $name  [FAILED]")
    red "   FAILED: $name"
    FAILED+=("$name")
  fi
}

# `--frozen-lockfile` is part of the gate: it fails when the lockfile is out of sync with a
# package.json, which is otherwise only discovered on the runner.
if [ "$INSTALL" -eq 1 ]; then
  step "Install dependencies (frozen lockfile)" pnpm install --frozen-lockfile
fi

# job `lint`
step "Lint (biome)" pnpm lint
step "Dependency cycles (madge)" pnpm check:cycles
step "Publishable packages" pnpm check:publishable
step "Runtime @bugsee imports are declared dependencies" pnpm check:runtime-deps
# job `typecheck`
step "Build (turbo)" pnpm exec turbo run build $FORCE
step "Strict consumer types" pnpm check:consumer-types
step "Dist survives source-map-comment stripping" bash -c 'pnpm --filter @bugsee/rrweb build && pnpm check:dist-sourcemaps'
step "Published builds share one core" bash -c 'pnpm check:dist-inlining && pnpm --filter @bugsee/instrumentation-tests test:dist'
step "Collect package size metrics" node scripts/pr-metrics/cli.mjs collect size --out metrics/size.json
# job `tsc`
step "Typecheck (tsc)" pnpm typecheck
# job `coverage` (every shard)
step "Test + per-package coverage gate (vitest)" pnpm exec turbo run test:coverage $FORCE
step "Collect coverage metrics" node scripts/pr-metrics/cli.mjs collect coverage --out metrics/coverage.json
# job `harness-unit`. The workflow step sets BUGSEE_REQUIRE_OTEL3=1: on Node 22 the otel3-compat suite must RUN, and a too-old Node
# fails it rather than skipping it silently. A step's env is compared too (ci-local-drift.test.ts).
step "Harness unit tests (vitest)" env BUGSEE_REQUIRE_OTEL3=1 pnpm exec turbo run test:unit $FORCE

if [ "$RUN_E2E" -eq 1 ]; then
  # The workflow's `e2e-suite` shards, run as one. The harness SKIPS a runtime whose binary is absent, so a
  # missing bun would quietly test less rather than fail — same reason the workflow verifies the matrix before running.
  bold "── Verify the runtime matrix is complete"
  MISSING=0
  for bin in node bun; do
    if command -v "$bin" >/dev/null 2>&1; then
      printf '   %-5s %s\n' "$bin" "$("$bin" --version 2>&1 | head -1)"
    else
      red "   $bin is NOT installed — the e2e harness would silently skip it"
      MISSING=1
    fi
  done
  if [ "$MISSING" -eq 1 ]; then
    FAILED+=("Runtime matrix incomplete")
  else
    # Playwright ships a downloader, not the browsers. A developer who has run it before already
    # has them cached, which is precisely why their absence on CI went unnoticed — so this mirrors
    # the workflow rather than assuming a warm cache. The SAME browsers as the runner: the union of the `e2e-suite` shards' `browsers`
    # (each shard installs only its own; this runs every shard), which is also scripts/ci-install-playwright.sh's default. Compared by
    # ci-local-drift.test.ts. No --with-deps: those are the runner's Linux libraries.
    step "Install Playwright's browsers (Chromium, Firefox, WebKit)" pnpm --filter @bugsee/instrumentation-tests exec playwright install chromium firefox webkit

    # Same reason the workflow does this: nuxt/sveltekit/astro bind fixed ports, and a Ctrl-C'd
    # run can leave the dev server holding one. The next run then dies with EADDRINUSE and looks
    # like a broken change rather than leftover state.
    step "Free the harness ports" bash scripts/free-e2e-ports.sh
    step "E2E suites (turbo run test:e2e)" pnpm exec turbo run test:e2e $FORCE
    bash scripts/free-e2e-ports.sh >/dev/null 2>&1 || true
  fi
fi

echo
bold "── Summary"
for t in "${STEP_TIMES[@]}"; do echo "   $t"; done
echo
if [ "${#FAILED[@]}" -eq 0 ]; then
  green "CI gate passed locally."
  if [ -z "$FORCE" ]; then
    echo "   (turbo served some tasks from cache; re-run with --force to execute everything)"
  fi
  if [ "$RUN_E2E" -eq 0 ]; then
    echo "   (the e2e job was NOT run; add --e2e)"
  fi
  # Hosted runners are slower and noisier than a dev machine, so a timing-shaped failure in CI is
  # not necessarily a real race — but assert ratios rather than wall-clock budgets either way.
  yellow "   Note: CI runs on shared GitHub-hosted VMs — never assert wall-clock durations."
  exit 0
fi
red "CI gate FAILED locally:"
for f in "${FAILED[@]}"; do red "   - $f"; done
exit 1
