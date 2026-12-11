import { MAX_NESTED_DEPTH, sanitizeNestedQueryUrls } from './nested-url';
import { isFormSegment, redactSensitiveFragmentPairs, redactSensitivePairs } from './pairs';
import { REDACTED_URL_ENCODED } from './sensitive';
import { redactShapes, type ShapeRedactionOptions } from './shapes';

// URL sanitization (Android `NetworkDataSanitizer.sanitizeUrl` parity + two documented
// supersets). Captured URLs are stored and uploaded verbatim, so every secret carried IN the URL — not in
// a header or a body — reached disk in the clear until this existed
// (both reproduced against a real on-disk capture).
//
// Three passes, all string-level so the URL still matches what the app actually requested:
//
//  1. QUERY   — Android parity: redact the values of sensitive keys between `?` and `#`.
//  2. USERINFO — SUPERSET, node-specific. `node:http` fully supports `http://user:pass@host` and it is
//     routine for private registries, proxies and service-to-service calls; browsers strip it, which is
//     why Android never needed this. The username is kept (diagnostic: WHICH principal), the password
//     redacted. A userinfo with NO colon is redacted whole — `https://ghp_…@github.com` is how a token is
//     smuggled into a URL, and nothing distinguishes it from a username, so it fails closed.
//  3. FRAGMENT — SUPERSET. OAuth implicit flow returns `#access_token=…`, which never reaches the server
//     but is fully present in the URL we capture. Same pair scanner, applied after `#`.
//
// Then the shape pass, which catches a credential with no key name to match — a JWT sitting in a path
// segment. Never throws: pure string work, and the one call that can throw (`decodeURIComponent`, inside
// the pair scanner) is guarded there.

/** Index of the first of `chars` at or after `from`, or `fallback` when none is present. */
function firstOf(url: string, chars: readonly string[], fallback: number, from = 0): number {
  let best = fallback;
  for (const c of chars) {
    const i = url.indexOf(c, from);
    if (i >= 0 && i < best) {
      best = i;
    }
  }
  return best;
}

/**
 * Where the authority begins, or -1 when the URL has none (relative or schemeless).
 *
 * The protocol-relative case is tested FIRST. `indexOf('://')` is unbounded, so consulting it first meant a
 * nested absolute URL anywhere in the query (`//bob:pw@a.io/p?next=https://c.io/`) moved the authority
 * window into the QUERY and the real authority was never examined — leaving the branch dead in precisely
 * the shape it was added to handle.
 */
function authorityStartOf(url: string): number {
  if (url.startsWith('//')) {
    return 2;
  }
  // Matched at the START, not searched for. `indexOf('://')` is unbounded, so on a path-only request target
  // — which is exactly what `node:http` server capture passes — a nested absolute URL in the QUERY was read
  // as the authority. That pushed the path window past its own end and silently disabled the matrix-param
  // scan for `/checkout;jsessionid=…?return=https://shop/thanks`: the canonical login-flow shape, and the
  // one flow that actually carries `;jsessionid=`.
  // `blob:` and `filesystem:` wrap an ordinary `scheme://authority`, so their userinfo is an authority's too.
  const scheme = /^(?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:\/\//i.exec(url);
  return scheme === null ? -1 : scheme[0].length;
}

/** Where the authority ends — the start of the path, query or fragment. 0 for a relative URL, which has no
 *  authority and whose path therefore begins at the start of the string. */
function authorityEnd(url: string): number {
  const start = authorityStartOf(url);
  return start < 0 ? 0 : firstOf(url, ['/', '?', '#'], url.length, start);
}

/** Redact the userinfo credential in `scheme://user:pass@host/…`, if any. */
function redactUserinfo(url: string): string {
  // `scheme://` or a protocol-relative `//host` — the latter still carries a real authority, and its
  // userinfo was surviving because only `://` was recognised.
  const authorityStart = authorityStartOf(url);
  if (authorityStart < 0) {
    return url; // relative or schemeless — no authority, so no userinfo
  }
  // The authority ends at the first `/`, `?` or `#`; an `@` past that point is path/query/fragment text.
  const at = url.lastIndexOf('@', firstOf(url, ['/', '?', '#'], url.length, authorityStart) - 1);
  if (at < authorityStart) {
    return url; // no userinfo in the authority
  }
  const colon = url.indexOf(':', authorityStart);
  const keepUntil = colon >= 0 && colon < at ? colon + 1 : authorityStart;
  return url.slice(0, keepUntil) + REDACTED_URL_ENCODED + url.slice(at);
}

/**
 * Redact secrets carried in free text that EMBEDS a URL — a network error message.
 *
 * Redacting `event.url` is not enough on its own: the failure message routinely quotes the URL back
 * ("Request cannot be constructed from a URL that includes credentials: http://user:pw@host/…", DNS/TLS
 * failures, redirect diagnostics), so the credential ships one field over. The privacy e2e caught exactly
 * that, with the URL field already correctly redacted. Android carries the same defense
 * (`NetworkDataSanitizer.sanitizeErrorMessage`).
 *
 * Works token-wise: every whitespace-delimited token that could be a URL is passed through
 * {@link sanitizeUrl}, so EVERY embedded URL is covered, and prose is left alone — a sentence's `?` or an
 * email address cannot be read as a query string, because a token is not a query and carries no pairs.
 */
export function sanitizeErrorMessage(message: string, options?: ShapeRedactionOptions): string {
  const scrubbed = message.replace(/\S+/g, (token) => {
    // a fragment alone (`/cb#code=S`, `(/cb#code=S)`, `#code=S`: the implicit-flow callback) is an address too
    if (token.includes('://') || token.includes('?')) {
      return sanitizeUrl(token, options);
    }
    // a fragment-only or matrix-only address (`/cb#code=S`, `(/cb;code=S;key=S/x)`, `x=/cb;code=S`) is read as one, and a form-shaped token is
    // ALSO read as a form field (`password=p#ss` has a `#` that is a value character there, not a fragment start)
    if (
      token.includes('#') ||
      (token.includes('/') && token.includes(';') && token.includes('='))
    ) {
      const url = sanitizeUrl(token, options);
      return token.includes('=') && isFormSegment(token)
        ? redactSensitivePairs(url, 0, url.length, false, undefined, false)
        : url;
    }
    // A form payload quoted into the message. NOTE: a SCHEMELESS `user:pw@host` is deliberately NOT handled
    // — the branch that did corrupted 7 of 7 probed diagnostics (`npm:express@4.18.2`, `mailto:`,
    // `C:\Users\bob@corp`, `at 10:30@worker-3`). Credentials inside a real `://` URL are still redacted.
    // Gated on segment SHAPE, so `expect(a==b&&pass)` is untouched; `config auth=off` IS redacted, which is
    // over-redaction of a non-secret and the safe direction (asserted by name in url.test.ts).
    if (token.includes('=') && isFormSegment(token)) {
      // The plain denylist, not the URL rule: a bare `code=ECONNRESET` / `key=users/42` in a message is diagnostics.
      return redactSensitivePairs(token, 0, token.length, false, undefined, false);
    }
    return token;
  });
  return redactShapes(scrubbed, options); // tokens that were not URL-ish still get the shape pass
}

/**
 * Redact secrets carried in a URL: sensitive query and fragment parameter values, and any userinfo
 * credential. Returns the original string when there is nothing to redact.
 */
export function sanitizeUrl(url: string, options?: ShapeRedactionOptions): string {
  return sanitizeUrlNested(url, options, 0);
}

const DATA_URL = /^\s*data:/i;
/** A NESTED value is dropped as a data URL only when it has the `data:<type>[;params],` shape: `?topic=data:science` is a plain value. */
const DATA_URL_SHAPE = /^\s*data:[^,;]*[;,]/i;

/**
 * Longest FLAT-REDACTED URL the NESTED pass reads (the guard compares the length after the flat pass: a redaction token is longer than
 * the short value it replaces, so this bounds the redacted text, not the input). The flat pass (userinfo, matrix, query, fragment) is
 * uncapped, so a long URL is still redacted key by key; the nested scan, which decodes and re-scans each value (~3x its input), is
 * skipped past this.
 * Measured at 1 MB: 231 ms with it, 20 ms without. A secret inside a nested address of a URL this long is a documented gap.
 */
export const MAX_NESTED_INPUT_CHARS = 16_384;

/**
 * The flat scan, then the BOUNDED nested scan: a query or fragment value that is itself an address
 * (`?redirect=https%3A%2F%2Fx%2Fcb%3Fcode%3DC`, the OAuth `redirect_uri` / `returnTo` shape) is sanitized as one,
 * raw and percent-decoded, to {@link MAX_NESTED_DEPTH} levels. This replaces the unbounded recursion that was a
 * remote DoS (`pairs.ts` rule 1): constant depth, each level scanning only its own sub-string, so the total work
 * stays a small multiple of the input length (asserted in linear-time.test.ts).
 */
function sanitizeUrlNested(
  url: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  // A `data:` URL is a payload, not an address: its `;key=value` media-type parameters and its body would be read as pairs
  // and half-eaten. Nothing of it is kept (the page-address sanitizer does the same); a NESTED one (`?next=data%3A...`) too.
  if ((depth === 0 ? DATA_URL : DATA_URL_SHAPE).test(url)) {
    return `data:${REDACTED_URL_ENCODED}`;
  }
  const flat = sanitizeUrlCore(url, options, undefined);
  return depth < MAX_NESTED_DEPTH && flat.length <= MAX_NESTED_INPUT_CHARS
    ? sanitizeNestedQueryUrls(flat, options, depth, sanitizeUrlNested)
    : flat;
}

/**
 * The PATH of a request target and nothing else: the query and the fragment are DROPPED (not redacted: a value under a
 * key outside the denylist is still the caller's data), a `scheme://authority` prefix (so any userinfo)
 * is dropped (a leading `//` WITHOUT a scheme is an ordinary origin-form path, `//api/x`, and stays), and what remains goes through {@link sanitizeUrl} (a matrix parameter such as `;jsessionid=…` lives in the
 * path). An ENCODED `%3F` / `%23` is path data and stays. The one definition of "the route path of a server request":
 * every server-side name, attribution and attribute that is not `http.url` derives from it. `''` for a non-string.
 */
export function sanitizeUrlPath(url: string): string {
  if (typeof url !== 'string') return '';
  const cut = url.search(/[?#]/);
  const bare = cut === -1 ? url : url.slice(0, cut);
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/.exec(bare);
  const path = authority === null ? bare : bare.slice(authority[0].length) || '/';
  return sanitizeOriginFormPath(path);
}

/**
 * {@link sanitizeUrl} for an ORIGIN-FORM path (what follows the authority, or a request target): a path that begins with `//`
 * (`//api/x`, a pathname `//@`, `//;jsessionid=…/x`) is a path, NOT a protocol-relative authority, so it is guarded with a leading `/`
 * and `sanitizeUrl` neither reads its first segment as userinfo (rewriting a pathname) nor skips its matrix parameters.
 */
export function sanitizeOriginFormPath(path: string): string {
  return path.startsWith('//') ? sanitizeUrl(`/${path}`).slice(1) : sanitizeUrl(path);
}

/**
 * {@link sanitizeUrl} with an optional ADDITIONAL key test, applied in the path (matrix), query and fragment scans.
 * Package-internal (not exported from the index): the page-address sanitizer uses it for its larger denylist while
 * the network sanitizer keeps exactly the shared one.
 */
export function sanitizeUrlCore(
  url: string,
  options: ShapeRedactionOptions | undefined,
  extraKey: ((decodedKey: string) => boolean) | undefined,
): string {
  let out = redactUserinfo(url);

  // The PATH, for `;`-delimited matrix parameters — `/app;jsessionid=…` is canonical Java servlet URL
  // rewriting, and `jsessionid` is in the denylist, so the denylist already intended to catch it while the
  // scan window (first `?` onward) prevented it. Scanned with `/` as an extra separator so a matrix value
  // ends at its path segment instead of consuming the rest of the path.
  //
  // DISCLOSED COST, measured. This is NEW exposure — before this pass the path was never scanned — and it
  // inherits the substring key matching documented in pairs.ts. A base64url path segment ending in `=`
  // padding reads as `key=value`, and 3-letter denylist entries (`pin`, `jwt`, `cvv`, `dob`, `ein`, `otp`,
  // `ssn`) hit inside it: ~2.3% of random padded segments over 100k trials, e.g.
  // `/asset/utZyvh…nldF=/file.js` → `/asset/utZyvh…nldF=%3Credacted%3E/file.js`. Plus the ordinary word
  // class — `/shipping=express/label`, `/mapping=a/b`. The content of the segment survives; the segment is
  // invalidated. Direction is safe (over-redaction, never a leak), the differential over 13,708 real-shaped
  // URLs found zero cases where this redacts LESS, and a hand-built corpus of CDN transform paths, OData
  // `(ID=1)`, GCS, imgproxy, npm tarballs and `data:`/`blob:`/`mailto:` URLs came back unchanged. Narrowing
  // it means changing `isSensitiveKey` off substring matching, which is Android parity and a separate call.
  const pathStart = out.indexOf('/', authorityEnd(out));
  const pathEnd = firstOf(out, ['?', '#'], out.length);
  if (pathStart >= 0 && pathStart < pathEnd) {
    out = redactSensitivePairs(out, pathStart, pathEnd, true, extraKey);
  }

  // The FIRST `?` only. A nested query (`?next=https://y/?token=SECRET`) is NOT scanned by this flat pass — the
  // version that did was mutually recursive and became a remote DoS. `sanitizeUrl` adds the bounded nested scan on top.
  const query = out.indexOf('?');
  if (query >= 0) {
    const hash = out.indexOf('#', query);
    out = redactSensitivePairs(out, query + 1, hash >= 0 ? hash : out.length, false, extraKey);
  }

  const fragment = out.indexOf('#');
  if (fragment >= 0) {
    out = redactSensitiveFragmentPairs(out, fragment + 1, out.length, extraKey);
  }

  return redactShapes(out, options);
}
