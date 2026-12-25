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
    // 120 s, not 30 s (#806): this package's linearity/fuzz guards are CPU-bound by design (up to 23 s alone), and on the Node 24 lane's runner they took 4-12x
    // longer in a run that shared it with other packages. The timeout is only a hang guard here; the guards measure CPU time and ratios, not wall time.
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
