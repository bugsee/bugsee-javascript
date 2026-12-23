// pnpm: `pnpm-lock.yaml`, lockfileVersion 5.x, 6.0 and 9.0.
//
// The three generations spell the same graph differently:
//
//              package key (in `packages`)            reference (a dependency's value)
//   5.x        /name/1.2.3_peer@1                     1.2.3_peer@1   |  /alias/1.2.3
//   6.0        /name@1.2.3(peer@1)                    1.2.3(peer@1)  |  /alias@1.2.3
//   9.0        name@1.2.3(peer@1)   (in `snapshots`)  1.2.3(peer@1)  |  alias@1.2.3
//
// plus `file:` / `link:` / git forms that are their own key. Everything is normalised to a canonical
// `name@version[suffix]` text first. The suffix — peer resolutions `(react@18)` / `_react@18` and patch hashes —
// is not part of the package's version, so it is stripped for the wire and two nodes that differ only by it
// become one entry (the collector merges them).
import { parseAllDocuments } from 'yaml';
import {
  type EdgeKind,
  LockfileError,
  type LockNode,
  type NodeKind,
  noteMissing,
  type ParsedLockfile,
} from './model';
import { posixDir, shareableUrl } from './spec';

type Rec = Record<string, unknown>;

/** pnpm's `(patch_hash=…)` group: written before the peer groups of a patched package. */
const PATCH_HASH = /^patch_hash=[0-9a-z]+$/i;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A pnpm version reference with its peer / patch suffix removed (`1.2.3(react@18)` / `1.2.3_react@18`). */
function stripSuffix(version: string): string {
  const cut = version.search(/[(_]/);
  return cut < 0 ? version : version.slice(0, cut);
}

/** Does this reference name a non-registry source on its own (file / link / git / tarball)? */
function isSourceRef(ref: string): boolean {
  return /^(file:|link:|github\.com\/|gitlab\.com\/|bitbucket\.org\/|git\+|https?:\/\/|git:|[^/@:]+:[^/@]*@|@[^/@]*@)/.test(
    ref,
  );
}

function kindOfSource(ref: string, resolution: Rec | undefined): NodeKind {
  if (ref.startsWith('file:')) {
    return 'file';
  }
  const tarball = str(resolution?.tarball) ?? '';
  const isGitHost = /(^|\/\/)(codeload\.github\.com|github\.com|gitlab\.com|bitbucket\.org)\b/.test(
    ref + tarball,
  );
  if (
    str(resolution?.type) === 'git' ||
    str(resolution?.repo) !== undefined ||
    resolution?.gitHosted === true ||
    ref.startsWith('git') ||
    isGitHost
  ) {
    return 'git';
  }
  return 'file';
}

interface Importer {
  /** dep name -> reference, with the section it came from. */
  deps: Map<string, { ref: string; kind: EdgeKind }>;
}

function readImporter(record: Rec): Importer {
  const deps = new Map<string, { ref: string; kind: EdgeKind }>();
  const sections: Array<[string, EdgeKind]> = [
    ['dependencies', 'prod'],
    ['optionalDependencies', 'optional'],
    ['devDependencies', 'dev'],
  ];
  for (const [section, kind] of sections) {
    const group = record[section];
    if (!isRec(group)) {
      continue;
    }
    for (const [name, value] of Object.entries(group)) {
      // 6.0+/9.0: `{ specifier, version }`; 5.x: the version itself (specifiers are listed apart).
      const ref = isRec(value) ? str(value.version) : str(value);
      if (ref !== undefined) {
        deps.set(name, { ref, kind });
      }
    }
  }
  return { deps };
}

export function parsePnpmLockfile(text: string): ParsedLockfile {
  let doc: unknown;
  try {
    // pnpm 11 writes the environment lockfile of `configDependencies` as a first document; the project's own
    // lockfile is the last one.
    doc = parseAllDocuments(text, { logLevel: 'error' })
      .map((document) => {
        if (document.errors.length > 0) {
          throw document.errors[0];
        }
        return document.toJS() as unknown;
      })
      // a trailing `---` is an empty last document
      .filter((value) => value !== null && value !== undefined)
      .pop();
  } catch (error) {
    throw new LockfileError(`not valid YAML (${(error as Error).name})`);
  }
  if (!isRec(doc)) {
    throw new LockfileError('top-level value is not a mapping');
  }
  const lockfileVersion = Number.parseFloat(String(doc.lockfileVersion));
  if (!Number.isFinite(lockfileVersion)) {
    throw new LockfileError('no lockfileVersion');
  }
  const isV5 = lockfileVersion < 6;
  const isV9 = lockfileVersion >= 9;

  const packages = isRec(doc.packages) ? doc.packages : {};
  // 9.0 splits what a package IS (`packages`, keyed without a peer suffix) from how it resolved (`snapshots`).
  const snapshots = isV9 ? (isRec(doc.snapshots) ? doc.snapshots : {}) : packages;

  // 5.x / 6.0 write a registry package as `/name/ver` or `/name@ver` and anything else (a git repository, a remote
  // tarball, a local clone) under a key whose spelling depends on the host (`127.0.0.1+9419/repo/<sha>`,
  // `@user+pw@host/x.tgz`): what a package IS comes from its resolution, not from guessing the key's syntax.
  const sourceKeys = new Set<string>();
  if (!isV9) {
    for (const [rawKey, entry] of Object.entries(packages)) {
      const resolution = isRec(entry) && isRec(entry.resolution) ? entry.resolution : undefined;
      if (
        !rawKey.startsWith('/') ||
        str(resolution?.type) === 'git' ||
        str(resolution?.repo) !== undefined
      ) {
        sourceKeys.add(rawKey);
        sourceKeys.add(rawKey.startsWith('/') ? rawKey.slice(1) : rawKey);
      }
    }
  }
  const isSource = (ref: string): boolean => isSourceRef(ref) || sourceKeys.has(ref);

  /** Canonical `name@version[suffix]` of a package key, or the bare source reference for a non-registry one. */
  const canon = (rawKey: string): { name?: string; ref: string } => {
    if (sourceKeys.has(rawKey)) {
      return { ref: rawKey.startsWith('/') ? rawKey.slice(1) : rawKey };
    }
    let key = rawKey.startsWith('/') ? rawKey.slice(1) : rawKey;
    if (isV5 && !isSourceRef(key)) {
      const slash = key.lastIndexOf('/');
      key = `${key.slice(0, slash)}@${key.slice(slash + 1)}`;
    }
    if (isSourceRef(key)) {
      return { ref: key };
    }
    const at = key.indexOf('@', 1);
    // `user:password@host/x.tgz` is a URL with userinfo, not `name@version`: no package name holds a `:`.
    return at < 0 || key.slice(0, at).includes(':')
      ? { ref: key }
      : { name: key.slice(0, at), ref: key.slice(at + 1) };
  };

  // canonical `name@ref` (and the bare ref, for source keys) -> original snapshot key
  const index = new Map<string, string>();
  for (const rawKey of Object.keys(snapshots)) {
    const { name, ref } = canon(rawKey);
    if (name !== undefined) {
      index.set(`${name}@${ref}`, rawKey);
      // v9 names a source package `name@<source>`; v5/6 keys are the bare source.
      if (isSource(ref)) {
        index.set(ref, rawKey);
      }
    } else {
      index.set(ref, rawKey);
    }
  }

  const importers = new Map<string, Importer>();
  if (isRec(doc.importers)) {
    for (const [dir, record] of Object.entries(doc.importers)) {
      if (isRec(record)) {
        importers.set(dir === '.' ? '' : posixDir(dir), readImporter(record));
      }
    }
  } else {
    importers.set('', readImporter(doc)); // 5.x / 6.0 single project: the root importer sits at the top level
  }

  const nodes = new Map<string, LockNode>();

  const metaOf = (rawKey: string): Rec => {
    if (!isV9) {
      const entry = packages[rawKey];
      return isRec(entry) ? entry : {};
    }
    // The metadata key has no peer / patch suffix.
    const { name, ref } = canon(rawKey);
    // a peer that resolved to a non-registry source (`(fp@file:fp)`, a tarball or git peer) is no peer group by the
    // URL-safe rule above, yet the metadata key never has it either
    const meta =
      packages[`${name ?? ''}@${isSource(ref) ? withoutPeers(ref) : stripSuffix(ref)}`] ??
      (isSource(ref) ? packages[`${name ?? ''}@${withoutGroups(ref)}`] : undefined) ??
      packages[rawKey];
    return isRec(meta) ? meta : {};
  };

  /** A 9.0 snapshot key of a source package keeps its peer suffix: `https://…/<sha>(react@18.2.0)`. */
  // Only TRAILING `(name@version)` groups (nested ones included) are peers: a `(` inside the URL, such as one in
  // credentials, is part of the source and must stay until the URL has been sanitised.
  // A peer group reads `name@version` (nested peers allowed); its version has no `/`, `:` or `@`. A parenthesis
  // that merely sits inside a URL (`u:pre(part@host/r.git)`) is not one, whatever it contains.
  const isPeerGroup = (inner: string): boolean => {
    let flat = inner;
    for (let previous = ''; previous !== flat; ) {
      previous = flat;
      flat = flat.replace(/\([^()]*\)/g, '');
    }
    return /^(?:@[^/@()\s]+\/)?[^/@()\s]+@[^/@:()\s]+$/.test(flat);
  };
  // `groups` decides which trailing groups to strip: peer groups (and pnpm's `(patch_hash=…)`) for the source itself,
  // every trailing `(name@source)` group for a metadata lookup, which is only compared and never emitted.
  const stripTrailing = (ref: string, accepts: (inner: string) => boolean): string => {
    let end = ref.length;
    while (ref[end - 1] === ')') {
      let depth = 0;
      let open = -1;
      for (let at = end - 1; at >= 0; at -= 1) {
        depth += ref[at] === ')' ? 1 : ref[at] === '(' ? -1 : 0;
        if (depth === 0) {
          open = at;
          break;
        }
      }
      if (open < 0 || !accepts(ref.slice(open + 1, end - 1))) {
        break;
      }
      end = open;
    }
    return ref.slice(0, end);
  };
  // pnpm writes the patch hash BEFORE the peer groups: `src@git+file:///x#<sha>(patch_hash=…)(peer@1)`
  const withoutPeers = (ref: string): string =>
    stripTrailing(ref, (inner) => isPeerGroup(inner) || PATCH_HASH.test(inner));
  // only groups that read `name@source` (a peer): a literal `(v2)` of a URL stays
  const withoutGroups = (ref: string): string =>
    stripTrailing(ref, (inner) => inner.includes('@') || PATCH_HASH.test(inner));

  const buildPackage = (rawKey: string, nameHint?: string): LockNode => {
    const cached = nodes.get(rawKey);
    if (cached !== undefined) {
      return cached;
    }
    const entry = snapshots[rawKey]; // only keys of `snapshots` reach here (see `index`)
    const record = isRec(entry) ? entry : {};
    const meta = metaOf(rawKey);
    const { name: keyName, ref: keyRef } = canon(rawKey);
    const source = isSource(keyRef);
    const ref = source ? withoutPeers(keyRef) : keyRef;
    const resolution = isRec(meta.resolution) ? meta.resolution : undefined;
    // A source key (a credentialed URL in an old lockfile) is never a name: sanitise it if nothing better exists.
    const name =
      str(meta.name) ??
      keyName ??
      // a scheme-less source key (`host+port/repo/<sha>`, a local path) is no name: the dependency's own name, or only
      // a URL sanitised
      (source
        ? (nameHint ??
          (/^[a-z][a-z0-9+.-]*:/i.test(ref) ? (shareableUrl(ref) ?? 'unknown') : 'unknown'))
        : ref);
    const version = str(meta.version) ?? (source ? undefined : stripSuffix(ref));
    const kind: NodeKind = source ? kindOfSource(ref, resolution) : 'registry';
    // pnpm keeps the pinned commit of a git source beside its repository, not in it
    const repo = str(resolution?.repo);
    const commit = str(resolution?.commit);
    const url =
      kind === 'git'
        ? (str(resolution?.tarball) ??
          (repo !== undefined && commit !== undefined ? `${repo}#${commit}` : (repo ?? ref)))
        : undefined;
    const node: LockNode = {
      key: rawKey,
      name,
      ...(version !== undefined ? { version } : {}),
      kind,
      ...(url !== undefined ? { url } : {}),
      edges: [],
    };
    nodes.set(rawKey, node);
    const peers = isRec(meta.peerDependencies) ? meta.peerDependencies : {};
    const sections: Array<[string, EdgeKind]> = [
      ['dependencies', 'prod'],
      ['optionalDependencies', 'optional'],
    ];
    for (const [section, edgeKind] of sections) {
      const group = record[section];
      if (!isRec(group)) {
        continue;
      }
      for (const [depName, value] of Object.entries(group)) {
        const depRef = str(value);
        const target = depRef === undefined ? undefined : resolveRef('', depName, depRef);
        const kind = section === 'dependencies' && depName in peers ? 'peer' : edgeKind;
        if (target !== undefined) {
          node.edges.push({ kind, target });
        } else if (kind === 'prod') {
          noteMissing(node, depName);
        }
      }
    }
    return node;
  };

  const buildWorkspace = (dir: string, name: string): string => {
    const key = `importer:${dir}`;
    if (!nodes.has(key)) {
      const node: LockNode = { key, name, kind: 'workspace', edges: [] };
      nodes.set(key, node);
      for (const [depName, dep] of importers.get(dir)?.deps ?? []) {
        const target = resolveRef(dir, depName, dep.ref);
        if (target !== undefined) {
          node.edges.push({ kind: dep.kind, target });
        } else if (dep.kind === 'prod') {
          noteMissing(node, depName);
        }
      }
    }
    return key;
  };

  /** Resolve a reference found under `depName` (in the importer at `importerDir`) to a node key. */
  function resolveRef(importerDir: string, depName: string, ref: string): string | undefined {
    if (ref.startsWith('link:')) {
      const dir = posixDir(`${importerDir}/${ref.slice(5)}`);
      if (importers.has(dir)) {
        return buildWorkspace(dir, depName);
      }
      const key = `link:${dir}`;
      if (!nodes.has(key)) {
        nodes.set(key, { key, name: depName, kind: 'link', edges: [] });
      }
      return key;
    }
    let rawKey: string | undefined;
    if (isSource(ref) || ref.startsWith('/')) {
      // A source reference is the key itself (`file:…`, `github.com/…`); an alias is a whole `/name@version`.
      const alias = ref.startsWith('/') && !sourceKeys.has(ref) ? canon(ref) : undefined;
      rawKey = index.get(
        alias !== undefined
          ? `${alias.name ?? ''}@${alias.ref}`
          : ref.startsWith('/')
            ? ref.slice(1)
            : ref,
      );
    } else if (!/^\d/.test(ref) && ref.includes('@', 1)) {
      // 9.0 alias: `realName@version`
      rawKey = index.get(ref);
    } else {
      rawKey = index.get(`${depName}@${ref}`);
    }
    return rawKey === undefined ? undefined : buildPackage(rawKey, depName).key;
  }

  return {
    manager: 'pnpm',
    nodes,
    resolveDirect(importerDir, name) {
      const importer = importers.get(posixDir(importerDir));
      const dep = importer?.deps.get(name);
      return dep === undefined ? undefined : resolveRef(posixDir(importerDir), name, dep.ref);
    },
  };
}
