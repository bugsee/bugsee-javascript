import { defineConfig } from 'vitest/config';

// Coverage gate: 100% line/functions/statements, >=90% branch.
// The WebView SDK is tested via injected seams (a fake host bridge / global / clock) — the injection-first
// discipline of the browser tier; a real WebView round-trip against a mock native receiver is the e2e
// conformance harness, not a unit here.
export default defineConfig({
  test: {
    // The runner is far slower than a dev machine — roughly 7-18x under coverage instrumentation — and
    // this repo has legitimately heavy suites (IndexedDB queues, property tests, CPU profiling, linearity
    // guards). vitest's 5 s default is calibrated for fast unit tests, so on CI it converted machine load
    // into red builds: three different packages timed out on three consecutive runs, none of them for a
    // reason related to the code under test. The e2e packages already set their own timeouts for exactly
    // this reason; this extends the same convention to the rest.
    testTimeout: 30_000,
    environment: 'node',
    setupFiles: ['./src/frame-stand-ins.test-helper.ts'],
    include: ['src/**/*.test.ts', 'build/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'build/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'build/**/*.test.ts',
        'src/**/*.test-d.ts',
        'src/**/*.d.ts',
        'src/page-array-traps.test-helper.ts' /* hostile-page simulations used only by tests (a glob would also drop the other packages' helpers from their gate) */,
        'src/full-page-traps.test-helper.ts',
        'src/frame-stand-ins.test-helper.ts' /* jsdom stand-ins for the members the source reads through the platform */,
      ],
      thresholds: { lines: 100, functions: 100, statements: 100, branches: 90 },
    },
  },
});
