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
/** The sub-frame script without network capture (#927). */
export const FRAME_MASK_NAME = 'bugsee-webview-frame-mask';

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

/**
 * The builtins that arrived after the engine floor (Chromium 91 / WebKit 15.0; `packages/webview/build/engine-floor.ts`), as
 * [host, member] pairs, `prototype.` marking an instance method. `scan-floor.ts` looks for them in the shipped text; this list removes
 * them from a realm, so a script that reaches for one without a guard fails the run instead of passing on a modern engine.
 */
export const POST_FLOOR_BUILTINS: ReadonlyArray<readonly [string, string]> = [
  ['Object', 'hasOwn'],
  ['Object', 'groupBy'],
  ['Map', 'groupBy'],
  ['Array', 'fromAsync'],
  ['Promise', 'withResolvers'],
  ['AbortSignal', 'timeout'],
  ['AbortSignal', 'any'],
  ['Array.prototype', 'at'],
  ['String.prototype', 'at'],
  ['%TypedArray%.prototype', 'at'],
  ['Array.prototype', 'findLast'],
  ['Array.prototype', 'findLastIndex'],
  ['Array.prototype', 'toSorted'],
  ['Array.prototype', 'toReversed'],
  ['Array.prototype', 'toSpliced'],
  ['String.prototype', 'isWellFormed'],
  ['String.prototype', 'toWellFormed'],
  ['crypto', 'randomUUID'],
  ['globalThis', 'structuredClone'],
];

/** Remove every post-floor builtin from `win`'s realm (what a floor engine does not have) and prove each is gone. Returns what was removed. */
export function emulateFloor(win: { eval(code: string): unknown }): string[] {
  const removed = win.eval(`(function (list) {
    var gone = [];
    for (var i = 0; i < list.length; i++) {
      var host = list[i][0], member = list[i][1];
      var target = host === '%TypedArray%.prototype' ? Object.getPrototypeOf(Int8Array.prototype) : host.split('.').reduce(function (o, k) { return o == null ? o : o[k]; }, globalThis);
      if (target == null || !(member in target)) continue;
      // the member may be inherited (crypto.randomUUID lives on Crypto.prototype): delete it where it is defined
      var owner = target;
      while (owner != null && !Object.prototype.hasOwnProperty.call(owner, member)) owner = Object.getPrototypeOf(owner);
      delete owner[member];
      if (member in target) throw new Error('could not remove ' + host + '.' + member);
      gone.push(host + '.' + member);
    }
    return gone;
  })(${JSON.stringify(POST_FLOOR_BUILTINS)})`) as string[];
  return removed;
}

/**
 * An init script, added BEFORE the one that defines `window.BugseeBridge`: does what native does with a `secure` message, pull `snapshot()`. Without
 * it the top frame posts no further `secure` message while one is out (#962). The pull is in a microtask, so that every later change is posted and the
 * posts can be read as the history of the mask. A test that needs native to stay silent sets `window.__noNativePull`. `setContent` runs no init
 * script, so a suite that loads its page with it evaluates this again afterwards.
 * A new test whose host records posts installs this by default: without it, wait for each push before any pull, or it may never be sent.
 */
export const NATIVE_PULLS = `if (window === window.top && !window.__nativePulls) (function () {
  window.__nativePulls = true;
  var bridge;
  var later = window.queueMicrotask.bind(window);
  var find = Function.prototype.call.bind(String.prototype.indexOf);
  Object.defineProperty(window, 'BugseeBridge', {
    configurable: true,
    get: function () { return bridge; },
    set: function (value) {
      var post = value.post;
      value.post = function (s) {
        var result = post.apply(value, arguments);
        if (find(s, '"k":"secure"') >= 0) later(function () { if (!window.__noNativePull) window.__bugsee_bridge.snapshot(); });
        return result;
      };
      bridge = value;
    },
  });
})();`;
