import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { unnamedMapPlugin } from './unnamed-map-plugin';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// What tsup calls after writing: the files it wrote, named relative to the working directory.
async function run(files: Record<string, string>): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), 'unnamed-map-'));
  dirs.push(dir);
  const writtenFiles = Object.entries(files).map(([name, text]) => {
    writeFileSync(join(dir, name), text);
    return { name: relative(process.cwd(), join(dir, name)), size: text.length };
  });
  const plugin = unnamedMapPlugin();
  await (plugin.buildEnd as (context: { writtenFiles: typeof writtenFiles }) => Promise<void>)({
    writtenFiles,
  });
  return Object.fromEntries(
    Object.keys(files).map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );
}

describe('unnamedMapPlugin', () => {
  it('removes the trailing source map comment from the script, and nothing else', async () => {
    const code = 'var a="//# sourceMappingURL=kept";\nvar b=1;';
    const map = '{"sources":["//# sourceMappingURL=x"]}';
    expect(
      await run({ 'a.iife.js': `${code}//# sourceMappingURL=a.iife.js.map`, 'a.iife.js.map': map }),
    ).toEqual({ 'a.iife.js': code, 'a.iife.js.map': map });
  });

  it('removes every one of them: rollup and tsup each append their own', async () => {
    const comment = '//# sourceMappingURL=a.js.map';
    expect(await run({ 'a.js': `x();${comment}\n${comment}` })).toEqual({ 'a.js': 'x();' });
  });

  it('removes it when a newline follows, and leaves a script without one as it is', async () => {
    expect(await run({ 'a.js': 'x()\n//# sourceMappingURL=a.js.map\n', 'b.js': 'y()\n' })).toEqual({
      'a.js': 'x()\n',
      'b.js': 'y()\n',
    });
  });
});
