import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'tsup';
import { baseConfig } from '../../tsup.config.base';
import {
  dedupeTrailingSourceMap,
  stripInlineSourceMapPlugin,
} from './build/strip-inline-sourcemap';
import { typeOnlyEnumExport } from './build/type-only-enum-export';

// The guard test builds into a temp dir (BUGSEE_RRWEB_OUT_DIR + `--out-dir`) so it never cleans the real
// dist/ while a concurrent turbo `build` is writing it.
const outDir = process.env.BUGSEE_RRWEB_OUT_DIR ?? 'dist';

// @bugsee/rrweb: the thin record-path wrapper.
//
// `@bugsee/rrweb-record` — the prebuilt, record-only fork bundle — is BUNDLED IN rather than left as a
// dependency. It was a git dependency on a private repository, which made every browser-family package
// uninstallable for a customer: pnpm 11 refuses an exotic dependency in a subdependency by default
// (`ERR_PNPM_EXOTIC_SUBDEP`), and even with that disabled it needs git access to a repo they cannot
// reach. Inlining ~60 KB gzip of record path into the one package whose whole purpose is to be that
// record path is the honest trade. The rrweb TYPES are inlined into the d.ts (see `dts` below).
// A stale d.ts from an earlier build must not be mistaken for this build's output by the wait in onSuccess.
for (const name of ['index.d.ts', 'index.d.cts']) rmSync(join(outDir, name), { force: true });

export default defineConfig({
  ...baseConfig,
  entry: ['src/index.ts'],
  noExternal: ['@bugsee/rrweb-record'],
  // Inline the rrweb TYPES into dist/index.d.ts so `rrweb` can stay a devDependency: its own dependency
  // `@types/css-font-loading-module` is an ambient global that collides with lib.dom under
  // `skipLibCheck: false` (issue #263).
  dts: {
    resolve: true,
    // One physical copy of @rrweb/types: reached through different conditions (src, the vendored
    // record typings, rrweb's own d.ts) it was inlined three times as incompatible types.
    compilerOptions: {
      paths: {
        '@rrweb/types': ['./node_modules/@rrweb/types/dist/index.d.ts'],
        // Same for rrweb itself (reached from src and from the vendored record typings).
        rrweb: ['./node_modules/rrweb/dist/rrweb.d.ts'],
      },
    },
  },
  // Until fork P30 the vendored bundle inlined its worker as a template literal ending in a sourceMappingURL comment; see
  // strip-inline-sourcemap.ts (Angular's esbuild builder would otherwise cut the closing backtick). P30 builds the worker
  // source with esbuild and no map, so the vendored bundle has NONE: a count above 0 means a vendor bump brought one back
  // and this transform needs a look.
  esbuildPlugins: [stripInlineSourceMapPlugin({ expected: 0 })],
  // tsup writes the trailing `//# sourceMappingURL=` twice; keep one so the file has exactly one, last.
  onSuccess: async () => {
    for (const name of ['index.js', 'index.cjs']) {
      const f = join(outDir, name);
      writeFileSync(f, dedupeTrailingSourceMap(readFileSync(f, 'utf8')));
    }
    // The d.ts bundle is produced by a separate, concurrent worker, so wait for it before rewriting.
    for (const name of ['index.d.ts', 'index.d.cts']) {
      const f = join(outDir, name);
      let dts = '';
      // Done once both export lists are there (a stale file never has them: it is removed at config load);
      // typeOnlyEnumExport then throws a precise error if the inliner stopped promoting EventType.
      for (
        let i = 0;
        i < 600 && !(/^export \{ /m.test(dts) && /^export type \{ /m.test(dts));
        i++
      ) {
        await new Promise((r) => setTimeout(r, 100));
        dts = existsSync(f) ? readFileSync(f, 'utf8') : '';
      }
      if (dts === '') throw new Error(`timed out waiting for ${f} from the d.ts build`);
      writeFileSync(f, typeOnlyEnumExport(dts, 'EventType'));
    }
  },
});
