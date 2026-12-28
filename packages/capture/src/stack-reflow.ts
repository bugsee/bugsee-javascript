import {
  redactFileUrlPassword,
  redactHomePath,
  SCRUB_INPUT_LIMIT,
  sanitizeQueryTail,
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
  return text.slice(i, i + 3) === 'at ';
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

/** The two slashes of a url's `://` (`\/` as JSON writes one). */
const SLASHES = String.raw`(?:\\?\/){2}`;
/**
 * The userinfo of a url, up to its LAST `@` (as the WHATWG parser reads it): any character a host cannot hold and a url cannot end at, a `)` / `]` / `}` too (a
 * password may hold one, #756), up to the first `/` / `?` / `#` / blank / quote. A `)` that closes a frame, `(https://h/a.js:1:2)`, comes after a `/`, so no `@`
 * can follow it here. It cannot cross a `/` (so cannot cross the `://` of a later url): each scan is its own stretch of text, linear.
 */
const USERINFO_SRC = String.raw`[^\s"'\x60<>/?#]*@`;
/** A bracketed host (an IPv6 address, `[::1]`, `[fe80::1%25eth0]`): its `]` is no url end. Bounded by the `]`, a `/`, `?`, `#`, blank or quote. */
const IPV6_SRC = String.raw`\[[^\s"'\x60<>/?#\]]*\]`;
/**
 * The slashes after a url's `://` the WHATWG parser skips for a special scheme (`http:///u:pw@h/` is `http://u:pw@h/`). Read for every scheme: a password in what is
 * a path for a generic one is redacted too (over-redaction of a path segment that holds an `@`, never a leak).
 */
const EXTRA_SLASHES_SRC = String.raw`(?:\\?\/)*`;
/** What a url may start with after its `://`: extra slashes, a userinfo, a bracketed host. */
const AUTHORITY_SRC = `${EXTRA_SLASHES_SRC}(?:${USERINFO_SRC})?(?:${IPV6_SRC})?`;
/**
 * A url's scheme run, anchored at its start the way the url rules do: leading digits and `+.-` (which cannot start a scheme) stay in front of it, then `scheme://`
 * (`\/` as JSON writes one).
 */
const SCHEME_SRC = String.raw`[\d+.-]*[a-z][a-z\d+.-]*:${SLASHES}`;
/**
 * What a url holds after its authority: everything up to a blank, a quote, a `<` / `>` or a closing bracket, except that the authority of a url written inside it
 * (`?r=x://u:p)w@h/`, `//u:p)w@[::1]/`, `//[::1]/`: after any `//`; one with NO authority, `///`, is none, or its `//` would hide the userinfo behind it) is part of it, so the nested password is read too, at every depth.
 */
const URL_TAIL_SRC = String.raw`(?:${SLASHES}(?:${USERINFO_SRC}(?:${IPV6_SRC})?|${IPV6_SRC})|[^\s"'\x60<>)\]}])*`;
/** What follows the slashes of a url's `://`: its authority, then its {@link URL_TAIL_SRC}. */
const URL_REST = String.raw`${AUTHORITY_SRC}${URL_TAIL_SRC}`;
/** What may stand before a path token: the start of the text, an escaped `\n` / `\t` / `\r` (these regions are not decoded), or a character that cannot continue a path. */
const DELIMITER_SRC = String.raw`(^|\\[ntr]|[^\w.\\/~%+-])`;
/** A `data:` url, to a blank, a quote, a backtick or a `)` (but not one inside the userinfo of a url written in the body, `//u:p)w@`): its body is unknowable. */
const DATA_SRC = String.raw`data:(?:${SLASHES}${USERINFO_SRC}|[^\s"'\x60)])*`;
/** An absolute local path's start: a POSIX one, a drive one with any run of separators (JSON doubles them), `\/` for a slash. */
const PATH_START_SRC = String.raw`(?:[A-Za-z]:[\\/]+|\\?\/)`;
/** An absolute local path, to a blank, a quote or a bracket, a `,` or a `;`, except that the userinfo of a url written in it (`/x/file://a,b@h`: the name may hold any of them) is part of it. */
const PATH_SRC = String.raw`${PATH_START_SRC}(?::${SLASHES}${USERINFO_SRC}|[^\s"'\x60,;()<>[\]{}|])*`;
/** The same, inside a url: it also ends at an `@`, a `?`, a `#`, a `&` or a `=` (a `://` there may be the scheme of a url, whose authority, query and fragment are no part of any path: a home path after one starts a path of its own). */
const PATH_IN_URL_SRC = String.raw`${PATH_START_SRC}[^\s"'\x60,;()<>[\]{}|@?#&=]*`;
const AUTHORITY = new RegExp(AUTHORITY_SRC, 'y');
const URL_TAIL = new RegExp(URL_TAIL_SRC, 'y');

/**
 * A url (its scheme is the whole run of scheme characters before the `:`, anchored at the START of the run by a non-scheme character or the start of the text,
 * so a long run is scanned once, not from every position of it; no lookbehind, an old WebView does not parse one; leading digits and `+.-` of the run, which
 * cannot start a scheme, stay in front of it), or after a delimiter (a character that cannot continue a path; an escaped `\n` / `\t` / `\r` too, these regions
 * are not decoded) a `data:` url or an absolute local path (a POSIX one, a drive one with any run of separators: JSON doubles them; `\/` for a slash),
 * `:line:col` included. At the START of the text the url form is tried first (the path form's `^` would read `c://h/a;b?token=x` as a drive path that ends at the `;`); after a delimiter the path form is tried first, as it always was: a delimiter then `C://x` is a drive path.
 */
const TOKEN = new RegExp(
  String.raw`^([\d+.-]*)([a-z][a-z\d+.-]*:${SLASHES}${URL_REST})|${DELIMITER_SRC}(${DATA_SRC}|${PATH_SRC})|([^a-z\d+.-])([\d+.-]*)([a-z][a-z\d+.-]*:${SLASHES}${URL_REST})`,
  'gi',
);
/** A home path inside a url: after a delimiter. */
const EMBEDDED_PATH = new RegExp(`${DELIMITER_SRC}(${PATH_IN_URL_SRC})`, 'gi');
/** A drive path written with a backslash, after anything (`[aC:\\Users\\bob\\a.js]`: no url holds a `:\\`, so a word character before the drive is no reason to keep the user name). Read after {@link EMBEDDED_PATH}, which owns the escaped breaks (`error:\\n/Users/bob`). */
const BARE_DRIVE = /[A-Za-z]:\\+[^\s"'\x60,;()<>[\]{}|@?#&=]*/g;
/** The scheme of a url written inside a path token (anchored by a non-scheme character). */
const URL_IN_TOKEN = /[^a-z\d+.-][a-z][a-z\d+.-]*:\/\//gi;
/** Where a `data:` url may open for the first pass: after a {@link DELIMITER_SRC} or right after a `/` or a `\\` (a drive path) that is not followed by a `data://` (a path segment `/x/data:text/plain,body`: its body is as unknowable as a top-level one; over-redacts a url path segment that starts with `data:`; a `data://` after a `/` is read as the url it is, with its authority). */
const DATA_DELIMITER_SRC = String.raw`(^|\\[ntr]|[^\w.\\/~%+-]|[\\/](?=data:(?!${SLASHES})))`;
const DATA_URL = new RegExp(`${DATA_DELIMITER_SRC}(${DATA_SRC})`, 'gi');
const NESTED_URL = new RegExp(
  String.raw`([^a-z\d+.-])([\d+.-]*)([a-z][a-z\d+.-]*:${SLASHES})`,
  'gi',
);
const NESTED_SCHEME_START = new RegExp(String.raw`(^|[^a-z\d+.-])(${SCHEME_SRC})`, 'gi');
const USERINFO = new RegExp(USERINFO_SRC, 'y');
const EXTRA_SLASHES = new RegExp(EXTRA_SLASHES_SRC, 'y');
/**
 * The extra slashes of a url that holds a userinfo right after them (`http:///u:pw@h/`): the sanitizer reads no userinfo behind them, the parser of a special scheme does. Every
 * scheme but `file:` / `webpack:` (which the frame rules and the pre-pass read on their own; a `data:` url is gone by now), so a password is no path text for any of them.
 */
const SPECIAL_EXTRA_SLASHES = new RegExp(
  String.raw`^(?!(?:file|webpack):)([a-z][a-z\d+.-]*:\/\/)\/+(?=${USERINFO_SRC})`,
  'i',
);
const URL_HEAD = /^[a-z][a-z\d+.-]*:\/\//i;

/**
 * A path token inside a url with its home directory redacted. The token may start with the slashes of an empty authority and a drive letter (`x:///home/bob/x`, a
 * nested `scheme:///path`): the home path is the single-slash path at the end of that run.
 */
const redactHomeInPiece = (token: string): string => {
  const home = redactHomePath(token);
  if (home !== token) return home;
  const run = /^(?:[A-Za-z]:)?\/{2,}/.exec(token)?.[0].length ?? 0;
  return run === 0 ? token : token.slice(0, run - 1) + redactHomePath(token.slice(run - 1));
};

/** A path token inside a url, with the url written inside it (`/x://C:/Users/bob/a.js`) cut out: each stretch between two `scheme://` is read on its own. One scan. */
const redactHomeInUrl = (token: string): string => {
  // A home directory goes first (`/Users/bob://x`: the user name is no scheme).
  const path = redactHomePath(token);
  let out = '';
  let last = 0;
  URL_IN_TOKEN.lastIndex = 0;
  for (let m = URL_IN_TOKEN.exec(path); m !== null; m = URL_IN_TOKEN.exec(path)) {
    const end = m.index + m[0].length;
    out += redactHomeInPiece(path.slice(last, m.index + 1)) + path.slice(m.index + 1, end);
    last = end;
    URL_IN_TOKEN.lastIndex = end - 1;
  }
  return out + redactHomeInPiece(path.slice(last));
};

/**
 * A url with the home paths inside it redacted: what the url sanitizer reads as a query value, a userinfo or a host, the path rules read
 * as an absolute path after a delimiter (`@`, `=`, `&`, `,`, `;`, …). A url is one token for the url rules, so without this a path that follows the
 * authority of a url (`x://,a@/Users/bob/app`: the userinfo no longer ends at a `,`, once rewritten) or a `,` in its query would ship as the
 * url's own text
 * (the password of a url written inside it is {@link redactNestedUserinfo}'s). The `scheme://` is left out (its slashes are no path).
 */
const redactEmbedded = (url: string): string => {
  const head = URL_HEAD.exec(url)?.[0].length ?? 0;
  return (
    url.slice(0, head) +
    url
      .slice(head)
      .replace(EMBEDDED_PATH, (_all, lead: string, token: string) => lead + redactHomeInUrl(token))
      .replace(BARE_DRIVE, redactHomeInUrl)
  );
};

/**
 * `url` with the password of every url written inside it redacted (the sanitizer reads the userinfo of a url, the name stays and the password goes), BEFORE the
 * url is sanitized: a value the sanitizer takes for a nested address is re-encoded whole, and a password in it is then no `@` any rule can read.
 */
const redactNestedUserinfo = (url: string): string => {
  const head = URL_HEAD.exec(url)?.[0].length ?? 0;
  const rest = url.slice(head);
  let out = '';
  let last = 0;
  NESTED_SCHEME_START.lastIndex = 0;
  for (let m = NESTED_SCHEME_START.exec(rest); m !== null; m = NESTED_SCHEME_START.exec(rest)) {
    const at = m.index + m[0].length;
    EXTRA_SLASHES.lastIndex = at;
    EXTRA_SLASHES.test(rest);
    const from = EXTRA_SLASHES.lastIndex;
    USERINFO.lastIndex = from;
    // The last character of what was read is also the anchor of a url right after it (the `/` of `ex://x://u:pw@h`, the `@` of `x://a@x://u:pw@h`).
    NESTED_SCHEME_START.lastIndex = at - 1;
    if (!USERINFO.test(rest)) continue;
    const end = USERINFO.lastIndex;
    // (the sanitizer reads the userinfo of a url: the name stays, the password goes)
    out += rest.slice(last, from) + scrubFramePath(`x://${rest.slice(from, end)}h`).slice(4, -1);
    last = end;
    NESTED_SCHEME_START.lastIndex = end - 1;
  }
  return url.slice(0, head) + out + rest.slice(last);
};

/**
 * `url` with every url written inside it (a url anchored by any character that is no part of a scheme: after a `,` / `;` / `&` / `(` / `=` / `/`, an escaped `\n`, …)
 * sanitized as a url of its own, up to the next such url: `https://b/x?code=c` after `?a=1;` is the KEY of a pair for the sanitizer, and its query secret the key's value.
 * Additive (the whole url went through the sanitizer before). The anchor and the leading digits of a scheme run stay with the text before it (a scheme cannot start with
 * them). Pieces are disjoint, one scan. A `file:` / `webpack:` / `data:` one is left (the frame rules would strip its scheme).
 */
const sanitizeNestedUrls = (url: string): string => {
  const gaps: number[] = [];
  const starts: number[] = [];
  for (let m = NESTED_URL.exec(url); m !== null; m = NESTED_URL.exec(url)) {
    gaps.push(m.index);
    starts.push(m.index + (m[1] as string).length + (m[2] as string).length);
  }
  let out = url.slice(0, gaps[0]);
  for (let i = 0; i < gaps.length; i++) {
    const piece = url.slice(starts[i], gaps[i + 1]);
    out +=
      url.slice(gaps[i], starts[i]) + (PATH_SCHEME.test(piece) ? piece : scrubFramePath(piece));
  }
  return out;
};

/** A url scrubbed by the frame rules, with what they leave inside it redacted: the password and the query of a nested url, a home path. */
const scrubUrl = (decoded: string): string =>
  redactEmbedded(
    sanitizeNestedUrls(
      scrubFramePath(
        redactEmbedded(redactNestedUserinfo(decoded.replace(SPECIAL_EXTRA_SLASHES, '$1'))),
      ),
    ),
  );

/**
 * A `file:` / `webpack:` url with its secrets redacted and its scheme KEPT (the frame rules strip it, and the path pass, which reads a path token up to a `,` or a `;`, strips
 * it only when the url is the token's own start): the password of its userinfo and of every url written inside it, and the query tail (sanitized as the frame rules do, nested urls
 * in it too). What is not a secret is left as it is, so a url without one is not written.
 */
const redactFileUrlSecrets = (decoded: string): string => {
  // The home paths in the query go first: the sanitizer keeps a value that is a url re-encoded, and a path is then no path token (the path of the file itself is the path pass's).
  // The password of a url written in the query goes before them (`?r=/Users/bob:https://u:pw@h`: a home path swallows the scheme with the user name).
  const named = redactNestedUserinfo(redactFileUrlPassword(decoded));
  const cut = named.search(/[?#]/);
  const home = cut < 0 ? named : named.slice(0, cut) + redactEmbedded(named.slice(cut));
  return sanitizeNestedUrls(sanitizeQueryTail(home));
};

/**
 * A url (the scheme run anchored at its start by a character that is not a scheme character: no lookbehind; leading digits and `+.-` stay in front of the
 * scheme) and what ends the segment of it that is read as one: a url end, a `?` / `#` (what follows is the query or fragment), or the anchor of the next url
 * (not an `@`: what follows that is the host of the userinfo before it).
 */
const URL_START = /(^|[^a-z\d+.-])([\d+.-]*)([a-z][a-z\d+.-]*:(?:\\?\/){2})/gi;
const URL_STOP = /[\s"'`<>)\]}?#]|[^a-z\d+.@-][\d+.-]*[a-z][a-z\d+.-]*:(?:\\?\/){2}/gi;
/** A url the frame rules read as a path (they keep a `file:` / `webpack:` userinfo and strip its scheme): the url pass redacts its secrets and keeps the scheme ({@link redactFileUrlSecrets}), the path pass strips it. */
const PATH_SCHEME = /^(?:file|webpack|data):/i;
/** A `data:` url: redacted whole by the frame rules, its body is no url. */
const DATA_URL_SCHEME = /^data:/i;
/** The extent of the `data:` url that starts at a position (the body runs on past what looks like a nested url). */
const DATA_EXTENT = new RegExp(DATA_SRC, 'iy');

/** The slashes of a nested url's `://`, to find the authority that may hide a closing bracket (`x://h/a@x://u:p)w7@h`, `x://h@x://[::1]/a`). */
const NESTED_SLASHES = /(?:\\?\/){2,}/g;
const NESTED_AUTHORITY = new RegExp(
  String.raw`(?:${USERINFO_SRC}(?:${IPV6_SRC})?|${IPV6_SRC})`,
  'y',
);

/**
 * Where the authority of a url written in `text` between `from` and `stop` ends, when it covers `stop` (a `)` / `]` / `}` that is a part of a nested password or of a
 * bracketed host: no stop), else -1. One scan of the window: each `//` is tried once, and an authority holds no `/`, so the tries do not overlap.
 */
const nestedAuthorityEnd = (text: string, from: number, stop: number): number => {
  NESTED_SLASHES.lastIndex = from;
  for (
    let m = NESTED_SLASHES.exec(text);
    m !== null && m.index < stop;
    m = NESTED_SLASHES.exec(text)
  ) {
    NESTED_AUTHORITY.lastIndex = m.index + m[0].length;
    if (NESTED_AUTHORITY.test(text) && NESTED_AUTHORITY.lastIndex > stop)
      return NESTED_AUTHORITY.lastIndex;
  }
  return -1;
};

/**
 * Where the url segment whose `://` ends at `from` ends: at the end of the url, or at the anchor of the next url if that comes before a `?` / `#` (a url after one
 * is a value of the query: {@link sanitizeNestedUrls} reads the ones that start after a separator). A closing bracket is no end where it is a part of the userinfo
 * or the bracketed host of a url written in the segment (the url pass and the token pass must read the same url, or the first one's cut leaves the rest to a path read).
 */
const urlSegmentEnd = (text: string, from: number): number => {
  AUTHORITY.lastIndex = from;
  AUTHORITY.test(text);
  let at = AUTHORITY.lastIndex;
  for (;;) {
    URL_STOP.lastIndex = at;
    const stop = URL_STOP.exec(text);
    if (stop === null) return text.length;
    if (stop[0] === ')' || stop[0] === ']' || stop[0] === '}') {
      const end = nestedAuthorityEnd(text, at, stop.index);
      if (end >= 0) {
        at = end;
        continue;
      }
    }
    if (stop[0] !== '?' && stop[0] !== '#') return stop.index;
    URL_TAIL.lastIndex = stop.index;
    URL_TAIL.test(text);
    return URL_TAIL.lastIndex;
  }
};

/**
 * `text` with the userinfo password and the sensitive query values of every url in it redacted, whatever precedes the url (#747): the path pass below reads a
 * url after a delimiter as a drive/path (`x://u:pw@h/a,b?token=s` after a `}`: `x:` is a drive) that ends at a `,` or `;`, where the url goes on. A url runs up to
 * the next url (so one after a `,` is read as its own), each segment is read once: linear. Only the url rules run here: a path is left to the path pass.
 */
const redactUrlSecrets = (text: string): string => {
  let out = '';
  let last = 0;
  URL_START.lastIndex = 0;
  for (let m = URL_START.exec(text); m !== null; m = URL_START.exec(text)) {
    const start = m.index + (m[1] as string).length + (m[2] as string).length;
    let end = urlSegmentEnd(text, m.index + m[0].length);
    if (DATA_URL_SCHEME.test(text.slice(start, start + 5))) {
      // A data: url is one unit to the end of its token, like the first pass reads it: its body is no url, a nested scheme anchor is no end.
      DATA_EXTENT.lastIndex = start;
      DATA_EXTENT.test(text);
      end = MathMax(end, DATA_EXTENT.lastIndex);
    }
    const whole = text.slice(start, end);
    const at = /(?::\d+){1,2}$/.exec(whole)?.index ?? whole.length;
    // (`\\` and `\/` as JSON writes them)
    const decoded = whole.slice(0, at).replace(/\\([\\/])/g, '$1');
    const scrubbed = DATA_URL_SCHEME.test(whole)
      ? scrubFramePath(decoded)
      : PATH_SCHEME.test(whole)
        ? redactFileUrlSecrets(decoded)
        : scrubUrl(decoded);
    // Always written, even for a url that holds a url as a query value, which the path pass re-encodes (a value redacted twice is encoded twice: safe). Left to that
    // pass instead, it would be read as a drive/path that ends at a `,` (the #747 leak).
    if (scrubbed !== decoded) {
      out += text.slice(last, start) + scrubbed + whole.slice(at);
      last = end;
    }
    URL_START.lastIndex = end;
  }
  return out + text.slice(last);
};

/**
 * `text` with every `data:` url after a delimiter redacted, FIRST of all: a body is unknowable and may hold anything (a `,`, a `://`, an `@`), so it must be gone before the
 * url rules cut the text into urls (a body read as a url of its own leaves its tail behind). The url rules and the path rules never see one.
 */
const redactDataUrls = (text: string): string =>
  text.replace(DATA_URL, (_all, lead: string, body: string) => lead + scrubFramePath(body));

/**
 * A path token (it ends at a `,` / `;` / bracket, and reads a `/` and a drive as its start) scrubbed as a path, except that a url written inside it
 * (`/x/file:///Users/bob/a.js?v=2`, no blank in front of the scheme) is scrubbed as a url of its own: the path rules read no home path behind a `scheme://`.
 */
const scrubPathToken = (token: string): string => {
  // A data: url is one unit (its body may hold a `scheme://`).
  if (/^[/\\]*data:/i.test(token)) return redactHomePath(scrubFramePath(token));
  NESTED_URL.lastIndex = 0;
  const first = NESTED_URL.exec(token);
  if (first === null) return redactHomePath(scrubFramePath(token));
  // The url glued to a path is no frame path: the frame rules keep the name of a `file:` / `webpack:` userinfo (a namespace), here it may be a token (`/x/file://ghp_…@h/a`).
  // Read before the home path goes (`/Users/bob:file://NM@h` is that path with the url swallowed in it), from the first url on (every url after it is read).
  const firstAt = first.index + (first[1] as string).length + (first[2] as string).length;
  const named =
    token.slice(0, firstAt) + redactNestedUserinfo(`x://${token.slice(firstAt)}`).slice(4);
  // A home directory goes first (the path is then cut at a url): `/Users/bob://x` is that path, the user name is no scheme.
  const path = redactHomePath(named);
  // A url the home path swallowed (`/Users/bob:file://u:p@h/a?x=y`: the name and the scheme are one user name there) leaves the rest to the frame rules, which read the token as the url it was.
  if ((named.match(NESTED_URL)?.length ?? 0) > (path.match(NESTED_URL)?.length ?? 0))
    return redactHomePath(scrubFramePath(named));
  // (the scan of sanitizeNestedUrls below starts at the front)
  NESTED_URL.lastIndex = 0;
  // (a url is left in the path: no url was swallowed, and the token held one)
  const m = NESTED_URL.exec(path) as RegExpExecArray;
  const at = m.index + (m[1] as string).length + (m[2] as string).length;
  NESTED_URL.lastIndex = 0;
  return redactHomePath(scrubFramePath(path.slice(0, at))) + scrubTokenPaths(path.slice(at));
};

function scrubTokenPaths(text: string): string {
  return text.replace(
    TOKEN,
    (
      _all,
      leadAtStart: string | undefined,
      urlAtStart: string | undefined,
      delimiter: string | undefined,
      token: string | undefined,
      anchor: string | undefined,
      leadAfter: string | undefined,
      urlAfter: string | undefined,
    ) => {
      const whole = (urlAtStart ?? token ?? urlAfter) as string;
      const at = /(?::\d+){1,2}$/.exec(whole)?.index ?? whole.length;
      // (`\\` and `\/` as JSON writes them)
      const decoded = whole.slice(0, at).replace(/\\([\\/])/g, '$1');
      const scrubbed =
        token === undefined ? redactHomePath(scrubUrl(decoded)) : scrubPathToken(decoded);
      return (
        (delimiter ?? anchor ?? '') +
        (leadAtStart ?? leadAfter ?? '') +
        (scrubbed === decoded ? whole : scrubbed + whole.slice(at))
      );
    },
  );
}

/**
 * `text` with every `data:` url, url and absolute path in it scrubbed by the frame-path rules (the data redaction, the url sanitizer: userinfo and sensitive
 * query values, app root, dependency cut), and a home directory redacted: the ONE pass over text that is not decoded into frames (the fail-closed pass, what
 * lies around and past the literals), where no frame can be relied on to end where the scrubber reads it to. A token the rules leave alone stays as written.
 * The url secrets first (#747), then the paths, and the urls once more as they always were.
 */
export const scrubTokens = (text: string): string =>
  scrubTokenPaths(redactUrlSecrets(redactDataUrls(text)));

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
  if (boundary > 0 && head.slice(boundary, boundary + 4) === ' at ') {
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
