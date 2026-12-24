/// <reference types="node" />
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface MetaBuild {
  initialOptions: { outdir?: string };
  onEnd(callback: (result: { metafile?: unknown }) => void): void;
}

/**
 * Writes esbuild's metafile of one IIFE build to `<outdir>/<name>.metafile.json`.
 *
 * tsup's own `metafile` option names the file after the FORMAT (`metafile-iife.json`), so two IIFE targets in one `dist` would
 * overwrite each other's. The metafile is what the per-module size report (`scripts/size-report.ts`) and the manifest read; it is
 * a build intermediate and is not published (`package.json` `files`).
 */
export function metafilePlugin(name: string): {
  name: string;
  setup(build: MetaBuild): void;
} {
  return {
    name: 'bugsee-metafile',
    setup(build) {
      build.onEnd((result) => {
        if (result.metafile !== undefined && build.initialOptions.outdir !== undefined) {
          // tsup creates (and cleans) the directory around its own write, which may not have happened yet
          mkdirSync(build.initialOptions.outdir, { recursive: true });
          writeFileSync(
            join(build.initialOptions.outdir, `${name}.metafile.json`),
            JSON.stringify(result.metafile),
          );
        }
      });
    },
  };
}
