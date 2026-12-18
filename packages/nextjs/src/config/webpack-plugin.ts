// The webpack side of `withBugsee` (`next build --webpack`, and the default for Next <= 15). One plugin instance per
// Next compilation (client, server, edge), each doing two things for ITS OWN assets only:
//
//   1. stamp the debug-IDs inside the compilation, before anything hashes the output (Subresource Integrity), and
//   2. after emit, upload the maps of exactly the files this compilation wrote, then delete them per policy.
//
// It deliberately does not reuse the generic webpack plugin of `@bugsee/webpack-plugin`: measured against a real
// `next build`, that plugin assumes one compilation per output directory. Next's server compilation emits to
// `.next/server/chunks` with asset names like `../app/page.js` (outside its own output path), so the generic
// plugin neither stamped them (an asset name may not escape the staging directory) nor found their maps, and its
// directory-wide upload of `.next` swept up the server compilation's half-written files.
import { stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  type AssetStore,
  BuildTimer,
  cutAtQuery,
  type PluginRunResult,
  type ResolvedPluginOptions,
  runPluginUpload,
  stampAssets,
} from '@bugsee/bundler-plugin-core';
import { type BuildFiles, partitionBuildFiles, readTail } from './build-files';
import type { BugseeNextContext } from './context';
import { FALLBACK_SRI_NOTICE, sriManifestNear } from './sri';
import { markRegistered } from './webpack-registration';

/**
 * The warning for browser maps Bugsee turned on and then had to remove because they never reached Bugsee: the build
 * ships without them (they were public), so its browser stack traces cannot be symbolicated.
 */
export const UNSYMBOLICATED_NOTICE = (kind: string): string =>
  `the ${kind} source maps were not uploaded and have been removed (Bugsee turned them on only to upload them); stack traces for this build won't be symbolicated.`;

/** Which of Next's three webpack compilations a plugin instance serves. */
export type NextCompilationKind = 'client' | 'server' | 'edge';

/** The slice of a webpack compilation the stamp and the file list read and write. */
interface CompilationLike {
  hooks: {
    processAssets: {
      tapPromise: (options: { name: string; stage: number }, fn: () => Promise<void>) => void;
    };
  };
  getAssets(): ReadonlyArray<{ name: string }>;
  getAsset(name: string):
    | {
        source: { buffer(): Buffer };
        /** `related.sourceMap` is how SourceMapDevToolPlugin records which asset is a bundle's map. */
        info?: { related?: { sourceMap?: string | string[] | null } };
      }
    | undefined;
  updateAsset(name: string, source: unknown): void;
}

/** What `afterCompile` hands over: enough to tell a child compiler's compilation from the build's own. */
interface ChildCompilationLike {
  compiler?: { isChild?: () => boolean };
}

/** The slice of a webpack compiler this taps. Read from the compiler, never imported (see core's plugin.ts). */
export interface CompilerLike {
  options: { output?: { path?: string } };
  hooks: {
    thisCompilation: { tap: (name: string, fn: (compilation: CompilationLike) => void) => void };
    /** Where the compile is timed (timings.ts); a compiler without them is simply not timed. */
    compile?: { tap: (name: string, fn: () => void) => void };
    afterCompile?: {
      tap: (name: string, fn: (compilation?: ChildCompilationLike) => void) => void;
    };
    afterEmit: {
      tapPromise: (name: string, fn: (compilation: CompilationLike) => Promise<void>) => void;
    };
  };
  webpack?: WebpackApi;
  rspack?: WebpackApi;
}

interface WebpackApi {
  /** webpack's own release (`compiler.webpack.version`). */
  version?: string;
  /** Rspack's own release; its `version` is the webpack it mirrors. */
  rspackVersion?: string;
  Compilation?: { PROCESS_ASSETS_STAGE_DEV_TOOLING?: number };
  sources?: { RawSource?: new (content: string) => unknown };
}

/** Seams for tests. */
export interface WebpackPluginDeps {
  stamp?: typeof stampAssets;
  upload?: typeof runPluginUpload;
  /** Whether a path exists on disk (default `fs.stat`). */
  exists?: (path: string) => Promise<boolean>;
  /** Whether Next's integrity manifest sits next to this output (default: looks on disk). */
  hasSriManifest?: (outDir: string) => Promise<boolean>;
  /** The end of a file as text (default: reads the last 16 KiB). */
  tail?: (path: string) => Promise<string>;
  /** Delete a file (default `fs.unlink`; a file that is already gone is fine). */
  remove?: (path: string) => Promise<boolean | undefined>;
  /** Leave the "this build was registered" marker in a build's `distDir` (default: writes the file). */
  markRegistered?: (distDir: string, nonce?: string) => Promise<void>;
}

const PLUGIN = 'bugsee-next';
/** The debug-ID comment `bugsee-cli sourcemaps inject` appends to a stamped bundle. */
const DEBUG_ID = /\/\/# debugId=[0-9a-f-]{36}/;
/** A script asset, query and upper-case extension included (what the core's own plugin counts). */
const SCRIPT_ASSET = /\.[cm]?js(\?|$)/i;

/** What the in-build stamp of one compilation established. */
interface InBuildStamp {
  preStamped: boolean;
  /** The bundles it stamped and their maps, by real asset name, for the on-disk re-check. */
  /** How many stamped bundles have a map: what must still carry its debug-ID on disk. */
  stampedWithMaps?: number;
  /** Why the in-build stamp failed, reported once the build knows what happens next (fallback or not). */
  failure?: unknown;
  /** The stamp was refused in a way that makes stamping after emit unsafe too. */
  abandoned?: boolean;
}
/** Stands in for each leading `../` of an asset name inside the staging directory. */
const UP = '__bugsee_up__';

/** Delete a file; one that is already gone is not an error. Whether it was there (`false`: it was already gone). */
export async function removeFile(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return false;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    // Only "not there" means absent: an EIO / EACCES is a failure to look, which must not read as "no maps".
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    throw error;
  }
}

/**
 * An asset name without its `?query`: webpack drops `?...` when it writes a file and keeps `#` (measured on real
 * builds by the core's own asset store, which this follows).
 */
const withoutQuery = cutAtQuery;

/** Strict, BOM-preserving UTF-8: a lenient decode would silently corrupt an asset. */
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of an asset's bytes, or a refusal: bytes that are not valid UTF-8 never become a source. */
function asText(name: string, content: Buffer): string {
  try {
    return utf8.decode(content);
  } catch {
    throw new Error(`${name} is not valid UTF-8, so it cannot be stamped as a text source`);
  }
}

/** A compilation's asset table as the core's {@link AssetStore}, plus the way back to real asset names. */
export interface NextAssetStore extends AssetStore {
  /** The real asset name behind a name this store presented. */
  real(name: string): string;
}

/**
 * A compilation's assets as an {@link AssetStore}. Names are presented query-free, and a name that starts with
 * `../` (Next's server output sits one level above the compilation's output path) is staged under a stand-in
 * directory, consistently for a bundle and its map, so their relative layout survives and nothing can escape the
 * staging directory. Two assets that would collide once cleaned keep their real names.
 */
export function nextAssetStore(
  compilation: CompilationLike,
  RawSource: new (content: string) => unknown,
): NextAssetStore {
  const up = (name: string): string =>
    name.replace(/^(?:\.\.\/)+/, (dots) => `${UP}/`.repeat(dots.length / 3));
  const actual = new Map<string, string>();
  const refresh = (): void => {
    actual.clear();
    const names = compilation.getAssets().map((asset) => asset.name);
    const counts = new Map<string, number>();
    for (const name of names) {
      counts.set(up(withoutQuery(name)), (counts.get(up(withoutQuery(name))) ?? 0) + 1);
    }
    for (const name of names) {
      const clean = up(withoutQuery(name));
      actual.set(counts.get(clean) === 1 ? clean : up(name), name);
    }
  };
  const real = (name: string): string => actual.get(name) ?? name;
  return {
    names: () => {
      refresh();
      return [...actual.keys()];
    },
    read: (name) => compilation.getAsset(real(name))?.source.buffer() ?? Buffer.alloc(0),
    // A STRING source on purpose: the stamp runs before webpack's RealContentHashPlugin renames `[contenthash]`
    // chunks, and that plugin rewrites the hashed names inside string sources only. A Buffer would keep the
    // pre-rename chunk URLs (measured on real Next builds: every lazy chunk 404s, ChunkLoadError).
    // Asked by the stamp for every asset BEFORE anything is written, so a bad asset refuses the whole stamp
    // instead of leaving half of it applied.
    check: (name, content) => void asText(name, content),
    update: (name, content) =>
      compilation.updateAsset(real(name), new RawSource(asText(name, content))),
    mapOf: (name) => {
      const related = compilation.getAsset(real(name))?.info?.related?.sourceMap;
      const map = Array.isArray(related) ? related[0] : related;
      return map === undefined || map === null ? undefined : up(withoutQuery(map));
    },
    real,
  };
}

/**
 * The emitted scripts paired with their maps: a map named `<script>.map` beside it, or the one the compilation
 * recorded for the script (`info.related.sourceMap`, which SourceMapDevToolPlugin sets and which may name a map
 * elsewhere) when that map was emitted.
 */
export function pairRecorded(
  compilation: CompilationLike,
  outDir: string,
  emitted: readonly string[],
): BuildFiles {
  const base = partitionBuildFiles(emitted);
  const present = new Set(emitted);
  const scripts = new Set(base.scripts);
  const maps = new Set(base.maps);
  const pairs: Record<string, string> = Object.fromEntries(
    base.scripts.map((s) => [s, `${s}.map`]),
  );
  for (const { name } of compilation.getAssets()) {
    const script = resolve(outDir, withoutQuery(name));
    if (!SCRIPT_ASSET.test(name) || !present.has(script)) {
      continue;
    }
    const related = compilation.getAsset(name)?.info?.related?.sourceMap;
    const recorded = Array.isArray(related) ? related[0] : related;
    const map =
      recorded === undefined || recorded === null
        ? undefined
        : resolve(outDir, withoutQuery(recorded));
    if (map !== undefined && present.has(map)) {
      scripts.add(script);
      maps.add(map);
      pairs[script] = map;
    }
  }
  return { ...base, scripts: [...scripts].sort(), maps: [...maps].sort(), pairs };
}

/**
 * The build's `distDir`, from a compilation's output path: Next's browser compilation writes into `distDir` itself, the
 * server and edge ones into `<distDir>/server` or a directory below it (`server/chunks`, measured).
 */
export function distDirOf(kind: NextCompilationKind, outDir: string): string {
  if (kind === 'client') {
    return outDir;
  }
  let dir = outDir;
  for (let parent = dirname(dir); parent !== dir; dir = parent, parent = dirname(dir)) {
    if (basename(dir) === 'server') {
      return parent;
    }
  }
  return dirname(outDir);
}

/** The webpack plugin for one Next compilation. */
export function createNextWebpackPlugin(
  context: BugseeNextContext,
  kind: NextCompilationKind,
  deps: WebpackPluginDeps = {},
): { apply(compiler: CompilerLike): void } {
  const stamp = deps.stamp ?? stampAssets;
  const upload = deps.upload ?? runPluginUpload;
  const exists = deps.exists ?? fileExists;
  const hasSriManifest = deps.hasSriManifest ?? ((dir: string) => sriManifestNear(dir));
  const remove = deps.remove ?? removeFile;
  const tail = deps.tail ?? readTail;
  const mark = deps.markRegistered ?? markRegistered;
  const { resolved } = context;
  // Only the browser compilation registers the build (once per `next build`), and only it follows the client
  // deletion policy: `.next/static` is public, `.next/server` is not.
  const forKind: ResolvedPluginOptions = {
    ...resolved,
    deleteMaps: kind === 'client' ? resolved.deleteMaps : context.deleteServerMaps,
    // Once per `next build`: the browser compilation. With no browser maps the registration is deferred to Next's
    // post-build hook (webpack-registration.ts), which runs once `.next/static` is complete and so can measure it
    // (`artifact_size`, the size check). Only a Next with no such hook has the server compilation register itself.
    registerBuild:
      kind === 'client' ||
      (kind === 'server' && context.browserMaps === false && context.noRegistrationMarker === true)
        ? resolved.registerBuild
        : false,
  };

  return {
    apply(compiler) {
      if (!resolved.enabled || (kind !== 'client' && !context.serverSourceMaps)) {
        return;
      }
      // Timings (timings.ts): compile -> afterCompile is this compilation's whole build-and-seal (`bundle`; no
      // hook splits minification out) and afterCompile -> afterEmit is the write (`emit`). Next builds the client
      // compilation last (server and edge before it), and only the one that registers the build reports: its own.
      const timer = new BuildTimer();
      let compileStartedAt: number | undefined;
      let emitStartedAt: number | undefined;
      compiler.hooks.compile?.tap(PLUGIN, () => {
        timer.reset();
        compileStartedAt = timer.now();
        emitStartedAt = undefined;
      });
      compiler.hooks.afterCompile?.tap(PLUGIN, (compilation) => {
        // A child compiler inherits this tap (webpack's createChildCompiler skips `compile`, not `afterCompile`).
        if (compilation?.compiler?.isChild?.() === true) {
          return;
        }
        emitStartedAt = timer.now();
        if (compileStartedAt !== undefined) {
          timer.record(`next:${kind}:compile`, 'bundle', compileStartedAt, emitStartedAt);
        }
      });
      const api = compiler.webpack ?? compiler.rspack;
      const stage = api?.Compilation?.PROCESS_ASSETS_STAGE_DEV_TOOLING;
      const RawSource = api?.sources?.RawSource;
      // Reset per compilation: in watch mode a stamp from the previous build cannot vouch for this one.
      let state: InBuildStamp = { preStamped: false };
      if (stage !== undefined && RawSource !== undefined) {
        compiler.hooks.thisCompilation.tap(PLUGIN, (compilation) => {
          state = { preStamped: false };
          // One stage past the source-map plugin (500): the final bytes, before the SRI plugin hashes them.
          compilation.hooks.processAssets.tapPromise(
            { name: PLUGIN, stage: stage + 1 },
            async () => {
              const store = nextAssetStore(compilation, RawSource);
              const endStamp = timer.begin('bugsee:stamp', 'bugsee');
              try {
                const { maps, bundles } = await stamp(store, { dryRun: resolved.dryRun });
                const scripts = compilation
                  .getAssets()
                  .filter(({ name }) => SCRIPT_ASSET.test(name));
                if (bundles === 0 && scripts.length > 0) {
                  // Never claim a stamp that staged nothing while the build emitted scripts.
                  context.say(
                    `no debug-ID could be stamped inside the ${kind} build (none of its ${scripts.length} script asset(s), e.g. ${scripts[0]?.name}, matched), so stamping after emit instead.`,
                  );
                  return;
                }
                state = { preStamped: true, stampedWithMaps: Object.keys(maps).length };
              } catch (error) {
                if (resolved.failOnError) {
                  throw error;
                }
                // A map that cannot be stamped with its bundle (outside the output): stamping after emit would
                // half-stamp the build, so nothing is stamped or uploaded for it.
                const abandoned =
                  (error as { unreachableMap?: boolean } | null)?.unreachableMap === true;
                if (abandoned) {
                  (
                    resolved.onError ??
                    ((e: unknown) =>
                      console.warn(
                        `[bugsee] debug-IDs were NOT stamped, and stamping after emit would half-stamp this build: ${String(e)}`,
                      ))
                  )(error);
                }
                // Said at the end of the build, once it is known whether stamping after emit follows.
                state = {
                  preStamped: false,
                  ...(abandoned ? { abandoned: true } : { failure: error }),
                };
              } finally {
                endStamp();
              }
            },
          );
        });
      }

      compiler.hooks.afterEmit.tapPromise(PLUGIN, async (compilation) => {
        const outDir = compiler.options.output?.path;
        if (typeof outDir !== 'string' || outDir === '') {
          return;
        }
        if (emitStartedAt !== undefined) {
          timer.record(`next:${kind}:emit`, 'emit', emitStartedAt, timer.now());
          emitStartedAt = undefined;
        }
        const emitted: string[] = [];
        for (const { name } of compilation.getAssets()) {
          // The file on disk has no `?query` (webpack drops it when it writes the file).
          const path = resolve(outDir, withoutQuery(name));
          try {
            if (await exists(path)) {
              emitted.push(path);
            }
          } catch (error) {
            if (resolved.failOnError) {
              throw error;
            }
            (
              resolved.onError ??
              ((e: unknown) =>
                console.warn(`[bugsee] could not look for an emitted asset: ${String(e)}`))
            )(error);
          }
        }
        const files: BuildFiles = pairRecorded(compilation, outDir, emitted);
        // No upload will follow: the browser maps Bugsee itself turned on (the app did not ask for them) must not
        // be left in `.next/static`, which is served publicly. Only this compilation's own files, only the ones
        // Bugsee forced; maps the app enabled stay.
        // Every removal is attempted, the failures are collected and reported afterwards (through `onError`, or a
        // console warning); only `failOnError` rethrows the first. A throwing `onError` aborts like the core's own
        // does. Not on a dry run, which deletes nothing (as the core's own upload never does).
        const wouldDiscard = kind === 'client' && context.forcedMaps === true;
        let swept = 0; // what the last sweep removed, kept even when it then throws under `failOnError`
        const discardForcedMaps = async (): Promise<{
          removed: boolean;
          failed: boolean;
          count: number;
        }> => {
          // Not on a dry run, and not with `deleteMaps: false` (an explicit "keep", as the core's own upload honours).
          if (!wouldDiscard || resolved.dryRun || resolved.deleteMaps === false) {
            return { removed: false, failed: false, count: 0 };
          }
          const failures: unknown[] = [];
          const owned = new Set([
            ...files.maps,
            ...files.stylesheetMaps,
            ...emitted.filter((path) => path.endsWith('.map')),
          ]);
          let present = 0;
          swept = 0;
          for (const map of owned) {
            try {
              // (a remover that does not say counts as having removed it; only `false` is "already gone")
              // Only script maps count: a stylesheet map carries no stack traces, so removing one is no reason to warn.
              if ((await remove(map)) !== false && !map.endsWith('.css.map')) {
                present += 1;
              }
            } catch (error) {
              failures.push(error);
            }
          }
          swept = present;
          if (failures.length > 0 && resolved.failOnError) {
            throw failures[0];
          }
          for (const error of failures) {
            (
              resolved.onError ??
              ((e: unknown) =>
                console.warn(
                  `[bugsee] could not remove the browser source maps Bugsee turned on: ${String(e)}`,
                ))
            )(error);
          }
          return { removed: failures.length === 0, failed: failures.length > 0, count: present };
        };
        if (state.abandoned === true) {
          const { count } = await discardForcedMaps();
          if (count > 0) {
            context.say(UNSYMBOLICATED_NOTICE(kind));
          }
          if (wouldDiscard && resolved.dryRun) {
            context.say(
              'dry run: nothing was deleted, so the browser source maps Bugsee turned on stay in `.next/static`, publicly served.',
            );
          } else if (wouldDiscard && resolved.deleteMaps === false) {
            context.say(
              '`deleteMaps: false` keeps the browser source maps Bugsee turned on in `.next/static`, publicly served.',
            );
          }
          return;
        }
        // The in-build stamp is SRI-safe (it runs before anything hashes). Its fallback, stamping the written
        // files, is not: it would invalidate the hashes Next already pinned, and the browser would refuse the
        // scripts (measured). Nothing is rewritten, so nothing is uploaded.
        if (!state.preStamped && (context.sri === true || (await hasSriManifest(outDir)))) {
          const { removed, failed } = await discardForcedMaps();
          context.say(
            FALLBACK_SRI_NOTICE(kind, removed, {
              dryRun: resolved.dryRun && wouldDiscard,
              retained: !resolved.dryRun && resolved.deleteMaps === false && wouldDiscard,
              removalFailed: failed,
            }),
          );
          // The REASON goes through onError / console.warn, never through the notice sink: `silent` mutes notices,
          // and a failure must not vanish with them. Nothing failed when nothing could be staged (no cause was
          // thrown), so that case is given one.
          const refusal =
            state.failure ??
            new Error(`none of the ${kind} build's script assets could be staged for stamping`);
          (
            resolved.onError ??
            ((e: unknown) =>
              console.warn(`[bugsee] in-build debug-ID stamping did not apply: ${String(e)}`))
          )(refusal);
          if (resolved.failOnError) {
            // Strict: a build that uploads no maps must not pass. Nothing was rewritten (SRI-protected output).
            throw refusal;
          }
          return;
        }
        if (state.failure !== undefined) {
          (
            resolved.onError ??
            ((e: unknown) =>
              console.warn(
                `[bugsee] in-build debug-ID stamping failed; falling back to stamping after emit: ${String(e)}`,
              ))
          )(state.failure);
        }
        if (files.scripts.length === 0) {
          // A later stage may have dropped the last client script and left its map: that map is still public and
          // nothing will upload it, so the forced ones go (same policy as above: not on a dry run, not when kept).
          await discardForcedMaps();
          if (state.preStamped && (state.stampedWithMaps ?? 0) > 0) {
            const lost = new Error(
              `${state.stampedWithMaps} bundle(s) stamped inside the ${kind} build have no map left on disk: something removed them after Bugsee stamped them`,
            );
            if (resolved.failOnError) {
              throw lost;
            }
            (resolved.onError ?? ((e: unknown) => console.warn(`[bugsee] ${String(e)}`)))(lost);
          }
          if (kind === 'client' && context.browserMaps !== false) {
            context.say(
              'the browser build emitted no source maps, so nothing was uploaded for it. Set `productionBrowserSourceMaps: true` (withBugsee does this unless you set it to false).',
            );
          }
          return;
        }
        // The in-build stamp ran BEFORE webpack renames `[contenthash]` assets, so the names it saw are not the names
        // on disk. What the on-disk re-check needs is the FINAL bundle names: the paired bundles that carry a
        // debug-ID now. A stamped bundle that lost its ID on the way is reported (below) instead of silently
        // dropped from the check.
        let onDisk: string[] | undefined;
        if (state.preStamped && state.stampedWithMaps !== undefined) {
          onDisk = [];
          // A file that cannot be read (a lock held by a scanner, EMFILE) is not "lost": it is reported and left out of
          // the count, and never fails the build unless `failOnError` asks.
          const unreadable: unknown[] = [];
          for (const script of files.scripts) {
            try {
              if (DEBUG_ID.test(await tail(script))) {
                onDisk.push(script);
              }
            } catch (error) {
              unreadable.push(error);
            }
          }
          if (unreadable.length > 0 && resolved.failOnError) {
            throw unreadable[0];
          }
          for (const error of unreadable) {
            (
              resolved.onError ??
              ((e: unknown) =>
                console.warn(
                  `[bugsee] could not read a stamped ${kind} bundle to check it: ${String(e)}`,
                ))
            )(error);
          }
          // A count, not an identity: the names the stamp saw are not the final (contenthash-renamed) ones, so a lost id
          // is detected per COUNT. (A later stage that ADDS a pair already carrying an id could offset one lost id.)
          const missing = state.stampedWithMaps - onDisk.length - unreadable.length;
          if (missing > 0) {
            const failure = new Error(
              `${missing} of the ${state.stampedWithMaps} bundle(s) stamped inside the ${kind} build do not carry their debug-ID on disk: something rewrote them after Bugsee stamped them`,
            );
            if (resolved.failOnError) {
              throw failure;
            }
            (resolved.onError ?? ((e: unknown) => console.warn(`[bugsee] ${String(e)}`)))(failure);
          }
        }
        // The maps Bugsee itself turned on are public in `.next/static`: when the upload is not confirmed (or
        // throws), they must not be left there. Not with `deleteMaps: false`, which is an explicit "keep them".
        const unconfirmed = wouldDiscard && resolved.deleteMaps !== false;
        let result: PluginRunResult | undefined;
        try {
          result = await upload(forKind, outDir, {
            bundler: {
              isProduction: true,
              configuration: 'production',
              buildSystem:
                compiler.rspack !== undefined
                  ? { name: 'rspack', version: compiler.rspack.rspackVersion }
                  : { name: 'webpack', version: compiler.webpack?.version },
            },
            preStamped: state.preStamped,
            ...(onDisk !== undefined
              ? {
                  stampedBundles: onDisk.map((script) => relative(outDir, script)),
                  stampedMaps: Object.fromEntries(
                    onDisk.map((script) => [
                      relative(outDir, script),
                      relative(outDir, files.pairs?.[script] ?? `${script}.map`),
                    ]),
                  ),
                }
              : {}),
            files,
            // `artifact_size` is the BROWSER output: what is served from `.next/static`. The client compilation also
            // writes manifests into `.next` and `.next/server`; those are not served, so not counted (the same set
            // Turbopack's walk of `.next/static` measures). The server compilation registers only as a fallback (no
            // browser maps) on a Next without the post-build hook, where `.next/static` is not complete yet: none is sent.
            artifactFiles:
              kind === 'client'
                ? emitted.filter((path) => {
                    const rel = relative(resolve(outDir, 'static'), path);
                    return (
                      rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
                    );
                  })
                : [],
            timer,
          });
          if (result?.build?.registered === true && context.noRegistrationMarker !== true) {
            await mark(distDirOf(kind, outDir), context.buildNonce);
          }
        } catch (error) {
          if (unconfirmed) {
            // the upload failure is the one to report
            await discardForcedMaps().catch((failure: unknown) => {
              // reported, never thrown over the upload failure (a throwing reporter included)
              try {
                (
                  resolved.onError ??
                  ((e: unknown) =>
                    console.warn(
                      `[bugsee] could not remove the browser source maps Bugsee turned on: ${String(e)}`,
                    ))
                )(failure);
              } catch {
                // the upload failure is the one to report
              }
            });
            // (core says on the error whether the maps made it before it failed: a size-check verdict, a registration error)
            const uploaded =
              result?.uploaded === true ||
              (error as { uploaded?: boolean } | null)?.uploaded === true;
            if (swept > 0 && !uploaded) {
              context.say(UNSYMBOLICATED_NOTICE(kind));
            }
          }
          throw error;
        }
        // Whatever is still on disk (an upload that failed, or a map that was never keyed and so was kept) goes;
        // maps a confirmed upload deleted are already gone (removal tolerates ENOENT).
        if (unconfirmed) {
          const { count } = await discardForcedMaps();
          // (after a CONFIRMED upload what is swept is mostly maps nothing could carry, e.g. Turbopack's shared runtime map:
          // no warning for those)
          if (result?.uploaded !== true && count > 0) {
            context.say(UNSYMBOLICATED_NOTICE(kind));
          }
        }
      });
    },
  };
}
