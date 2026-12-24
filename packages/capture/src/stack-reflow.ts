import {
  redactHomePath,
  SCRUB_INPUT_LIMIT,
  scrubFramePath,
  scrubStackTextBounded,
} from '@bugsee/core';
import { JSONParse, JSONStringify, MathMax } from '@bugsee/util';
import {
  endsInLineCol,
  isBlank,
  isFrameLine,
  isV8Frame,
  lineEnd,
  looksLikeStackText,
} from './stack-shaped';

// Stack text that is NOT one frame per line (#711): a stack a logger prefixed (`[ERROR] 12:00:01    at f (…)`), one flattened onto a single line
// (`Error: x at f (a.js:1:2) at g (b.js:3:4)`), or one JSON-escaped (a logged `JSON.stringify(err.stack)`: a literal `\n` where the lines break).
// The scrubber (`scrubStackTextBounded`, which holds every rule) reads one frame per line, so the text is first laid out that way (every frame head on a
// line of its own), scrubbed whole, then written back the way it came (the prefix, the blanks between frames, the escapes). No scrub rule is decided here.
//
// Conservative like the line detector: ordinary text (a sentence holding `at 10:30:45`, a URL, an `@`, a literal `\n`) gives `undefined`, so the caller
// leaves it exactly as written.
//   flattened   a line holding two or more `at <frame>` heads (each ending in `:line:col` or `:line:col)`)
//   unindented  a line that is one frame and starts at its first character (a trimmed stack): the scrubber reads frames by their indent
//   prefixed    a line whose only frame is set off from the text before it by two or more blanks, or a tab: one space is prose (`stopped at f (/a.js:1:2)`)
//   escaped     a text with no real line break whose literal `\n` breaks are the ones before an `at ` head, after a `:line:col`, or before an `fn@` frame line
// An escaped stack is the string literal that holds it (`"` JSON, `'` util.inspect), found through escaping, never from what follows it: decoded (JSON.parse
// un-doubles every backslash), scrubbed as the real stack it is, encoded with the same quote; the text around it stays as it was. A literal that cannot be told
// exactly (no open string, no close, a close that is no position, an invalid escape) fails closed: the whole text is laid out as lines and every absolute path,
// `data:` url and home directory in it is scrubbed.
// Accepted limits (pinned by tests): text after the last frame on its line (`… +3ms`); a lone frame with a single space before it; a SpiderMonkey/JSC frame
// that is flattened or prefixed (it is handled escaped); an escape in a text that also holds real line breaks; a `\\n` (escaped twice); the `\r` of an escaped `\r\n`;
// more than 8 escaped stack strings in one text (the rest is scrubbed for paths and data: urls only); a util.inspect object with real line breaks around its literals.
//
// A text just under the scrubber's bound can cross it once each frame has its indent and line break (4 characters a frame): it is then cut by the bounded scrubber,
// and comes back as one frame per line without its prefixes (fail-closed: nothing is shipped uncut).
//
// Cost: linear in the text. Every line is judged once (the anchor search resumes after the line judged), every anchor's segment is read once.

const R = 114;
const LF = 10;
/**
 * Where a `data:` location opens, as the scrubber reads one (any case): after a `(` or an `@` (the scrubber reads no `at data:` as one),
 * with the blanks, `file://` and slashes it allows between. A `data:` property, a word like `metadata:`, a bracketed `[data: x]` opens nothing. One regexp, its
 * position set before each search; the match starts at the opener (the `(` or `@`).
 */
const DATA_SCHEME = /[(@]\s*(?:file:\/\/)?\/*data:/gi;
/** Where the first data location at or after `from` opens, else -1. */
const findData = (text: string, from = 0): number => {
  DATA_SCHEME.lastIndex = from;
  return DATA_SCHEME.exec(text)?.index ?? -1;
};

const BACKSLASH = 92;
const CLOSE_PAREN = 41;
const ZERO = 48;
const NINE = 57;
/** What the scrubber reads as a frame line: a head goes on a line of its own, indented the way V8 indents it. */
const INDENT = '    ';

/** One original line, laid out for the scrubber. */
interface Cut {
  /** The text before the first frame head. It is not shown to the scrubber (a message is never scrubbed), so a frame keeps its place among a stack's lines. */
  readonly prefix: string;
  /** The blank run before each frame head, in order, written back as it was. */
  readonly gaps: readonly string[];
  readonly frames: readonly string[];
  /** The blanks that ended the line (a `\r`). */
  readonly tail: string;
}
type Chunk = string | Cut;

/** `at` moved back over the blanks before it, not below `floor`. */
const skipBlanksBack = (text: string, at: number, floor: number): number => {
  let start = at;
  while (start > floor && isBlank(text.charCodeAt(start - 1))) start--;
  return start;
};

/** The next head (an `at ` that starts the line or follows a blank: `format `, `that ` are inside a word) at or after `from` and before `to`, else -1. */
const nextHead = (text: string, from: number, lineStart: number, to: number): number => {
  for (let a = text.indexOf('at ', from); a >= 0 && a < to; a = text.indexOf('at ', a + 3)) {
    if (a === lineStart || isBlank(text.charCodeAt(a - 1))) return a;
  }
  return -1;
};

/**
 * The line `text[from, to)` (whose first `at ` is at `first`) laid out as a {@link Cut}, or `undefined` when it is left as it is. Ordinary text is
 * decided without building anything: the heads are counted and judged in place, and only a line that is a stack is sliced.
 */
const cutLine = (
  text: string,
  from: number,
  to: number,
  first: number,
  nextData: (from: number) => number,
): Cut | undefined => {
  const dataPossible = nextData(from) >= 0;
  // The head after `head`; none when a `data:` opens in between: its body (which may hold anything, ` at x:1:2)` too) is one unit with the frame, to the line's end.
  const successor = (head: number): number => {
    const next = nextHead(text, head + 3, from, to);
    if (next < 0 || !dataPossible) return next;
    const data = nextData(head);
    return data >= 0 && data < next ? -1 : next;
  };
  const lineEndAt = skipBlanksBack(text, to, from);
  let heads = 0;
  let real = 0;
  let opensData = false;
  for (let head = nextHead(text, first, from, to); head >= 0; ) {
    const next = successor(head);
    const end = skipBlanksBack(text, next >= 0 ? next : lineEndAt, head);
    // A frame ends in `:line:col` or `:line:col)`; only the first line of a `data:` frame ends in anything else, and then the text holds a `data:`.
    const last = text.charCodeAt(end - 1);
    if (
      (dataPossible || last === CLOSE_PAREN || (last >= ZERO && last <= NINE)) &&
      isV8Frame(text, head, end)
    ) {
      real++;
      // a frame that opens a `data:` body is laid out even when it is the only one (its body is scrubbed as a whole, whatever stands before it)
      if (dataPossible) {
        const data = nextData(head);
        if (data >= 0 && data < end) opensData = true;
      }
    }
    heads++;
    head = next;
  }
  if (real === 0) return undefined;
  const firstHead = nextHead(text, first, from, to);
  const prefixEnd = skipBlanksBack(text, firstHead, from);
  const lead = text.slice(prefixEnd, firstHead);
  // Flattened: two or more frames. Prefixed: one frame, text before it, set off by an indent (not a word space). Unindented: one frame that starts
  // the line (a stack a logger trimmed): the scrubber reads a frame line by its indent, so it is given one.
  const alone = prefixEnd > from ? lead.length >= 2 || lead.includes('\t') : lead === '';
  if (real < 2 && !(heads === 1 && alone) && !opensData) return undefined;
  const gaps: string[] = [];
  const frames: string[] = [];
  let floor = from;
  for (let head = firstHead; head >= 0; ) {
    const next = successor(head);
    const segmentEnd = skipBlanksBack(text, next >= 0 ? next : lineEndAt, head);
    gaps.push(text.slice(skipBlanksBack(text, head, floor), head));
    frames.push(text.slice(head, segmentEnd));
    floor = segmentEnd;
    head = next;
  }
  return { prefix: text.slice(from, prefixEnd), gaps, frames, tail: text.slice(lineEndAt, to) };
};

/** The lines of `text` as chunks (verbatim text, or a {@link Cut}), or `undefined` when no line needed it. */
const layOut = (text: string): Chunk[] | undefined => {
  let from = text.indexOf('at ');
  if (from < 0) return undefined;
  const chunks: Chunk[] = [];
  // The first `data:` at or after the positions asked about (they only move forward, line by line): found again only once passed, so the search stays linear.
  let dataAt = findData(text);
  const nextData = (at: number): number => {
    if (dataAt >= 0 && at > dataAt) dataAt = findData(text, at);
    return dataAt;
  };
  let pos = 0;
  while (from >= 0) {
    if (from > 0 && text.charCodeAt(from - 1) !== LF && !isBlank(text.charCodeAt(from - 1))) {
      from = text.indexOf('at ', from + 3);
      continue;
    }
    const start = text.lastIndexOf('\n', from) + 1;
    const end = lineEnd(text, from);
    const cut = cutLine(text, start, end, from, nextData);
    if (cut !== undefined) {
      if (start > pos) chunks.push(text.slice(pos, start - 1));
      chunks.push(cut);
      pos = end + 1;
    }
    from = text.indexOf('at ', end);
  }
  if (chunks.length === 0) return undefined;
  if (pos <= text.length) chunks.push(text.slice(pos));
  return chunks;
};

/**
 * Whether the scrubber is shown the prefix of a cut line. A message is never scrubbed, so a prefix is kept out of the lines it reads (a frame then keeps its place
 * among a stack's lines, which a `data:` body's span relies on); one holding an `@` may be a SpiderMonkey/JSC frame itself (`[app] f@https://…:1:2`) and is shown.
 */
const showsPrefix = (cut: Cut): boolean => cut.prefix.includes('@');

/** The canonical lines of a chunk: a verbatim chunk as it is; a cut as its prefix (when shown, see {@link showsPrefix}) and one indented line per frame. */
const canonical = (chunk: Chunk): string =>
  typeof chunk === 'string'
    ? chunk
    : [...(showsPrefix(chunk) ? [chunk.prefix] : []), ...chunk.frames.map((f) => INDENT + f)].join(
        '\n',
      );

/**
 * The scrubbed canonical text written back as the text came: each cut line is its prefix, then each frame behind the blanks it had. When the scrubber
 * dropped lines (a `data:` body spanning several is one redaction) the lines no longer map one to one, so the scrubbed canonical text is returned as it is.
 */
const writeBack = (chunks: readonly Chunk[], scrubbed: string): string => {
  const lines = scrubbed.split('\n');
  let expected = 0;
  for (const chunk of chunks) expected += canonical(chunk).split('\n').length;
  if (lines.length !== expected) return scrubbed;
  const out: string[] = [];
  let at = 0;
  for (const chunk of chunks) {
    if (typeof chunk === 'string') {
      const count = chunk.split('\n').length;
      for (let k = 0; k < count; k++) out.push(lines[at + k] as string);
      at += count;
      continue;
    }
    let line = showsPrefix(chunk) ? (lines[at++] as string) : chunk.prefix;
    for (let k = 0; k < chunk.frames.length; k++) {
      const frame = lines[at++] as string;
      line +=
        (chunk.gaps[k] as string) + (frame.startsWith(INDENT) ? frame.slice(INDENT.length) : frame);
    }
    out.push(line + chunk.tail);
  }
  return out.join('\n');
};

// --- escaped breaks -------------------------------------------------------------------------------------------------------------------------

/** `text[from, to)` starts, after its blanks, with `at `. */
const startsWithAt = (text: string, from: number, to: number): boolean => {
  let i = from;
  while (i < to && isBlank(text.charCodeAt(i))) i++;
  return text.startsWith('at ', i);
};

/** `text[from, to)` ends in `:line:col`, with the `)` that closes a V8 frame optionally after it. */
const endsInPosition = (text: string, from: number, to: number): boolean =>
  endsInLineCol(text, from, to) ||
  (text.charCodeAt(to - 1) === CLOSE_PAREN && endsInLineCol(text, from, to - 1));

/** Whether the quote at `at` is escaped: preceded by an odd number of backslashes. */
const isEscaped = (text: string, at: number): boolean => {
  let odd = false;
  while (text.charCodeAt(--at) === BACKSLASH) odd = !odd;
  return odd;
};

/** A string literal in a text: the indexes of its quotes, and the quote. */
interface Literal {
  readonly open: number;
  readonly close: number;
  readonly quote: string;
}

/**
 * The string literal that holds the escaped break at `brk`, or `undefined` when that is not certain. The unescaped quotes of one kind alternate open / close
 * (`"` JSON, `'` `util.inspect`), so the break is inside a string of that kind when an odd number of them lie before it, and the string ends at the next one.
 * A message can hold the other kind (`it's`, `"hi"`), so each kind with an open string is a candidate; it must close right after a position (a quote
 * inside the last frame, an apostrophe in its path, is none). Exactly one candidate is the string: with none or two the text is ambiguous.
 */
const literalAt = (text: string, brk: number): Literal | undefined => {
  const found: Literal[] = [];
  for (const quote of `"'`) {
    const quotes: number[] = [];
    for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
      if (!isEscaped(text, at)) quotes.push(at);
    }
    const before = quotes.filter((at) => at < brk).length;
    const close = quotes[before] ?? -1;
    if (before % 2 > 0 && endsInPosition(text, (quotes[before - 1] as number) + 1, close))
      found.push({ open: quotes[before - 1] as number, close, quote });
  }
  return found.length === 1 ? found[0] : undefined;
};

/** The text a literal's body stands for (`JSON.parse` un-doubles every backslash), or `undefined` for a body that is no valid literal. */
const decode = (body: string, quote: string): string | undefined => {
  try {
    return JSONParse(
      `"${
        quote === '"'
          ? body
          : // an inspect literal as JSON: `\'` is `'`, `\xNN` and `\v` are `\u…`, a raw `"` is escaped
            body.replace(/\\(x[\da-f]{2}|[\s\S])|"/gi, (m, e?: string) =>
              e === undefined
                ? '\\"'
                : e === "'"
                  ? e
                  : e === 'v'
                    ? '\\u000b'
                    : e.length > 2
                      ? `\\u00${e.slice(1)}`
                      : m,
            )
      }"`,
    );
  } catch {
    return undefined;
  }
};

/** A decoded text as a literal of the same quote again. */
const encode = (text: string, quote: string): string => {
  const json = JSONStringify(text).slice(1, -1);
  return quote === '"' ? json : json.replace(/\\"|'/g, (m) => (m === "'" ? "\\'" : '"'));
};

/**
 * A url (its scheme is the whole run of scheme characters before the `:`, anchored at the START of the run by a non-scheme character or the start of the text,
 * so a long run is scanned once, not from every position of it; no lookbehind, an old WebView does not parse one; leading digits and `+.-` of the run, which
 * cannot start a scheme, stay in front of it), or after a delimiter (a character that cannot continue a path; an escaped `\n` / `\t` / `\r` too, these regions
 * are not decoded) a `data:` url or an absolute local path (a POSIX one, a drive one with any run of separators: JSON doubles them; `\/` for a slash),
 * `:line:col` included. At the START of the text the url form is tried first (the path form's `^` would read `c://h/a;b?token=x` as a drive path that ends at the `;`); after a delimiter the path form is tried first, as it always was: a delimiter then `C://x` is a drive path.
 */
const TOKEN =
  /^([\d+.-]*)([a-z][a-z\d+.-]*:(?:\\?\/){2}[^\s"'`<>)\]}]*)|(^|\\[ntr]|[^\w.\\/~%+-])(data:[^\s"'`)]*|(?:[A-Za-z]:[\\/]+|\\?\/)[^\s"'`,;()<>[\]{}|]*)|([^a-z\d+.-])([\d+.-]*)([a-z][a-z\d+.-]*:(?:\\?\/){2}[^\s"'`<>)\]}]*)/gi;

/**
 * The first url inside a path token: what comes before its scheme run (everything up to and including its anchor, then its leading digits and `+.-`), the
 * scheme run and the `://`; the first may start the token. The first thing that ends a url segment (one URL_STOP match: a url end, `?` / `#`, or the anchor of
 * the next url), and the end of a url.
 */
const URL_FIRST = /^(|[\s\S]*?[^a-z\d+.-])([\d+.-]*)[a-z][a-z\d+.-]*:(?:\\?\/){2}/i;
const URL_STOP = /[\s"'`<>)\]}?#]|[^a-z\d+.@-][\d+.-]*[a-z][a-z\d+.-]*:(?:\\?\/){2}/gi;
const URL_END = /[\s"'`<>)\]}]/g;
/** A token that is not searched for a url: a `data:` one is redacted whole, and the frame rules keep a `file:` / `webpack:` userinfo (which the path form they were read as does not). */
const NO_URL_INSIDE = /^(?:file|webpack|data):/i;

/**
 * Where the url segment that has read its `://` at `from` ends: at the end of the url, or at the anchor of the next url if that comes before a `?` / `#`
 * (a url after one is a value of the query, read with it); an `@` is no anchor (what follows it is the host of the userinfo before it). Each segment is read once, so a text of many urls is read in one pass.
 */
const urlSegmentEnd = (text: string, from: number): number => {
  URL_STOP.lastIndex = from;
  const stop = URL_STOP.exec(text);
  if (stop === null) return text.length;
  if (stop[0] !== '?' && stop[0] !== '#') return stop.index;
  URL_END.lastIndex = stop.index;
  return URL_END.exec(text)?.index ?? text.length;
};

/** `whole` (a url or a path, `:line:col` at its end kept as written) scrubbed by the frame-path rules, as written when they leave it alone. */
const scrubWhole = (whole: string): string => {
  const at = /(?::\d+){1,2}$/.exec(whole)?.index ?? whole.length;
  // (`\\` and `\/` as JSON writes them)
  const decoded = whole.slice(0, at).replace(/\\([\\/])/g, '$1');
  const scrubbed = redactHomePath(scrubFramePath(decoded));
  return scrubbed === decoded ? whole : scrubbed + whole.slice(at);
};

/**
 * `text` with every `data:` url, url and absolute path in it scrubbed by the frame-path rules (the data redaction, the url sanitizer: userinfo and sensitive
 * query values, app root, dependency cut), and a home directory redacted: the ONE pass over text that is not decoded into frames (the fail-closed pass, what
 * lies around and past the literals), where no frame can be relied on to end where the scrubber reads it to. A token the rules leave alone stays as written.
 *
 * A path token ends at a `,` or `;` where a url goes on, so a url that starts inside one (after any character that is not a scheme character, #747; the
 * one-letter scheme `x://` is a drive too) is cut out of it and read as the url, up to the next url (or its end): the path before it is scrubbed as a path,
 * the url as a url, and only when the url rules change it (userinfo, a sensitive query value): `C://Users/bob` stays a drive path. Each segment is read
 * once, so the work stays linear. A url in the query or fragment of the path before it is a value of it: when the rules read the two as one url (and change
 * it), they are one.
 */
export const scrubTokens = (text: string): string => {
  let out = '';
  let last = 0;
  // a url segment that the rules left alone reaches to here: a url after a `?` inside it is a value of it, not read again
  let readUntil = 0;
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(text); m !== null; m = TOKEN.exec(text)) {
    const [, leadAtStart, urlAtStart, delimiter, token, anchor, leadAfter, urlAfter] = m;
    let end = m.index + m[0].length;
    let piece: string | undefined;
    const found = token === undefined || NO_URL_INSIDE.test(token) ? null : URL_FIRST.exec(token);
    if (found !== null) {
      const start = m.index + (delimiter as string).length;
      const cut = (found[1] as string).length;
      const from = cut + (found[2] as string).length;
      if (start + from >= readUntil) {
        const segmentEnd = urlSegmentEnd(text, start + found[0].length);
        const segment = text.slice(start + from, segmentEnd);
        const scrubbed = NO_URL_INSIDE.test(segment) ? segment : scrubWhole(segment);
        if (scrubbed !== segment) {
          const prefix = (token as string).slice(0, cut);
          const range = text.slice(start, segmentEnd);
          // a url in the query or fragment of what comes before it is a value of it: when the rules read the two as one url (and change it), they are one
          const one = /[?#]/.test(prefix) ? scrubWhole(range) : range;
          piece =
            delimiter +
            (one !== range
              ? one
              : scrubWhole(prefix) + (token as string).slice(cut, from) + scrubbed);
          end = segmentEnd;
        } else if (segmentEnd < end) {
          // the next url starts inside this token: read from there
          piece = delimiter + scrubWhole(text.slice(start, segmentEnd));
          end = segmentEnd;
        } else {
          readUntil = segmentEnd;
        }
      }
    }
    if (piece === undefined) {
      const whole = (urlAtStart ?? token ?? urlAfter) as string;
      piece = (delimiter ?? anchor ?? '') + (leadAtStart ?? leadAfter ?? '') + scrubWhole(whole);
    }
    out += text.slice(last, m.index) + piece;
    last = end;
    TOKEN.lastIndex = end;
  }
  return out + text.slice(last);
};

// --- entry ----------------------------------------------------------------------------------------------------------------------------------

/** `text` laid out one frame per line and scrubbed, or `undefined` when it is not stack text. */
const scrubLaidOut = (text: string): string | undefined => {
  const chunks = layOut(text);
  if (chunks !== undefined)
    return writeBack(chunks, scrubStackTextBounded(chunks.map(canonical).join('\n')));
  return looksLikeStackText(text) ? scrubStackTextBounded(text) : undefined;
};

/**
 * The index of the first literal `\n` of `text` that is a line break of a stack, or -1. Only a text with no real line break is read this way (a logged
 * `JSON.stringify` string), and a `\n` is a break only where a frame is on one side of it: the next part starts with `at `, the one before ends in
 * `:line:col`, or the next is an `fn@url` frame line. A `\\n` (the backslash itself escaped) and a path like `C:\new` are therefore left as they are.
 * One pass over the escapes, each part read twice at most.
 */
const firstStackBreak = (text: string): number => {
  if (text.indexOf('\n') >= 0) return -1;
  for (let brk = text.indexOf('\\n'); brk >= 0; brk = text.indexOf('\\n', brk + 2)) {
    const partEnd = text.indexOf('\\n', brk + 2);
    const end = partEnd < 0 ? text.length : partEnd;
    const cr = text.charCodeAt(brk - 1) === R && text.charCodeAt(brk - 2) === BACKSLASH;
    if (
      text.charCodeAt(brk - 1) !== BACKSLASH &&
      (startsWithAt(text, brk + 2, end) ||
        endsInPosition(text, 0, cr ? brk - 2 : brk) ||
        isFrameLine(text, brk + 2, end))
    )
      return brk;
  }
  return -1;
};

const UNESCAPED: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  '\\': '\\',
  '/': '/',
  '"': '"',
  "'": "'",
};

/**
 * An escaped stack is the string literal that holds it: decoded (so it is the real multi-line stack), scrubbed, encoded with the same quote, the text around
 * it left as it was; what follows it is read the same way, up to `budget` more literals (each read scans the rest of the text) and then as paths only. A literal
 * that cannot be told exactly fails closed: the whole text is laid out as lines and its every absolute path scrubbed.
 */
const scrubEscaped = (text: string, budget: number): string => {
  const brk = firstStackBreak(text);
  if (brk < 0) return scrubTokens(scrubLaidOut(text) ?? text);
  const literal = literalAt(text, brk);
  const body = literal && text.slice(literal.open + 1, literal.close);
  const decoded = literal && decode(body as string, literal.quote);
  if (literal && decoded !== undefined) {
    const stack = scrubLaidOut(decoded) ?? scrubStackTextBounded(decoded);
    const after = text.slice(literal.close + 1);
    const before = text.slice(0, literal.open);
    return (
      scrubTokens(scrubLaidOut(before) ?? before) +
      literal.quote +
      (stack === decoded ? body : encode(stack, literal.quote)) +
      literal.quote +
      (budget > 0 ? scrubEscaped(after, budget - 1) : scrubTokens(after))
    );
  }
  // Every JSON escape is decoded (`\\\\`, `\/`, `\t`, `\uXXXX` would hide a path, a url or an indent from the scrubbers); an unknown one stays as it is.
  const lines = text.replace(/\\(u[\da-f]{4}|[\s\S])/gi, (m, e: string) =>
    e.length > 1 ? String.fromCharCode(Number.parseInt(e.slice(1), 16)) : (UNESCAPED[e] ?? m),
  );
  const laid = scrubLaidOut(lines);
  const scrubbed = laid ?? scrubStackTextBounded(lines);
  // No line looks like a frame (`at <name>` and a paren or a slash) and the scrubber changed nothing: ordinary text that merely had a `:digits` before an escaped `\n`.
  if (laid === undefined && scrubbed === lines && !/^[ \t]*at [^\d\s][^\n]*[(/\\]/m.test(lines))
    return text;
  return scrubTokens(scrubbed).replace(/\n/g, '\\n');
};

/**
 * `text` scrubbed with the crash path's own bounded scrubber when it is stack text in ANY layout (one frame per line, prefixed lines, flattened onto one
 * line, JSON-escaped), written back in the layout it came in; `undefined` for any other text (which the caller leaves exactly as written).
 */
export function scrubStackLikeText(text: string): string | undefined {
  if (firstStackBreak(text) < 0) return scrubLaidOut(text);
  const out = scrubEscaped(text, 8);
  // Text the scrubber left as it was is no stack: nothing to change.
  return out === text ? undefined : out;
}

/**
 * The last index in `head` where a frame can start: a line break, a ` at `, or an escaped `\n` that has a frame beside it (the `\n` of a path like `C:\net` is
 * none, and cutting there would leave half a frame). -1 when there is none.
 */
const lastFrameStart = (head: string, end = head.length): number => {
  const start = MathMax(head.lastIndexOf('\n', end - 1), head.lastIndexOf(' at ', end - 4));
  for (
    let at = head.lastIndexOf('\\n', end - 2);
    at > start;
    at = at > 0 ? head.lastIndexOf('\\n', at - 1) : -1
  ) {
    if (
      head.charCodeAt(at - 1) !== BACKSLASH &&
      (startsWithAt(head, at + 2, end) || endsInPosition(head, 0, at))
    ) {
      return at;
    }
  }
  return start;
};

/**
 * {@link scrubStackLikeText} for a text longer than the scrubber's bound `limit` (default {@link SCRUB_INPUT_LIMIT}): only the first `limit` characters are read,
 * fail-closed the way the bounded scrubber is. The text is cut at the first `data:` (the bounded scrubber drops everything from a `data:` opener: a body's own
 * structure is unknowable), then back to the last place a frame can start ({@link lastFrameStart}), so the unit the bound cuts (a frame whose location is cut
 * inside a `user:password`, or short of its closing `)`) is dropped with all that follows. What is left is scrubbed in any layout, else by the bounded scrubber.
 * `undefined` only when the head holds no place a frame can start (the caller then takes the bounded scrubber as it did before).
 */
export function scrubStackLikeTextOverBound(
  text: string,
  limit = SCRUB_INPUT_LIMIT,
): string | undefined {
  let head = text.slice(0, limit);
  const data = findData(head);
  if (data >= 0) head = head.slice(0, data);
  let boundary = lastFrameStart(head);
  // A ` at ` inside a path (`look at files/a.js`) is no frame start: when the frame before it is left open, what is kept would end inside that frame, so the cut
  // goes back to it (repeating while the one before is open too). The line breaks are searched once, the ` at `s each from where the last one was found: linear.
  if (boundary > 0 && head.startsWith(' at ', boundary)) {
    const line = MathMax(
      head.lastIndexOf('\n', boundary - 1),
      head.lastIndexOf('\\n', boundary - 2),
    );
    for (;;) {
      const previous = head.lastIndexOf(' at ', boundary - 4);
      // `lastIndexOf` clamps a negative position to 0: a head that starts with ` at ` would find itself again and again, so it must lie before the cut
      if (previous >= boundary || previous <= line) break;
      const end = skipBlanksBack(head, boundary, 0);
      // closed: ends in a position, and no `(` was left open (its location may go on past the cut)
      if (
        endsInPosition(head, 0, end) &&
        (head.charCodeAt(end - 1) === CLOSE_PAREN || !head.slice(previous, boundary).includes('('))
      )
        break;
      boundary = previous;
    }
  }
  if (boundary <= 0) return undefined;
  const kept = head.slice(0, boundary);
  // Never the whole text again: a layout nothing here reads (one frame, a prefixed one) would then ship the cut frame's `user:password` or a `data:` body.
  return scrubStackLikeText(kept) ?? scrubStackTextBounded(kept);
}
