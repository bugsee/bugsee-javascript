// Finding the lockfile a build's dependencies come from, and the workspace packages around it.
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Manifest, PackageManager, WorkspacePackage } from './model';
import { expandBraces, posixDir } from './spec';

/** What each package manager writes, most authoritative first. */
export const LOCKFILES: Readonly<Record<PackageManager, readonly string[]>> = {
  npm: ['npm-shrinkwrap.json', 'package-lock.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};

/** The order a tie is broken in when nothing else says which manager the project uses. */
const FALLBACK_ORDER: readonly PackageManager[] = ['pnpm', 'yarn', 'bun', 'npm'];

export interface LockfileChoice {
  manager: PackageManager;
  /** Absolute path of the lockfile. */
  file: string;
  /** The lockfile's directory: the workspace root. */
  dir: string;
  /** Present when several package managers' lockfiles were there and nothing but the fallback order chose. */
  ambiguity?: { chosen: string; others: string[] };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function readManifest(dir: string): Promise<Manifest | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Manifest)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The nearest directory at or above `from` with a NAMED package.json: the package being built. A nameless one
 * is a marker (`{"type":"module"}` written into `dist/`), the same rule `findPackageName` follows; when no
 * ancestor is named, the nearest of any kind.
 */
export async function findPackageDir(from: string): Promise<string | undefined> {
  let dir = resolve(from);
  let nearest: string | undefined;
  for (;;) {
    if (await exists(join(dir, 'package.json'))) {
      nearest ??= dir;
      const manifest = await readManifest(dir);
      // An unnamed manifest that declares dependencies is an application, not an output marker.
      const declares = ['dependencies', 'devDependencies', 'optionalDependencies'].some(
        (section) => {
          const group = (manifest as Record<string, unknown> | undefined)?.[section];
          return typeof group === 'object' && group !== null && Object.keys(group).length > 0;
        },
      );
      if ((typeof manifest?.name === 'string' && manifest.name !== '') || declares) {
        return dir;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return nearest;
    }
    dir = parent;
  }
}

function managerOfAgent(agent: string | undefined): PackageManager | undefined {
  const name = agent?.split('/')[0]?.trim();
  return name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun' ? name : undefined;
}

function managerOfField(field: unknown): PackageManager | undefined {
  const name = typeof field === 'string' ? field.split('@')[0]?.trim() : undefined;
  return name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun' ? name : undefined;
}

/**
 * Walk up from `packageDir` to the first directory that has a lockfile — the workspace root, or the package's
 * own directory — and say which one to read. The walk stops after a repository root (`.git`): a lockfile
 * further up belongs to something else.
 *
 * With several managers' lockfiles in that directory: the `packageManager` field (the package's, then the
 * workspace root's), then the user agent of the package manager running the build, then a fixed order.
 */
export async function discoverLockfile(
  packageDir: string,
  env: { npm_config_user_agent?: string },
  packageManagerField?: string,
): Promise<LockfileChoice | undefined> {
  let dir = resolve(packageDir);
  for (;;) {
    const present: Array<{ manager: PackageManager; file: string }> = [];
    for (const manager of FALLBACK_ORDER) {
      for (const name of LOCKFILES[manager]) {
        if (await exists(join(dir, name))) {
          present.push({ manager, file: join(dir, name) });
          break; // the first listed is the authoritative one of that manager
        }
      }
    }
    if (present.length > 0) {
      const rootField = (await readManifest(dir))?.packageManager;
      const wanted =
        managerOfField(packageManagerField) ??
        managerOfField(rootField) ??
        managerOfAgent(env.npm_config_user_agent);
      const picked = present.find((entry) => entry.manager === wanted) ?? present[0];
      const choice: LockfileChoice = {
        manager: (picked as (typeof present)[number]).manager,
        file: (picked as (typeof present)[number]).file,
        dir,
      };
      if (present.length > 1 && !present.some((entry) => entry.manager === wanted)) {
        choice.ambiguity = {
          chosen: choice.file,
          others: present.filter((entry) => entry !== picked).map((entry) => entry.file),
        };
      }
      return choice;
    }
    if (await exists(join(dir, '.git'))) {
      return undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function workspacePatterns(manifest: Manifest): string[] {
  const ws = manifest.workspaces;
  const list = Array.isArray(ws)
    ? ws
    : typeof ws === 'object' &&
        ws !== null &&
        Array.isArray((ws as { packages?: unknown }).packages)
      ? (ws as { packages: unknown[] }).packages
      : [];
  return list
    .filter((p): p is string => typeof p === 'string' && !p.startsWith('!'))
    .flatMap(expandBraces);
}

async function expand(
  root: string,
  segments: string[],
  prefix: string,
  out: string[],
): Promise<void> {
  const [head, ...rest] = segments;
  if (head === undefined) {
    out.push(prefix);
    return;
  }
  if (head === '**') {
    await expand(root, rest, prefix, out);
    for (const entry of await subdirs(join(root, prefix))) {
      await expand(root, segments, prefix === '' ? entry : `${prefix}/${entry}`, out);
    }
    return;
  }
  if (!head.includes('*')) {
    await expand(root, rest, prefix === '' ? head : `${prefix}/${head}`, out);
    return;
  }
  const matcher = new RegExp(`^${head.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  for (const entry of await subdirs(join(root, prefix))) {
    if (matcher.test(entry)) {
      await expand(root, rest, prefix === '' ? entry : `${prefix}/${entry}`, out);
    }
  }
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** The workspace packages the root manifest's `workspaces` globs name (each needs a package.json with a name). */
export async function findWorkspaces(
  rootDir: string,
  rootManifest: Manifest,
): Promise<WorkspacePackage[]> {
  const found = new Map<string, WorkspacePackage>();
  for (const pattern of workspacePatterns(rootManifest)) {
    const dirs: string[] = [];
    await expand(rootDir, posixDir(pattern).split('/').filter(Boolean), '', dirs);
    for (const dir of dirs) {
      const manifest = await readManifest(join(rootDir, dir));
      if (typeof manifest?.name === 'string' && dir !== '' && !found.has(dir)) {
        found.set(dir, { name: manifest.name, dir, manifest });
      }
    }
  }
  return [...found.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1));
}
