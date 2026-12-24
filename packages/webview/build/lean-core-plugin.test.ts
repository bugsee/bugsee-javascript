import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LEAN_MODULES, leanCorePlugin } from './lean-core-plugin';

type Load = (args: { path: string }) => { contents: string; loader: string; resolveDir: string };
type End = () => { errors: Array<{ text: string }> } | undefined;
type Start = () => void;

function install(stubDir?: string): { load: Load; end: End; start: Start; filter: RegExp } {
  let start: Start | undefined;
  let load: Load | undefined;
  let end: End | undefined;
  let filter: RegExp | undefined;
  const plugin = leanCorePlugin(stubDir);
  expect(plugin.name).toBe('bugsee-lean-core');
  plugin.setup({
    onLoad(options, callback) {
      filter = options.filter;
      load = callback as Load;
    },
    onStart(callback) {
      start = callback;
    },
    onEnd(callback) {
      end = callback as End;
    },
  });
  return { load: load as Load, end: end as End, start: start as Start, filter: filter as RegExp };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('leanCorePlugin', () => {
  it('lists exactly the stubbed modules, each with a stub file on disk', () => {
    expect([...LEAN_MODULES].sort()).toEqual([
      'bundle-stream-assembler',
      'chunk-capture-store',
      'recovered-bundle',
    ]);
    for (const name of LEAN_MODULES) {
      expect(existsSync(new URL(`../src/lean/stubs/${name}.ts`, import.meta.url))).toBe(true);
    }
  });

  it('matches exactly the listed core modules, on either path separator', () => {
    const { filter } = install();
    for (const name of LEAN_MODULES) {
      expect(filter.test(`/repo/packages/core/src/${name}.ts`)).toBe(true);
      expect(filter.test(`C:\\repo\\packages\\core\\src\\${name}.ts`)).toBe(true);
      expect(filter.test(`/repo/packages/core/src/${name}.test.ts`)).toBe(false);
      expect(filter.test(`/repo/packages/browser/src/${name}.ts`)).toBe(false);
    }
    expect(filter.test('/repo/packages/core/src/client.ts')).toBe(false);
    expect(filter.test('/repo/packages/core/src/bundle-assembler.ts')).toBe(false);
  });

  it('serves the stub of the module being loaded, resolving its imports from the stub directory', () => {
    const { load } = install();
    const result = load({ path: '/repo/packages/core/src/recovered-bundle.ts' });
    expect(result.loader).toBe('ts');
    expect(result.resolveDir.endsWith('stubs/')).toBe(true);
    expect(result.contents).toContain('assembleFromSnapshot');
    expect(result.contents).not.toContain('assembleBundleStream');
    const other = load({ path: '/repo/packages/core/src/bundle-stream-assembler.ts' });
    expect(other.contents).toContain('assembleBundleStream');
  });

  it('fails the build, naming each module, when a listed one was never swapped', () => {
    const { load, end } = install();
    load({ path: '/x/core/src/recovered-bundle.ts' });
    const result = end();
    expect(result?.errors).toHaveLength(LEAN_MODULES.length - 1);
    const text = (result?.errors ?? []).map((e) => e.text).join('\n');
    expect(text).toContain('"bundle-stream-assembler"');
    expect(text).toContain('"chunk-capture-store"');
    expect(text).not.toContain('"recovered-bundle"');
  });

  it('a new build starts clean: a module swapped in an earlier build is not counted again', () => {
    const { load, end, start } = install();
    for (const name of LEAN_MODULES) load({ path: `/x/core/src/${name}.ts` });
    expect(end()).toBeUndefined();
    start();
    expect(end()?.errors).toHaveLength(LEAN_MODULES.length);
  });

  it('passes the build when every listed module was swapped', () => {
    const { load, end } = install();
    for (const name of LEAN_MODULES) load({ path: `/x/core/src/${name}.ts` });
    expect(end()).toBeUndefined();
  });

  it('reads the stubs from the directory it is given', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lean-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'chunk-capture-store.ts'), 'export const marker = 1;');
    const { load } = install(`${dir}/`);
    expect(load({ path: '/x/core/src/chunk-capture-store.ts' }).contents).toBe(
      'export const marker = 1;',
    );
  });
});
