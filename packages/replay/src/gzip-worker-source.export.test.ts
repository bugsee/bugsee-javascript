import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GZIP_WORKER_SOURCE } from './gzip-worker-source';

// vitest runs a package's tests from the package directory
const read = (name: string): string => readFileSync(join(process.cwd(), name), 'utf8');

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
