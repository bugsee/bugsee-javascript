import { SCRUB_INPUT_LIMIT } from '@bugsee/core';

// Is this console string (or string value inside a logged object) a STACK TRACE? Run on every console call, so it is cheap and conservative:
// it never uses a backtracking regex, copies nothing but a bounded slice, reads at most `limit` characters, and only answers true for a line that is shaped
// like a real frame. A true answer sends the text through the bounded stack scrubber (`scrubStackTextBounded`, which holds every rule);
// a false answer leaves the user's text exactly as written, so an ordinary message that merely holds a URL, an `@` or a `12:34` is never rewritten.
//
// A frame line, after trimming, is one of:
//   V8          `at <anything> (<location>:line:col)` or `at <location>:line:col` (one token), where the line holds a path separator
//   SpiderMonkey/JSC  `<name>@<location>:line:col`, where `<name>` has no whitespace (or is `global code` / `eval code` / `module code`)
//               and `<location>` holds a path separator
// plus the FIRST line of a frame whose location is a `data:<type>/<subtype>,<body>` URL (the body runs over several lines; see hasDataLocation).
// The path separator is what keeps `at 10:30:45` and `at foo (12:34:56)` (times) and `bob@example.com:80:90` (an address) from matching.

// Character codes, by value: no string allocation in the loops below.
const SPACE = 32;
const TAB = 9;
const CR = 13;
const LF = 10;
const COLON = 58;
const COMMA = 44;
const SEMICOLON = 59;
const SLASH = 47;
const BACKSLASH = 92;
const AT = 64;
const CLOSE_PAREN = 41;
const OPEN_PAREN = 40;
const ZERO = 48;
const NINE = 57;

export const isBlank = (code: number): boolean => code === SPACE || code === TAB || code === CR;
const isDigit = (code: number): boolean => code >= ZERO && code <= NINE;

/** `text[start, end)` ends in `:digits:digits`: true when it does. */
export const endsInLineCol = (text: string, start: number, end: number): boolean => {
  let p = end;
  for (let part = 0; part < 2; part++) {
    const digitsEnd = p;
    while (p > start && isDigit(text.charCodeAt(p - 1))) p--;
    if (p === digitsEnd || text.charCodeAt(p - 1) !== COLON) return false;
    p--;
  }
  return true;
};

const hasBlank = (text: string, start: number, end: number): boolean => {
  for (let i = start; i < end; i++) {
    if (isBlank(text.charCodeAt(i))) return true;
  }
  return false;
};

const hasPathSeparator = (text: string, start: number, end: number): boolean => {
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === SLASH || code === BACKSLASH) return true;
  }
  return false;
};

const WHOLE_FILE_NAMES = ['global code', 'eval code', 'module code'];

/** What follows `data:` in a location that carries a body: a `<type>/<subtype>` (a path separator), or, with no media type (Bun), `,` or `;`. */
const opensDataBody = (text: string, from: number, end: number): boolean => {
  const next = text.charCodeAt(from);
  return next === COMMA || next === SEMICOLON || hasPathSeparator(text, from, end);
};

/**
 * A V8 `data:<type>/<subtype>,<body>` (or `data:,<body>`) location starting at a token boundary in `text[start, end)`. A frame whose location is a data: URL spans
 * several lines (the body holds the module's source), and its `:line:col` is on the LAST of them, so the first line is recognised by the
 * data: location it opens; without that, a stack whose only frame is such a one would not be read at all.
 */
const hasDataLocation = (text: string, start: number, end: number): boolean => {
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) !== 100 /* d */ || text.slice(i, i + 5) !== 'data:') continue;
    const before = i === start ? SPACE : text.charCodeAt(i - 1);
    if (before === SPACE || before === OPEN_PAREN) {
      // The FIRST data: at a token start decides: a separator missing after it is missing after every later one too (a subset of the line).
      return opensDataBody(text, i + 5, end);
    }
  }
  return false;
};

/** A V8 frame: `at <name> (<location>:line:col)` or `at <location>:line:col`, over the trimmed `text[start, end)` (which starts with `at `). */
export const isV8Frame = (text: string, start: number, end: number): boolean => {
  const last = text.charCodeAt(end - 1);
  const bare = last !== CLOSE_PAREN;
  if (
    endsInLineCol(text, start, bare ? end : end - 1) &&
    hasPathSeparator(text, start, end) &&
    // `at <location>:line:col` is ONE token; prose that merely starts with "at" and ends in a time is not.
    (!bare ||
      !hasBlank(text, text.slice(start + 3, start + 9) === 'async ' ? start + 9 : start + 3, end))
  ) {
    return true;
  }
  return hasDataLocation(text, start + 3, end);
};

/** A SpiderMonkey/JSC frame: `<name>@<location>:line:col`, over the trimmed `text[start, end)`. */
const isAtFrame = (text: string, start: number, end: number): boolean => {
  let at = start;
  let blank = false;
  while (at < end && text.charCodeAt(at) !== AT) {
    if (isBlank(text.charCodeAt(at))) blank = true;
    at++;
  }
  if (blank && !WHOLE_FILE_NAMES.includes(text.slice(start, at))) return false;
  return (
    (endsInLineCol(text, start, end) && hasPathSeparator(text, at + 1, end)) ||
    (text.slice(at + 1, at + 6) === 'data:' && opensDataBody(text, at + 6, end))
  );
};

export const isFrameLine = (text: string, from: number, to: number): boolean => {
  let start = from;
  let end = to;
  while (end > start && isBlank(text.charCodeAt(end - 1))) end--;
  while (start < end && isBlank(text.charCodeAt(start))) start++;
  return text.slice(start, start + 3) === 'at '
    ? isV8Frame(text, start, end)
    : isAtFrame(text, start, end);
};

/** The end of the line holding `from` (the index of its `\n`, or the end of the text). */
export const lineEnd = (text: string, from: number): number => {
  const nl = text.indexOf('\n', from);
  return nl < 0 ? text.length : nl;
};

/**
 * True when `text` has at least one V8 or SpiderMonkey/JSC stack-frame line within its first `limit` characters (default 1 MiB, the bound of
 * the scrubber that follows). Total: never throws, linear in the characters read.
 *
 * It does not walk the text line by line (the native `indexOf` is several times faster than any loop here, and ordinary text has few
 * anchors): a V8 frame has an `at ` that opens its line, a SpiderMonkey/JSC frame has an `@`, so only the lines around those two anchors are
 * judged, each ONCE (the search resumes after the line judged), which keeps a hostile `@@@@…` or `at at at …` linear.
 */
export function looksLikeStackText(text: string, limit = SCRUB_INPUT_LIMIT): boolean {
  const scan = text.length > limit ? text.slice(0, limit) : text;
  let from = scan.indexOf('@');
  while (from >= 0) {
    const end = lineEnd(scan, from);
    if (isFrameLine(scan, scan.lastIndexOf('\n', from) + 1, end)) return true;
    from = scan.indexOf('@', end);
  }
  from = scan.indexOf('at ');
  while (from >= 0) {
    let start = from;
    while (start > 0 && isBlank(scan.charCodeAt(start - 1))) start--;
    if (start === 0 || scan.charCodeAt(start - 1) === LF) {
      const end = lineEnd(scan, from);
      if (isFrameLine(scan, start, end)) return true;
      from = scan.indexOf('at ', end);
    } else {
      from = scan.indexOf('at ', from + 3);
    }
  }
  return false;
}
