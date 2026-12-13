// @bugsee/bundler-plugin-core — shared bundler-plugin engine. Collects build context and drives the Rust
// `bugsee-cli` (sourcemaps inject + debug-files upload). Consumed by @bugsee/vite-plugin / @bugsee/webpack-plugin.

export {
  APP_BUILD_DEFINE,
  APP_VERSION_DEFINE,
  appIdentityDefines,
  CI_COMMIT_ENV_VARS,
  findAppIdentity,
  findPackageVersion,
} from './app-identity';
export { deriveBuildUuid } from './build-id';
export {
  BUILD_METADATA_LIMITS,
  type BuildComponent,
  type BuildMetadata,
  type BuildMetadataContext,
  detectViteFramework,
  formatBuildSdk,
  formatBuildSystem,
  installedPackageVersion,
  ownPackageVersion,
  resolveBuildMetadata,
  resolveMachineLabel,
} from './build-metadata';
export {
  type CollectDependenciesInput,
  type CollectDependenciesResult,
  collectBuildDependencies,
  DEFAULT_DEPENDENCIES_MAX_COUNT,
  DEFAULT_DEPENDENCIES_SCOPE,
  type DependenciesPayload,
  type DependenciesSummary,
  type DependencyScope,
} from './deps';
export {
  DOCTOR_CHECK_IDS,
  DOCTOR_SCHEMA_VERSION,
  type DoctorCheckId,
  type DoctorFinding,
  type DoctorOptions,
  type DoctorReport,
  type DoctorSeverity,
  diagnoseBuildOutput,
  doctorExitCode,
  formatDoctorReport,
} from './doctor';
export {
  BUILD_PLUGIN_ENV_FILE,
  type EnvFileResult,
  loadBuildPluginEnv,
  mergeBuildPluginEnv,
} from './env-file';
export {
  defaultDeleteMapFiles,
  type RunFn,
  type UploadSourcemapsOptions,
  type UploadSourcemapsResult,
  uploadSourcemaps,
} from './orchestrate';
export {
  bugseeEsbuildPlugin,
  bugseeRollupPlugin,
  bugseeRspackPlugin,
  bugseeUnplugin,
  bugseeUnpluginFactory,
  type OutputLike,
  resolveOutputDir,
} from './plugin';
export {
  type BundlerBuildContext,
  type JsBuildPayload,
  type RegisterBuildSetting,
  type RegisterJsBuildOptions,
  type RegisterJsBuildResult,
  registerJsBuild,
  SizeCheckError,
  type SizeCheckReport,
} from './register-build';
export {
  type BugseePluginOptions,
  type BuildDependenciesOptions,
  notify,
  type PluginRunResult,
  type ResolvedIdentity,
  type ResolvedPluginOptions,
  resolveIdentity,
  resolvePluginOptions,
  runPluginUpload,
} from './resolve';
export {
  BugseeCliError,
  type BugseeCliPackage,
  type EnvRecord,
  type RunBugseeCliOptions,
  resolveBugseeCli,
  runBugseeCli,
  type SpawnFn,
  type SpawnResult,
  spawnProcess,
} from './run-cli';
export {
  evaluateSizeCheck,
  type ResolvedSizeCheck,
  resolveSizeCheck,
  type SizeCheckOptions,
  type SizeCheckResult,
  type SizeCheckThresholds,
} from './size-check';
export {
  findIntegrityMismatches,
  findSriProtectedScripts,
  findStaleDigests,
  findStaleServiceWorkerEntries,
  hasDigestTokens,
  hasServiceWorkerManifest,
  listResealFiles,
  resealIntegrity,
  type ScriptDigests,
  type SriProtectedScript,
  snapshotScriptDigests,
} from './sri';
export { type AssetStore, type StampAssetsOptions, stampAssets } from './stamp-assets';
export { cutAtQuery, isFencedPath } from './stamp-files';
export {
  BuildTimer,
  buildTimingsPayload,
  TIMING_CATEGORIES,
  type TimedTask,
  type TimingCategory,
  type TimingsPayload,
  type TimingsSidecar,
  type TimingsSummary,
} from './timings';
export {
  isWorkingTreeDirty,
  type ResolveVcsMetadataOptions,
  resolveCommitOverride,
  resolveVcsMetadata,
  type VcsMetadata,
} from './vcs';
