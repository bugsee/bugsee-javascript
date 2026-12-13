// Register a JavaScript build with Bugsee.
//
// Product direction (2026-09-19): a JavaScript build SHOULD register a build, and by default only a
// release one. The Android Gradle plugin and the iOS agent are the reference, and this follows them:
//
//   - ON by default, gated only on "release-like". The analog of AGP's `!isDebuggable` is the
//     bundler's OWN production signal, not minification and not a name match on the output directory.
//   - Register-only. A JavaScript build has no single artefact to ship, so `bugsee-cli upload build`
//     runs with no `--artifact` and the CLI sends `request_artifact_upload: false`. It does send
//     `artifact_size` (the emitted bytes of the registered output, artifact-size.ts) so the Builds list shows a size trend.
//   - A failure never fails the build — reported and contained, like the source-map upload, and
//     `failOnError` opts into a hard stop.
//
// Runs AFTER the source-map upload and its map deletion, which it can because it reads the build's
// debug-ids from the bundles rather than the maps (debug-ids.ts).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { measureArtifactSize as defaultMeasureArtifactSize } from './artifact-size';
import { deriveBuildUuid } from './build-id';
import {
  type BuildMetadata,
  type BuildMetadataContext,
  resolveBuildMetadata,
} from './build-metadata';
import { collectDebugIds as defaultCollectDebugIds } from './debug-ids';
import {
  type CollectDependenciesInput,
  type CollectDependenciesResult,
  type DependenciesSummary,
  type DependencyScope,
  collectBuildDependencies as defaultCollectBuildDependencies,
} from './deps';
import type { RunFn } from './orchestrate';
import { BugseeCliError, type EnvRecord, failedAfterRegistration, runBugseeCli } from './run-cli';
import { buildTimingsPayload, type TimedTask } from './timings';
import type { VcsMetadata } from './vcs';

/**
 * Which builds register. `'release'` (default) — only a production build; `'always'` — every build;
 * `false` — none. One tri-state rather than Android's pair (`buildInfo.enabled` + `allBuildTypes`),
 * because it says the same thing without a second switch to reconcile.
 */
export type RegisterBuildSetting = 'release' | 'always' | false;

/** What the bundler itself says about this build. Both fields are optional: Rollup says nothing. */
export interface BundlerBuildContext extends BuildMetadataContext {
  /**
   * The bundler's production signal — Vite's resolved `isProduction`, webpack's
   * `mode === 'production'`. Preferred over NODE_ENV because it is what the bundler actually built:
   * `vite build --mode staging` is a production build whose NODE_ENV nobody set.
   */
  isProduction?: boolean;
  /** The configuration name recorded on the build — Vite's `mode`, webpack's `mode`. */
  configuration?: string;
}

export type RegistrationDecision =
  | { register: true }
  | { register: false; reason: 'disabled' | 'not-release' };

/** Decide whether this build registers at all. Pure. */
export function resolveRegistration(
  setting: RegisterBuildSetting,
  bundler: BundlerBuildContext,
  env: EnvRecord,
): RegistrationDecision {
  if (setting === false) {
    return { register: false, reason: 'disabled' };
  }
  if (setting === 'always') {
    return { register: true };
  }
  const isRelease = bundler.isProduction ?? env.NODE_ENV === 'production';
  return isRelease ? { register: true } : { register: false, reason: 'not-release' };
}

/**
 * The build's `package_id` — the `name` of the NEAREST package.json at or above `from`, scope
 * included (`@acme/web-app`). It is only a scoping key for size analysis, so being stable matters more
 * than being reverse-DNS.
 *
 * Nearest, so a monorepo app is named after itself and not its workspace; a package.json with no
 * usable name (a `"private": true` workspace root) is skipped, as is one that is not valid JSON.
 * `stopAt` bounds the walk (inclusive); it otherwise ends at the filesystem root. Never throws.
 */
export async function findPackageName(from: string, stopAt?: string): Promise<string | undefined> {
  const boundary = stopAt !== undefined ? resolve(stopAt) : undefined;
  let dir = resolve(from);
  for (;;) {
    try {
      const name: unknown = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).name;
      if (typeof name === 'string' && name.trim() !== '') {
        return name.trim();
      }
    } catch {
      // No package.json here, or not one that parses — keep walking.
    }
    const parent = dirname(dir);
    if (dir === boundary || parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** The registration payload — the POST body `bugsee-cli upload build` forwards to the appserver. */
export interface JsBuildPayload {
  uuid: string;
  /**
   * `js` — the ARTEFACT, like Android's `aab`/`apk` and iOS's `ipa`. Not a runtime: the same plugin
   * registers browser bundles, SSR server bundles, edge workers, bundled Node services and Electron,
   * and their artefact is the same shape. The runtime belongs to the application's type/subtype.
   * (First shipped as `web`, which named only the browser case; renamed in bugsee-appserver#44.)
   */
  format: 'js';
  version: string;
  build: string;
  package_id?: string;
  build_configuration?: string;
  /**
   * Total RAW bytes of the files this build emitted for the registered output, source maps excluded
   * (artifact-size.ts). Omitted when nothing was measured.
   */
  artifact_size?: number;
  vcs?: VcsMetadata;
  /** Provenance: the CI machine, plugin / bundler / framework / runtime versions (build-metadata.ts). */
  build_metadata?: BuildMetadata;
  /** The scalar roll-up of the dependency list sent as the `--deps` sidecar. Omitted when none was collected. */
  dependencies_summary?: DependenciesSummary;
}

export interface RegisterJsBuildOptions {
  /** Build output directory — where the stamped bundles are. */
  outDir: string;
  appToken: string;
  appVersion: string;
  appBuild: string;
  endpoint?: string;
  setting: RegisterBuildSetting;
  bundler: BundlerBuildContext;
  /** Consulted only for NODE_ENV, when the bundler has no production signal of its own. */
  env: EnvRecord;
  /** Explicit `package_id`; overrides the package.json lookup. */
  packageId?: string;
  /** Where the package.json lookup starts. */
  projectRoot: string;
  /** VCS metadata the plugin already collected for the source-map upload. */
  vcs?: VcsMetadata;
  /**
   * The phases the bundler's hooks observed (timings.ts), complete by the time of registration. Sent as the
   * `build_metadata.timings` summary plus the `timings.json` sidecar; nothing is sent when no phase of the
   * build itself was observed.
   */
  timings?: readonly TimedTask[];
  dryRun?: boolean;
  failOnError?: boolean;
  onError?: (error: unknown) => void;
  /** Where a non-fatal problem is said: a skipped dependency list, a sidecar that failed after the build registered. Default: a console warning. */
  onNotice?: (message: string) => void;
  /** The dependency list; omitted (or `enabled: false`) collects nothing. The plugin entry points resolve it on by default. */
  dependencies?: { enabled: boolean; scope: DependencyScope; maxCount: number };
  /** The user agent of the package manager running the build, when several lockfiles are present. */
  packageManagerAgent?: string;
  collectDependencies?: (input: CollectDependenciesInput) => Promise<CollectDependenciesResult>;
  run?: RunFn;
  collectDebugIds?: (dir: string) => Promise<string[]>;
  /** Absolute paths of the build's own emitted files; absent ⇒ everything under `outDir`. */
  artifactFiles?: readonly string[];
  /** Where to measure when it is not `outDir`. */
  artifactDir?: string;
  measureArtifactSize?: (outDir: string, files?: readonly string[]) => Promise<number | undefined>;
  findPackageName?: (from: string) => Promise<string | undefined>;
}

export type RegisterJsBuildResult =
  | { registered: true; dryRun: boolean; payload: JsBuildPayload }
  | { registered: false; reason: 'disabled' | 'not-release' | 'failed' };

/** Register this build, or say why not. Contained: returns `reason: 'failed'` unless `failOnError`. */
export async function registerJsBuild(
  options: RegisterJsBuildOptions,
): Promise<RegisterJsBuildResult> {
  if (options.appToken === '') {
    throw new Error('registerJsBuild: appToken is required');
  }
  const decision = resolveRegistration(options.setting, options.bundler, options.env);
  if (!decision.register) {
    // Decided before anything is read: a skipped registration costs nothing at all.
    return { registered: false, reason: decision.reason };
  }
  const dryRun = options.dryRun ?? false;
  const sink =
    options.onNotice ??
    ((message: string): void => {
      console.warn(`[bugsee] ${message}`);
    });
  // a notice is best-effort: a throwing sink must never cost a registration (or fail a build)
  const notice = (message: string): void => {
    try {
      sink(message);
    } catch {
      // ignored
    }
  };
  const onError =
    options.onError ??
    ((error: unknown): void => {
      console.warn(`[bugsee] build registration skipped: ${String(error)}`);
    });

  let scratch: string | undefined;
  try {
    const debugIds = await (options.collectDebugIds ?? defaultCollectDebugIds)(options.outDir);
    const packageId =
      options.packageId ??
      (await (options.findPackageName ?? findPackageName)(options.projectRoot));
    const configuration = options.bundler.configuration ?? options.env.NODE_ENV;
    const buildMetadata = await resolveBuildMetadata({
      context: options.bundler,
      run: options.run,
      cwd: options.projectRoot,
    });
    // A size that cannot be measured is a field left out, never a build left unregistered.
    const artifactSize = await (options.measureArtifactSize ?? defaultMeasureArtifactSize)(
      options.artifactDir ?? options.outDir,
      options.artifactFiles,
    ).catch(() => undefined);

    const timings = buildTimingsPayload(options.timings ?? []);
    const payload: JsBuildPayload = {
      uuid: deriveBuildUuid(debugIds, {
        packageId,
        version: options.appVersion,
        build: options.appBuild,
        configuration: configuration ?? '',
      }),
      format: 'js',
      version: options.appVersion,
      build: options.appBuild,
      // Omitted, never sent empty: absence is how the backend tells "unknown" from "known empty".
      ...(packageId !== undefined ? { package_id: packageId } : {}),
      ...(configuration !== undefined && configuration !== ''
        ? { build_configuration: configuration }
        : {}),
      ...(artifactSize !== undefined ? { artifact_size: artifactSize } : {}),
      ...(options.vcs !== undefined ? { vcs: options.vcs } : {}),
      ...(buildMetadata !== undefined || timings !== undefined
        ? {
            build_metadata: {
              ...buildMetadata,
              ...(timings !== undefined ? { timings: timings.summary } : {}),
            },
          }
        : {}),
    };

    // The CLI takes the payload as a FILE. The token is not in it — it travels in the child's
    // environment, exactly as for every other `bugsee-cli` call — so nothing secret reaches disk.
    scratch = await mkdtemp(join(tmpdir(), 'bugsee-build-'));
    const payloadPath = join(scratch, 'payload.json');
    await writeFile(payloadPath, JSON.stringify(payload));

    // Sidecars ride the same registration, as `--<name> <file>` arguments appended to the base command.
    const sidecarArgs: string[] = [];
    if (timings !== undefined) {
      const timingsPath = join(scratch, 'timings.json');
      await writeFile(timingsPath, JSON.stringify(timings.sidecar));
      sidecarArgs.push('--timings', timingsPath);
    }
    // The dependency list is a side feature too: whatever goes wrong collecting or preparing it, the build is
    // still registered, without it.
    const deps = await collectDeps(options, notice, scratch);
    let sent: JsBuildPayload = payload;
    const depsArgs: string[] = [];
    if (deps !== undefined) {
      const withDeps: JsBuildPayload = { ...payload, dependencies_summary: deps.summary };
      try {
        await writeFile(payloadPath, JSON.stringify(withDeps));
        sent = withDeps;
        depsArgs.push('--deps', deps.path);
      } catch (error) {
        notice(`dependency list skipped: ${String(error)}`);
        await writeFile(payloadPath, JSON.stringify(payload));
      }
    }

    const run = options.run ?? runBugseeCli;
    const cli = { token: options.appToken, endpoint: options.endpoint };
    const attempt = (sidecars: string[]): Promise<unknown> =>
      run(
        [
          'upload',
          'build',
          '--payload-json',
          payloadPath,
          ...(dryRun ? ['--dry-run'] : []),
          ...sidecars,
        ],
        {
          ...cli,
          // A sidecar can fail after the build registered; the registration line is how that is told (run-cli.ts).
          ...(sidecars.length > 0 ? { logRegistration: true } : {}),
        },
      );
    /** The build IS registered; only an optional sidecar failed: a notice, never a failed registration, never retried. */
    const sidecarFailed = (error: unknown, what: string): void => {
      const reason = (error as BugseeCliError).stderr.trim().split('\n').slice(-3).join(' | ');
      notice(
        `the build was registered, but its sidecar upload failed (${String(error)}${reason !== '' ? `: ${reason}` : ''}); the build has no ${what} detail.`,
      );
    };

    try {
      await attempt([...sidecarArgs, ...depsArgs]);
    } catch (error) {
      // 1. The CLI registers first and uploads the sidecars second, and prints `build registered` once the POST
      //    succeeded: with that line the build exists, so a second registration would double it. Notice, no retry.
      if (sidecarArgs.length + depsArgs.length > 0 && failedAfterRegistration(error)) {
        sidecarFailed(
          error,
          depsArgs.length > 0 ? 'sidecar (timings / dependency list)' : 'timings',
        );
        return { registered: true, dryRun, payload: sent };
      }
      // 2. A bugsee-cli older than `--deps` (an explicit BUGSEE_CLI_PATH can point at one) rejects the argument
      //    BEFORE registering anything (clap says so on stderr; the error's message only echoes the argv), so
      //    registering again without the list is safe and it is the only way to register at all.
      const unsupported =
        depsArgs.length > 0 &&
        error instanceof BugseeCliError &&
        /unexpected argument.*--deps/i.test(error.stderr);
      if (!unsupported) {
        throw error; // a failed registration (or a timeout): its error is the one reported
      }
      notice(
        'the installed bugsee-cli does not support --deps; registering the build without its dependency list. Update @bugsee/cli.',
      );
      await writeFile(payloadPath, JSON.stringify(payload));
      try {
        await attempt(sidecarArgs);
      } catch (retryError) {
        if (sidecarArgs.length === 0 || !failedAfterRegistration(retryError)) {
          throw retryError;
        }
        sidecarFailed(retryError, 'timings');
      }
      return { registered: true, dryRun, payload };
    }
    return { registered: true, dryRun, payload: sent };
  } catch (error) {
    if (options.failOnError === true) {
      throw error;
    }
    onError(error);
    return { registered: false, reason: 'failed' };
  } finally {
    if (scratch !== undefined) {
      try {
        await rm(scratch, { recursive: true, force: true });
      } catch {
        // A temp directory that will not delete must not turn a registration that SUCCEEDED into a
        // failure, nor replace the error of one that did not. It holds no secret — see above.
      }
    }
  }
}

/**
 * Collect the dependency list and write its sidecar next to the payload. Never throws: a list that cannot be
 * produced is a notice and `undefined`, so the registration goes ahead without it.
 */
async function collectDeps(
  options: RegisterJsBuildOptions,
  notice: (message: string) => void,
  scratch: string,
): Promise<{ summary: DependenciesSummary; path: string } | undefined> {
  const settings = options.dependencies;
  if (settings === undefined || !settings.enabled) {
    return undefined;
  }
  try {
    const result = await (options.collectDependencies ?? defaultCollectBuildDependencies)({
      from: options.projectRoot,
      scope: settings.scope,
      maxCount: settings.maxCount,
      env: { npm_config_user_agent: options.packageManagerAgent },
    });
    if (!result.collected) {
      notice(`dependency list skipped: ${result.reason}`);
      return undefined;
    }
    for (const warning of result.warnings ?? []) {
      notice(`dependency list: ${warning}`);
    }
    const path = join(scratch, 'dependencies.json');
    await writeFile(path, JSON.stringify(result.payload.sidecar));
    return { summary: result.payload.summary, path };
  } catch (error) {
    notice(`dependency list skipped: ${String(error)}`);
    return undefined;
  }
}
