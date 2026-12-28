// @bugsee/replay — the secrets inside the URL values rrweb records.
//
// rrweb resolves and absolutizes `href`/`src`/`srcset`/`style` itself. Before fork P19 it never consulted the masking
// function for them; now it does, with the absolute value, and `masking.ts` passes them through because replay needs the
// URL. Either way, without this pass `<img src=".../staticmap?...&key=AIza…">`, `<iframe src=".../embed?key=…">`,
// `<script src=".../maps/api/js?key=…">` and `<a href="/cb?code=…">` would reach the recording verbatim. This pass runs on
// each event AFTER the recorder, without touching the rrweb fork: it walks the serialized nodes of a FullSnapshot and the
// attribute and added-node lists of a Mutation, and runs the SHARED URL sanitizer (`@bugsee/protocol` `sanitizeUrl`: the
// `code`/`key`/token rule, userinfo, matrix, fragment and nested URLs) over the URL-carrying attributes.
//
// COST (accepted, documented): a keyed resource is replayed with its secret replaced (`?key=%3Credacted%3E`), so the
// replayed page may show a broken map tile or a blocked script. That is the trade for not shipping the key.
//
// Copy-on-write: an event nothing changed in is returned as the SAME object, and a changed one shares every untouched
// node with the original (rrweb keeps its serialized nodes in its own mirror, so nothing is mutated in place).
//
// `image-set(...)` quoted strings and unquoted arguments are scrubbed like `url()`.
//
// The CSS text outside attributes goes through the same scrubber (#929): inserted and replaced stylesheet rules, style
// declaration values, adopted stylesheets, and the text of `<style>` elements. Text of any other element is never touched.
// Whole rules and `<style>` text are read by CSS tokens only (`RULE_READINGS`), so no rule is lost: a secret in a comment, a
// string or a bad url there, which no browser requests, stays.
//
// Any other attribute (`data-*`, a custom element's, `title`, `value`) is scrubbed when its value is wholly an absolute,
// protocol-relative or root-relative URL. Not the `value` of a `<select>` or `<option>`: it is what the recorded choice says. Not `name` or `slot`: they identify.
// A CSS selector on a redacted value (`[data-r="/q?token=1"]`) is left as written, so it no longer matches in replay.
//
// An HTML comment is recorded with no text, whatever it holds: the node stays, because later changes are placed against it
// (leaving comments out, rrweb's `slimDOMOptions`, lost elements inserted around one).
//
// NOT COVERED: a URL that is only PART of an attribute value (JSON in `data-*`, an inline `on*` handler, a sentence in
// `<meta content>` or `<object><param value>`) or relative without a leading `/`; a string URL in a CSS custom property;
// `<noscript>` text. Visible text and form texts are the app's masking to decide. Also: a `url(` split over two text nodes
// of one `<style>`, or over two events (the first piece's unclosed `url(` is redacted, the continuation is not); canvas
// `filter` / `font` values; fonts (`collectFonts` is not set); `data:` and `blob:` values (kept: inline images are what the
// replay shows, and neither carries a query key). The `srcdoc` attribute itself is not recorded; a recorded iframe's
// document is read like any other. A comment a script puts INSIDE a `<textarea>` is part of the value the recorder reads for
// that field, so an unmasked field shows it. A URL that holds a blank, or is written `https:/h` or with backslashes, is not
// seen as a whole URL.
import { sanitizeUrl } from '@bugsee/protocol';
import type { eventWithTime } from '@bugsee/rrweb';
import {
  ArrayIsArray,
  MathMax,
  MathMin,
  NumberParseInt,
  ObjectEntries,
  StringFromCodePoint,
} from '@bugsee/util';

const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'href',
  'src',
  // rrweb renames a cross-origin iframe's `src` to `rr_src` in snapshots and mutations (`keepIframeSrcFn` is off by default).
  'rr_src',
  'action',
  'formaction',
  'poster',
  'data',
  'xlink:href',
  'cite',
  'background',
  'manifest',
  'codebase',
  'longdesc',
  'data-src',
  'data-href',
]);
/** Attributes whose value is a list of `url descriptor` candidates. */
const SRCSET_ATTRIBUTES: ReadonlySet<string> = new Set(['srcset', 'data-srcset', 'imagesrcset']);
/** Attributes whose value is CSS text: rrweb's inlined stylesheet (`_cssText`, compared lower-case) and the element's `style`. */
const CSS_ATTRIBUTES: ReadonlySet<string> = new Set([
  'style',
  '_csstext',
  // SVG presentation attributes that take `url(...)` (a paint server, a filter, a clip path); structural, so never masked
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
]);
/** A value that is ONE absolute / protocol-relative / root-relative URL (`og:image`, a `data-original`, `<x-card url>`). */
const WHOLE_URL = /^\s*(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|\/)\S*\s*$/;
/** The start of a `<meta http-equiv=refresh content="5; url=...">` value: the delay, a separator, an optional `url=`. */
const REFRESH_PREFIX = /^\s*\d+(?:\.\d*)?\s*[;,]\s*(?:url\s*=\s*)?['"]?/i;

/** What an over-long body that may carry a secret is replaced with (the scan is bounded; it fails CLOSED, never open). */
/**
 * A pattern for a CSS function NAME in which any letter may be written as a CSS escape (`u\72l(` is `url(`: a hex escape of 1-6 digits
 * plus one optional blank, or a backslash before a non-hex letter). Case-insensitive; `(` is part of the match. Used to SEARCH a text
 * (the second, fail-closed pass, and the `url(` a span would hide); the first pass finds the openers the tokenizer sees (`openerFinder`).
 */
function escapedOpener(letters: readonly string[], flags: string): RegExp {
  const letter = (char: string): string => {
    if (!/[a-z]/i.test(char)) return `\\\\?${char === '-' ? '\\-' : char}`;
    const hex = `\\\\0{0,4}(?:${char.toLowerCase().charCodeAt(0).toString(16)}|${char.toUpperCase().charCodeAt(0).toString(16)})(?:\\r\\n|[ \\t\\n\\r\\f])?`;
    return /[a-f]/i.test(char) ? `(?:${char}|${hex})` : `(?:${char}|\\\\${char}|${hex})`;
  };
  return new RegExp(`${letters.map(letter).join('')}\\(`, flags);
}
const URL_LETTERS = ['u', 'r', 'l'] as const;
const URL_OPENER = escapedOpener(URL_LETTERS, 'gi');
const IMAGE_SET_OPENER = escapedOpener(['i', 'm', 'a', 'g', 'e', '-', 's', 'e', 't'], 'gi');
/** The decoded name of a function token that opens a `url(` / an `image-set(`. */
const URL_NAME = /^url$/i;
const IMAGE_SET_NAME = /^(?:-webkit-)?image-set$/i;
/**
 * Whether a text CAN hold an opener a tokenizer would read: a `url(` / `...-set(` spelled out, or
 * any backslash (an escape can spell any character of the name, `ur\6c (`, `image\2d set(`). Short inline styles mostly hold neither (large stylesheets often do:
 * an icon `content:"\f101"` is a backslash), and the tokenizer pass reads every character, so a text that cannot hold one skips it
 * (the search pass still sees all).
 */
const MAY_HOLD_OPENER = /url\(|-set\(|\\/i;
/** A `url(` / `image-set(` opener (escapes allowed) that ENDS a text: the glued-text scan asks it of the characters before each `(`. */
const OPENER_END = new RegExp(`(?:${URL_OPENER.source}|${IMAGE_SET_OPENER.source})$`, 'i');
/** The longest escaped opener: eight letters of `image-set` as `\\` + six hex digits + a CRLF, the `-` as `\\-`, and the `(`. */
const OPENER_WINDOW = 8 * 9 + 2 + 1;
const URL_OPENER_IN = escapedOpener(URL_LETTERS, 'i'); // a plain search inside a text (not global: no cursor)
const OVERSIZE_REPLACEMENT = '%3Credacted%3E';
// what a CSS text holds when any reading can find something in it: the cheap test, asked before all of them
const MAY_HOLD_URL = /url\(|image-set\(|@import|\\/i;
const IMPORT_NAME = /^import$/i;
const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:)+\/\//i; // (`https://`, `filesystem:https://`)
const DATA_OR_BLOB = /^\s*(?:data|blob):/i; // of a body with its quote already removed: one that is left is part of the URL
/** The longest `url(...)` body read. A longer one is replaced, not read, when it may carry a secret (and kept if `data:`/`blob:`). */
const MAX_CSS_URL_CHARS = 8192;

/**
 * `trim()`, but at the end of CSS blanks only: a browser keeps a no-break space there. At the start all of them go, so that
 * an absolute URL after one is still read as one (its userinfo). By index: an edge regex is quadratic.
 */
function trimUrlBody(text: string): string {
  const started = text.trimStart();
  let to = started.length;
  while (to > 0 && isCssBlank(started[to - 1])) to -= 1;
  return started.slice(0, to);
}

/** CSS escapes decoded (`\6b ey` is `key`, `\)` is `)`): what the browser reads as the URL. */
function decodeCssEscapes(text: string): string {
  return text.replace(
    /\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^\n\r\f]))/g,
    (_m, hex: string | undefined, char: string | undefined) => {
      if (char !== undefined) return char;
      const code = NumberParseInt(hex as string, 16);
      return code > 0 && code <= 0x10ffff ? StringFromCodePoint(code) : '\ufffd';
    },
  );
}

/** An escape, or else (captured) a character that can end a url or its string. */
const ESCAPE_OR_END = /\\[\s\S]|(['()])/g; // (a `"` is always re-encoded as `%22`)
const PERCENT: Readonly<Record<string, string>> = {
  "'": '%27',
  '(': '%28',
  ')': '%29',
};

function bareCounts(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [, bare] of text.matchAll(ESCAPE_OR_END)) {
    if (bare !== undefined) counts[bare] = (counts[bare] ?? 0) + 1;
  }
  return counts;
}

/**
 * `scrubbed` with no `'` or parenthesis bare that `body` did not have bare: re-encoding a nested URL turns `%27` (or `\'`)
 * into a live `'`, which would end the string early and swallow what follows. Percent-encoded, the URL reads the same.
 */
function keepClosed(body: string, scrubbed: string): string {
  const had = bareCounts(body);
  const has = bareCounts(scrubbed);
  return scrubbed.replace(ESCAPE_OR_END, (found, bare: string | undefined) =>
    bare !== undefined && (has[bare] as number) > (had[bare] ?? 0)
      ? (PERCENT[bare] as string)
      : found,
  );
}

const ENCODED_BACKSLASH = /%(?:25)*5c/i;
/** A CSS escape that can spell a part of a URL: any but of a quote, a parenthesis or a blank. */
const SPELLING_ESCAPE = /\\[^'"() \t\n\r\f]/;
/** What makes an unquoted url a bad one, which no browser requests: a blank, a quote, a `(` or a lone backslash in it. */
// (blanks count only between two other characters: trimming them by regex was quadratic in a long run of blanks)
// biome-ignore lint/suspicious/noControlCharactersInRegex: CSS's non-printable characters also make a url bad
const BAD_IN_URL = /["'(\\\x01-\x08\x0b\x0e-\x1f\x7f]|[^ \t\n\r\f][ \t\n\r\f]+[^ \t\n\r\f]/;
const CSS_ESCAPE = /\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?|[^\n\r\f]|$)/g; // (a last `\` is one too)

const isBadUrl = (body: string): boolean => BAD_IN_URL.test(body.replace(CSS_ESCAPE, '_'));

/** {@link scrubUrl} for a URL inside CSS: a secret hidden behind CSS escapes (`?\6b ey=S`) is found by reading the decoded text. */
function scrubCssUrl(body: string): string {
  const sanitized = scrubUrl(body);
  // a CSS escape that the sanitizer re-encoded (`%5C6b`) is no longer read below, so the url is not trusted
  if (sanitized !== body && SPELLING_ESCAPE.test(body) && ENCODED_BACKSLASH.test(sanitized))
    return OVERSIZE_REPLACEMENT;
  const scrubbed = sanitized === body ? body : keepClosed(body, sanitized);
  if (!scrubbed.includes('\\')) return scrubbed;
  const decoded = decodeCssEscapes(scrubbed);
  return scrubUrl(decoded) === decoded ? scrubbed : OVERSIZE_REPLACEMENT;
}

function scrubUrl(value: string): string {
  if (DATA_OR_BLOB.test(value)) {
    return value;
  }
  // always the full sanitizer: a value with no query / fragment / matrix / userinfo can still hold a JWT or `sk_live_` in its path
  return sanitizeUrl(value);
}

const isSrcsetSpace = (char: string | undefined): boolean =>
  char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';

/**
 * The HTML srcset algorithm, one forward pass: skip whitespace and commas, read a URL up to the next whitespace (trailing
 * commas end the candidate: `a.png,b.png`), then the descriptor up to the next comma. So `a.png 1x,b.png?key=S 2x` (no
 * space after the comma, what many minifiers emit) is read as two candidates; a comma INSIDE a URL stays in it.
 */
function scrubSrcset(value: string): string {
  let out = '';
  let at = 0;
  while (at < value.length) {
    const gap = at;
    while (at < value.length && (isSrcsetSpace(value[at]) || value[at] === ',')) at += 1;
    out += value.slice(gap, at);
    const urlStart = at;
    while (at < value.length && !isSrcsetSpace(value[at])) at += 1;
    let urlEnd = at;
    while (urlEnd > urlStart && value[urlEnd - 1] === ',') urlEnd -= 1;
    out += scrubUrl(value.slice(urlStart, urlEnd)) + value.slice(urlEnd, at);
    if (urlEnd === at) {
      const descriptor = at;
      while (at < value.length && value[at] !== ',') at += 1;
      out += value.slice(descriptor, at);
    }
  }
  return out;
}

/**
 * Run the URL sanitizer over every `url(...)` of a CSS text. A LINEAR scan, not a regex: an unclosed `url(` followed by
 * blanks made the previous pattern backtrack catastrophically (seconds for a few thousand blanks, on untrusted inline
 * styles). Each `)` is looked up once (the next one is cached until the scan passes it), and a body longer than
 * `MAX_CSS_URL_CHARS` or with no closing `)` is left alone. An UNQUOTED body with parentheses of its own
 * (`url(/img/a(1).png?key=S)`, invalid CSS but a real secret carrier) ends at the `)` that balances the opener, found by counting
 * parens (bounded by `MAX_CSS_URL_CHARS`); one that cannot be paired (an unbalanced `(`, a quote in it) is replaced from the opener up to the first unescaped `)` at or after one body length (`MAX_CSS_URL_CHARS`) on; a span is never shortened, and a `url(` / `image-set(` that opens inside it and closes past it extends it to where it closes. Text GLUED to the `)` of an unquoted url (`url(/a)b(c.png?key=S)`, `url(/a\\(1).png?key=S)`: a browser ends the url at its first unescaped `)`, the recording carries the rest as authored) is scrubbed as a url of its own (`gluedEnd`, #836).
 */
function scrubCssUrls(value: string, search: boolean, wider?: Edit[], asBrowser = false): Edit[] {
  const edits: Edit[] = [];
  resetCommentMemo();
  // case-insensitive WITHOUT lower-casing the text (some characters change length), one forward pass
  let openLength = 4;
  const next = search ? openerSearch(value, URL_OPENER) : openerFinder(value, URL_NAME);
  const find = (position: number): number => {
    const index = next(position);
    if (index >= 0) openLength = next.end - index;
    return index;
  };
  let from = find(0);
  const closeParen = closeParenFinder(value); // for the start of each body (the positions only grow)
  const farCloseParen = closeParenFinder(value); // for one body length further on (grows too, but is its own sequence)
  /**
   * What is glued to the `)` at `close` (no blank, `;`, `{`, `}`, quote or comment between): a browser reads it as css after the url, the recording
   * carries it as authored, so it is scrubbed as a url of its own (#836), after a `data:` / `blob:` image or an unreadable body too.
   * Returns where reading resumes.
   */
  const scrubGlued = (close: number): number => {
    if (value[close] !== ')') return close;
    const glued = gluedEnd(value, close);
    if (glued - close - 1 > MAX_CSS_URL_CHARS) {
      // glued text over the bound is not read, so not trusted: replaced whole (fail closed)
      edits.push([close + 1, glued, OVERSIZE_REPLACEMENT]);
      return glued;
    }
    if (glued > close + 1) {
      const piece = value.slice(close + 1, glued);
      // glued text is a continuation of the path, never an inline image (nor a decoded `data:` one): a leading `/` makes it read as a path, and goes
      // away again when the text is kept (a replaced text starts with the marker's own `%`, never with `/`). A piece that already starts with `/` is
      // read as it is: one more `/` would make it a protocol-relative `//host`, whose first segment is not scanned for secrets
      const prefix = piece.startsWith('/') ? '' : '/';
      const prefixed = scrubCssUrl(`${prefix}${piece}`);
      const asPath = prefix !== '' && prefixed.startsWith('/') ? prefixed.slice(1) : prefixed;
      if (asPath !== piece) edits.push([close + 1, glued, asPath]);
      // absolute text there also reads as a URL, whose userinfo is not part of a path (#899)
      if (wider !== undefined && ABSOLUTE_URL.test(decodeCssEscapes(piece))) {
        const asUrl = scrubCssUrl(piece);
        if (asUrl !== piece) wider.push([close + 1, glued, asUrl]);
      }
    }
    return glued;
  };
  while (from >= 0) {
    const bodyStart = from + openLength;
    let first = bodyStart;
    // (in rule text only CSS's blanks: after `url(<no-break space>"` a browser reads an unquoted, bad url, not a string)
    while (
      first < value.length &&
      (asBrowser ? isCssBlank(value[first]) : /\s/.test(value[first] as string))
    )
      first += 1;
    const quoteChar = value[first];
    if (quoteChar === '"' || quoteChar === "'") {
      // QUOTED: the body ends at the matching unescaped quote, so a `)` inside it (`photo%20(1).jpg`) is not the end
      const span = quotedSpan(value, first, quoteChar);
      if (span !== undefined) {
        const body = value.slice(first + 1, span.end);
        const scrubbed = scrubCssUrl(body);
        if (scrubbed !== body) {
          edits.push([first + 1, span.end, scrubbed]);
        }
        from = find(span.paren);
        continue;
      }
      // a quoted body that is over-long or never closed: read to its closing quote (or the end), never to the first `)` inside it
      const end = closingQuote(value, first);
      const bodyEnd = end < 0 ? value.length : end;
      const body = value.slice(first + 1, bodyEnd);
      // a string that never closes, or that a newline ends (a bad string), is not a URL: replaced whole (fail closed), not read as one
      const closed = end >= 0 && value[end] === quoteChar;
      const next = scrubStringBody(body, closed);
      if (next !== body) {
        edits.push([first + 1, bodyEnd, next]);
      }
      from = find(bodyEnd);
      continue;
    }
    let close = closeParen(bodyStart);
    const firstClose = close;
    if (asBrowser && isBadUrl(value.slice(bodyStart, close === -1 ? value.length : close))) {
      from = find(close === -1 ? value.length : close);
      continue;
    }
    let unreadable = false; // true: where this body ends cannot be told, so one body length plus up to the next unescaped `)` is replaced, not read as a URL
    if (
      close !== -1 &&
      value.slice(bodyStart, close).includes('(') &&
      !DATA_OR_BLOB.test(value.slice(bodyStart, bodyStart + 64))
    ) {
      // `url(/img/a(1).png?key=S)`: not a valid unquoted url, but its text is still a URL-shaped value carrying a secret. Read
      // to the `)` that BALANCES this `url(`. With none (an unbalanced `(`), or with a quote in the body (a reader that takes it
      // for a string pairs the parens differently), one body length of text plus up to the next unescaped `)` is REPLACED (fail closed: it is not a URL, so the URL sanitizer cannot be trusted to find a secret in it), and scanning resumes after it. An
      // inline `data:` / `blob:` image keeps its first-`)` end, so a url() after it is still visited.
      const balanced = balancedClose(value, bodyStart);
      // the browser ends this url at its FIRST `)`: when a url( opens between that `)` and the balancing one (an image-set( argument that is a string has a quote, so it is not read here either), it is a
      // request of its own that reading the whole span as one URL would hide, so the span is not read (fail closed, as below)
      if (
        balanced === -1 ||
        URL_OPENER_IN.test(value.slice(firstClose + 1, balanced)) // the body holds a ( before the first ), so the balancing ) is past it
      ) {
        // one body length, then up to the next `)` (a body is never read past the bound, as for an oversize one); a url( that opens inside it and reaches past it extends it below
        const further = farCloseParen(MathMin(value.length, bodyStart + MAX_CSS_URL_CHARS));
        // the span ends where the parens balance when quotes are not read (`url(/img/Bob's(1).png)` ends at its last `)`, so the
        // rest of a stylesheet is kept); with none (an unbalanced `(`) it is one body length on, up to the next `)`, else the end
        const literal = balancedClose(value, bodyStart, true);
        close = literal !== -1 ? literal : further !== -1 ? further : value.length;
        unreadable = true;
      } else {
        close = balanced;
      }
    }
    if (close === -1) {
      // no `)` anywhere after this point; an unclosed `url(` at the end of the text is still a request (CSS Syntax), so
      // the rest of the text is its body (the length bound below applies)
      close = value.length;
    }
    if (!unreadable && close - bodyStart <= MAX_CSS_URL_CHARS) {
      const raw = value.slice(bodyStart, close);
      const trimmed = asBrowser ? trimUrlBody(raw) : raw.trim();
      const lead = raw.slice(0, raw.indexOf(trimmed === '' ? raw : trimmed));
      const trail = raw.slice(lead.length + trimmed.length);
      // an UNQUOTED body (a quoted one was read above, to its closing quote)
      const scrubbed = scrubCssUrl(trimmed);
      if (scrubbed !== trimmed) {
        edits.push([bodyStart + lead.length, close - trail.length, scrubbed]);
      }
      from = find(asBrowser ? close : scrubGlued(close));
    } else {
      // over the bound: not read, so not trusted: replaced whole (a `data:` / `blob:` body is an inline image and is kept)
      if (DATA_OR_BLOB.test(value.slice(bodyStart, bodyStart + 64))) {
        from = find(bodyStart); // the tokenizer pass's cursor is already past this url token (its first `)`: a quote or a `url(` in it is plain text); the search pass has no cursor and looks inside it too (fail closed)
      } else {
        // a token that starts inside the span and ends past it extends it
        if (!asBrowser) close = extendSpan(value, bodyStart, close, firstClose);
        edits.push([bodyStart, close, OVERSIZE_REPLACEMENT]);
        from = find(asBrowser ? close : scrubGlued(close));
      }
    }
  }
  return edits;
}

/** True when the glued text ends at `at`: the end of the text, a blank, `;`, `{`, `}`, a quote or a comment. */
function endsGlued(value: string, at: number): boolean {
  const char = value[at];
  return (
    char === undefined ||
    isCssBlank(char) ||
    ';{}"\''.includes(char) ||
    (char === '/' && value[at + 1] === '*')
  );
}

/**
 * Where the text glued to the `)` of an unquoted `url(` at `close` ends (exclusive; `close + 1` when nothing is glued to it). A browser ends the url at its first unescaped `)` and reads what follows as css, but the
 * recording holds the text as authored (`url(/a\(1).png?key=S)`, `url(/a)b(c.png?key=S)`), so it is read as a url of its own: it ends at a
 * blank, `;`, `{`, `}`, a quote or a comment, the end of the text, at a `)` that is not followed by more glued text, and
 * before any `url(` / `image-set(` opener (which is found on its own). A
 * `)` that ends it is left outside it. Each character is read once by the scan (the caller resumes at its end), plus a look-back of at most `OPENER_WINDOW` characters at each `(`.
 */
function gluedEnd(value: string, close: number): number {
  const start = close + 1;
  let at = start;
  let end = -2; // -2: the scan is not over
  while (end === -2 && at < value.length) {
    const char = value[at] as string;
    if (char === '\\') {
      at = escapeEnd(value, at); // an escape is one unit, with the blank that closes a hex escape
    } else if (endsGlued(value, at)) {
      end = at;
    } else if (char === '(') {
      const windowStart = MathMax(start, at + 1 - OPENER_WINDOW);
      const opener = OPENER_END.exec(value.slice(windowStart, at + 1));
      if (opener !== null) {
        end = windowStart + opener.index; // the opener is found on its own
      } else {
        at += 1;
      }
    } else if (char === ')') {
      // a run of `)`s is part of the glued text only when more of it follows the run
      let after = at + 1;
      while (value[after] === ')') after += 1;
      if (endsGlued(value, after)) end = at;
      else at = after;
    } else {
      at += 1;
    }
  }
  if (end === -2) end = value.length;
  // a `)` that closed a `(` of the glued text is not part of what is scrubbed (the sanitizer would swallow it with a query value)
  return end > start && value[end - 1] === ')' && !isEscaped(value, end - 1) ? end - 1 : end;
}

/**
 * The `)` that balances the `url(` whose body starts at `bodyStart`, counting every unescaped paren literally (quotes and
 * comments are plain characters inside an unquoted url: skipping them could hide a `(` and end the url early, whereas
 * counting can only read too far). -1 when there is none within `MAX_CSS_URL_CHARS`, or when a quote shows up first (a reader
 * that takes it for a string pairs the parens differently): the body is then unreadable. O(1) memory, and the caller
 * consumes everything scanned here, so a whole text is still read once.
 */
function balancedClose(value: string, bodyStart: number, quoteBlind = false): number {
  const limit = MathMin(value.length, bodyStart + MAX_CSS_URL_CHARS + 1);
  let depth = 1;
  for (let at = bodyStart; at < limit; at += 1) {
    const char = value[at];
    if (char === '\\') at += 1;
    else if (!quoteBlind && (char === '"' || char === "'")) return -1;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return -1;
}

/**
 * A lookup of the next UNESCAPED `)` at or after a position, answered once per `)` (the answer is cached until the queries pass
 * it). The positions asked MUST NOT go backwards on one finder; two sequences that interleave need one finder each.
 */
function closeParenFinder(value: string): (position: number) => number {
  let next = -2; // -2: not looked up yet, -1: there is none
  return (position) => {
    if (next !== -1 && next < position) {
      next = value.indexOf(')', position);
      while (next !== -1 && isEscaped(value, next)) {
        next = value.indexOf(')', next + 1);
      }
    }
    return next;
  };
}

const isCssNewline = (char: string | undefined): boolean =>
  char === '\n' || char === '\r' || char === '\f';
const isCssBlank = (char: string | undefined): boolean =>
  char === ' ' || char === '\t' || isCssNewline(char);
// char codes, not regexes: the tokenizer asks these of every character of a stylesheet
const isDigit = (char: string | undefined): boolean => {
  const code = char === undefined ? 0 : char.charCodeAt(0);
  return code >= 48 && code <= 57;
};
const isHexDigit = (char: string | undefined): boolean => {
  const code = char === undefined ? 0 : char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
};
const isNameStart = (char: string | undefined): boolean => {
  const code = char === undefined ? 0 : char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
};
const isNameChar = (char: string | undefined): boolean =>
  isNameStart(char) || isDigit(char) || char === '-';
/** A `\` that starts an escape (it does not before a newline or at the end of the text). */
const isValidEscape = (value: string, at: number): boolean =>
  value[at] === '\\' && at + 1 < value.length && !isCssNewline(value[at + 1]);

/** After the `\` at `at - 1`: the character an escape stands for and where it ends (a hex escape takes up to six digits and one blank). */
function readEscape(value: string, at: number): [string, number] {
  if (!isHexDigit(value[at])) return [value[at] ?? '\ufffd', at + 1];
  let end = at;
  while (end < value.length && end - at < 6 && isHexDigit(value[end])) end += 1;
  const code = NumberParseInt(value.slice(at, end), 16);
  if (isCssBlank(value[end])) end += value[end] === '\r' && value[end + 1] === '\n' ? 2 : 1;
  return [code > 0 && code <= 0x10ffff ? StringFromCodePoint(code) : '\ufffd', end];
}

/** The name (escapes decoded) that starts at `at`, and where it ends. */
function readName(value: string, at: number): [string, number] {
  let name = '';
  let end = at;
  let run = at; // the plain characters not yet added to `name`
  while (end < value.length) {
    if (isNameChar(value[end])) {
      end += 1;
    } else if (isValidEscape(value, end)) {
      const [char, next] = readEscape(value, end + 1);
      name += value.slice(run, end) + char;
      end = next;
      run = end;
    } else break;
  }
  return [name + value.slice(run, end), end];
}

/** Where the escape that starts with the `\\` at `at` ends: a backslash-newline is one escape (CRLF counts as one newline), a hex escape takes its blank, a lone `\\` at the end of the text ends there. */
function escapeEnd(value: string, at: number): number {
  if (at + 1 >= value.length) return value.length;
  if (isCssNewline(value[at + 1]))
    return at + (value[at + 1] === '\r' && value[at + 2] === '\n' ? 3 : 2);
  return readEscape(value, at + 1)[1];
}

/** Where a string token that opens at `open` ends: after its closing quote, before an unescaped newline (a bad string), or at the end of the text. */
function stringTokenEnd(value: string, open: number): number {
  const quote = value[open];
  let at = open + 1;
  while (at < value.length) {
    const char = value[at];
    if (char === quote) return at + 1;
    if (isCssNewline(char)) return at;
    if (char === '\\') at = escapeEnd(value, at);
    else at += 1;
  }
  return value.length;
}

/**
 * After the `(` of a well-formed unquoted `url(`: the end of its token (CSS Syntax: blanks, one run with no blank, quote or
 * `(` other than escaped ones, blanks, `)`); -1 for a quoted, broken or unclosed one. It stops at the first character that
 * breaks the body, so neither a run of blanks nor `url(url(url(` is read twice.
 */
function wellFormedUrlEnd(value: string, bodyStart: number): number {
  let at = bodyStart;
  while (isCssBlank(value[at])) at += 1;
  while (at < value.length) {
    const char = value[at] as string;
    if (char === ')') return at + 1;
    if (isCssBlank(char)) {
      while (isCssBlank(value[at])) at += 1;
      return value[at] === ')' ? at + 1 : -1;
    }
    if (char === '"' || char === "'" || char === '(') return -1;
    if (char !== '\\') at += 1;
    else if (isValidEscape(value, at)) at = escapeEnd(value, at);
    else return -1;
  }
  return -1;
}

/** After the `(` of an unquoted `url(`: the end of its token. A good one and a bad one both end after the first unescaped `)` (or at the end of the text). */
function unquotedUrlEnd(value: string, bodyStart: number): number {
  let at = bodyStart;
  while (at < value.length) {
    if (value[at] === ')') return at + 1;
    at += isValidEscape(value, at) ? readEscape(value, at + 1)[1] - at : 1;
  }
  return value.length;
}

/**
 * `tokenEnd` for the plain reading, where a comment that never closes, or that closes only far away (a `/*` in what may well be
 * a path), would take the rest of a stylesheet with it. An unclosed one ends at the first `)` at or after its start, one longer
 * than a body length at the first `)` at or after one body length into it (the browser reading stays the authority past that).
 * Strings are not capped: a first `url(` that is not a real token (`xurl(`) would hide what a capped string covers. `near` and
 * `far` are `)` finders for the two (each only moves forward), so a run of unclosed comments costs one look-up each.
 */
function cappedTokenEnd(
  value: string,
  at: number,
  quoteIsString: boolean,
  near: (position: number) => number,
  far: (position: number) => number,
): number {
  const end = tokenEnd(value, at, quoteIsString);
  if (value[at] !== '/' || value[at + 1] !== '*') return end;
  const closed = end - at >= 4 && value[end - 1] === '/' && value[end - 2] === '*';
  if (closed && end - at <= MAX_CSS_URL_CHARS) return end;
  const paren = closed ? far(at + MAX_CSS_URL_CHARS) : near(at + 1);
  return paren === -1 ? end : MathMin(end, paren); // the `)` itself stays outside it
}

/** True when the token `[start, end)` ends in a `(` that opens a group (a `(` or a function opener), not one an escape (`a\(`) swallowed. */
function opensGroup(value: string, start: number, end: number): boolean {
  if (value[end - 1] !== '(') return false;
  let at = end - 1;
  while (at > start && value[at - 1] === '\\') at -= 1; // the backslashes right before it: an odd run escapes it
  return (end - 1 - at) % 2 === 0;
}

/**
 * The end of an `image-set(` whose `(` is at `open`: after its balancing `)`, or the end of the text when no `)` balances it within two body lengths (fail closed). Its
 * arguments are strings a browser requests, so a span that swallows its opener must cover them all.
 */
function imageSetEnd(value: string, open: number): number {
  const limit = MathMin(value.length, open + 2 * MAX_CSS_URL_CHARS);
  let depth = 1;
  let at = open + 1;
  while (at < limit) {
    const end = tokenEnd(value, at, true, true);
    if (end === at + 1 && value[at] === ')') depth -= 1;
    else if (opensGroup(value, at, end)) depth += 1; // a ( or a function opener (a bad string that ends in one only makes this longer)
    at = end;
    if (depth === 0) return at;
  }
  return value.length; // not closed within two body lengths: fail closed, the rest of the text is covered
}

const commentMemo = { none: Number.POSITIVE_INFINITY, lo: -1, idx: -1 };

/** The memo belongs to ONE text: it is cleared when a scan of a text starts and ends (it never keeps a stylesheet alive). */
function resetCommentMemo(): void {
  commentMemo.none = Number.POSITIVE_INFINITY;
  commentMemo.lo = -1;
  commentMemo.idx = -1;
}

/**
 * The index of the first comment terminator at or after `from` (-1: none). Remembers the last answer (and the earliest position known to have
 * none after it), so a run of comments that never close (`/*)/*)/*)`) costs one search, not one per comment.
 */
function commentEnd(value: string, from: number): number {
  const memo = commentMemo;
  if (from >= memo.none) return -1;
  if (memo.idx >= from && from >= memo.lo) return memo.idx;
  const index = value.indexOf('*/', from);
  if (index === -1) memo.none = from;
  else {
    memo.lo = from;
    memo.idx = index;
  }
  return index;
}

/** Finds the next opener at or after a position (-1: none); `end` is where the match of the last hit ends. */
type Finder = { (from: number): number; end: number };

/** A finder that SEARCHES the text for the opener pattern, whatever surrounds it (a string, a comment, a longer name). */
function openerSearch(value: string, opener: RegExp): Finder {
  const find = (from: number): number => {
    opener.lastIndex = from;
    const match = opener.exec(value);
    find.end = match === null ? 0 : match.index + match[0].length;
    return match === null ? -1 : match.index;
  };
  find.end = 0;
  return find;
}

/** The first character of `url`, `image-set`, `-webkit-image-set`, or of an escape that spells one of them. */
const startsOpener = (char: string | undefined): boolean =>
  char === 'u' || char === 'U' || char === 'i' || char === 'I' || char === '-' || char === '\\';

/**
 * A finder of FUNCTION TOKENS whose decoded name matches `names` (`url(`, `image-set(`): `find(from)` returns the start of the
 * next one at or after `from`, or -1, and `find.end` is where its `(` ends. It tokenizes the WHOLE text from the start with the CSS
 * Syntax rules, one cursor that only moves forward (a `from` ahead of it skips tokens), so a quote opens a string only where the
 * tokenizer opens one: an opener inside a string (it ends at a newline), a comment, an unquoted url body or at the end of a longer
 * name (`xurl(`) is not one, and the cursor never starts reading in the middle of a token the way a search from a span's end would.
 * Each token is read once, so a scan that resumes where it stopped (or jumps over a span) reads a text a constant number of times.
 */
function openerFinder(value: string, names: RegExp): Finder {
  let cursor = 0;
  const find = (from: number): number => {
    while (cursor < value.length) {
      const at = cursor;
      cursor = tokenEnd(value, at, true, true);
      // only a token that starts like `url` / `image-set` / `-webkit-image-set` (or with an escape) can be one of those names
      if (at >= from && startsOpener(value[at])) {
        const [name, nameEnd] = readName(value, at);
        if (value[nameEnd] === '(' && names.test(name)) {
          find.end = nameEnd + 1;
          return at;
        }
      }
    }
    return -1;
  };
  find.end = 0;
  return find;
}

/**
 * The end of the token that starts at `at` (CSS Syntax tokenization, enough of it): a comment, a string, an identifier or
 * function name (an unquoted `url(` runs through its body), a number, or one character. A bad url and a quote inside an
 * unquoted url body are read as the browser reads them: the url ends at its first `)`, and the quote is part of it.
 */
function tokenEnd(value: string, at: number, quoteIsString: boolean, inSet = false): number {
  const char = value[at];
  if (char === '/' && value[at + 1] === '*') {
    const close = commentEnd(value, at + 2);
    return close === -1 ? value.length : close + 2;
  }
  if (char === '"' || char === "'") return quoteIsString ? stringTokenEnd(value, at) : at + 1;
  const next = value[at + 1];
  const startsNumber =
    isDigit(char) || ((char === '+' || char === '-' || char === '.') && isDigit(next));
  let nameAt = at;
  if (startsNumber) {
    nameAt = at + 1;
    while (isDigit(value[nameAt])) nameAt += 1;
    if (value[nameAt] === '.' && isDigit(value[nameAt + 1])) {
      nameAt += 1; // a `.` joins the number only before a digit (`1.image-set(` is `1`, `.`, then a function)
      while (isDigit(value[nameAt])) nameAt += 1;
    }
    // no exponent scan: `1e3url(` is the dimension `1e3url` then `(` in CSS, and here `1` then the dimension `e3url`: no opener either way
    if (value[nameAt] === '%') return nameAt + 1;
  }
  const dash = value[nameAt] === '-';
  const startsName =
    isNameStart(value[nameAt]) ||
    isValidEscape(value, nameAt) ||
    (dash &&
      (isNameStart(value[nameAt + 1]) ||
        value[nameAt + 1] === '-' ||
        isValidEscape(value, nameAt + 1)));
  if (!startsName) return nameAt === at ? at + 1 : nameAt;
  const [name, nameEnd] = readName(value, nameAt);
  if (startsNumber || value[nameEnd] !== '(') return nameEnd;
  if (!inSet && IMAGE_SET_NAME.test(name)) return imageSetEnd(value, nameEnd);
  if (!URL_NAME.test(name)) return nameEnd + 1;
  let argument = nameEnd + 1;
  while (argument < value.length && isCssBlank(value[argument])) argument += 1;
  const quoted = value[argument] === '"' || value[argument] === "'";
  return quoted ? nameEnd + 1 : unquotedUrlEnd(value, argument);
}

/** True when `[start, end)` is the token of a quoted-form `url(` (escapes decoded; the unquoted form runs through its body; an `image-set(` token is read whole, so it never ends at its `(`). */
function isQuotedUrlToken(value: string, start: number, end: number): boolean {
  return value[end - 1] === '(' && URL_NAME.test(decodeCssEscapes(value.slice(start, end - 1)));
}

/** After a quoted `url(` that ends at `at`: the end of its string (past any blanks). */
function argumentEnd(value: string, at: number): number {
  let argument = at;
  while (argument < value.length && isCssBlank(value[argument])) argument += 1;
  return stringTokenEnd(value, argument);
}

/**
 * The end of a span `[start, end)` that is about to be replaced as unreadable or over-long. `to` grows to the end of every
 * token that starts before it and ends after it (a string, a comment, a url( that opens inside the span and runs past it),
 * so everything a browser could request that starts inside the span is inside it. Two tokenizations of the same text run, and
 * `to` is the furthest either reaches: the BROWSER'S (from `firstClose`, the first unescaped `)` at or after `start`, which
 * ends its reading of the url whose body is replaced: a quote inside that body is plain text there, so a quote that follows
 * is the start of a string) and a plain one from `start` (as if that body were ordinary CSS: a url( inside it is read as a
 * url( and its parens balance). A quote is never guessed to pair with another: each reading applies the tokenizer's rule.
 * `to` only ever grows (text already inside the span is never un-redacted), each cursor only moves forward, and every
 * character is read a constant number of times, with no state besides `to` and the two positions.
 */
function extendSpan(value: string, start: number, end: number, firstClose: number): number {
  let to = end;
  let browser = firstClose === -1 ? value.length : firstClose;
  let plain = start;
  const nearParen = closeParenFinder(value);
  const farParen = closeParenFinder(value);
  let argument = false; // plain reading: the last token was a quoted `url(` that takes a string next
  while (browser < to || plain < to) {
    if (browser < to) {
      const token = browser;
      browser = tokenEnd(value, browser, true);
      // a quoted `url(` that opens inside the span takes its string with it, though the string starts past the span's end
      if (isQuotedUrlToken(value, token, browser)) browser = argumentEnd(value, browser);
      if (browser > to) to = browser;
    }
    if (plain < to) {
      const token = plain;
      plain = cappedTokenEnd(value, plain, argument, nearParen, farParen);
      if (plain > to) to = plain;
      // blanks between a function and its string keep `argument`; a token is a function opener only when it ends at its `(`
      if (!isCssBlank(value[token])) argument = isQuotedUrlToken(value, token, plain);
    }
  }
  return to;
}

/** One redaction: `[from, to)` of a text and what goes there instead. A list of them is sorted and does not overlap. */
type Edit = [from: number, to: number, text: string];

/**
 * One reading of a CSS text: the redactions it asks for. Given `wider`, it also records there what a wider eye finds: the
 * words of `image-set(` below its top level (#890), and absolute text glued to a `url(` read as a URL (#899). The scan is
 * the same either way, so `wider` only ever adds.
 */
type Reading = (value: string, wider?: Edit[]) => Edit[];

const whenOpeners =
  (reading: Reading): Reading =>
  (value, wider) =>
    MAY_HOLD_OPENER.test(value) ? reading(value, wider) : [];

// the tokenizer first (what a browser requests: the quoted `image-set()` strings, then the `url()`s), then the text searches
// (fail closed), and last the unquoted `image-set()` words that no opener search covers (#875)
const READINGS: readonly Reading[] = [
  whenOpeners((value) => scrubImageSets(value, 'strings')),
  whenOpeners((value, wider) => scrubCssUrls(value, false, wider)),
  (value, wider) => scrubCssUrls(value, true, wider),
  (value, wider) => scrubImageSets(value, 'search', wider),
  whenOpeners((value, wider) => scrubImageSets(value, 'words', wider)),
  scrubImportStrings,
];

/**
 * The readings that go by the tokenizer's tokens alone, for a text whose RULES must survive: rule events address rules by
 * index, so none may be lost or added. These redact inside a url or a string only, and read an unquoted url as the browser does:
 * it ends at its first `)`, and a bad one, never requested, is left alone. The text searches of `READINGS` (fail closed for
 * what no browser requests) can replace everything after a `url(` in a string or a comment (#918).
 */
const RULE_URLS = whenOpeners((value) => scrubCssUrls(value, false, undefined, true));
const RULE_READINGS: readonly Reading[] = [
  whenOpeners((value) => scrubImageSets(value, 'strings')),
  RULE_URLS,
  // once more, as the url() searches do elsewhere: a secret one level deeper than one pass decodes, which takes a `%25`
  (value, wider) => (value.includes('%25') ? RULE_URLS(value, wider) : []),
  scrubImportStrings,
];

/**
 * The URL an `@import` gives as a string, which no `url(` or `image-set(` reading sees. The tokenizer's walk, so one inside a
 * string or a comment is not an at-rule.
 */
function scrubImportStrings(value: string): Edit[] {
  const edits: Edit[] = [];
  if (!value.includes('@')) return edits;
  resetCommentMemo();
  for (let at = 0; at < value.length; at = tokenEnd(value, at, true, true)) {
    if (value[at] !== '@') continue;
    const [name, nameEnd] = readName(value, at + 1);
    if (!IMPORT_NAME.test(name)) continue;
    let open = nameEnd;
    while (isCssBlank(value[open]) || value.slice(open, open + 2) === '/*') {
      open = isCssBlank(value[open]) ? open + 1 : tokenEnd(value, open, true);
    }
    if (value[open] !== '"' && value[open] !== "'") continue;
    const end = closingQuote(value, open);
    const bodyEnd = end < 0 ? value.length : end;
    const body = value.slice(open + 1, bodyEnd);
    const next = scrubStringBody(body, end >= 0 && value[end] === value[open]);
    if (next !== body) edits.push([open + 1, bodyEnd, next]);
  }
  return edits;
}

/**
 * Scrub the URLs of a CSS text. Redacting can remove a `(`, a quote or a comment end that another reading pairs with, so the
 * redactions are only RECORDED, then applied together, from two sources:
 * - every reading of the text AS AUTHORED (with the wider finds), where nothing another one redacts can change what it sees (#897, #900);
 * - the chain of readings, each of the text the one before left: a rewrite can also expose what the next one redacts.
 */
function scrubCss(value: string, readings: readonly Reading[] = READINGS): string {
  if (!MAY_HOLD_URL.test(value)) return value;
  try {
    const wider: Edit[] = [];
    const own = readings.map((reading) => reading(value, wider));
    const authored = own.flat().concat(wider);
    // (the chain's first find is one of these: none here, none at all)
    if (authored.length === 0) return value;
    return applyEdits(value, mergeEdits(chainOfReadings(value, own, readings), authored));
  } finally {
    resetCommentMemo();
  }
}

/** The redactions of the chain of readings, as ranges of `value`. `own` is what each reading finds in `value` itself. */
function chainOfReadings(
  value: string,
  own: readonly Edit[][],
  readings: readonly Reading[],
): Edit[] {
  let done: Edit[] = [];
  let current = value;
  for (let index = 0; index < readings.length; index += 1) {
    const reading = readings[index] as Reading;
    // (until the chain has changed the text, it is the same reading of the same text)
    const found = current === value ? (own[index] as Edit[]) : reading(current);
    if (found.length > 0) {
      done = composeEdits(done, found, current);
      current = applyEdits(value, done);
    }
  }
  return done;
}

function applyEdits(value: string, edits: Edit[]): string {
  let out = '';
  let copied = 0;
  for (const [from, to, text] of edits) {
    out += value.slice(copied, from) + text;
    copied = to;
  }
  return out + value.slice(copied);
}

/**
 * `done` are ranges of the authored text, `next` ranges of `current` (the authored text with `done` applied). The result is
 * both, as ranges of the authored text: edits that touch the same characters become one.
 */
function composeEdits(done: Edit[], next: Edit[], current: string): Edit[] {
  const out: Edit[] = [];
  let d = 0;
  let n = 0;
  let shift = 0; // an offset in `current` is the authored offset plus this, up to `done[d]`
  while (d < done.length || n < next.length) {
    const lo = MathMin(
      d < done.length ? (done[d] as Edit)[0] + shift : current.length,
      n < next.length ? (next[n] as Edit)[0] : current.length,
    );
    const from = lo - shift;
    let hi = lo;
    let at = lo;
    let text = '';
    for (;;) {
      const old = done[d];
      const add = next[n];
      if (old !== undefined && (old[0] + shift === lo || old[0] + shift < hi)) {
        hi = MathMax(hi, old[0] + shift + old[2].length);
        shift += old[2].length - (old[1] - old[0]);
        d += 1;
      } else if (add !== undefined && (add[0] === lo || add[0] < hi)) {
        text += current.slice(at, add[0]) + add[2];
        at = add[1];
        hi = MathMax(hi, add[1]);
        n += 1;
      } else break;
    }
    out.push([from, hi - shift, text + current.slice(at, hi)]);
  }
  return out;
}

/**
 * Both lists as one. The same edit twice is applied once; two that overlap and differ become one range replaced whole (fail
 * closed: neither replacement was made with the other in mind). Nothing recorded is ever left out: whether one edit already
 * does another's work cannot be told from their texts.
 */
function mergeEdits(chain: Edit[], authored: Edit[]): Edit[] {
  const out: Edit[] = [];
  for (const [from, to, text] of chain.concat(authored).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last === undefined || from >= last[1]) {
      out.push([from, to, text]);
    } else if (from !== last[0] || to !== last[1] || text !== last[2]) {
      last[1] = MathMax(last[1], to);
      last[2] = OVERSIZE_REPLACEMENT;
    }
  }
  return out;
}

/**
 * `image-set("/p?key=S" 1x, "/q?key=S" 2x)` (and `-webkit-image-set`) takes bare quoted strings, not only `url()`; an unquoted argument
 * (`image-set(/p?key=S 1x)`: a browser drops it, the recording carries it) is scrubbed as a path too (#875), below the top level of the body as a wider find (#890). One
 * forward pass: from each `image-set(` the strings and words up to its matching `)` are scrubbed, bounded by `MAX_CSS_URL_CHARS`
 * characters, and the search for the next opener resumes where this scan stopped.
 *
 * `strings` finds the openers and reads the body the way the tokenizer does; `search` (fail closed) finds them by plain search and
 * reads strings and unquoted words; `words` reads as `strings` does, and rewrites the unquoted words only.
 */
function scrubImageSets(
  value: string,
  mode: 'strings' | 'search' | 'words',
  wider?: Edit[],
): Edit[] {
  const search = mode === 'search';
  resetCommentMemo();
  const edits: Edit[] = [];
  let resume = 0;
  const next = search ? openerSearch(value, IMAGE_SET_OPENER) : openerFinder(value, IMAGE_SET_NAME);
  for (let index = next(0); index >= 0; index = next(resume)) {
    let depth = 0;
    let at = next.end;
    let wordsReadTo = at;
    while (at < value.length) {
      const char = value[at] as string;
      // an UNQUOTED argument (`image-set(/p?key=S 1x)`: a browser drops it, the recording carries it) is scrubbed as a path of its
      // own. Below the top level (#890) it is only recorded as a wider find, and the scan goes on as if it had not been read
      if (mode !== 'strings' && (depth === 0 || (wider !== undefined && at >= wordsReadTo))) {
        // a word that ends in a `url(` / `image-set(` opener (`x?key=Surl(`) is scrubbed up to the opener, which stays (`url(` is read by the url passes)
        const wordEnd = bareWordEnd(value, at);
        const lookBack = MathMax(at, wordEnd + 1 - OPENER_WINDOW);
        const opener =
          value[wordEnd] === '(' ? OPENER_END.exec(value.slice(lookBack, wordEnd + 1)) : null;
        const textEnd = opener === null ? wordEnd : lookBack + opener.index;
        // a well-formed `url(` body is the `url(` readings' to read, whole: below the top level it is not read word by word,
        // which would cut a URL at its commas. A broken one (a blank, a quote or a `(` inside) is read like anything else
        if (wider !== undefined && opener !== null && URL_OPENER_IN.test(opener[0])) {
          const urlEnd = wellFormedUrlEnd(value, wordEnd + 1);
          if (urlEnd > 0) wordsReadTo = urlEnd;
        }
        // (both passes go on AT the opener: the tokenizer reads a `url(` and its body as one token, and no word is read twice)
        if (textEnd > at) {
          const word = value.slice(at, textEnd);
          const scrubbedWord =
            word.length > MAX_CSS_URL_CHARS ? OVERSIZE_REPLACEMENT : scrubWord(word);
          if (scrubbedWord !== word) {
            (depth === 0 ? edits : (wider as Edit[])).push([at, textEnd, scrubbedWord]);
          }
          wordsReadTo = MathMax(wordsReadTo, textEnd);
          if (depth === 0) {
            at = textEnd;
            continue;
          }
        }
      }
      if (char === '"' || char === "'") {
        const end = closingQuote(value, at);
        const bodyEnd = end < 0 ? value.length : end; // unclosed: a string token at the end of the text is still a request
        const body = value.slice(at + 1, bodyEnd);
        // over the bound: not read, so not trusted (replaced whole; a `data:` / `blob:` image is kept)
        const closed = end >= 0 && value[end] === char; // a string that never closes or that a newline ends is replaced whole, as for a url()
        // the `words` pass only steps over a string (read again, what was redacted in it can grow into a whole replacement)
        const next = mode === 'words' ? body : scrubStringBody(body, closed);
        if (next !== body) edits.push([at + 1, bodyEnd, next]);
        at = bodyEnd;
        if (end < 0) break;
      } else if (search) {
        // the fail-closed pass reads the body the way a plain character scan does (what an unreadable text still hides is its business)
        if (char === '\\') {
          at = escapeEnd(value, at) - 1; // an escaped quote or paren is not one
        } else if (char === '/' && value[at + 1] === '*') {
          // a comment is not CSS: its quotes pair with nothing
          const endComment = commentEnd(value, at + 2);
          if (endComment < 0) break;
          at = endComment + 1;
        } else if (char === '(') {
          depth += 1;
        } else if (char === ')') {
          if (depth === 0) break;
          depth -= 1;
        }
      } else {
        // every other token is read as the tokenizer reads it: a comment, an unquoted url( body (a quote in it is not a string) and an
        // escape are each ONE token, a function opener or a ( opens a nesting level, the `)` of this image-set( ends the scan
        const end = tokenEnd(value, at, true, true);
        if (char === ')') {
          if (depth === 0) break;
          depth -= 1;
        } else if (opensGroup(value, at, end)) {
          depth += 1;
        }
        at = end - 1;
      }
      at += 1;
    }
    resume = at;
  }
  return edits;
}

/**
 * An unquoted `image-set(` argument, scrubbed. One that starts with a `/` (escapes decoded) is read as it is. Any other is read as a path,
 * never an inline image (a leading `/`, taken away again when the word is kept: a replaced word starts with the marker's own `%`); an
 * absolute one is then read as a url too, so its userinfo is found. Only after the path read: read as a url alone, `data://` / `blob://` is
 * kept as an image, and a `key=value` in the authority is not looked at.
 */
function scrubWord(word: string): string {
  if (decodeCssEscapes(word).startsWith('/')) return scrubCssUrl(word);
  const prefixed = scrubCssUrl(`/${word}`);
  const asPath = prefixed.startsWith('/') ? prefixed.slice(1) : prefixed;
  return ABSOLUTE_URL.test(decodeCssEscapes(asPath)) ? scrubCssUrl(asPath) : asPath;
}

/** A blank, a `,` or the start of a comment: what separates one unquoted argument from the next. */
function isSeparator(value: string, at: number): boolean {
  const char = value[at] as string;
  return isCssBlank(char) || char === ',' || (char === '/' && value[at + 1] === '*');
}

/**
 * Where the unquoted word that starts at `at` ends (`at` itself when none starts there): up to a blank, a `,`, a quote, a paren, or a
 * comment. An escape is one unit.
 */
function bareWordEnd(value: string, at: number): number {
  let end = at;
  while (end < value.length) {
    const char = value[end] as string;
    if (char === '\\') {
      // before a newline it is no escape, and it stays: redacted with the word, it would leave a bare newline that ends the string or
      // the glued text it continued, which the later passes would then not cover
      if (isCssNewline(value[end + 1])) break;
      end = escapeEnd(value, end);
    } else if (isSeparator(value, end) || '"\'()'.includes(char)) break;
    else end += 1;
  }
  return end;
}

/**
 * A string body, scrubbed. One that is not closed by its quote (it ends at a newline or at the end of the text: a bad string, never
 * a request) is not read as a URL: it is replaced whole, by the marker, or by nothing when it is shorter than the marker (so the
 * output never grows by more than a constant per string). A `data:` / `blob:` image is kept.
 */
function scrubStringBody(body: string, closed: boolean): string {
  if (closed || DATA_OR_BLOB.test(body.slice(0, 64))) return scrubQuotedBody(body);
  return body.length < OVERSIZE_REPLACEMENT.length ? '' : OVERSIZE_REPLACEMENT;
}

function scrubQuotedBody(body: string): string {
  if (body.length <= MAX_CSS_URL_CHARS) return scrubCssUrl(body);
  return DATA_OR_BLOB.test(body.slice(0, 64)) ? body : OVERSIZE_REPLACEMENT;
}

/** The index of the unescaped `quote` that closes the string opened at `open`, or -1 when there is none. */
function closingQuote(value: string, open: number): number {
  const quote = value[open];
  for (let at = open + 1; at < value.length; at += 1) {
    if (value[at] === '\\') at = escapeEnd(value, at) - 1;
    else if (value[at] === quote) return at;
    else if (isCssNewline(value[at])) return at; // a string ends at an unescaped newline (a bad string): it never pairs with a quote on a later line
  }
  return -1;
}

/** True when the character at `index` is preceded by an ODD number of backslashes (a CSS escape). */
function isEscaped(value: string, index: number): boolean {
  let slashes = 0;
  for (let at = index - 1; at >= 0 && value[at] === '\\'; at -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * For `url("...")` / `url('...')` whose opening quote is at `open`: where the matching unescaped quote is (`end`) and where
 * the `)` that closes the function is (`paren`, only blanks may sit between). Undefined when either is missing or the
 * body is longer than `MAX_CSS_URL_CHARS` (the scan is bounded by it, and by the next same quote).
 */
function quotedSpan(
  value: string,
  open: number,
  quote: string,
): { end: number; paren: number } | undefined {
  const limit = MathMin(value.length, open + 1 + MAX_CSS_URL_CHARS);
  let end = -1;
  for (let at = open + 1; at < limit; at += 1) {
    const char = value[at];
    if (char === '\\') {
      at = escapeEnd(value, at) - 1;
    } else if (char === quote) {
      end = at;
      break;
    } else if (isCssNewline(char)) {
      break; // a bad string: read by the unclosed-quote path below, which ends it at the newline
    }
  }
  if (end < 0) {
    return undefined;
  }
  let paren = end + 1;
  while (paren < value.length && /\s/.test(value[paren] as string)) paren += 1;
  return value[paren] === ')' ? { end, paren } : undefined;
}

/** One entry of rrweb's style diff: a value string, or `[value, priority]` for an `!important` property. */
function scrubStyleItem(item: unknown): unknown {
  if (typeof item === 'string') return scrubCss(item);
  if (ArrayIsArray(item) && typeof item[0] === 'string') {
    const value = scrubCss(item[0]);
    return value === item[0] ? item : [value, ...item.slice(1)];
  }
  return item;
}

/** A value that is wholly a URL, scrubbed as one (the blanks around it kept); any other value as it is. */
function scrubWholeUrl(value: string): string {
  // the cheap test first: every attribute of every node comes here, and both URL shapes have a `/`
  if (!value.includes('/') || !WHOLE_URL.test(value)) return value;
  const lead = value.length - value.trimStart().length;
  const trail = value.length - value.trimEnd().length;
  return (
    value.slice(0, lead) +
    scrubUrl(value.slice(lead, value.length - trail)) +
    value.slice(value.length - trail)
  );
}

/** Radios and `<details>` group by `name`, a shadow tree places children by `slot`: two values must stay two. */
const IDENTIFIER_ATTRIBUTES: ReadonlySet<string> = new Set(['name', 'slot']);

function scrubValue(name: string, value: unknown): unknown {
  if (typeof value === 'string') {
    // `ping` is a space-separated LIST of URLs: each on its own (each `?` would spend one of the two nested-URL levels)
    if (name === 'ping') return value.replace(/[^\t\n\f\r ]+/g, (url) => scrubUrl(url));
    if (URL_ATTRIBUTES.has(name)) return scrubUrl(value);
    if (SRCSET_ATTRIBUTES.has(name)) return scrubSrcset(value);
    if (CSS_ATTRIBUTES.has(name)) return scrubCss(value);
    if (name === 'content') {
      const prefix = REFRESH_PREFIX.exec(value)?.[0];
      if (prefix === undefined) return scrubWholeUrl(value);
      // the matching closing quote of `url="..."` is not part of the URL (it would be swallowed by the last value)
      const quote = prefix.endsWith('"') || prefix.endsWith("'") ? (prefix.at(-1) as string) : '';
      const rest = value.slice(prefix.length);
      const closed = quote !== '' && rest.endsWith(quote);
      return prefix + scrubUrl(closed ? rest.slice(0, -1) : rest) + (closed ? quote : '');
    }
    // any other attribute: only a value that is wholly a URL
    return IDENTIFIER_ATTRIBUTES.has(name) ? value : scrubWholeUrl(value);
  }
  // rrweb's attribute MUTATION carries a style change as an object (`{ background: 'url(…)' }`).
  if (name === 'style' && typeof value === 'object' && value !== null) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [property, item] of ObjectEntries(value)) {
      const next = scrubStyleItem(item);
      if (next !== item) changed = true;
      out[property] = next;
    }
    return changed ? out : value;
  }
  return value;
}

type Attributes = Record<string, unknown>;

/**
 * A `<select>` and its `<option>`s keep `value` as recorded: the choice (an input event) carries it as it is, and replay
 * selects the option that matches, so redacting one side only blanks the field.
 */
const CHOICE_NAME = /^(?:select|option)$/i;
const isChoiceName = (name: string | undefined): boolean => CHOICE_NAME.test(name ?? '');

function scrubAttributes(attributes: Attributes, choice: boolean): Attributes {
  let out: Attributes | undefined;
  for (const [name, value] of ObjectEntries(attributes)) {
    if (choice && name === 'value') continue;
    const next = scrubValue(name.toLowerCase(), value);
    if (next !== value) {
      out ??= { ...attributes };
      out[name] = next;
    }
  }
  return out ?? attributes;
}

interface SerializedNode {
  type?: number;
  tagName?: string;
  textContent?: unknown;
  isStyle?: boolean;
  attributes?: Attributes;
  childNodes?: SerializedNode[];
}

/** A node of the live DOM, as far as this pass asks. */
interface LiveNode {
  nodeName?: string;
  parentNode?: LiveNode | null;
}

/** The recorder's own mirror (`record.mirror.getNode`): the live node an event's id stands for. */
export type NodeLookup = (id: number) => LiveNode | null | undefined;

const STYLE_NAME = /^style$/i; // (HTML's `STYLE`, SVG's `style`)

const isStyleName = (name: string | undefined): boolean => STYLE_NAME.test(name ?? '');

/** `items` with `map` applied: the same array when it changed none of them. */
function mapChanged<T>(items: T[], map: (item: T) => T): T[] {
  let out: T[] | undefined;
  for (let at = 0; at < items.length; at += 1) {
    const item = items[at] as T;
    const next = map(item);
    if (next === item) continue;
    out ??= items.slice();
    out[at] = next;
  }
  return out ?? items;
}

const scrubRuleText = (value: string): string => scrubCss(value, RULE_READINGS);

/** A `url(` with a `?` somewhere after it: all that makes a text of unknown parent worth reading. */
function holdsUrlQuery(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const at = value.search(/url\(/i);
  return at !== -1 && value.includes('?', at);
}

/** `holder` with the CSS text under `key` scrubbed: the same object when there is no string there, or nothing changes. */
function scrubKey<T extends object>(holder: T, key: string, scrub = scrubCss): T {
  const value = (holder as Record<string, unknown>)[key];
  if (typeof value !== 'string') return holder;
  const next = scrub(value);
  return next === value ? holder : { ...holder, [key]: next };
}

/** As `mapChanged`, for a list the event may not have. */
function mapList(value: unknown, map: (item: object) => object): unknown {
  return ArrayIsArray(value) ? mapChanged(value as object[], map) : value;
}

/** `data` with `changes`: the same object when each of them is what is there. */
function withChanges(data: Record<string, unknown>, changes: Record<string, unknown>) {
  for (const [key, value] of ObjectEntries(changes)) {
    if (value !== data[key]) return { ...data, ...changes };
  }
  return data;
}

/** A comment keeps its place, which later changes are placed against, and none of its text. */
function emptyText<T extends object>(holder: T, key: string): T {
  return (holder as Record<string, unknown>)[key] ? { ...holder, [key]: '' } : holder;
}

/** `inStyle`: the parent is a `<style>`, so a text node here is CSS. The text of any other element is left alone. */
function scrubNode(node: SerializedNode, inStyle = false): SerializedNode {
  if (node.type === COMMENT_NODE) {
    return emptyText(node, 'textContent');
  }
  if (node.type === TEXT_NODE) {
    return inStyle || node.isStyle === true ? scrubKey(node, 'textContent', scrubRuleText) : node;
  }
  const attributes =
    node.attributes === undefined
      ? undefined
      : scrubAttributes(node.attributes, isChoiceName(node.tagName));
  let childNodes = node.childNodes;
  if (childNodes !== undefined) {
    const style = isStyleName(node.tagName);
    childNodes = mapChanged(childNodes, (child) => scrubNode(child, style));
  }
  if (attributes === node.attributes && childNodes === node.childNodes) {
    return node;
  }
  return {
    ...node,
    ...(attributes === undefined ? {} : { attributes }),
    ...(childNodes === undefined ? {} : { childNodes }),
  };
}

/** rrweb event types, incremental sources and node types that this pass reads. */
const FULL_SNAPSHOT = 2;
const INCREMENTAL_SNAPSHOT = 3;
const MUTATION = 0;
const STYLE_SHEET_RULE = 8;
const STYLE_DECLARATION = 13;
const ADOPTED_STYLE_SHEET = 15;
const TEXT_NODE = 3;
const COMMENT_NODE = 5;

function scrubMutation(data: Record<string, unknown>, getNode: NodeLookup | undefined) {
  // an added node's parent is in the mirror by the time the mutation is emitted, a `<style>` that arrives in it included
  const adds = mapList(data.adds, (item) => {
    const add = item as { node?: SerializedNode; parentId?: number };
    if (add.node === undefined) return add;
    const inStyle =
      add.node.type === TEXT_NODE && isStyleName(getNode?.(add.parentId as number)?.nodeName);
    const node = scrubNode(add.node, inStyle);
    return node === add.node ? add : { ...add, node };
  });
  const attributes = mapList(data.attributes, (item) => {
    const entry = item as { id?: number; attributes?: Attributes };
    if (entry.attributes === undefined) return entry;
    const next = scrubAttributes(
      entry.attributes,
      isChoiceName(getNode?.(entry.id as number)?.nodeName),
    );
    return next === entry.attributes ? entry : { ...entry, attributes: next };
  });
  // a changed text comes with an id only: the live node says whether it is a `<style>`'s. One already detached when the
  // event is emitted has no parent to ask, so it is read when it holds a `url(` with a query
  const texts = mapList(data.texts, (item) => {
    const change = item as { id?: number; value?: unknown };
    const live = getNode?.(change.id as number);
    if (live?.nodeName === '#comment') return emptyText(change, 'value');
    const parent = live?.parentNode;
    const css = parent ? isStyleName(parent.nodeName) : holdsUrlQuery(change.value);
    return css ? scrubKey(change, 'value', scrubRuleText) : change;
  });
  return withChanges(data, { adds, attributes, texts });
}

const scrubRule = (rule: object): object => scrubKey(rule, 'rule', scrubRuleText);

function scrubIncremental(data: Record<string, unknown>, getNode: NodeLookup | undefined) {
  switch (data.source) {
    case MUTATION:
      return scrubMutation(data, getNode);
    case STYLE_SHEET_RULE: {
      const replaced = scrubKey(
        scrubKey(data, 'replace', scrubRuleText),
        'replaceSync',
        scrubRuleText,
      );
      return withChanges(replaced, { adds: mapList(data.adds, scrubRule) });
    }
    case STYLE_DECLARATION: {
      const set = data.set;
      return typeof set === 'object' && set !== null
        ? withChanges(data, { set: scrubKey(set, 'value') })
        : data;
    }
    case ADOPTED_STYLE_SHEET: {
      const styles = mapList(data.styles, (item) => {
        const sheet = item as { rules?: unknown };
        const rules = mapList(sheet.rules, scrubRule);
        return rules === sheet.rules ? sheet : { ...sheet, rules };
      });
      return withChanges(data, { styles });
    }
    default:
      return data;
  }
}

/**
 * The event with every URL-carrying attribute run through the shared URL sanitizer and every CSS text through `scrubCss`: a
 * FullSnapshot's node tree, a Mutation's `adds[].node` trees, `attributes[].attributes` and `<style>` text changes, and the
 * stylesheet rule, style declaration and adopted stylesheet events. Any other event is returned as it is. THROWS on a shape
 * it cannot walk; the recorder drops the event then (fail closed).
 */
export function scrubEventUrls(event: eventWithTime, getNode?: NodeLookup): eventWithTime {
  const type = (event as { type: number }).type;
  const data = (event as { data?: unknown }).data as Record<string, unknown> | undefined;
  if (data === undefined || data === null) {
    return event;
  }
  if (type === FULL_SNAPSHOT) {
    const node = data.node as SerializedNode | undefined;
    if (node === undefined) return event;
    const scrubbed = scrubNode(node);
    return scrubbed === node
      ? event
      : ({ ...event, data: { ...data, node: scrubbed } } as eventWithTime);
  }
  if (type === INCREMENTAL_SNAPSHOT) {
    const next = scrubIncremental(data, getNode);
    return next === data ? event : ({ ...event, data: next } as eventWithTime);
  }
  return event;
}
