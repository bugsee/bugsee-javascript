import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GZIP_WORKER_SOURCE } from './gzip-worker-source';

// from this file, not the working directory: `pnpm test` also runs every package's tests from the repository root
const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (name: string): string => readFileSync(join(PACKAGE, name), 'utf8');

// `compressionWorker.workerUrl` needs the worker's code as a file the application serves: the string is a published subpath.
describe('@bugsee/replay/gzip-worker-source', () => {
  it('is a published subpath, built as its own entry', () => {
    const pkg = JSON.parse(read('package.json')) as {
      exports: Record<string, unknown>;
      publishConfig: { exports: Record<string, unknown> };
    };
    expect(pkg.exports['./gzip-worker-source']).toEqual({
      types: './src/gzip-worker-source.ts',
      import: './src/gzip-worker-source.ts',
    });
    expect(Object.keys(pkg.publishConfig.exports['./gzip-worker-source'] as object)).toEqual([
      'import',
      'require',
    ]);
    expect(read('tsup.config.ts')).toContain("'src/gzip-worker-source.ts'");
  });

  it('exports the worker as plain script text that parses', () => {
    expect(typeof GZIP_WORKER_SOURCE).toBe('string');
    expect(() => new Function('self', GZIP_WORKER_SOURCE)).not.toThrow();
  });
});
