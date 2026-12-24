import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { metafilePlugin } from './metafile-plugin';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(name: string, outdir: string | undefined, result: { metafile?: unknown }) {
  let end: ((r: { metafile?: unknown }) => void) | undefined;
  const plugin = metafilePlugin(name);
  expect(plugin.name).toBe('bugsee-metafile');
  plugin.setup({
    initialOptions: { ...(outdir !== undefined ? { outdir } : {}) },
    onEnd: (cb) => {
      end = cb;
    },
  });
  (end as (r: { metafile?: unknown }) => void)(result);
}

describe('metafilePlugin', () => {
  it('writes the metafile next to the output, named after the target (not the format)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meta-'));
    dirs.push(dir);
    run('bugsee-webview', dir, { metafile: { inputs: { a: 1 } } });
    run('bugsee-webview-frame', dir, { metafile: { inputs: { b: 2 } } });
    expect(readdirSync(dir).sort()).toEqual([
      'bugsee-webview-frame.metafile.json',
      'bugsee-webview.metafile.json',
    ]);
    expect(JSON.parse(readFileSync(join(dir, 'bugsee-webview.metafile.json'), 'utf8'))).toEqual({
      inputs: { a: 1 },
    });
  });

  it('creates the output directory when it does not exist yet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meta-'));
    dirs.push(dir);
    run('z', join(dir, 'not', 'yet'), { metafile: {} });
    expect(readdirSync(join(dir, 'not', 'yet'))).toEqual(['z.metafile.json']);
  });

  it('writes nothing when esbuild produced no metafile, or there is no output directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meta-'));
    dirs.push(dir);
    run('x', dir, {});
    run('y', undefined, { metafile: {} });
    expect(readdirSync(dir)).toEqual([]);
  });
});
