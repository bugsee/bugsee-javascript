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
// `image-set("...")` quoted strings are scrubbed like `url()`.
//
// NOT COVERED: CSS rule text of stylesheets (`StyleSheetRule` / `AdoptedStyleSheet` events), text nodes, `<style>`
// contents (a `url()` in them), `srcdoc` documents, `data:` and `blob:` values (kept: inline images are what the replay shows, and neither
// carries a query key), and URLs in `data-*` attributes other than the listed ones.
import { sanitizeUrl } from '@bugsee/protocol';
import type { eventWithTime } from '@bugsee/rrweb';
import {
  ArrayIsArray,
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
/** The start of a `<meta http-equiv=refresh content="5; url=...">` value: the delay, a separator, an optional `url=`. */
/** A `content` that is ONE absolute / protocol-relative / root-relative URL (`og:image`, `twitter:image`, `og:url`). */
const URL_SHAPED_CONTENT = /^\s*(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|\/)\S*\s*$/;
const REFRESH_PREFIX = /^\s*\d+(?:\.\d*)?\s*[;,]\s*(?:url\s*=\s*)?['"]?/i;

/** What an over-long body that may carry a secret is replaced with (the scan is bounded; it fails CLOSED, never open). */
/**
 * A pattern for a CSS function NAME in which any letter may be written as a CSS escape (`u\72l(` is `url(`: a hex escape of 1-6 digits
 * plus one optional blank, or a backslash before a non-hex letter). Case-insensitive; `(` is part of the match.
 */
function escapedOpener(letters: readonly string[]): RegExp {
  const letter = (char: string): string => {
    if (!/[a-z]/i.test(char)) return `\\\\?${char === '-' ? '\\-' : char}`;
    const hex = `\\\\0{0,4}(?:${char.toLowerCase().charCodeAt(0).toString(16)}|${char.toUpperCase().charCodeAt(0).toString(16)})[ \\t\\n\\r\\f]?`;
    return /[a-f]/i.test(char) ? `(?:${char}|${hex})` : `(?:${char}|\\\\${char}|${hex})`;
  };
  return new RegExp(`${letters.map(letter).join('')}\\(`, 'gi');
}
const URL_OPENER = escapedOpener(['u', 'r', 'l']);
const IMAGE_SET_OPENER = escapedOpener(['i', 'm', 'a', 'g', 'e', '-', 's', 'e', 't']);
const OVERSIZE_REPLACEMENT = '%3Credacted%3E';
const DATA_OR_BLOB = /^\s*['"]?\s*(?:data|blob):/i;
/** The longest `url(...)` body read. A longer one is replaced, not read, when it may carry a secret (and kept if `data:`/`blob:`). */
const MAX_CSS_URL_CHARS = 8192;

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

/** {@link scrubUrl} for a URL inside CSS: a secret hidden behind CSS escapes (`?\6b ey=S`) is found by reading the decoded text. */
function scrubCssUrl(body: string): string {
  const scrubbed = scrubUrl(body);
  if (!scrubbed.includes('\\')) return scrubbed;
  const decoded = decodeCssEscapes(scrubbed);
  return scrubUrl(decoded) === decoded ? scrubbed : OVERSIZE_REPLACEMENT;
}

function scrubUrl(value: string): string {
  if (/^\s*(?:data|blob):/i.test(value)) {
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
 * (`url(/img/a(1).png?key=S)`, invalid CSS but a real secret carrier) ends at the `)` that balances the opener, found from a
 * parenthesis table built in one pass; an unbalanced one keeps the first-`)` end.
 */
function scrubCssUrls(value: string): string {
  // case-insensitive WITHOUT lower-casing the text (some characters change length), one forward pass
  const open = URL_OPENER;
  open.lastIndex = 0;
  let openLength = 4;
  const find = (position: number): number => {
    open.lastIndex = position;
    const match = open.exec(value);
    openLength = match?.[0].length ?? 4;
    return match?.index ?? -1;
  };
  let from = find(0);
  if (from < 0) {
    return value;
  }
  let out = '';
  let copied = 0;
  let nextClose = -2; // -2: not looked up yet, -1: there is none
  /** The next UNESCAPED `)` at or after `position`, looked up once per `)` (the answer is cached until the scan passes it). */
  const closeParen = (position: number): number => {
    if (nextClose !== -1 && nextClose < position) {
      nextClose = value.indexOf(')', position);
      while (nextClose !== -1 && isEscaped(value, nextClose)) {
        nextClose = value.indexOf(')', nextClose + 1);
      }
    }
    return nextClose;
  };
  let parenMatches: Int32Array | undefined; // built once, on the first unquoted body
  while (from >= 0) {
    const bodyStart = from + openLength;
    let first = bodyStart;
    while (first < value.length && /\s/.test(value[first] as string)) first += 1;
    const quoteChar = value[first];
    if (quoteChar === '"' || quoteChar === "'") {
      // QUOTED: the body ends at the matching unescaped quote, so a `)` inside it (`photo%20(1).jpg`) is not the end
      const span = quotedSpan(value, first, quoteChar);
      if (span !== undefined) {
        const body = value.slice(first + 1, span.end);
        const scrubbed = scrubCssUrl(body);
        if (scrubbed !== body) {
          out += `${value.slice(copied, first + 1)}${scrubbed}`;
          copied = span.end;
        }
        from = find(span.paren);
        continue;
      }
      // a quoted body that is over-long or never closed: read to its closing quote (or the end), never to the first `)` inside it
      const end = closingQuote(value, first);
      const bodyEnd = end < 0 ? value.length : end;
      const body = value.slice(first + 1, bodyEnd);
      const next = scrubQuotedBody(body);
      if (next !== body) {
        out += `${value.slice(copied, first + 1)}${next}`;
        copied = bodyEnd;
      }
      from = find(bodyEnd);
      continue;
    }
    let close = closeParen(bodyStart);
    if (
      close !== -1 &&
      value.slice(bodyStart, close).includes('(') &&
      !DATA_OR_BLOB.test(value.slice(bodyStart, bodyStart + 64))
    ) {
      // `url(/img/a(1).png?key=S)`: not a valid unquoted url, but its text is still a URL-shaped value carrying a secret. Read
      // to the `)` that BALANCES this `url(`; with none (an unbalanced `(`, or a quote or comment that swallowed it) the rest of the text is
      // the body, as for an unclosed url( (fail closed). An inline `data:` / `blob:` image keeps its first-`)` end, so a url() after it is still visited.
      parenMatches ??= matchParens(value);
      const balanced = parenMatches[bodyStart - 1] as number;
      close = balanced === -1 ? value.length : balanced;
    }
    if (close === -1) {
      // no `)` anywhere after this point; an unclosed `url(` at the end of the text is still a request (CSS Syntax), so
      // the rest of the text is its body (the length bound below applies)
      close = value.length;
    }
    if (close - bodyStart <= MAX_CSS_URL_CHARS) {
      const raw = value.slice(bodyStart, close);
      const trimmed = raw.trim();
      const lead = raw.slice(0, raw.indexOf(trimmed === '' ? raw : trimmed));
      const trail = raw.slice(lead.length + trimmed.length);
      // an UNQUOTED body (a quoted one was read above, to its closing quote)
      const scrubbed = scrubCssUrl(trimmed);
      if (scrubbed !== trimmed) {
        out += `${value.slice(copied, bodyStart)}${lead}${scrubbed}${trail}`;
        copied = close;
      }
      from = find(close);
    } else {
      // over the bound: not read, so not trusted: replaced whole (a `data:` / `blob:` body is an inline image and is kept)
      if (DATA_OR_BLOB.test(value.slice(bodyStart, bodyStart + 64))) {
        from = find(bodyStart);
      } else {
        out += `${value.slice(copied, bodyStart)}${OVERSIZE_REPLACEMENT}`;
        copied = close;
        from = find(close);
      }
    }
  }
  return copied === 0 ? value : out + value.slice(copied);
}

/**
 * For every `(` of `value` that is code (not escaped, not inside a string or a comment), the index of its balancing `)`, or -1
 * (and -1 at every other index). One forward pass with a stack, so the answer for any `url(` is a lookup, never a rescan. A
 * string ends at its quote or an unescaped newline (CSS: a bad string), a comment at its `*` + `/`; an unterminated comment ends
 * the pass (what follows is not code, and an opener inside it stays unmatched, which the caller reads as "scrub the rest").
 */
function matchParens(value: string): Int32Array {
  const matches = new Int32Array(value.length).fill(-1);
  const open: number[] = [];
  for (let at = 0; at < value.length; at += 1) {
    const char = value[at];
    if (char === '\\') {
      at += 1;
    } else if (char === '(') {
      open.push(at);
    } else if (char === ')') {
      const start = open.pop();
      if (start !== undefined) matches[start] = at;
    } else if (char === '"' || char === "'") {
      at = stringEnd(value, at);
    } else if (char === '/' && value[at + 1] === '*') {
      const end = value.indexOf('*/', at + 2);
      if (end < 0) break;
      at = end + 1;
    }
  }
  return matches;
}

/** Where the string opened at `open` ends: its closing quote, or the newline that ends a bad string, or the end of the text. */
function stringEnd(value: string, open: number): number {
  const quote = value[open];
  for (let at = open + 1; at < value.length; at += 1) {
    const char = value[at];
    if (char === '\\') at += 1;
    else if (char === quote) return at;
    else if (char === '\n' || char === '\r' || char === '\f') return at;
  }
  return value.length;
}

/** A CSS text with every `url(...)` and every quoted string of an `image-set(...)` scrubbed. */
function scrubCss(value: string): string {
  return scrubImageSets(scrubCssUrls(value));
}

/**
 * `image-set("/p?key=S" 1x, "/q?key=S" 2x)` (and `-webkit-image-set`) takes bare quoted strings, not only `url()`. One
 * forward pass: from each `image-set(` the strings up to its matching `)` are scrubbed, bounded by `MAX_CSS_URL_CHARS`
 * characters, and the search for the next opener resumes where this scan stopped (nothing is read twice).
 */
function scrubImageSets(value: string): string {
  const open = IMAGE_SET_OPENER;
  open.lastIndex = 0;
  let out = '';
  let copied = 0;
  for (let match = open.exec(value); match !== null; match = open.exec(value)) {
    let depth = 0;
    let at = open.lastIndex;
    while (at < value.length) {
      const char = value[at] as string;
      if (char === '"' || char === "'") {
        const end = closingQuote(value, at);
        const bodyEnd = end < 0 ? value.length : end; // unclosed: a string token at the end of the text is still a request
        const body = value.slice(at + 1, bodyEnd);
        // over the bound: not read, so not trusted (replaced whole; a `data:` / `blob:` image is kept)
        const next = scrubQuotedBody(body);
        if (next !== body) {
          out += `${value.slice(copied, at + 1)}${next}`;
          copied = bodyEnd;
        }
        at = bodyEnd;
        if (end < 0) break;
      } else if (char === '/' && value[at + 1] === '*') {
        // a comment is not CSS: its quotes pair with nothing
        const endComment = value.indexOf('*/', at + 2);
        if (endComment < 0) break;
        at = endComment + 1;
      } else if (char === '(') {
        depth += 1;
      } else if (char === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
      at += 1;
    }
    open.lastIndex = at;
  }
  return copied === 0 ? value : out + value.slice(copied);
}

/** The text of one quoted CSS string body, scrubbed: over-long is replaced whole (a `data:` / `blob:` image is kept). */
function scrubQuotedBody(body: string): string {
  if (body.length <= MAX_CSS_URL_CHARS) return scrubCssUrl(body);
  return DATA_OR_BLOB.test(body.slice(0, 64)) ? body : OVERSIZE_REPLACEMENT;
}

/** The index of the unescaped `quote` that closes the string opened at `open`, or -1 when there is none. */
function closingQuote(value: string, open: number): number {
  const quote = value[open];
  for (let at = open + 1; at < value.length; at += 1) {
    if (value[at] === '\\') at += 1;
    else if (value[at] === quote) return at;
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
      at += 1;
    } else if (char === quote) {
      end = at;
      break;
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

function scrubValue(name: string, value: unknown): unknown {
  if (typeof value === 'string') {
    // `ping` is a space-separated LIST of URLs: each on its own (each `?` would spend one of the two nested-URL levels)
    if (name === 'ping') return value.replace(/[^\t\n\f\r ]+/g, (url) => scrubUrl(url));
    if (URL_ATTRIBUTES.has(name)) return scrubUrl(value);
    if (SRCSET_ATTRIBUTES.has(name)) return scrubSrcset(value);
    if (CSS_ATTRIBUTES.has(name)) return scrubCss(value);
    if (name === 'content') {
      const prefix = REFRESH_PREFIX.exec(value)?.[0];
      if (prefix === undefined) {
        if (!URL_SHAPED_CONTENT.test(value)) return value;
        const lead = value.length - value.trimStart().length;
        const trail = value.length - value.trimEnd().length;
        return (
          value.slice(0, lead) +
          scrubUrl(value.slice(lead, value.length - trail)) +
          value.slice(value.length - trail)
        );
      }
      // the matching closing quote of `url="..."` is not part of the URL (it would be swallowed by the last value)
      const quote = prefix.endsWith('"') || prefix.endsWith("'") ? (prefix.at(-1) as string) : '';
      const rest = value.slice(prefix.length);
      const closed = quote !== '' && rest.endsWith(quote);
      return prefix + scrubUrl(closed ? rest.slice(0, -1) : rest) + (closed ? quote : '');
    }
    return value;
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

function scrubAttributes(attributes: Attributes): Attributes {
  let out: Attributes | undefined;
  for (const [name, value] of ObjectEntries(attributes)) {
    const next = scrubValue(name.toLowerCase(), value);
    if (next !== value) {
      out ??= { ...attributes };
      out[name] = next;
    }
  }
  return out ?? attributes;
}

interface SerializedNode {
  attributes?: Attributes;
  childNodes?: SerializedNode[];
}

function scrubNode(node: SerializedNode): SerializedNode {
  const attributes = node.attributes === undefined ? undefined : scrubAttributes(node.attributes);
  let childNodes = node.childNodes;
  if (childNodes !== undefined) {
    let changed = false;
    const next = childNodes.map((child) => {
      const scrubbed = scrubNode(child);
      if (scrubbed !== child) changed = true;
      return scrubbed;
    });
    childNodes = changed ? next : childNodes;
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

/** rrweb event types and the incremental source that this pass reads. */
const FULL_SNAPSHOT = 2;
const INCREMENTAL_SNAPSHOT = 3;
const MUTATION = 0;

/**
 * The event with every URL-carrying attribute run through the shared URL sanitizer: a FullSnapshot's node tree, and a
 * Mutation's `adds[].node` trees and `attributes[].attributes`. Any other event is returned as it is. THROWS on a shape it
 * cannot walk; the recorder drops the event then (fail closed).
 */
export function scrubEventUrls(event: eventWithTime): eventWithTime {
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
  if (type === INCREMENTAL_SNAPSHOT && data.source === MUTATION) {
    let changed = false;
    const adds = ArrayIsArray(data.adds)
      ? (data.adds as Array<{ node?: SerializedNode }>).map((add) => {
          if (add.node === undefined) return add;
          const node = scrubNode(add.node);
          if (node === add.node) return add;
          changed = true;
          return { ...add, node };
        })
      : data.adds;
    const attributes = ArrayIsArray(data.attributes)
      ? (data.attributes as Array<{ attributes?: Attributes }>).map((entry) => {
          if (entry.attributes === undefined) return entry;
          const next = scrubAttributes(entry.attributes);
          if (next === entry.attributes) return entry;
          changed = true;
          return { ...entry, attributes: next };
        })
      : data.attributes;
    return changed ? ({ ...event, data: { ...data, adds, attributes } } as eventWithTime) : event;
  }
  return event;
}
