// The Turbopack side of `withBugsee`. Turbopack has no plugin API, so the upload runs from Next's own
// `compiler.runAfterProductionCompile` hook: after the bundler finished writing `.next` and before Next generates
// the static pages. Everything the hook needs is on disk by then, so this stamps the debug-IDs into the written
// bundles (the real `bugsee-cli sourcemaps inject`, with the same verify-and-restore the post-emit path has),
// uploads the maps and deletes them per policy.
//
// What it cannot do is stamp a build that pins Subresource Integrity (`experimental.sri`): Turbopack writes the
// hashes BEFORE this hook runs (measured, Next 16.4.6: appending a byte to a chunk in the hook makes every
// `integrity` the page carries wrong), so stamping afterwards would ship a page whose scripts the browser
// refuses to run. That build is left exactly as Next wrote it, and the notice says why.
import { join, resolve } from 'node:path';
import {
  BuildTimer,
  type PluginRunResult,
  type ResolvedPluginOptions,
  runPluginUpload,
  SizeCheckError,
} from '@bugsee/bundler-plugin-core';
import { type BuildFiles, collectBuildFiles } from './build-files';
import type { BugseeNextContext } from './context';
import { isFile, SRI_MANIFEST, TURBOPACK_SRI_NOTICE } from './sri';
import { removeFile, UNSYMBOLICATED_NOTICE } from './webpack-plugin';

/** What Next hands `compiler.runAfterProductionCompile`. */
export interface PostBuildMetadata {
  projectDir: string;
  distDir: string;
}

/** A timer holding the phases `base` holds NOW (the compile), for one run to add its own to. */
function forkTimer(base: BuildTimer): BuildTimer {
  const fork = new BuildTimer();
  for (const task of base.tasks()) {
    fork.record(task.path, task.category, task.startMs, task.endMs, task.upload);
  }
  return fork;
}

/** Seams for tests. */
export interface PostBuildDeps {
  /** The build's phases so far (the compile, measured by the hook): registered with the build. */
  timer?: BuildTimer;
  upload?: typeof runPluginUpload;
  collect?: (dir: string) => Promise<BuildFiles>;
  exists?: (path: string) => Promise<boolean>;
  remove?: (path: string) => Promise<boolean | undefined>;
}

/** Stamp, upload and delete for a finished Turbopack build. Skips (and says why) when it cannot be done safely. */
export async function runPostBuild(
  context: BugseeNextContext,
  metadata: PostBuildMetadata,
  deps: PostBuildDeps = {},
): Promise<void> {
  const { resolved } = context;
  if (!resolved.enabled) {
    return;
  }
  // Next rethrows whatever this hook throws and fails the build, so a telemetry step must not throw (an unreadable
  // bundle, a full disk): it is reported, and only `failOnError` (or a size-check FAIL, which is meant to fail the build) lets it stop the build.
  try {
    await postBuild(context, metadata, deps);
  } catch (error) {
    // A size-check FAIL is the one verdict meant to fail the build, whatever `failOnError` says.
    if (resolved.failOnError || error instanceof SizeCheckError) {
      throw error;
    }
    (
      resolved.onError ??
      ((e: unknown) => console.warn(`[bugsee] source-map upload skipped: ${String(e)}`))
    )(error);
  }
}

async function postBuild(
  context: BugseeNextContext,
  metadata: PostBuildMetadata,
  deps: PostBuildDeps,
): Promise<void> {
  const { resolved } = context;
  const upload = deps.upload ?? runPluginUpload;
  const collect = deps.collect ?? collectBuildFiles;
  const exists = deps.exists ?? isFile;
  const distDir = resolve(metadata.projectDir, metadata.distDir);

  if (context.sri === true || (await exists(join(distDir, SRI_MANIFEST)))) {
    context.say(TURBOPACK_SRI_NOTICE);
    return;
  }

  const client = await collect(join(distDir, 'static'));
  // The browser maps Bugsee itself turned on are public in `.next/static`: whatever is still there once the run is
  // over (an upload that failed or threw, a map that was never keyed so was kept) must not stay. Maps a confirmed
  // upload already deleted are simply gone. Not on a dry run, and not with `deleteMaps: false` (an explicit "keep").
  const sweeps = context.forcedMaps === true && !resolved.dryRun && resolved.deleteMaps !== false;
  const discardForced = async (): Promise<number> => {
    if (!sweeps) {
      return 0;
    }
    const remove = deps.remove ?? removeFile;
    let present = 0;
    for (const map of [...client.maps, ...client.stylesheetMaps, ...(client.strayMaps ?? [])]) {
      try {
        // (a remover that does not say counts as having removed it; only `false` is "already gone")
        // Only script maps count: a stylesheet map carries no stack traces, so removing one is no reason to warn.
        if ((await remove(map)) !== false && !map.endsWith('.css.map')) {
          present += 1;
        }
      } catch (error) {
        (
          resolved.onError ??
          ((e: unknown) =>
            console.warn(
              `[bugsee] could not remove the browser source maps Bugsee turned on: ${String(e)}`,
            ))
        )(error);
      }
    }
    return present;
  };
  // Whether the browser maps reached Bugsee (or the run got as far as judging the build, a size-check verdict): the
  // maps removed in the cleanup below are then no loss. Otherwise the build ships unsymbolicated, and it is said.
  let browserUploaded = false;
  // The same cleanup covers a failing server collect, the client upload and the server run.
  try {
    const server = context.serverSourceMaps ? await collect(join(distDir, 'server')) : undefined;
    // Only when maps were EXPECTED: an app that turned them off (or a dry run, which never forces them on) chose that.
    if (client.scripts.length === 0 && context.browserMaps !== false) {
      context.say(
        'the browser build emitted no source maps, so nothing was uploaded for it. Set `productionBrowserSourceMaps: true` (withBugsee does this unless you set it to false).',
      );
    }

    const sharedClient = client.shared?.length ?? 0;
    const sharedServer = server?.shared?.length ?? 0;
    // Removed only if the sweep runs AND it will reach the map (a shared map whose head was unreadable is kept).
    const strays = new Set(client.strayMaps);
    const sharedClientSwept = (client.sharedMaps ?? []).every((map) => strays.has(map));
    if (sharedClient + sharedServer > 0) {
      // What happens to a shared map is the sweep's own condition (`sweeps`), and only the browser output is swept.
      const fate = [
        ...(sharedClient > 0
          ? [
              sweeps && sharedClientSwept
                ? 'the one in `.next/static` is removed with the other browser maps Bugsee turned on'
                : "the one in `.next/static` is publicly served (it holds Turbopack's runtime source, not yours)",
            ]
          : []),
        ...(sharedServer > 0
          ? ['the one in `.next/server` stays there (server maps are not served)']
          : []),
      ].join('; ');
      context.say(
        `${sharedClient + sharedServer} bundle(s) share one source map with another bundle (Next 15's Turbopack does this for its runtime chunks), so they were left unstamped: a map carries one debug-ID. A shared map is never uploaded (no single bundle to key it to); ${fate}.`,
      );
    }

    // Turbopack has no version of its own: it ships inside Next, so the Next version names it.
    const bundler = {
      isProduction: true,
      configuration: 'production',
      buildSystem: { name: 'turbopack', version: context.nextVersion, via: 'next' },
    };
    const runFor = async (
      dir: string,
      files: BuildFiles,
      options: Partial<ResolvedPluginOptions>,
      artifactDir?: string,
    ): Promise<PluginRunResult | undefined> => {
      if (files.scripts.length === 0) {
        return undefined;
      }
      return upload({ ...resolved, ...options }, dir, {
        bundler,
        files,
        ...(artifactDir !== undefined ? { artifactDir } : {}),
        // A timer of its own per run, seeded with the build's phases: the runs share the compile but not each
        // other's upload (a server run that registers in the browser's stead must not carry the browser's upload).
        ...(deps.timer !== undefined ? { timer: forkTimer(deps.timer) } : {}),
        ...(artifactDir !== undefined ? { artifactDir } : {}),
      });
    };
    // Browser first (it registers the build once); the server and edge output follows its own deletion policy.
    // A size-check FAIL comes from the browser run AFTER it registered; the server output must still be stamped,
    // uploaded and cleaned up (as on webpack, where its compilation is independent), so the verdict is held and
    // rethrown once the server run is done.
    let sizeFailure: SizeCheckError | undefined;
    let browser: PluginRunResult | undefined;
    try {
      browser = await runFor(join(distDir, 'static'), client, {});
      browserUploaded = browser?.uploaded === true;
    } catch (error) {
      // core says on the error whether the maps made it before it failed (a size-check verdict, a registration error)
      browserUploaded = (error as { uploaded?: boolean } | null)?.uploaded === true;
      if (!(error instanceof SizeCheckError)) {
        throw error;
      }
      sizeFailure = error;
      // Whether the build got registered travels on the verdict: the server run registers it instead when it did not.
      browser = { build: { registered: error.registered } } as PluginRunResult;
    }
    try {
      if (server !== undefined) {
        await runFor(
          join(distDir, 'server'),
          server,
          {
            deleteMaps: context.deleteServerMaps,
            // The build is registered once. When the browser run did not register it (it had nothing to upload because
            // the app turned browser maps off, or its registration failed without `failOnError`), the server run
            // registers it instead, so the build record is not lost.
            ...(browser?.build?.registered === true ? { registerBuild: false } : {}),
            // The verdict already stands (held above); the server run must not look it up and judge it again.
            ...(sizeFailure !== undefined ? { sizeCheck: { enabled: false } } : {}),
          },
          // `artifact_size` is the browser output (`.next/static`) whichever run registers; never the server's bytes.
          join(distDir, 'static'),
        );
      }
    } catch (error) {
      // The verdict wins over an ordinary failure of the server run (which `runPostBuild` would contain, losing
      // the verdict), but that failure is still reported.
      if (sizeFailure === undefined) {
        throw error;
      }
      try {
        (
          resolved.onError ??
          ((e: unknown) => console.warn(`[bugsee] source-map upload skipped: ${String(e)}`))
        )(error);
      } catch {
        // a broken reporter must not replace the verdict that is about to be rethrown
      }
    }
    if (sizeFailure !== undefined) {
      throw sizeFailure;
    }
  } finally {
    const removed = await discardForced();
    // (a build with no browser scripts has said so already: no "not uploaded" warning on top)
    if (removed > 0 && !browserUploaded && client.scripts.length > 0) {
      context.say(UNSYMBOLICATED_NOTICE('browser'));
    }
  }
}
