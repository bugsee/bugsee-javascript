import { SCRUB_INPUT_LIMIT, scrubStackTextBounded } from '@bugsee/core';
import { MathMax } from '@bugsee/util';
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
// The end of an escaped string is found through escaping (the first unescaped quote of the kind that opened it), never from what follows it; an end that stays
// ambiguous (no opener, no close, a URL or data: opener behind it) fails closed: everything after the last break is scrubbed as part of the last frame.
// Accepted limits (pinned by tests): text after the last frame on its line (`… +3ms`); a lone frame with a single space before it; a SpiderMonkey/JSC frame
// that is flattened or prefixed (it is handled escaped); an escape in a text that also holds real line breaks; a `\\n` (escaped twice); the `\r` of an escaped `\r\n`;
// a text holding TWO OR MORE escaped stack strings (`{"a":"…\n    at f (…)","b":"…"}`): only the last one's closing quote is set aside, so what follows the
// first one's last frame (`","b":"Error`) is read as part of that frame (nothing leaks, but that text is rewritten by the URL sanitizer).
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

const AMBIGUOUS_TAIL = /:\/\/|data:/i;

/** Whether the quote at `at` is escaped: preceded by an odd number of backslashes. */
const isEscaped = (text: string, at: number): boolean => {
  let odd = false;
  while (text.charCodeAt(--at) === BACKSLASH) odd = !odd;
  return odd;
};

/**
 * The index of the quote that closes the string holding the escaped break at `brk` (`from` is where its last frame ends), else -1. The unescaped quotes of one kind alternate
 * open / close (`"` JSON, `'` `util.inspect`), so the break is inside a string of that kind when an odd number of them lie before it, and the string ends at the next one
 * at or after `from`. A message can hold the other kind (`it's`, `"hi"`), so each kind with an open string gives a candidate and the latest wins: a shorter tail is what ships
 * unscrubbed. No open string, no close (or one inside the last frame: not right after a position), or a URL / data: opener behind the close (the opener may be a message's own quote) is ambiguous and fails closed: -1, all that
 * follows is part of the last frame.
 */
const stringEnd = (text: string, brk: number, from: number): number => {
  let end = -1;
  for (const kind of `"'`) {
    const quotes: number[] = [];
    for (let at = text.indexOf(kind); at >= 0; at = text.indexOf(kind, at + 1)) {
      if (!isEscaped(text, at)) quotes.push(at);
    }
    if (quotes.filter((at) => at < brk).length % 2 < 1) continue;
    const close = quotes.find((at) => at >= from) ?? -1;
    // a close that does not follow a position is inside the last frame (an apostrophe in its path)
    if (!endsInPosition(text, from, close)) return -1; // (-1: no close, never a position)
    end = MathMax(end, close);
  }
  // (`end` -1 slices the last character: a URL / data: opener is never one)
  return AMBIGUOUS_TAIL.test(text.slice(end)) ? -1 : end;
};

/** A text with its escaped breaks turned into real line breaks, and what followed the stack string it held (see {@link stringEnd}). */
interface Unescaped {
  readonly text: string;
  readonly tail: string;
}

/**
 * `text` with its literal `\n` line breaks turned into real ones, or `undefined` when it has none to turn. Only a text with no real line break is read this
 * way (a logged `JSON.stringify` string), and a `\n` is a break only where a frame is on one side of it: the next part starts with `at `, the one before ends
 * in `:line:col`, or the next is an `fn@url` frame line. A `\\n` (the backslash itself escaped) and a path like `C:\new` are therefore left as they are.
 * One pass over the escapes, each part read twice at most; the unescaped text is built from slices, once.
 */
const unescapeBreaks = (text: string): Unescaped | undefined => {
  let brk = text.indexOf('\\n');
  if (brk < 0 || text.indexOf('\n') >= 0) return undefined;
  const pieces: string[] = [];
  let copied = 0;
  const first = brk;
  while (brk >= 0) {
    const nextEscape = text.indexOf('\\n', brk + 2);
    const partEnd = nextEscape < 0 ? text.length : nextEscape;
    // `\r\n`: the `\r` escape belongs to the break
    const cr = text.charCodeAt(brk - 1) === R && text.charCodeAt(brk - 2) === BACKSLASH;
    const breakStart = cr ? brk - 2 : brk;
    if (
      text.charCodeAt(brk - 1) !== BACKSLASH &&
      (startsWithAt(text, brk + 2, partEnd) ||
        endsInPosition(text, 0, breakStart) ||
        isFrameLine(text, brk + 2, partEnd))
    ) {
      pieces.push(text.slice(copied, breakStart), '\n');
      copied = brk + 2;
    }
    brk = nextEscape;
  }
  if (pieces.length === 0) return undefined;
  const quote = stringEnd(text, first, copied);
  pieces.push(text.slice(copied, quote < 0 ? text.length : quote));
  return { text: pieces.join(''), tail: quote < 0 ? '' : text.slice(quote) };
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
 * `text` scrubbed with the crash path's own bounded scrubber when it is stack text in ANY layout (one frame per line, prefixed lines, flattened onto one
 * line, JSON-escaped), written back in the layout it came in; `undefined` for any other text (which the caller leaves exactly as written).
 */
export function scrubStackLikeText(text: string): string | undefined {
  const unescaped = unescapeBreaks(text);
  if (unescaped === undefined) return scrubLaidOut(text);
  // Never back to the text as written once escaped breaks were taken for a stack: what the re-laid text is not recognised as goes through the scrubber all the same.
  const scrubbed = scrubLaidOut(unescaped.text) ?? scrubStackTextBounded(unescaped.text);
  const out = (scrubbed + unescaped.tail).replace(/\n/g, '\\n');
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
