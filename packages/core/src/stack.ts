// V8 stack-trace parsing (frame-path scrubbing). Pure string work, so it lives
// in core and is shared by every V8 runtime (node/bun + chromium browsers); the browser tier
// adds SpiderMonkey/JavaScriptCore parsers and a runtime-dispatching parseStack on top. The other
// report-path steps (ignoreErrors / ignoreScriptUrls / shape-redaction on the message / errorMessageFilter) are
// config-driven and belong to the report path, not this pure parser.

import { REDACTED_URL_ENCODED, sanitizeUrl } from '@bugsee/protocol';
import { sharedRegistry } from './shared-registry';
import { cutAt } from './text-bound';

/** Source lines around a frame: the line itself, plus a bounded window either side. */
export interface FrameContext {
  /** Lines BEFORE the throwing line, in file order. */
  pre?: string[];
  /** The line that threw. */
  line?: string;
  /** Lines AFTER it, in file order. */
  post?: string[];
}

export interface StackFrame {
  /** Function/method name; absent for anonymous frames. */
  function?: string;
  /** Source file/URL, with file:// stripped and webpack:// normalized. */
  file?: string;
  /** 1-based line number. */
  line?: number;
  /** 1-based column number. */
  column?: number;
  /** Source-map debug-ID for this frame's bundle (set when a build injected one). See debug-id.ts. */
  debugId?: string;
  /**
   * Local variables in scope at this frame, already stringified and scrubbed. Present only when the
   * platform captured them (node's opt-in inspector capture) — absent, never `{}`, when it did not, so
   * "we did not look" stays distinguishable from "there was nothing to see".
   */
  variables?: Record<string, string>;
  /**
   * The source around this frame — the line that threw, plus a little either side. Present only when
   * the platform read it (node's opt-in source-context capture).
   */
  context?: FrameContext;
  /**
   * `'call'` when this frame is where a platform API was CALLED rather than where anything was thrown —
   * recorded for an async rejection (`video.play()`, `navigator.clipboard.*`) whose own error carries no
   * stack. Absent on every ordinary thrown frame.
   */
  origin?: 'call';
}

// Strip file:// URLs; normalize webpack:/// (and friends) to a friendly path; and keep the
// customer's filesystem out of the report.
//
// A Node crash frame used to carry the FULL absolute path — the OS username, the home-directory layout,
// and often an internal project codename — in every report, against the SDK's own rule that
// privacy-relevant data is obscured to the maximum extent possible BY DEFAULT.
//
// Dependency frames truncate at the FIRST `/node_modules/`, never the last. That is load-bearing rather
// than a style choice: `file` is the key of the `file → debugId` source-map join (`debug-id.ts`), so two
// distinct files scrubbing to one string would hand a frame the WRONG debug id and symbolicate it against
// the wrong map — worse than the leak it fixes. Measured over a real 24,591-file pnpm tree, truncating at
// the LAST boundary collapsed 2,783 distinct files onto shared keys; at the first, none. It also keeps a
// nested copy distinguishable from a hoisted one (the duplicate-package signal) and preserves pnpm's
// `.pnpm/<pkg>@<version>/` directory, which carries the version for free.
// The application's root, when a platform has told us. Module state, deliberately: a parsed stack
// reaches the wire from several places — crash frames, and `console.trace`'s appended `formatStack`
// among them — so the scrub has to happen at PARSE time to cover them all, and `parseV8Stack` is a pure
// function with no options to thread this through. One process has one working directory, so a
// per-client value would be a distinction without a difference. Core never reads it itself: it is
// runtime-portable and cannot know a filesystem exists. Held in a shared registry, not a module `let`: the
// platform sets it through ITS copy of core and every copy parses stacks (ESM and CJS builds, an inlined copy).
const APP_ROOT = sharedRegistry('stackAppRoot', (): { root: string | undefined } => ({
  root: undefined,
}));

/**
 * Tell the frame scrubber where the application root is, so frames beneath it ship RELATIVE.
 *
 * Without it a Node stack carries `/Users/jane/work/acme-secret/src/checkout.js` into every crash and
 * every `console.trace` — the OS username, the home-directory layout, and often an internal project
 * codename. Dependency frames are already handled without this (truncated at the first `node_modules`),
 * but application frames have no such landmark.
 *
 * Set once by the platform launch (`process.cwd()`); pass `undefined` to restore absolute paths.
 */
export function setStackAppRoot(root: string | undefined): void {
  if (root === undefined || root === '') {
    APP_ROOT.root = undefined;
    return;
  }
  // Stored WITH a trailing separator so `/app` cannot match `/apples/x.js`.
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  APP_ROOT.root = root.endsWith(separator) ? root : `${root}${separator}`;
}

// A page loads the same few script URLs for every frame of every stack (and `applyDebugIds` parses a chunk list per
// error), so sanitizing each occurrence from scratch measured ~16x the parse cost (8.6 -> 141 us per 50-frame stack).
// Results are cached by URL in a small bounded map, emptied whenever it fills (cheap, and a miss only costs one sanitize).
const FRAME_URL_CACHE_MAX = 512;
const frameUrlCache = new Map<string, string>();

const SCHEME_START = /^(?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:\/\//;
// The URL INSIDE a Chrome eval wrapper: `eval at f (https://x.com/app.js?token=S:1:2), <anonymous>`. It starts after a `(`
// and runs, lazily, to the optional `:line:col` that precedes the closing `)`. A URL cannot contain whitespace, so the
// wrapper only ends at a `)` that is followed by any further `)`s (a nested eval) and then `, ` (the next part of the
// frame) or the end of the string. Every other `)` and `,` belongs to the URL, wherever it sits (a route group in the
// path, `and(eq(a,1),eq(b,2))` in the query, `(b),c` in the fragment). An eval whose origin has a `sourceURL` has no
// position at all. The closing `)` must not follow another `)`: without that, the lazy URL stops at every `)` of a run of
// them and rescans (quadratic in the run length, bounded only by the 4096 clip). The cap on the examined text bounds the scan.
//
// No lookbehind (the injectable bundle must parse on WebKit 15, which has none): "the closing `)` must not follow another `)`" is
// written as a property of what the lazy URL ENDS with. The URL part may end on a non-`)` character, or on a `)` only when the
// position (`:l:c`) and the closing `)` follow, which is the one case where the original lookbehind looked at a `:digit`, not at the
// `)`. At every candidate length the two forms accept exactly the same texts in the same (lazy, shortest-first) order
// (`stack-lookbehind.test.ts` runs both against each other on generated input).
/** @internal Exported for the equivalence test only. */
export const EVAL_WRAPPED_URL =
  /\(((?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:\S*?(?:[^\s)]|\)(?=:\d+:\d+\))))??)((?::\d+:\d+)?)\)(?=\)*(?:,\s|$))/g;
// A URL standing outside any wrapper (after a comma, after `async `, or cut off by the clip): everything to the next
// whitespace is the URL. Only a token START is a candidate (linear on a long run of letters): the match takes the one character
// before the token (or the start of the text) as group 1, where it used to look behind, and gives it back unchanged.
const FREE_URL = /(^|[^A-Za-z0-9+.-])((?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+)/g;
// The same start rule for `openUrlStart`, which needs positions only: the `//` stays out of the match (a lookahead), so a token that
// begins right after another's `//` (`a://b://`) still finds its own boundary character instead of finding it consumed.
const FREE_URL_START =
  /(^|[^A-Za-z0-9+.-])((?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:)(?=\/\/)/g;
const EVAL_WRAPPER_MAX = 4096;

function sanitizeCached(url: string): string {
  let clean = frameUrlCache.get(url);
  if (clean === undefined) {
    clean = sanitizeUrl(url);
    if (frameUrlCache.size >= FRAME_URL_CACHE_MAX) frameUrlCache.clear();
    frameUrlCache.set(url, clean);
  }
  return clean;
}

/** @internal Test-only: how many sanitized frame URLs are cached (it is bounded by `FRAME_URL_CACHE_MAX`). */
export const frameUrlCacheSize = (): number => frameUrlCache.size;

/** Where the LAST `scheme://` of `text` starts when no whitespace follows it (a URL the text ends inside), else -1. */
/** @internal Exported for the equivalence test only. */
export function openUrlStart(text: string): number {
  let start = -1;
  for (const match of text.matchAll(FREE_URL_START))
    start = match.index + (match[1] as string).length;
  if (start < 0) return -1;
  return /\s/.test(text.slice(start)) ? -1 : start;
}

/** @internal Exported for the equivalence test only. */
export const sanitizeFreeUrls = (text: string): string =>
  text.replace(FREE_URL, (_match, before: string, url: string) => before + sanitizeCached(url));

/**
 * Sanitize the URL of a browser frame's file string.
 *  - A string that STARTS with a scheme is a script URL, optionally followed by Firefox's ` line N > Function` suffix:
 *    everything up to the first whitespace is the URL (a `(`, `)` or `,` inside it is part of the URL), the rest is kept.
 *  - Otherwise the URL sits inside Chrome's `eval at f (URL:line:col), <anonymous>` wrapper: each parenthesised URL is
 *    sanitized and its position kept. Any OTHER URL in the string (after a comma, after `async `, or left open when the
 *    text is clipped at 4096 characters) is sanitized to the next whitespace, so nothing a wrapper pattern misses ships
 *    raw. A string longer than 4096 characters is clipped and marked `…`; a URL that the clip cuts open (no whitespace
 *    after its `scheme://`) is dropped from its start, because a URL cut inside its userinfo cannot be sanitized.
 */
function sanitizeFrameUrl(frame: string): string {
  if (SCHEME_START.test(frame)) {
    const space = frame.search(/\s/);
    return space < 0
      ? sanitizeCached(frame)
      : sanitizeCached(frame.slice(0, space)) + frame.slice(space);
  }
  const clipped = frame.length > EVAL_WRAPPER_MAX;
  let head = clipped ? frame.slice(0, EVAL_WRAPPER_MAX) : frame;
  if (clipped) {
    // A URL cut open by the clip (nothing but URL characters after its `scheme://` to the cut) cannot be told apart from
    // a host:port: `https://user:SECRETPAS` would ship `SECRETPAS` as a port. Drop it from its start.
    const open = openUrlStart(head);
    if (open >= 0) head = head.slice(0, open);
  }
  let out = '';
  let pos = 0;
  for (const match of head.matchAll(EVAL_WRAPPED_URL)) {
    out += sanitizeFreeUrls(head.slice(pos, match.index));
    out += `(${sanitizeCached(match[1] as string)}${match[2] as string})`;
    pos = match.index + match[0].length;
  }
  out += sanitizeFreeUrls(head.slice(pos));
  return clipped ? `${out}…` : out;
}

// The LOCAL origin of a Node eval / new Function frame, `eval at fn (<origin>:l:c), <anonymous>`: a `file://` URL, an absolute POSIX path or a
// Windows one, a drive letter or a UNC `\\server\share` (round 16) (a URL origin is the browser's, sanitized below as before). It starts at a `(` followed by one, so in a nested eval only the
// innermost wrapper matches (the outer ones start with `eval at`); a directory's own balanced `( )` (`lib (old)`, `(group)`) is part of
// it. Its optional position precedes the closing `)`. Linear: the two alternatives start with different characters.
const EVAL_LOCAL_ORIGIN =
  /\(((?:file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)(?:[^()]|\([^()]*\))*?)((?::\d+:\d+)?)\)/g;

// The fallback for an origin the balanced pattern above cannot read: a directory with an UNBALANCED `(` (`/srv/lib (old/i.js:1:2`) leaves no
// balanced reading, so the origin is delimited the way the URL form is (EVAL_WRAPPED_URL): it ends at the `)` that is followed by any
// further `)`s and then `, ` or the end of the string, after an optional position; every other `)` belongs to the path. Capped at 4096
// characters (EVAL_WRAPPER_MAX), which also bounds the rescan from each candidate `(`. Idempotent on an origin already scrubbed.
// The closing `)` must not follow another `)`, written without a lookbehind as the origin's last character (see EVAL_WRAPPED_URL).
/** @internal Exported for the equivalence test only. */
export const EVAL_LOCAL_ORIGIN_OPEN =
  /\(((?:file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)(?:[\s\S]{0,4095}?(?:[^)]|\)(?=:\d+:\d+\))))??)((?::\d+:\d+)?)\)(?=\)*(?:,\s|$))/g;

const EVAL_LOCAL_ORIGIN_START = /\((?:file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)/g;

/**
 * A clipped eval line's open origin: the cut is not a wrapper end, so even a `)` right before it (a directory named `proj (v2)`, an
 * unmatched `)`) does not close an origin. Only a `)` followed by `, ` after the origin's start does. The FIRST origin start with no such
 * closing after it is where the clip cut an origin open (a later start inside its path, `/a (/b`, belongs to it): its root may be cut, so
 * it cannot be scrubbed and everything from its `(` is dropped, as a cut-open URL is.
 */
function dropOpenLocalOrigin(text: string): string {
  // One pass each (a start is closed when a `), ` follows it; the scan per start was quadratic in the head).
  let lastClose = -1;
  for (const match of text.matchAll(/\),\s/g)) lastClose = match.index;
  for (const match of text.matchAll(EVAL_LOCAL_ORIGIN_START)) {
    if (match.index > lastClose) return text.slice(0, match.index);
  }
  return text;
}

// Firefox appends ` line N > eval` / ` line N > Function` to the file of an eval'd frame. It is not part of the URL: a whole-string
// sanitize would read it as the tail of a query value and redact it, changing the frame's grouping identity.
const EVAL_SUFFIX = /^([\s\S]*?)( line \d+ > [\s\S]*)$/;

/**
 * A `file://` / `webpack://` frame file with its query / fragment sanitized; the path (and Firefox's eval suffix) is left byte-for-byte.
 * Not the whole-URL sanitizer: a webpack namespace `@scope/app` would read as userinfo, and a directory `auth=v2` as a pair.
 */
export function sanitizeQueryTail(url: string): string {
  const match = EVAL_SUFFIX.exec(url);
  const file = match === null ? url : (match[1] as string);
  const cut = file.search(/[?#]/);
  if (cut < 0) return url;
  // The tail goes through the URL sanitizer as an origin-form path (`/?token=…`), the same rules as every other frame URL.
  const tail = sanitizeCached(`/${file.slice(cut)}`).slice(1);
  return file.slice(0, cut) + tail + (match === null ? '' : (match[2] as string));
}

const foldAscii = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * An ES module frame (`file:///…`, stripped of its scheme) against the stored root, compared as the FILE the url names rather than as
 * spelled: the url path is decoded (a url spells a space `%20` and a non-ASCII character as UTF-8 escapes, a cwd does not) and, under the
 * root, written `./src/a.mjs`, so neither the volume nor the user name ships (#657, #660). Three root shapes:
 * a drive letter (`C:\Users\alice\app\`, any separator, compared without case), a UNC share (`\\server\share\app\`, url
 * `file://server/share/app/…`, without case) and a POSIX path (`/Users/John Smith/app/`, case-sensitive). Only ASCII is folded
 * (`toLowerCase` also changes lengths and maps characters Windows keeps apart, e.g. the Kelvin sign), so the remainder is sliced from the
 * frame's own spelling at the root's length. A `?`, `#`, `%` or `\` in the decoded remainder keeps each segment encoded, so the spelling stays
 * injective (it is the debug-id join key). `undefined` when the url is not a path under the root.
 * Known limits: a UNC host with a non-ASCII name (Node writes the url host in punycode) is not matched and ships as before; a
 * CommonJS file whose name literally holds `%XX` shares its key with the ES module the escape spells (the #657 drive-letter route has it too).
 */
function fileUrlRootRelative(stripped: string, root: string): string | undefined {
  const cut = stripped.search(/[?#]/);
  const suffix = cut < 0 ? '' : stripped.slice(cut);
  // A malformed escape (or a lone surrogate, which `encodeURIComponent` refuses) names no file, so nothing is decoded: a root still
  // cuts by its literal prefix (as before #660; only a POSIX root can match the url's own spelling), anything else is left as it is.
  const literal = (): string | undefined =>
    stripped.startsWith(root) ? `./${stripped.slice(root.length)}` : undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(cut < 0 ? stripped : stripped.slice(0, cut));
  } catch {
    return literal();
  }
  // A POSIX root keeps its backslashes (a folder `a\b` is one name, which a url spells `a%5Cb`); a Windows root's are separators.
  const base = root.startsWith('/') ? root : root.replace(/\\/g, '/');
  let candidate: string;
  let foldCase = true;
  if (/^[A-Za-z]:\//.test(base)) {
    candidate = decoded.slice(1); // `/C:/…`
  } else if (base.startsWith('//')) {
    // UNC: `file://server/share/…` strips to `server/share/…`; `file:////server/share/…` to `//server/share/…`.
    candidate = decoded.startsWith('/') ? decoded : `//${decoded}`;
  } else {
    candidate = decoded;
    foldCase = false; // a POSIX filesystem is case-sensitive
  }
  const head = candidate.slice(0, base.length);
  if (foldCase ? foldAscii(head) !== foldAscii(base) : head !== base) return undefined;
  const rest = candidate.slice(base.length);
  try {
    const written = /[?#%\\]/.test(rest) ? rest.split('/').map(encodeURIComponent).join('/') : rest;
    return `./${written}${suffix}`;
  } catch {
    return literal();
  }
}

// A `data:` url IS its payload (an inline script body: secrets, PII, kilobytes), never a location. A frame whose file is one, top-level or
// the origin inside an eval wrapper, carries the sanitizer's `data:%3Credacted%3E` (the identity the profile paths write too, so every
// `data:` script of a report is one grouping identity and none takes part in the debug-id join). The origin's body can hold anything
// (`)`, `, `, `:1:2`), so the wrapper is read GREEDILY to its last end: over-redacting a hostile line is safe, a short read leaks the tail.
// Bun spells the eval of a `data:` module `file:///data:text/javascript,<body>` (V8 spells it `data:…`); a node `file://` url decodes to `/data:…`.
const DATA_URL_FILE = /^\s*(?:file:\/\/)?\/*data:/i;
const EVAL_DATA_ORIGIN_START = /\(\s*(?:file:\/\/)?\/*data:/i;
const REDACTED_DATA = sanitizeUrl('data:');
const REDACTED_DATA_ORIGIN = `(${REDACTED_DATA}`;

/** Is this (already scrubbed) frame file a redacted `data:` script: the file itself or the origin of an eval inside one? */
export function isDataFrameFile(file: string): boolean {
  return DATA_URL_FILE.exec(file) !== null || file.includes(REDACTED_DATA_ORIGIN);
}

/**
 * Redact the `data:` origin of an eval wrapper. A body can hold anything (`)`, `, `, `:1:2`), so the origin is read to the LAST wrapper end
 * of the text (a `)` run followed by `, ` or the end): over-redacting a hostile line is safe, a short read leaks the tail. A clipped line
 * has no end to find (the real one is past the cut), and an origin with none is open: both are cut at their `(`. One linear pass, no regex
 * backtracking (a hostile line is capped at 4096 characters but is parsed for every frame of every stack).
 */
function redactEvalDataOrigins(text: string, clipped: boolean): string {
  const start = text.search(EVAL_DATA_ORIGIN_START);
  if (start < 0) return text;
  let lastRun = -1;
  if (!clipped) {
    let close = text.indexOf(')', start);
    while (close >= 0) {
      let end = close + 1;
      while (text.charAt(end) === ')') end += 1;
      if (
        end === text.length ||
        (text.charAt(end) === ',' && ' \t\r\n'.includes(text.charAt(end + 1) || 'x'))
      )
        lastRun = close;
      close = text.indexOf(')', end);
    }
  }
  const head = `${text.substring(0, start)}${REDACTED_DATA_ORIGIN}`;
  return lastRun < 0 ? head : head + text.substring(lastRun);
}

// The userinfo of a `file://` / `webpack://` url that holds a PASSWORD: `user:` then anything up to the last `@` before the path (a password may hold `@`, `)`, `,`).
// The name is everything before the first `:` (it may hold an `@`). The name alone (`webpack://ns@1.0.0/…`, `webpack://@scope/app/…`) is a namespace, not a secret: it stays (it is the frame's grouping identity). No `/` can come
// before the `@`, so `file:///a:b@c` (a path) is none. Anchored, one scan to the first `/`, `?` or `#`: linear.
const PATH_URL_PASSWORD = /^((?:file|webpack):\/\/[^\s/?#:]*:)[^\s/?#]*@/;

/** `path` with the password of a `file://` / `webpack://` userinfo redacted (the scheme and the name stay), or `path` itself when it holds none. */
export function redactFileUrlPassword(path: string): string {
  return path.replace(PATH_URL_PASSWORD, `$1${REDACTED_URL_ENCODED}@`);
}

/**
 * Scrub ONE frame location (no `:line:col`) by the rules every crash frame goes through: a URL through the URL sanitizer,
 * `file://` stripped, a dependency cut at its first `node_modules/`, an application path relative to the app root.
 * Exported for `profile.json`, whose `callFrame.url` must be the same data class (and the same join key) as a crash frame's `file`.
 */
export function scrubFramePath(path: string): string {
  if (DATA_URL_FILE.exec(path) !== null) return REDACTED_DATA;
  // Round 15: the origin of an eval frame is a frame location of its own, scrubbed the same way (relative to the app root, a dependency
  // from node_modules): left absolute, the crash trace, data.source and the description changed with the install directory.
  if (path.startsWith('eval at ')) {
    const scrubOrigin = (_match: string, origin: string, position: string): string =>
      `(${scrubFramePath(origin)}${position})`;
    // Clipped like the URL form (sanitizeFrameUrl): a hostile line must not cost line length x the fallback's cap, and what the clip
    // cuts off is dropped, never shipped unscrubbed.
    const clipped = path.length > EVAL_WRAPPER_MAX;
    // The open origin is dropped BEFORE the passes, which treat the end of the text as a wrapper end: here it is a cut, not one.
    const head = redactEvalDataOrigins(
      clipped ? dropOpenLocalOrigin(path.slice(0, EVAL_WRAPPER_MAX)) : path,
      clipped,
    );
    const rewritten = head
      .replace(EVAL_LOCAL_ORIGIN, scrubOrigin)
      .replace(EVAL_LOCAL_ORIGIN_OPEN, scrubOrigin);
    const local = clipped ? `${rewritten}…` : rewritten;
    return local.includes('://') ? sanitizeFrameUrl(local) : local;
  }
  // The password of the userinfo goes first: the frame rules keep a `file:` / `webpack:` url's authority, as a namespace or a host, and strip the scheme.
  let scrubbed = redactFileUrlPassword(path);
  if (scrubbed.startsWith('file://')) {
    // Still a URL until the prefix goes: an ESM `file:///app/x.mjs?token=…` carries a query (and fragment) like any other script URL,
    // and once stripped nothing would read it as one. Only the tail from the first `?` / `#` is sanitized: the PATH of a file is the
    // join key and is not a URL (a directory `auth=v2` or `;a=b` must not be read as a pair), so a secret-free frame is unchanged.
    scrubbed = sanitizeQueryTail(scrubbed).slice('file://'.length);
  } else if (scrubbed.startsWith('webpack://')) {
    // The same for a bundler's virtual path (`webpack://app/./src/x.js?token=…`), sanitized BEFORE the prefix goes.
    return sanitizeQueryTail(scrubbed).replace(/^webpack:\/\/+/, '');
  } else if (scrubbed.includes('://')) {
    // A URL, so a browser frame: its ORIGIN is the useful part and there is no filesystem to leak. A script URL can
    // still carry credentials (`https://user:pw@host/`) or a signed query (`app.js?token=…`), so it goes through the
    // network URL sanitizer; an ordinary `app.js?v=2` is unchanged.
    return sanitizeFrameUrl(scrubbed);
  }
  const dependency = scrubbed.indexOf('/node_modules/');
  if (dependency >= 0) {
    return scrubbed.slice(dependency + 1);
  }
  // Application code: relative to the app root, which keeps everything a symbolicator or a reader needs
  // (the path WITHIN the project) and drops everything that identifies the machine it was built on.
  const appRoot = APP_ROOT.root;
  if (appRoot === undefined) return scrubbed;
  // An ES module url keeps its URL encoding while the root is a plain path, so it is compared decoded (#657, #660).
  if (path.startsWith('file://')) return fileUrlRootRelative(scrubbed, appRoot) ?? scrubbed;
  return scrubbed.startsWith(appRoot) ? `./${scrubbed.slice(appRoot.length)}` : scrubbed;
}

const LOCATION = /^([\s\S]+):(\d+):(\d+)$/;

// Bun keeps a raw newline inside a `data:` url, so a frame of a `data:` module is spread over several lines: `at fn (data:<body line 1>`, the rest of the body, and
// the last one ending in `:line:col)`. The first line is OPEN: it is shaped like a data url and has no position (its own `)` may be source code, `foo()`, not a closer);
// the lines up to the one that closes it are body (#654).
// Shaped as a data url (`data:<mime>[;params],`, whitespace allowed AROUND the mime as Bun does, the token and the runs of whitespace are disjoint, so the scan stays linear; one inside it is caught by BODY_DATA_* below): a message line such as `    at data: field is required` is not one, and neither is the redacted name itself.
const OPEN_DATA_SITE = /^(.*?) \(\s*(?:file:\/\/)?\/*data:(?=\s{0,16}[^\s,;]*\s{0,16}[;,])/i;
// With a body line right after, ANY `data:` location is open, whatever its mime looks like (Bun accepts whitespace and newlines inside it) and whether or not
// it starts with the redacted marker (a url may start with it, and a scrubbed frame followed by a message line cannot be told from a body): fail closed.
const BODY_DATA_SITE = /^(.*?) \(\s*(?:file:\/\/)?\/*data:/i;
const BODY_DATA_FILE = /^\s*(?:file:\/\/)?\/*data:/i;
const PATH_PREFIX = /[\\/]/;
const OPEN_DATA_FILE = /^\s*(?:file:\/\/)?\/*data:(?=\s{0,16}[^\s,;]*\s{0,16}[;,])/i;
// What ends an ANONYMOUS data: frame (`:line:col`, the `)` optional: a `)` is the next ordinary frame's, not a closer of its own), unless the tail is a clock /
// ISO time (`// built 12:30:45`, `T16:13:13`): the end of a source line, not a position. A body ending in a digit whose position reads like a clock
// (a two-digit line and a two-digit column) is then read as open, the safe side: frames up to the next one with a position are spent as body. A NAMED frame is closed only by NAMED_LOCATION_CLOSE.
const ANON_LOCATION_END = /:\d+:\d+\)?\s*$/;
const CLOCK_TAIL = /\d{1,2}:\d{2}:\d{2}\s*$/;

/** Whether a line ends an anonymous data: frame. */
function endsAnonymousFrame(line: string): boolean {
  return ANON_LOCATION_END.test(line) && !CLOCK_TAIL.test(line);
}
const NAMED_LOCATION_CLOSE = /:\d+:\d+\)\s*$/;

// A function name may hold ` (` (`handler (v2)` as a computed method name) but a location that starts a `data:` url / an eval wrapper is the one
// that carries the body to redact, so the LEFTMOST such paren is the location's, wherever the name's own parens sit (#654).
const LOCATION_OPEN = / \((?=\s*(?:(?:file:\/\/)?\/*data:|eval at ))/i;

/** Index of the ` (` that opens a frame site's location (the first one, unless a `data:` / eval location opens later), or -1. */
function locationOpen(site: string): number {
  const at = site.search(LOCATION_OPEN);
  return at !== -1 ? at : site.indexOf(' (');
}

/**
 * The `fn` (or `''` for none) of a frame site that opens a `data:` location it does not close on its line, else `undefined`.
 * `bodyFollows`: a non-frame line comes next, so a position at the end of the line is body text, not the frame's (#681): the frame is open.
 */
function openDataSiteFunction(site: string, bodyFollows = false): string | undefined {
  // an anonymous async frame is `async <location>`: `async ` is V8's marker, not part of the file
  const bare = site.startsWith('async ') ? site.substring('async '.length) : site;
  // The site IS a data url (an anonymous frame; its source may hold ` (data:x,` itself): closed by `:line:col`, the `)` optional.
  if ((bodyFollows ? BODY_DATA_FILE : OPEN_DATA_FILE).exec(bare) !== null)
    return !bodyFollows && endsAnonymousFrame(site) ? undefined : '';
  const open = (bodyFollows ? BODY_DATA_SITE : OPEN_DATA_SITE).exec(site);
  // A NAMED frame is closed by its `:line:col)`; one clipped mid-body (a description cut at its length cap) that happens to end in `:N:N` is not (#654).
  if (open === null || !(bodyFollows || !NAMED_LOCATION_CLOSE.test(site))) return undefined;
  // A prefix that is a path (` (data:` inside a local path, not a function name) is no name: it would ship as one, unsanitized.
  return PATH_PREFIX.test(open[1] as string) ? '' : (open[1] as string);
}

const AT_LINE = /^\s+at /;

const BLANK_LINE = /^\s*$/;

/**
 * Where the body of an open Bun `data:` frame ends, fail-closed (#681). The body is arbitrary source text, so NO line of it can be
 * trusted to look like anything (`x:1:2)`, `    at fn (f:1:2)`, a nested `data:`): the span is bounded by the stack's own structure
 * instead. Real frames follow the closing line as a run of INDENTED `at` lines to the end of the stack (trailing blank lines aside), so the span ends at the last
 * line before that run, and only when that line is shaped like a closer. Anything else (no closer, an unclosed span) is cut to the end of the
 * stack: frames may be lost (the stack's later frames when a frame holds no closer; a second `data:` frame, a `Caused by:` chain), body text never ships.
 * Residual, accepted: a mime of several whitespace-separated tokens (`data:a b ,`) followed by a line starting with `at ` (the shape test needs the first token and the separator adjacent);  a source whose last lines START with `at ` (the closing line is then inside the run) and that holds a closer-shaped line right
 * before them, or whose FIRST line ends in a position and whose second starts with `at `.
 * @returns `bodyFollows(i)`: a non-frame line comes right after the frame line `i` (a trailing blank one is none), so a position ending line `i`
 * is body text, not the frame's; `spanEnd(open, named)`: the index of the last line of the span of the open frame at `open`.
 */
function dataSpans(lines: readonly string[]): {
  bodyFollows: (index: number) => boolean;
  spanEnd: (open: number, named: boolean) => number;
} {
  let end = lines.length;
  while (end > 0 && BLANK_LINE.test(lines[end - 1] as string)) end--;
  let tail = end;
  while (tail > 0 && AT_LINE.test(lines[tail - 1] as string)) tail--;
  return {
    bodyFollows: (index) => index + 1 < end && !AT_LINE.test(lines[index + 1] as string),
    spanEnd: (open, named) => {
      const last = (tail > open + 1 ? tail : open + 1) - 1;
      // the line before the run closes the span when it ends in a position (a named frame's closing line ends in `)` too; an anonymous one's may not)
      return (named ? NAMED_LOCATION_CLOSE : ANON_LOCATION_END).test(lines[last] as string) &&
        !CLOCK_TAIL.test(lines[last] as string) &&
        !AT_LINE.test(lines[last] as string)
        ? last
        : lines.length - 1;
    },
  };
}

/**
 * Parse a `file:line:column` location (or a bare file) into a path-scrubbed {@link StackFrame}
 * fragment (file/line/column, no function). Shared by the V8 parser and the browser tier's
 * SpiderMonkey/JavaScriptCore (`fn@location`) parser so the path-scrubbing rules are single-sourced.
 */
export function parseLocation(location: string): StackFrame {
  const frame: StackFrame = {};
  const match = LOCATION.exec(location);
  if (match) {
    frame.file = scrubFramePath(match[1] as string);
    frame.line = Number(match[2]);
    frame.column = Number(match[3]);
  } else {
    frame.file = scrubFramePath(location);
  }
  return frame;
}

function parseFrame(site: string, bodyFollows = false): StackFrame {
  const openFn = openDataSiteFunction(site, bodyFollows);
  if (openFn !== undefined) {
    return openFn === '' ? { file: REDACTED_DATA } : { file: REDACTED_DATA, function: openFn };
  }
  // `site` is either "funcName (location)" or a bare "location". The FIRST " (" separates the
  // function from the location (a file path can hold one, e.g. a directory named "app (prod)", so not the last), except that a
  // `data:` / eval location opening LATER wins: a computed method name may hold " (" itself (see locationOpen).
  let location = site;
  let fn: string | undefined;
  const open = locationOpen(site);
  if (open !== -1 && site.endsWith(')')) {
    fn = site.slice(0, open);
    location = site.slice(open + 2, -1);
  } else if (site.startsWith('async ')) {
    // An anonymous async frame is `at async <location>`: `async ` is V8's marker, not part of the file. Left glued on,
    // the location no longer starts with its scheme (a signed URL then ships raw) nor with `file://`.
    location = site.slice('async '.length);
  }
  const frame = parseLocation(location);
  if (fn !== undefined) {
    frame.function = fn;
  }
  return frame;
}

/** Parse a V8/Node `Error.stack` string into structured, path-scrubbed frames. */
export function parseV8Stack(stack: string): StackFrame[] {
  const frames: StackFrame[] = [];
  const lines = stack.split('\n');
  const spans = dataSpans(lines);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    // A real frame line is INDENTED (`    at fn (loc)`); an unindented line that starts with "at " is message text (a multi-line
    // message such as "at least one source is required"), not a frame.
    if (!AT_LINE.test(raw)) {
      continue;
    }
    const site = raw.trim().slice('at '.length);
    const bodyFollows = spans.bodyFollows(i);
    frames.push(parseFrame(site, bodyFollows));
    const openFn = openDataSiteFunction(site, bodyFollows);
    // The body of a `data:` frame spread over several lines (Bun) is not a frame, whatever it looks like.
    if (openFn !== undefined) {
      i = spans.spanEnd(i, openFn !== '');
    }
  }
  return frames;
}

/** A location with its position, scrubbed as a frame's ({@link parseLocation}) and written back. */
function scrubLocation(location: string): string {
  const frame = parseLocation(location);
  return frame.line !== undefined ? `${frame.file}:${frame.line}:${frame.column}` : `${frame.file}`;
}

// A V8 frame line: `    at fn (location)`, `    at location`, `    at async location`.
// `[\s\S]*`, not `.`: a frame line of Bun's raw-newline `data:` url may hold a `\r` or U+2028, which `.` does not match (the line would then go through unscrubbed).
const V8_FRAME_LINE = /^(\s+at (?:async )?)([\s\S]*)$/;
// A SpiderMonkey / JavaScriptCore frame line: `fn@location` (the function may contain spaces: `global code@...`), the location starting
// with a scheme or a `/`. The FIRST `@` followed by one: a URL's own `user:pw@host` comes after it.
const AT_FRAME_LINE = /^(\S[^@]*?|)@((?:[A-Za-z][A-Za-z0-9+.-]*:|\/).*)$/;
// The separator of an `fn@location` frame whose location is a `data:` script (#654) is the first `@` that is followed by one. Not simply the
// first `@`: a Firefox / WebKit function name can hold one (`o["user@host"]`, a method named `"mail@x"`), and a body holding `@word:` (an
// email, `git@github.com:`) fools AT_FRAME_LINE above, which then keeps the body's start as the function name (the leading `\S` may even take
// the frame's own `@`). A name that itself holds `@data:` only over-redacts. A message line holding `@data:` is cut there too (the safe side).
const DATA_AT_SEPARATOR = /@(?=\s*(?:file:\/\/)?\/*data:)/i;

/** Index of the `@` that separates a SpiderMonkey / JavaScriptCore frame's function from its `data:` location, else -1. */
export function dataFrameSeparator(line: string): number {
  const at = line.search(DATA_AT_SEPARATOR);
  // A URL between the first `@` and it (`f@https://user:pw@data:8443/x.js:1:2`, a query ending in `@data`) means the `@` is part of ITS location: the first `@` stays the separator (a `://` inside the function name, before the first `@`, does not count).
  return at >= 0 && line.slice(line.indexOf('@'), at).includes('://') ? -1 : at;
}

/**
 * A raw stack text (an error's `stack`, a description built from it) with every FRAME line scrubbed exactly as the crash frames are
 * ({@link parseLocation}: a script URL through the URL sanitizer, `file://` stripped, a dependency path from `node_modules/`, an
 * application path relative to the app root). Round 14: the description shipped the raw stack beside the scrubbed frames, so an
 * access token in a script URL's query or the home directory in a Node path reached the wire there. Message lines are left as they are
 * (the message is the summary's and the crash reason's too). Idempotent.
 * @internal
 */
export function scrubStackText(text: string): string {
  const out: string[] = [];
  const lines = text.split('\n');
  const spans = dataSpans(lines);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string;
    // Node's decorated header (round 15): the stack of an error thrown in code compiled from a named file (vm with a `filename`, a
    // module's SyntaxError) starts with `<file>:<line>`, then the source line and a caret. A location, scrubbed as a frame's is.
    const header = index === 0 ? NODE_DECORATED_HEADER.exec(line) : null;
    if (header !== null) {
      out.push(`${scrubFramePath(header[1] as string)}:${header[2]}`);
      continue;
    }
    // formatStack's ` debugId=<id>` suffix is set aside first (round 15): left on, the line no longer ends in `)`, so the whole site
    // went through the URL sanitizer, whose redaction of a sensitive LAST query parameter swallowed the `:line:col)` after it.
    // A CRLF stack (a Windows / Bun source): the `\r` is set aside too, else it ends the site and the line is scrubbed as a whole, losing its `)`.
    const cr = line.endsWith('\r') ? '\r' : '';
    const suffix = DEBUG_ID_SUFFIX.exec(cr === '' ? line : line.substring(0, line.length - 1));
    const body =
      suffix === null ? line.substring(0, line.length - cr.length) : line.slice(0, suffix.index);
    const v8 = V8_FRAME_LINE.exec(body);
    const openFn =
      v8 === null ? undefined : openDataSiteFunction(v8[2] as string, spans.bodyFollows(index));
    if (v8 !== null && openFn !== undefined) {
      const end = spans.spanEnd(index, openFn !== '');
      out.push(
        `${v8[1]}${openFn === '' ? '' : `${openFn} (`}${REDACTED_DATA}${openFn === '' ? '' : ')'}`,
      );
      index = end;
      continue;
    }
    const scrubbed = scrubFrameLine(body);
    out.push(scrubbed === undefined ? line : `${scrubbed}${suffix?.[0] ?? ''}${cr}`);
  }
  return out.join('\n');
}

/**
 * The most text {@link scrubStackTextBounded} reads: 1 MiB, 16x the 64 KiB a description keeps. A scrub is linear, but a 50 MB description
 * scrubbed whole was 36x slower than one cut first (round 21), so the input of a larger text is cut at this bound.
 */
export const SCRUB_INPUT_LIMIT = 1024 * 1024;

// An `fn@<local path>` location (POSIX or Windows drive; `file://` holds `://`): cut inside its root prefix it no longer matches the app root, so it would ship raw.
const LOCAL_LOCATION = /@\s*(?:[\\/]|[A-Za-z]:[\\/])/;

// A line that starts like Node's decorated header (a local path; only the first line of a stack can be one).
const HEADER_PATH_START = /^(?:file:\/\/|\/|[A-Za-z]:[\\/])/;

// A line that may OPEN a `data:` span: a frame (`    at …`, or `fn@…`) naming a `data:` location. Deliberately loose: over-matching only drops more.
// (`[^\n]`, not `.`: a `\r` or U+2028 inside the line is whitespace the scrubber's own opener test accepts, e.g. `at f (\u2028data:`.)
// The `fn@data:` form is the scrubber's own separator test, so a message line holding an `@` and a `data:` (an e-mail address) is none.
const DATA_FRAME_LINE = /^\s+at [^\n]*data:/i;

/**
 * {@link scrubStackText} for a text of any size, scrubbed BEFORE it is cut to a length cap (#688): a cut taken first can land inside a multi-line
 * `data:` body whose closer lies past it, and the body lines left at the cut are then read as the stack's own trailing frames.
 * A text within `limit` (default {@link SCRUB_INPUT_LIMIT}) is scrubbed whole. A longer one is read only up to the bound, FAIL-CLOSED: its span structure
 * is unknowable past the cut, so a frame line the cut splits and everything from the first line that may open a `data:` span is dropped (frames are lost, body text never ships;
 * the same rule as an unclosed span, #681). An opener is ANY line naming `data:`, even the redacted marker: the scrubber itself reads a
 * redacted-looking `data:` followed by a body as open, so a text already scrubbed and still over the bound loses its frames from the first
 * redacted one (never leaks).
 */
export function scrubStackTextBounded(text: string, limit = SCRUB_INPUT_LIMIT): string {
  if (text.length <= limit) return scrubStackText(text);
  const lines = cutAt(text, limit).split('\n');
  // The line the cut splits is dropped when the scrubber would have scrubbed it whole (a frame: a URL cut inside its `user:password` no longer
  // parses as one, so its prefix would ship); a message line is left alone by the scrubber, so cutting it costs nothing. The FIRST line may be
  // Node's decorated header (`<file>:<line>`, scrubbed as a path only when it ends in the line): the part the cut left is scrubbed as a path
  // (a message that starts with `/` is left readable: its title survives).
  const split = lines[lines.length - 1] as string;
  const scrubbedSplit = scrubFrameLine(split);
  if (scrubbedSplit !== undefined) {
    // A V8 frame or any line holding a URL is dropped (a cut inside `user:password` leaves a prefix no scrub can recognise). Another
    // `fn@location` shape (`admin@example.com: …` in a message reads as one) is kept as the scrubber would write it, so a long message's title survives.
    if (AT_LINE.test(split) || split.includes('://') || LOCAL_LOCATION.test(split)) lines.pop();
    else lines[lines.length - 1] = scrubbedSplit;
  } else if (lines.length === 1 && HEADER_PATH_START.test(split)) {
    // Only the first word, which is all a header path is when it holds no space: a message that merely starts with `/` keeps its text.
    // Accepted residual: a header path WITH a space (`/home/u/my project/…`) cut by the bound is a one-line text of 8 KiB / 1 MiB, almost always
    // a message; only a directory-name fragment past its first word can then stay (a path and a message cannot be told apart here).
    const space = split.search(/\s/);
    lines[0] =
      space < 0
        ? scrubFramePath(split)
        : scrubFramePath(split.slice(0, space)) + split.slice(space);
  }
  const open = lines.findIndex(
    (line) => DATA_FRAME_LINE.test(line) || dataFrameSeparator(line) >= 0,
  );
  return scrubStackText((open < 0 ? lines : lines.slice(0, open)).join('\n'));
}

/**
 * `kept`, a text just cut for a length cap, without a partial redaction marker at its end (#688): `data:%3Cred` is not the marker, and
 * reads as an unredacted `data:` url. A trailing proper prefix of the marker (from its `data:`) is dropped.
 */
export function withoutPartialRedaction(kept: string): string {
  const at = kept.lastIndexOf('data:');
  const tail = at < 0 ? '' : kept.slice(at);
  return at >= 0 && tail.length < REDACTED_DATA.length && REDACTED_DATA.startsWith(tail)
    ? kept.slice(0, at)
    : kept;
}

// Node's decorated header: a LOCAL file (a `file://` URL, an absolute POSIX or Windows path) and a line, alone on the line.
const NODE_DECORATED_HEADER = /^((?:file:\/\/|\/|[A-Za-z]:[\\/])\S.*?):(\d+)$/;

// What formatStack appends to a frame that has a debug-ID.
const DEBUG_ID_SUFFIX = / debugId=\S+$/;

/** One frame line scrubbed ({@link scrubStackText}); `undefined` when it is not a frame line (a message line, left alone). */
function scrubFrameLine(line: string): string | undefined {
  const v8 = V8_FRAME_LINE.exec(line);
  if (v8 !== null) {
    const site = v8[2] as string;
    const open = locationOpen(site);
    return open !== -1 && site.endsWith(')')
      ? `${v8[1]}${site.slice(0, open)} (${scrubLocation(site.slice(open + 2, -1))})`
      : `${v8[1]}${scrubLocation(site)}`;
  }
  const dataAt = dataFrameSeparator(line);
  if (dataAt >= 0) return `${line.slice(0, dataAt)}@${scrubLocation(line.slice(dataAt + 1))}`;
  const at = AT_FRAME_LINE.exec(line);
  return at !== null ? `${at[1]}@${scrubLocation(at[2] as string)}` : undefined;
}

/** Render scrubbed frames back into a stack string (one `at fn (file:line:col)` line per frame). A frame
 *  carrying a source-map debug-ID gets an additive ` debugId=<id>` suffix (the server ignores or joins on it). */
export function formatStack(frames: StackFrame[]): string {
  return frames
    .map((frame) => {
      const fn = frame.function ?? '<anonymous>';
      const location =
        frame.line !== undefined && frame.column !== undefined
          ? `${frame.file}:${frame.line}:${frame.column}`
          : `${frame.file}`;
      const debugId = frame.debugId !== undefined ? ` debugId=${frame.debugId}` : '';
      return `    at ${fn} (${location})${debugId}`;
    })
    .join('\n');
}

/**
 * The CALLER's frames, for a thrown value that never carried a stack of its own.
 *
 * JS throws non-Errors routinely — a string, a plain object, a rejected promise's value — and
 * `logException` accepts them. Those shipped `frames: []`, which costs more than a missing location:
 * the backend only emits grouping signatures when it has a top frame
 * (worker/crash/managed/common.py:88), so every occurrence became a NEW issue rather than another
 * event on an existing one.
 *
 * The SDK's own frames genuinely would describe the SDK rather than the fault — but strip those and
 * what remains is the application code that called us, which is exactly the fault site.
 *
 * `error` MUST be constructed inside `boundary` itself. Both paths below depend on it:
 *   - `Error.captureStackTrace(error, boundary)` removes every frame up to AND including `boundary`,
 *     so the SDK disappears however many helpers deep the capture happens to be. Measured 2026-08-26:
 *     Chromium, Firefox and WebKit all provide it.
 *   - Without it, the boundary is frame 0 by construction, so dropping exactly one frame is exact —
 *     and stays exact under minification, which any function-name matching would not.
 *
 * `sdkFrames` is how many SDK frames sit above the application in the fallback path (default 1: the
 * boundary itself). A boundary that is not the frame the Error is constructed in (the public wrapper that
 * calls the internal method) passes the real count.
 *
 * `Error.stackTraceLimit` is deliberately NOT raised. It is app-observable global state, and the
 * default (10 in V8) is ample for a location and a grouping signature; quietly mutating a global to
 * enrich our own telemetry is the kind of thing the SDK does not do to its host.
 */
export function callSiteFrames(
  error: Error,
  boundary: (...args: never[]) => unknown,
  parseStack: (stack: string) => StackFrame[],
  sdkFrames = 1,
): StackFrame[] {
  // Contained: `parseStack` is injected, and a report must never be lost to a parser that throws on
  // an engine whose stack format it did not expect. No frames is the pre-existing behaviour.
  try {
    const capture = (Error as { captureStackTrace?: (target: object, fn: unknown) => void })
      .captureStackTrace;
    if (typeof capture === 'function') {
      // Into a plain holder, never `error`: JavaScriptCore does not re-capture an Error that already has
      // a stack, so frame 0 stayed an SDK frame there. A fresh object has nothing to keep.
      const holder: { stack?: string } = {};
      capture(holder, boundary);
      return parseStack(holder.stack ?? '');
    }
    return parseStack(error.stack ?? '').slice(sdkFrames);
  } catch {
    return [];
  }
}

/**
 * The raw call-site stack, captured NOW, for a report that is built later. An adapter's report can be HELD until a launch in flight
 * settles, and by then the application's frames are gone from the live stack; this keeps them. `boundary` is the adapter's public entry
 * (every frame up to and including it is dropped); `sdkFrames` is the fallback for engines without `Error.captureStackTrace`
 * (frames above the application, counted from the caller of this helper). Undefined when the engine gives nothing; never throws.
 * @internal shared by the adapters; not part of the public API.
 */
export function captureCallSiteStack(
  boundary: (...args: never[]) => unknown,
  sdkFrames = 1,
): string | undefined {
  try {
    const capture = (Error as { captureStackTrace?: (target: object, fn: unknown) => void })
      .captureStackTrace;
    if (typeof capture === 'function') {
      const holder: { stack?: unknown } = {};
      capture(holder, boundary);
      return typeof holder.stack === 'string' ? holder.stack : undefined;
    }
    const stack = new Error().stack;
    if (typeof stack !== 'string') return undefined;
    const lines = stack.split('\n');
    if (lines[0] !== undefined && !/^\s*at |@/.test(lines[0])) lines.shift(); // a V8-style header; engines without captureStackTrace usually have none
    return lines.slice(sdkFrames + 1).join('\n');
  } catch {
    return undefined;
  }
}
