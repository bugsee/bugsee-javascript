import { MathMax, MathMin } from '@bugsee/util';
import { isSensitiveKey, isSensitiveUrlKey, REDACTED_URL_ENCODED } from './sensitive';

// The shared `key=value&key=value` scanner (Android
// `NetworkDataSanitizer.redactSensitivePairs` parity). ONE implementation serves both places the shape
// occurs — a URL query string and a form-urlencoded body — so the two can never drift apart on which
// keys count as sensitive or what the replacement token is.
//
// Deliberately a STRING scan, not parse-and-reserialize: a URL round-tripped through a parser comes back
// with re-ordered params and re-normalised escapes, so the captured URL would stop matching what the app
// actually requested. Everything except a sensitive VALUE survives byte-for-byte.
//
// THREE RULES, each learned from a defect this file shipped:
//
//  1. NO RECURSION. A previous version scanned one level into a parameter value that itself held a query,
//     to catch the OAuth `redirect_uri` shape. It was mutually recursive with its own caller — depth = the
//     number of `?` in the value — turning a linear scan into a super-quadratic one: measured 72 ms at
//     1 KB, 2.3 s at 4 KB, 117 s at 16 KB, on the application's own thread, plus a RangeError past ~16 KB
//     that escaped into the app. It was REMOTELY reachable through `req.url`, with incoming-server
//     instrumentation on by default — a denial of service from one crafted GET. Nested URLs are not
//     handled HERE: `nested-url.ts` scans them to a constant depth, from outside this scanner.
//
//  2. ONLY SEGMENTS THAT CARRY `=` ARE TOUCHED. Normalising a valueless `?token` to `token=<redacted>`
//     also meant a `;`-delimited value list (`?tags=running;shipping;food`) had its fragments read as
//     keys — and because key matching is by SUBSTRING, `shipping` contains `pin`, so the scanner INVENTED
//     an `=` and a redaction marker where the source had neither. A report must never assert that a
//     credential existed.
//
//  3. THE DECISION IS PER SEGMENT. Whether one segment is redactable says nothing about its neighbours.

/**
 * Body separators additionally include newlines and commas.
 *
 * Not because `.env` or CSV are forms, but because a segment is the unit of damage: without them a whole
 * `AUTH_MODE=basic\nDB_HOST=…\nDB_PORT=…` file is ONE segment whose key (`AUTH_MODE`) is form-shaped and
 * matches `auth`, so everything after the first `=` was replaced. Splitting on them keeps a mis-read
 * confined to one line or one comma-separated field. (`protein=12g,carbs=30g` hit the same wall: `protein`
 * contains `ein`.) Commas are NOT separators on the URL path, where they are ordinary value characters.
 */
const BODY_SEPARATORS = /[&;\n\r,]/;
/** A DECLARED form body has one separator: a `,` / newline / `;` is part of a value (`code=a,SECRET`). */
const DECLARED_FORM_SEPARATOR = /&/;

/** Decode a percent-encoded key for matching. Malformed escapes are common in the wild and
 *  `decodeURIComponent` throws on them — a URL we merely observed must never break capture. */
function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Redact the values of sensitive keys in the `key=value…` sequence spanning `[start, end)`.
 *
 * Everything else — including the whole region past `end` (e.g. a URL fragment) — is copied verbatim.
 * Returns the ORIGINAL string when nothing sensitive was found. Linear in the input length, no recursion,
 * and it never throws.
 *
 * ONE pass finds the segment end and the segment's first `=` together. The previous version searched twice —
 * `slice(pos, end).search(SEPARATORS)` for the separator and `indexOf('=', pos)` for the equals — and the
 * second search was NOT bounded by `end`. On a run of separators carrying no `=`, every iteration therefore
 * rescanned to end-of-string: 84 ms at 100 K, 1339 ms at 400 K, 8158 ms at 1 M. That is quadratic, remotely
 * reachable through `sanitizeUrl(event.url)` (no length cap), and it sat under a comment asserting linearity
 * through two review passes — including the rewrite whose stated purpose was removing a DoS from this file.
 *
 * On ORDINARY queries the single pass is a wash, not a win. Re-measured per shape at 977 KB, best of 9:
 * segment-dense queries get faster (`a=1&` 13.7 → 8.9 ms, a realistic 4-param query 12.2 → 9.4 ms), and a
 * query with FEW, LONG values gets slower (`query=the+quick+brown+fox…` 2.1 → 3.2 ms, +54%) because a
 * character loop only beats a regex scan when segments are short. An earlier version of this comment
 * claimed a flat "18.7 ms → 13.7 ms" improvement; that number came from one shape and was reported as
 * though it were general. The justification for this rewrite is the quadratic case, not the linear one.
 */
export function redactSensitivePairs(
  input: string,
  start: number,
  end: number,
  /** Also break segments on `/`. Set when scanning a URL PATH, where `;jsessionid=…` is a matrix parameter
   *  whose value ends at the path segment — without it the redaction would swallow the rest of the path. */
  splitOnSlash = false,
  /** An ADDITIONAL key test (on the decoded key), for callers with a larger denylist than the network one. */
  extraKey?: (decodedKey: string) => boolean,
  /** Use the URL-parameter rule (`isSensitiveUrlKey`: exact `code`/`key`, credential compounds). `false` is the plain
   *  denylist (`isSensitiveKey`), for free text and non-form bodies where `code=ECONNRESET` is diagnostics. */
  urlKeys = true,
  /** A declared form body: `;` `,` and newline still START a new pair (legacy separators: `a=1,password=S`), but once a pair is
   *  sensitive its value runs to the next `&` (`code=a;SECRET` is ONE secret). */
  declaredForm = false,
): string {
  const isSensitive = urlKeys ? isSensitiveUrlKey : isSensitiveKey;
  let out: string | undefined;
  let copyFrom = 0;
  // Clamp into the string. `pos = pairEnd + 1` does not advance when `pairEnd` is -Infinity, so an
  // out-of-range `start` spun forever. A SYNCHRONOUS infinite loop is unrecoverable — it wedged the test
  // runner through `--testTimeout`, and in the capture path it would hang the host application with no
  // watchdog able to interrupt it. NaN falls out through the `pos < end` comparison, which is false.
  let pos = MathMax(0, start);
  const stop = MathMin(input.length, end);

  while (pos < stop) {
    let eq = -1;
    let pairEnd = pos;
    for (; pairEnd < stop; pairEnd += 1) {
      const c = input[pairEnd];
      if (
        c === '&' ||
        c === ';' ||
        (declaredForm && (c === ',' || c === '\n' || c === '\r')) ||
        (splitOnSlash && c === '/')
      ) {
        break; // separators, spelled out so the scan stays a single character walk
      }
      if (eq < 0 && c === '=') {
        eq = pairEnd;
      }
    }

    // Rule 2: a segment carrying no `=` is not a key/value pair, so it is left exactly as it is.
    if (eq >= 0) {
      const key = decodeKey(input.slice(pos, eq));
      if (isSensitive(key) || extraKey?.(key) === true) {
        // in a DECLARED form a sensitive value runs to the next `&`: a `;`, `,` or newline inside it is part of the value
        if (declaredForm) {
          while (pairEnd < stop && input[pairEnd] !== '&') pairEnd += 1;
        }
        out ??= '';
        out += `${input.slice(copyFrom, eq)}=${REDACTED_URL_ENCODED}`;
        copyFrom = pairEnd;
      }
    }
    pos = pairEnd + 1;
  }

  return out === undefined ? input : out + input.slice(copyFrom);
}

/**
 * Where a URL fragment is cut into independently scanned pieces: a `#` that is directly followed by a `key=` (vue-router's
 * hash mode puts an implicit-flow `#access_token=…` after the route, `#/cb?x=1#access_token=…`). A `#` that is NOT followed
 * by `key=` stays inside its value: `#password=p#ss` is one secret `p#ss` (cutting every `#` shipped `ss`). Known limit:
 * a secret whose own text contains `#key=` is cut there, and what follows is scanned as a pair of its own.
 */
export const FRAGMENT_PIECE_BOUNDARY = /#(?=[^#&;=]+=)/;
const FRAGMENT_PIECE_BOUNDARY_AT = /#(?=[^#&;=]+=)/y;

/** Whether the `#` at `index` of `text` starts a new fragment piece (see {@link FRAGMENT_PIECE_BOUNDARY}). */
export function isFragmentPieceBoundary(text: string, index: number): boolean {
  FRAGMENT_PIECE_BOUNDARY_AT.lastIndex = index;
  return FRAGMENT_PIECE_BOUNDARY_AT.test(text);
}

/**
 * Redact the pairs of a URL FRAGMENT, `[start, end)` of `input`. `#` is not a pair separator for
 * {@link redactSensitivePairs} (in a form body it is an ordinary value character); the fragment is cut only at a `#`
 * that starts a `key=` ({@link FRAGMENT_PIECE_BOUNDARY}) and each piece is scanned on its own. A fragment with no such
 * `#` is scanned exactly as one piece. Linear in the input length; the `#`s themselves are kept.
 */
export function redactSensitiveFragmentPairs(
  input: string,
  start: number,
  end: number,
  extraKey?: (decodedKey: string) => boolean,
): string {
  const pieces = input.slice(start, end).split(FRAGMENT_PIECE_BOUNDARY);
  const redacted = pieces.map((piece) => {
    const once = redactSensitivePairs(piece, 0, piece.length, false, extraKey);
    // A hash-router route carries its own query (`#/callback?code=C`): the first key would read as `/callback?code`
    // and miss an exact match, so the pairs after the route's `?` are scanned as well.
    const question = once.indexOf('?');
    return question < 0
      ? once
      : redactSensitivePairs(once, question + 1, once.length, false, extraKey);
  });
  return input.slice(0, start) + redacted.join('#') + input.slice(end);
}

/** A urlencoded parameter NAME: the RFC 3986 unreserved/sub-delim set plus `%`, `[`/`]` (PHP arrays) and
 *  `+`. Deliberately excludes whitespace, quotes and angle brackets — the characters that mark prose or
 *  markup rather than a form field. */
const FORM_KEY = /^[A-Za-z0-9_.~!$'()*+,:@\-[\]%]+$/;

/**
 * Is this ONE segment shaped like a form field — `key=value` with a plausible key?
 *
 * Judged per segment, never for the body as a whole. A whole-body verdict failed OPEN in both directions:
 * requiring EVERY segment to conform meant one odd key (`contraseña=x`, `a/b=1`, an unencoded `&` inside a
 * value) skipped the entire body and shipped a real `password=hunter2` in the clear; requiring none meant
 * prose containing an `=` was read as a form and everything after the first `=` was destroyed.
 */
export function isFormSegment(segment: string): boolean {
  const eq = segment.indexOf('=');
  if (eq <= 0) {
    return false;
  }
  // Trim the wrapping a real key never carries but a quoted or spaced one does. Without this the gate was
  // applied to the SENSITIVE segment's own key, so ` password=hunter2`, `"password"=hunter2` and
  // `user.password =hunter2` shipped verbatim — the neighbour's shape no longer mattered, but the segment's
  // own still did, in the leak direction. Inner punctuation (`my password`) is still rejected: that is
  // prose, and reading it as a key is what destroyed bodies in the first place.
  //
  // THE COST, STATED IN FULL. Trimming admits every spaced or quoted single-token key in a text body, and
  // key matching is by SUBSTRING, so a benign field whose name merely CONTAINS a sensitive token now loses
  // its value. Measured: 8 of 23 realistic config/log lines, and ~1% of real-world field names (164 of
  // 16,125 distinct JSON keys in this repo's own dependency tree; 2,742 of 235,976 dictionary words).
  //
  //   author = Jane Doe    -> redacted   ("auth")
  //   mapping = a->b       -> redacted   ("pin")
  //   shipping = express   -> redacted   ("pin")
  //   protein = 12g        -> redacted   ("ein")
  //   passed = true        -> redacted   ("pass")
  //
  // Earlier commits disclosed `protein` and left the rest implicit, which read as a curiosity rather than a
  // class. `author` is close to the most common metadata key in software. The direction is safe — a
  // non-secret is dropped, never a secret kept — and narrowing it means changing `isSensitiveKey` from
  // substring matching, which is Android-parity behaviour and a separate decision.
  // One pass over each end, stripping whitespace and quotes together. Trimming FIRST and then removing a
  // single quote per side left `" password "=hunter2` and `""password""=hunter2` shipping verbatim — the
  // fix for the wrapping class only handled the orderings it was tested with. Backticks, braces and angle
  // brackets stay excluded on purpose: those mark prose and markup, and reading `<password>=x` as a field
  // is the class that destroyed bodies.
  const key = segment.slice(0, eq).replace(/^[\s"']+|[\s"']+$/g, '');
  return FORM_KEY.test(key);
}

/**
 * Redact sensitive values in a form-urlencoded body, segment by segment.
 *
 * A segment that does not look like a form field is copied verbatim; a segment that does is scanned. So a
 * `.env` file, a SQL statement or an HTML fragment keeps every byte — including the newline-separated and
 * comma-separated forms an earlier whole-body guard still destroyed — while `username=bob&password=x` is
 * redacted even when a neighbouring segment is unparseable.
 *
 * `urlKeys` picks the key rule: true for a body declared `application/x-www-form-urlencoded` or multipart (`code=` is an
 * OAuth authorization code there), false for any other text (`code=404`, `grpc error code=14 key=users/42`).
 */
export function redactFormBody(body: string, urlKeys = true): string {
  if (!body.includes('=')) {
    return body;
  }
  let out = '';
  let changed = false;
  let pos = 0;
  for (;;) {
    const sepOffset = body.slice(pos).search(urlKeys ? DECLARED_FORM_SEPARATOR : BODY_SEPARATORS);
    const segEnd = sepOffset === -1 ? body.length : pos + sepOffset;
    const segment = body.slice(pos, segEnd);
    // a DECLARED form is a form whatever its segments look like (`flag;password=x` has a `;` in its first key)
    if (urlKeys || isFormSegment(segment)) {
      const redacted = redactSensitivePairs(
        segment,
        0,
        segment.length,
        false,
        undefined,
        urlKeys,
        urlKeys,
      );
      changed ||= redacted !== segment;
      out += redacted;
    } else {
      out += segment;
    }
    if (segEnd >= body.length) {
      break;
    }
    out += body[segEnd]; // the separator itself, byte-for-byte
    pos = segEnd + 1;
  }
  return changed ? out : body;
}
