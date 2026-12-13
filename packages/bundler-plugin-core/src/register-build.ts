// Register a JavaScript build with Bugsee.
//
// Product direction (2026-09-19): a JavaScript build SHOULD register a build, and by default only a
// release one. The Android Gradle plugin and the iOS agent are the reference, and this follows them:
//
//   - ON by default, gated only on "release-like". The analog of AGP's `!isDebuggable` is the
//     bundler's OWN production signal, not minification and not a name match on the output directory.
//   - Register-only. A JavaScript build has no single artefact to ship, so `bugsee-cli upload build`
//     runs with no `--artifact` and the CLI sends `request_artifact_upload: false`.
//   - A failure never fails the build — reported and contained, like the source-map upload, and
//     `failOnError` opts into a hard stop.
//
// Runs AFTER the source-map upload and its map deletion, which it can because it reads the build's
// debug-ids from the bundles rather than the maps (debug-ids.ts).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
import { BugseeCliError, type EnvRecord, runBugseeCli } from './run-cli';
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
  dryRun?: boolean;
  failOnError?: boolean;
  onError?: (error: unknown) => void;
  /** Where a skipped dependency list is explained (a notice, not a failure). Default: a console warning. */
  onNotice?: (message: string) => void;
  /** The dependency list; omitted (or `enabled: false`) collects nothing. The plugin entry points resolve it on by default. */
  dependencies?: { enabled: boolean; scope: DependencyScope; maxCount: number };
  /** The user agent of the package manager running the build, when several lockfiles are present. */
  packageManagerAgent?: string;
  collectDependencies?: (input: CollectDependenciesInput) => Promise<CollectDependenciesResult>;
  run?: RunFn;
  collectDebugIds?: (dir: string) => Promise<string[]>;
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
      ...(options.vcs !== undefined ? { vcs: options.vcs } : {}),
      ...(buildMetadata !== undefined ? { build_metadata: buildMetadata } : {}),
    };

    // The CLI takes the payload as a FILE. The token is not in it — it travels in the child's
    // environment, exactly as for every other `bugsee-cli` call — so nothing secret reaches disk.
    scratch = await mkdtemp(join(tmpdir(), 'bugsee-build-'));
    const payloadPath = join(scratch, 'payload.json');
    await writeFile(payloadPath, JSON.stringify(payload));

    const run = options.run ?? runBugseeCli;
    const base = [
      'upload',
      'build',
      '--payload-json',
      payloadPath,
      ...(dryRun ? ['--dry-run'] : []),
    ];
    const cli = { token: options.appToken, endpoint: options.endpoint };

    // The dependency list rides the registration, but it is a side feature: whatever goes wrong with it, the
    // build is still registered, without it.
    const deps = await collectDeps(options, notice, scratch);
    if (deps === undefined) {
      await run(base, cli);
      return { registered: true, dryRun, payload };
    }
    const withDeps: JsBuildPayload = { ...payload, dependencies_summary: deps.summary };
    try {
      await writeFile(payloadPath, JSON.stringify(withDeps));
    } catch (error) {
      // Preparing the list's payload is as much a side feature as collecting it.
      notice(`dependency list skipped: ${String(error)}`);
      await writeFile(payloadPath, JSON.stringify(payload));
      await run(base, cli);
      return { registered: true, dryRun, payload };
    }
    try {
      await run([...base, '--deps', deps.path], cli);
      return { registered: true, dryRun, payload: withDeps };
    } catch (error) {
      // The list is a side feature, so a failure that may come from it must not cost the registration:
      //  - a bugsee-cli older than `--deps` (an explicit BUGSEE_CLI_PATH can point at one) rejects the argument;
      //    clap says so on stderr (the error's message only echoes the argv, which always contains `--deps`);
      //  - otherwise the CLI registers first and uploads the list second, so a failed list upload exits non-zero
      //    for a build that IS registered.
      // Either way register once more without the list; if THAT fails too, it is the registration failing and
      // its error is the one reported. A timeout is not retried: it would only double the wait.
      const unsupported =
        error instanceof BugseeCliError && /unexpected argument.*--deps/i.test(error.stderr);
      if (!unsupported && /timed out/i.test(String(error))) {
        throw error;
      }
      notice(
        unsupported
          ? 'the installed bugsee-cli does not support --deps; registering the build without its dependency list. Update @bugsee/cli.'
          : `the dependency list could not be uploaded (${String(error)}${error instanceof BugseeCliError ? `: ${error.stderr.trim()}` : ''}); registering the build without it.`,
      );
      await writeFile(payloadPath, JSON.stringify(payload));
      await run(base, cli);
      return { registered: true, dryRun, payload };
    }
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
