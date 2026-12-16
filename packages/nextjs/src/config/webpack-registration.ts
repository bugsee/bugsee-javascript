// One build record per `next build --webpack`, however the compilations end.
//
// Webpack decides statically which compilation registers (the browser one; with no browser maps, the server one only on
// a Next without this hook, else this hook registers). That is wrong whenever the chosen one ends WITHOUT registering: its registration failed with
// `failOnError: false`, it found no script/map pairs, or it gave up before uploading (an abandoned stamp, the SRI
// fallback). Turbopack decides at runtime instead (the server run registers whenever the browser run did not,
// post-build.ts), so the build was recorded exactly once there and zero times here.
//
// The compilations cannot see each other: Next runs server, edge, then client, and with `webpackBuildWorker` each
// in its own worker, so no in-memory flag is shared. A registration therefore leaves a marker in the build's
// `distDir` (cleared by Next at the start of every build), and Next's own `compiler.runAfterProductionCompile`
// hook, which runs in the main process once every compilation is over, registers the build when no marker is there.
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runPluginUpload, SizeCheckError } from '@bugsee/bundler-plugin-core';
import { collectScriptFiles } from './build-files';
import type { BugseeNextContext } from './context';

/** The file a compilation that registered the build leaves in `distDir`. */
export const REGISTERED_MARKER = 'bugsee-build-registered';

/** What Next hands `compiler.runAfterProductionCompile` (the same shape as post-build.ts's; not imported: a cycle). */
export interface RegistrationMetadata {
  projectDir: string;
  distDir: string;
}

/** Seams for tests. */
export interface WebpackRegistrationDeps {
  upload?: typeof runPluginUpload;
  collect?: typeof collectScriptFiles;
  /** Remove the marker; resolves whether one carrying this build's `nonce` was there. */
  consume?: (distDir: string, nonce: string) => Promise<boolean>;
  /** This `next build`'s identity, shared with every compilation (see {@link BUILD_NONCE_ENV}). */
  nonce?: string;
}

/**
 * The marker names the build that wrote it, not a time: `cleanDistDir: false` keeps `distDir` between builds, and a
 * build that died after compiling never reached the hook, so a marker can be a PREVIOUS build's and must not vouch
 * for this one (timestamps cannot tell them apart when the next build starts at once). The process that loads the
 * config first puts a fresh nonce in this variable; Next's build workers are started after that and inherit it.
 * One build per process (what `next build` is) is assumed: a long-lived process running several builds from one cached
 * object config would reuse the first one's nonce.
 */
export const BUILD_NONCE_ENV = 'BUGSEE_NEXT_BUILD_NONCE';

/** Record that this build was registered. Never throws: a missing marker costs a second registration, not the build. */
export async function markRegistered(distDir: string, nonce = ''): Promise<void> {
  try {
    await mkdir(distDir, { recursive: true });
    // Written beside and renamed over, not written in place: `cleanDistDir: false` may keep a read-only marker from an
    // earlier build, which an in-place write would fail on (the rename replaces it as long as the directory is writable;
    // Windows refuses a rename over a read-only file, where the worst case is one extra registration).
    const target = join(distDir, REGISTERED_MARKER);
    const staging = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(staging, nonce);
      await rename(staging, target);
    } catch (error) {
      await unlink(staging).catch(() => undefined);
      throw error;
    }
  } catch {
    // see above
  }
}

/** Remove the marker; true when it names THIS build. A marker that cannot be removed still counts (no second registration). */
async function consumeMarker(distDir: string, nonce: string): Promise<boolean> {
  const marker = join(distDir, REGISTERED_MARKER);
  try {
    const content = await readFile(marker, 'utf8');
    await unlink(marker).catch(() => undefined);
    return content === nonce;
  } catch {
    return false;
  }
}

/**
 * After a webpack build: register it unless one of the compilations already did. Registers over the server output
 * (the browser run having failed to), else over the browser output when the app has browser maps. That last step
 * goes one past Turbopack, which registers nothing when there is no server output and its browser run failed or
 * found no pairs: a build that exists is recorded. An app with no browser maps and no server output registers
 * nothing, as there. Contained like the post-build upload: only `failOnError` (or a size-check FAIL) lets it fail the build.
 */
export async function ensureWebpackBuildRegistered(
  context: BugseeNextContext,
  metadata: RegistrationMetadata,
  deps: WebpackRegistrationDeps = {},
): Promise<void> {
  const { resolved } = context;
  // Nothing registers a build whose registration is switched off: no marker either, so do not even look.
  if (!resolved.enabled || resolved.registerBuild === false) {
    return;
  }
  try {
    const distDir = resolve(metadata.projectDir, metadata.distDir);
    if (await (deps.consume ?? consumeMarker)(distDir, deps.nonce ?? '')) {
      return;
    }
    const collect = deps.collect ?? collectScriptFiles;
    const server = context.serverSourceMaps ? await collect(join(distDir, 'server')) : undefined;
    const useServer = server !== undefined && server.scripts.length > 0;
    if (!useServer && context.browserMaps === false) {
      return; // no server output to register from, and the app chose to have no browser maps
    }
    const [dir, files] = useServer
      ? [join(distDir, 'server'), server]
      : [join(distDir, 'static'), await collect(join(distDir, 'static'))];
    if (files.scripts.length === 0) {
      return;
    }
    await (deps.upload ?? runPluginUpload)(resolved, dir, {
      bundler: {
        isProduction: true,
        configuration: 'production',
        // The fallback runs in Next's main process, where webpack's own version is not known: it ships inside Next.
        buildSystem: { name: 'webpack', version: context.nextVersion, via: 'next' },
      },
      files,
      registerOnly: true,
      // `artifact_size` is the BROWSER output, whichever output the files come from: the client compilation is
      // finished by now, so `.next/static` is complete (and absent, so omitted, when the app has no browser output).
      artifactDir: join(distDir, 'static'),
    });
  } catch (error) {
    // A size-check FAIL is the one verdict meant to fail the build, whatever `failOnError` says.
    if (resolved.failOnError || error instanceof SizeCheckError) {
      throw error;
    }
    (
      resolved.onError ??
      ((e: unknown) => console.warn(`[bugsee] build registration skipped: ${String(e)}`))
    )(error);
  }
}
