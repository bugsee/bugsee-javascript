// Source-map upload for the Nitro SERVER output. The Vite plugin only ever sees the Vite builds (client + the
// SSR entry): Nitro re-bundles the server with its own Rollup, so every route / plugin / Nitro chunk it writes
// (`.output/server/chunks/**`) never passes through a Vite plugin and was left unstamped, its map neither
// uploaded nor deleted, with a green build (#260). This runs the same upload over the FINISHED server output
// from Nitro's `compiled` hook — the post-build shape `@bugsee/nextjs` uses for Turbopack — so every bundle
// that has a map is stamped, its map uploaded and (by `deleteMaps`) removed.
import {
  type BugseePluginOptions,
  loadBuildPluginEnv,
  mergeBuildPluginEnv,
  ownPackageVersion,
  type ResolvedPluginOptions,
  resolveIdentity,
  resolvePluginOptions,
  runPluginUpload,
  SizeCheckError,
} from '@bugsee/bundler-plugin-core';

/** The slice of Nitro the upload reads. */
export interface CompiledNitroLike {
  options: { dev?: boolean; static?: boolean; output?: { serverDir?: string } };
}

/** Seams for tests. */
export interface ServerSourceMapsDeps {
  upload?: typeof runPluginUpload;
  env?: Record<string, string | undefined>;
}

/** What the module option accepts: `true` for the defaults, or the plugin options. */
export type SourceMapsOption = boolean | BugseePluginOptions;

/** Resolve the plugin options once, at module-setup time, from the project directory . */
export function resolveServerSourceMaps(
  option: SourceMapsOption | undefined,
  appToken: string,
  rootDir: string | undefined,
  deps: ServerSourceMapsDeps = {},
  /** The Nuxt this build runs under (`@nuxt/kit` `getNuxtVersion`), for `build_metadata`. */
  nuxtVersion?: string,
): ResolvedPluginOptions | undefined {
  if (option === undefined || option === false) {
    return undefined;
  }
  const given = option === true ? {} : option;
  const { values, problem } =
    given.disabled === true ? { values: {}, problem: undefined } : loadBuildPluginEnv(rootDir);
  if (problem !== undefined) {
    try {
      (given.onNotice ?? console.warn)(`[bugsee] ${problem}`);
    } catch {
      // A throwing host logger must not cost the build.
    }
  }
  const merged = mergeBuildPluginEnv(deps.env ?? process.env, values);
  // Precedence: `sourceMaps.appToken`, then BUGSEE_APP_TOKEN (env / env file), then the runtime token above.
  let base = resolvePluginOptions(given, merged);
  if (base.appToken === '' && !given.disabled) {
    base = resolvePluginOptions({ ...given, appToken }, merged);
  }
  return {
    ...base,
    // Identity from the Nuxt project (not the process cwd, which in a monorepo is the workspace root).
    ...resolveIdentity(given, merged, rootDir),
    projectRoot: base.projectRoot ?? rootDir,
    // Build provenance (`build_metadata`): the Nuxt this ran under and the @bugsee/nuxt that drove it. Nitro
    // states no version of its own, so the build system is left out rather than guessed.
    framework: given.framework ?? { name: 'nuxt', version: nuxtVersion },
    pluginVersion:
      given.pluginVersion ??
      ownPackageVersion('@bugsee/nuxt', {
        url: import.meta.url,
        dir: typeof __dirname === 'string' ? __dirname : undefined,
      }),
  };
}

/** The Nitro `compiled` handler: stamp, upload and delete for the finished server output. Never throws unless
 *  `failOnError` is set or the size check FAILs (a telemetry step must not be able to break a deploy; a configured size
 *  threshold is meant to). */
export function createCompiledHandler(
  resolved: ResolvedPluginOptions,
  deps: ServerSourceMapsDeps = {},
): (nitro: CompiledNitroLike) => Promise<void> {
  const upload = deps.upload ?? runPluginUpload;
  return async (nitro) => {
    const dir = nitro.options.output?.serverDir;
    // `compiled` also fires on every dev rebuild: a dev server must not upload or delete anything.
    // A static build (`nuxi generate`) never writes the server dir.
    if (
      nitro.options.dev === true ||
      nitro.options.static === true ||
      dir === undefined ||
      !resolved.enabled
    ) {
      return;
    }
    try {
      await upload(resolved, dir, { bundler: { isProduction: true, configuration: 'production' } });
    } catch (error) {
      // A size-check FAIL is the one verdict meant to fail the build, whatever `failOnError` says.
      if (resolved.failOnError || error instanceof SizeCheckError) {
        throw error;
      }
      try {
        (
          resolved.onError ??
          ((e: unknown) => console.warn(`[bugsee] server source-map upload skipped: ${String(e)}`))
        )(error);
      } catch {
        // A throwing host logger must not cost the build.
      }
    }
  };
}
