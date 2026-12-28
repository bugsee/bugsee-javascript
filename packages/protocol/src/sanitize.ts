import {
  ArrayIsArray,
  JSONParse,
  JSONStringify,
  NumberParseInt,
  ObjectCreate,
  ObjectEntries,
  StringFromCharCode,
  utf8ByteLength,
} from '@bugsee/util';
import { redactFormBody } from './pairs';
import {
  isSensitiveHeader,
  isSensitiveKey,
  isSensitiveUrlKey,
  isUrlCredentialName,
  REDACTED,
} from './sensitive';
import { redactShapes, type ShapeRedactionOptions } from './shapes';
import { sanitizeUrl } from './url';
import type { NetworkEvent, NoBodyReason } from './wire';

// Object/header/param sanitization: apply the key denylists (see ./sensitive) and the
// shape pass (see ./shapes). Inputs are not mutated; outputs are null-prototype so a `__proto__` key
// (e.g. from JSON.parse'd untrusted data) is stored as own data and cannot corrupt a prototype.

/**
 * Coerce a captured value to text without ever throwing.
 *
 * `String(x)` is not total: a null-prototype object, or one with a throwing `toString`/`Symbol.toPrimitive`,
 * throws `TypeError: Cannot convert object to primitive value`. Since the whole point of coercing here is
 * that a throw inside the sanitizer makes the emitter drop the entire network entry, the coercion itself
 * must not be able to throw.
 */
function asText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    return String(value);
  } catch {
    return REDACTED; // unreadable → fail closed rather than lose the entry
  }
}

/** Headers whose VALUE is (or carries) a URL: a redirect target, the page that linked here, an original-URL hint. */
const URL_HEADERS: ReadonlySet<string> = new Set([
  'location',
  'content-location',
  'referer',
  'referrer',
  'x-original-url',
  'x-rewrite-url',
  'x-forwarded-uri',
  'x-forwarded-url',
  'x-forwarded-path',
  'x-forwarded-prefix',
  'x-original-uri',
  'x-envoy-original-path',
]);

/** `Link: <https://a/p?code=C>; rel="next", </x>; rel=prev` — every `<target>` is a URL. */
const LINK_TARGET = /<([^<>]*)>/g;
const isDigit = (char: string | undefined): boolean =>
  char !== undefined && char >= '0' && char <= '9';
const isBlank = (char: string | undefined): boolean => char !== undefined && /\s/.test(char);

/**
 * `Refresh: 5; url=https://a/p?code=C` (also `0; https://a/p?code=C`, `0;url='https://a/p?code=C'`): the delay, an optional
 * `;`/`,`, an optional `url=` and an optionally quoted target. Parsed by index (no regex over the attacker's text, so a
 * long run of blanks costs a single pass); the target goes through the URL sanitizer, everything else is kept.
 */
function sanitizeRefresh(value: string): string {
  let i = 0;
  const skipBlanks = (): void => {
    while (isBlank(value[i])) i += 1;
  };
  skipBlanks();
  const digitsStart = i;
  while (isDigit(value[i])) i += 1;
  if (value[i] === '.') {
    i += 1;
    while (isDigit(value[i])) i += 1;
  }
  // no delay at all (`https://a/p?code=C`): the whole value is the URL
  if (i === digitsStart) return sanitizeUrl(value);
  skipBlanks();
  if (value[i] === ';' || value[i] === ',') i += 1;
  skipBlanks();
  if (value.slice(i, i + 3).toLowerCase() === 'url') {
    let j = i + 3;
    while (isBlank(value[j])) j += 1;
    if (value[j] === '=') {
      i = j + 1;
      skipBlanks();
    }
  }
  const quote = value[i] === '"' || value[i] === "'" ? (value[i] as string) : '';
  const targetStart = i + quote.length;
  let end = value.length;
  while (end > targetStart && isBlank(value[end - 1])) end -= 1;
  const closed = quote !== '' && end > targetStart && value[end - 1] === quote;
  const targetEnd = closed ? end - 1 : end;
  if (targetEnd <= targetStart) return value;
  return `${value.slice(0, targetStart)}${sanitizeUrl(value.slice(targetStart, targetEnd))}${value.slice(targetEnd)}`;
}

/** The value of a URL-bearing header with the shared URL sanitizer applied, or the value unchanged for any other header. */
function sanitizeHeaderUrls(name: string, value: string): string {
  const lower = name.toLowerCase();
  if (URL_HEADERS.has(lower)) {
    return sanitizeUrl(value);
  }
  if (lower === 'link') {
    return value.replace(LINK_TARGET, (_m, target: string) => `<${sanitizeUrl(target)}>`);
  }
  if (lower === 'refresh') {
    return sanitizeRefresh(value);
  }
  return value;
}

/**
 * Redacts sensitive header values entirely; shape-scans the rest. Header names/casing preserved.
 *
 * Values are COERCED, not trusted to be strings. The type says `string`, but headers arrive from
 * application code: `setRequestHeader('X-Count', 42)` is ordinary JS that the browser coerces without
 * complaint. `redactShapes` then called `.replace` on a number and threw, the throw was swallowed by the
 * emitter's dispatch, and the entire network entry vanished — request headers AND request body — with no
 * diagnostic. A sanitizer silently deleting the data it was asked to sanitize is the worst failure mode
 * available to it, so this fails toward "capture something".
 */
export function sanitizeHeaders(
  headers: Record<string, string>,
  options?: ShapeRedactionOptions,
): Record<string, string> {
  const out: Record<string, string> = ObjectCreate(null);
  for (const [name, value] of ObjectEntries(headers)) {
    // `X-Key`, `X-Code`, `Ocp-Apim-Subscription-Key`: the same credential names the URL rule redacts
    out[name] =
      isSensitiveHeader(name) || isUrlCredentialName(name)
        ? REDACTED
        : redactShapes(sanitizeHeaderUrls(name, asText(value)), options);
  }
  return out;
}

/** Flat query/form params: sensitive key -> redacted; other values shape-scanned. Values are coerced for
 *  the same reason {@link sanitizeHeaders} coerces them — a throw here deletes the whole entry. */
export function sanitizeParams(
  params: Record<string, string>,
  options?: ShapeRedactionOptions,
): Record<string, string> {
  const out: Record<string, string> = ObjectCreate(null);
  for (const [key, value] of ObjectEntries(params)) {
    out[key] = isSensitiveUrlKey(key) ? REDACTED : redactShapes(asText(value), options);
  }
  return out;
}

/**
 * Recursively sanitizes a parsed JSON value: object keys checked against the key denylist (sensitive
 * -> redacted), string values shape-scanned, arrays/objects recursed, other primitives unchanged.
 *
 * A sensitive key's value is replaced WHOLE, whatever its type — the subtree is never walked. I briefly
 * changed this to walk and redact each leaf so a report could show which fields existed;
 * review found that wrong on three independent counts:
 *
 *  1. It opened a redaction BYPASS. Walking recurses, so a deep body threw RangeError out of here,
 *     `sanitizeBody`'s catch fell to the textual passes, and `JSON_PAIR` cannot match `"password":{` —
 *     its value alternative excludes `{`. Measured: safe at every depth before, leaking from ~4000 after.
 *  2. KEY NAMES became a leak channel. `{"tokens":{"eyJ…":true}}` emitted the token, because the token IS
 *     the key. Maps keyed by a secret or an identifier (session→token, user→credential) are ordinary.
 *  3. It broke Android parity, which is a binding requirement: `NetworkDataSanitizer` does
 *     `obj.put(key, REDACTED_VALUE)` unconditionally, and the design requires byte-identical output.
 *
 * The diagnostic cost is accepted and real: inside a subtree the app labelled `password`/`token`/`secret`,
 * a report cannot show which fields existed. Recovering that safely needs a shape SUMMARY (key count and
 * types, never key names) plus a backend contract — not a walk.
 */
export function sanitizeJson(value: unknown, options?: ShapeRedactionOptions): unknown {
  return redactValue(value, options, 0, { count: 0 });
}

/** How many layers of JSON carried as text are opened (a gateway's `body`, a form field); deeper is read as text. */
const CARRIED_DEPTH = 2;

/** What was changed below a value, so that a carried text is written again only when something in it was. */
interface Changes {
  count: number;
}

/** {@link sanitizeJson} at `level` layers of carried text. */
function redactValue(
  value: unknown,
  options: ShapeRedactionOptions | undefined,
  level: number,
  changes: Changes,
): unknown {
  if (typeof value === 'string') {
    const out = redactString(value, options, level);
    if (out !== value) {
      changes.count += 1;
    }
    return out;
  }
  if (ArrayIsArray(value)) {
    return value.map((item) => redactValue(item, options, level, changes));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = ObjectCreate(null);
    for (const [key, val] of ObjectEntries(value)) {
      if (isSensitiveKey(key)) {
        out[key] = REDACTED; // whole, and never opened
        changes.count += 1;
      } else {
        out[key] = redactValue(val, options, level, changes);
      }
    }
    return out;
  }
  return value;
}

/**
 * How JSON carried as text begins: an object with a quoted or bare key, a list of values, or an encoded string holding one of them. A log
 * line in brackets or a quoted word is not one.
 */
const CARRIES_JSON =
  /^\s*(?:\{\s*(?:["'}\\]|[A-Za-z_$][\w$-]*\s*:)|\[\s*(?:["'{[\]\\]|(?:-?\d[\d.eE+-]*|true|false|null)\s*,)|"\s*[{["\\])/;

/**
 * Carried JSON opened and sanitized, or undefined where it does not parse or sits past {@link CARRIED_DEPTH}. It is written again only if
 * something in it was redacted or it names a sensitive key (a duplicate of which the parse drops), so that otherwise its bytes (spacing,
 * long numbers) stay. One too deep to walk is masked.
 */
function openCarried(
  text: string,
  options: ShapeRedactionOptions | undefined,
  level: number,
): string | undefined {
  if (level >= CARRIED_DEPTH) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSONParse(text.trimStart()); // (blanks and a byte-order mark)
  } catch {
    return undefined;
  }
  try {
    const changes: Changes = { count: 0 };
    const redacted = redactValue(parsed, options, level + 1, changes);
    const rewrite = changes.count > 0 || namesSensitiveKey(text);
    return redactShapes(rewrite ? JSONStringify(redacted) : text, options);
  } catch {
    return REDACTED;
  }
}

/** A string value: carried JSON gets what a body gets; unreadable and naming a sensitive key, that value alone is masked. */
function redactString(
  text: string,
  options: ShapeRedactionOptions | undefined,
  level: number,
): string {
  if (!CARRIES_JSON.test(text)) {
    return redactShapes(text, options);
  }
  return (
    openCarried(text, options, level) ??
    (namesSensitiveKey(text) ? REDACTED : redactShapes(text, options))
  );
}

/** Every run of backslashes as one: what follows looks behind no run, so it stays linear. */
const oneBackslash = (text: string): string => text.replace(/\\+/g, '\\');

/** Whether `text`, escaped any number of times, holds a sensitive key: the escapes are taken off before looking. */
function namesSensitiveKey(text: string): boolean {
  const bare = unescapedUnicode(text)
    .replace(/\\[nrt]/g, '\n')
    .replace(/\\/g, '');
  return holdsLongSensitiveKey(bare) || someSensitiveKey(bare, () => true);
}

/**
 * Whether a Content-Type denotes a JSON body: `application/json`, the legacy `text/json`, or any
 * RFC 6839 structured-syntax `+json` suffix (`application/vnd.api+json`, `application/ld+json`,
 * `application/problem+json`, …). Parameters (e.g. `; charset=utf-8`) are ignored; matched on the bare
 * media type so a non-JSON type that merely contains `json` (e.g. `application/json5`) does not match.
 */
function isJsonContentType(contentType: string | undefined): boolean {
  const lower = (contentType ?? '').toLowerCase();
  const semicolon = lower.indexOf(';');
  const mediaType = (semicolon === -1 ? lower : lower.slice(0, semicolon)).trim();
  return (
    mediaType === 'application/json' || mediaType === 'text/json' || mediaType.endsWith('+json')
  );
}

/** A header/STOMP field name: the RFC 7230 token charset, minus the characters that only ever appear in
 *  structured text (`{`, `"`, `,`, whitespace). */
const HEADER_TOKEN = /^[A-Za-z0-9_.!#$%&'*+^`|~-]+$/;

/**
 * Redact the values of sensitive keys in a `key: value` line sequence — the STOMP / header-style shape
 * (`CONNECT\npasscode:s3cret`), which reaches reports because WebSocket frame bodies are captured by
 * default. Line-delimited; each line splits on its FIRST colon. A leading colon is not a key, and a key
 * that is not sensitive is left alone, so timestamps and URLs inside a value survive.
 */
function redactSensitiveColonLines(body: string): string {
  if (!body.includes(':')) {
    return body;
  }
  let changed = false;
  const lines = body.split('\n').map((line) => {
    const colon = line.indexOf(':');
    const key = line.slice(0, colon).trim();
    // The key must look like a header/STOMP token. Without this, `{"password":"x"}` under a non-JSON
    // Content-Type reads as the key `{"password"` and the pass replaces the rest of the LINE — redacting
    // the value but destroying the closing brace. Refusing to treat punctuation as a key keeps the
    // structural passes from corrupting any body they were not designed to parse.
    if (colon > 0 && HEADER_TOKEN.test(key) && isSensitiveKey(key)) {
      changed = true;
      // Keep the `\r` that `split('\n')` left on the end of the line. Dropping it deleted every CRLF in a
      // redacted body — STOMP frames are CRLF by spec — so the uploaded body no longer matched the bytes
      // on the wire. The identical defect was fixed in the NDJSON path and not swept to here.
      const cr = line.endsWith('\r') ? '\r' : '';
      return `${line.slice(0, colon + 1)}${REDACTED}${cr}`;
    }
    return line;
  });
  return changed ? lines.join('\n') : body;
}

/**
 * A JSON document redacted and serialized again. Throws what `JSON.parse` throws, when `text` is not one; answers {@link REDACTED} when it IS
 * one and cannot be redacted or serialized (too deep, a `toJSON` of the page that throws): the textual passes cannot see into it, so it is
 * dropped, never sent as it was.
 */
function redactDocument(text: string, options?: ShapeRedactionOptions): string {
  const parsed: unknown = JSONParse(text);
  try {
    return JSONStringify(sanitizeJson(parsed, options));
  } catch {
    return REDACTED;
  }
}

/** A key and its colon wherever they stand, quoted or bare. The lengths are bounded, so the scan is linear (no lookbehind: WebKit 15). */
const ANY_KEY =
  /(?:"((?:[^"\\\n]|\\.){0,128})"|'((?:[^'\\\n]|\\.){0,128})'|([A-Za-z_$][\w$-]{0,127}))\s*:\s*/g;
/** An escape, a quote with the colon behind it if there is one, or a run of key characters longer than {@link ANY_KEY} reads. */
const LONG_KEY_PART = /\\[\s\S]|(["'])(\s*:)?|[\w$-]{129,}(\s*:)?/g;

/** Whether a key too long for {@link ANY_KEY} is a sensitive one: the text between two quotes of a kind, or one long bare word. */
function holdsLongSensitiveKey(body: string): boolean {
  const opened: Record<string, number> = ObjectCreate(null);
  const parts = new RegExp(LONG_KEY_PART);
  for (let part = parts.exec(body); part !== null; part = parts.exec(body)) {
    const [text, quote, quoteColon, bareColon] = part;
    let key: string | undefined;
    if (quote !== undefined) {
      const from = opened[quote];
      opened[quote] = part.index + 1;
      if (quoteColon !== undefined && from !== undefined && part.index - from > 128) {
        key = body.slice(from, part.index);
      }
    } else if (bareColon !== undefined) {
      key = text;
    }
    if (key !== undefined && isSensitiveJsonKey(key)) {
      return true;
    }
  }
  return false;
}

/** `text` with its `\uXXXX` escapes read. */
const unescapedUnicode = (text: string): string =>
  text.replace(/\\u([0-9a-fA-F]{4})/g, (_escape, hex: string) =>
    StringFromCharCode(NumberParseInt(hex, 16)),
  );

/** A key as JSON reads it: `\u0074oken` is `token`. */
function isSensitiveJsonKey(key: string): boolean {
  return isSensitiveKey(unescapedUnicode(key));
}

/**
 * The index after the string whose opening quote is at `at`, or -1 when it never ends. A backslash takes the next character with it,
 * unless that is a line break or there is none.
 */
function afterString(body: string, at: number): number {
  for (let i = at + 1; i < body.length; i += 1) {
    if (body[i] === body[at]) {
      return i + 1;
    }
    if (body[i] === '\\' && !/./.test(body.charAt(++i))) {
      break;
    }
  }
  return -1;
}

/** The index of the first character from `at` on that is not of the class `one`. */
function skip(body: string, at: number, one: RegExp): number {
  while (one.test(body.charAt(at))) {
    at += 1;
  }
  return at;
}

/**
 * The index after the string at `at`, or after the run of `bare` characters there, and after the blanks that follow; -1 for a string
 * that never ends.
 */
function afterToken(body: string, at: number, bare: RegExp): number {
  const end = /["']/.test(body.charAt(at)) ? afterString(body, at) : skip(body, at, bare);
  return end < 0 ? end : skip(body, end, /\s/);
}

/** Whether the value at `at` is a whole flat one (or none), followed by the end, a closing bracket or the next pair. */
function endsFlat(body: string, at: number): boolean {
  const closes = /^[}\]]?$/; // (nothing left, or a closing bracket)
  let i = afterToken(body, at, /[^,}\]\s{["']/);
  if (i < 0) {
    return false;
  }
  if (body[i] === ',') {
    i = skip(body, i + 1, /\s/);
    if (!closes.test(body.charAt(i))) {
      // the next pair's key and its colon
      return /["'A-Za-z_$]/.test(body.charAt(i)) && body[afterToken(body, i, /[\w$]/)] === ':';
    }
  }
  return closes.test(body.charAt(i));
}

/**
 * Whether `matches` holds for some sensitive key of JSON-shaped text: quoted anywhere, or bare after `{` `,`, a comment's end, at the
 * start of the text or of a line (a word and a colon in running text is no key).
 */
function someSensitiveKey(
  body: string,
  matches: (opens: boolean, bare: string | undefined, valueAt: number) => boolean,
): boolean {
  // (its own regex state: a match may run while another walk is under way)
  const keys = new RegExp(ANY_KEY);
  for (let found = keys.exec(body); found !== null; found = keys.exec(body)) {
    const bare = found[3];
    if (!isSensitiveJsonKey((found[1] ?? found[2] ?? bare) as string)) {
      continue;
    }
    let at = found.index - 1;
    while (at >= 0 && isBlank(body[at])) {
      at -= 1;
    }
    const before = body[at];
    const opens = before === '{' || before === ',';
    const running = !opens && at >= 0 && before !== '/';
    if (bare !== undefined && running && !body.slice(at + 1, found.index).includes('\n')) {
      continue;
    }
    if (matches(opens, bare, keys.lastIndex)) {
      return true;
    }
  }
  return false;
}

/** A sensitive key inside text carried in the body: its quotes are escaped. Looked for after {@link oneBackslash}. */
const ESCAPED_KEY = /\\["']((?:[^"'\\\n]|\\u[0-9a-fA-F]{4}){0,128})\\["']\s*:/g;

/**
 * Whether some string of the body is carried JSON that names a sensitive key, however its quotes are written. Each kind of quote is walked
 * on its own, so that an apostrophe in bare text does not hide a string.
 */
function holdsCarriedKey(body: string): boolean {
  for (const quote of ['"', "'"]) {
    for (let at = body.indexOf(quote); at >= 0; ) {
      const end = afterString(body, at);
      const content = body.slice(at + 1, end < 0 ? body.length : end - 1);
      // (an encoded string inside an encoded one begins with an escaped quote)
      if (
        (CARRIES_JSON.test(content) || /^\\+(?:"|u0022)/.test(content)) &&
        namesSensitiveKey(content)
      ) {
        return true;
      }
      at = end < 0 ? end : body.indexOf(quote, end);
    }
  }
  return false;
}

/**
 * Whether the pair pass cannot be sure of the value of some sensitive key: it does not see the key (no `{` or `,` before it, a dash in a
 * bare one, inside a carried text), or the value is not a whole flat one with a next pair or a closing bracket after it (an object, a
 * list, a string that never ends, text left behind).
 */
function holdsUnmaskable(body: string): boolean {
  const carried = oneBackslash(body);
  const escaped = new RegExp(ESCAPED_KEY);
  for (let found = escaped.exec(carried); found !== null; found = escaped.exec(carried)) {
    if (isSensitiveJsonKey(found[1] as string)) {
      return true;
    }
  }
  return (
    holdsCarriedKey(body) ||
    holdsLongSensitiveKey(body) ||
    someSensitiveKey(
      body,
      (opens, bare, valueAt) => !opens || bare?.includes('-') === true || !endsFlat(body, valueAt),
    )
  );
}

/** Sanitize an NDJSON body line by line, or undefined when it is not NDJSON. */
function sanitizeNdjson(body: string, options?: ShapeRedactionOptions): string | undefined {
  if (!body.includes('\n')) {
    return undefined;
  }
  const lines = body.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') {
      out.push(line);
      continue;
    }
    try {
      // `split('\n')` leaves the `\r` of a CRLF on the end of the line. JSON.parse tolerates it and
      // JSON.stringify discards it, so every `\r` in the body was silently deleted — the re-serialized
      // report then differed from the bytes on the wire. Strip it for parsing, put it back after.
      const cr = line.endsWith('\r') ? '\r' : '';
      const redacted = redactDocument(line, options);
      if (redacted === REDACTED) {
        return REDACTED; // a line that cannot be redacted: none of the body goes out
      }
      out.push(redacted + cr);
    } catch {
      return undefined; // one unparseable line → not NDJSON; leave the body to the textual passes
    }
  }
  return out.join('\n');
}

/** Does the body look like a JSON document, whatever the Content-Type claims? */
function looksLikeJson(body: string): boolean {
  const first = body.trimStart()[0];
  return first === '{' || first === '[';
}

/**
 * `"key": value` pairs, for JSON-SHAPED text that does not parse.
 *
 * ANCHORED on `[{,]` — a JSON key is always preceded by an opening brace or a comma. That is not cosmetic:
 * the unanchored form was quadratic for exactly the reason the JWT pattern was, a candidate start at every
 * `"`. On `{"\"\"\"…` (escaped quotes, never closed) it cost 16 ms at 8 KB and 227 ms at 32 KB; anchored it
 * is 0.43 ms at 256 KB. I wrote the unanchored version first, in this same review pass, having just fixed
 * that defect one file over.
 *
 * The unquoted-value alternative excludes `{` and `"` so a scalar cannot swallow a nested object — without
 * that, `{"outer":{"password":"p"}}` consumed the inner object as `outer`'s value and the nested secret
 * escaped. The separator is captured and replayed so only the VALUE's bytes change.
 */
const JSON_PAIR =
  /([{,]\s*)(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([A-Za-z_$][\w$]*))(\s*:\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,}\]\s{"']+)/g;

/**
 * Textual key redaction for a body that is JSON-shaped but is NOT a JSON document.
 *
 * Reached when both `JSON.parse` and the NDJSON pass fail, where the fallbacks are structurally blind: the
 * form pass needs an `=`, and the colon pass's HEADER_TOKEN rejects `{"password"` as a field name. So a body
 * like `{"password":"hunter2","score":NaN}` got ZERO redaction — not partial, none. That exact shape is what
 * Python's `json.dumps` emits by default (`allow_nan=True`), so Flask/FastAPI/Django responses carrying
 * numpy or pandas values hit it routinely; truncated and trailing-comma documents land here too.
 */
function redactJsonPairs(body: string): string {
  return body.replace(
    JSON_PAIR,
    (
      match,
      lead: string,
      dq: string | undefined,
      sq: string | undefined,
      bare: string | undefined,
      separator: string,
    ) => {
      const key = dq ?? sq ?? bare ?? '';
      if (!isSensitiveJsonKey(key)) {
        return match;
      }
      // Re-emit the key in the quoting style it arrived in, so only the VALUE's bytes change.
      const quoted = dq !== undefined ? `"${key}"` : sq !== undefined ? `'${key}'` : key;
      const marker = sq !== undefined ? `'${REDACTED}'` : `"${REDACTED}"`;
      return `${lead}${quoted}${separator}${marker}`;
    },
  );
}

/**
 * `<tag …>text` — the element-text pass. No backreference to the closing tag: it matches an open tag, then
 * the text up to the next `<`, which is enough to decide.
 *
 * The attribute group must START with whitespace or `/`, neither of which is in the tag-name class. That
 * is load-bearing, not stylistic: with an attribute group that could also match name characters, the two
 * quantifiers overlap and an unterminated tag (`<aaaa…` with no `>`) makes the name give back one
 * character at a time, retrying the attributes to end-of-string each time (36 s on a 200 KB input).
 *
 * The `|$` alternative is just as load-bearing. Without it a `<` that opens an attribute list with no `>`
 * after it FAILS after scanning `[^>]*` to end-of-string, and the next `<` scans the same tail again, so
 * `<A\t` repeated was quadratic (CodeQL js/polynomial-redos). With it, that scan ends in a match that
 * consumes the rest of the body; its `text` group is undefined, and the caller hands such a match back
 * unchanged, which is what the regex without `|$` produced for it (no match at all).
 *
 * Accepted limitation: `[^>]*` ends the tag at a `>` inside a quoted attribute value, so `<a b="x>y">`
 * is read as ending early. That UNDER-matches — the pass may skip a redaction, never invent one.
 */
export const XML_ELEMENT = /<([A-Za-z_][\w.:-]*)((?:[\s/][^>]*)?)(?:>([^<]*)|$)/g;

/** ` attr="value"` / ` attr='value'` — the attribute pass. */
const XML_ATTRIBUTE = /(\s)([A-Za-z_][\w.:-]*)(\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;

/**
 * Does this body look like an XML DOCUMENT, whatever the Content-Type claims?
 *
 * A leading `<` is not enough. `<config auth="basic" retries="3"/>` is a config line an existing test
 * requires be left byte-for-byte alone, and `<password>=hunter2` is form-ish prose — both start with `<`.
 * Requiring an XML declaration or a closing tag keeps shape-detection to things that really are documents;
 * a self-closing single element is only treated as XML when the Content-Type says so.
 */
function looksLikeXml(body: string): boolean {
  const head = body.trimStart();
  return head.startsWith('<?xml') || (head.startsWith('<') && /<\/[A-Za-z_]/.test(body));
}

/** Is this a Content-Type that denotes XML — `application/xml`, `text/xml`, or an RFC 6839 `+xml` suffix
 *  (`application/soap+xml`, `application/atom+xml`, …)? */
function isXmlContentType(contentType: string | undefined): boolean {
  const lower = (contentType ?? '').toLowerCase();
  const semi = lower.indexOf(';');
  const media = (semi === -1 ? lower : lower.slice(0, semi)).trim();
  return media === 'application/xml' || media === 'text/xml' || media.endsWith('+xml');
}

/**
 * Redact sensitive element text and attribute values in an XML body.
 *
 * Multipart got a structural reader and XML did not, though it is a far more common enterprise wire format
 * than STOMP — which does have one. `<password>hunter2</password>` carries no `=` for the form pass, and
 * the colon pass's HEADER_TOKEN rejects `<password>` as a field name, so every textual pass missed it and
 * a SOAP login body shipped its credential verbatim.
 *
 * Keyed on the TAG or ATTRIBUTE NAME being sensitive, so ordinary markup and prose are untouched. Returns
 * undefined when nothing changed, so the caller can fall through to the other passes.
 */
function redactXml(body: string): string | undefined {
  // The marker is XML-ESCAPED here and nowhere else. A bare `<redacted>` inside a document would read as a
  // tag, so a consumer parsing the captured body would see the SDK invent an element; escaping the whole
  // output instead would destroy every tag in the document.
  const marker = REDACTED.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let changed = false;
  // `text` is undefined only for an unterminated tag at the end of the body (the `|$` arm of XML_ELEMENT),
  // which is returned as it was.
  const out = body.replace(XML_ELEMENT, (match, tag: string, attrs: string, text?: string) => {
    if (text === undefined) {
      return match;
    }
    const scrubbed = attrs.replace(
      XML_ATTRIBUTE,
      // `_sq` is named but unread: which quote style to re-emit is decided by whether the DOUBLE-quoted
      // group matched, so the single-quoted group is only ever a positional placeholder here.
      (attrMatch, space: string, name: string, eq: string, dq?: string, _sq?: string) => {
        if (!isSensitiveKey(name)) {
          return attrMatch;
        }
        changed = true;
        return dq !== undefined
          ? `${space}${name}${eq}"${marker}"`
          : `${space}${name}${eq}'${marker}'`;
      },
    );
    // Only the text of a SENSITIVE tag is replaced; whitespace-only text is left alone so indentation
    // between nested elements is not turned into a marker.
    if (!isSensitiveKey(tag) || text.trim() === '') {
      return `<${tag}${scrubbed}>${text}`;
    }
    changed = true;
    return `<${tag}${scrubbed}>${marker}`;
  });
  return changed ? out : undefined;
}

/**
 * The `name` parameter of a part's Content-Disposition, or undefined.
 *
 * Anchored on `;` or whitespace so it cannot match inside `filename=`. The un-anchored `/name="([^"]*)"/`
 * did exactly that: RFC 7578 does not mandate parameter order, so `filename="a.txt"; name="password"` gave
 * the captured name `a.txt`, which is not sensitive, and the password shipped. Quoted, single-quoted and
 * bare-token forms are all legal and all accepted.
 */
function partName(headers: string): string | undefined {
  const m = /(?:^|[;\s])name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i.exec(headers);
  return m === null ? undefined : (m[1] ?? m[2] ?? m[3]);
}

/**
 * Where the head of a part or of a message ends, and how long the blank line is (its two line breaks); `[-1, 0]` when there is none. CRLF is
 * what the RFC says; bare LF, a mix, and a blank line with spaces on it are read too.
 */
function headEnd(text: string): [at: number, gap: number] {
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) {
    let next = at + 1;
    while (text[next] === ' ' || text[next] === '\t' || text[next] === '\r') {
      next += 1;
    }
    if (text[next] === '\n') {
      return [at, next + 1 - at];
    }
  }
  return [-1, 0];
}

/** The boundary a multipart Content-Type declares. */
const BOUNDARY = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i;

/** The value of the `Content-Type` header of a head, with the lines that continue it. */
function typeOfHead(head: string): string | undefined {
  let value: string | undefined;
  for (const line of head.split('\n')) {
    if (value !== undefined) {
      if (line[0] !== ' ' && line[0] !== '\t') {
        break;
      }
      value += line;
    } else {
      const colon = line.indexOf(':');
      if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === 'content-type') {
        value = line.slice(colon + 1);
      }
    }
  }
  return value?.trim();
}

/** The address of a request line (`GET /x?token=… HTTP/1.1`) as any URL is sanitized; another first line stays. */
function redactRequestLine(head: string, options: ShapeRedactionOptions | undefined): string {
  const end = head.indexOf('\n');
  const words = head.slice(0, end < 0 ? head.length : end).split(' ');
  if (words.length !== 3 || !(words[2] as string).startsWith('HTTP/')) {
    return head;
  }
  const target = sanitizeUrl(words[1] as string, options);
  return `${words[0]} ${target} ${words[2]}${end < 0 ? '' : head.slice(end)}`;
}

/** A change set in a batch is two messages inside messages; what sits deeper is dropped. */
const MESSAGE_DEPTH = 2;

/** A message whose lines before the first blank one hold a body (none, or no line between) that names a sensitive key. */
function holdsStrayBody(head: string): boolean {
  const brace = head.indexOf('{');
  return brace >= 0 && namesSensitiveKey(head.slice(brace));
}

/** An HTTP request or response: its request line sanitized as an address, its body by its own Content-Type. */
function redactHttpMessage(
  content: string,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  const lead = content.length - content.trimStart().length;
  const message = content.slice(lead);
  const [at, gap] = headEnd(message);
  const head = at < 0 ? message : message.slice(0, at);
  if (holdsStrayBody(head)) {
    return REDACTED;
  }
  if (at < 0) {
    return content;
  }
  const body = message.slice(at + gap);
  return (
    content.slice(0, lead) +
    redactRequestLine(head, options) +
    message.slice(at, at + gap) +
    (body === '' ? body : sanitizeAt(body, typeOfHead(head), options, depth + 1))
  );
}

/**
 * A part that is a message of its own (#969): an HTTP request or response of a batch (`application/http`), or a multipart (an OData change
 * set). Any other part, and one that is JSON after all (the multipart pass read it), stays.
 */
function redactMessagePart(
  content: string,
  type: string | undefined,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  const media = type?.toLowerCase() ?? '';
  const http = media.startsWith('application/http');
  if ((!http && !media.startsWith('multipart/')) || CARRIES_JSON.test(content)) {
    return content;
  }
  if (depth >= MESSAGE_DEPTH) {
    return REDACTED;
  }
  if (http) {
    return redactHttpMessage(content, options, depth);
  }
  const boundary = BOUNDARY.exec(type as string);
  if (boundary !== null && !content.includes(`--${boundary[1] ?? boundary[2]}`)) {
    return namesSensitiveKey(content) ? REDACTED : content; // its parts cannot be told apart
  }
  return sanitizeAt(content, type, options, depth + 1);
}

/** The parts of a multipart body that are messages of their own, each sanitized by what it is. */
function redactMessages(
  body: string,
  contentType: string | undefined,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  const declared = BOUNDARY.exec(contentType ?? '');
  const firstLine = body.indexOf('\n');
  if (declared === null && !(body.startsWith('--') && firstLine > 2)) {
    return body;
  }
  const delimiter =
    declared === null ? body.slice(0, firstLine).trimEnd() : `--${declared[1] ?? declared[2]}`;
  return body
    .split(delimiter)
    .map((part) => {
      const [at, gap] = headEnd(part);
      if (at < 0) {
        return part; // a preamble, the closing `--`, or a part with no header block
      }
      const value = part.slice(at + gap);
      // the line break before the next boundary is framing
      const trailing = value.endsWith('\r\n') ? '\r\n' : value.endsWith('\n') ? '\n' : '';
      const content = value.slice(0, value.length - trailing.length);
      const type = typeOfHead(part.slice(0, at));
      return part.slice(0, at + gap) + redactMessagePart(content, type, options, depth) + trailing;
    })
    .join(delimiter);
}

/**
 * Redact sensitive parts of a `multipart/form-data` body, or undefined when it is not multipart.
 *
 * Nothing else could reach these: a part's value sits alone after a blank line carrying no `=` and no `:`,
 * and the part header's own key (`Content-Disposition`) is not sensitive — so a file-upload login form
 * shipped its password verbatim through every textual pass. Split on the boundary rather than matched with
 * a regex, so a large body cannot backtrack.
 */
function redactMultipart(
  body: string,
  contentType: string | undefined,
  options?: ShapeRedactionOptions,
): string | undefined {
  const declared = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '');
  // The Content-Type is the authority, but a captured body sometimes arrives without one; the first line of
  // a multipart body IS the delimiter, so sniff it rather than give up and ship the value. `firstLine` must
  // be checked before slicing — a body starting with `--` and carrying no CRLF gives `indexOf` -1, and
  // `slice(0, -1)` would silently produce a delimiter one character short of the whole body.
  const firstLine = body.indexOf('\r\n');
  const sniffed =
    body.startsWith('--') && firstLine > 2
      ? body.slice(0, firstLine)
      : /* not multipart */ undefined;
  const delimiter = declared === null ? sniffed : `--${declared[1] ?? declared[2]}`;
  if (delimiter === undefined || delimiter === '--') {
    return undefined;
  }
  const parts = body.split(delimiter);
  if (parts.length < 2) {
    return undefined;
  }
  let changed = false;
  const out = parts.map((part) => {
    // CRLF is what the RFC says; bare LF is what several real clients send. Taking whichever blank line
    // comes first — rather than `indexOf('\r\n\r\n')` alone — is the difference between reading the part
    // and skipping it entirely, and skipping it shipped the value.
    const crlf = part.indexOf('\r\n\r\n');
    const lf = part.indexOf('\n\n');
    const sep = crlf >= 0 && (lf < 0 || crlf <= lf) ? crlf : lf;
    if (sep < 0) {
      return part; // a preamble, the closing `--`, or a part with no header block
    }
    const gap = sep === crlf ? 4 : 2;
    const name = partName(part.slice(0, sep));
    const value = part.slice(sep + gap);
    // Keep the line break that separates the value from the next boundary — framing, not content.
    const trailing = value.endsWith('\r\n') ? '\r\n' : value.endsWith('\n') ? '\n' : '';
    let redacted = REDACTED;
    if (name === undefined || !isSensitiveUrlKey(name)) {
      const content = value.slice(0, value.length - trailing.length);
      // only a part that carries JSON: any other is left to the passes over the whole body, which must see it as it came
      redacted = CARRIES_JSON.test(content) ? redactString(content, options, 0) : content;
      if (redacted === content) {
        return part;
      }
    }
    changed = true;
    return `${part.slice(0, sep)}${part.slice(sep, sep + gap)}${redacted}${trailing}`;
  });
  return changed ? out.join(delimiter) : undefined;
}

/**
 * Sanitize a request/response body string by Content-Type. A JSON media type (see
 * {@link isJsonContentType}) → recursive key-denylist redaction (re-serialized). Anything else — INCLUDING
 * a body that claimed a JSON type but does not parse — gets the two textual shapes we can structurally
 * read: form-urlencoded `key=value&…` and colon-delimited `key: value`, then the shape pass.
 *
 * The non-JSON key redaction is Android parity (`NetworkDataSanitizer.sanitizeBody`) and closes a leak:
 * `new URLSearchParams({username, password})` is the canonical HTML login
 * body, and it was stored verbatim because the denylist ran for JSON media types only. Never throws.
 */
export function sanitizeBody(
  body: string,
  contentType: string | undefined,
  options?: ShapeRedactionOptions,
): string {
  return sanitizeAt(body, contentType, options, 0);
}

/** {@link sanitizeBody} at `depth` messages inside messages. */
function sanitizeAt(
  body: string,
  contentType: string | undefined,
  options: ShapeRedactionOptions | undefined,
  depth: number,
): string {
  // Parse as JSON when the TYPE says so OR the body SHAPE says so. Type alone was not enough: the textual
  // passes below are structurally incapable of reading JSON (the form pass needs `=`, the colon pass rejects
  // `{"password"` as a field name), so a JSON body under any non-canonical JSON media type was returned
  // verbatim — including `application/x-amz-json-1.1`, the AWS SDK v3 default for DynamoDB, KMS, Cognito and
  // STS, and `application/x-ndjson`. A label must never buy a body LESS redaction than its content earns.
  if (isJsonContentType(contentType) || looksLikeJson(body)) {
    try {
      return redactDocument(body, options);
    } catch {
      // Not one JSON document. NDJSON is the common case — `{"a":1}\n{"b":2}` never parses whole, and the
      // textual passes below cannot read JSON at all, so it used to ship verbatim despite the commit that
      // claimed `application/x-ndjson` was covered. Try it line by line, and only accept the result if
      // EVERY non-blank line parses (so prose that merely starts with `{` is not mangled).
      const ndjson = sanitizeNdjson(body, options);
      if (ndjson !== undefined) {
        return ndjson;
      }
      // JSON-shaped but not a document (NaN/Infinity, a trailing comma, truncation). Read the pairs
      // textually rather than hand the body to passes that cannot see JSON keys at all — then still run
      // the form and colon passes, because a body can arrive under a JSON Content-Type and be neither
      // (`password=hunter2` sent as `application/json` is real, and only the form pass reads it).
      if (holdsUnmaskable(body)) {
        return REDACTED; // fail closed: the pair pass would leave the value, or part of it, as it is
      }
      return redactShapes(
        redactSensitiveColonLines(
          redactFormBody(redactJsonPairs(body), isFormContentType(contentType)),
        ),
        options,
      );
    }
  }
  // The multipart pass ADDS to the textual passes; it does not replace them. Returning its result early
  // meant redacting one part switched the form and colon passes off for the whole body — so a part holding
  // `api_key: sk_live_…` or `token=…` shipped in the clear BECAUSE a sibling part had been redacted.
  // Redacting one secret un-redacted another.
  // XML by TYPE or by SHAPE, for the same reason JSON is: a label must never buy a body less redaction
  // than its content earns, and SOAP/enterprise traffic arrives under a long tail of `+xml` media types.
  // Like multipart, this ADDS to the textual passes rather than replacing them.
  if (isXmlContentType(contentType) || looksLikeXml(body)) {
    const xml = redactXml(body);
    if (xml !== undefined) {
      return redactShapes(xml, options);
    }
  }
  const multipart = redactMultipart(body, contentType, options) ?? body;
  // `code=` / `key=` are credentials in a declared form body (an OAuth token exchange), but only text elsewhere.
  const declared = isFormContentType(contentType);
  const pairs = redactFormBody(multipart, declared);
  const out = redactShapes(
    redactSensitiveColonLines(declared ? redactCarriedFields(pairs, options) : pairs),
    options,
  );
  // last, over what every other pass left: it can only mask more
  return redactMessages(out, contentType, options, depth);
}

/** One character written as percent escapes (UTF-8); read one at a time, so that a bad byte does not keep its neighbours encoded. */
const ESCAPED_CHARACTER =
  /%(?:[0-7][\da-f]|[cd][\da-f]%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-7](?:%[89ab][\da-f]){3})/gi;

/** `text` with the percent escapes that can be read, read; the others stay as they are. */
function formDecoded(text: string): string {
  return text.replace(/\+/g, ' ').replace(ESCAPED_CHARACTER, (escaped) => {
    try {
      return decodeURIComponent(escaped);
    } catch {
      return escaped; // (an overlong or surrogate form)
    }
  });
}

/**
 * A name or a value of a form that carries JSON, treated as {@link redactString} treats a string and encoded as it came; undefined where
 * raw JSON cannot be read (it may have been cut at its separator).
 */
function redactCarriedPiece(piece: string, options?: ShapeRedactionOptions): string | undefined {
  const decoded = formDecoded(piece);
  if (!CARRIES_JSON.test(decoded)) {
    return piece;
  }
  const out = openCarried(decoded, options, 0);
  if (out === undefined) {
    // encoded, so whole: nothing of it can have run into the next field
    if (!CARRIES_JSON.test(piece)) {
      return namesSensitiveKey(decoded) ? REDACTED : piece;
    }
    return undefined;
  }
  if (out === decoded) {
    return piece;
  }
  return piece === decoded ? out : encodeURIComponent(out);
}

/**
 * The fields of a declared form that carry JSON. Where one cannot be read and a sensitive key is named from there on (raw JSON cut at its
 * `&`), the rest of the body is masked.
 */
function redactCarriedFields(body: string, options?: ShapeRedactionOptions): string {
  let out = '';
  let restAsked = false;
  let at = 0;
  // `&` separates fields; a value that carries no JSON may hold more of them behind `;` or a line break
  const fields = body.split('&').flatMap((field) => {
    const value = field.slice(field.indexOf('=') + 1);
    return CARRIES_JSON.test(formDecoded(value)) ? [field, '&'] : [...field.split(/([;\n])/), '&'];
  });
  fields.pop();
  for (const field of fields) {
    if (field === '&' || field === ';' || field === '\n') {
      out += field;
    } else {
      const equals = field.indexOf('=');
      const name = field.slice(0, equals + 1);
      const bareName = name.slice(0, -1);
      const key = redactCarriedPiece(bareName, options);
      const value = redactCarriedPiece(field.slice(equals + 1), options);
      if ((key === undefined || value === undefined) && !restAsked) {
        restAsked = true; // (once: what a later field would ask is part of this)
        if (namesSensitiveKey(formDecoded(body.slice(at)))) {
          return `${out}${value === undefined ? name : ''}${REDACTED}`;
        }
      }
      out += equals < 0 ? '' : `${key ?? bareName}=`;
      out += value ?? field.slice(equals + 1);
    }
    at += field.length;
  }
  return out;
}

/** A declared `application/x-www-form-urlencoded` body (`;`-parameters ignored). */
function isFormContentType(contentType: string | undefined): boolean {
  return (
    contentType !== undefined &&
    contentType.split(';')[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded'
  );
}

/** Find a header's value case-insensitively (header maps preserve the producer's casing). */
function findHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (headers === undefined) {
    return undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of ObjectEntries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

/** The `Content-Type` header value, found case-insensitively (drives body sanitization dispatch). */
export function contentTypeOf(headers: Record<string, string> | undefined): string | undefined {
  // Coerced HERE rather than at each call site. Both consumers assume a string and both throw on a number
  // — `sanitizeBody` via `.toLowerCase()`, `gateNetworkBody` via `.trim()` — and either throw is swallowed
  // by the emitter, deleting the whole network entry. Fixing only `sanitizeBody`'s caller left the gate
  // still crashing; the accessor is the shared seam, so the guard belongs in it.
  const found = findHeader(headers, 'content-type');
  return found === undefined ? undefined : asText(found);
}

export interface NetworkBodyGateOptions {
  /** Max captured body size in UTF-8 bytes; a larger body is dropped (`size_too_large`). */
  maxBytes: number;
  /** Keep a body whose Content-Type is missing/blank (else drop it `no_content_type`). */
  captureWithoutType: boolean;
}

/**
 * Apply the body size + Content-Type policy to a NetworkEvent (Android applyBodyFilters parity).
 * Non-mutating. A present `custom.body` is dropped (→ null + `no_body_reason`) when its Content-Type is
 * missing/blank and `captureWithoutType` is off, or when it exceeds `maxBytes`. A producer-set
 * `no_body_reason` (or an absent body) is left untouched.
 */
export function gateNetworkBody(
  event: NetworkEvent,
  options: NetworkBodyGateOptions,
): NetworkEvent {
  const body = event.custom?.body;
  if (body === undefined || body === null || event.custom?.no_body_reason != null) {
    return event;
  }
  const contentType = contentTypeOf(event.custom?.headers);
  let reason: NoBodyReason | null = null;
  if (!options.captureWithoutType && (contentType === undefined || contentType.trim() === '')) {
    reason = 'no_content_type';
  } else if (utf8ByteLength(body) > options.maxBytes) {
    reason = 'size_too_large';
  }
  if (reason === null) {
    return event;
  }
  return { ...event, custom: { ...event.custom, body: null, no_body_reason: reason } };
}
