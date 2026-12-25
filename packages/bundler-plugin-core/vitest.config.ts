import { defineConfig } from 'vitest/config';

// `BUGSEE_TEST_ROLLUP=4` re-runs the whole suite against Rollup 4 (the `rollup4` devDependency alias): the default
// run is Rollup 5, and the plugin supports both (`pnpm test:rollup4`, chained after the coverage run).
const rollup4 = process.env.BUGSEE_TEST_ROLLUP === '4';

// Coverage gate: 100% line/functions/statements, >=90% branch.
export default defineConfig({
  resolve: rollup4 ? { alias: { rollup: 'rollup4' } } : {},
  test: {
    // The runner is far slower than a dev machine — roughly 7-18x under coverage instrumentation — and
    // this repo has legitimately heavy suites (IndexedDB queues, property tests, CPU profiling, linearity
    // guards). vitest's 5 s default is calibrated for fast unit tests, so on CI it converted machine load
    // into red builds: three different packages timed out on three consecutive runs, none of them for a
    // reason related to the code under test. The e2e packages already set their own timeouts for exactly
    // this reason; this extends the same convention to the rest.
    // 120 s, not 30 s (#806): a hang guard only. The Node 24 lane runs the packages in parallel, and this package has heavy-but-correct tests (CPU-bound
    // linearity/fuzz guards, real builds, big buffers) that took 4-12x longer there than alone. Tests that need a tighter bound say so themselves.
    testTimeout: 120_000,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/test-setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/test-setup.ts', 'src/**/*.test.ts', 'src/**/*.test-d.ts', 'src/**/*.d.ts'],
      thresholds: { lines: 100, functions: 100, statements: 100, branches: 90 },
    },
  },
});
