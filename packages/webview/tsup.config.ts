import { defineConfig, type Options } from 'tsup';
import { baseConfig } from '../../tsup.config.base';
import { ENGINE_FLOOR, esbuildTargets } from './build/engine-floor';
import { leanCorePlugin } from './build/lean-core-plugin';
import { metafilePlugin } from './build/metafile-plugin';
import { unnamedMapPlugin } from './build/unnamed-map-plugin';

// Two kinds of build target:
//  1. the dual ESM+CJS npm/ESM entry (baseConfig) — for web apps that detect-and-adapt + tests; deps externalized.
// 2. the SELF-CONTAINED injectable IIFE single-string (native resource) — bundles every @bugsee/* dep into
//     one minified script that defines the `BugseeWebView` global (the native bootstrap calls
//     `BugseeWebView.launch`). Any `node:*` builtin reachable from this graph (e.g. a dependency's guarded
//     DYNAMIC fallback that's dead code in a WebView/browser — @bugsee/util's sha256 once had a `node:crypto`
//     one, since removed; a future dependency could pull one in) must not become a
//     STATIC import esbuild tries to resolve under `platform:'browser'` — see the `removeNodeProtocol` note
//     below for how that's actually guarded.
// tsup runs an array of configs CONCURRENTLY, and a config's `clean` does a whole-`outDir` wipe at its build
// start. Both targets share `dist`, so baseConfig's default `clean:true` would race-delete the IIFE output. We
// pin a deterministic clean: baseConfig cleans everything EXCEPT the IIFE artifact, and the IIFE config never
// cleans — so neither target can wipe the other regardless of which finishes first.
const IIFE_FILE = 'bugsee-webview.iife.js';
const FRAME_IIFE_FILE = 'bugsee-webview-frame.iife.js';
const FRAME_MASK_IIFE_FILE = 'bugsee-webview-frame-mask.iife.js';

function iifeConfig(name: string, file: string, globalName: string, mapped = false): Options {
  return {
    entry: { [name]: file },
    format: ['iife'],
    globalName,
    platform: 'browser',
    // The engine floor (build/engine-floor.ts), not a language level: esbuild lowers whatever a floor engine cannot parse.
    target: esbuildTargets(ENGINE_FLOOR),
    minify: true,
    treeshake: true,
    // tsup's OWN switch: `treeshake` rewrites esbuild's output through rollup, and only this makes tsup carry the map through
    // that rewrite. A map set on esbuild alone describes the script before it, and symbolicates to the wrong lines.
    sourcemap: mapped,
    dts: false,
    clean: false, // never wipe — baseConfig owns the clean (and excludes this file)
    // Core modules the WebView never takes a path into are swapped for throwing stubs (build/lean-core-plugin.ts).
    esbuildPlugins: [leanCorePlugin(), metafilePlugin(name)],
    // The metafile feeds the per-module size report and the manifest (scripts/size-report.ts); see build/metafile-plugin.ts.
    esbuildOptions: (options) => {
      options.metafile = true;
    },
    noExternal: [/.*/], // bundle everything (self-contained injectable)…
    ...(mapped ? { plugins: [unnamedMapPlugin()] } : {}),
    // …deliberately with NO `external` carve-out for `node:*`: tsup unconditionally skips its own
    // `externalPlugin` — the thing that reads the `external`/`noExternal` config arrays — whenever
    // `format === 'iife'` (node_modules/tsup/dist/index.js: `format !== "iife" && externalPlugin(...)`).
    // An `external: ['node:*']` entry here would therefore be pure dead config: never consulted, for
    // this build, regardless of what it's set to. (Verified by building this package and reading the
    // emitted `dist/bugsee-webview.iife.js` — no `external`/`noExternal` combination changes its output.)
    //
    // This config object does NOT spread `baseConfig` and must not gain `removeNodeProtocol: false` (from
    // a future spread or an explicit override): leaving `removeNodeProtocol` UNSET here means it falls
    // back to tsup's own default (`true`), so esbuild's `nodeProtocolPlugin` DOES run for this one build —
    // unlike every other package, where `baseConfig` disables it. That plugin is what actually keeps a
    // `node:`-prefixed specifier out of a hard "module not found" failure under `platform:'browser'`: it
    // marks any resolved `node:x` external directly at resolution time, independent of the `external`/
    // `noExternal` config this format ignores. This is the ONLY thing standing between a future `node:*`
    // import reachable from this bundle's graph and a broken/non-self-contained build — do not "fix" it by
    // spreading baseConfig or adding `removeNodeProtocol: false` to this object.
    outExtension: () => ({ js: '.iife.js' }),
  };
}

export default defineConfig([
  {
    ...baseConfig,
    clean: [
      '**/*',
      `!${IIFE_FILE}`,
      `!${FRAME_IIFE_FILE}`,
      `!${FRAME_MASK_IIFE_FILE}`,
      `!${FRAME_MASK_IIFE_FILE}.map`,
      '!*.metafile.json',
    ],
  },
  iifeConfig('bugsee-webview', 'src/iife.ts', 'BugseeWebView'),
  iifeConfig('bugsee-webview-frame', 'src/iife-frame.ts', 'BugseeWebViewFrame'),
  // The same global: a host that takes no capture in frames swaps the file and calls the same `launch` (#927).
  iifeConfig(
    'bugsee-webview-frame-mask',
    'src/iife-frame-mask.ts',
    'BugseeWebViewFrame',
    true,
  ),
]);
