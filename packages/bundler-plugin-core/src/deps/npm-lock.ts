// npm: `package-lock.json` / `npm-shrinkwrap.json`.
//
// lockfileVersion 1 (npm 5/6) nests `dependencies` as a tree; 2 and 3 (npm 7+) list every package under its
// `node_modules/...` path in a flat `packages` map (v2 also keeps the v1 tree for old clients, which is
// ignored when `packages` exists). Both are normalised to the v2 path scheme, so ONE resolver — the
// Node.js one: look in the package's own `node_modules`, then each ancestor's — serves every version.
import {
  type LockEdge,
  LockfileError,
  type LockNode,
  type NodeKind,
  noteMissing,
  type ParsedLockfile,
} from './model';
import {
  classifyResolved,
  classifySource,
  expandBraces,
  isRemoteTarball,
  parseNpmAlias,
  posixDir,
} from './spec';

interface NpmEntry {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  link?: boolean;
  /** Set on entries flattened from a v1 tree, whose `requires` cannot tell optional from required. */
  v1?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface V1Entry {
  version?: string;
  from?: string;
  requires?: Record<string, string>;
  dependencies?: Record<string, V1Entry>;
}

const NM = 'node_modules/';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `node_modules/a/node_modules/@s/b` -> `@s/b`: the package name a path ends in. */
function nameFromPath(path: string): string {
  const at = path.lastIndexOf(NM);
  return at < 0 ? path : path.slice(at + NM.length);
}

/** Convert the v1 tree to the flat `packages` scheme, so the rest of the module has one shape to read. */
function flattenV1(
  deps: Record<string, V1Entry>,
  prefix: string,
  out: Record<string, NpmEntry>,
): void {
  for (const [name, raw] of Object.entries(deps)) {
    if (!isRecord(raw)) {
      continue;
    }
    const entry = raw as V1Entry;
    const path = `${prefix}${NM}${name}`;
    const alias = typeof entry.version === 'string' ? parseNpmAlias(entry.version) : undefined;
    out[path] = {
      v1: true,
      ...(alias !== undefined
        ? { name: alias.name, version: alias.version }
        : { version: entry.version }),
      ...(entry.requires !== undefined ? { dependencies: entry.requires } : {}),
      // npm 5/6 records the git URL it resolved to in `version`, and what the user wrote in `from`.
      ...(typeof entry.version === 'string' && classifySource(entry.version)?.kind === 'git'
        ? { resolved: entry.version }
        : {}),
    };
    if (entry.dependencies !== undefined) {
      flattenV1(entry.dependencies, `${path}/`, out);
    }
  }
}

/** Does `dir` match one npm `workspaces` glob (`packages/*`, `apps/**`, or a literal path)? */
function matchesWorkspaceGlob(dir: string, glob: string): boolean {
  const pattern = posixDir(glob)
    .split('/')
    .map((segment) =>
      segment === '**'
        ? '.*'
        : segment
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '[^/]*')
            .replace(/\?/g, '[^/]'),
    )
    .join('/');
  return new RegExp(`^${pattern}$`).test(dir);
}

function workspaceGlobs(root: NpmEntry & { workspaces?: unknown }): string[] {
  const ws = root.workspaces;
  const list = Array.isArray(ws)
    ? ws
    : isRecord(ws) && Array.isArray(ws.packages)
      ? ws.packages
      : [];
  return list
    .filter((glob): glob is string => typeof glob === 'string' && !glob.startsWith('!'))
    .flatMap(expandBraces);
}

export function parseNpmLockfile(text: string): ParsedLockfile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    // Not the parser's message: it can quote an excerpt of the file, which may hold a credentialed URL.
    throw new LockfileError(`not valid JSON (${(error as Error).name})`);
  }
  if (!isRecord(json)) {
    throw new LockfileError('top-level value is not an object');
  }
  let packages: Record<string, NpmEntry>;
  if (isRecord(json.packages)) {
    packages = json.packages as Record<string, NpmEntry>;
  } else if (isRecord(json.dependencies) || json.lockfileVersion === 1) {
    packages = {};
    flattenV1(
      isRecord(json.dependencies) ? (json.dependencies as Record<string, V1Entry>) : {},
      '',
      packages,
    );
  } else {
    throw new LockfileError('neither `packages` nor `dependencies` present');
  }

  const rootEntry = (packages[''] ?? {}) as NpmEntry & { workspaces?: unknown };
  const globs = workspaceGlobs(rootEntry);

  /** The directories a package at `path` may find a dependency in, nearest first. */
  const searchDirs = (path: string): string[] => {
    const dirs = [path];
    let rest = path;
    for (;;) {
      const at = rest.lastIndexOf(NM);
      if (at < 0) {
        break;
      }
      rest = rest.slice(0, at).replace(/\/$/, '');
      dirs.push(rest);
    }
    if (dirs[dirs.length - 1] !== '') {
      dirs.push('');
    }
    return dirs;
  };

  const find = (fromPath: string, name: string): string | undefined => {
    for (const dir of searchDirs(fromPath)) {
      const candidate = dir === '' ? `${NM}${name}` : `${dir}/${NM}${name}`;
      if (packages[candidate] !== undefined) {
        return candidate;
      }
    }
    return undefined;
  };

  /** Follow a `link: true` entry to the entry it points at. */
  const targetOf = (path: string): string => {
    const entry = packages[path];
    if (entry?.link === true && typeof entry.resolved === 'string') {
      const target = posixDir(entry.resolved);
      if (packages[target] !== undefined) {
        return target;
      }
    }
    return path;
  };

  // Installations someone DECLARED as a URL (`"x": "https://…/x.tgz"`): a deliberate tarball source, not a registry
  // download. Tracked per installation (the entry the declaring package resolves the name to), not per bare name.
  const declaredUrls = new Set<string>();
  for (const [path, entry] of Object.entries(packages)) {
    for (const group of [
      entry.dependencies,
      entry.optionalDependencies,
      entry.peerDependencies,
      entry.devDependencies,
    ]) {
      for (const [dep, range] of Object.entries(group ?? {})) {
        const found =
          typeof range === 'string' && isRemoteTarball(range) ? find(path, dep) : undefined;
        if (found !== undefined) {
          declaredUrls.add(targetOf(found));
        }
      }
    }
  }

  const nodes = new Map<string, LockNode>();
  const build = (path: string): LockNode => {
    const target = targetOf(path);
    const cached = nodes.get(target);
    if (cached !== undefined) {
      return cached;
    }
    const entry = packages[target] as NpmEntry; // `find` and `targetOf` only return keys that exist
    const inModules = target.includes(NM);
    const isWorkspace =
      !inModules && target !== '' && globs.some((glob) => matchesWorkspaceGlob(target, glob));
    const isLink = packages[path]?.link === true;
    // npm 5/6 write a non-registry source into `version` itself (`file:dir`, `git+https://…#sha`).
    const fromVersion =
      typeof entry.version === 'string' ? classifySource(entry.version) : undefined;
    const fromResolved =
      typeof entry.resolved === 'string'
        ? classifyResolved(entry.resolved, {
            integrity: entry.integrity,
            version: entry.version,
            declaredAsUrl: declaredUrls.has(target),
          })
        : undefined;
    const source = fromResolved ?? fromVersion;
    // A link is named for the dependency that points at it, a registry entry for its (possibly aliased) package.
    const name = entry.name ?? nameFromPath(isLink ? path : target);
    const kind: NodeKind = isWorkspace
      ? 'workspace'
      : isLink || (!inModules && target !== '')
        ? 'file'
        : (source?.kind ?? 'registry');
    const url =
      source?.url ??
      (kind === 'git' && typeof entry.resolved === 'string' ? entry.resolved : undefined);
    const node: LockNode = {
      key: target,
      name: isWorkspace ? (entry.name ?? name) : name,
      ...(entry.version !== undefined && fromVersion === undefined
        ? { version: entry.version }
        : {}),
      kind,
      ...(url !== undefined ? { url } : {}),
      edges: [],
    };
    nodes.set(target, node);
    const groups: Array<[EdgeKindName, Record<string, string> | undefined]> = [
      ['prod', entry.dependencies],
      ['optional', entry.optionalDependencies],
      ['peer', entry.peerDependencies],
      ['dev', entry.devDependencies],
    ];
    for (const [kind, deps] of groups) {
      for (const name of Object.keys(deps ?? {})) {
        // A peer (or optional) dependency nothing installed is simply absent; a resolved one is a real edge.
        const found = find(target, name);
        if (found !== undefined) {
          node.edges.push({ kind, target: build(found).key } satisfies LockEdge);
        } else if (
          kind === 'prod' &&
          entry.v1 !== true &&
          entry.optionalDependencies?.[name] === undefined
        ) {
          noteMissing(node, name);
        }
      }
    }
    return node;
  };

  return {
    manager: 'npm',
    nodes,
    resolveDirect(importerDir, name) {
      const found = find(importerDir === '.' ? '' : posixDir(importerDir), name);
      return found === undefined ? undefined : build(found).key;
    },
  };
}

type EdgeKindName = LockEdge['kind'];
