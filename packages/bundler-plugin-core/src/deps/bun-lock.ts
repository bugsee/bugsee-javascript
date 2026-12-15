// Bun: `bun.lock` (text, the default since Bun 1.2). JSONC — comments and trailing commas — with two maps:
//
//   "workspaces": { "": { name, dependencies, devDependencies, … }, "packages/app": { … } }
//   "packages":   { "debug": ["debug@4.3.4", "", { "dependencies": { "ms": "2.1.2" } }, "sha512-…"],
//                   "@app/x/ms": ["ms@2.1.2", …] }        <- a nested key is a conflicting version under a parent
//
// The tuple's first element is the LOCATOR `name@reference` (an alias keeps the real name there:
// `"my-ms": ["ms@2.1.3", …]`), whose reference says what the package is. The binary `bun.lockb` does not go
// through here: Bun itself prints it as a Yarn v1 lockfile (see `index.ts (bun.lockb is read through `bun bun.lockb`)`).
import {
  type EdgeKind,
  LockfileError,
  type LockNode,
  type NodeKind,
  noteMissing,
  type ParsedLockfile,
} from './model';
import { classifySource, posixDir } from './spec';

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Remove line and block comments and trailing commas, leaving string contents untouched. */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      out += text.slice(i, end + 1);
      i = end + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        i += 1;
      }
    } else if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close < 0 ? text.length : close + 2;
    } else if (ch === ',') {
      // A comma directly before `}` or `]` (whitespace and comments aside) is a trailing comma.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j] as string)) {
          j += 1;
        }
        if (text[j] === '/' && text[j + 1] === '/') {
          while (j < text.length && text[j] !== '\n') {
            j += 1;
          }
        } else if (text[j] === '/' && text[j + 1] === '*') {
          const close = text.indexOf('*/', j + 2);
          j = close < 0 ? text.length : close + 2;
        } else {
          break;
        }
      }
      if (text[j] !== '}' && text[j] !== ']') {
        out += ch;
      }
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** `@s/p/q` -> [`@s/p`, `q`]: a key's package segments, a scope keeping its name. */
function segments(key: string): string[] {
  const parts = key.split('/');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] as string;
    if (part.startsWith('@') && i + 1 < parts.length) {
      out.push(`${part}/${parts[i + 1]}`);
      i += 1;
    } else {
      out.push(part);
    }
  }
  return out;
}

/** Where a package at `from` looks for `name`: its own nested key, then each ancestor's, then the top level. */
function candidates(from: string, name: string): string[] {
  const parts = from === '' ? [] : segments(from);
  const out: string[] = [];
  for (let n = parts.length; n >= 0; n -= 1) {
    const prefix = parts.slice(0, n).join('/');
    out.push(prefix === '' ? name : `${prefix}/${name}`);
  }
  return out;
}

const SECTIONS: ReadonlyArray<[string, EdgeKind]> = [
  ['dependencies', 'prod'],
  ['optionalDependencies', 'optional'],
  ['peerDependencies', 'peer'],
  ['devDependencies', 'dev'],
];

export function parseBunLockfile(text: string): ParsedLockfile {
  let doc: unknown;
  try {
    doc = JSON.parse(stripJsonc(text));
  } catch (error) {
    throw new LockfileError(`not valid JSONC (${(error as Error).name})`);
  }
  if (!isRec(doc) || !isRec(doc.packages)) {
    throw new LockfileError('no `packages` map');
  }
  const packages = doc.packages;
  const workspaces = isRec(doc.workspaces) ? doc.workspaces : {};

  const nodes = new Map<string, LockNode>();
  const workspaceKeyByDir = new Map<string, string>();
  for (const [key, tuple] of Object.entries(packages)) {
    const locator = Array.isArray(tuple) ? tuple[0] : undefined;
    if (typeof locator === 'string' && /@workspace:/.test(locator)) {
      workspaceKeyByDir.set(
        locator.slice(locator.indexOf('@workspace:') + '@workspace:'.length),
        key,
      );
    }
  }

  const find = (from: string, name: string): string | undefined =>
    candidates(from, name).find((candidate) => Object.hasOwn(packages, candidate));

  const build = (key: string): LockNode | undefined => {
    const cached = nodes.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const tuple = packages[key];
    if (!Array.isArray(tuple) || typeof tuple[0] !== 'string') {
      return undefined;
    }
    const locator = tuple[0];
    const at = locator.indexOf('@', 1);
    const locatorName = at < 0 ? locator : locator.slice(0, at);
    const ref = at < 0 ? '' : locator.slice(at + 1);
    let kind: NodeKind = 'registry';
    let version: string | undefined = ref;
    let url: string | undefined;
    if (ref.startsWith('workspace:')) {
      kind = 'workspace';
      version = undefined;
    } else if (ref.startsWith('link:')) {
      kind = 'link';
      version = undefined;
    } else {
      // A registry tuple is `[locator, "<registry>", meta, integrity]`; every other source has an object (or
      // nothing) second. Bun also drops `file:` and a leading `./` from a tarball path (`t@vendor/t.tgz`,
      // `t@t.tgz`), so the shape of the tuple, not the spelling of the reference, tells them apart.
      const source =
        typeof tuple[1] === 'string' || ref === ''
          ? undefined
          : /^[^:]*\.(?:tgz|tar\.gz|tar)$/i.test(ref)
            ? { kind: 'file' as const } // a bare path would otherwise read as npm's `owner/repo` git shorthand
            : (classifySource(ref) ?? { kind: 'file' as const });
      if (source !== undefined) {
        kind = source.kind;
        version = undefined;
        url = source.url;
      }
    }
    // A link or workspace is known by the name the dependency was declared under, not by its target's.
    const name = kind === 'link' ? (segments(key).pop() as string) : locatorName;
    const node: LockNode = {
      key,
      name,
      ...(version !== undefined && version !== '' ? { version } : {}),
      kind,
      ...(url !== undefined ? { url } : {}),
      edges: [],
    };
    nodes.set(key, node);
    let declared: Rec;
    if (kind === 'workspace') {
      const dir = ref.slice('workspace:'.length);
      declared = isRec(workspaces[dir]) ? workspaces[dir] : {};
    } else {
      declared = tuple.find((item, index) => index > 0 && isRec(item)) ?? {};
    }
    for (const [section, edgeKind] of SECTIONS) {
      const group = declared[section];
      if (!isRec(group)) {
        continue;
      }
      for (const depName of Object.keys(group)) {
        const found = find(key, depName);
        const child = found === undefined ? undefined : build(found);
        if (child !== undefined) {
          node.edges.push({ kind: edgeKind, target: child.key });
        } else if (
          edgeKind === 'prod' &&
          !(isRec(declared.optionalDependencies) && depName in declared.optionalDependencies)
        ) {
          noteMissing(node, depName);
        }
      }
    }
    return node;
  };

  return {
    manager: 'bun',
    nodes,
    resolveDirect(importerDir, name) {
      const dir = importerDir === '.' ? '' : posixDir(importerDir);
      const owner = dir === '' ? '' : (workspaceKeyByDir.get(dir) ?? '');
      const found = find(owner, name);
      return found === undefined ? undefined : build(found)?.key;
    },
  };
}
