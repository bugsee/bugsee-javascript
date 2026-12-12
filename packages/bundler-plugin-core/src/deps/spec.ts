// Classifying where a resolved package came from, from the strings lockfiles use for it. Shared by the
// parsers: the same git URL / tarball URL / `file:` shapes recur across npm, pnpm, Yarn and Bun.
import type { NodeKind } from './model';

/**
 * What may leave the machine of a dependency's source URL: scheme, host, port, path. Never userinfo, query or fragment.
 * The same rule as `sanitize_dep_url` in bugsee-cli (src/cli/ios_deps.rs) and the iOS port, with the same test cases:
 *
 * - userinfo is everything up to the LAST `@` of the string (a password can itself contain `@` or `/`);
 * - the query and fragment are dropped;
 * - an `@` AFTER the first `?`/`#` is ambiguous (userinfo or part of a query): the URL is omitted, the entry kept;
 * - scp-style `git@host:org/repo` becomes `ssh://host/org/repo` (the user is dropped too).
 *
 * npm's hosting shorthands (`github:owner/repo#ref`) name no host to normalise, so they keep their spelling, minus
 * the fragment.
 */
export function redactUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  const split = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s.exec(trimmed);
  const scheme = split?.[1];
  const rest0 = split?.[2] ?? trimmed;
  const marker = rest0.search(/[#?]/);
  const at = rest0.lastIndexOf('@');
  if (marker >= 0 && at >= 0 && marker < at) {
    return undefined;
  }
  let rest = at >= 0 ? rest0.slice(at + 1) : rest0;
  const cut = rest.search(/[#?]/);
  rest = cut >= 0 ? rest.slice(0, cut) : rest;

  let out: string;
  if (scheme !== undefined) {
    if (scheme.toLowerCase() === 'file') {
      out = `${scheme}://${rest}`;
    } else if (rest === '') {
      return undefined;
    } else {
      out = `${scheme}://${rest}`;
    }
  } else if (/^(?:github|gitlab|bitbucket|gist):/i.test(rest)) {
    out = rest;
  } else {
    out = scpToSsh(rest);
  }
  return out === '' ? undefined : out;
}

function scpToSsh(value: string): string {
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(value)) {
    return value; // a Windows drive path
  }
  const headEnd = value.indexOf('/') < 0 ? value.length : value.indexOf('/');
  let colon = -1;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    colon = close >= 0 && value[close + 1] === ':' ? close + 1 : -1;
  } else {
    colon = value.slice(0, headEnd).indexOf(':');
  }
  if (colon < 0) {
    return value;
  }
  const host = value.slice(0, colon);
  const path = value.slice(colon + 1);
  return path.startsWith('/') ? `ssh://${host}${path}` : `ssh://${host}/${path}`;
}

/**
 * The commit a git source is pinned to, kept in `version` since the sanitised URL drops it: `…#<hex>`, Berry's
 * `#commit=<hex>`, and the hosts' tarball spellings (GitHub `/tar.gz/<sha>`, GitLab `?sha=` / `?ref=`, Bitbucket
 * `/get/<sha>.tar.gz`).
 */
export function gitCommit(raw: string): string | undefined {
  const value = raw.trim();
  return (
    /#(?:[^#]*&)?commit=([0-9a-f]{7,40})$/i.exec(value)?.[1] ??
    /#([0-9a-f]{7,40})$/i.exec(value)?.[1] ??
    /\/tar\.gz\/([0-9a-f]{40})(?:[/?#]|$)/i.exec(value)?.[1] ??
    /[?&](?:sha|ref)=([0-9a-f]{40})(?:[&#]|$)/i.exec(value)?.[1] ??
    /\/(?:get|archive)\/([0-9a-f]{40})\.tar\.gz(?:[?#]|$)/i.exec(value)?.[1]
  );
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
    // a repository page on a known host (`https://github.com/o/r#1.0.2`), not a file inside one
    /^https?:\/\/(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org)\/[^/#?]+\/[^/#?]+\/?(?:[#?]|$)/i.test(
      spec,
    ) ||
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
    return { kind: 'git', url: spec };
  }
  if (isFileSpec(spec) || isRemoteTarball(spec)) {
    return { kind: 'file', url: isRemoteTarball(spec) ? spec : undefined };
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
