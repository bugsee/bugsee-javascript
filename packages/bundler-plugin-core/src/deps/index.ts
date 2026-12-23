// Collect the dependency list of the package a bundler built, from whichever lockfile its project uses.
//
//   discover the lockfile -> parse it -> walk the built package's graph -> `dependencies.json` + summary
//
// Build tooling, so `node:fs` / `node:child_process` are fine here. The one rule that matters: this NEVER
// throws. A missing, stale or unreadable lockfile is a skipped sidecar with a reason, not a failed build.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { parseBunLockfile } from './bun-lock';
import { collectDependencies, type DependencyScope } from './collect';
import { discoverLockfile, findPackageDir, findWorkspaces, readManifest } from './discover';
import { LockfileError, type Manifest, type ParsedLockfile, type WorkspacePackage } from './model';
import { parseNpmLockfile } from './npm-lock';
import { buildDependenciesPayload, type DependenciesPayload } from './payload';
import { parsePnpmLockfile } from './pnpm-lock';
import { posixDir } from './spec';
import {
  catalogNeedsEnvironment,
  parseYarnBerryLockfile,
  parseYarnCatalogs,
  yarnrcInjectsFiles,
} from './yarn-berry';
import { parseYarnClassicLockfile } from './yarn-classic';

export type { DependencyScope } from './collect';
export type { DependenciesPayload, DependenciesSummary } from './payload';

export const DEFAULT_DEPENDENCIES_SCOPE: DependencyScope = 'runtime';
/** The cap the worker's own ceiling (100 000 entries) leaves room for; the same default as Android. */
export const DEFAULT_DEPENDENCIES_MAX_COUNT = 5000;

const execFileAsync = promisify(execFile);

function bunLockbWithoutBun(file: string): string {
  return `${file} is Bun's binary lockfile, which can only be read through \`bun\` (\`bun bun.lockb\`), and \`bun\` is not on PATH. Install Bun, or move to the text lockfile (\`bun install --save-text-lockfile\`).`;
}

export interface CollectDependenciesInput {
  /** Where the walk up to the package's package.json starts: the project root, else the build output. */
  from: string;
  /**
   * The start the build had before the bundler's own directory was known (`projectRoot`, else the output). `from`
   * only wins when its package is that package or lies inside it: a bundler that merely reports the process
   * working directory (webpack's default `context`, esbuild's default) says nothing about the app, and in a
   * monorepo that is the workspace root, an ANCESTOR of the app the output belongs to.
   */
  fallbackFrom?: string;
  scope: DependencyScope;
  maxCount: number;
  env: { npm_config_user_agent?: string };
  now?: () => Date;
  /** Prints a binary `bun.lockb` as a Yarn v1 lockfile (`bun bun.lockb`); injectable for tests. */
  runBun?: (cwd: string) => Promise<string>;
}

export type CollectDependenciesResult =
  | {
      collected: true;
      payload: DependenciesPayload;
      lockfile: string;
      /** The package directory the list was read for. */
      packageDir?: string;
      warnings?: string[];
    }
  | { collected: false; reason: string };

async function defaultRunBun(cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('bun', ['bun.lockb'], {
    cwd,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/**
 * The environment Yarn interpolates `.yarnrc.yml` values against: `process.env`, overridden by the files of
 * `injectEnvironmentFiles` (default `.env.yarn`, any dotenv syntax, settable from any rc file of the directory chain, the home folder, or the
 * environment; the default file is relative to where Yarn ran, so any ancestor's counts). Those files are not parsed here: when one may be in play there is no reliable environment (`null`), so a
 * value that refers to a variable is dropped (precision) instead of taking a possibly different `process.env` value.
 */
async function yarnRcEnv(dir: string): Promise<Record<string, string | undefined> | null> {
  // Yarn merges the rc files of EVERY ancestor directory and of the home folder, matches `yarn_*` variables
  // case-insensitively, and can read the rc files under another name (`YARN_RC_FILENAME`)
  if (
    Object.keys(process.env).some((key) =>
      /^yarn_(?:inject_environment_files|rc_filename)$/i.test(key),
    )
  ) {
    return null;
  }
  const dirs: string[] = [];
  try {
    dirs.push(homedir());
  } catch {
    return null; // no home folder to look in (an arbitrary uid in a container): its rc file cannot be ruled out
  }
  for (let at = dir; ; at = dirname(at)) {
    dirs.push(at);
    if (dirname(at) === at) {
      break;
    }
  }
  for (const where of dirs) {
    const found = await Promise.all(
      ['.env.yarn', '.yarnrc.yml'].map((name) =>
        readFile(join(where, name), 'utf8').then(
          (text) => (name === '.env.yarn' ? 'present' : text),
          () => '',
        ),
      ),
    );
    if (found[0] === 'present' || yarnrcInjectsFiles(found[1] as string)) {
      return null;
    }
  }
  return { ...process.env };
}

/** Collect the build's npm dependency list. Never throws: every problem comes back as `reason`. */
export async function collectBuildDependencies(
  input: CollectDependenciesInput,
): Promise<CollectDependenciesResult> {
  try {
    return await collect(input);
  } catch (error) {
    return { collected: false, reason: `could not read the lockfile: ${String(error)}` };
  }
}

async function collect(input: CollectDependenciesInput): Promise<CollectDependenciesResult> {
  let packageDir = await findPackageDir(input.from);
  if (input.fallbackFrom !== undefined) {
    const fallbackDir = await findPackageDir(input.fallbackFrom);
    const inside =
      packageDir !== undefined &&
      fallbackDir !== undefined &&
      !relative(fallbackDir, packageDir).startsWith('..') &&
      !isAbsolute(relative(fallbackDir, packageDir));
    if (fallbackDir !== undefined && !inside) {
      packageDir = fallbackDir;
    }
  }
  if (packageDir === undefined) {
    return { collected: false, reason: 'no package.json found above the project root' };
  }
  const manifest: Manifest = (await readManifest(packageDir)) ?? {};
  const lock = await discoverLockfile(packageDir, input.env, manifest.packageManager);
  if (lock === undefined) {
    return {
      collected: false,
      reason: 'no lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock) found',
    };
  }

  let parsed: ParsedLockfile;
  try {
    const rootManifest = (await readManifest(lock.dir)) ?? {};
    const workspaces: () => Promise<WorkspacePackage[]> = () =>
      findWorkspaces(lock.dir, rootManifest);
    if (lock.file.endsWith('.lockb')) {
      let printed: string;
      try {
        printed = await (input.runBun ?? defaultRunBun)(lock.dir);
      } catch (error) {
        const missing = (error as { code?: unknown }).code === 'ENOENT';
        return {
          collected: false,
          reason: missing
            ? bunLockbWithoutBun(lock.file)
            : `\`bun bun.lockb\` failed for ${lock.file}: ${String(error)}`,
        };
      }
      parsed = parseYarnClassicLockfile(printed, await workspaces());
    } else {
      const text = await readFile(lock.file, 'utf8');
      switch (lock.manager) {
        case 'npm':
          parsed = parseNpmLockfile(text);
          break;
        case 'pnpm':
          parsed = parsePnpmLockfile(text);
          break;
        case 'bun':
          parsed = parseBunLockfile(text);
          break;
        case 'yarn': {
          const yarnrc = /^__metadata:/m.test(text)
            ? await readFile(join(lock.dir, '.yarnrc.yml'), 'utf8').catch(() => '')
            : '';
          parsed = /^__metadata:/m.test(text)
            ? parseYarnBerryLockfile(
                text,
                await workspaces(),
                // the environment is only looked at when a parsed catalog value refers to it; otherwise it is `null`, never an
                // empty one that would let a fallback win
                parseYarnCatalogs(
                  yarnrc,
                  catalogNeedsEnvironment(yarnrc) ? await yarnRcEnv(lock.dir) : null,
                ),
                rootManifest.resolutions,
              )
            : parseYarnClassicLockfile(text, await workspaces());
          break;
        }
      }
    }
  } catch (error) {
    if (error instanceof LockfileError) {
      return { collected: false, reason: `${lock.file} is not readable: ${error.message}` };
    }
    throw error;
  }

  const importerDir = posixDir(relative(lock.dir, packageDir));
  const { entries, truncated, unresolved, missingRequired } = collectDependencies(
    parsed,
    importerDir,
    manifest,
    {
      scope: input.scope,
      maxCount: input.maxCount,
    },
  );
  const declared =
    Object.keys(manifest.dependencies ?? {}).length +
    Object.keys(manifest.optionalDependencies ?? {}).length +
    (input.scope === 'all' ? Object.keys(manifest.devDependencies ?? {}).length : 0);
  if (entries.length === 0 && !truncated && declared > 0) {
    return {
      collected: false,
      reason: `${lock.file} does not list any dependency this package declares (is the lockfile out of date?)`,
    };
  }
  const warnings: string[] = [];
  if (lock.ambiguity !== undefined) {
    warnings.push(
      `several lockfiles found (${[lock.ambiguity.chosen, ...lock.ambiguity.others].join(', ')}); using ${lock.ambiguity.chosen}. Set "packageManager" in package.json to choose.`,
    );
  }
  if (unresolved.length > 0) {
    warnings.push(
      `${unresolved.length} declared dependenc${unresolved.length === 1 ? 'y is' : 'ies are'} not in ${lock.file} (${unresolved.slice(0, 5).join(', ')}${unresolved.length > 5 ? ', …' : ''}), so the list may be incomplete. Is the lockfile out of date?`,
    );
  }
  if (missingRequired.length > 0) {
    warnings.push(
      `${missingRequired.length} required transitive dependenc${missingRequired.length === 1 ? 'y is' : 'ies are'} not in ${lock.file} (${missingRequired.slice(0, 5).join(', ')}${missingRequired.length > 5 ? ', …' : ''}), so the list may be incomplete.`,
    );
  }
  const devOnly = Object.keys(manifest.devDependencies ?? {}).length;
  if (
    input.scope === 'runtime' &&
    entries.length === 0 &&
    !truncated &&
    declared === 0 &&
    devOnly > 0
  ) {
    warnings.push(
      `no runtime dependencies are declared (${devOnly} devDependencies are ignored); set dependencies.scope to 'all' if the build bundles them.`,
    );
  }
  return {
    collected: true,
    lockfile: lock.file,
    packageDir,
    ...(warnings.length > 0 ? { warnings } : {}),
    payload: buildDependenciesPayload(
      { entries, truncated },
      { scope: input.scope, maxCount: input.maxCount },
      (input.now ?? (() => new Date()))(),
    ),
  };
}
