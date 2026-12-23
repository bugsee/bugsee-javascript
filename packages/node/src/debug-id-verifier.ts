import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import type { RegistrationVerifier } from '@bugsee/core';
import { MathMin, ObjectAssign } from '@bugsee/util';
import { resolveFramePath } from './source-context';

// #185. Under `--enable-source-maps` a debug-ID registration's top frame may have been mapped to an ORIGINAL file
// (`src/main.js`) instead of the stamped bundle. The bundle a registration belongs to is proven by the file
// itself: `sourcemaps inject` leaves `//# debugId=<id>` in its tail (same marker the bundler plugin reads, see
// `bundler-plugin-core/src/debug-ids.ts`; duplicated here because node must not depend on the build tooling), so a
// registration is genuine only if its top-frame file still carries that id. Core cannot read files; node supplies this.

const MARKER = '//# debugId=';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Bun's bundler form: exactly 32 hex chars, not followed by more hex or a hyphen. */
const SIMPLE_RE = /^[0-9a-f]{32}(?![0-9a-f-])/i;
const TAIL_BYTES = 16 * 1024;
/** A registration's file does not change during a process, so answers are cached (bounded; emptied when full). */
const CACHE_MAX = 4096;
const STAMP_MTIME_SLACK_MS = 1000;

/**
 * The LAST `//# debugId=` stamp in `content`, as the pipeline's canonical id (dashed, lower-case), or undefined.
 * Two spellings are read: inject's hyphenated UUID (a fixed 36-char window, like the CLI) and Bun's bundler form, a
 * bare 32-hex run in UPPER case (#662; same normalization as `normalizeDebugId` in the bundler plugin). The 32-hex
 * run must be the whole hex/hyphen run, so a 33-hex or `hex-` run is refused rather than truncated.
 */
export function readStampedDebugId(content: string): string | undefined {
  const at = content.lastIndexOf(MARKER);
  if (at === -1) {
    return undefined;
  }
  const rest = content.slice(at + MARKER.length).trimStart();
  const dashed = rest.slice(0, 36).toLowerCase();
  if (UUID_RE.test(dashed)) {
    return dashed;
  }
  const simple = SIMPLE_RE.exec(rest)?.[0]?.toLowerCase();
  return simple === undefined
    ? undefined
    : `${simple.slice(0, 8)}-${simple.slice(8, 12)}-${simple.slice(12, 16)}-${simple.slice(16, 20)}-${simple.slice(20)}`;
}

function readTail(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const length = MathMin(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * The filesystem paths a scrubbed frame `file` may denote, most literal first.
 *
 * Core's scrubber strips `file://` without decoding a url that is NOT under the app root, so such an ESM frame arrives percent-encoded and may
 * carry the import's `?v=1` / `#hash`: `/…/my%20app/dist/a.mjs` (posix), `/C:/app/dist/a.mjs` (Windows). A file UNDER the app root
 * arrives decoded (`./dist/my chunk.mjs?v=1`; a `?`, `#`, `%` or `\` in the remainder keeps every segment encoded, #660). The literal path is tried first (a file
 * really named `a%20b`), then the decoded reading with the query/hash stripped, then the stripped literal.
 */
function candidatePaths(file: string, appRoot: string): string[] {
  if (file.startsWith('file://')) {
    return [fileURLToPath(file)];
  }
  const candidates = [resolveFramePath(file, appRoot)];
  const bare = file.replace(/[?#].*$/, '');
  let decoded: string | undefined;
  try {
    // An absolute posix/`/C:/` path goes through the file-URL reading (it also yields `C:\…` on a win32 host); a
    // relative one is a plain percent-decode.
    decoded = file.startsWith('/')
      ? fileURLToPath(`file://${bare}`)
      : resolveFramePath(decodeURIComponent(bare), appRoot);
  } catch {
    // a literal `%` / `%2F` in a real name is not a valid encoding; the literal path stands
  }
  if (decoded !== undefined) {
    candidates.push(decoded);
  }
  if (bare !== file) {
    candidates.push(resolveFramePath(bare, appRoot));
  }
  return candidates;
}

/** Errors that mean "there is no such file" (a stable answer), as opposed to a transient EMFILE / EACCES / EIO. */
const NO_SUCH_FILE = new Set([
  'ENOENT',
  'ENOTDIR',
  'ENAMETOOLONG',
  'EISDIR',
  'EINVAL',
  'ERR_INVALID_ARG_VALUE', // a NUL byte (a decoded `%00`) in the path
]);

/**
 * A {@link RegistrationVerifier}: true only when `file` (a scrubbed frame path: absolute, app-relative `./x`, a
 * URL-encoded ESM path or a `file://` URL) exists and ends with the registered debug-id stamp. Any failure (missing
 * file, bad URL) is a rejection, never a throw: a registration that cannot be proven is not joined on. Definitive
 * answers are cached per (file, id), so a report costs no file I/O after the first; an INCONCLUSIVE one (a transient
 * read error such as EMFILE) is not cached and is asked again next time.
 */
export function createStampedBundleVerifier(
  options: { appRoot?: string; readTail?: (path: string) => string } = {},
): RegistrationVerifier {
  const read = options.readTail ?? readTail;
  const cache = new Map<string, boolean>();
  /** true / false when definitive, undefined when a transient error stopped the check. */
  const check = (file: string, debugId: string): boolean | undefined => {
    const wanted = debugId.toLowerCase();
    let transient = false;
    // Every distinct reading is tried and ANY carrying the id accepts: a mapped original file never carries the
    // stamp, so a wrong accept is impossible, while an unrelated file sitting at the literal reading (`a%20b.mjs`
    // next to the stamped `a b.mjs`) must not hide the genuine one.
    for (const path of new Set(candidatePaths(file, options.appRoot ?? process.cwd()))) {
      try {
        if (readStampedDebugId(read(path)) === wanted) {
          return true;
        }
      } catch (error) {
        // not openable under this reading; try the next
        const code = (error as { code?: unknown }).code;
        if (typeof code !== 'string' || !NO_SUCH_FILE.has(code)) {
          transient = true;
        }
      }
    }
    return transient ? undefined : false;
  };
  return (file, debugId) => {
    const key = `${file}\0${debugId}`;
    const hit = cache.get(key);
    if (hit !== undefined) {
      return hit;
    }
    let verdict: boolean | undefined;
    try {
      verdict = check(file, debugId);
    } catch {
      verdict = undefined; // a malformed file URL / cwd failure: reject now, ask again later
    }
    if (verdict === undefined) {
      return false;
    }
    if (cache.size >= CACHE_MAX) {
      cache.clear();
    }
    cache.set(key, verdict);
    return verdict;
  };
}

/**
 * #649: the debug id a SCRIPT carries in its own `//# debugId=` tail, by its `file://` url (a CPU-profile `callFrame.url`).
 * Unlike a crash frame, a profile frame is never source-mapped by the runtime (`--enable-source-maps` does not touch it), so a
 * registration whose top frame was mapped to an original file (and rejected by {@link createStampedBundleVerifier}) leaves the
 * script without an id although the stamp is right there. Answers `undefined` for anything but a local `file://` url, an
 * unstamped or missing file, or one written after the process started; definitive answers are cached (bounded), a transient read error is not.
 */
export function createStampedDebugIdReader(
  options: {
    readTail?: (path: string) => string;
    /** Default `node:url`'s `fileURLToPath` (injectable: on Windows it accepts a host, which the posix one refuses). */
    fileUrlToPath?: (url: URL) => string;
    /** What the reader checks before opening a file (default `statSync`, applied when `readTail` is not injected). */
    statFile?: (path: string) => { isFile(): boolean; mtimeMs: number };
    /** Epoch ms and seconds since start (default `Date.now` and `process.uptime`): the process start is the difference. */
    clock?: { now(): number; uptimeSeconds(): number };
  } = {},
): (fileUrl: string) => string | undefined {
  const toPath = options.fileUrlToPath ?? fileURLToPath;
  const stat = options.statFile ?? (options.readTail === undefined ? statSync : undefined);
  const clock = options.clock ?? { now: () => Date.now(), uptimeSeconds: () => process.uptime() };
  const startedAtMs = clock.now() - clock.uptimeSeconds() * 1000;
  const readFile = options.readTail ?? readTail;
  const read = (path: string): string => {
    if (stat === undefined) {
      return readFile(path);
    }
    const info = stat(path);
    // Only a regular file is opened (`open` on a FIFO would block until a writer appears).
    if (!info.isFile()) {
      throw ObjectAssign(new Error('not a regular file'), { code: 'EISDIR' });
    }
    // A file written AFTER this process started is not what it loaded (a rebuild or a deploy over a running app): its stamp would
    // name another build's source map. This is a best effort on the modification time: a copy that KEEPS an old mtime (rsync -a,
    // cp -p, tar) is not seen. A second of slack absorbs a build clock that ran slightly ahead of this one.
    if (info.mtimeMs > startedAtMs + STAMP_MTIME_SLACK_MS) {
      throw ObjectAssign(new Error('written after the process started'), { code: 'ENOENT' });
    }
    const text = readFile(path);
    // Replaced between the check and the read (a deploy racing this report): what was read may be the new file. Not cached.
    if (stat(path).mtimeMs !== info.mtimeMs) {
      throw ObjectAssign(new Error('changed while being read'), { code: 'EBUSY' });
    }
    return text;
  };
  /**
   * A definitive answer per url (the QUERY and HASH kept: `app.mjs?v=2` and `app.mjs#b` are other module instances than `?v=1` / `#a`, so
   * each is its own entry and meets the written-after-start check on ITS first read). A stamp already answered stays while the entry
   * does: the frames in the profile are the script that was LOADED, and a later change of the file on disk does not change which build
   * they belong to. Known limit: a CommonJS module reloaded through `delete require.cache[file]` keeps the same url (and so its old id).
   * The cache is bounded and emptied when full, after which a url is judged afresh.
   */
  const cache = new Map<string, string | null>();
  return (fileUrl) => {
    let path: string;
    try {
      const url = new URL(fileUrl);
      // A local path only (WHATWG already folds file://localhost/ to an empty host): on Windows `fileURLToPath` turns a host into a UNC path, which would be read over the network.
      if (url.protocol !== 'file:' || url.hostname !== '') {
        return undefined;
      }
      path = toPath(url); // drops ?query / #hash and decodes
    } catch {
      return undefined; // not a file url: a bare path, a malformed escape
    }
    const hit = cache.get(fileUrl);
    if (hit !== undefined) {
      return hit ?? undefined;
    }
    let id: string | null;
    try {
      id = readStampedDebugId(read(path)) ?? null;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code !== 'string' || !NO_SUCH_FILE.has(code)) {
        return undefined; // transient: ask again next time
      }
      id = null;
    }
    if (cache.size >= CACHE_MAX) {
      cache.clear();
    }
    cache.set(fileUrl, id);
    return id ?? undefined;
  };
}
