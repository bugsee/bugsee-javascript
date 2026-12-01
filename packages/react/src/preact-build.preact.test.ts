// @vitest-environment node
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

// A Preact app's bundler aliases `react` to `preact/compat`, and a bundler REJECTS a named import that the
// target does not export (`[MISSING_EXPORT] "Profiler" is not exported by preact/compat`, issue #255). The
// runtime smoke tests cannot see this (a missing ESM binding is just `undefined` there), so this builds the
// adapter's React-touching sources through a real bundler with the same alias.

const src = (file: string): string => new URL(file, import.meta.url).pathname;

describe('@bugsee/react builds under a preact/compat alias', () => {
  for (const entry of ['./profiler.ts', './error-boundary.ts', './handlers.ts', './router.ts']) {
    it(`${entry} bundles without a missing export`, async () => {
      const result = await build({
        entryPoints: [src(entry)],
        bundle: true,
        write: false,
        format: 'esm',
        logLevel: 'silent',
        external: ['@bugsee/*'],
        alias: { react: 'preact/compat', 'react-dom': 'preact/compat' },
      });
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    });
  }
});
