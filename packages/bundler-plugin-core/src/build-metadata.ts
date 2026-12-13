// The `build_metadata` of a build registration — the same provenance block the Android Gradle plugin and the iOS
// agent send, which the Builds page shows in its metadata panel. Wire contract: docs/design/web-build-registration.md.
//
//   machine               the CI runner (`github-actions:<runner>`) or the host — resolved by `bugsee-cli
//                         build-env machine-label`, the SAME cascade as Android's BuildMachineResolver; this is
//                         never reimplemented here
//   plugin_version        the version of the @bugsee plugin package that ran
//   build_system_version  `<bundler> <version>`: `vite 7.1.3`, `webpack 5.101.0`, `turbopack (next 16.0.1)`
//   build_sdk_version     the framework and the runtime, `;`-joined: `next 16.0.1; node 22.20.0`
//
// A value that is not known is OMITTED, never guessed. `timings` is not sent (a separate feature).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type RunBugseeCliOptions, runBugseeCli, type SpawnResult } from './run-cli';
import type { TimingsSummary } from './timings';

/** A named, versioned tool: a bundler or a framework. */
export interface BuildComponent {
  /** `vite`, `rollup`, `webpack`, `rspack`, `esbuild`, `turbopack`, `angular-cli`, `next`, `nuxt`, `angular`. */
  name: string;
  /** Absent when the tool did not report one — the component is then left out of the metadata. */
  version?: string;
  /** The tool that ships this one when it has no version of its own: Turbopack is versioned with `next`. */
  via?: string;
}

/** What a build says about itself, beyond production / configuration. */
export interface BuildMetadataContext {
  buildSystem?: BuildComponent;
  framework?: BuildComponent;
  /** The `@bugsee` plugin package that ran. Default: this core's own version. */
  pluginVersion?: string;
}

/** The registration's `build_metadata`: snake_case because it IS the wire. */
export interface BuildMetadata {
  machine?: string;
  plugin_version?: string;
  build_system_version?: string;
  build_sdk_version?: string;
  /** The inline timings summary (timings.ts); the `timings.json` sidecar rides `--timings`. */
  timings?: TimingsSummary;
}

/** The appserver's per-field caps (`BuildMetadataSchema`): it truncates beyond them, so stay inside. */
export const BUILD_METADATA_LIMITS = {
  machine: 255,
  plugin_version: 64,
  build_system_version: 32,
  build_sdk_version: 64,
} as const;

/** Wall-clock budget for `bugsee-cli build-env machine-label` (a hostname lookup at worst). */
export const MACHINE_LABEL_TIMEOUT_MS = 10_000;

type RunCli = (args: string[], options: RunBugseeCliOptions) => Promise<SpawnResult>;

const present = (value: string | undefined): value is string =>
  value !== undefined && value.trim() !== '';

/** `name version`, or `name (via version)`; undefined when the version is unknown. */
function describe(component: BuildComponent | undefined): string | undefined {
  if (component === undefined || !present(component.version)) {
    return undefined;
  }
  const version = component.version.trim();
  return present(component.via)
    ? `${component.name} (${component.via} ${version})`
    : `${component.name} ${version}`;
}

/**
 * The first candidate that fits `max`: the longer, more explicit form degrades to a shorter one. A version is
 * never cut mid-way (that would be a value nobody reported): when nothing fits, it is left out.
 */
function fit(candidates: Array<string | undefined>, max: number): string | undefined {
  return candidates.find((c): c is string => c !== undefined && c.length <= max);
}

/** `<bundler> <version>`; a bundler shipped inside a framework falls back to `<bundler>/<framework> <version>` when long. */
export function formatBuildSystem(component: BuildComponent | undefined): string | undefined {
  return fit(
    [
      describe(component),
      // Shorter, and still says whose version it is: `turbopack/next 16.0.1-canary.12`.
      component?.via !== undefined && present(component.via) && present(component.version)
        ? `${component.name}/${component.via} ${component.version.trim()}`
        : undefined,
    ],
    BUILD_METADATA_LIMITS.build_system_version,
  );
}

/** `<framework> <version>; <runtime> <version>` (`node`, or `bun`), or just the runtime without a framework. */
export function formatBuildSdk(
  framework: BuildComponent | undefined,
  nodeVersion: string | undefined,
  runtime = 'node',
): string | undefined {
  const runtimePart = present(nodeVersion) ? `${runtime} ${nodeVersion.trim()}` : undefined;
  const frameworkPart = describe(framework);
  // Whole parts only: a framework that does not fit is dropped, leaving the runtime.
  return fit(
    [
      [frameworkPart, runtimePart].filter((part) => part !== undefined).join('; ') || undefined,
      runtimePart,
    ],
    BUILD_METADATA_LIMITS.build_sdk_version,
  );
}

/** The CI-aware machine label from `bugsee-cli build-env machine-label`; undefined when it cannot be had. */
export async function resolveMachineLabel(
  run: RunCli = runBugseeCli,
  cwd?: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await run(['build-env', 'machine-label'], {
      timeoutMs: MACHINE_LABEL_TIMEOUT_MS,
      ...(cwd !== undefined ? { cwd } : {}),
    });
    const label = stdout.trim();
    return label === '' ? undefined : label.slice(0, BUILD_METADATA_LIMITS.machine);
  } catch {
    // An old CLI without the subcommand, a timeout: the build registers without a machine, never fails.
    return undefined;
  }
}

export interface ResolveBuildMetadataOptions {
  context: BuildMetadataContext;
  /** This package's own version, the default `plugin_version`. Default: read from this package's manifest. */
  defaultPluginVersion?: string | undefined;
  /** The Node.js the build ran on. Default: `process.versions.node`; an empty string leaves it out. */
  nodeVersion?: string | undefined;
  run?: RunCli;
  cwd?: string;
}

/** Assemble `build_metadata`; `undefined` when nothing is known. Never throws. */
export async function resolveBuildMetadata(
  options: ResolveBuildMetadataOptions,
): Promise<BuildMetadata | undefined> {
  const { context } = options;
  const machine = await resolveMachineLabel(options.run, options.cwd);
  const pluginVersion =
    context.pluginVersion ?? options.defaultPluginVersion ?? ownPackageVersion();
  const buildSystem = formatBuildSystem(context.buildSystem);
  // Bun reports the Node version it merely claims compatibility with in `process.versions.node`: name Bun itself.
  const bun = process.versions.bun;
  const sdk =
    options.nodeVersion === undefined && present(bun)
      ? formatBuildSdk(context.framework, bun, 'bun')
      : formatBuildSdk(context.framework, options.nodeVersion ?? process.versions.node);
  const metadata: BuildMetadata = {
    ...(machine !== undefined ? { machine } : {}),
    // Whole or absent, like the other versions: a cut version is one nobody reported.
    ...(present(pluginVersion) &&
    pluginVersion.trim().length <= BUILD_METADATA_LIMITS.plugin_version
      ? { plugin_version: pluginVersion.trim() }
      : {}),
    ...(buildSystem !== undefined ? { build_system_version: buildSystem } : {}),
    ...(sdk !== undefined ? { build_sdk_version: sdk } : {}),
  };
  return Object.keys(metadata).length === 0 ? undefined : metadata;
}

/**
 * The version of `pkg` installed for the project at `from`: the nearest `node_modules/<pkg>/package.json` walking
 * up (what Node's own resolution would find, without being blocked by an `exports` map that hides package.json).
 * Undefined when it is not installed or unreadable.
 */
export function installedPackageVersion(pkg: string, from: string): string | undefined {
  let dir = resolve(from);
  for (;;) {
    const manifest = join(dir, 'node_modules', pkg, 'package.json');
    if (existsSync(manifest)) {
      try {
        const version: unknown = JSON.parse(readFileSync(manifest, 'utf8')).version;
        return typeof version === 'string' && version !== '' ? version : undefined;
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * The version of a package from the nearest manifest ABOVE the calling module. Give it that module's `{ url: import.meta.url,
 * dir: __dirname }` (the CommonJS build, where esbuild turns `import.meta.url` into `undefined`, has only the latter). With the
 * defaults, this very package. It walks up because the file sits in `src/` in the monorepo and in `dist/` once built.
 * Never throws: with no location, or no manifest, the version is unknown.
 */
export function ownPackageVersion(
  name = '@bugsee/bundler-plugin-core',
  location: { url?: string; dir?: string } = {
    url: import.meta.url,
    dir: typeof __dirname === 'string' ? __dirname : undefined,
  },
): string | undefined {
  let start: string | undefined = location.dir;
  try {
    if (location.url !== undefined) {
      start = dirname(fileURLToPath(location.url));
    }
  } catch {
    // Not a file URL: the directory is all there is.
  }
  for (let dir = start, depth = 0; dir !== undefined && depth < 5; dir = dirname(dir), depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (manifest.name === name) {
        return manifest.version;
      }
    } catch {
      // No manifest at this level: keep walking.
    }
  }
  return undefined;
}

/** A framework that registers through a plain Vite plugin: its plugin names, and the package whose version it is. */
const VITE_FRAMEWORKS: Array<{ name: string; pkg: string; owns: (plugin: string) => boolean }> = [
  { name: 'sveltekit', pkg: '@sveltejs/kit', owns: (p) => p.startsWith('vite-plugin-sveltekit-') },
  { name: 'astro', pkg: 'astro', owns: (p) => p.startsWith('astro:') },
  { name: 'nuxt', pkg: 'nuxt', owns: (p) => p.startsWith('nuxt:') },
  {
    name: 'react-router',
    pkg: '@react-router/dev',
    owns: (p) =>
      p === 'react-router' ||
      p.startsWith('react-router:') ||
      p === 'react-router/rsc' ||
      p.startsWith('react-router/rsc/'),
  },
  {
    name: 'remix',
    pkg: '@remix-run/dev',
    owns: (p) =>
      ['remix', 'remix-dot-server', 'remix-route-exports', 'remix-virtual-modules'].includes(p),
  },
];

/**
 * The meta-framework behind a Vite build, from the plugin names in the RESOLVED config (each framework registers
 * its own, the evidence that it drove this build) and the version installed for the project at `root`. Evidence-based:
 * undefined when no framework, more than one, or no installed version is found, never a guess.
 */
export function detectViteFramework(
  plugins: ReadonlyArray<{ name?: unknown }> | undefined,
  root: string | undefined,
): BuildComponent | undefined {
  if (root === undefined) {
    return undefined;
  }
  const names = (plugins ?? []).flatMap((p) => (typeof p?.name === 'string' ? [p.name] : []));
  const found = VITE_FRAMEWORKS.filter((f) => names.some(f.owns));
  const only = found.length === 1 ? found[0] : undefined;
  const version = only === undefined ? undefined : installedPackageVersion(only.pkg, root);
  return only !== undefined && version !== undefined ? { name: only.name, version } : undefined;
}
