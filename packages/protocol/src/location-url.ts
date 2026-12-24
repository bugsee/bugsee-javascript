import { MAX_NESTED_DEPTH, sanitizeNestedQueryUrls as scanNested } from './nested-url';
import { redactSensitiveFragmentPairs, redactSensitivePairs } from './pairs';
import { normalizeKey, plainKey, REDACTED_URL_ENCODED } from './sensitive';
import { redactShapes, type ShapeRedactionOptions, unfinishedSecretStart } from './shapes';
import { sanitizeUrlCore } from './url';

// Sanitizer for the page's OWN address: the `url` system trace and the navigation breadcrumbs. It builds on
// `sanitizeUrlCore` (the network sanitizer's engine, which scans http(s)-style `scheme://authority/path?query#fragment`)
// and adds what a PAGE address needs: a page can be at any address the browser opens, and `data:text/plain;token=abc,hello`
// would have its payload read as `key=value` pairs and half-eaten, `file:`/`javascript:` URLs would pass through whole (a
// local path names the user's home directory), and nothing nested in a query value would be scanned. So this layer adds
// deliberate SCHEME HANDLING, the location denylist, a tolerant bounded scan of a URL nested inside a query or fragment
// value (`?next=https://x/?token=…`), and a browser-like normalisation of raw strings. (The network `sanitizeUrl` itself
// only gained the userinfo of `blob:`/`filesystem:` URLs and the fragment cut at `#key=`; none of the rest.)
//
// Never throws: a URL we merely observed must not break the host. Linear: no recursion except the bounded nested
// scan below (constant depth, each level scanning only its own sub-string, so total work stays a small multiple of
// the input length; `pairs.ts` explains the quadratic version that this must not become).

/**
 * The longest address processed. The default sanitizer is linear, but a page can set a megabyte `location` (~0.9 s of
 * main-thread time measured for 1 MB, inside the app's own `pushState`), so anything longer is clipped BEFORE any
 * work and carries a marker. A secret past the cut is dropped with the rest of the tail.
 */
const MAX_INPUT_CHARS = 8192;
/** Appended to a clipped address (and to a clipped `urlSanitizer` result). */
export const TRUNCATED_URL_MARKER = '%3Ctruncated%3E';

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
/** `scheme://authority` at the start of a blob/filesystem inner URL (the authority ends at `/`, `?`, `#` or `\`). */
const INNER_ORIGIN = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#\\]*)/;

/** A scheme whose body is data or code, not an address: nothing of it is kept. */
const OPAQUE_SCHEMES = new Set(['data', 'javascript', 'vbscript']);
/** A scheme that wraps an origin plus an unguessable handle: only the origin is kept. */
const ORIGIN_ONLY_SCHEMES = new Set(['blob', 'filesystem']);
/** Schemes the WHATWG parser treats as "special": a backslash is a slash and any run of slashes after the scheme is
 *  `//`. An un-normalised string (a framework `href`, a direct caller) is normalised the same way before scanning. */
const SPECIAL_SCHEMES = new Set(['http', 'https', 'ws', 'wss', 'ftp']);

/**
 * Keys redacted in a page ADDRESS on top of the shared URL-parameter denylist (`isSensitiveUrlKey`: the shared substring
 * list, the exact names `code` / `key` and the closed compound list). These are the session-ish keys that are too common
 * or too ambiguous for a network URL but identify a login in a page address. Matched EXACTLY (after the shared key
 * normalisation: lower case, no `-` `_` `.` or whitespace; a form `+` is a space and a trailing `[]`/`[n]` is dropped),
 * never as substrings: `state` as a substring would eat `estate` and `statement`. `t` is deliberately NOT redacted: far
 * too common, and a false redaction loses a screen's identity.
 */
const LOCATION_EXTRA_KEYS = new Set(['state', 'session', 'sid', 'ticket']);

const isLocationKey = (decodedKey: string): boolean =>
  LOCATION_EXTRA_KEYS.has(normalizeKey(plainKey(decodedKey)));

/** The nested scan, each nested value sanitized as a full page address one level deeper. */
const sanitizeNestedQueryUrls = (
  input: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string => scanNested(input, options, depth, sanitizeAddress);

const redactPairs = (value: string): string =>
  redactSensitivePairs(value, 0, value.length, false, isLocationKey);

/**
 * `file:` keeps `file:///…/<last path segment>`, so a local path (`/Users/bob/…`, `C:\Users\…`, a UNC host) never
 * reaches the bundle while the page is still recognisable. The query and fragment are kept and redacted like http's:
 * an Electron app routing on `file:///app/index.html#/orders/42` is told apart by its fragment.
 */
function sanitizeFileUrl(
  afterScheme: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  // The browser reads a backslash in the path of a `file:` URL as a slash (the query and fragment keep theirs).
  const delimiter = afterScheme.search(/[?#]/);
  const head = delimiter < 0 ? afterScheme : afterScheme.slice(0, delimiter);
  let rest = head.replace(/\\/g, '/') + (delimiter < 0 ? '' : afterScheme.slice(delimiter));
  if (rest.startsWith('//')) {
    const end = rest.slice(2).search(/[/?#]/);
    rest = end < 0 ? '' : rest.slice(2 + end); // drop the authority (a host / UNC share)
  }
  const hash = rest.indexOf('#');
  const fragment = hash < 0 ? undefined : rest.slice(hash + 1);
  const beforeHash = hash < 0 ? rest : rest.slice(0, hash);
  const question = beforeHash.indexOf('?');
  const query = question < 0 ? undefined : beforeHash.slice(question + 1);
  const path = question < 0 ? beforeHash : beforeHash.slice(0, question);
  const segment = path.slice(path.lastIndexOf('/') + 1);
  const keptSegment = redactSensitivePairs(segment, 0, segment.length, true, isLocationKey);
  const keptQuery = query === undefined ? undefined : redactPairs(query);
  const keptFragment =
    fragment === undefined
      ? undefined
      : redactSensitiveFragmentPairs(fragment, 0, fragment.length, isLocationKey);
  const built = `file:///…/${keptSegment}${keptQuery === undefined ? '' : `?${keptQuery}`}${
    keptFragment === undefined ? '' : `#${keptFragment}`
  }`;
  // A `file:` page (an Electron renderer) carries the same return-URL query as any other, so it gets the nested scan too.
  return redactShapes(sanitizeNestedQueryUrls(built, options, depth), options);
}

/** Strip the browser-ignored characters, skip leading C0/space, and normalise the slashes of a special scheme. */
function normalise(input: string): string {
  // The browser drops tab/CR/LF anywhere in a URL and skips leading C0 controls and spaces, so `java\tscript:` IS
  // `javascript:`. Normalise first, or the scheme check below is a bypass.
  const stripped = input.replace(/[\t\n\r]/g, '');
  let from = 0;
  while (from < stripped.length && stripped.charCodeAt(from) <= 0x20) {
    from += 1;
  }
  const url = stripped.slice(from);
  const scheme = SCHEME.exec(url);
  if (scheme === null || !SPECIAL_SCHEMES.has((scheme[1] as string).toLowerCase())) {
    return url;
  }
  // `https:/u:p@a.com`, `https:u:p@a.com` and `https:\\u:p@a.com\x` all mean `https://u:p@a.com/x`.
  const rest = url.slice(scheme[0].length);
  const delimiter = rest.search(/[?#]/);
  const head = (delimiter < 0 ? rest : rest.slice(0, delimiter)).replace(/\\/g, '/');
  return `${scheme[0]}//${head.replace(/^\/+/, '')}${delimiter < 0 ? '' : rest.slice(delimiter)}`;
}

function sanitizeAddress(
  input: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  // Clip FIRST, before any scan (even the normalisation reads the whole string): a megabyte `location` cost ~0.9 s of
  // main-thread time. A cut that lands inside a percent-escape drops the partial escape, so a half escape never
  // glues itself to the marker.
  const clipped = input.length > MAX_INPUT_CHARS;
  const normalised = normalise(clipped ? input.slice(0, MAX_INPUT_CHARS) : input);
  const scheme = SCHEME.exec(normalised);
  const name = scheme === null ? undefined : (scheme[1] as string).toLowerCase();
  if (name !== undefined && OPAQUE_SCHEMES.has(name)) {
    return `${name}:${REDACTED_URL_ENCODED}`;
  }
  // And backs off before a secret the cut would leave half-written (#700): a partial token no longer matches the shape rules.
  // The back-off can itself cut inside an escape (`%2AKIA…`: the `A` is both a hex digit and a shape start), so the partial-escape trim runs AFTER it.
  const unfinished = clipped ? unfinishedSecretStart(normalised) : -1;
  const url = clipped
    ? (unfinished < 0 ? normalised : normalised.slice(0, unfinished)).replace(/%[0-9A-Fa-f]?$/, '')
    : normalised;
  const result = sanitizeBounded(
    url,
    scheme === null ? undefined : scheme[0].length,
    name,
    options,
    depth,
  );
  return clipped ? result + TRUNCATED_URL_MARKER : result;
}

function sanitizeBounded(
  url: string,
  schemeLength: number | undefined,
  name: string | undefined,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  if (name !== undefined && schemeLength !== undefined) {
    const rest = url.slice(schemeLength);
    if (ORIGIN_ONLY_SCHEMES.has(name)) {
      const origin = INNER_ORIGIN.exec(rest);
      if (origin === null) {
        return `${name}:${REDACTED_URL_ENCODED}`; // `blob:null/…`: an opaque origin, nothing to keep
      }
      // The authority's userinfo is dropped WHOLE (everything up to the LAST `@`), not just its password.
      const authority = origin[2] as string;
      return `${name}:${origin[1]}://${authority.slice(authority.lastIndexOf('@') + 1)}`;
    }
    if (name === 'view-source') {
      return depth >= MAX_NESTED_DEPTH
        ? `${name}:${REDACTED_URL_ENCODED}`
        : `${name}:${sanitizeAddress(rest, options, depth + 1)}`;
    }
    if (name === 'file') {
      return sanitizeFileUrl(rest, options, depth);
    }
  }
  const flat = sanitizeUrlCore(url, options, isLocationKey);
  return sanitizeNestedQueryUrls(flat, options, depth);
}

/**
 * Sanitize the page's own address. Rules, by input:
 *  - a string over 8192 characters is clipped to that FIRST (before any scan), sanitized, and marked `%3Ctruncated%3E`;
 *  - `data:`, `javascript:`, `vbscript:` become `<scheme>:%3Credacted%3E` (the body is data or code, never an address);
 *  - `blob:` / `filesystem:` keep only the inner origin (`blob:https://a.com`), never userinfo, path or query;
 *  - `file:` becomes `file:///…/<last segment>` (query and fragment kept, redacted as for http);
 *  - `view-source:` sanitizes what it wraps;
 *  - an `http(s)`/`ws(s)`/`ftp` string is first normalised like a browser would (`https:/u:p@a.com` is
 *    `https://u:p@a.com`, a backslash is a slash);
 *  - everything else is `sanitizeUrl` (userinfo password, sensitive query/fragment/matrix values, secret shapes) with
 *    the location denylist added (exact keys `code`, `state`, `session`, `sid`, `sig`, `ticket`; the shared
 *    substring list already catches `sessionid`, `signature`, `otp`, `code_verifier`), the hash-router query scanned,
 *    and URLs or paths with a query nested in a query or fragment value scanned to two levels (raw, or percent-encoded
 *    once or twice, with invalid escapes tolerated). `file:` pages get the nested scan too.
 * Not covered, by design: ids, emails, long base64 and local paths in a PATH segment (only token shapes and sensitive
 * `;key=value` matrix segments are), and keys outside the denylist. Returns the placeholder for a non-string, and
 * never throws.
 */
export function sanitizeLocationUrl(url: string, options?: ShapeRedactionOptions): string {
  if (typeof url !== 'string') {
    return REDACTED_URL_ENCODED;
  }
  try {
    return sanitizeAddress(url, options, 0);
  } catch {
    return REDACTED_URL_ENCODED; // fail closed: an unreadable address is not shipped
  }
}

/**
 * The name of a navigation (a transaction name): the PATH of the sanitized address, with no query or fragment. For an
 * address with an authority (`https://a.com/p?q`, `file:///…/x`) that is the path after the host; for one without
 * (`blob:https://a.com`, `data:…`, `about:blank?code=C`, `view-source:https://a.com/p/q?x`) it is the sanitized address with
 * its query and fragment removed. Given the absolute `href`, a `file:` page names as `/…/index.html`, never as the raw
 * directory; given only a pathname it is sanitized as a relative address.
 */
export function sanitizeLocationName(href: string | undefined, pathname: string): string {
  const sanitized = sanitizeLocationUrl(href ?? pathname);
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/.exec(sanitized);
  const withoutQuery = (value: string): string => value.replace(/[?#].*$/s, '');
  if (authority === null) {
    return withoutQuery(sanitized);
  }
  const rest = withoutQuery(sanitized.slice(authority[0].length));
  return rest === '' ? '/' : rest;
}
