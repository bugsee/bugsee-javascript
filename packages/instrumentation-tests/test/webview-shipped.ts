// Builds the SHIPPED WebView artifacts (the IIFE targets of `packages/webview/tsup.config.ts`, through tsup's API into a
// temporary directory) for the e2e guards: the bundle guard (size, self-containment) and the shipped-boot test (the artifact
// itself, booted). Shared so both measure and run the very same build.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build, type Options } from 'tsup';
import { expect } from 'vitest';
import webviewTsupConfig from '../../webview/tsup.config';

export const IIFE_ENTRY = fileURLToPath(new URL('../../webview/src/iife.ts', import.meta.url));
export const WEBVIEW_DIR = fileURLToPath(new URL('../../webview/', import.meta.url));
export const SHIPPED_FILE = 'bugsee-webview.iife.js';
export const FRAME_NAME = 'bugsee-webview-frame';

export interface Shipped {
  code: string;
  bytes: number;
  gzipBytes: number;
  /** Every module the shipped file still imports, from esbuild's metafile (see `edge-bundle.ts` for why not from the source). */
  externalImports: string[];
  /** Every source file that contributes bytes to the artifact (a module parsed but fully tree-shaken is not listed). */
  inputs: string[];
}

/**
 * One of the package's OWN IIFE targets (`name`: its tsup entry key, the full bundle by default), unchanged but for where it
 * writes: what `pnpm build` ships. The build's own plugin keeps the metafile as `<name>.metafile.json`.
 */
export async function buildShipped(outDir: string, name = 'bugsee-webview'): Promise<Shipped> {
  const configs = (
    Array.isArray(webviewTsupConfig) ? webviewTsupConfig : [webviewTsupConfig]
  ) as Options[];
  const iife = configs.filter(
    (config) =>
      [config.format].flat().includes('iife') &&
      Object.keys((config.entry ?? {}) as Record<string, string>).includes(name),
  );
  expect(iife).toHaveLength(1); // the shipped target is found, never guessed
  const target = iife[0] as Options;
  const entry = target.entry as Record<string, string>;
  await build({
    ...target,
    // tsup resolves the entry and the tsconfig from the working directory: the package's own
    entry: Object.fromEntries(
      Object.entries(entry).map(([name, file]) => [name, join(WEBVIEW_DIR, file)]),
    ),
    tsconfig: join(WEBVIEW_DIR, 'tsconfig.json'),
    outDir,
    silent: true,
    config: false,
  });
  const code = readFileSync(join(outDir, `${name}.iife.js`), 'utf8');
  const metafile = JSON.parse(readFileSync(join(outDir, `${name}.metafile.json`), 'utf8')) as {
    outputs: Record<
      string,
      {
        imports?: Array<{ path: string }>;
        inputs?: Record<string, { bytesInOutput: number }>;
      }
    >;
  };
  const externalImports = [
    ...new Set(
      Object.values(metafile.outputs).flatMap((output) =>
        (output.imports ?? []).map((i) => i.path),
      ),
    ),
  ].sort();
  return {
    code,
    bytes: Buffer.byteLength(code, 'utf8'),
    gzipBytes: gzipSync(Buffer.from(code, 'utf8')).length,
    externalImports,
    inputs: Object.values(metafile.outputs).flatMap((output) =>
      Object.entries(output.inputs ?? {})
        .filter(([, v]) => v.bytesInOutput > 0)
        .map(([path]) => path),
    ),
  };
}
