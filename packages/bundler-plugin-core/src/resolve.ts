// SM-A3 — user-facing plugin option resolution + the guarded upload entry. Merges explicit plugin options
// with environment variables, applies defaults, and decides whether the plugin is active (a token is
// required; a build without one is a no-op rather than an error). Pure + injectable for testing.

import { readlinkSync, realpathSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from 'node:path';
import {
  type AppIdentityDeps,
  appIdentityDefines,
  type FixedIdentity,
  findAppIdentity,
} from './app-identity';
import { measureArtifactSize } from './artifact-size';
import { type BuildRole, gateRegistration } from './build-lineup';
import type { BuildComponent } from './build-metadata';
import { collectDebugIds, collectDebugIdsOf } from './debug-ids';
import {
  DEFAULT_DEPENDENCIES_MAX_COUNT,
  DEFAULT_DEPENDENCIES_SCOPE,
  type DependencyScope,
} from './deps';
import { containRemovalFailure, discardForcedMaps } from './forced-maps';
import {
  uploadSourcemaps as defaultUploadSourcemaps,
  type UploadSourcemapsResult,
} from './orchestrate';
import {
  type BundlerBuildContext,
  registerJsBuild as defaultRegisterJsBuild,
  findPackageName,
  type RegisterBuildSetting,
  type RegisterJsBuildResult,
  resolveRegistration,
} from './register-build';
import type { EnvRecord } from './run-cli';
import { type ResolvedSizeCheck, resolveSizeCheck, type SizeCheckOptions } from './size-check';
import { cutAtQuery } from './stamp-files';
import { BuildTimer } from './timings';
import { resolveVcsMetadata as defaultResolveVcsMetadata, type VcsMetadata } from './vcs';

/** User-facing options for the Bugsee bundler plugin. */
export interface BugseePluginOptions {
  /** Bugsee app token. Falls back to `BUGSEE_APP_TOKEN`. Required to upload; absent ⇒ the plugin no-ops. */
  appToken?: string;
  /**
   * App version. Falls back to `BUGSEE_APP_VERSION`, then the `version` of the nearest package.json at or
   * above the bundler's project directory (a nearest package.json without a version means none), else
   * `0.0.0`. A blank or whitespace-only value counts as unset. A real value is also baked into the bundle
   * for the app's runtime SDK to read (not on webpack 4, which cannot bake: only an explicit value is used
   * there). A string `define` of `__BUGSEE_APP_VERSION__` in your own config wins for the upload too; an
   * expression you define makes the upload use only this explicit option / `BUGSEE_APP_VERSION`.
   */
  appVersion?: string;
  /**
   * Build number. Falls back to `BUGSEE_APP_BUILD`, then a CI commit id (`GITHUB_SHA`,
   * `VERCEL_GIT_COMMIT_SHA`, `CI_COMMIT_SHA`, `CIRCLE_SHA1`, `BUILDKITE_COMMIT`, `SOURCE_VERSION`,
   * `RENDER_GIT_COMMIT`, `COMMIT_REF`, `CF_PAGES_COMMIT_SHA`, `GIT_COMMIT`), else `0`. A blank or
   * whitespace-only value counts as unset. A real value is also baked into the bundle for the app's runtime
   * SDK to read.
   */
  appBuild?: string;
  /** API endpoint override. Falls back to `BUGSEE_ENDPOINT`. */
  endpoint?: string;
  /** Delete client `.map`s after upload. Default `true`. */
  deleteMaps?: boolean;
  /** Run bugsee-cli with `--dry-run` (no upload, no deletion). */
  dryRun?: boolean;
  /**
   * Upload source maps WITHOUT their embedded `sourcesContent` (bugsee-cli >= 0.7.11). Default
   * `false`.
   *
   * The map's `sourcesContent` is your source verbatim, and it is what lets a symbolicated crash show
   * source lines. Stripping it keeps file/line/column resolution and drops the snippet, for teams who
   * would rather their code did not leave the build machine. The maps on disk are not modified.
   */
  stripSourcesContent?: boolean;
  /** Disable the plugin entirely (e.g. dev builds). */
  disabled?: boolean;
  /**
   * FAIL the build when the source-map upload fails. Default `false`.
   *
   * A telemetry side effect must not be able to break a production deploy: before this, an expired token,
   * a transient network error or a `bugsee-cli` missing from PATH aborted the user's build with no escape
   * hatch. Teams that would rather stop on a failed upload opt in.
   */
  failOnError?: boolean;
  /** Where a contained failure is reported. Default: a console warning naming the plugin. */
  onError?: (error: unknown) => void;
  /**
   * Capture the build's VCS metadata (commit SHA, branch, repo) via `bugsee-cli vcs-metadata`.
   * Default `true`.
   *
   * The commit is what lets the backend show a frame's ORIGINAL source when the uploaded map carries no
   * `sourcesContent` — it fetches the file from the repository connected to the app. Capture costs two
   * short-lived subprocesses (`bugsee-cli vcs-metadata` and a `git diff` dirtiness probe), plus up to two
   * more `git` reads when the tree is dirty, per OUTPUT DIRECTORY, and degrades to nothing at all outside
   * a repository.
   */
  vcs?: boolean;
  /** Explicit commit SHA for this build. Falls back to `BUGSEE_BUILD_COMMIT`. Overrides detection. */
  commit?: string;
  /** Report a commit even when the working tree has uncommitted changes. Default `false`. */
  allowDirtyCommit?: boolean;
  /**
   * Repository root the VCS resolver inspects. Defaults to the build's cwd, resolved lazily. It is for VCS
   * only: the app version is read from the BUNDLER's project directory (Vite `root`, webpack `context`,
   * esbuild `absWorkingDir`), so a monorepo app reports its own package.json. Pass `appVersion` to override.
   */
  projectRoot?: string;
  /**
   * Where user-actionable NOTICES go — a malformed `commit`, a SHA dropped because the tree was dirty,
   * a CI SHA kept despite a dirty tree, and (on `dryRun`) what was captured. Default: a `console.warn`
   * naming the plugin.
   *
   * Separate from {@link BugseePluginOptions.onError}, which reports contained FAILURES and always
   * receives an `Error`. These are plain strings about configuration, not failures.
   */
  onNotice?: (message: string) => void;
  /**
   * Register this build with Bugsee. Falls back to
   * `BUGSEE_REGISTER_BUILD` (`release` | `always` | `false`). Default `'release'`.
   *
   * `'release'` registers a build the BUNDLER calls production — Vite's resolved `isProduction`,
   * webpack's `mode: 'production'`, else `NODE_ENV=production` — which is the same default the
   * Android plugin and the iOS agent ship (`!isDebuggable`; a `Release*` configuration). `'always'`
   * registers every build; `false` none.
   *
   * The registration carries `build_metadata` (build machine, plugin / bundler / framework / Node versions).
   * Off CI `machine` is the LOCAL HOSTNAME (possibly personal, e.g. `Jane-MacBook-Pro`), as on the Android and
   * iOS plugins; on CI it is the runner label.
   *
   * Register-only: no artefact bytes are uploaded. A failure never fails the build unless
   * `failOnError` is set, exactly as for the source-map upload.
   */
  registerBuild?: RegisterBuildSetting;
  /**
   * The npm dependency list sent with the build registration (the Dependencies tab, and the vulnerability scan
   * that needs it). Read from the project's lockfile — `package-lock.json` / `npm-shrinkwrap.json`,
   * `pnpm-lock.yaml`, `yarn.lock` (classic and Berry), `bun.lock` and `bun.lockb` (the latter through `bun`).
   * Nothing is sent when there is no readable lockfile; that never fails the build.
   *
   * `enabled` (default `true`; env `BUGSEE_DEPENDENCIES_ENABLED`), `scope` (`'runtime'` — dependencies,
   * optionalDependencies and resolved peers, transitively — or `'all'`, which adds devDependencies; default
   * `'runtime'`; env `BUGSEE_DEPENDENCIES_SCOPE`), `maxCount` (cap on the list, default 5000; env
   * `BUGSEE_DEPENDENCIES_MAX_COUNT`). A bare boolean sets `enabled`.
   *
   * `'runtime'` lists what the package declares for production. Many web apps list the libraries they BUNDLE
   * under devDependencies; those apps want `'all'` until packages are matched against the bundle itself.
   */
  dependencies?: boolean | BuildDependenciesOptions;

  /**
   * Warn or FAIL the build when its `artifact_size` grew past a threshold against the previous build of the same
   * `package_id` + `build_configuration` (#405). Off by default. The same options and `BUGSEE_SIZE_CHECK_*`
   * variables as the Android Gradle plugin and the iOS tools
an;
option;
wins;
over;
its;
variable.
   *
   * - `enabled` (`BUGSEE_SIZE_CHECK_ENABLED`)
: master
switch. Default `false`.
* - `warningPercent` / `failPercent` (`BUGSEE_SIZE_CHECK_WARNING_PCT` / `_FAIL_PCT`): growth in percent.
   * - `warningBytes` / `failBytes` (`BUGSEE_SIZE_CHECK_WARNING_BYTES` / `_FAIL_BYTES`): growth in bytes.
   *
   * Each gate is independent and `0`/unset disables it. FAIL
if either fail
gate;
is;
reached,
else WARN
if either
   * warning gate
is;
a;
build;
that;
did;
not;
grow;
never;
triggers;
anything.A;
warning;
is;
printed;
a;
FAIL;
rejects;
the * bundler;
build;
with the message (the build is registered first, so it still shows on the dashboard).
   *
   * A
build;
that;
registers;
several;
outputs;
into;
one;
lineup (a Vite client + SSR pair, a webpack multi-compiler)
   * compares
each;
output;
with the one
registered;
before;
it, so;
gate;
only;
one;
of;
them (`registerBuild: false` on
   * the others). A
re - run;
of;
the;
very;
same;
failed;
build;
finds;
it;
already;
registered;
and;
compares;
with itself.
   *
   * Runs wherever
the;
build;
is;
registered(see`registerBuild`);
and;
compares;
what;
registration;
measured, so;
a * development;
build, a;
dry;
run, a;
first;
build (no baseline yet)
and;
an;
unreachable;
server;
all;
just;
skip.Only * `failOnError: true`;
turns;
an;
unreachable;
server;
into;
a;
failure.
   */
  sizeCheck?: SizeCheckOptions;
  /**
   * The build's `package_id`. Default: the `name` of the nearest package.json at or above the build
   * output (or {@link BugseePluginOptions.projectRoot}), scope included.
   */
  packageId?: string;
  /**
   * Upload from a build the bundler calls DEVELOPMENT. Default `false` (#196 review).
   *
   * Every esbuild watch rebuild and every Rspack `mode: 'development'` build would otherwise spawn
   * `bugsee-cli`, upload dev bundles as symbols and delete the local `.map`s devtools rely on. Rspack states
   * its mode; esbuild states none, so there only `NODE_ENV=development` marks a dev build. (Vite, Rollup and
   * webpack are not gated by this option.)
   */
  uploadInDevelopment?: boolean;
  /**
   * For INTEGRATIONS (`@bugsee/nextjs`, `@bugsee/nuxt`, …): the framework this build is of, recorded as
   * `build_metadata.build_sdk_version`. A version that is unknown leaves it out.
   */
  framework?: BuildComponent;
  /** For integrations: the version of the `@bugsee` package that ran. Default: this core's version. */
  pluginVersion?: string;
}

export interface BuildDependenciesOptions {
  enabled?: boolean;
  scope?: DependencyScope;
  maxCount?: number;
}

/** What the dependency collection runs with, after options and environment are merged. */
export interface ResolvedDependenciesOptions {
  enabled: boolean;
  scope: DependencyScope;
  maxCount: number;
}

function boolFromEnv(value: string | undefined): boolean | undefined {
  const v = value?.trim().toLowerCase();
  return v === '1' || v === 'true' ? true : v === '0' || v === 'false' ? false : undefined;
}

/** Explicit option, then environment, then the default; an unrecognised value is not a setting. */
function resolveDependencies(
  option: boolean | BuildDependenciesOptions | undefined,
  env: EnvRecord,
): ResolvedDependenciesOptions {
  const o = typeof option === 'boolean' ? { enabled: option } : (option ?? {});
  const scopeEnv = env.BUGSEE_DEPENDENCIES_SCOPE?.trim();
  const maxEnv = Number(env.BUGSEE_DEPENDENCIES_MAX_COUNT);
  const maxCount =
    (typeof o.maxCount === 'number' && Number.isFinite(o.maxCount) ? o.maxCount : undefined) ??
    (Number.isFinite(maxEnv) && env.BUGSEE_DEPENDENCIES_MAX_COUNT?.trim() ? maxEnv : undefined);
  return {
    enabled:
      typeof o.enabled === 'boolean'
        ? o.enabled
        : (boolFromEnv(env.BUGSEE_DEPENDENCIES_ENABLED) ?? true),
    // Untyped config can say anything: only the two known scopes are honoured, else the next source.
    scope:
      o.scope === 'runtime' || o.scope === 'all'
        ? o.scope
        : scopeEnv === 'runtime' || scopeEnv === 'all'
          ? scopeEnv
          : DEFAULT_DEPENDENCIES_SCOPE,
    maxCount: Number.isFinite(maxCount)
      ? Math.max(0, Math.trunc(maxCount as number))
      : DEFAULT_DEPENDENCIES_MAX_COUNT,
  };
}

/** Map `BUGSEE_REGISTER_BUILD` onto the setting. An unrecognised value is NOT a setting. */
function registerBuildFromEnv(value: string | undefined): RegisterBuildSetting | undefined {
  switch (value) {
    case 'release':
    case 'always':
      return value;
    case 'false':
      return false;
    default:
      // A typo must not silently turn registration on for every debug build, or off for releases.
      return undefined;
  }
}

export interface ResolvedPluginOptions {
  /** Whether the plugin should act (a token is present and it isn't disabled). */
  enabled: boolean;
  appToken: string;
  appVersion: string;
  appBuild: string;
  endpoint: string | undefined;
  deleteMaps: boolean;
  dryRun: boolean;
  stripSourcesContent: boolean;
  /** Whether a failed upload should abort the build. Default false. */
  failOnError: boolean;
  /** Failure sink for the contained path. */
  onError?: (error: unknown) => void;
  /** Whether to capture the build's VCS metadata. Default true. */
  vcs: boolean;
  /** Explicit commit SHA override (unvalidated here; `resolveVcsMetadata` is the single validator). */
  commit: string | undefined;
  /** Whether a dirty working tree may still report a commit. Default false. */
  allowDirtyCommit: boolean;
  /**
   * Repository root the VCS resolver inspects; `undefined` means "the build's cwd", resolved LAZILY at
   * collection time.
   *
   * Deliberately not defaulted here. This function runs synchronously from `bugseeUnpluginFactory` at
   * config-evaluation time, outside every containment layer — not in `runPluginUpload`, not in
   * `uploadSourcemaps`, not gated on `failOnError`. `process.cwd()` THROWS (`ENOENT … uncwd`) when the
   * process's working directory has been unlinked, which a build script that recreates its own directory
   * really does, so calling it here would fail the build from a plugin whose whole contract is that it
   * cannot — and would do so even for a fully disabled plugin.
   */
  projectRoot: string | undefined;
  /** Notice sink; `undefined` means the default console warning. */
  onNotice: ((message: string) => void) | undefined;
  /** Which builds register. Default `'release'`. */
  registerBuild: RegisterBuildSetting;
  /** The size-check gate, options over `BUGSEE_SIZE_CHECK_*` over off. */
  sizeCheck: ResolvedSizeCheck;
  /** Explicit `package_id`; `undefined` means "the nearest package.json". */
  packageId: string | undefined;
  /**
   * The bundler's own project directory (Vite `root`, webpack `context`, esbuild `absWorkingDir`/cwd), set by
   * its hook when the plugin is applied/configured (one value per plugin instance: webpack MultiCompiler or one esbuild plugin shared by builds with different roots use the last); `undefined` for a bundler that reports none (Rollup). The dependency list starts here.
   */
  bundlerRoot?: string;
  /** The dependency list sent with the registration. */
  dependencies: ResolvedDependenciesOptions;
  /** The user agent of the package manager running the build, a tie-breaker between lockfiles. */
  packageManagerAgent: string | undefined;
  /** Whether a build the bundler calls development still uploads. Default false. */
  uploadInDevelopment: boolean;
  /** The framework this build is of, when an integration said (`BugseePluginOptions.framework`). */
  framework: BuildComponent | undefined;
  /** The `@bugsee` package version an integration reported (`BugseePluginOptions.pluginVersion`). */
  pluginVersion: string | undefined;
  /**
   * `define` entries that bake the app's version/build into its bundle (`__BUGSEE_APP_VERSION__`,
   * `__BUGSEE_APP_BUILD__`, JSON-encoded). Only values that were actually found are present — never the
   * `0.0.0` / `0` placeholders — and the map is empty when the plugin is `disabled`.
   *
   * Deliberately independent of the token: the constants are harmless without one, and a build that
   * uploads nothing still ships an app that should know its own version. `disabled: true` is the only
   * switch that turns this off.
   */
  identityDefines: Record<string, string>;
  /** NODE_ENV as the plugin was configured under — the release signal for a bundler with no mode. */
  nodeEnv: string | undefined;
}

/** The app identity the upload / registration are labelled with, and the `define`s baked into the bundle. */
export interface ResolvedIdentity {
  appVersion: string;
  appBuild: string;
  identityDefines: Record<string, string>;
}

/**
 * Settle the app identity from the options, the environment and the nearest package.json at or above
 * `root`. `root` is the BUNDLER's project directory (Vite's `config.root`, webpack's `compiler.context`,
 * esbuild's `absWorkingDir`), never the VCS root; without one, the working directory is used. The upload and
 * the baked `define`s come from this one resolution, so they cannot disagree.
 */
export function resolveIdentity(
  options: BugseePluginOptions,
  env: EnvRecord,
  root: string | undefined,
  deps: AppIdentityDeps = {},
  fixed: FixedIdentity = {},
): ResolvedIdentity {
  const found = findAppIdentity(options, env, deps, root, fixed);
  return {
    appVersion: found.version ?? '0.0.0',
    appBuild: found.build ?? '0',
    identityDefines: options.disabled ? {} : appIdentityDefines(found),
  };
}

/** In-flight uploads, keyed by output directory. Entries are removed as each run settles. */
const runsByDir = new Map<string, Promise<PluginRunResult | undefined>>();

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/** Merge plugin options with env vars, apply defaults, and decide whether the plugin is active. */
export function resolvePluginOptions(
  options: BugseePluginOptions,
  env: EnvRecord,
  deps: AppIdentityDeps = {},
): ResolvedPluginOptions {
  // A whitespace-only token (an `export BUGSEE_APP_TOKEN=" "` left in a CI template) is no token.
  const rawToken = options.appToken ?? env.BUGSEE_APP_TOKEN ?? '';
  const appToken = rawToken.trim() === '' ? '' : rawToken;
  // The BASELINE identity, from the working directory; never throws (see `projectRoot` on
  // ResolvedPluginOptions). The bundler hooks refine it from the bundler's own project directory.
  return {
    enabled: !options.disabled && appToken !== '',
    appToken,
    ...resolveIdentity(options, env, undefined, deps),
    endpoint: blankToUndefined(options.endpoint) ?? blankToUndefined(env.BUGSEE_ENDPOINT),
    deleteMaps: options.deleteMaps ?? true,
    dryRun: options.dryRun ?? false,
    stripSourcesContent: options.stripSourcesContent ?? false,
    failOnError: options.failOnError ?? false,
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    vcs: options.vcs ?? true,
    // Passed through RAW. `resolveCommitOverride` is the single place a commit value is validated, so a
    // malformed `BUGSEE_BUILD_COMMIT` is rejected once, in one place, rather than in two that can drift.
    commit: options.commit ?? env.BUGSEE_BUILD_COMMIT,
    allowDirtyCommit: options.allowDirtyCommit ?? false,
    projectRoot: options.projectRoot,
    onNotice: options.onNotice,
    registerBuild:
      options.registerBuild ?? registerBuildFromEnv(env.BUGSEE_REGISTER_BUILD) ?? 'release',
    sizeCheck: resolveSizeCheck(options.sizeCheck, env),
    packageId: options.packageId,
    dependencies: resolveDependencies(options.dependencies, env),
    packageManagerAgent: env.npm_config_user_agent,
    uploadInDevelopment: options.uploadInDevelopment ?? false,
    framework: options.framework,
    pluginVersion: options.pluginVersion,
    nodeEnv: env.NODE_ENV,
  };
}

/** What a plugin run reports: the source-map upload, plus the build registration when it ran. */
export type PluginRunResult = UploadSourcemapsResult & { build?: RegisterJsBuildResult };

/**
 * One key per physical directory, whatever the spelling (`dist`, `dist/`, `./dist`, an absolute path, a symlink):
 * the real path of the deepest ancestor that exists, plus the not-yet-created rest (a directory that does not
 * exist yet when the first output announces itself must key the same once it does).
 */
export function dirKey(dir: string, depth = 0): string {
  let head = resolvePath(dir);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...rest); // native: the canonical spelling (case-folded on APFS/NTFS)
    } catch {
      // A symlink whose target does not exist YET (the build will create it) still names that target.
      const target = depth < 40 ? readLinkTarget(head) : undefined;
      if (target !== undefined) {
        return join(dirKey(target, depth + 1), ...rest);
      }
      const parent = dirname(head);
      /* v8 ignore next 3 -- only when even the filesystem root cannot be resolved */
      if (parent === head) {
        return join(head, ...rest);
      }
      rest.unshift(basename(head));
      head = parent;
    }
  }
}

function readLinkTarget(path: string): string | undefined {
  try {
    return resolvePath(dirname(path), readlinkSync(path));
  } catch {
    return undefined; // not a symlink (or not there)
  }
}

/**
 * The path of `child` relative to `parent` when it is `parent` itself ('') or inside it, else undefined. A parent
 * output's directory walk also covers the maps of an output written into a nested directory (`dist` and
 * `dist/b`), so those are siblings too, under their relative path.
 */
export function relativeUnder(parent: string, child: string): string | undefined {
  const rel = relative(parent, child);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    ? undefined
    : rel.split(sep).join('/');
}

/** The ownFiles of every output of a directory that is pending or running (see {@link runPluginUpload}). */
const ownersByDir = new Map<string, Set<readonly string[]>>();

/**
 * Run the upload for a resolved config against a build output dir — a no-op when the plugin is disabled.
 *
 * Every output of one directory that knows its own names (`ownFiles`) registers them while it is pending or
 * running, so each run can leave the OTHERS' maps to their own output (N outputs: N uploads, not N times all).
 */
export async function runPluginUpload(
  resolved: ResolvedPluginOptions,
  outDir: string,
  deps: Parameters<typeof runPluginUploadInner>[2] = {},
): Promise<PluginRunResult | undefined> {
  if (!resolved.enabled) {
    return undefined; // before any path resolution: a disabled plugin does nothing, whatever the cwd
  }
  const mine = deps.files === undefined ? deps.ownFiles : undefined;
  const key = dirKey(outDir);
  if (mine !== undefined) {
    const group = ownersByDir.get(key) ?? new Set<readonly string[]>();
    group.add(mine);
    ownersByDir.set(key, group);
  }
  // Source maps the PLUGIN turned on are its own temporary files (forced-maps.ts): after the attempt, whatever its
  // outcome (a failed upload under `failOnError: false`, a throw under `failOnError: true`), none may stay in the output.
  const discard = async (uploaded: boolean): Promise<void> => {
    if (deps.forcedMaps !== true || deps.registerOnly === true) {
      return;
    }
    await discardForcedMaps({
      outDir,
      uploaded,
      deleteMaps: resolved.deleteMaps,
      ...(deps.intermediate === true ? { intermediate: true } : {}),
      dryRun: resolved.dryRun,
      failOnError: resolved.failOnError,
      notice: notify(resolved),
      ...(resolved.onError !== undefined ? { onError: resolved.onError } : {}),
      ...(deps.files !== undefined ? { files: deps.files } : {}),
      ...(deps.files === undefined && deps.ownFiles !== undefined
        ? { ownFiles: deps.ownFiles }
        : {}),
    });
  };
  let result: PluginRunResult | undefined;
  const outcome: { uploaded?: boolean; joined?: boolean } = {};
  try {
    result = await runPluginUploadInner(resolved, outDir, { ...deps, outcome }, mine);
  } catch (error) {
    // A failure AFTER the upload (a size-check verdict, a registration error) is reached whether or not the maps
    // made it: say which, on the error, for the callers (a joined call has no outcome of its own: the owner says).
    if (!outcome.joined && typeof error === 'object' && error !== null) {
      try {
        (error as { uploaded?: boolean }).uploaded = outcome.uploaded === true;
      } catch {
        // a frozen error cannot carry it: the callers then treat the upload as unconfirmed
      }
    }
    const confirmed = outcome.joined
      ? (error as { uploaded?: boolean } | null)?.uploaded === true
      : outcome.uploaded === true;
    // the upload failure is the one to report: a failed cleanup must not replace it
    await discard(confirmed).catch((failure: unknown) =>
      containRemovalFailure(failure, resolved.onError),
    );
    throw error;
  } finally {
    if (mine !== undefined) {
      const group = ownersByDir.get(key);
      group?.delete(mine);
      if (group?.size === 0) {
        ownersByDir.delete(key);
      }
    }
  }
  await discard(result?.uploaded === true);
  return result;
}

async function runPluginUploadInner(
  resolved: ResolvedPluginOptions,
  outDir: string,
  deps: {
    uploadSourcemaps?: typeof defaultUploadSourcemaps;
    resolveVcs?: typeof defaultResolveVcsMetadata;
    registerJsBuild?: typeof defaultRegisterJsBuild;
    /**
     * The build's phases so far (timings.ts). The run adds its own — the inject, upload and map deletion —
     * and registers the lot, so a hook that measured the build passes its timer here. Without one, only the
     * plugin's own phase exists, and no timings are sent (they would describe the upload, not the build).
     */
    timer?: BuildTimer;
    /** What the bundler says about this build — its production signal and configuration name. */
    bundler?: BundlerBuildContext;
    /**
     * Whether this output is a client or a server build (only Vite states it). A server output does not
     * register a second build when a client output of the same lineup does (build-lineup.ts).
     */
    role?: BuildRole;
    /** The Vite environment that wrote the output (build-lineup.ts: a builder flushes only its own). */
    owner?: object;
    /** The bundles were stamped inside the build (stamp-assets.ts); skip the post-emit inject. */
    preStamped?: boolean;
    /** Stamp a build that pins its script hashes, then re-write the hashes (see `UploadSourcemapsOptions.resealSri`). */
    resealSri?: boolean;
    /** Directories whose HTML / `.mjs` carry a copy of the hashes. */
    resealDirs?: readonly string[];
    /** Directories whose page pins are verified after the re-seal. */
    verifyDirs?: readonly string[];
    /** The bundles the in-build stamp wrote (relative to the output directory), for the on-disk re-check. */
    stampedBundles?: readonly string[];
    /** The in-build stamp's bundle -> map names, for the on-disk re-check. */
    stampedMaps?: Readonly<Record<string, string>>;
    /** The names this build emitted (relative to the output directory): what it may delete. */
    ownFiles?: readonly string[];
    /** Names other outputs of the same directory announced (their maps are theirs to upload and delete). */
    siblingOwnFiles?: readonly string[];
    /** An output of this directory that has maps already wrote and finished in this build. */
    siblingsHaveMaps?: boolean;
    /**
     * Register the build only: no stamp, upload or map deletion. For a caller that finds, after its outputs were
     * uploaded, that nobody registered the build (what a Turbopack server run does for a browser run that did not).
     */
    registerOnly?: boolean;
    /**
     * The build's own outputs (esbuild's metafile). The run then touches exactly these files, never joins another
     * run of the same directory, and registers from these bundles only.
     */
    files?: {
      scripts: readonly string[];
      maps: readonly string[];
      stylesheetMaps?: readonly string[];
      /** Forced maps the upload never handles (no stampable bundle): removed by the forced-maps cleanup only. */
      strayMaps?: readonly string[];
    };
    /**
     * The plugin itself turned this output's source maps on (the user's config had them off): they are its
     * temporary files, removed after the upload attempt whatever its outcome (forced-maps.ts).
     */
    forcedMaps?: boolean;
    /** A later build step reads this output back (Vite: a Nitro v3 service); its maps are kept (see `deleteMaps` in the caller). */
    intermediate?: boolean;
    /** Filled in by `runPluginUpload`: whether the upload step confirmed the maps (before registration). */
    outcome?: { uploaded?: boolean; joined?: boolean };
    /** Absolute paths of every file this build emitted, for `artifact_size`; else `ownFiles`, else the whole directory. */
    artifactFiles?: readonly string[];
    /** Measure this directory for `artifact_size` instead of `outDir` (Next: the server run registers the browser size). */
    artifactDir?: string;
  } = {},
  mine?: readonly string[],
): Promise<PluginRunResult | undefined> {
  // (the caller, runPluginUpload, has already returned for a disabled plugin)
  // One pipeline per output DIRECTORY. `writeBundle` fires once per OUTPUT, so a multi-output
  // config whose entries resolve to the same directory — `[{ dir: 'dist' }, { file: 'dist/legacy.js' }]`,
  // both `dist` — used to start two concurrent pipelines over one tree, with one deleting maps
  // while the other was still reading them. A concurrent caller JOINS the in-flight run and
  // gets its result; the entry is released on settle, so `vite build --watch` still uploads every rebuild.
  const dirKey0 = dirKey(outDir); // once: a directory created meanwhile must not change the key
  // A run over a build's OWN files (`deps.files`) neither joins nor is joined: it touches nothing another run
  // of the directory touches, so there is nothing to coordinate.
  // A caller that knows which files ITS output emitted (`ownFiles`) does not join: the in-flight run was
  // started with another output's names, and would treat this one's maps as "not produced by this build".
  // It WAITS for that run (no concurrent pipelines over one tree) and then runs itself.
  for (;;) {
    const inFlight = deps.files === undefined ? runsByDir.get(dirKey0) : undefined;
    if (inFlight === undefined) {
      break;
    }
    if (deps.ownFiles === undefined) {
      // (the owner's run, not ours: it records the upload outcome, and this call must not claim one)
      if (deps.outcome !== undefined) {
        deps.outcome.joined = true;
      }
      return inFlight;
    }
    await inFlight.catch(() => undefined);
  }
  const uploadSourcemaps = deps.uploadSourcemaps ?? defaultUploadSourcemaps;
  const registerJsBuild = deps.registerJsBuild ?? defaultRegisterJsBuild;
  // What `artifact_size` sums: the build's own files when the bundler names them (never a sibling's, never the
  // rest of a shared directory), otherwise everything under the output directory.
  const artifactFiles =
    deps.artifactFiles ?? deps.ownFiles?.map((name) => resolvePath(outDir, cutAtQuery(name)));
  const timer = deps.timer ?? new BuildTimer();
  const run = collectVcs(resolved, deps.resolveVcs).then(async (vcs): Promise<PluginRunResult> => {
    // `finally`: a failed upload (failOnError) still ends the phase, so a joiner or a retry sees it closed.
    const upload: UploadSourcemapsResult =
      deps.registerOnly === true
        ? { injected: false, uploaded: false, deletedMaps: [] }
        : await uploadSourcemaps({
            outDir,
            appToken: resolved.appToken,
            appVersion: resolved.appVersion,
            appBuild: resolved.appBuild,
            endpoint: resolved.endpoint,
            deleteMaps: resolved.deleteMaps,
            dryRun: resolved.dryRun,
            stripSourcesContent: resolved.stripSourcesContent,
            failOnError: resolved.failOnError,
            onNotice: notify(resolved),
            ...(deps.forcedMaps === true ? { forcedMaps: true } : {}),
            ...(deps.outcome !== undefined ? { outcome: deps.outcome } : {}),
            ...(resolved.onError !== undefined ? { onError: resolved.onError } : {}),
            // Omitted, not sent empty: absence is how the backend tells "no VCS context" from "known empty".
            ...(vcs !== undefined ? { vcs } : {}),
            // Omitted unless true, so the orchestrator's argument stays exactly what it was for every
            // build that did not take the in-build path.
            ...(deps.preStamped === true ? { preStamped: true } : {}),
            ...(deps.stampedBundles !== undefined ? { stampedBundles: deps.stampedBundles } : {}),
            ...(deps.stampedMaps !== undefined ? { stampedMaps: deps.stampedMaps } : {}),
            ...(deps.siblingsHaveMaps === true ? { siblingsHaveMaps: true } : {}),
            ...(deps.ownFiles !== undefined
              ? {
                  ownFiles: deps.ownFiles,
                  siblingOwnFiles: [
                    ...(deps.siblingOwnFiles ?? []),
                    ...[...ownersByDir].flatMap(([dir, group]) => {
                      const prefix = relativeUnder(dirKey0, dir);
                      return prefix === undefined
                        ? []
                        : [...group]
                            .filter((names) => names !== mine)
                            .flat()
                            .map((name) => (prefix === '' ? name : `${prefix}/${name}`));
                    }),
                  ],
                }
              : {}),
            ...(deps.files !== undefined ? { files: deps.files } : {}),
            ...(deps.resealSri === true ? { resealSri: true } : {}),
            ...(deps.resealDirs !== undefined ? { resealDirs: deps.resealDirs } : {}),
            ...(deps.verifyDirs !== undefined ? { verifyDirs: deps.verifyDirs } : {}),
          }).finally(timer.begin('bugsee:sourcemaps', 'bugsee', true));
    if (deps.outcome !== undefined) {
      deps.outcome.uploaded = upload.uploaded;
    }
    // AFTER the upload, because the build id is derived from the debug-ids its inject step stamps
    // into the bundles — and regardless of whether the maps made it, because a build exists either
    // way. It reads the ids from the bundles, not the maps, so the map deletion above cannot race it.
    // The package registration will name: the nearest package.json above the output, so two packages built in
    // one process never share a lineup. Read only when a role is stated (every other bundler skips the gate).
    // A build that will not register (`registerBuild: false`, a non-release build) states no role: skipped costs nothing.
    // A dry run registers nothing for real: it must not claim the lineup a real build of the same release registers.
    const role =
      deps.role !== undefined &&
      !resolved.dryRun &&
      resolveRegistration(
        resolved.registerBuild,
        deps.bundler ?? {},
        resolved.nodeEnv !== undefined ? { NODE_ENV: resolved.nodeEnv } : {},
      ).register
        ? deps.role
        : undefined;
    const packageId =
      role === undefined
        ? undefined
        : (resolved.packageId ??
          // A lookup that fails (a deleted working directory) must not fail the build: the lineup has no package.
          (await findPackageName(resolved.projectRoot ?? outDir).catch(() => undefined)));
    const lineup = JSON.stringify([
      resolved.appToken,
      resolved.endpoint,
      resolved.appVersion,
      resolved.appBuild,
      packageId,
      deps.bundler?.configuration,
    ]);
    // A role is stated: read the ids NOW, while the output is on disk (a held registration runs at the end of the
    // process, after a framework may have cleaned up). An output with no stamped bundle at all (an Astro client
    // pass without islands) is told apart (`empty`): it must not shadow a server output that has ids (build-lineup.ts).
    const roleIds =
      role === undefined
        ? undefined
        : await (deps.files !== undefined
            ? collectDebugIdsOf(deps.files.scripts)
            : collectDebugIds(outDir));
    // The size is read NOW for the same reason: a held registration may run after the directory is gone. The number
    // is what `registerJsBuild` would have measured (same directory, same files), carried instead of re-read.
    const roleSize =
      role === undefined
        ? undefined
        : // A size that cannot be measured is a field left out, never a failed run (as in registerJsBuild).
          await measureArtifactSize(deps.artifactDir ?? outDir, artifactFiles).catch(
            /* v8 ignore next -- measureArtifactSize swallows every read failure itself; defensive only */
            () => undefined,
          );
    // A client-consumer environment other than the default `client` (SvelteKit's service worker, which is still built
    // when every page has `csr = false` and the client is not) is no better a record than an empty client: it must
    // not drop a waiting server output that has ids.
    const ownerName = (deps.owner as { name?: unknown } | undefined)?.name;
    const secondaryClient =
      role === 'client' && typeof ownerName === 'string' && ownerName !== 'client';
    const build = await gateRegistration(
      lineup,
      role,
      () =>
        registerJsBuild({
          outDir,
          appToken: resolved.appToken,
          appVersion: resolved.appVersion,
          appBuild: resolved.appBuild,
          endpoint: resolved.endpoint,
          setting: resolved.registerBuild,
          sizeCheck: resolved.sizeCheck,
          // The integration's plugin version sits under what the bundler hook reported; its framework sits over it.
          bundler: {
            ...(resolved.pluginVersion !== undefined
              ? { pluginVersion: resolved.pluginVersion }
              : {}),
            ...deps.bundler,
            // An integration's explicit framework outranks one a bundler hook detected.
            ...(resolved.framework !== undefined ? { framework: resolved.framework } : {}),
          },
          ...(artifactFiles !== undefined ? { artifactFiles } : {}),
          ...(deps.artifactDir !== undefined ? { artifactDir: deps.artifactDir } : {}),
          ...(role !== undefined ? { measureArtifactSize: async () => roleSize } : {}),
          ...(roleIds !== undefined
            ? { collectDebugIds: async () => roleIds }
            : deps.files !== undefined
              ? { collectDebugIds: () => collectDebugIdsOf(deps.files?.scripts ?? []) }
              : {}),
          env: resolved.nodeEnv !== undefined ? { NODE_ENV: resolved.nodeEnv } : {},
          // The package that selected the lineup: a deferred registration must not look it up again (the output's
          // manifest may be gone by then).
          ...(resolved.packageId !== undefined ? { packageIdFixed: true } : {}),
          ...(packageId !== undefined
            ? { packageId }
            : resolved.packageId !== undefined
              ? { packageId: resolved.packageId }
              : {}),
          // The nearest package.json above the OUTPUT names the package that built it. The process cwd
          // does not: in a monorepo it is usually the workspace root. It is also the one input here that
          // cannot throw, where `process.cwd()` can (see `projectRoot` on ResolvedPluginOptions).
          projectRoot: resolved.projectRoot ?? outDir,
          // The dependency list belongs to the app the BUNDLER built; the package id stays on `projectRoot`.
          ...(resolved.bundlerRoot !== undefined ? { dependenciesRoot: resolved.bundlerRoot } : {}),
          dependencies: resolved.dependencies,
          ...(resolved.packageManagerAgent !== undefined
            ? { packageManagerAgent: resolved.packageManagerAgent }
            : {}),
          ...(vcs !== undefined ? { vcs } : {}),
          // Complete as far as it goes: registration is the last thing the run does, so the plugin's own phase is in.
          timings: timer.tasks(),
          onNotice: notify(resolved),
          dryRun: resolved.dryRun,
          failOnError: resolved.failOnError,
          ...(resolved.onError !== undefined ? { onError: resolved.onError } : {}),
        }),
      roleIds?.length === 0 || secondaryClient,
      deps.owner,
    );
    return { ...upload, ...(build !== undefined ? { build } : {}) };
  });
  // The ORIGINAL promise is stored, so a joiner sees the same outcome — including the same failure. The
  // cleanup rides a separate, already-handled chain: storing `run.finally(…)` instead would create a
  // DERIVED promise that nobody awaits, and a failed run would surface as an unhandled rejection.
  //
  // `finally`, not `then`: a failed run must free the slot too, or every later build of that directory
  // would be blocked by a corpse.
  //
  // ORDERING NOTE (measured, not assumed): the slot is freed BEFORE a caller awaiting `run` resumes —
  // `await runPluginUpload(...)` observes `slot-freed -> caller-resumed`. That is what makes a
  // sequential caller (watch mode) find the slot free on its next call. It holds because this function
  // is `async` and so adds a thenable-adoption tick; the non-async variant reverses the two, leaving
  // the slot still held when the caller resumes. Not the pure refactor it looks like.
  if (deps.files !== undefined) {
    return run;
  }
  runsByDir.set(dirKey0, run);
  void run
    .catch(() => undefined)
    .finally(() => {
      runsByDir.delete(dirKey0);
    });
  return run;
}

/**
 * Collect the build's VCS metadata, absorbing every failure.
 *
 * A commit SHA is a *nice-to-have* enrichment of a source-map upload; the maps themselves are the point.
 * So a resolver that threw must not stop the upload, let alone the build.
 */
async function collectVcs(
  resolved: ResolvedPluginOptions,
  resolveVcs: typeof defaultResolveVcsMetadata = defaultResolveVcsMetadata,
): Promise<VcsMetadata | undefined> {
  if (!resolved.vcs) {
    // Short-circuited HERE as well as inside the resolver, so a disabled feature resolves no cwd,
    // spawns nothing and cannot fail for any reason at all.
    return undefined;
  }
  // `process.cwd()` is reached only now — inside the try, on the contained path. See the note on
  // `ResolvedPluginOptions.projectRoot`.
  let projectRoot: string;
  try {
    projectRoot = resolved.projectRoot ?? process.cwd();
  } catch {
    return undefined;
  }
  try {
    const vcs = await resolveVcs({
      projectRoot,
      enabled: true,
      ...(resolved.commit !== undefined ? { commit: resolved.commit } : {}),
      allowDirtyCommit: resolved.allowDirtyCommit,
      onNotice: notify(resolved),
      // EMPTY on purpose. The env was already consulted by `resolvePluginOptions` above, and letting
      // the resolver fall back to `process.env` would let an ambient BUGSEE_BUILD_COMMIT defeat an
      // injected env — the very duplication the note on `commit` says is being avoided.
      env: {},
    });
    if (resolved.dryRun) {
      // The documented way to confirm capture works. Without it a dry run prints nothing about the
      // VCS metadata at all, which for a CAPTURE-ONLY feature leaves a user no way to tell whether it
      // did anything — the plugin discards `uploadSourcemaps`' return value.
      notify(resolved)(
        vcs === undefined
          ? 'no VCS metadata was captured for this build'
          : `captured VCS metadata: ${JSON.stringify(vcs)}`,
      );
    }
    return vcs;
  } catch {
    return undefined;
  }
}

/**
 * The plugin's notice sink: a user-actionable message, distinct from a contained FAILURE.
 *
 * Deliberately NOT `onError`. That option is documented as "where a contained failure is reported" and
 * everywhere else receives an `Error`, so hosts do `e.message`, `e.stack`, `e instanceof Error`, or
 * fail their pipeline on a non-empty list. Feeding a plain informational string about a dirty working
 * tree into it would break all four.
 */
export function notify(
  resolved: Pick<ResolvedPluginOptions, 'onNotice'>,
): (message: string) => void {
  return (message) => {
    const text = `[bugsee] ${message}`;
    try {
      if (resolved.onNotice !== undefined) {
        resolved.onNotice(text);
        return;
      }
      console.warn(text);
    } catch {
      // GUARDED HERE, not only inside the resolver. The resolver wraps its own `notice()` calls, but
      // the dry-run diagnostic above calls this sink DIRECTLY, inside the try whose catch discards the
      // metadata — so a throwing host logger cost the caller the whole VcsMetadata object rather than
      // one message, which is the exact trade the resolver's contract says never to make.
    }
  };
}
