// Core recognises the SDK's packages in a bundler's FLATTENED file names (`vendors-node_modules_bugsee_<name>_…`, Vite's
// `@bugsee_<name>.js`, Turbopack's `node_modules_%40bugsee_<name>_…`) by an explicit list of package names (`crash.ts`
// `SDK_PACKAGE_NAMES`), so an unscoped `bugsee` package or another `@bugsee_fan` scope is not taken for ours. This keeps that list
// in step with the workspace, both ways: every PUBLISHED package is recognised in all three forms, and the list names no package the
// workspace does not publish (a stale entry would take a stranger's flattened file for ours).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUserFrame } from '@bugsee/core';
import { describe, expect, it } from 'vitest';

const packagesDir = fileURLToPath(new URL('../../', import.meta.url));

const published = readdirSync(packagesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .flatMap((d) => {
    try {
      const manifest = JSON.parse(
        readFileSync(join(packagesDir, d.name, 'package.json'), 'utf8'),
      ) as {
        name?: string;
        private?: boolean;
      };
      return manifest.private === true || manifest.name === undefined ? [] : [manifest.name];
    } catch {
      return []; // not a package
    }
  });

const isOurs = (file: string): boolean => !isUserFrame({ function: 'f', file, line: 1, column: 1 });

/** The names core lists, read from its source: the one whitespace-separated template literal assigned to `SDK_PACKAGE_NAMES`. */
function listedInCore(): string[] {
  const source = readFileSync(join(packagesDir, 'core', 'src', 'crash.ts'), 'utf8');
  const literal = /const SDK_PACKAGE_NAMES = `([^`]*)`/.exec(source)?.[1];
  if (literal === undefined) throw new Error('SDK_PACKAGE_NAMES not found in core/src/crash.ts');
  return literal.trim().split(/\s+/);
}

describe("the SDK's published packages, as bundlers flatten their names", () => {
  it('finds the workspace packages (never vacuous)', () => {
    expect(published.length).toBeGreaterThan(40);
    expect(published).toContain('@bugsee/browser');
    expect(published.every((name) => name.startsWith('@bugsee/'))).toBe(true);
  });

  it("core lists exactly the workspace's published packages: none missing, none stale", () => {
    const listed = listedInCore();
    expect(listed.length).toBeGreaterThan(40); // never vacuous: the literal was found and split
    expect([...listed].sort()).toEqual(
      published.map((name) => name.slice('@bugsee/'.length)).sort(),
    );
  });

  it.each(published)('%s', (name) => {
    const short = name.slice('@bugsee/'.length);
    expect(
      isOurs(
        `http://localhost:3000/static/js/vendors-node_modules_bugsee_${short}_dist_index_js.chunk.js`,
      ),
    ).toBe(true);
    expect(isOurs(`http://localhost:5173/node_modules/.vite/deps/@bugsee_${short}.js`)).toBe(true);
    expect(
      isOurs(
        `http://localhost:3000/_next/static/chunks/node_modules_%40bugsee_${short}_index_mjs_1a2b.js`,
      ),
    ).toBe(true);
  });
});
