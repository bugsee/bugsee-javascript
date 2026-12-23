// From a parsed lockfile + the built package's manifest to the dependency ENTRIES of the sidecar.
//
// The rules (docs/design/web-build-registration.md §"Dependencies"):
//   - DIRECT deps are what the built package's own manifest declares (never the whole monorepo); the
//     lockfile only says what each resolved to. TRANSITIVES are what is reachable from them in this
//     package's graph, so a sibling workspace's dependencies do not leak in.
//   - `runtime` scope walks dependencies + optionalDependencies + resolved peers; `all` adds devDependencies.
//   - One entry per resolved package: the same package at two versions is two entries.
//   - Direct entries first, then transitives, each sorted: a truncated list keeps the most important part.
import type { EdgeKind, LockNode, Manifest, NodeKind, ParsedLockfile } from './model';
import { gitCommit, redactUrl, shareableUrl } from './spec';

export type DependencyScope = 'runtime' | 'all';

/** Wire `type`s, as on Android (`DependencyEntry.Type`). */
export type DependencyType = 'library' | 'project' | 'file';

/** One entry of `dependencies.json`. Field names are the wire names (snake_case where the schema has any). */
export interface DependencyEntry {
  id: string;
  group: string;
  name: string;
  version?: string;
  direct: boolean;
  /** The manifest section a DIRECT dependency was declared in. Transitives carry none, as on Android. */
  scope?: string;
  type: DependencyType;
  /** `npm` for a registry package: what the worker's vulnerability scan maps onto OSV. */
  ecosystem?: 'npm';
  /** Where a git dependency came from (credentials removed). */
  url?: string;
  parents?: string[];
}

export interface CollectOptions {
  scope: DependencyScope;
  maxCount: number;
}

export interface CollectedDependencies {
  entries: DependencyEntry[];
  /** `true` when `maxCount` dropped entries. */
  truncated: boolean;
  /** Declared (dependencies, and devDependencies in `all`) names the lockfile does not resolve. */
  unresolved: string[];
  /** Distinct, sorted names of REQUIRED dependencies of the collected packages that the lockfile has no node for. */
  missingRequired: string[];
}

type Section = 'dependencies' | 'optionalDependencies' | 'peerDependencies' | 'devDependencies';

/** Declaration order is also precedence: a package listed as both a peer and a dev dependency is a peer. */
const SECTIONS: readonly Section[] = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'devDependencies',
];

function typeOf(kind: NodeKind): DependencyType {
  switch (kind) {
    case 'workspace':
    case 'link':
      return 'project';
    case 'file':
      return 'file';
    default:
      return 'library';
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function collectDependencies(
  lock: ParsedLockfile,
  importerDir: string,
  manifest: Manifest,
  options: CollectOptions,
): CollectedDependencies {
  const includeDev = options.scope === 'all';
  const directs = new Map<string, Section>(); // node key -> declaring section
  const seenNames = new Set<string>();
  const unresolved: string[] = [];
  for (const section of SECTIONS) {
    if (section === 'devDependencies' && !includeDev) {
      continue;
    }
    const declared = manifest[section];
    if (typeof declared !== 'object' || declared === null) {
      continue;
    }
    for (const [name, range] of Object.entries(declared)) {
      if (seenNames.has(name) || typeof range !== 'string') {
        continue;
      }
      seenNames.add(name);
      const key = lock.resolveDirect(importerDir, name, range);
      if (key !== undefined && lock.nodes.has(key) && !directs.has(key)) {
        directs.set(key, section);
      } else if ((key === undefined || !lock.nodes.has(key)) && section !== 'peerDependencies') {
        // An optional dependency that is not installed (another platform) is normal; a required one is not.
        if (section !== 'optionalDependencies') {
          unresolved.push(name);
        }
      }
    }
  }

  // Breadth-first over resolved edges; `parents` collects every reachable package that depends on a node.
  const reached = new Map<string, LockNode>();
  const parents = new Map<string, Set<string>>();
  const queue: string[] = [...directs.keys()];
  for (let at = 0; at < queue.length; at += 1) {
    const key = queue[at] as string;
    if (reached.has(key)) {
      continue;
    }
    const node = lock.nodes.get(key) as LockNode; // every queued key was checked against `nodes`
    reached.set(key, node);
    for (const edge of node.edges) {
      // The built package's own devDependencies are the directs above (`all` scope). A `dev` edge on a node
      // reached from there belongs to a sibling workspace package: its tooling is not this build's.
      if (edge.kind === ('dev' satisfies EdgeKind)) {
        continue;
      }
      if (edge.target === key || !lock.nodes.has(edge.target)) {
        continue;
      }
      let set = parents.get(edge.target);
      if (set === undefined) {
        set = new Set();
        parents.set(edge.target, set);
      }
      set.add(key);
      queue.push(edge.target);
    }
  }

  // Required transitive dependencies with no installed node: valid lockfiles omit some (platform-specific
  // packages, `--omit` installs), so this is a notice, never a failure.
  const missing = new Set<string>();
  for (const node of reached.values()) {
    for (const name of node.missing ?? []) {
      missing.add(name);
    }
  }
  const missingRequired = [...missing].sort(compare);

  // Nodes the lockfile keeps apart but that are ONE package on the wire (pnpm lists a package once per peer
  // resolution, and once more when patched) are merged. Workspace and link nodes are their own identity.
  // The source WITHOUT credentials (and with its pinned commit), so copies that differ only in a token merge.
  // A git source is identified by repository + commit; any other source URL (a tarball) by everything but its userinfo,
  // since its query can select the resource (`?id=one`). Neither is emitted from here, only compared.
  const sourceIdentity = (node: LockNode): string =>
    node.url === undefined
      ? ''
      : node.kind === 'git'
        ? // a URL the spec omits is no repository to compare by: keep the original text (compared, never emitted) so two
          // different omitted sources do not merge into one; userinfo and query are tokens, not
          // identity; a fragment (`#v1`, a ref) is identity, and a pinned commit is appended below.
          `${
            redactUrl(node.url) ??
            `omitted:${node.url
              .replace(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/?#\\]*@/i, '$1')
              .replace(/\?[^#]*/, '')}`
          }#${gitCommit(node.url) ?? ''}`
        : node.url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1');
  const groupKey = (node: LockNode): string =>
    node.kind === 'workspace' || node.kind === 'link'
      ? `${node.kind}|${node.key}`
      : `${typeOf(node.kind)}|${node.name}|${node.version ?? ''}|${sourceIdentity(node)}`;
  const groups = new Map<string, { node: LockNode; keys: string[] }>();
  const groupOfNode = new Map<string, string>();
  for (const node of reached.values()) {
    const key = groupKey(node);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { node, keys: [node.key] });
    } else {
      group.keys.push(node.key);
    }
    groupOfNode.set(node.key, key);
  }

  // An id is `<type>:<group>:<name>` (the worker/viewer identity); it gains `@version` only for a package
  // present at several versions, so the tree view can tell the two apart. Decided over the whole graph
  // BEFORE the cap, so truncation never changes an id.
  const baseOf = (node: LockNode): string => `${typeOf(node.kind)}::${node.name}`;
  const perBase = new Map<string, number>();
  for (const { node } of groups.values()) {
    perBase.set(baseOf(node), (perBase.get(baseOf(node)) ?? 0) + 1);
  }
  const idOfGroup = new Map<string, string>();
  const takenIds = new Set<string>();
  for (const [key, { node }] of groups) {
    const base = baseOf(node);
    // Never a raw lockfile key for a package: Yarn 1 keys hold the whole descriptor, credentials included.
    const tag =
      node.kind === 'workspace' || node.kind === 'link'
        ? node.key
        : ((node.kind === 'git' ? gitCommit(node.url ?? '') : undefined) ?? node.version ?? '');
    let id = (perBase.get(base) ?? 0) > 1 && tag !== '' ? `${base}@${tag}` : base;
    // Two sources of one name can still agree on the version (a registry foo@1.0.0 and a git foo at 1.0.0).
    for (let n = 2; takenIds.has(id); n += 1) {
      id = `${tag === '' ? base : `${base}@${tag}`}#${n}`;
    }
    takenIds.add(id);
    idOfGroup.set(key, id);
  }

  const entries: DependencyEntry[] = [];
  for (const [key, { node, keys }] of groups) {
    const type = typeOf(node.kind);
    const id = idOfGroup.get(key) as string;
    const sections = keys
      .map((nodeKey) => directs.get(nodeKey))
      .filter((section): section is Section => section !== undefined)
      .sort((a, b) => SECTIONS.indexOf(a) - SECTIONS.indexOf(b));
    const section = sections[0];
    const parentIds = new Set<string>();
    for (const nodeKey of keys) {
      for (const parentKey of parents.get(nodeKey) ?? []) {
        const parentId = idOfGroup.get(groupOfNode.get(parentKey) as string) as string;
        if (parentId !== id) {
          parentIds.add(parentId);
        }
      }
    }
    // A git source's URL is sent without its fragment, so the commit it pins moves into `version`.
    const gitUrl =
      node.kind === 'git' && node.url !== undefined ? shareableUrl(node.url) : undefined;
    const version =
      node.kind === 'git' && node.url !== undefined
        ? (gitCommit(node.url) ?? node.version)
        : node.version;
    entries.push({
      id,
      group: '',
      name: node.name,
      ...(version !== undefined && type !== 'project' ? { version } : {}),
      direct: section !== undefined,
      ...(section !== undefined ? { scope: section } : {}),
      type,
      ...(node.kind === 'registry' ? { ecosystem: 'npm' as const } : {}),
      ...(gitUrl !== undefined ? { url: gitUrl } : {}),
      ...(parentIds.size > 0 ? { parents: [...parentIds].sort(compare) } : {}),
    });
  }
  entries.sort((a, b) => Number(b.direct) - Number(a.direct) || compare(a.id, b.id));

  const cap = Math.max(0, Math.trunc(options.maxCount));
  const truncated = entries.length > cap;
  const kept = truncated ? entries.slice(0, cap) : entries;
  if (truncated) {
    const keptIds = new Set(kept.map((entry) => entry.id));
    for (const entry of kept) {
      if (entry.parents !== undefined) {
        const live = entry.parents.filter((id) => keptIds.has(id));
        if (live.length > 0) {
          entry.parents = live;
        } else {
          delete entry.parents;
        }
      }
    }
  }
  return { entries: kept, truncated, unresolved, missingRequired };
}
