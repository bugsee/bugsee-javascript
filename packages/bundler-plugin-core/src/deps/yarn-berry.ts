// Yarn Berry (2/3/4): `yarn.lock` with a `__metadata` header. It is plain YAML, one entry per RESOLVED package:
//
//   "debug@npm:4.3.4":                                  <- every descriptor that resolved here (comma-joined)
//     version: 4.3.4
//     resolution: "debug@npm:4.3.4"                     <- the locator: `name@protocol:reference`
//     dependencies: { ms: "npm:2.1.2" }                 <- name -> range (a descriptor, protocol included)
//
// The protocol of the locator says what the package is: `npm:` a registry package (an alias keeps the REAL
// name in the locator: `my-ms@npm:ms@2.1.3` resolves to `ms@npm:2.1.3`), `patch:` a registry package with a
// patch applied (the base version is the `version` field), `workspace:`, `link:` / `portal:`, `file:` / `exec:`,
// anything else a git URL. The lockfile is the same under Plug'n'Play (there is no `node_modules` either way).
// Peer dependencies are resolved at install time and are not recorded, so there are no peer edges here.
import { parse } from 'yaml';
import {
  type EdgeKind,
  LockfileError,
  type LockNode,
  type NodeKind,
  noteMissing,
  type ParsedLockfile,
  type WorkspacePackage,
} from './model';
import { isGitSpec } from './spec';

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** `a@^1`, `@s/a@npm:^1` -> name and range. */
function split(descriptor: string): { name: string; range: string } {
  const at = descriptor.indexOf('@', 1);
  return at < 0
    ? { name: descriptor, range: '' }
    : { name: descriptor.slice(0, at), range: descriptor.slice(at + 1) };
}

/** Drop the `::locator=…` / `::__archiveUrl=…` qualifiers Yarn appends to a descriptor. */
function stripQualifiers(descriptor: string): string {
  const at = descriptor.indexOf('::');
  return at < 0 ? descriptor : descriptor.slice(0, at);
}

/** The `locator=` qualifier of a descriptor (`…::locator=%40a%2Fb%40workspace%3Ax`), decoded; none when absent. */
function qualifierLocator(descriptor: string): string | undefined {
  const at = descriptor.indexOf('::');
  const found = (at < 0 ? [] : descriptor.slice(at + 2).split('&')).find((p) =>
    p.startsWith('locator='),
  );
  if (found === undefined) {
    return undefined;
  }
  const raw = found.slice('locator='.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** A descriptor as declared by one parent: the same relative `file:` spec in two workspaces is two entries. */
const scoped = (descriptor: string, locator: string): string => `${descriptor}::${locator}`;

function classify(reference: string): { kind: NodeKind; url?: string } {
  if (/^patch:/.test(reference)) {
    // A patch is what it wraps: `patch:ms@npm%3A2.1.2#…` a registry package, `patch:x@https%3A//…git#…` a git one.
    let inner = reference.slice('patch:'.length).split('#')[0] ?? '';
    try {
      inner = decodeURIComponent(inner);
    } catch {
      // an undecodable wrapper stays as written
    }
    const at = inner.indexOf('@', 1);
    return at < 0 ? { kind: 'registry' } : classify(inner.slice(at + 1));
  }
  if (/^npm:/.test(reference)) {
    return { kind: 'registry' };
  }
  if (/^workspace:/.test(reference)) {
    return { kind: 'workspace' };
  }
  if (/^(link|portal):/.test(reference)) {
    return { kind: 'link' };
  }
  if (/^(file|exec):/.test(reference)) {
    return { kind: 'file' };
  }
  if (/^https?:/.test(reference) && !isGitSpec(reference)) {
    return { kind: 'file', url: reference };
  }
  return { kind: 'git', url: reference };
}

/** Yarn 4.10+ catalogs: the default one (`catalog:`) and the named ones (`catalog:<name>`), by package name. */
export interface YarnCatalogs {
  default: Record<string, string>;
  named: Record<string, Record<string, string>>;
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Yarn's rc-value interpolation, restricted to the forms every Yarn release agrees on: `${VAR}`, `${VAR:-fallback}`
 * (fallback when unset OR empty) and `${VAR-fallback}` (when unset), with a name that starts with a letter and a
 * fallback holding no `$` or `}`. Anything else (escapes, nested substitutions, `${VAR:}`, odd names, an unset
 * variable with no fallback, which Yarn rejects) is a value we cannot know: it is dropped (`undefined`), not guessed.
 * `env === null`: the environment is not reliably known, so any value that needs it is dropped.
 */
function interpolate(value: string, env: Env | null): string | undefined {
  if (!value.includes('${')) {
    return value; // nothing to interpolate: kept as written, backslashes included
  }
  if (env === null || value.includes('\\')) {
    return undefined;
  }
  let unknown = false;
  const out = value.replace(
    /\$\{([A-Za-z][A-Za-z0-9_]*)(?:(:)?-([^}$]*))?\}/g,
    (_match, name: string, colon: string | undefined, fallback: string | undefined) => {
      const set = Object.hasOwn(env ?? {}, name) ? env?.[name] : undefined; // never a prototype name (`constructor`)
      if (set !== undefined && !(colon !== undefined && set === '')) {
        return set;
      }
      if (fallback === undefined) {
        unknown = true;
        return '';
      }
      return fallback;
    },
  );
  return unknown || out.includes('${') ? undefined : out;
}

function stringMap(value: unknown, env: Env | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRec(value)) {
    for (const [key, entry] of Object.entries(value)) {
      const expanded = typeof entry === 'string' ? interpolate(entry, env) : undefined;
      if (expanded !== undefined) {
        out[key] = expanded;
      }
    }
  }
  return out;
}

/**
 * A `.yarnrc.yml` as Yarn reads it: the FAILSAFE schema (`ms: 2` is the range "2", not a number) and `json: true`
 * (the last of a duplicate key wins, none is an error). `undefined` when it is not YAML; an empty file is `{}`.
 */
function readRc(yarnrc: string): Rec | undefined {
  try {
    const doc: unknown = parse(yarnrc, {
      schema: 'failsafe',
      logLevel: 'error',
      uniqueKeys: false,
    });
    return isRec(doc) ? doc : {};
  } catch {
    return undefined;
  }
}

/**
 * Does this rc file set `injectEnvironmentFiles`? Decided on the PARSED keys (a YAML escape such as
 * `"\u0069njectEnvironmentFiles"` is that key too). A file that is not YAML cannot be ruled out: `true`.
 */
export function yarnrcInjectsFiles(yarnrc: string): boolean {
  const rc = readRc(yarnrc);
  return rc === undefined || Object.hasOwn(rc, 'injectEnvironmentFiles');
}

/** Does any PARSED catalog value contain a `${` (an environment reference, escaped or not in the file)? */
export function catalogNeedsEnvironment(yarnrc: string): boolean {
  const rc = readRc(yarnrc) ?? {};
  const tables = [rc.catalog, ...(isRec(rc.catalogs) ? Object.values(rc.catalogs) : [])];
  return tables.some(
    (table) =>
      isRec(table) && Object.values(table).some((v) => typeof v === 'string' && v.includes('${')),
  );
}

/** Read the `catalog` / `catalogs` of a project's `.yarnrc.yml`; anything unreadable is an empty catalog. */
export function parseYarnCatalogs(yarnrc: string, env: Env | null): YarnCatalogs {
  // `env` is required by type; an untyped caller that omits it still means "not checked", never an empty environment
  const known = env ?? null;
  const doc = readRc(yarnrc);
  if (doc === undefined) {
    return { default: {}, named: {} };
  }
  const rc = doc;
  const named: Record<string, Record<string, string>> = {};
  if (isRec(rc.catalogs)) {
    for (const [name, entries] of Object.entries(rc.catalogs)) {
      named[name] = stringMap(entries, known);
    }
  }
  return { default: stringMap(rc.catalog, known), named };
}

export function parseYarnBerryLockfile(
  text: string,
  workspaces: readonly WorkspacePackage[] = [],
  catalogs: YarnCatalogs = { default: {}, named: {} },
  resolutions: unknown = {},
): ParsedLockfile {
  let doc: unknown;
  try {
    // logLevel: the yaml package would otherwise print a warning that quotes the offending line to stderr.
    doc = parse(text, { logLevel: 'error' });
  } catch (error) {
    throw new LockfileError(`not valid YAML (${(error as Error).name})`);
  }
  if (!isRec(doc) || !isRec(doc.__metadata)) {
    throw new LockfileError('not a Yarn Berry lockfile (no __metadata)');
  }

  const nodes = new Map<string, LockNode>();
  // descriptor -> node, last one wins: the fallback when the declaring package is unknown or the lockfile
  // does not qualify the descriptor
  const byDescriptor = new Map<string, string>();
  // descriptor + the locator of the package that declared it (Berry qualifies a relative `file:` / `link:`
  // descriptor with it, so two workspaces declaring the same spec each keep their own entry)
  const byScopedDescriptor = new Map<string, string>();
  const records = new Map<string, Rec>();
  const workspaceDirs = new Map<string, string>(); // workspace dir -> node key

  for (const [rawKey, value] of Object.entries(doc)) {
    if (rawKey === '__metadata' || !isRec(value)) {
      continue;
    }
    const resolution = str(value.resolution);
    if (resolution === undefined) {
      continue;
    }
    const locator = split(stripQualifiers(resolution));
    const reference = locator.range;
    const { kind, url } = classify(reference);
    const version = str(value.version);
    const node: LockNode = {
      key: resolution,
      // `patch:ms@npm%3A…#…` names the package before the protocol, like every locator.
      name: locator.name,
      ...(version !== undefined && kind !== 'workspace' && kind !== 'link' ? { version } : {}),
      kind,
      ...(url !== undefined ? { url } : {}),
      edges: [],
    };
    nodes.set(node.key, node);
    records.set(node.key, value);
    for (const descriptor of rawKey.split(',')) {
      const trimmed = descriptor.trim();
      const bare = stripQualifiers(trimmed);
      byDescriptor.set(bare, node.key);
      const owner = qualifierLocator(trimmed);
      if (owner !== undefined) {
        byScopedDescriptor.set(scoped(bare, owner), node.key);
      }
    }
    if (kind === 'workspace') {
      const dir = reference.slice('workspace:'.length);
      workspaceDirs.set(dir === '.' ? '' : dir, node.key);
    }
  }

  // name -> every package locked under it (an alias is named by its real package)
  const byName = new Map<string, Set<string>>();
  for (const node of nodes.values()) {
    if (node.kind !== 'workspace' && node.kind !== 'link') {
      byName.set(node.name, (byName.get(node.name) ?? new Set<string>()).add(node.key));
    }
  }
  const lookup = (
    name: string,
    declared: string,
    overridable: boolean,
    declaredBy?: string, // the locator (a node key) of the package whose manifest declared it
  ): string | undefined => {
    // A path-scoped `resolutions` entry (`send/debug`, `**/send/debug`) overrides what the dependent recorded
    const table = isRec(resolutions) ? resolutions : {};
    const parent = declaredBy === undefined ? undefined : nodes.get(declaredBy)?.name;
    // Yarn applies the FIRST matching entry in manifest order, bare-name rules included
    const applicable = new Set([
      name,
      `**/${name}`,
      ...(parent === undefined ? [] : [`${parent}/${name}`, `**/${parent}/${name}`]),
    ]);
    const pathScoped = Object.keys(table)
      .filter((pattern) => applicable.has(pattern))
      .map((pattern) => table[pattern])[0];
    if (overridable && typeof pathScoped === 'string') {
      // `resolutions` live in the root manifest: a relative `file:` / `link:` value is qualified with the root
      // workspace's locator, so another workspace declaring the same spec must not win
      const root = workspaceDirs.get('');
      const spellings = [`${name}@${pathScoped}`, `${name}@npm:${pathScoped}`];
      const hit =
        (root === undefined
          ? undefined
          : spellings
              .map((d) => byScopedDescriptor.get(scoped(d, root)))
              .find((key) => key !== undefined)) ??
        byDescriptor.get(spellings[0] as string) ??
        byDescriptor.get(spellings[1] as string);
      if (hit !== undefined) {
        return hit;
      }
    }
    // `catalog:` / `catalog:<name>` stands for the range the project's catalog gives the package
    let range = declared;
    if (declared.startsWith('catalog:')) {
      const group = declared.slice('catalog:'.length);
      const table = group === '' ? catalogs.default : catalogs.named[group];
      const pinned = table !== undefined && Object.hasOwn(table, name) ? table[name] : undefined;
      range = pinned ?? declared;
    }
    const spellings = [`${name}@${range}`, `${name}@npm:${range}`];
    const exact =
      (declaredBy === undefined
        ? undefined
        : spellings
            .map((d) => byScopedDescriptor.get(scoped(d, declaredBy)))
            .find((key) => key !== undefined)) ??
      byDescriptor.get(spellings[0] as string) ??
      byDescriptor.get(spellings[1] as string);
    if (exact !== undefined) {
      return exact;
    }
    // `resolutions` rewrites a descriptor: the lockfile keeps only the overriding one while the dependents still
    // record the range they asked for. When the package is locked exactly once, that one is what they got.
    const candidates = overridable ? [...(byName.get(name) ?? [])] : [];
    // Berry locks a patched package NEXT TO its base (`ms@patch:ms@npm%3A2.1.3#…` and `ms@npm:2.1.3`): that is one
    // package to a dependent, and the patched one is what is installed.
    const patched = candidates.filter((key) => key.startsWith(`${name}@patch:`));
    const distinct = candidates.filter(
      (key) =>
        !patched.some(
          (p) =>
            (nodes.get(p) as LockNode).version === (nodes.get(key) as LockNode).version &&
            p !== key,
        ),
    );
    return distinct.length === 1 ? distinct[0] : undefined;
  };

  const manifestByDir = new Map(workspaces.map((ws) => [ws.dir, ws.manifest]));
  for (const [key, node] of nodes) {
    const record = records.get(key) as Rec;
    const deps = isRec(record.dependencies) ? record.dependencies : {};
    const meta = isRec(record.dependenciesMeta) ? record.dependenciesMeta : {};
    const manifest =
      node.kind === 'workspace'
        ? manifestByDir.get([...workspaceDirs].find(([, k]) => k === key)?.[0] ?? '')
        : undefined;
    const kindOf = (name: string): EdgeKind => {
      if (manifest !== undefined) {
        // A workspace entry mixes dependencies and devDependencies: only its manifest can tell them apart.
        if (
          manifest.devDependencies?.[name] !== undefined &&
          manifest.dependencies?.[name] === undefined
        ) {
          return manifest.optionalDependencies?.[name] !== undefined ? 'optional' : 'dev';
        }
        return manifest.optionalDependencies?.[name] !== undefined ? 'optional' : 'prod';
      }
      return isRec(meta[name]) && meta[name].optional === true ? 'optional' : 'prod';
    };
    for (const [name, range] of Object.entries(deps)) {
      const target = typeof range === 'string' ? lookup(name, range, true, key) : undefined;
      if (target !== undefined && target !== key) {
        node.edges.push({ kind: kindOf(name), target });
      } else if (target === undefined && !byName.has(name) && kindOf(name) === 'prod') {
        // A name locked under SEVERAL versions is ambiguous (an overridden range), not absent.
        noteMissing(node, name);
      }
    }
  }

  return {
    manager: 'yarn',
    nodes,
    resolveDirect(importerDir, name, range) {
      const importerKey = workspaceDirs.get(importerDir === '.' ? '' : importerDir);
      const record = importerKey === undefined ? undefined : records.get(importerKey);
      const declared = isRec(record?.dependencies) ? str(record.dependencies[name]) : undefined;
      // only what the importer itself declared can have been overridden; a range from nowhere is a stale lockfile
      return lookup(name, declared ?? range, declared !== undefined, importerKey);
    },
  };
}
