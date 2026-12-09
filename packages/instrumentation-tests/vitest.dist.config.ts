import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests of the PUBLISHED build (test/published/**/*.dist.ts): every `@bugsee/*` specifier resolves to the package's built `dist`, through its
// `publishConfig.exports` (what npm installs), never to `src` (what the workspace `exports` point at). In the workspace every package
// shares one copy of every other, so a package that INLINES a dependency into its dist (and with it a private copy of that dependency's
// module state) passes every other test. Build first: `pnpm exec turbo run build`.
const packagesDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONDITIONS = ['node', 'import', 'default'];

type ExportsValue = string | { [condition: string]: ExportsValue } | null | undefined;

/** The file an `exports` entry resolves to under the node / import conditions. */
function pick(value: ExportsValue): string | undefined {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return undefined;
  for (const condition of CONDITIONS) {
    if (condition in value) {
      const found = pick(value[condition]);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

const alias: Array<{ find: RegExp; replacement: string }> = [];
for (const dir of readdirSync(packagesDir)) {
  const manifest = join(packagesDir, dir, 'package.json');
  if (!existsSync(manifest)) continue;
  const json = JSON.parse(readFileSync(manifest, 'utf8')) as {
    name: string;
    publishConfig?: { exports?: Record<string, ExportsValue> };
  };
  for (const [subpath, entry] of Object.entries(json.publishConfig?.exports ?? {})) {
    const file = pick(entry);
    if (file === undefined || !file.endsWith('.js')) continue;
    const specifier = subpath === '.' ? json.name : `${json.name}/${subpath.slice(2)}`;
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    alias.push({ find: new RegExp(`^${escaped}$`), replacement: join(packagesDir, dir, file) });
  }
}

export default defineConfig({
  resolve: { alias },
  test: {
    environment: 'node',
    include: ['test/published/**/*.dist.ts'],
    testTimeout: 30_000,
  },
});
