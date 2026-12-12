// Classifying where a resolved package came from, from the strings lockfiles use for it. Shared by the
// parsers: the same git URL / tarball URL / `file:` shapes recur across npm, pnpm, Yarn and Bun.
import type { NodeKind } from './model';

/** Drop `user:password@` from a URL: lockfiles can embed a token (`git+https://x-access-token:…@host/…`). */
export function redactUrl(url: string): string {
  // `git@` is the ssh account every host shares, part of the address rather than a credential: kept for ssh only.
  // A query string can carry a token (`?access_token=…`), and never identifies the repository: dropped.
  return url
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@]*)@/i, (all, scheme: string, user: string) =>
      user === 'git' && /^(?:git\+)?ssh:/i.test(scheme) ? all : scheme,
    )
    .replace(/\?[^#]*/, '');
}

/** `packages/{app,lib}` -> `packages/app`, `packages/lib` (nested braces too): the glob syntax of `workspaces`. */
export function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open < 0) {
    return [pattern];
  }
  let depth = 0;
  let close = -1;
  for (let at = open; at < pattern.length; at += 1) {
    depth += pattern[at] === '{' ? 1 : pattern[at] === '}' ? -1 : 0;
    if (depth === 0) {
      close = at;
      break;
    }
  }
  if (close < 0) {
    return [pattern];
  }
  const alternatives: string[] = [];
  let level = 0;
  let from = open + 1;
  for (let at = open + 1; at < close; at += 1) {
    const ch = pattern[at];
    level += ch === '{' ? 1 : ch === '}' ? -1 : 0;
    if (ch === ',' && level === 0) {
      alternatives.push(pattern.slice(from, at));
      from = at + 1;
    }
  }
  alternatives.push(pattern.slice(from, close));
  return alternatives.flatMap((alternative) =>
    expandBraces(pattern.slice(0, open) + alternative + pattern.slice(close + 1)),
  );
}

/** A git source: an explicit git scheme, a hosting shorthand, a `.git` URL, or npm's `owner/repo` shorthand. */
export function isGitSpec(spec: string): boolean {
  return (
    /^(git\+[a-z]+:|git:|git@|ssh:\/\/git@|github:|gitlab:|bitbucket:|gist:)/i.test(spec) ||
    /^https?:\/\/[^#?]*\.git(?:[#?]|$)/i.test(spec) ||
    // `owner/repo#ref`: npm's shorthand. A scoped name (`@a/b`) is a package name, not a repository.
    /^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(spec)
  );
}

export function isFileSpec(spec: string): boolean {
  return /^(file:|\.{1,2}\/|\/)/.test(spec);
}

export function isRemoteTarball(spec: string): boolean {
  return /^https?:\/\//i.test(spec) && !isGitSpec(spec);
}

/** Classify a NON-registry source string, or `undefined` for one that is a plain registry version/range. */
export function classifySource(spec: string): { kind: NodeKind; url?: string } | undefined {
  if (isGitSpec(spec)) {
    return { kind: 'git', url: redactUrl(spec) };
  }
  if (isFileSpec(spec) || isRemoteTarball(spec)) {
    return { kind: 'file', url: isRemoteTarball(spec) ? redactUrl(spec) : undefined };
  }
  return undefined;
}

/**
 * Classify the URL a lockfile says a package was `resolved` from. A registry tarball (`…/name/-/name-1.0.0.tgz`)
 * is the normal case and says nothing (`undefined`); git, `file:` and any other tarball are sources.
 */
export function classifyResolved(resolved: string): { kind: NodeKind; url?: string } | undefined {
  if (/^https?:\/\/[^#?]*\/-\/[^#?/]+(?:#.*)?$/i.test(resolved)) {
    return undefined;
  }
  return classifySource(resolved);
}

/** `name` and the version from an `npm:` alias target (`npm:@scope/bar@1.2.3` -> `@scope/bar`, `1.2.3`). */
export function parseNpmAlias(spec: string): { name: string; version: string } | undefined {
  if (!spec.startsWith('npm:')) {
    return undefined;
  }
  const target = spec.slice(4);
  const at = target.lastIndexOf('@');
  if (at <= 0) {
    return { name: target, version: '' };
  }
  return { name: target.slice(0, at), version: target.slice(at + 1) };
}

/** Normalise a path to POSIX form with no leading `./` and no trailing slash; `''` for the root. */
export function posixDir(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}
