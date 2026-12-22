// SM-A3 — the unplugin factory. Wires each bundler's "output written" hook to the guarded upload:
// vite/rollup `writeBundle`, webpack/rspack `afterEmit` and esbuild `onEnd`. The per-bundler entry points (@bugsee/vite-plugin,
// @bugsee/webpack-plugin) are thin wrappers over `bugseeUnplugin`. The output-dir resolver is a pure,
// tested helper; the framework hook registration is thin glue exercised by the real-build e2e (SM-B/SM-C).
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createUnplugin, type UnpluginFactory, type UnpluginInstance } from 'unplugin';
import {
  APP_BUILD_DEFINE,
  APP_VERSION_DEFINE,
  type FixedIdentity,
  fixedIdentityFromDefines,
  UNBAKEABLE_IDENTITY,
} from './app-identity';
import { bakeIdentity, type ParseChunk } from './bake-identity';
import {
  type BuildRole,
  flushPendingRegistrations,
  hasEnvironmentWritten,
  noteEnvironmentWritten,
} from './build-lineup';
import { type BuildComponent, detectViteFramework } from './build-metadata';
import { loadBuildPluginEnv, mergeBuildPluginEnv } from './env-file';
import { containRemovalFailure, discardForcedMaps } from './forced-maps';
import type { BundlerBuildContext } from './register-build';
import {
  type BugseePluginOptions,
  dirKey,
  notify,
  type ResolvedIdentity,
  relativeUnder,
  resolveIdentity,
  resolvePluginOptions,
  runPluginUpload,
} from './resolve';
import {
  type AssetStore,
  type RollupBundleLike,
  rollupAssetStore,
  rollupUnstampableMaps,
  stampAssets,
} from './stamp-assets';
import { cutAtQuery } from './stamp-files';
import { BuildTimer } from './timings';

/** The subset of a rollup/vite output-options object we read. */
export interface OutputLike {
  dir?: string;
  file?: string;
  /** Output format (`es`, `cjs`, `iife`, `umd`, …); `es` is always strict. */
  format?: string;
  /** Whether Rollup emits `'use strict'` for the non-`es` formats (default true). */
  strict?: boolean;
}

/** The slice of a Vite (6+) environment the `buildApp` hook reads. */
interface ViteEnvironmentLike {
  name?: string;
  isBuilt?: boolean;
  config?: {
    consumer?: string;
    root?: string;
    build?: {
      lib?: unknown;
      rollupOptions?: { input?: unknown };
      rolldownOptions?: { input?: unknown };
    };
  };
}

/** A client-consumer environment that is not built yet and was asked for (see the `buildApp` hook). */
function clientStillToBuild(env: ViteEnvironmentLike): boolean {
  if (env.config?.consumer !== 'client' || env.isBuilt !== false) {
    return false;
  }
  const build = env.config.build;
  return (
    env.name !== 'client' ||
    Boolean(build?.lib) ||
    Boolean(build?.rollupOptions?.input) ||
    Boolean(build?.rolldownOptions?.input) ||
    // Vite's own default input, and what @cloudflare/vite-plugin builds the client from
    (env.config.root !== undefined && existsSync(join(env.config.root, 'index.html')))
  );
}

/** Resolve the build output directory from a rollup/vite output-options object. */
export function resolveOutputDir(output: OutputLike): string | undefined {
  if (output.dir !== undefined && output.dir !== '') {
    return output.dir;
  }
  if (output.file !== undefined && output.file !== '') {
    return dirname(output.file);
  }
  return undefined;
}

/** The slice of a webpack 5 compilation the in-build stamp reads and writes. */
interface WebpackCompilationLike {
  hooks: {
    processAssets: {
      tapPromise: (options: { name: string; stage: number }, fn: () => Promise<void>) => void;
    };
  };
  getAssets(): ReadonlyArray<{ name: string }>;
  getAsset(name: string):
    | {
        source: { buffer(): Buffer };
        info?: { related?: { sourceMap?: string | string[] | null } };
      }
    | undefined;
  updateAsset(name: string, source: unknown, info?: object): void;
}

/** Minimal shape of the webpack compiler we tap (avoids a webpack type dependency in the core). */
interface WebpackCompilerLike {
  options: { output?: { path?: string }; mode?: string; plugins?: unknown[]; devtool?: unknown };
  /** The base directory of the build (webpack's `context`, default the cwd). */
  context?: string;
  hooks: {
    afterEmit: {
      tapPromise: (name: string, fn: (compilation?: AssetNamesLike) => Promise<void>) => void;
    };
    /** The start of a compile and the end of its build-and-seal: where the timings are read (timings.ts). */
    compile?: { tap: (name: string, fn: () => void) => void };
    afterCompile?: {
      tap: (name: string, fn: (compilation?: ChildCompilationLike) => void) => void;
    };
    /** webpack 5 only. */
    thisCompilation?: {
      tap: (name: string, fn: (compilation: WebpackCompilationLike) => void) => void;
    };
  };
  /**
   * webpack 5's own API object. Read from the COMPILER, never imported: the stage constant and the
   * `RawSource` class must be the ones this compilation uses, not a second copy of webpack or
   * webpack-sources that happens to resolve from this package.
   */
  webpack?: BundlerApi;
  /**
   * Rspack's own API object: the same webpack-compatible surface (`Compilation` stages, `sources.RawSource`,
   * `DefinePlugin`), which is what lets one in-build stamp stage serve both.
   */
  rspack?: BundlerApi;
}

/** The webpack-compatible API a compiler exposes (webpack 5 as `compiler.webpack`, Rspack as `compiler.rspack`). */
interface BundlerApi {
  /** webpack's own release (`compiler.webpack.version`). */
  version?: string;
  /** Rspack's own release (`compiler.rspack.rspackVersion`); its `version` is the webpack it mirrors. */
  rspackVersion?: string;
  Compilation?: { PROCESS_ASSETS_STAGE_DEV_TOOLING: number };
  sources?: { RawSource: new (source: string) => unknown };
  DefinePlugin?: DefinePluginCtor;
}

/** webpack's / rspack's `DefinePlugin`, as far as the identity injection uses it. */
type DefinePluginCtor = new (
  definitions: Record<string, string>,
) => {
  apply(compiler: unknown): void;
};

/** Everything the user's own `DefinePlugin` instances (they expose `.definitions`) already define. */
function pluginDefinitions(compiler: {
  options: { plugins?: unknown[] };
}): Record<string, unknown> {
  const taken: Record<string, unknown> = {};
  for (const plugin of compiler.options.plugins ?? []) {
    const definitions = (plugin as { definitions?: unknown } | null)?.definitions;
    if (typeof definitions === 'object' && definitions !== null) {
      Object.assign(taken, definitions);
    }
  }
  return taken;
}

/**
 * What the app's own webpack/rspack config fixes for the identity constants. Without a `DefinePlugin` of the
 * bundler's own (webpack 4) nothing can be baked, so a key the user did not define is unreadable too.
 */
function webpackFixedIdentity(
  DefinePlugin: DefinePluginCtor | undefined,
  taken: Record<string, unknown>,
): FixedIdentity {
  return {
    ...(DefinePlugin === undefined ? UNBAKEABLE_IDENTITY : {}),
    ...fixedIdentityFromDefines(taken),
  };
}

/**
 * Add the app-identity constants through the bundler's own `DefinePlugin`, skipping any key the user
 * already defines so an explicit definition wins (and, being fixed, is what the upload carries too).
 */
function injectDefines(
  compiler: object,
  DefinePlugin: DefinePluginCtor | undefined,
  defines: Record<string, string>,
  taken: Record<string, unknown>,
): void {
  if (DefinePlugin === undefined) {
    return;
  }
  const free = Object.fromEntries(Object.entries(defines).filter(([key]) => !(key in taken)));
  if (Object.keys(free).length > 0) {
    new DefinePlugin(free).apply(compiler);
  }
}

/** Each identity constant with the option / variable that answers it explicitly. */
const IDENTITY_FIELDS = [
  { field: 'version', key: APP_VERSION_DEFINE, option: 'appVersion', env: 'BUGSEE_APP_VERSION' },
  { field: 'build', key: APP_BUILD_DEFINE, option: 'appBuild', env: 'BUGSEE_APP_BUILD' },
] as const;

/**
 * The notices for every constant the plugin cannot read (`null` in `fixed`) and no explicit value answered
 * (its key is then absent from `identityDefines`). The upload goes up WITHOUT that value rather than with a
 * detected one the app never reports — debug IDs still match — and the user is told how to label it. A key
 * in the user's own defines is their unreadable expression; any other was unreadable because the bundler
 * has no DefinePlugin to bake with (webpack 4), where an explicit value is not baked either.
 */
function unreadableIdentityNotices(
  fixed: FixedIdentity,
  identityDefines: Record<string, string>,
  userDefines: Record<string, unknown>,
): string[] {
  const notices: string[] = [];
  for (const { field, key, option, env } of IDENTITY_FIELDS) {
    if (fixed[field] !== null || key in identityDefines) {
      continue;
    }
    notices.push(
      key in userDefines
        ? `your own define of ${key} is not a JSON string literal the plugin can read, so the source-map ` +
            `upload carries no ${field} rather than a detected one your app does not report. Set \`${option}\` ` +
            `on the plugin (or ${env}) to the value it evaluates to.`
        : `this bundler has no DefinePlugin (webpack 4), so ${key} cannot be baked into the bundle and the ` +
            `source-map upload carries no ${field}. Define it yourself with a DefinePlugin JSON string literal, ` +
            `or set \`${option}\` on the plugin (or ${env}) and pass the same value to launch().`,
    );
  }
  return notices;
}

/** Strict, BOM-preserving UTF-8 (a lenient decode would silently corrupt an asset). */
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of an asset's bytes, or a refusal: bytes that are not valid UTF-8 are never turned into a source. */
function asText(name: string, content: Buffer): string {
  try {
    return utf8.decode(content);
  } catch {
    throw new Error(`${name} is not valid UTF-8, so it cannot be stamped as a text source`);
  }
}

/**
 * An asset name without its `?query`. Measured on real Rspack builds: webpack/Rspack drop `?...` when they write
 * a file (`x.js?h` is written as `x.js`) and KEEP `#` (`a#1.js` is written as `a#1.js`), so only `?` is cut.
 */
const withoutQuery = cutAtQuery;

/**
 * A compilation's asset table as the core's `AssetStore`.
 *
 * Asset names can carry a `?query` (`[name].js?[contenthash]`) that the file on disk does not, and inject
 * matches by extension, so the store presents (and stages) the QUERY-FREE name and maps it back to the real
 * asset name for every read and write. Two assets that would collide once cleaned keep their real names.
 */
function webpackAssetStore(
  compilation: WebpackCompilationLike,
  RawSource: new (source: string) => unknown,
): AssetStore {
  const real = new Map<string, string>();
  const refresh = (): void => {
    real.clear();
    const counts = new Map<string, number>();
    const names = compilation.getAssets().map((asset) => asset.name);
    for (const name of names) {
      counts.set(withoutQuery(name), (counts.get(withoutQuery(name)) ?? 0) + 1);
    }
    for (const name of names) {
      const clean = withoutQuery(name);
      real.set(counts.get(clean) === 1 ? clean : name, name);
    }
  };
  const realName = (name: string): string => real.get(name) ?? name;
  return {
    names: () => {
      refresh();
      return [...real.keys()];
    },
    read: (name) => compilation.getAsset(realName(name))?.source.buffer() ?? Buffer.alloc(0),
    // STRING sources, never a Buffer: the stamp runs before webpack's RealContentHashPlugin renames
    // `[contenthash]` chunks from their final bytes, and that plugin rewrites hash references (in the runtime,
    // the sourceMappingURL comment, ...) only inside string sources. A Buffer kept the stale pre-rename names
    // (the runtime asked for a chunk that did not exist: ChunkLoadError). JS and its map are UTF-8 text.
    check: (name, content) => void asText(name, content),
    update: (name, content) =>
      // The info marks what was stamped; it is carried across RealContentHashPlugin's rename (measured on real
      // webpack and Rspack), which is how the final names are recovered at `afterEmit`.
      compilation.updateAsset(realName(name), new RawSource(asText(name, content)), {
        bugseeStamped: true,
      }),
    // The compilation records which asset is a bundle's source map (SourceMapDevToolPlugin: info.related).
    mapOf: (name) => {
      const related = compilation.getAsset(realName(name))?.info?.related?.sourceMap;
      const map = Array.isArray(related) ? related[0] : related;
      return map === undefined || map === null ? undefined : withoutQuery(map);
    },
  };
}

/**
 * webpack's own answer to "is this a production build". It never writes its default back, so
 * `options.mode` stays undefined for a config that set none, yet webpack BUILDS that as production:
 * `const production = mode === "production" || !mode` (lib/config/defaults.js). Mirrored exactly, so
 * the plugin agrees with what webpack actually emitted.
 */
function webpackBuild(mode: string | undefined, buildSystem: BuildComponent): BundlerBuildContext {
  const effective = mode === undefined || mode === '' ? 'production' : mode;
  return { isProduction: effective === 'production', configuration: effective, buildSystem };
}

/** The slice of a Rollup/Vite plugin context the version probe reads (`this.meta`). */
interface PluginMetaLike {
  meta?: { viteVersion?: string; rollupVersion?: string };
}

/** The slice of esbuild's plugin `build` object the end-of-build upload reads. */
interface EsbuildBuildLike {
  initialOptions: { outdir?: string; outfile?: string; absWorkingDir?: string; write?: boolean };
  /** The esbuild API object esbuild hands a plugin: the only place the running esbuild states its version. */
  esbuild?: { version?: string };
  onEnd(callback: (result: EsbuildEndResult) => void | Promise<void>): void;
  onStart?(callback: () => void | Promise<void>): void;
}

/** What esbuild hands `onEnd`: the errors, and (we ask for it) the metafile listing the build's own outputs. */
interface EsbuildEndResult {
  errors: readonly unknown[];
  metafile?: { outputs: Record<string, unknown> };
}

/** The slice of a Vite `build` section the forced-maps verdict reads. */
interface ViteBuildLike {
  sourcemap?: boolean | string;
  rollupOptions?: ViteOutputOptionsLike;
  rolldownOptions?: ViteOutputOptionsLike;
}
interface ViteOutputOptionsLike {
  output?: { sourcemap?: unknown } | Array<{ sourcemap?: unknown }>;
}

// `build.rollupOptions.output.sourcemap` (`rolldownOptions` in Vite 8) beats `build.sourcemap`: a user who set
// it enabled their own maps, whatever `build.sourcemap` says, and they are never the plugin's to remove.
// (an array of outputs counts as the user's if ANY entry sets it: the entries cannot be told apart at the end
// of the build, and never deleting a map the user enabled outranks cleaning up after the plugin there)
const outputSourcemapSettings = (build: ViteBuildLike | undefined): boolean[] =>
  [build?.rollupOptions, build?.rolldownOptions].flatMap((options) =>
    [options?.output ?? []]
      .flat()
      .filter((o) => o.sourcemap !== undefined)
      .map((o) => o.sourcemap !== false),
  );
const outputOwnsMaps = (build: ViteBuildLike | undefined): boolean =>
  outputSourcemapSettings(build).some(Boolean);

/**
 * The names of a Rollup/Vite bundle, minus application assets that merely end in `.map` (an import of `vendor.map?url`
 * is emitted as an asset that records the file it was copied from): those are the application's, never generated maps.
 * Known limit: a worker sub-build re-emits its assets into the parent bundle without `originalFileNames`, so such an
 * import made from inside a Web Worker cannot be told from a generated map.
 */
function generatedNames(bundle: object): string[] {
  const entries = bundle as Record<string, { originalFileNames?: readonly string[] } | undefined>;
  return Object.keys(bundle).filter(
    (name) => !(name.endsWith('.map') && (entries[name]?.originalFileNames?.length ?? 0) > 0),
  );
}

/**
 * The files THIS build wrote, from its metafile (paths are relative to `absWorkingDir`), split into the bundles
 * `sourcemaps inject` stamps and the maps it uploads. The whole esbuild upload runs on these lists and nothing
 * else, which is what keeps it correct with no coordination at all: a build only touches files it wrote, so
 * nothing is deleted without having been uploaded, nothing is uploaded under another build's options (or
 * another plugin instance's), a nested or concurrent build never waits for anything, and watch mode needs no
 * state between rebuilds.
 */
function esbuildOwnFiles(
  result: EsbuildEndResult,
  base: string,
): { scripts: string[]; maps: string[]; stylesheetMaps: string[]; strayMaps: string[] } {
  const emitted = result.metafile?.outputs ?? {};
  // A generated map has no inputs; a file named `*.map` that does (`loader: { '.map': 'file' }` copying an
  // application asset) is the application's, not a map the build generated.
  const isCopiedAsset = (file: string): boolean =>
    Object.keys((emitted[file] as { inputs?: object } | undefined)?.inputs ?? {}).length > 0;
  const outputs = Object.keys(emitted)
    .filter((file) => !(file.endsWith('.map') && isCopiedAsset(file)))
    .map((file) => resolve(base, file));
  const scripts = outputs.filter((file) => /\.[cm]?js$/.test(file));
  const owned = new Set(scripts);
  return {
    scripts,
    // Only the maps of the build's own SCRIPTS are named to the CLI: it skips a `.css.map` when scanning a
    // directory, but a stylesheet map named as an explicit path has no debug-id and fails the whole call.
    maps: outputs.filter((file) => file.endsWith('.map') && owned.has(file.slice(0, -4))),
    // Deleted with the rest after a confirmed upload (they embed the source too), never sent.
    stylesheetMaps: outputs.filter((file) => file.endsWith('.css.map')),
    // Maps whose bundle is not a recognised script (an `outExtension` like `.bundle.jsx`, which `inject` does not
    // stamp): the build emitted maps the plugin cannot upload, which is not the same as having none.
    strayMaps: outputs.filter(
      (file) =>
        file.endsWith('.map') && !file.endsWith('.css.map') && !owned.has(file.slice(0, -4)),
    ),
  };
}

/** The directory esbuild's metafile paths are relative to. */
function esbuildBase(options: EsbuildBuildLike['initialOptions']): string {
  return resolve(options.absWorkingDir ?? process.cwd());
}

function safeCwd(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

/** esbuild's output directory: `outdir`, else the directory of `outfile`, resolved against `absWorkingDir`. */
function esbuildOutputDir(options: EsbuildBuildLike['initialOptions']): string | undefined {
  const out = resolveOutputDir({ dir: options.outdir, file: options.outfile });
  if (out === undefined) {
    return undefined;
  }
  try {
    return resolve(esbuildBase(options), out);
  } catch {
    // The working directory is gone (`process.cwd()` throws) and the path is relative: nothing to upload.
    return undefined;
  }
}

/**
 * What `afterCompile` hands over. A CHILD compiler (HtmlWebpackPlugin's, a worker's) inherits the parent's
 * `afterCompile` taps (`createChildCompiler` skips `compile` but not this one), so a tap must tell its own
 * compilation from a child's, or every child would record a second `compile` task.
 */
interface ChildCompilationLike {
  compiler?: { isChild?: () => boolean };
}

/** The compilation handed to `afterEmit`: enough to list every asset this build emitted. */
interface AssetNamesLike {
  getAssets?(): ReadonlyArray<{ name: string; info?: object }>;
}

/**
 * The stamp's bundle / map names as the DISK has them. webpack's RealContentHashPlugin renames `[contenthash]`
 * assets AFTER the in-build stamp, so the names the stamp reported are stale; when the compilation is known,
 * the on-disk re-check is given the final names of the assets the stamp wrote (marked in their asset info) and
 * finds each map by its pointer.
 */
const finalStampNames = (
  compilation: AssetNamesLike | undefined,
): { stampedBundles?: string[]; stampedMaps?: undefined } => {
  const assets = compilation?.getAssets?.();
  return assets === undefined
    ? {}
    : {
        // Only assets the stamp itself wrote (marked in their info): a script a plugin emitted after the stamp
        // stage was never stamped and must not be judged as if it had been.
        stampedBundles: assets
          .filter(
            (asset) =>
              (asset.info as { bugseeStamped?: boolean } | undefined)?.bugseeStamped === true,
          )
          .map((asset) => cutAtQuery(asset.name))
          .filter((name) => /\.[cm]?js$/i.test(name)),
        stampedMaps: undefined,
      };
};

/** The stamped bundle names that are still in the final bundle (all of them when the bundle is unknown). */
const stampedStillPresent = (
  names: string[] | undefined,
  bundle: object | undefined,
): string[] | undefined => (bundle === undefined ? names : names?.filter((name) => name in bundle));

/** The stamped bundle -> map names whose bundle is still in the final bundle. */
const stampedMapsStillPresent = (
  maps: Record<string, string> | undefined,
  bundle: object | undefined,
): Record<string, string> | undefined =>
  bundle === undefined || maps === undefined
    ? maps
    : Object.fromEntries(Object.entries(maps).filter(([name]) => name in bundle));

/** The names this build emitted, as the `ownFiles` the upload deletes by (absent when not known). */
const ownFilesOf = (compilation: AssetNamesLike | undefined): { ownFiles?: string[] } => {
  const assets = compilation?.getAssets?.();
  return assets === undefined ? {} : { ownFiles: assets.map((asset) => asset.name) };
};

/** What an in-build stamp reports: whether it took, and which bundles it wrote (relative to the output). */
interface InBuildStamp {
  preStamped: boolean;
  stampedBundles?: string[];
  stampedMaps?: Record<string, string>;
  /** A map lies outside the output: nothing was stamped and stamping after emit would half-stamp, so skip it. */
  abandoned?: boolean;
}

export const bugseeUnpluginFactory: UnpluginFactory<BugseePluginOptions | undefined> = (
  options = {},
) => {
  // Lookup order for every BUGSEE_* setting: plugin option, process environment, then the nearest
  // `.env.bugsee-build-plugin` (env-file.ts; it only fills variables the environment does not set). The
  // baseline looks from the working directory; a bundler that reports its project directory (Vite `root`,
  // webpack `context`, esbuild `absWorkingDir`) re-resolves from there, below.
  // A file that WAS found but gave nothing is said once (never its contents), so a UTF-16 or empty file is
  // not a silent "no token".
  const reported = new Set<string>();
  const loadFile = (root: string | undefined): Record<string, string> => {
    if (options.disabled) {
      return {};
    }
    const { values, problem } = loadBuildPluginEnv(root);
    if (problem !== undefined && !reported.has(problem)) {
      reported.add(problem);
      notify(resolved)(problem);
    }
    return values;
  };
  // A notice said once per distinct text.
  const say = (message: string): void => {
    if (!reported.has(message)) {
      reported.add(message);
      notify(resolved)(message);
    }
  };
  // esbuild / Rspack dev builds do not upload (and so do not delete the local maps) unless asked to.
  const skipDevelopment = (isProduction: boolean | undefined, bundlerName: string): boolean => {
    if (!resolved.enabled || resolved.uploadInDevelopment || isProduction !== false) {
      return false;
    }
    say(
      `${bundlerName} development build: nothing was uploaded, and any source maps on disk were left in place. Set \`uploadInDevelopment: true\` to upload from dev builds too.`,
    );
    return true;
  };
  // An Rspack `mode: 'development'` build that is not uploaded (no `uploadInDevelopment`).
  const isUnuploadedDevelopment = (compiler: WebpackCompilerLike): boolean =>
    compiler.options.mode === 'development' && !resolved.uploadInDevelopment;
  // `resolved` is assigned right below; `loadFile` only reads it after that (it is `let` for the hook refresh).
  let resolved = resolvePluginOptions(options, process.env);
  let env = mergeBuildPluginEnv(process.env, loadFile(undefined));
  resolved = resolvePluginOptions(options, env);
  const name = 'bugsee';

  // The app identity comes from the BUNDLER's project directory (Vite `root`, webpack `context`, esbuild
  // `absWorkingDir`), which the hooks report; `projectRoot` is for VCS only. ONE resolution per build feeds
  // both the baked `define`s and the upload / registration, so the two cannot disagree. A bundler with no
  // such hook (Rollup) resolves lazily from the output directory upward, as `package_id` does, once per
  // directory: the chunk it bakes and the upload for that directory use the same answer. A constant the
  // user's own config already defines is `fixed` (see FixedIdentity), so the upload matches what the app reads.
  // A constant it cannot read is reported (once per build configuration) when there is an upload to label.
  let bundlerIdentity: ResolvedIdentity | undefined;
  // The bundler's own project directory, for the dependency list (see `ResolvedPluginOptions.bundlerRoot`).
  let bundlerRoot: string | undefined;
  const identityFromRoot = (
    root: string | undefined,
    fixed: FixedIdentity,
    userDefines: Record<string, unknown>,
  ): ResolvedIdentity => {
    bundlerRoot = root;
    if (root !== undefined) {
      env = mergeBuildPluginEnv(process.env, loadFile(root));
      resolved = resolvePluginOptions(options, env);
    }
    bundlerIdentity = resolveIdentity(options, env, root, {}, fixed);
    if (resolved.enabled) {
      unreadableIdentityNotices(fixed, bundlerIdentity.identityDefines, userDefines).forEach(
        notify(resolved),
      );
    }
    return bundlerIdentity;
  };
  const unbakedOutDirs = new Set<string>();
  const identityByOutDir = new Map<string, ResolvedIdentity>();
  const identityForOutput = (outDir: string): ResolvedIdentity => {
    if (bundlerIdentity !== undefined) {
      return bundlerIdentity;
    }
    let identity = identityByOutDir.get(outDir);
    if (identity === undefined) {
      // Starting inside build output, a `{"type":"commonjs"}` marker there is not the app's manifest.
      identity = resolveIdentity(options, env, outDir, { skipMarkers: true });
      identityByOutDir.set(outDir, identity);
    }
    return identity;
  };
  const forOutput = (outDir: string): typeof resolved => ({
    ...resolved,
    ...identityForOutput(outDir),
    ...(bundlerRoot !== undefined ? { bundlerRoot } : {}),
  });

  // What the bundler says about THIS build — whether it is production, and the configuration's name.
  // Vite states it in `configResolved`, before any output is written; Rollup states nothing, and the
  // run then falls back to NODE_ENV. It decides whether the build registers (register-build.ts).
  let viteBuild: BundlerBuildContext = {};
  // The bundler's own version, which only the plugin context (`this.meta`) states — `buildStart`, not `configResolved`.
  let viteVersion: string | undefined;
  let rollupVersion: string | undefined;
  let viteSsrConfig = false;
  // Nitro v3's Vite integration declares a `nitro` environment that bundles the server (service) environments'
  // output AFTER they are written; Nitro's own source-map step and Nuxt 5's `nuxt:nitro-virtual-bridge` (which
  // hashes every file of the `ssr` output, maps included) read it back from disk. That output is intermediate:
  // deleting its maps fails a Nuxt 5 build with ENOENT and, on plain Nitro v3, loses the map chain (#623).
  let viteNitroBridge = false;
  let viteWatch = false;

  // IN-BUILD STAMPING. Stamp the debug-IDs while the output is still in memory, before the bundler
  // writes it and before any plugin hashes it (Subresource Integrity). Returns whether it took, which is
  // what lets the upload skip the post-emit inject (and its SRI refusal). A failure is contained and
  // NOT silent about what happens next: the post-emit path takes over and still carries the refusal, so a
  // failed in-build stamp degrades to the old safe behaviour rather than to a page nobody checked.
  const stampInBuild = async (
    store: AssetStore,
    /** Every name the build emitted (default: what the store lists). */
    emitted: string[] = store.names(),
  ): Promise<InBuildStamp> => {
    try {
      const { stamped, maps, bundles } = await stampAssets(store, { dryRun: resolved.dryRun });
      // Never claim a stamp that staged nothing while the build emitted scripts: the post-emit path (which
      // reads real file names off the disk) has to run, and it is said.
      const scripts = emitted.filter((name) => /\.[cm]?js(\?|$)/i.test(name));
      if (bundles === 0 && scripts.length > 0) {
        say(
          `no debug-ID could be stamped inside the build (none of its ${scripts.length} script asset(s), e.g. ${scripts[0]}, matched), so stamping after emit instead.`,
        );
        return { preStamped: false };
      }
      // Stamped on a dry run too: the preview must follow the path the real run takes, and the real run
      // would not refuse an SRI build — it would stamp it here.
      return { preStamped: true, stampedBundles: stamped, stampedMaps: maps };
    } catch (error) {
      if (resolved.failOnError) {
        throw error;
      }
      const abandoned = (error as { unreachableMap?: boolean } | null)?.unreachableMap === true;
      (
        resolved.onError ??
        ((e: unknown) =>
          console.warn(
            abandoned
              ? `[bugsee] debug-IDs were NOT stamped, and stamping after emit would half-stamp this build: ${String(e)}`
              : `[bugsee] in-build debug-ID stamping failed; falling back to stamping after emit: ${String(e)}`,
          ))
      )(error);
      return { preStamped: false, ...(abandoned ? { abandoned: true } : {}) };
    }
  };

  // Build timings for webpack and Rspack (timings.ts): `compile` -> `afterCompile` is the whole build-and-seal —
  // module building, optimization and minification — which no compiler hook splits apart (`bundle`), and
  // `afterCompile` -> `afterEmit` is writing the assets (`emit`). Per compiler, reset by every (re)compile.
  const tapCompileTimings = (
    compiler: WebpackCompilerLike,
  ): { timer: BuildTimer; finishEmit(): BuildTimer } => {
    const timer = new BuildTimer();
    let compileStartedAt: number | undefined;
    let emitStartedAt: number | undefined;
    compiler.hooks.compile?.tap(name, () => {
      timer.reset();
      compileStartedAt = timer.now();
      emitStartedAt = undefined;
    });
    compiler.hooks.afterCompile?.tap(name, (compilation) => {
      if (compilation?.compiler?.isChild?.() === true) {
        return;
      }
      emitStartedAt = timer.now();
      if (compileStartedAt !== undefined) {
        timer.record('compile', 'bundle', compileStartedAt, emitStartedAt);
      }
    });
    return {
      timer,
      /** Called at `afterEmit`, once the assets are written: closes the `emit` phase. */
      finishEmit(): BuildTimer {
        if (emitStartedAt !== undefined) {
          timer.record('emit', 'emit', emitStartedAt, timer.now());
          emitStartedAt = undefined;
        }
        return timer;
      },
    };
  };

  // webpack 5 and Rspack share the stage: stamp at PROCESS_ASSETS_STAGE_DEV_TOOLING + 1. The source-map
  // plugin emits the maps AT 500 (after minification at 400) and webpack-subresource-integrity /
  // Rspack's SubresourceIntegrityPlugin hash later (measured: after 700), so one stage past 500 sees the
  // final bytes and the SRI plugin then hashes the STAMPED bytes — for the HTML and for the lazy-chunk
  // table alike. Nothing is rewritten after emit. Returns whether THIS compilation was stamped; reset per
  // compilation, so in watch mode a stamp from the previous build cannot vouch for this one.
  const tapProcessAssetsStamp = (
    compiler: WebpackCompilerLike,
    /** A build that will not be uploaded is not stamped either. */
    skip = false,
    /** Where the stamp's own time is recorded. */
    timer?: BuildTimer,
  ): (() => InBuildStamp) => {
    let state: InBuildStamp = { preStamped: false };
    const api = compiler.webpack ?? compiler.rspack;
    const stage = api?.Compilation?.PROCESS_ASSETS_STAGE_DEV_TOOLING;
    const RawSource = api?.sources?.RawSource;
    const thisCompilation = compiler.hooks.thisCompilation;
    if (
      resolved.enabled &&
      !skip &&
      stage !== undefined &&
      RawSource !== undefined &&
      thisCompilation
    ) {
      thisCompilation.tap(name, (compilation) => {
        state = { preStamped: false };
        compilation.hooks.processAssets.tapPromise({ name, stage: stage + 1 }, async () => {
          const end = timer?.begin('bugsee:stamp', 'bugsee');
          try {
            state = await stampInBuild(webpackAssetStore(compilation, RawSource));
          } finally {
            end?.();
          }
        });
      });
    }
    return () => state;
  };

  // Vite and Rollup: stamp in `generateBundle`, where chunks (`code`) and their `.map` assets are in memory.
  // Whether an output was stamped is kept per OUTPUT (the options object both hooks receive), not per
  // directory: two outputs written concurrently into one folder (`output.file` siblings, a stamped output
  // beside an inline-map one) must not consume each other's answer, or an unstamped one would skip the
  // post-emit inject and its SRI refusal. Set by every generateBundle, CONSUMED by the matching write, so
  // a stamp can never carry over to a later build. An output whose write cannot be matched is simply
  // not stamped: the safe answer.
  const stampedOutputs = new WeakMap<object, InBuildStamp>();
  // Build timings (timings.ts), from what the Rollup hooks let us observe: buildStart -> buildEnd is the module
  // graph (resolve, load, transform: `transform`), renderStart -> generateBundle is chunk rendering (`bundle`,
  // which INCLUDES minification — no hook isolates it), and generateBundle -> writeBundle is the write (`emit`).
  const timer = new BuildTimer();
  let graphStartedAt: number | undefined;
  let renderStartedAt: number | undefined;
  // Outputs of one build render concurrently (Rollup's CLI and `watch`): each times its own render.
  const renderStartedFor = new WeakMap<object, number>();
  const writeStartedAt = new WeakMap<object, number>();
  // What belongs to ONE output (its render, stamp and write): outputs of a build register separately, and each
  // must carry the build's graph but not its siblings' phases. `timer` itself holds only the shared graph.
  const outputTimers = new WeakMap<object, BuildTimer>();
  const timerOf = (output: object): BuildTimer => {
    let own = outputTimers.get(output);
    if (own === undefined) {
      own = new BuildTimer();
      outputTimers.set(output, own);
    }
    return own;
  };
  const timingHooks = {
    buildStart(): void {
      timer.reset();
      graphStartedAt = timer.now();
      renderStartedAt = undefined;
    },
    buildEnd(): void {
      if (graphStartedAt !== undefined) {
        timer.record('build:transform', 'transform', graphStartedAt, timer.now());
      }
    },
    renderStart(output?: object): void {
      renderStartedAt = timer.now();
      if (output !== undefined) {
        renderStartedFor.set(output, renderStartedAt);
      }
    },
  };
  // Outputs written into one directory announce their names at generateBundle (before ANY of them writes), so
  // the first to write already knows its siblings and leaves their maps to them. Per plugin instance; a new
  // build forgets outputs that never wrote.
  const announced = new Map<string, Map<object, string[]>>();
  // Directories an output WITH maps has already written in this build: an unmapped output that comes after it
  // (its sibling already finished and left the registry) still has nothing to do. Cleared with a new build.
  const finishedNames = new Map<string, string[]>();
  const stampBundle = async (
    output: OutputLike,
    bundle: RollupBundleLike,
    isWrite?: boolean,
  ): Promise<void> => {
    // `bundle.generate()` / Vite `build({ write: false })` (isWrite === false) never reaches writeBundle, so
    // nothing consumes a stamp: spawning the CLI (and, under failOnError, throwing) would be pure cost for a
    // build that writes nothing. It is not announced either: as a stale sibling it would hide maps that
    // belong to nobody.
    const outDir = resolveOutputDir(output);
    if (isWrite === false || outDir === undefined || !resolved.enabled) {
      return;
    }
    const renderStart = renderStartedFor.get(output) ?? renderStartedAt;
    if (renderStart !== undefined) {
      timerOf(output).record('build:render', 'bundle', renderStart, timer.now());
    }
    const key = dirKey(outDir);
    const group = announced.get(key) ?? new Map<object, string[]>();
    group.set(output, generatedNames(bundle));
    announced.set(key, group);
    stampedOutputs.set(output, { preStamped: false });
    const unstampable = rollupUnstampableMaps(bundle);
    if (unstampable.length > 0) {
      say(
        `${unstampable.join(', ')} ${unstampable.length > 1 ? 'have' : 'has'} a source map that is not a bundle asset ` +
          '(an older Rollup, or `sourcemap: "inline"`), so debug-IDs cannot be stamped inside the build; ' +
          'stamping after emit instead (a build that pins Subresource Integrity hashes is then refused).',
      );
      writeStartedAt.set(output, timer.now());
      return;
    }
    const endStamp = timerOf(output).begin('bugsee:stamp', 'bugsee');
    try {
      stampedOutputs.set(output, await stampInBuild(rollupAssetStore(bundle), Object.keys(bundle)));
    } finally {
      endStamp();
    }
    writeStartedAt.set(output, timer.now());
  };
  // Not `order: 'pre'` by taste: Vite builds `index.html` (and runs `transformIndexHtml`, where an SRI
  // plugin hashes the chunks) in its own generateBundle, so ours must run first. Plugins sharing the
  // `pre` order run in the order they appear in `plugins`: list this plugin BEFORE any SRI plugin.
  const generateBundleHook = {
    order: 'pre' as const,
    handler: (output: OutputLike, bundle: RollupBundleLike, isWrite?: boolean) =>
      stampBundle(output, bundle, isWrite),
  };

  // Vite: which outputs have source maps the PLUGIN turned on (the `config` hook below decides), by environment name.
  // `forcedRoot`: the root `build.sourcemap` was unset or false and became true; an environment that sets its own
  // (`ownMaps`, the user's choice) never inherits it. `pinned`: environments that said `false` and were overridden.
  // `released`: `configResolved` re-checked the verdict against the final config and a later plugin had made the maps
  // someone else's (`rootReleased` for a config with no environments), which beats every other rule.
  const viteForced = {
    root: false,
    rootReleased: false,
    pinned: new Set<string>(),
    ownMaps: new Set<string>(),
    released: new Set<string>(),
  };
  const viteForcesMapsFor = (environmentName: string | undefined): boolean =>
    environmentName === undefined
      ? viteForced.root && !viteForced.rootReleased
      : !viteForced.released.has(environmentName) &&
        (viteForced.pinned.has(environmentName) ||
          (viteForced.root && !viteForced.ownMaps.has(environmentName)));

  // esbuild: the plugin set `sourcemap: 'external'` itself (the user's options had none), so the maps are its own.
  let esbuildForcedMaps = false;

  const uploadForOutput = async (
    output: OutputLike,
    bundler: BundlerBuildContext,
    /** The final bundle at writeBundle: every name this build emitted. */
    bundle?: object,
    /** Vite only: a client or a server (SSR) output. Decides whether it registers a build (build-lineup.ts). */
    role?: BuildRole,
    /** Vite only: the environment that wrote the output. */
    owner?: object,
    /** The plugin itself turned this output's source maps on (forced-maps.ts). */
    forcedMaps?: boolean,
    /** A later build step reads this output back (Vite: a Nitro v3 service): its maps are not the plugin's to delete. */
    intermediate?: boolean,
  ): Promise<void> => {
    const outDir = resolveOutputDir(output);
    if (outDir !== undefined) {
      const deleteMaps = intermediate === true ? false : resolved.deleteMaps;
      const outputTimer = timerOf(output);
      outputTimers.delete(output);
      const writeStart = writeStartedAt.get(output);
      if (writeStart !== undefined) {
        outputTimer.record('build:write', 'emit', writeStart, outputTimer.now());
      }
      for (const task of timer.tasks()) {
        outputTimer.record(task.path, task.category, task.startMs, task.endMs);
      }
      const stamp = stampedOutputs.get(output);
      stampedOutputs.delete(output);
      const key = dirKey(outDir);
      const group = announced.get(key);
      const nested = [...announced].filter(
        ([dir]) => dir !== key && relativeUnder(key, dir) !== undefined,
      );
      // A name THIS output emitted is never a sibling's: a leftover announcement from `bundle.generate()` (which
      // never writes) has the same names and must not hide this output's own maps.
      const mine = new Set(Object.keys(bundle ?? {}));
      // Outputs that already wrote in this build: their names stay known (with `deleteMaps: false` their maps
      // are still on disk, and a later output must not take them for foreign and upload them again).
      const finished = [...finishedNames].flatMap(([dir, names]) => {
        const prefix = relativeUnder(key, dir);
        return prefix === undefined
          ? []
          : names.filter((n) => !mine.has(n)).map((n) => (prefix === '' ? n : `${prefix}/${n}`));
      });
      const siblingsHaveMaps = finished.some((name) => name.endsWith('.map'));
      if (bundle !== undefined) {
        finishedNames.set(key, [...(finishedNames.get(key) ?? []), ...mine]);
      }
      const siblings = [...(group ?? [])]
        .filter(([other]) => other !== output)
        .flatMap(([, names]) => names)
        .filter((name) => !mine.has(name))
        .concat(
          nested.flatMap(([dir, g]) =>
            [...g.values()].flat().map((name) => `${relativeUnder(key, dir)}/${name}`),
          ),
        )
        .concat(finished);
      group?.delete(output);
      if (group?.size === 0) {
        announced.delete(key);
      }
      if (stamp?.abandoned === true) {
        // Nothing will upload this output, so the maps the plugin turned on only expose the source.
        if (forcedMaps === true) {
          await discardForcedMaps({
            outDir,
            uploaded: false,
            deleteMaps,
            ...(intermediate === true ? { intermediate: true } : {}),
            dryRun: resolved.dryRun,
            failOnError: resolved.failOnError,
            notice: say,
            ...(resolved.onError !== undefined ? { onError: resolved.onError } : {}),
            ...(bundle !== undefined ? { ownFiles: generatedNames(bundle) } : {}),
          });
        }
        return;
      }
      await runPluginUpload({ ...forOutput(outDir), deleteMaps }, outDir, {
        bundler,
        ...(forcedMaps === true ? { forcedMaps: true } : {}),
        ...(intermediate === true ? { intermediate: true } : {}),
        timer: outputTimer,
        ...(role !== undefined ? { role } : {}),
        ...(owner !== undefined ? { owner } : {}),
        ...(bundle !== undefined ? { siblingOwnFiles: siblings } : {}),
        ...(bundle !== undefined && siblingsHaveMaps ? { siblingsHaveMaps: true } : {}),
        ...(bundle !== undefined ? { ownFiles: generatedNames(bundle) } : {}),
        ...(stamp?.preStamped === true
          ? {
              preStamped: true,
              // Only chunks still in the FINAL bundle: a later plugin may have removed (or inlined) one.
              stampedBundles: stampedStillPresent(stamp.stampedBundles, bundle),
              stampedMaps: stampedMapsStillPresent(stamp.stampedMaps, bundle),
            }
          : {}),
      });
    }
  };

  return {
    name,
    // rollup/vite hand us the output options; upload after the bundle is on disk.
    vite: {
      /**
       * Ensure the build actually EMITS the maps this plugin exists to upload.
       *
       * Vite's `build.sourcemap` defaults to `false`, and nothing here inspected it — so the documented
       * setup (`plugins: [bugseeVitePlugin({ appToken })]` on an ordinary config) drove `bugsee-cli`
       * against a `dist` with no `.map` files at all. Real bugsee-cli v0.7.2 exits 10 on that input, "no
       * .map source-map files found", which used to abort the build and now merely means the
       * feature silently does nothing.
       *
       * Returning a PARTIAL config is Vite's own merge protocol — it is deep-merged over the user's, so
       * everything else they set is untouched. Only the default and an explicit `false` are overridden:
       * `'hidden'` and `'inline'` are deliberate production choices, and replacing them would change what
       * ships to the user's own users. The same holds per environment (`environments.<name>.build.sourcemap`,
       * which beats the root value): only an explicit `false` there is overridden (Astro pins its client
       * environment so, #423).
       */
      config(config: {
        root?: string;
        build?: ViteBuildLike;
        environments?: Record<string, { build?: ViteBuildLike } | undefined>;
        define?: Record<string, unknown>;
      }) {
        // The app's version/build go in whenever one was found, token or not (`identityDefines` is empty
        // when `disabled`, so a disabled plugin still alters nothing). A key the user defines themselves
        // is left alone. Vite resolves a relative `root` against the cwd, so this does too.
        const { identityDefines } = identityFromRoot(
          config.root !== undefined && config.root !== '' ? resolve(config.root) : undefined,
          fixedIdentityFromDefines(config.define),
          config.define ?? {},
        );
        const define = Object.fromEntries(
          Object.entries(identityDefines).filter(
            ([key]) => config.define === undefined || !(key in config.define),
          ),
        );
        const current = config.build?.sourcemap;
        const wantMaps = resolved.enabled && (current === undefined || current === false);
        // An environment's own `build.sourcemap` beats the root one. Astro pins its client environment to
        // `false` from the user's config, so the root default never reached the client output and nothing
        // was uploaded for it (#423). Only an explicit `false` is overridden, like the root rule; an
        // environment that says nothing inherits the root.
        // Vite deep-merges an environment's `build` over the root one, so an environment's `rollupOptions` never hides the
        // root `output.sourcemap`: the environment's own output setting decides when it has one, else the root's.
        // An environment's output ARRAY is concatenated with the root's output, not merged over it: the root's
        // setting then still applies.
        const environmentOwnsMaps = (build: ViteBuildLike | undefined): boolean => {
          const own = outputSourcemapSettings(build);
          // (Vite concatenates when EITHER side is an array)
          const concatenated = [build, config.build].some((b) =>
            [b?.rollupOptions, b?.rolldownOptions].some((options) =>
              Array.isArray(options?.output),
            ),
          );
          return own.length > 0 && !concatenated
            ? own.some(Boolean)
            : own.some(Boolean) || outputOwnsMaps(config.build);
        };
        const pinnedOff = resolved.enabled
          ? Object.entries(config.environments ?? {}).filter(
              ([, environment]) => environment?.build?.sourcemap === false,
            )
          : [];
        // Remembered for the end of the build: maps forced on here are the plugin's own (forced-maps.ts).
        viteForced.root = wantMaps && !outputOwnsMaps(config.build);
        viteForced.rootReleased = false;
        viteForced.released = new Set();
        viteForced.pinned = new Set(
          pinnedOff
            .filter(([, environment]) => !environmentOwnsMaps(environment?.build))
            .map(([key]) => key),
        );
        viteForced.ownMaps = new Set(
          Object.entries(config.environments ?? {})
            .filter(([, environment]) => {
              const own = environment?.build?.sourcemap;
              return (
                (own !== undefined && own !== false) || environmentOwnsMaps(environment?.build)
              );
            })
            .map(([key]) => key),
        );
        if (!wantMaps && pinnedOff.length === 0 && Object.keys(define).length === 0) {
          return undefined;
        }
        return {
          ...(wantMaps ? { build: { sourcemap: true } } : {}),
          ...(pinnedOff.length > 0
            ? {
                environments: Object.fromEntries(
                  pinnedOff.map(([key]) => [key, { build: { sourcemap: true } }]),
                ),
              }
            : {}),
          ...(Object.keys(define).length > 0 ? { define } : {}),
        };
      },
      /**
       * `isProduction`, not `mode === 'production'`: `vite build --mode staging` is a production build.
       * Vite defaults NODE_ENV to `production` for `vite build` whatever the mode, unless NODE_ENV was
       * already set or the mode's `.env` sets `development`, and `isProduction` is exactly
       * `NODE_ENV === 'production'` after that. A mode-name check would skip every staging release.
       * The mode is still what names the configuration.
       */
      configResolved(config: {
        isProduction: boolean;
        mode: string;
        root?: string;
        plugins?: ReadonlyArray<{ name?: unknown }>;
        build?: ViteBuildLike & { ssr?: unknown; watch?: unknown };
        environments?: Record<string, { build?: ViteBuildLike } | undefined>;
      }) {
        // Vite's resolved root (absolute; the working directory when the user set none, as `vite build` run
        // from `apps/web` does). The `config` hook only saw a root the user wrote.
        if (config.root !== undefined && config.root !== '') {
          bundlerRoot = config.root;
        }
        const framework = detectViteFramework(config.plugins, config.root);
        viteBuild = {
          isProduction: config.isProduction,
          configuration: config.mode,
          // SvelteKit, Astro, Remix / React Router and Nuxt's browser build have no hook of their own: the plugin
          // list of the resolved config is how they are recognised. An integration's explicit framework wins.
          ...(framework !== undefined ? { framework } : {}),
        };
        // The classic SSR flag (a `build.ssr` pass, Vite 5 and every framework that still drives one). Only the
        // fallback for a build without environments: `createBuilder` resolves every environment's config before
        // any builds, so this one flag (last resolved wins, usually ssr) says nothing about a given output.
        viteSsrConfig = config.build?.ssr !== undefined && config.build.ssr !== false;
        // A watch build never ends, so a held server registration would never be made (and every rebuild would
        // be dropped): it registers every build as before.
        viteWatch = config.build?.watch !== undefined && config.build.watch !== null;
        viteNitroBridge = config.environments !== undefined && 'nitro' in config.environments;
        // Vite deep-merges every plugin's `config` result in sequence, so a plugin listed after this one can still
        // decide the maps (`build.sourcemap: 'hidden'`, `output.sourcemap`): the verdict taken in `config` is re-checked
        // against the final config, and a map the user's stack chose is never the plugin's to remove. Each environment
        // is judged by its OWN resolved build (every environment's is on `config.environments`; `config.build` is only
        // the one `createBuilder` resolved last, so it says nothing about a given output). A build that states no
        // `sourcemap` (never so in a real resolved config, where it defaults to `false`; defensive) leaves the verdict as it was.
        const released = (build: ViteBuildLike | undefined): boolean =>
          build !== undefined &&
          ((build.sourcemap !== undefined && build.sourcemap !== true) || outputOwnsMaps(build));
        viteForced.released = new Set(
          Object.entries(config.environments ?? {})
            .filter(([, environment]) => released(environment?.build))
            .map(([name]) => name),
        );
        viteForced.rootReleased = config.environments === undefined && released(config.build);
      },
      /**
       * The deterministic end of a build for a framework that drives Vite's builder itself (SvelteKit, Astro,
       * React Router; Astro and React Router end their CLIs with `process.exit(0)`, which skips the `beforeExit` flush of a held server
       * registration, build-lineup.ts). `order: 'post'` runs after their own `buildApp`, so their environments
       * are built; with Vite's default builder the hook runs BEFORE any environment is built, and (nothing of
       * this builder written yet) flushes nothing.
       *
       * "Post" is not "last": a plugin listed after this one may build a client environment in its own post hook
       * (SvelteKit's service worker, `@cloudflare/vite-plugin`'s client). Flushing then would register the server
       * output before the client output of the same release claims the lineup. So nothing is flushed while the
       * builder still has a client-consumer environment that is not built and was asked for: one that is not the
       * default `client`, or the default one with an explicit input. That release is then made by the client
       * output, or at `beforeExit` if none comes.
       */
      buildApp: {
        order: 'post' as const,
        async handler(builder: { environments?: Record<string, ViteEnvironmentLike> } | undefined) {
          const environments = Object.values(builder?.environments ?? {});
          if (
            environments.some((env) => hasEnvironmentWritten(env)) &&
            !environments.some(clientStillToBuild)
          ) {
            await flushPendingRegistrations(
              (owner) => owner !== undefined && environments.includes(owner),
            );
          }
        },
      },
      buildStart(this: PluginMetaLike | undefined) {
        announced.clear();
        finishedNames.clear();
        viteVersion = this?.meta?.viteVersion;
        timingHooks.buildStart();
      },
      buildEnd: timingHooks.buildEnd,
      renderStart: timingHooks.renderStart,
      generateBundle: generateBundleHook,
      writeBundle(
        this:
          | { environment?: { name?: string; config?: { consumer?: string } } & object }
          | undefined,
        output: OutputLike,
        bundle?: object,
      ) {
        // Vite 6+ names the environment's consumer per output (one config can build both), and that answer is
        // final; the config flag covers a build that has no environments.
        if (this?.environment !== undefined) {
          noteEnvironmentWritten(this.environment);
        }
        const consumer = this?.environment?.config?.consumer;
        const server = consumer === undefined ? viteSsrConfig : consumer === 'server';
        return uploadForOutput(
          output,
          { ...viteBuild, buildSystem: { name: 'vite', version: viteVersion } },
          bundle,
          viteWatch ? undefined : server ? 'server' : 'client',
          this?.environment,
          viteForcesMapsFor(this?.environment?.name),
          viteNitroBridge && consumer === 'server' && this?.environment?.name !== 'nitro',
        );
      },
    },
    rollup: {
      // Rollup has no `define`: bake the constants into each rendered chunk (with a source map), from the same
      // per-output-directory identity the upload uses. Rollup's own parser finds the real references, so a
      // string, template or comment that merely spells the name is never rewritten.
      renderChunk(
        this: { parse?: ParseChunk; warn?: (message: string) => void } | undefined,
        code: string,
        _chunk: unknown,
        output: OutputLike,
      ) {
        const outDir = resolveOutputDir(output);
        if (outDir === undefined) {
          return null;
        }
        const parse = this?.parse;
        return bakeIdentity(
          code,
          identityForOutput(outDir).identityDefines,
          parse === undefined ? undefined : (chunk) => parse.call(this, chunk),
          (reason) => {
            // Said once per output directory: every chunk of a build would otherwise repeat it.
            if (!unbakedOutDirs.has(outDir)) {
              unbakedOutDirs.add(outDir);
              this?.warn?.(
                `[bugsee] The app version/build were NOT baked into ${outDir}: ${reason}. ` +
                  'Reads of __BUGSEE_APP_VERSION__ / __BUGSEE_APP_BUILD__ in that output stay unreplaced.',
              );
            }
          },
          output.format === 'es' || output.strict !== false,
        );
      },
      // A watch rebuild is a new build: warn again if it is again not baked.
      buildStart(this: PluginMetaLike | undefined) {
        unbakedOutDirs.clear();
        announced.clear();
        finishedNames.clear();
        rollupVersion = this?.meta?.rollupVersion;
        timingHooks.buildStart();
      },
      buildEnd: timingHooks.buildEnd,
      renderStart: timingHooks.renderStart,
      generateBundle: generateBundleHook,
      writeBundle: (output: OutputLike, bundle?: object) =>
        uploadForOutput(
          output,
          { buildSystem: { name: 'rollup', version: rollupVersion } },
          bundle,
        ),
    },
    esbuild: {
      // esbuild's `define` is a plain string map; a key the user already set is kept.
      config(initialOptions: {
        define?: Record<string, string>;
        absWorkingDir?: string;
        sourcemap?: boolean | string;
        metafile?: boolean;
        write?: boolean;
      }) {
        esbuildForcedMaps = false; // decided per build: one plugin instance may serve several
        const { identityDefines } = identityFromRoot(
          initialOptions.absWorkingDir,
          fixedIdentityFromDefines(initialOptions.define),
          initialOptions.define ?? {},
        );
        // esbuild builds from `absWorkingDir`, which is the cwd when unset. `process.cwd()` throws when the
        // directory is gone: then there is no root to report.
        bundlerRoot = initialOptions.absWorkingDir ?? safeCwd();
        const define = { ...identityDefines, ...initialOptions.define };
        if (Object.keys(define).length > 0) {
          initialOptions.define = define;
        }
        // Make the build EMIT the maps this plugin exists to upload. Only when the user said nothing:
        // `external`, not `true`, because `true` appends a `//# sourceMappingURL` comment and the map is
        // deleted after upload, leaving a shipped bundle that points at a missing file. The CLI pairs a
        // bundle with its sibling `<file>.map` without the comment. An explicit `false` (or any other
        // value) is the user's choice and is left alone; with `false` there is nothing to upload, and a notice says so.
        // Not for a development build (NODE_ENV=development) that will not upload: it would pay for maps
        // nothing references. `uploadInDevelopment` keeps them.
        if (resolved.enabled && initialOptions.sourcemap === false) {
          say(
            'esbuild `sourcemap: false` emits no source maps, so there is nothing to upload (the plugin leaves an explicit false alone). Remove it, or use `sourcemap: "external"`, to symbolicate this build.',
          );
        }
        // Not with `write: false`: the caller writes the files later, and forced maps would ship (nothing here sweeps).
        if (
          resolved.enabled &&
          initialOptions.write !== false &&
          initialOptions.sourcemap === undefined &&
          (resolved.uploadInDevelopment || resolved.nodeEnv !== 'development')
        ) {
          initialOptions.sourcemap = 'external';
          esbuildForcedMaps = true;
        }
        // The metafile is how the plugin learns which files THIS build wrote (see `esbuildOwnFiles`).
        if (resolved.enabled) {
          initialOptions.metafile = true;
        }
      },
      // End of the build (#184): upload what esbuild wrote, as Vite/Rollup `writeBundle` do. unplugin's own
      // `writeBundle` mapping carries no esbuild result, so the hook is registered here; it runs on every
      // watch rebuild.
      setup(build: EsbuildBuildLike) {
        // This build's verdict (its own `config` ran just before), not whatever a later build decides.
        const forcedMaps = esbuildForcedMaps;
        const outDir = esbuildOutputDir(build.initialOptions);
        // esbuild transforms, bundles and minifies in ONE pass and reports only that it started and ended, so the
        // build is a single `bundle` task (timings.ts). A build that never announced its start has none.
        const esbuildTimer = new BuildTimer();
        let startedAt: number | undefined;
        build.onStart?.(() => {
          esbuildTimer.reset();
          startedAt = esbuildTimer.now();
        });
        build.onEnd(async (result) => {
          if (startedAt !== undefined) {
            esbuildTimer.record('build', 'bundle', startedAt, esbuildTimer.now());
            startedAt = undefined;
          }
          // A failed build wrote nothing worth uploading.
          if (result.errors.length > 0 || outDir === undefined) {
            return;
          }
          // `write: false`: esbuild hands the files to the caller, who writes them later (tsup ALWAYS does
          // this), so they are not on disk when this hook runs. Say so instead of doing nothing silently.
          if (build.initialOptions.write === false) {
            if (resolved.enabled) {
              say(
                'esbuild runs with `write: false` (tsup always does), so the output is not on disk when the plugin runs and nothing was uploaded. Run the bugsee-cli post-build step instead (`bugsee-cli sourcemaps inject <outDir>` then `bugsee-cli debug-files upload <outDir> --type sourcemaps`, e.g. from tsup `onSuccess`); see docs/source-maps-usage.md section 2.',
              );
            }
            return;
          }
          // esbuild states no mode: only NODE_ENV=development marks a dev build.
          if (skipDevelopment(resolved.nodeEnv !== 'development', 'esbuild') || !resolved.enabled) {
            return;
          }
          // A problem that means this build's JavaScript is NOT being symbolicated: the misconfiguration
          // `failOnError` exists to stop (else one notice). Judged on THIS build's outputs only.
          const problem = (message: string): void => {
            if (resolved.failOnError) {
              throw new Error(message);
            }
            say(message);
          };
          if (result.metafile === undefined) {
            // The plugin asks for it, but another plugin (or esbuild itself) may have turned it off.
            problem(
              `esbuild build into ${outDir} returned no metafile (did another plugin set metafile: false?), so the build's own files are unknown and nothing was uploaded.`,
            );
            return;
          }
          const files = esbuildOwnFiles(result, esbuildBase(build.initialOptions));
          // Maps the plugin forced on that nothing will upload: removed, never left in the output. The real cause
          // the caller reports must not be replaced by a failed removal.
          const dropForced = async (maps: string[]): Promise<void> => {
            if (forcedMaps && maps.length > 0) {
              await discardForcedMaps({
                outDir,
                files: { maps },
                uploaded: false,
                deleteMaps: resolved.deleteMaps,
                dryRun: resolved.dryRun,
                failOnError: resolved.failOnError,
                notice: say,
                ...(resolved.onError !== undefined ? { onError: resolved.onError } : {}),
              }).catch((error: unknown) => containRemovalFailure(error, resolved.onError));
            }
          };
          if (files.scripts.length === 0) {
            // Never uploadable, and the plugin is why they exist (stylesheet-only builds, `outExtension` bundles).
            await dropForced([...files.strayMaps, ...files.stylesheetMaps]);
            if (files.strayMaps.length > 0) {
              problem(
                `esbuild build into ${outDir} emitted maps for outputs that are not .js, .mjs or .cjs (outExtension?), which bugsee-cli cannot stamp, so nothing was uploaded.`,
              );
            }
            return; // otherwise a stylesheet-only build: nothing to symbolicate
          }
          if (files.maps.length === 0) {
            await dropForced([...files.strayMaps, ...files.stylesheetMaps]);
            problem(
              `esbuild build into ${outDir} emitted no .map files, so there is nothing to upload (sourcemap: 'inline' or false?). Use sourcemap: 'external' or 'linked'.`,
            );
            return;
          }
          // Forced maps nothing can upload (their bundle is not a script the CLI stamps) are removed after the run,
          // whatever its outcome, by the forced-maps cleanup (which also says so): handed over as `strayMaps`.
          const { strayMaps, ...ownFiles } = files;
          const own = forcedMaps && strayMaps.length > 0 ? { ...ownFiles, strayMaps } : ownFiles;
          // `artifact_size` sums every output esbuild reports (css, assets too), not only the scripts above.
          const base = esbuildBase(build.initialOptions);
          const artifactFiles = Object.keys(result.metafile.outputs).map((file) =>
            resolve(base, file),
          );
          await runPluginUpload(forOutput(outDir), outDir, {
            bundler: { buildSystem: { name: 'esbuild', version: build.esbuild?.version } },
            files: own,
            ...(forcedMaps ? { forcedMaps: true } : {}),
            artifactFiles,
            timer: esbuildTimer,
          });
        });
      },
    },
    rspack(compiler: WebpackCompilerLike) {
      const DefinePlugin = compiler.rspack?.DefinePlugin;
      const taken = pluginDefinitions(compiler);
      const { identityDefines } = identityFromRoot(
        compiler.context,
        webpackFixedIdentity(DefinePlugin, taken),
        taken,
      );
      injectDefines(compiler, DefinePlugin, identityDefines, taken);
      // Stamp inside the compilation (as webpack does); a failure falls back to the post-emit inject below,
      // which keeps the SRI guard that refuses a build whose integrity hashes the stamp would invalidate.
      // A development build that is not uploaded (`afterEmit` skips it) is not stamped either: rspack
      // serve/watch would otherwise spawn the CLI on every rebuild for bundles nothing uses.
      const timings = tapCompileTimings(compiler);
      const preStamped = tapProcessAssetsStamp(
        compiler,
        isUnuploadedDevelopment(compiler),
        timings.timer,
      );
      // End of the build (#184): upload after emit, as webpack does.
      // Rspack's production default is `devtool: false`: no maps are emitted and the upload silently finds
      // nothing. Said once, like esbuild's `sourcemap: false`.
      // Judged on the RESOLVED default: an unset `devtool` is `eval` in development (the dev-skip notice covers
      // that build) and false otherwise.
      if (resolved.enabled && !compiler.options.devtool && !isUnuploadedDevelopment(compiler)) {
        say(
          'Rspack `devtool` is off, so no source maps are emitted and there is nothing to upload. Set `devtool: "source-map"` for builds you want symbolicated (ignore this if you emit maps another way).',
        );
      }
      compiler.hooks.afterEmit.tapPromise(name, async (compilation?: AssetNamesLike) => {
        const dir = compiler.options.output?.path;
        // `rspackVersion`, not `version`: Rspack's `version` is the webpack release it mirrors.
        const bundler = webpackBuild(compiler.options.mode, {
          name: 'rspack',
          version: compiler.rspack?.rspackVersion,
        });
        // Only `development` is skipped: `mode: 'none'` is a legitimate release setting (own minification).
        if (
          typeof dir === 'string' &&
          dir !== '' &&
          !skipDevelopment(compiler.options.mode !== 'development', 'Rspack')
        ) {
          const stamp = preStamped();
          if (stamp.abandoned !== true) {
            await runPluginUpload(forOutput(dir), dir, {
              bundler,
              timer: timings.finishEmit(),
              ...ownFilesOf(compilation),
              ...stamp,
              ...(stamp.preStamped ? finalStampNames(compilation) : {}),
            });
          }
        }
      });
    },
    webpack(compiler: WebpackCompilerLike) {
      const DefinePlugin = compiler.webpack?.DefinePlugin;
      const taken = pluginDefinitions(compiler);
      const { identityDefines } = identityFromRoot(
        compiler.context,
        webpackFixedIdentity(DefinePlugin, taken),
        taken,
      );
      injectDefines(compiler, DefinePlugin, identityDefines, taken);
      // THE SRI FIX on webpack 5: stamp inside the compilation (see tapProcessAssetsStamp), in every mode.
      // Unlike Rspack, webpack's `afterEmit` upload has no development gate (and `resolve.ts` documents that
      // webpack is not gated), so skipping the stamp in development would not avoid the CLI: it would only
      // move it to `afterEmit` (inject on disk, then upload) and lose the SRI protection there.
      const timings = tapCompileTimings(compiler);
      const preStamped = tapProcessAssetsStamp(compiler, false, timings.timer);

      compiler.hooks.afterEmit.tapPromise(name, async (compilation?: AssetNamesLike) => {
        const dir = compiler.options.output?.path;
        if (typeof dir === 'string' && dir !== '') {
          const stamp = preStamped();
          if (stamp.abandoned !== true) {
            await runPluginUpload(forOutput(dir), dir, {
              // `@bugsee/webpack-plugin` may be loaded into Rspack: its `webpack` is then Rspack's mirror of webpack.
              bundler: webpackBuild(
                compiler.options.mode,
                compiler.rspack !== undefined
                  ? { name: 'rspack', version: compiler.rspack.rspackVersion }
                  : { name: 'webpack', version: compiler.webpack?.version },
              ),
              timer: timings.finishEmit(),
              ...ownFilesOf(compilation),
              ...stamp,
              ...(stamp.preStamped ? finalStampNames(compilation) : {}),
            });
          }
        }
      });
    },
  };
};

export const bugseeUnplugin: UnpluginInstance<BugseePluginOptions | undefined> =
  createUnplugin(bugseeUnpluginFactory);

// Convenience per-bundler factories over the same core. `@bugsee/vite-plugin` / `@bugsee/webpack-plugin`
// ship the two most common ones as their own packages; these cover plain esbuild builds (the esbuild JS API,
// any tool that accepts esbuild plugins and lets esbuild write the files; NOT tsup, which sets
// `write: false`), Rollup, and Rspack. Angular's builder does NOT accept esbuild
// plugins, and Bun/tsc/swc have no usable hook: those use the standalone `bugsee-cli` post-build step
// (`sourcemaps inject` then `debug-files upload`) instead.
export const bugseeRollupPlugin = bugseeUnplugin.rollup;
export const bugseeEsbuildPlugin = bugseeUnplugin.esbuild;
export const bugseeRspackPlugin = bugseeUnplugin.rspack;
