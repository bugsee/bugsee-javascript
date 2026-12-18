// Classifying where a resolved package came from, from the strings lockfiles use for it. Shared by the
// parsers: the same git URL / tarball URL / `file:` shapes recur across npm, pnpm, Yarn and Bun.
import type { NodeKind } from './model';

/** Schemes whose `scheme:rest` text is a package specifier (not a network address): `redactUrl` step 1, class 4. */
const SPECIFIER_SCHEMES: ReadonlySet<string> = new Set([
  'github',
  'gitlab',
  'bitbucket',
  'gist',
  'file',
  'link',
  'portal',
  'workspace',
  'npm',
  'patch',
  'catalog',
  'jsr',
  'exec',
]);
const GIT_SHORTHANDS: ReadonlySet<string> = new Set(['github', 'gitlab', 'bitbucket', 'gist']);

/** Cut the fragment (from the first `#`), then the query (from the first `?`): the earlier of the two wins. */
function cutQueryAndFragment(value: string): string {
  const at = value.search(/[#?]/);
  return at < 0 ? value : value.slice(0, at);
}

/**
 * What may leave the machine of a dependency's source URL: scheme, host, port, path. Never userinfo, query or fragment.
 * This is the ONE algorithm of `sdk/build-info/dependencies.md` (bugsee/specs, "### URL redaction", commit 2468d02),
 * the same for every producer, with the spec's conformance vectors pinned verbatim in `spec.test.ts`. In short:
 *
 * - step 0: trim ASCII whitespace; any remaining control character omits the URL;
 * - step 1: the FIRST matching class of URL, local path, scp-style, specifier (`github:o/r`, `npm:x@1`, …) or
 *   authority form (`tok3n@host/org/repo`, a URL without a scheme);
 * - step 2: local paths and specifiers lose their fragment and query; scp becomes `ssh://host/path`; URL and
 *   authority form are tested for ambiguity on the ORIGINAL string (an `@` after the first `/` or `\`, or after a
 *   `#`/`?` before it: omit, never guess), then cut, then everything up to the last `@` of the authority is dropped;
 * - step 3: an empty result, or one holding an encoded `@` (`%(25)*40`), is omitted.
 *
 * `undefined` means "omit the url, keep the entry".
 */
export function redactUrl(raw: string): string | undefined {
  const text = raw.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what step 0 rejects
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    return undefined;
  }
  const out = redactClassified(text);
  return out === undefined || out === '' || /%(?:25)*40/i.test(out) ? undefined : out;
}

/**
 * The privacy rule on top of {@link redactUrl} (kept out of it so its conformance vectors stay): a producer MUST NOT
 * emit the url of a source that is a local path or a `file:` / `*+file:` URL (`git+file:///Users/alice/src/fork.git`
 * would send the user name). The entry stays; only its `url` key is dropped. Use this wherever a url is EMITTED.
 */
export function shareableUrl(raw: string): string | undefined {
  const url = redactUrl(raw);
  if (url === undefined) {
    return undefined;
  }
  const isLocal =
    url.startsWith('/') ||
    url === '~' ||
    /^(?:\.{1,2}[/\\]|~\/|[A-Za-z]:[/\\])/.test(url) ||
    /^(?:[A-Za-z][A-Za-z0-9+.-]*\+)?file:/i.test(url);
  return isLocal ? undefined : url;
}

function redactClassified(text: string): string | undefined {
  // 1. URL: what precedes the first `://` is a whole scheme
  const sep = text.indexOf('://');
  if (sep > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(text.slice(0, sep))) {
    return redactAuthority(text.slice(sep + 3), text.slice(0, sep));
  }
  // 2. local path
  if (
    (text.startsWith('/') && text[1] !== '/' && text[1] !== '\\') ||
    /^(?:\.{1,2}[/\\]|~\/)/.test(text) ||
    text === '~' ||
    /^[A-Za-z]:[/\\]/.test(text)
  ) {
    return cutQueryAndFragment(text);
  }
  // 3. scp-style `[user@]host:path`
  const scp = /^(?:([^:/\\@]+)@)?([^:/\\@]+):([\s\S]*)$/.exec(text);
  if (scp !== null) {
    const [, user, host = '', path = ''] = scp;
    if (
      !host.startsWith('[') &&
      path !== '' &&
      !path.includes('@') &&
      !path.startsWith('//') &&
      !/^\d+(?:\/|$)/.test(path) &&
      (user !== undefined || host.includes('.'))
    ) {
      const cut = cutQueryAndFragment(path);
      return `ssh://${host}/${cut.startsWith('/') ? cut.slice(1) : cut}`;
    }
  }
  // 4. specifier
  const slash = text.search(/[/\\]/);
  const colon = text.indexOf(':');
  if (slash < 0 || (colon >= 0 && colon < slash)) {
    const scheme = colon >= 0 ? text.slice(0, colon) : '';
    const after = colon >= 0 ? cutQueryAndFragment(text.slice(colon + 1)) : '';
    const closedList =
      SPECIFIER_SCHEMES.has(scheme) &&
      !after.includes(':') &&
      !/%40/i.test(after) &&
      !(GIT_SHORTHANDS.has(scheme) && text.includes('@'));
    if (closedList || !text.includes('@')) {
      return cutQueryAndFragment(text);
    }
  }
  // 5. authority form: a URL without a scheme
  return redactAuthority(text, undefined);
}

/** Steps 2 (URL / authority form) and 4 of the spec: `rest` is the text after `scheme://`, or the whole text. */
function redactAuthority(rest0: string, scheme: string | undefined): string | undefined {
  const slash = rest0.search(/[/\\]/);
  const marker = rest0.search(/[#?]/);
  if (
    (slash >= 0 && rest0.indexOf('@', slash) >= 0) ||
    (marker >= 0 && (slash < 0 || marker < slash) && rest0.indexOf('@', marker) >= 0)
  ) {
    return undefined; // ambiguous: a path `@`, or a credential holding a `/`, `\`, `#` or `?`
  }
  const body = cutQueryAndFragment(rest0);
  const end = body.search(/[/\\]/);
  const authority = end < 0 ? body : body.slice(0, end);
  const stripped = body.slice(authority.lastIndexOf('@') + 1);
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  const fileLike = scheme !== undefined && /^(?:.*\+)?file$/i.test(scheme);
  if ((host === '' && !fileLike) || host.startsWith(':')) {
    return undefined;
  }
  return scheme === undefined ? stripped : `${scheme}://${stripped}`;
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
    // the path pin comes before a trailing `#<hex>`: Yarn 1 ends `/tar.gz/<commit>` with a `#<sha1>` CHECKSUM
    /\/tar\.gz\/([0-9a-f]{40})(?:[/?#]|$)/i.exec(value)?.[1] ??
    /#([0-9a-f]{7,40})$/i.exec(value)?.[1] ??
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
    // GitLab nests repositories in subgroups (`gitlab.com/g/sub/r`): two or more segments, but never a `/-/` page,
    // nor a legacy sub-route (blob, raw, tree, repository, builds, uploads, archive) WITH a path after it (a project
    // may be NAMED `archive`; a subgroup of that name followed by a project is indistinguishable from a route),
    // nor a tarball / zip download
    /^https?:\/\/(?:www\.)?gitlab\.com\/(?!api\/)(?![^/#?]+\/[^/#?]+\/(?:[^/#?]+\/)*(?:-|blob|raw|tree|repository|builds|uploads|archive|commit|commits)\/[^/#?])(?![^#?]*\.(?:tgz|tar|tar\.gz|zip)(?:[#?]|$))[^/#?]+(?:\/[^/#?]+)+\/?(?:[#?]|$)/i.test(
      spec,
    ) ||
    // a codeload tarball of ONE commit (`/tar.gz/<40 hex>`) is that commit of a GitHub repository
    /^https?:\/\/codeload\.github\.com\/[^/#?]+\/[^/#?]+\/tar\.gz\/[0-9a-f]{40}(?:[#?]|$)/i.test(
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

/** What a lockfile entry says besides `resolved`: enough to tell a registry download from a remote-tarball dependency. */
export interface ResolvedEvidence {
  integrity?: unknown;
  version?: unknown;
  /** The dependency was DECLARED as a URL (`"pkg": "https://…/pkg.tgz"`): a deliberate tarball source. */
  declaredAsUrl?: boolean;
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

/**
 * Classify the URL a lockfile says a package was `resolved` from. A registry tarball (`…/name/-/name-1.0.0.tgz`)
 * is the normal case and says nothing (`undefined`); git, `file:` and any other tarball are sources.
 *
 * Registries do not all serve tarballs under `/-/` (GitHub Packages: `…/download/@acme/ui/1.2.0/<sha>`, or a URL
 * with a query string). An `http(s)` URL that is not git, with an `integrity` and a semver `version`, is a registry
 * download unless the dependency was declared as that URL (`evidence.declaredAsUrl`) or the URL pins a git commit.
 */
export function classifyResolved(
  resolved: string,
  evidence: ResolvedEvidence = {},
): { kind: NodeKind; url?: string } | undefined {
  if (/^https?:\/\/[^#?]*\/-\/[^#?/]+(?:#.*)?$/i.test(resolved)) {
    return undefined;
  }
  const source = classifySource(resolved);
  if (
    source?.kind === 'file' &&
    isRemoteTarball(resolved) &&
    evidence.declaredAsUrl !== true &&
    typeof evidence.integrity === 'string' &&
    evidence.integrity !== '' &&
    typeof evidence.version === 'string' &&
    SEMVER.test(evidence.version) &&
    // Yarn 1 ends EVERY resolved URL with `#<sha1>`: that is a checksum, not a pinned git commit
    gitCommit(resolved.replace(/#[0-9a-f]{40}$/i, '')) === undefined
  ) {
    return undefined;
  }
  return source;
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
