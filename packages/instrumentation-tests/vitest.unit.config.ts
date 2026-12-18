import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const PARSER = fileURLToPath(new URL('../../scripts/spec-snapshot/parse.mjs', import.meta.url));
// The release gates on what a published package carries (round 6): a runtime `@bugsee/*` import is a declared dependency or peer,
// and no built dist inlines another workspace package. A gate that silently passes is worse than none, so they carry it too.
const RUNTIME_DEPS = fileURLToPath(
  new URL('../../scripts/check-runtime-deps.mjs', import.meta.url),
);
const DIST_INLINING = fileURLToPath(
  new URL('../../scripts/check-dist-inlining.mjs', import.meta.url),
);
// The nextjs-e2e harness helper that tolerates the slow-statfs diagnostic (#384); it lives in another package.
const TOLERATED_DIAGNOSTICS = fileURLToPath(
  new URL('../nextjs-e2e/test/support/tolerated-diagnostics.ts', import.meta.url),
);
// The release's second dist-tag (`also_latest`): it moves a tag on every published package, so it carries the gate.
const DIST_TAG_ALL = fileURLToPath(new URL('../../scripts/dist-tag-all.mjs', import.meta.url));
// The PR-metrics comment (coverage + size deltas): it is a report people trust, and its poster runs with write access, so the
// untrusted-input handling carries the gate too.
const PR_METRICS = [
  fileURLToPath(new URL('../../scripts/pr-metrics/lib.mjs', import.meta.url)),
  fileURLToPath(new URL('../../scripts/pr-metrics/cli.mjs', import.meta.url)),
];

// The harness's OWN unit tests (test/**/*.test.ts) — currently the negative-test suite for the shared
// bundle-assertion library, which is the entire justification for trusting it.
//
// Separate from vitest.config.ts (which globs only *.e2e.ts) because these must run in CI and the e2e
// suites are a different job. They ran NOWHERE in CI until 2026-07-28: the `check` job runs
// `turbo run test:coverage` and this package had no such script, so turbo silently reported
// `<NONEXISTENT>` — the exact silent-skip the e2e CI job was written to fix.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // The spec-drift tests parse EVERY product source file of every package, so their cost grows with the repo and is
    // measured, not fixed: the literal-name scan took 5,141 ms on a CI runner (2026-11-30, main 503ec665) against vitest's
    // 5,000 ms default and failed the gate with `Test timed out`, although it passes in about 4 s locally. A scan that
    // needs more than the default is not a failure of the guard, so the bound is raised for the whole suite instead of
    // being left to trip again as the repo grows.
    testTimeout: 30_000,
    // transform (not externalise) the repo-root scripts/ module so coverage can see it
    server: {
      deps: {
        inline: [
          /spec-snapshot\/parse\.mjs/,
          /scripts\/check-runtime-deps\.mjs/,
          /scripts\/check-dist-inlining\.mjs/,
        ],
      },
    },
    // The spec-conformance tooling is code the guard's own trustworthiness rests on, so it carries the repo's coverage
    // gate: the snapshot parser (scripts/spec-snapshot/parse.mjs) and the source scanner. `refresh.mjs` runs as a
    // subprocess in its tests (v8 cannot see into it), so it is held by its behavioural tests and the mutator loop instead.
    coverage: {
      enabled: true,
      allowExternal: true, // parse.mjs lives in the repo-root scripts/ directory
      provider: 'v8',
      include: [
        PARSER,
        RUNTIME_DEPS,
        DIST_INLINING,
        ...PR_METRICS,
        'test/support/spec-drift-lib.ts',
        TOLERATED_DIAGNOSTICS,
        DIST_TAG_ALL,
        'bench/replay-capture/synthetic-dom.ts',
        'bench/replay-capture/stats.ts',
        'bench/replay-capture/validate.ts',
      ],
      thresholds: { lines: 100, functions: 100, statements: 100, branches: 90 },
    },
  },
});
