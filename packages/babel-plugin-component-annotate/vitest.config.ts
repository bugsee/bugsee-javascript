import { defineConfig } from 'vitest/config';

// Babel matrix: the plugin declares `@babel/core` `^7 || ^8`, so the suite runs twice — default Babel 8
// (the `@babel/*` devDependencies) and BABEL_MAJOR=7 (the `babel7-*` aliases, see src/babel-under-test.ts).
const babel7 = process.env.BABEL_MAJOR === '7';

// Coverage gate: 100% line/functions/statements, >=90% branch.
export default defineConfig({
  resolve: {
    alias: babel7
      ? [
          { find: /^@babel\/core$/, replacement: 'babel7-core' },
          { find: /^@babel\/plugin-syntax-jsx$/, replacement: 'babel7-plugin-syntax-jsx' },
          {
            find: /^@babel\/plugin-syntax-typescript$/,
            replacement: 'babel7-plugin-syntax-typescript',
          },
        ]
      : [],
  },
  test: {
    // The runner is far slower than a dev machine — roughly 7-18x under coverage instrumentation — and
    // this repo has legitimately heavy suites (IndexedDB queues, property tests, CPU profiling, linearity
    // guards). vitest's 5 s default is calibrated for fast unit tests, so on CI it converted machine load
    // into red builds: three different packages timed out on three consecutive runs, none of them for a
    // reason related to the code under test. The e2e packages already set their own timeouts for exactly
    // this reason; this extends the same convention to the rest.
    testTimeout: 30_000,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/babel-under-test.ts',
        'src/**/*.test.ts',
        'src/**/*.test-d.ts',
        'src/**/*.d.ts',
      ],
      thresholds: { lines: 100, functions: 100, statements: 100, branches: 90 },
    },
  },
});
