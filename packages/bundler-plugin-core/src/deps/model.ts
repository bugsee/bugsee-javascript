// The format-neutral shape every lockfile parser produces, and the manifest shape the collector reads.
//
// Each parser turns its lockfile into a graph of NODES (one per resolved package) joined by EDGES that
// are already RESOLVED to a node. Resolution is the part that differs per package manager (npm walks
// `node_modules` paths, pnpm reads an importer's resolved versions, Yarn matches `name@range`
// descriptors, Bun walks nested keys), so it lives in the parser and the collector never sees it.

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/**
 * What a node IS, which decides the wire `type` / `ecosystem` the collector emits:
 * - `registry`: a package from an npm registry (OSV-scannable),
 * - `workspace`: a package of this repository (`workspace:` protocol, npm/Bun workspaces),
 * - `link`: `link:` / `portal:` (a directory outside the registry, resolved in place),
 * - `file`: a `file:` directory or tarball, `exec:`, or a remote tarball URL,
 * - `git`: a git URL (no ecosystem: OSV cannot scan it, but the URL is kept).
 */
export type NodeKind = 'registry' | 'workspace' | 'link' | 'file' | 'git';

/** `dev` edges are only ever present on a node whose lockfile entry lists devDependencies (workspaces). */
export type EdgeKind = 'prod' | 'optional' | 'peer' | 'dev';

export interface LockEdge {
  kind: EdgeKind;
  /** Key of the node this edge resolved to. */
  target: string;
}

export interface LockNode {
  /** Unique within one parsed lockfile; the parser's own identity (a path, a descriptor, a `name@version`). */
  key: string;
  /** The REAL package name: for an alias (`"foo": "npm:bar@1"`) this is `bar`. */
  name: string;
  version?: string;
  kind: NodeKind;
  /** Git / tarball location, credentials already removed. */
  url?: string;
  edges: LockEdge[];
  /**
   * Names of REQUIRED dependencies (not optional, not peer, not dev) this package lists that have no node in the
   * lockfile, so no edge could be made. Absent when every required dependency resolved.
   */
  missing?: string[];
}

/** Record a required dependency the lockfile has no node for. */
export function noteMissing(node: LockNode, name: string): void {
  node.missing = [...(node.missing ?? []), name];
}

/** The slice of a package.json the collector reads. Every field is optional: it is untrusted JSON. */
export interface Manifest {
  name?: string;
  version?: string;
  packageManager?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: unknown;
  /** Yarn: `{ "name" | "parent/name": range }`; untrusted. */
  resolutions?: unknown;
}

export interface ParsedLockfile {
  manager: PackageManager;
  nodes: ReadonlyMap<string, LockNode>;
  /**
   * What `name` (declared as `range` in the package at `importerDir`) resolved to, or `undefined` when the
   * lockfile has no such entry (not installed, e.g. an optional or peer dependency that was skipped).
   * `importerDir` is relative to the lockfile's directory, in POSIX form; `''` is the lockfile's own directory.
   */
  resolveDirect(importerDir: string, name: string, range: string): string | undefined;
}

/** A lockfile the parser cannot read. The collector turns this into a notice; it never fails a build. */
export class LockfileError extends Error {
  override readonly name = 'LockfileError';
}

/**
 * A package of the repository, found by the orchestrator from the root manifest's `workspaces`. Formats whose
 * lockfile does not list the workspace packages themselves (Yarn classic, `bun.lockb` through `bun bun.lockb`)
 * need them supplied to resolve a `workspace` dependency and to walk its own dependencies.
 */
export interface WorkspacePackage {
  name: string;
  /** POSIX path from the lockfile's directory. */
  dir: string;
  manifest: Manifest;
}
