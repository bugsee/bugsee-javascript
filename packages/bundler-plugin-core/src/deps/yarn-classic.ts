// Yarn classic (v1): `yarn.lock` in Yarn's own line-oriented format:
//
//   "a@^1.0.0", "a@^1.2.0":          <- one block per RESOLVED package, keyed by every descriptor it satisfies
//     version "1.2.3"
//     resolved "https://…#sha1"
//     dependencies:
//       b "^2.0.0"
//     optionalDependencies:
//       c "^3.0.0"
//
// A descriptor is `name@range`. The lockfile has no notion of workspaces, importers or dev/prod: the built
// package's manifest says which descriptors are direct, and WORKSPACE packages (absent from the file) come
// from `WorkspacePackage`s the caller discovered.
import { posix } from 'node:path';
import {
  type EdgeKind,
  LockfileError,
  type LockNode,
  noteMissing,
  type ParsedLockfile,
  type WorkspacePackage,
} from './model';
import {
  classifyResolved,
  classifySource,
  gitCommit,
  isRemoteTarball,
  parseNpmAlias,
} from './spec';

interface Block {
  descriptors: string[];
  fields: Map<string, string>;
  deps: Map<string, string>;
  optionalDeps: Map<string, string>;
}

function unquote(token: string): string {
  const t = token.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

/** `name@range` -> its two parts, splitting at the `@` that is not the scope marker. */
export function splitDescriptor(descriptor: string): { name: string; range: string } {
  const at = descriptor.indexOf('@', 1);
  return at < 0
    ? { name: descriptor, range: '' }
    : { name: descriptor.slice(0, at), range: descriptor.slice(at + 1) };
}

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let block: Block | undefined;
  let list: Map<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) {
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      if (!line.endsWith(':')) {
        // Not the line itself: a descriptor can carry a credentialed URL, and this reaches the build log.
        throw new LockfileError('unexpected top-level line (no trailing colon)');
      }
      block = {
        descriptors: line
          .slice(0, -1)
          .split(',')
          .map(unquote)
          .filter((d) => d !== ''),
        fields: new Map(),
        deps: new Map(),
        optionalDeps: new Map(),
      };
      blocks.push(block);
      list = undefined;
    } else if (block === undefined) {
      throw new LockfileError('indented line before any entry');
    } else if (indent === 2) {
      if (line === 'dependencies:') {
        list = block.deps;
      } else if (line === 'optionalDependencies:') {
        list = block.optionalDeps;
      } else if (line.endsWith(':')) {
        list = undefined; // a section this parser does not read
      } else {
        list = undefined;
        const space = line.indexOf(' ');
        if (space > 0) {
          block.fields.set(line.slice(0, space), unquote(line.slice(space + 1)));
        }
      }
    } else if (list !== undefined) {
      // `    name "range"` or `    "@scope/name" "range"`
      const quoted = line.startsWith('"');
      const split = quoted ? line.indexOf('" ') + 1 : line.indexOf(' ');
      if (split > 0) {
        list.set(unquote(line.slice(0, split)), unquote(line.slice(split + 1)));
      }
    }
  }
  return blocks;
}

/** The spec's own URL (`github:o/r`), pinned by the commit the `resolved` URL records (the spec says only `#main`). */
function gitUrl(specUrl: string | undefined, resolved: string): string {
  const commit = gitCommit(resolved);
  if (commit === undefined) {
    return specUrl ?? resolved;
  }
  return specUrl === undefined || gitCommit(specUrl) !== undefined
    ? resolved
    : `${specUrl.split('#')[0]}#${commit}`;
}

export function parseYarnClassicLockfile(
  text: string,
  workspaces: readonly WorkspacePackage[] = [],
): ParsedLockfile {
  const blocks = parseBlocks(text);
  const nodes = new Map<string, LockNode>();
  const byDescriptor = new Map<string, string>(); // descriptor -> node key
  const pending: Array<{ node: LockNode; block: Block }> = [];

  for (const block of blocks) {
    const first = block.descriptors[0];
    if (first === undefined) {
      continue;
    }
    const { name: declaredName, range } = splitDescriptor(first);
    // Bun prints a workspace package as a block too (`"@x/lib@packages/lib", "@x/lib@workspace:*"`): it is built
    // from its manifest below, and its directory must not be read as a git shorthand.
    if (
      block.descriptors.some((d) => splitDescriptor(d).range.startsWith('workspace:')) ||
      (block.fields.get('version') ?? '').startsWith('workspace:')
    ) {
      continue;
    }
    const alias = parseNpmAlias(range);
    const resolved = block.fields.get('resolved') ?? '';
    const source =
      classifySource(range) ??
      classifyResolved(resolved, {
        integrity: block.fields.get('integrity'),
        version: block.fields.get('version'),
        declaredAsUrl: block.descriptors.some((d) => isRemoteTarball(splitDescriptor(d).range)),
      });
    const isLink = range.startsWith('link:') || range.startsWith('portal:');
    const kind = isLink ? 'link' : (source?.kind ?? 'registry');
    const version = block.fields.get('version');
    const node: LockNode = {
      key: `yarn:${first}`,
      name: alias?.name ?? declaredName,
      // Bun's rendering of a non-registry source puts a path or a hash where the version goes.
      ...(version !== undefined && kind !== 'link' && /^\d/.test(version) ? { version } : {}),
      kind,
      ...(kind === 'git' ? { url: gitUrl(source?.url, resolved) } : {}),
      ...(kind === 'file' && source?.url !== undefined ? { url: source.url } : {}),
      edges: [],
    };
    nodes.set(node.key, node);
    for (const descriptor of block.descriptors) {
      byDescriptor.set(descriptor, node.key);
    }
    pending.push({ node, block });
  }

  // Yarn 1 rewrites a `file:`/`link:` path in a workspace package's manifest to be relative to the lockfile
  // root (`file:../../x` in packages/app is `file:x` in yarn.lock), and Bun prints a link under its target's name.
  const resolvePath = (name: string, range: string, importerDir: string): string | undefined => {
    const match = /^(file|link|portal):(.*)$/.exec(range);
    if (match === null) {
      return undefined;
    }
    const [, protocol, path = ''] = match;
    const rel = posix.normalize(posix.join(importerDir, path));
    const spelled = [rel, `./${rel}`, path];
    for (const candidate of spelled) {
      const hit = byDescriptor.get(`${name}@${protocol}:${candidate}`);
      if (hit !== undefined) {
        return hit;
      }
    }
    for (const candidate of spelled) {
      for (const [descriptor, key] of byDescriptor) {
        if (descriptor.endsWith(`@${protocol}:${candidate}`)) {
          return key;
        }
      }
    }
    return undefined;
  };
  const resolveDescriptor = (name: string, range: string, importerDir = '.'): string | undefined =>
    byDescriptor.get(`${name}@${range}`) ?? resolvePath(name, range, importerDir);

  // Workspace packages: not in the file, so their nodes and edges come from their manifests.
  const workspaceKey = (name: string): string => `workspace:${name}`;
  const workspaceByName = new Map(workspaces.map((ws) => [ws.name, ws]));
  for (const ws of workspaces) {
    const node: LockNode = {
      key: workspaceKey(ws.name),
      name: ws.name,
      kind: 'workspace',
      edges: [],
    };
    nodes.set(node.key, node);
  }
  const resolveIn = (name: string, range: string, importerDir = '.'): string | undefined =>
    resolveDescriptor(name, range, importerDir) ??
    (workspaceByName.has(name) ? workspaceKey(name) : undefined);
  for (const { node, block } of pending) {
    const groups: Array<[EdgeKind, Map<string, string>]> = [
      ['prod', block.deps],
      ['optional', block.optionalDeps],
    ];
    for (const [kind, deps] of groups) {
      for (const [name, range] of deps) {
        const target = resolveIn(name, range);
        if (target !== undefined) {
          node.edges.push({ kind, target });
        } else if (kind === 'prod' && !block.optionalDeps.has(name)) {
          noteMissing(node, name);
        }
      }
    }
  }

  for (const ws of workspaces) {
    const node = nodes.get(workspaceKey(ws.name)) as LockNode;
    const sections: Array<[EdgeKind, Record<string, string> | undefined]> = [
      ['prod', ws.manifest.dependencies],
      ['optional', ws.manifest.optionalDependencies],
      ['peer', ws.manifest.peerDependencies],
      ['dev', ws.manifest.devDependencies],
    ];
    for (const [kind, deps] of sections) {
      for (const [name, range] of Object.entries(deps ?? {})) {
        const target = resolveIn(name, range, ws.dir || '.');
        if (target !== undefined) {
          node.edges.push({ kind, target });
        } else if (kind === 'prod' && ws.manifest.optionalDependencies?.[name] === undefined) {
          noteMissing(node, name);
        }
      }
    }
  }

  return {
    manager: 'yarn',
    nodes,
    resolveDirect: (importerDir, name, range) => resolveIn(name, range, importerDir || '.'),
  };
}
