import { defineConfig } from 'vitest/config';

// Coverage gate: 100% line/functions/statements, >=90% branch.
// environment 'node': browser code is tested via injected seams (fake fetch/window), not a DOM env —
// the same injection-first discipline as the node tier. (B5's IndexedDB store adds a fake-indexeddb
// setupFiles, still under 'node'.)
export default defineConfig({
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
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test-d.ts', 'src/**/*.d.ts'],
      thresholds: {
        lines: 100,
        functions: 100,
        statements: 100,
        branches: 90,
      },
    },
  },
});
