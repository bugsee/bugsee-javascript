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
//     `failOnError` opts into a hard stop. The one exception is a size-check FAIL (size-check.ts): a threshold
//     the user configured is MEANT to fail the build.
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
import {
  BugseeCliError,
  type EnvRecord,
  failedAfterRegistration,
  parseBuildOutcome,
  runBugseeCli,
  type SpawnResult,
} from './run-cli';
import {
  type Baseline,
  type BaselineLookup,
  fetchBaseline as defaultFetchBaseline,
  describeValue,
  evaluateSizeCheck,
  formatSizeCheckMessage,
  isActiveThreshold,
  type Lineup,
  type ResolvedSizeCheck,
  type SizeCheckResult,
} from './size-check';
import { runCliSizeCheck } from './size-check-cli';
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
  /** The `packageId` was set by the user, not found by lookup (the lineup's looked-up id is passed as `packageId` too). */
  packageIdFixed?: boolean;
  /** Where the package.json lookup for the `package_id` starts. */
  projectRoot: string;
  /**
   * The bundler's own project directory (Vite `root`, webpack `context`, esbuild `absWorkingDir`), when it
   * reported one. The dependency list is read from the package owning it, before `projectRoot`. The
   * `package_id` stays on `projectRoot`, so a build's identity does not move; when the two resolve to
   * different packages a notice says which was used for what.
   */
  dependenciesRoot?: string;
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
  /** The resolved size-check gate (`resolveSizeCheck`). Absent or `enabled: false` ⇒ no check, no lookup. */
  sizeCheck?: ResolvedSizeCheck;
  /** Baseline lookup seam (default: the real `GET /builds/baseline`). */
  fetchBaseline?: (
    endpoint: string | undefined,
    appToken: string,
    lineup: Lineup,
  ) => Promise<BaselineLookup>;
}

/** Why a requested size check did not compare anything. */
export type SizeCheckSkipReason =
  | 'dry-run'
  | 'no-threshold'
  | 'no-package-id'
  | 'no-artifact-size'
  | 'no-baseline'
  | 'lookup-failed';

/** What the size check concluded; present on a result only when the check was enabled. */
export type SizeCheckReport =
  | { status: 'pass' | 'warn'; message: string }
  | { status: 'skipped'; reason: SizeCheckSkipReason };

export type RegisterJsBuildResult =
  | { registered: true; dryRun: boolean; payload: JsBuildPayload; sizeCheck?: SizeCheckReport }
  | {
      registered: false;
      reason: 'disabled' | 'not-release' | 'failed';
      sizeCheck?: SizeCheckReport;
    };

/** Reports an error to a sink that may itself throw; the verdict and registration must survive it. */
function report(sink: (error: unknown) => void, error: unknown): void {
  try {
    sink(error);
  } catch {
    // a broken reporter is not the build's problem
  }
}

/**
 * The size check's FAIL verdict. Thrown regardless of `failOnError`: a threshold the user configured is the one
 * thing that is MEANT to fail a build (everything infrastructural is contained instead).
 */
export class SizeCheckError extends Error {
  readonly result: SizeCheckResult;
  /** Whether the build was registered before the verdict (a contained registration failure leaves it `false`). */
  readonly registered: boolean;
  /**
   * Whether the source maps reached Bugsee before the verdict (set by `runPluginUpload`; the verdict itself is
   * reached whether or not they did). `undefined`: not known.
   */
  uploaded?: boolean;
  constructor(message: string, result: SizeCheckResult, registered = true) {
    super(message);
    this.name = 'BugseeSizeCheckError';
    this.result = result;
    this.registered = registered;
  }
}

/** What to do about the size check before registering. */
type PreparedSizeCheck =
  /** The check will not compare anything. */
  | { skipped: { reason: SizeCheckSkipReason; notice?: string } }
  /** The check will compare after registering. */
  | { compare: { localSize: number; baseline: Baseline } }
  /** `bugsee-cli build size-check` already compared (#438); only the registration is left before it is concluded. */
  | { concluded: { result: SizeCheckResult; message: string } }
  /** The lookup failed and `failOnError` asks for that to stop the build (after it is registered). */
  | { fail: string };

async function prepareSizeCheck(
  options: RegisterJsBuildOptions,
  packageId: string | undefined,
  configuration: string | undefined,
  artifactSize: number | undefined,
  buildUuid: string,
  say: (message: string) => void,
): Promise<PreparedSizeCheck | undefined> {
  const gate = options.sizeCheck;
  if (gate === undefined || !gate.enabled) {
    return undefined;
  }
  if (options.dryRun === true) {
    return { skipped: { reason: 'dry-run', notice: 'size check skipped: dry run' } };
  }
  if (
    !isActiveThreshold(gate.warningPercent) &&
    !isActiveThreshold(gate.failPercent) &&
    !isActiveThreshold(gate.warningBytes) &&
    !isActiveThreshold(gate.failBytes)
  ) {
    return {
      skipped: {
        reason: 'no-threshold',
        notice:
          'size check is enabled but no threshold is set (warningPercent, failPercent, warningBytes, failBytes); skipping',
      },
    };
  }
  if (packageId === undefined || packageId === '') {
    return {
      skipped: {
        reason: 'no-package-id',
        notice:
          'size check skipped: no package_id (set `packageId`, or give the project a package.json name)',
      },
    };
  }
  if (artifactSize === undefined) {
    return {
      skipped: {
        reason: 'no-artifact-size',
        notice: 'size check skipped: no output was measured',
      },
    };
  }
  const lineup: Lineup = {
    packageId,
    ...(configuration !== undefined && configuration !== ''
      ? { buildConfiguration: configuration }
      : {}),
    // The build about to be registered, so a re-run of it never finds its own first attempt as the baseline.
    excludeUuid: buildUuid,
  };
  // The same collector the CLI registers with: it inherits `process.env`, so its variable when no endpoint was given.
  const endpoint = options.endpoint ?? process.env.BUGSEE_ENDPOINT;
  // The CLI does the lookup AND the comparison through its own HTTP stack (proxy variables, retries); an injected
  // lookup replaces that whole step. A CLI without the subcommand (an explicit BUGSEE_CLI_PATH can point at a
  // bugsee-cli older than 0.10.0) is the only reason the plugin still queries the endpoint itself.
  if (options.fetchBaseline === undefined) {
    if (artifactSize < 1) {
      // The CLI rejects a zero size (exit 20), and an empty output has nothing to compare.
      return {
        skipped: {
          reason: 'no-artifact-size',
          notice: 'size check skipped: no output was measured',
        },
      };
    }
    const cli = await runCliSizeCheck(options.run ?? runBugseeCli, {
      appToken: options.appToken,
      endpoint,
      ...lineup,
      excludeUuid: buildUuid,
      artifactSize,
      thresholds: gate,
      failOnError: options.failOnError === true,
    });
    switch (cli.kind) {
      case 'verdict':
        return { concluded: { result: cli.result, message: cli.message } };
      case 'skipped':
        return {
          skipped: {
            reason: cli.reason,
            ...(cli.notice !== undefined ? { notice: cli.notice } : {}),
          },
        };
      case 'error':
        // Our own input or a CLI we cannot read is not "the baseline lookup failed", and never stops a build.
        return cli.malformed === true
          ? { skipped: { reason: 'lookup-failed', notice: `size check skipped: ${cli.error}` } }
          : failedLookup(options, cli.error, false);
      case 'unsupported':
        say(
          "the installed bugsee-cli has no `build size-check` (it needs 0.10.0); asking the server for the baseline directly, without the CLI's proxy support and retries. Update @bugsee/cli.",
        );
        break;
    }
  }
  // An injected lookup may throw; the default never does. Either way it must not cost the build its registration.
  const find = options.fetchBaseline ?? defaultFetchBaseline;
  const lookup: BaselineLookup = await (async () =>
    find(endpoint, options.appToken, lineup))().catch((error: unknown) => ({
    kind: 'error' as const,
    error: describeValue(error),
  }));
  if (lookup.kind === 'baseline') {
    return { compare: { localSize: artifactSize, baseline: lookup.baseline } };
  }
  if (lookup.kind === 'none') {
    return { skipped: { reason: 'no-baseline' } }; // a first build: nothing to compare, nothing to say
  }
  return failedLookup(options, lookup.error, lookup.malformed === true);
}

/**
 * The server could not be asked. Contained like every other infrastructure failure, unless the user opted into
 * stopping on those (a malformed answer is not "unreachable" and never stops a build). Through the CLI, an answer
 * the server gave but the CLI could not use is exit 30 ("server error"), which it reports like any other
 * failure, so under `failOnError` it does stop the build.
 */
function failedLookup(
  options: RegisterJsBuildOptions,
  error: string,
  malformed: boolean,
): PreparedSizeCheck {
  return options.failOnError === true && !malformed
    ? { fail: `size check baseline lookup failed (${error})` }
    : {
        skipped: {
          reason: 'lookup-failed',
          notice: `size check skipped: the baseline lookup failed (${error})`,
        },
      };
}

/** Evaluate the prepared comparison now that the build is registered (or its registration was contained). */
function conclude(
  result: RegisterJsBuildResult,
  options: RegisterJsBuildOptions,
  prepared: PreparedSizeCheck | undefined,
  say: (message: string) => void,
): RegisterJsBuildResult {
  if (prepared === undefined) {
    return result;
  }
  if ('fail' in prepared) {
    throw new Error(prepared.fail);
  }
  let verdict: SizeCheckResult;
  let message: string;
  if ('concluded' in prepared) {
    ({ result: verdict, message } = prepared.concluded);
  } else if ('compare' in prepared) {
    const { localSize, baseline } = prepared.compare;
    verdict = evaluateSizeCheck(
      localSize,
      baseline.artifactSize,
      options.sizeCheck ?? { enabled: false },
    );
    message = formatSizeCheckMessage(localSize, baseline, verdict);
  } else {
    return { ...result, sizeCheck: { status: 'skipped', reason: prepared.skipped.reason } };
  }
  if (verdict.outcome === 'fail') {
    throw new SizeCheckError(message, verdict, result.registered);
  }
  if (verdict.outcome === 'warn') {
    say(message);
  }
  return { ...result, sizeCheck: { status: verdict.outcome, message } };
}

/** Register this build, or say why not. Contained: returns `reason: 'failed'` unless `failOnError`; a size-check FAIL throws `SizeCheckError` regardless. */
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
      console.warn(`[bugsee] build registration skipped: ${describeValue(error)}`);
    });

  // A sink that throws must never cost the build a verdict or a registration.
  const say = (message: string): void => {
    try {
      (
        options.onNotice ??
        ((text: string): void => {
          console.warn(`[bugsee] ${text}`);
        })
      )(message);
    } catch {
      // the verdict is returned or thrown regardless
    }
  };

  let scratch: string | undefined;
  let prepared: PreparedSizeCheck | undefined;
  let outcome: RegisterJsBuildResult;
  try {
    const debugIds = await (options.collectDebugIds ?? defaultCollectDebugIds)(options.outDir);
    const packageId =
      options.packageId ??
      (await (options.findPackageName ?? findPackageName)(options.projectRoot));
    const configuration = options.bundler.configuration ?? options.env.NODE_ENV;
    // A size that cannot be measured is a field left out, never a build left unregistered.
    const artifactSize = await (options.measureArtifactSize ?? defaultMeasureArtifactSize)(
      options.artifactDir ?? options.outDir,
      options.artifactFiles,
    ).catch(() => undefined);

    // A threshold the user configured but we could not read is said so, never dropped silently.
    for (const problem of options.sizeCheck?.enabled === true
      ? (options.sizeCheck.invalid ?? [])
      : []) {
      say(problem);
    }
    const uuid = deriveBuildUuid(debugIds, {
      packageId,
      version: options.appVersion,
      build: options.appBuild,
      configuration: configuration ?? '',
    });
    // BEFORE the registration, so the lookup can never find this very build as its own baseline.
    prepared = await prepareSizeCheck(options, packageId, configuration, artifactSize, uuid, say);
    if (prepared !== undefined && 'skipped' in prepared && prepared.skipped.notice !== undefined) {
      say(prepared.skipped.notice);
    }
    const buildMetadata = await resolveBuildMetadata({
      context: options.bundler,
      run: options.run,
      cwd: options.projectRoot,
    });

    const timings = buildTimingsPayload(options.timings ?? []);
    const payload: JsBuildPayload = {
      uuid,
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
    const deps = await collectDeps(options, notice, scratch, packageId);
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
    const runBuild = (sidecars: string[], json: boolean): Promise<SpawnResult> =>
      run(
        [
          'upload',
          'build',
          '--payload-json',
          payloadPath,
          // The structured outcome (bugsee-cli#110). Before the sidecars, so an older CLI names THIS flag first.
          ...(json ? ['--json'] : []),
          ...(dryRun ? ['--dry-run'] : []),
          ...sidecars,
        ],
        {
          ...cli,
          // The fallback for a CLI without --json: a sidecar can fail after the build registered, and the
          // registration line is how that is told (run-cli.ts).
          ...(sidecars.length > 0 ? { logRegistration: true } : {}),
        },
      );
    // Learned once per registration: an older CLI rejects --json every time, so do not pay a doomed spawn again.
    let jsonSupported = true;
    const attempt = async (sidecars: string[]): Promise<void> => {
      if (!jsonSupported) {
        await runBuild(sidecars, false);
        return;
      }
      let result: SpawnResult;
      try {
        result = await runBuild(sidecars, true);
      } catch (error) {
        // A bugsee-cli older than `--json` rejects the argument (clap, on stderr) BEFORE registering anything, so
        // asking again without it is safe; the exit code and the registration line decide, as they used to.
        if (error instanceof BugseeCliError && /unexpected argument.*--json/i.test(error.stderr)) {
          jsonSupported = false;
          await runBuild(sidecars, false);
          return;
        }
        throw error;
      }
      const outcome = parseBuildOutcome(result.stdout);
      if (outcome === undefined) {
        return; // not the structured object: exit 0 means registered, as before
      }
      if (!outcome.buildRegistered && !outcome.dryRun && !dryRun) {
        throw new Error('bugsee-cli exited 0 but reported build_registered: false');
      }
      // The build IS registered. Optional uploads that failed are a warning, never a failed build, never a retry.
      for (const failure of outcome.sidecarFailures) {
        notice(
          `the build was registered, but its ${failure.sidecar} upload failed (${failure.reason}); the build has no ${failure.sidecar} detail.`,
        );
      }
    };
    /** The build IS registered; only an optional sidecar failed: a notice, never a failed registration, never retried. */
    const sidecarFailed = (error: unknown, what: string): void => {
      const reason = (error as BugseeCliError).stderr.trim().split('\n').slice(-3).join(' | ');
      notice(
        `the build was registered, but its sidecar upload failed (${String(error)}${reason !== '' ? `: ${reason}` : ''}); the build has no ${what} detail.`,
      );
    };

    // Every way out of this block ends in `outcome`, never a `return`: the size verdict below must still be given
    // after a sidecar that failed once the build was registered, or after the retry without `--deps`.
    try {
      await attempt([...sidecarArgs, ...depsArgs]);
      outcome = { registered: true, dryRun, payload: sent };
    } catch (error) {
      // 1. The CLI registers first and uploads the sidecars second, and prints `build registered` once the POST
      //    succeeded: with that line the build exists, so a second registration would double it. Notice, no retry.
      if (sidecarArgs.length + depsArgs.length > 0 && failedAfterRegistration(error)) {
        sidecarFailed(
          error,
          depsArgs.length > 0 ? 'sidecar (timings / dependency list)' : 'timings',
        );
        outcome = { registered: true, dryRun, payload: sent };
      } else {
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
        outcome = { registered: true, dryRun, payload };
      }
    }
  } catch (error) {
    if (options.failOnError === true) {
      // A FAIL verdict is what the user most needs to read, and the one thing meant to fail the build; it outranks
      // the registration error, which is thrown otherwise.
      if (prepared !== undefined && ('compare' in prepared || 'concluded' in prepared)) {
        try {
          conclude({ registered: false, reason: 'failed' }, options, prepared, say);
        } catch (verdict) {
          report(onError, error); // the registration failure is still reported
          throw verdict;
        }
      }
      throw error;
    }
    report(onError, error);
    outcome = { registered: false, reason: 'failed' };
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
  // Outside the try: a FAIL verdict is the build's, not a contained failure of the registration.
  return conclude(outcome, options, prepared, say);
}

/**
 * The registration is named after the package found from `projectRoot`, the dependency list is read from the
 * bundler's own directory. Say so once when those are different packages (never names a path or a secret).
 */
async function noticeOwnerMismatch(
  options: RegisterJsBuildOptions,
  from: string,
  packageId: string | undefined,
  notice: (message: string) => void,
): Promise<void> {
  // An id the user fixed was not "taken from" projectRoot. (The lineup passes its looked-up id as `packageId`
  // too, which is why the value is compared as well.)
  if (options.packageIdFixed === true) {
    return;
  }
  const find = options.findPackageName ?? findPackageName;
  const fromProjectRoot = await find(options.projectRoot).catch(() => undefined);
  if (packageId !== fromProjectRoot) {
    return;
  }
  const owner = await find(from).catch(() => undefined);
  if (owner === packageId) {
    return;
  }
  const label = (name: string | undefined): string =>
    name === undefined ? 'no named package' : `package "${name}"`;
  notice(
    `the build is registered as ${label(packageId)} (found from \`projectRoot\`), but its dependency list is read from ${label(owner)} (the bundler's project directory). Set \`packageId\` to register it under another name.`,
  );
}

/**
 * Collect the dependency list and write its sidecar next to the payload. Never throws: a list that cannot be
 * produced is a notice and `undefined`, so the registration goes ahead without it.
 */
async function collectDeps(
  options: RegisterJsBuildOptions,
  notice: (message: string) => void,
  scratch: string,
  packageId: string | undefined,
): Promise<{ summary: DependenciesSummary; path: string } | undefined> {
  const settings = options.dependencies;
  if (settings === undefined || !settings.enabled) {
    return undefined;
  }
  try {
    const from = options.dependenciesRoot ?? options.projectRoot;
    const result = await (options.collectDependencies ?? defaultCollectBuildDependencies)({
      from,
      ...(from !== options.projectRoot ? { fallbackFrom: options.projectRoot } : {}),
      scope: settings.scope,
      maxCount: settings.maxCount,
      env: { npm_config_user_agent: options.packageManagerAgent },
    });
    if (!result.collected) {
      notice(`dependency list skipped: ${result.reason}`);
      return undefined;
    }
    if (from !== options.projectRoot) {
      await noticeOwnerMismatch(options, result.packageDir ?? from, packageId, notice);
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
