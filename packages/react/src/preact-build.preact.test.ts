// @vitest-environment node
import { build } from 'esbuild';
import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';

// A Preact app's bundler aliases `react` to `preact/compat`, and a bundler REJECTS a named import that the
// target does not export (`[MISSING_EXPORT] "Profiler" is not exported by preact/compat`, issue #255). The
// runtime smoke tests cannot see this (a missing ESM binding is just `undefined` there), so this builds the
// adapter's React-touching sources through real bundlers (esbuild, and rolldown = Vite 8) with the alias,
// and requires zero errors AND zero warnings.

const src = (file: string): string => new URL(file, import.meta.url).pathname;

describe('@bugsee/react builds under a preact/compat alias', () => {
  for (const entry of ['./profiler.ts', './error-boundary.ts']) {
    it(`${entry} bundles with esbuild without errors or warnings`, async () => {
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

    it(`${entry} bundles with rolldown without errors or warnings`, async () => {
      const logs: string[] = [];
      const bundle = await rolldown({
        input: src(entry),
        external: [/^@bugsee\//],
        resolve: { alias: { react: 'preact/compat', 'react-dom': 'preact/compat' } },
        onLog: (level, log) => {
          logs.push(`${level} ${log.code}: ${log.message}`);
        },
      });
      await bundle.generate({ format: 'esm' });
      expect(logs).toEqual([]);
    });
  }
});
