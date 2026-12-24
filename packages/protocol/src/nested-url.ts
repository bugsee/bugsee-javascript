import { NumberParseInt, StringFromCharCode } from '@bugsee/util';
import { isFragmentPieceBoundary } from './pairs';
import { REDACTED_URL_ENCODED } from './sensitive';
import type { ShapeRedactionOptions } from './shapes';

// The bounded scan of a URL NESTED in a query or fragment value (`?next=https://x/?token=…`,
// `?returnTo=%2Freset%3Fcode%3D…`, the OAuth `redirect_uri` shape), shared by the page-address sanitizer and the
// network `sanitizeUrl`. The caller injects what a nested value is sanitized WITH (`InnerSanitizer`), which keeps
// this module free of `url.ts` / `location-url.ts` (no cycle) and lets each keep its own key list and scheme rules.
// Constant depth, each level scanning only its own sub-string: `pairs.ts` explains the quadratic, remotely
// reachable version that this must not become.

/** Sanitizes the text of ONE nested value (already decoded) as an address, one level deeper than `depth`. */
export type InnerSanitizer = (
  text: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
) => string;

/** How many levels of URL-inside-a-query are scanned. A constant: each level costs at most ~3x its input (raw, decoded
 *  once and decoded twice are each tried), so two levels bound the work at a small constant multiple of the length. */
export const MAX_NESTED_DEPTH = 2;

/**
 * The scan budget of ONE level of nesting, in characters of nested VALUES (not of the URL): a value that does not fit is not scanned and
 * FAILS CLOSED (see {@link unscannable}), the others still are. The flat pass (userinfo, matrix, query, fragment) is uncapped. The
 * budget bounds the work (the nested scan decodes and re-scans each value, ~3x its input) without letting one long unrelated parameter
 * switch the scan off for a short `redirect_uri` next to it. Plain values that cannot be addresses cost nothing against it.
 */
export const MAX_NESTED_INPUT_CHARS = 16_384;

/** What a value that cannot be scanned (over budget, or below the last level) must not carry unredacted: a `?`, `#` or `;` (raw or
 *  percent-encoded, once or twice) is where a nested pair would start. */
const NESTED_PAIR_START = /[?#;]|%(?:25)*(?:3F|23|3B)/i;

/** A query value that is worth sanitizing as an address: an absolute or protocol-relative URL, a path, `scheme:`
 *  anything, or anything carrying a `?` or `#` (a relative return path with its own query, a bare `#access_token=…`). */
const NESTED_RAW = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/|\.{1,2}\/)/;

/**
 * Decode percent-escapes TOLERANTLY: every maximal run of valid `%XX` escapes is decoded as UTF-8 when it is valid, and
 * otherwise only its single-byte (ASCII) escapes are; an invalid or partial escape (`%`, `%2`, `%E0%A4`) stays as it is.
 * `decodeURIComponent` is all-or-nothing, so one stray `%` in a value (`q%3D100%%26token%3DS`) used to disable the
 * redaction of everything else in it.
 */
function decodeTolerant(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_m, hex: string) =>
        StringFromCharCode(NumberParseInt(hex, 16)),
      );
    }
  });
}

/** `encodeURIComponent` for any string: a lone surrogate (which makes it throw) is first replaced by U+FFFD, so the
 *  value stays ENCODED and the shape of the address survives. */
const encodeSafe = (value: string): string => encodeURIComponent(replaceLoneSurrogates(value));

/**
 * `value` with every LONE surrogate (a high one not followed by a low one, a low one not preceded by a high one) replaced by U+FFFD.
 * No lookbehind (WebKit before 16.4 cannot parse one): a well-formed PAIR is matched first and kept as it is, so the low half of a
 * pair is never read on its own. `nested-url.surrogates.test.ts` runs this against the lookbehind original on generated input.
 * @internal Exported for that test only.
 */
export const replaceLoneSurrogates = (value: string): string =>
  value.replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, (half) =>
    half.length === 2 ? half : '\ufffd',
  );

/** Whether a (decoded) query value should be sanitized as an address. */
const looksNested = (value: string): boolean =>
  NESTED_RAW.test(value) || value.includes('?') || value.includes('#');

/**
 * Whether a nested value can carry an address: its raw or twice-decoded text starts like one (scheme, `/`, `./`), or holds a `?`, `#` or
 * `;` (raw or percent-encoded). A value that cannot is neither scanned nor charged against the budget; one that can and is NOT scanned
 * (over budget, or below the last level) is replaced whole (fail closed).
 */
const carriesAddress = (value: string): boolean =>
  NESTED_PAIR_START.test(value) ||
  looksNested(value.replace(LEADING_BLANKS, '')) ||
  looksNested(decodeTolerant(decodeTolerant(value)).replace(LEADING_BLANKS, ''));

/**
 * Sanitize each value of the `key=value` run in `[start, end)` that looks like a URL or a path with a query, to a
 * fixed depth. `sanitizeUrl` scans only the first `?`'s own pairs, so a secret one level down (`?next=https://x/?token=…`,
 * `?returnTo=%2Freset%3Ftoken%3D…`, the OAuth `redirect_uri` shape) shipped. A value is tried raw, then decoded once and
 * twice (a value is often encoded once or twice, or only partly); a decoded value that changed is re-encoded with
 * `encodeURIComponent`. A value the sanitizer leaves alone keeps its original bytes.
 */
function sanitizeNestedRun(
  url: string,
  start: number,
  end: number,
  options: ShapeRedactionOptions | undefined,
  depth: number,
  inner: InnerSanitizer,
  budget: { left: number },
  /** A fragment: a `#` that starts a `key=` also ends a pair (`#/cb?x=1#access_token=…`). */
  splitHash = false,
): string {
  const pieces: string[] = [];
  let changed = false;
  let pos = start;
  let copyFrom = 0;
  while (pos < end) {
    let segEnd = pos;
    let eq = -1;
    for (; segEnd < end; segEnd += 1) {
      const c = url[segEnd];
      if (
        c === '&' ||
        c === ';' ||
        (splitHash && c === '#' && isFragmentPieceBoundary(url, segEnd))
      ) {
        break;
      }
      if (eq < 0 && c === '=') {
        eq = segEnd;
      }
    }
    if (eq >= 0) {
      const value = url.slice(eq + 1, segEnd);
      const replacement = sanitizeNestedValue(value, options, depth, inner, budget);
      if (replacement !== value) {
        pieces.push(url.slice(copyFrom, eq + 1), replacement);
        copyFrom = segEnd;
        changed = true;
      }
    }
    pos = segEnd + 1;
  }
  return changed ? pieces.join('') + url.slice(copyFrom) : url;
}

/** Leading whitespace, and the `+` that `URLSearchParams` writes for a leading space. */
const LEADING_BLANKS = /^[\s+]+/;
/** One unit of an ENCODED value: a double-encoded byte (`%252B`), a percent-escaped character (`%C2%A0` is one), or one char. */
const RAW_TOKEN = /%25[0-9A-Fa-f]{2}|%[0-9A-Fa-f]{2}(?:%[89ABab][0-9A-Fa-f])*|[\s\S]/y;

/**
 * The raw (as written) prefix of an encoded `value` that decodes, unit by unit, to exactly `lead`: `+`, `%2B`, `%20`,
 * `%09`, `%C2%A0` and the double-encoded `%252B`/`%2520` each stay as they were written (a form decoder reads `+` as a
 * space but `%2B` as a plus). Undefined when no prefix does (a triple-encoded blank).
 */
function rawLeadFor(value: string, lead: string): string | undefined {
  let position = 0;
  let decoded = '';
  while (position < value.length && decoded.length < lead.length) {
    RAW_TOKEN.lastIndex = position;
    const token = (RAW_TOKEN.exec(value) as RegExpExecArray)[0]; // always matches: `[\s\S]` is the last alternative
    decoded += token.startsWith('%25')
      ? decodeTolerant(decodeTolerant(token))
      : decodeTolerant(token);
    position += token.length;
  }
  return decoded === lead ? value.slice(0, position) : undefined;
}

/** Percent-encode leading blanks that no raw prefix matched (a triple-encoded one); a `+` stays `+`. */
const encodeLead = (lead: string): string =>
  lead.replace(/[\s+]/g, (c) => (c === '+' ? '+' : encodeURIComponent(c)));

/** Sanitize nested TEXT as an address, ignoring (and keeping) its leading blanks: `%20https%3A%2F%2F…` is an address
 *  to a browser, and the normalisation inside would otherwise drop the space and make a harmless value look changed. */
function sanitizeNestedText(
  text: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
  inner: InnerSanitizer,
): string {
  const body = text.replace(LEADING_BLANKS, '');
  if (!looksNested(body)) {
    return text;
  }
  const clean = inner(body, options, depth + 1);
  return clean === body ? text : text.slice(0, text.length - body.length) + clean;
}

function sanitizeNestedValue(
  value: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
  inner: InnerSanitizer,
  budget: { left: number },
): string {
  // A value that cannot be an address is left as it is and costs nothing.
  if (!carriesAddress(value)) {
    return value;
  }
  // Below the last level, or past the budget, the value is not scanned: an address in it would go out unread, so it is replaced (fail closed).
  if (depth >= MAX_NESTED_DEPTH || value.length > budget.left) {
    return REDACTED_URL_ENCODED;
  }
  budget.left -= value.length;
  if (!value.includes('%')) {
    return sanitizeNestedText(value, options, depth, inner); // plain text: sanitize it as it is
  }
  // Something is encoded (once, twice or partly: `https%3A//b`, `https:%2F%2Fb`): read the DECODED form, which is what
  // the receiving app sees. The raw form of a half-encoded URL is not a URL a parser would split correctly.
  const once = decodeTolerant(value);
  // The ONCE-decoded form first: an escaped delimiter inside a value (`code=HEAD%26TAIL`) is still part of that value there, and
  // decoding it a second time would split the value at the `&` and leave `TAIL` behind. Only a value that has nothing to redact
  // once decoded is read twice (a genuinely double-encoded address: `https%253A%252F%252Fb...`).
  // (A value that starts with a still-escaped character, after any blanks, keeps the twice-decoded reading: that escape cannot be rebuilt from the sanitized text; plain leading blanks are rebuilt from the raw prefix.)
  const first =
    once.includes('%') && !/^[\s+]*%/.test(once)
      ? sanitizeNestedText(once, options, depth, inner)
      : once;
  const decoded = first !== once || !once.includes('%') ? once : decodeTolerant(once);
  const clean = first !== once ? first : sanitizeNestedText(decoded, options, depth, inner);
  if (clean === decoded) {
    return value;
  }
  // Nothing was really decoded (only invalid escapes): the sanitized raw text is the answer, not a re-encoding of it.
  if (decoded === value) {
    return clean;
  }
  const lead = LEADING_BLANKS.exec(clean)?.[0] ?? '';
  // Keep the leading blanks EXACTLY as written (`+`, `%2B`, `%20`, `%09`, `%C2%A0`, `%252B`: a form decoder reads them
  // differently), so reuse the raw prefix that decodes to them.
  return (rawLeadFor(value, lead) ?? encodeLead(lead)) + encodeSafe(clean.slice(lead.length));
}

/** The nested scan over the main query and over the fragment (its `key=value` pairs, and a hash-router `?` query). */
export function sanitizeNestedQueryUrls(
  input: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
  inner: InnerSanitizer,
): string {
  let url = input;
  const budget = { left: MAX_NESTED_INPUT_CHARS };
  const hash = url.indexOf('#');
  const queryStart = url.indexOf('?');
  if (queryStart >= 0 && (hash < 0 || queryStart < hash)) {
    url = sanitizeNestedRun(
      url,
      queryStart + 1,
      hash < 0 ? url.length : hash,
      options,
      depth,
      inner,
      budget,
    );
  }
  // The WHOLE fragment is scanned as pairs: `#next=https%3A%2F%2F…`, `#/route?next=…` and an implicit-flow `#a=1&next=…`
  // all carry a nested address, and a route prefix before the first `=` is not part of any value.
  const fragment = url.indexOf('#');
  if (fragment >= 0) {
    url = sanitizeNestedRun(url, fragment + 1, url.length, options, depth, inner, budget, true);
  }
  return url;
}
