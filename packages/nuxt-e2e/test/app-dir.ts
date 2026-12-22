// The fixture app these e2e files build. Defaults to this package's own app (Nuxt 4); the sibling
// `nuxt5-*-e2e` / `nuxt4-legacy-e2e` packages run the SAME files against their own fixture (Nuxt 5 + Nitro v3 / Nitro v2,
// Nuxt 4.5) by setting BUGSEE_E2E_APP_DIR from their vitest config, so the suites cannot drift apart.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSONParse } from '@bugsee/util';

export const appDir: string =
  process.env.BUGSEE_E2E_APP_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every JS file under `dir`, concatenated. Nitro 2 and Nitro 3 lay the server out differently (one `nitro.mjs`
 *  chunk vs `_libs/_nuxt/nitro-server.mjs`), so the bundle assertions look at the whole server tree. */
export function readServerTree(dir: string): string {
  const parts: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(?:mjs|js)$/.test(e.name)) parts.push(readFileSync(p, 'utf8'));
    }
  };
  walk(dir);
  return parts.join('\n');
}

/** The fixture's package name: what a build registers as its `package_id`. */
export const appName: string = (
  JSONParse(readFileSync(join(appDir, 'package.json'), 'utf8')) as { name: string }
).name;
