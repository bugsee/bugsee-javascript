import type { FrameEnricher, StackFrame } from '@bugsee/core';
import { composeFrameEnrichers, isGenuineError, parseLocation } from '@bugsee/core';
import { sanitizeLocationUrl } from '@bugsee/protocol';
import { NumberIsFinite, ObjectHasOwn } from '@bugsee/util';

// Context for an error the browser reports WITHOUT a stack, so the report is more than "TypeError at Unknown location".
//
// The case that motivated it is a failed dynamic `import()` (a lazy route chunk that 404s, or whose connection drops):
//  - Safari rejects with a bare `TypeError: Importing a module script failed.` — no stack, no URL, and `window.onerror` never
//    fires. Chrome ("Failed to fetch dynamically imported module: <url>") and Firefox ("error loading dynamically imported
//    module: <url>") name the module in the MESSAGE but still ship no frames.
//  - JavaScriptCore attaches `sourceURL` / `line` / `column` to a SyntaxError or an evaluation error instead of a stack.
// Both are recoverable from what the page still has: the message, the error's own location fields and the Resource Timing
// buffer (a failed module fetch leaves an entry whose transfer and body sizes are zero). Everything here is best-effort and
// pure reads: it never throws and never invents a module it cannot point at.
// Known limit: the Resource Timing buffer holds 250 entries and stops recording when full, so in a long-lived page "recent"
// scripts can be the oldest ones and a late failure may leave no entry; the module is then reported unknown, never guessed.

const SAFARI_IMPORT_FAILED = /^importing a module script failed\.?$/i;
const CHROME_IMPORT_FAILED = /failed to fetch dynamically imported module:\s*(\S+)/i;
const FIREFOX_IMPORT_FAILED = /error loading dynamically imported module:?\s*(\S*)/i;

/**
 * How recent a failed-looking script entry must be to be blamed for a failure raised now. A rejection reaches the page within
 * moments of its fetch failing, so a short window keeps an older, unrelated failure (a retry loop, a 404 handled earlier) from
 * being named for a connection reset that left no entry of its own.
 */
const FAILED_ENTRY_MAX_AGE_MS = 10_000;
/** Successfully loaded scripts listed as "where the page was" — enough to name the current chunk, not a waterfall. */
const RECENT_SCRIPTS = 5;

/** The failed module's frame function. Frames of one unknown module share a file so they group together. */
export const IMPORT_FRAME_FUNCTION = 'import()';
/** Frame function when the module was GUESSED from the Resource Timing buffer (Safari), so a report never presents it as fact. */
export const INFERRED_IMPORT_FRAME_FUNCTION = 'import() [inferred]';
export const UNKNOWN_MODULE = '<unknown module>';

interface ResourceEntryLike {
  name: string;
  initiatorType?: string;
  startTime?: number;
  responseEnd?: number;
  transferSize?: number;
  encodedBodySize?: number;
  decodedBodySize?: number;
  responseStatus?: number;
}

export interface StacklessEnv {
  /** `performance.getEntriesByType('resource')` and `performance.now()`. */
  performance?: {
    getEntriesByType(type: string): unknown[];
    now(): number;
  };
  location?: { href: string; origin: string; pathname: string; hash: string };
  navigator?: { onLine?: boolean };
}

export interface ModuleLoadFailure {
  /** The module that failed, path-scrubbed; undefined when no source named it. */
  failedUrl?: string;
  /** Where the URL came from: the message ("message"), or the Resource Timing buffer ("timing", an inference). */
  source?: 'message' | 'timing';
  /** The last scripts that DID load, newest last — the chunk the page was running is among them. */
  recentScripts: string[];
}

/** One global read that a hostile getter cannot turn into a thrown error. */
function read<T>(key: 'performance' | 'location' | 'navigator'): T | undefined {
  try {
    return (globalThis as unknown as Record<string, T | undefined>)[key];
  } catch {
    return undefined;
  }
}

function hostEnv(): StacklessEnv {
  return {
    performance: read<StacklessEnv['performance']>('performance'),
    location: read<StacklessEnv['location']>('location'),
    navigator: read<StacklessEnv['navigator']>('navigator'),
  };
}

function scrub(url: string): string {
  return parseLocation(url).file ?? url;
}

function messageOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const message = (value as { message?: unknown }).message;
  return typeof message === 'string' ? message : undefined;
}

/** The module URL a Chrome/Firefox message names, `''` for Safari's nameless message, undefined when this is not an import failure. */
function importFailureMessage(message: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  if (SAFARI_IMPORT_FAILED.test(message.trim())) return '';
  const named = CHROME_IMPORT_FAILED.exec(message) ?? FIREFOX_IMPORT_FAILED.exec(message);
  return named === null ? undefined : (named[1] ?? '');
}

function scriptEntries(env: StacklessEnv): ResourceEntryLike[] {
  try {
    const entries = env.performance?.getEntriesByType('resource') ?? [];
    return entries.filter((entry): entry is ResourceEntryLike => {
      const e = entry as ResourceEntryLike;
      // `script` for a module import in Safari/Chrome, `other` for Firefox's module fetches.
      return (
        typeof e.name === 'string' &&
        (e.initiatorType === 'script' || e.initiatorType === 'other') &&
        /\.m?js(?:$|[?#])/i.test(e.name)
      );
    });
  } catch {
    return [];
  }
}

function sameOrigin(env: StacklessEnv, url: string): boolean {
  const origin = env.location?.origin;
  return origin !== undefined && url.startsWith(`${origin}/`);
}

/**
 * Did this fetch fail? A `responseStatus` of 4xx/5xx (Chrome, newer Safari) is decisive for any origin. Everything else is
 * limited to the page's own origin: a cross-origin entry without `Timing-Allow-Origin` reports zero sizes AND a zero status for
 * a SUCCESS too (an opaque response), so neither can be read as a failure there. For a same-origin entry a zero status or a
 * body of zero bytes with zero transfer is the signature of a failed request.
 */
function looksFailed(env: StacklessEnv, entry: ResourceEntryLike): boolean {
  if (typeof entry.responseStatus === 'number' && entry.responseStatus !== 0) {
    return entry.responseStatus >= 400;
  }
  if (!sameOrigin(env, entry.name)) return false;
  if (entry.responseStatus === 0) return true;
  return entry.transferSize === 0 && entry.encodedBodySize === 0 && entry.decodedBodySize === 0;
}

/**
 * Describe a failed dynamic import, or undefined when `value` is not one. Chrome/Firefox name the module in the message;
 * Safari does not, so the newest recent same-origin script entry that looks failed is named instead (flagged as inferred).
 */
export function detectModuleLoadFailure(
  value: unknown,
  env: StacklessEnv = hostEnv(),
): ModuleLoadFailure | undefined {
  const named = importFailureMessage(messageOf(value));
  if (named === undefined) return undefined;

  const entries = scriptEntries(env);
  const now = (() => {
    try {
      return env.performance?.now();
    } catch {
      return undefined;
    }
  })();
  const recentScripts = entries
    .filter((entry) => !looksFailed(env, entry))
    .slice(-RECENT_SCRIPTS)
    .map((entry) => scrub(entry.name));

  if (named !== '') {
    return { failedUrl: scrub(named), source: 'message', recentScripts };
  }
  // The entry that FAILED most recently: the buffer is ordered by start time, and an older request can finish after a newer one.
  const failed = entries
    .filter((entry) => looksFailed(env, entry))
    .filter(
      (entry) =>
        now === undefined ||
        entry.responseEnd === undefined ||
        now - entry.responseEnd <= FAILED_ENTRY_MAX_AGE_MS,
    )
    .reduce<ResourceEntryLike | undefined>(
      (latest, entry) =>
        latest === undefined || (entry.responseEnd ?? 0) >= (latest.responseEnd ?? 0)
          ? entry
          : latest,
      undefined,
    );
  return failed === undefined
    ? { recentScripts }
    : { failedUrl: scrub(failed.name), source: 'timing', recentScripts };
}

/**
 * The engine's own location for an error that has no stack: JavaScriptCore's `sourceURL` / `line` / `column`, else Firefox's
 * `fileName` (an Error) or `filename` (an XPCOM `Exception`, whose fields are prototype accessors) with `lineNumber` /
 * `columnNumber`. Firefox answers `''` / 0 for an exception raised by native code: that names nothing and is no location.
 *
 * Read ONLY off an engine error ({@link isEngineError}): an application object that merely has fields of those names (a rejected
 * `{ message, fileName: 'customers.csv', lineNumber }`, a record carried as a `cause`) is the application's data. As a frame it would
 * both group on it and ship it, past the rule that a cause object's contents are never sent.
 */
export function engineLocationFrame(value: unknown): StackFrame | undefined {
  if (!isEngineError(value)) return undefined;
  const v = value as Record<string, unknown>;
  const { sourceURL, line, column } = v;
  if (typeof sourceURL === 'string' && sourceURL !== '' && isLine(line)) {
    return located(sourceURL, line, column);
  }
  const file = typeof v.fileName === 'string' && v.fileName !== '' ? v.fileName : v.filename;
  const lineNumber = v.lineNumber;
  if (typeof file !== 'string' || file === '' || !isLine(lineNumber)) {
    return undefined;
  }
  return located(file, lineNumber, v.columnNumber);
}

/** The WebIDL tags of the errors the engine raises besides an Error: a DOMException, a Firefox XPCOM `Exception`. */
const WEBIDL_ERROR_TAGS: ReadonlySet<string> = new Set([
  '[object DOMException]',
  '[object Exception]',
]);

/**
 * Is `value` an error the ENGINE made, as opposed to an object that is merely error-shaped? A native Error of any realm or subclass
 * ({@link isGenuineError}: one that only SAYS `Error` through its own `Symbol.toStringTag` is a plain object), or a DOMException /
 * XPCOM `Exception`, whose tag WebIDL puts on the prototype: a tag the value holds itself is the application's. (A class that
 * declares that tag on its own prototype still passes: no engine check tells it apart.)
 */
function isEngineError(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const tag = Object.prototype.toString.call(value);
    if (tag === '[object Error]') return isGenuineError(value);
    return WEBIDL_ERROR_TAGS.has(tag) && !ObjectHasOwn(value, Symbol.toStringTag);
  } catch {
    return false; // a revoked proxy
  }
}

/** A line an engine names: a positive finite number (native code answers `0`). */
const isLine = (line: unknown): line is number =>
  typeof line === 'number' && NumberIsFinite(line) && line > 0;

function located(file: string, line: number, column: unknown): StackFrame {
  const frame = parseLocation(file);
  frame.line = line;
  if (typeof column === 'number' && NumberIsFinite(column) && column >= 0) frame.column = column;
  return frame;
}

/** The frame that stands for a failed import: the module when known, else one fixed placeholder so occurrences group. */
function importFrame(failure: ModuleLoadFailure): StackFrame {
  return {
    function: failure.source === 'timing' ? INFERRED_IMPORT_FRAME_FUNCTION : IMPORT_FRAME_FUNCTION,
    file: failure.failedUrl ?? UNKNOWN_MODULE,
  };
}

/**
 * The route the user is on: path plus a HASH ROUTE (`#/a/b`), run through the SDK's own address sanitizer so a token in the
 * path or the query is redacted by the same policy as the `url` trace. A fragment that is not a route (`#access_token=...`, the
 * usual carrier of an OAuth or magic-link secret) and any query string are dropped before the sanitizer ever sees them.
 */
export function pageOf(env: StacklessEnv): string | undefined {
  const loc = env.location;
  if (loc === undefined) return undefined;
  try {
    const hash = loc.hash.startsWith('#/') ? (loc.hash.split('?')[0] ?? '') : '';
    return sanitizeLocationUrl(`${loc.origin}${loc.pathname}${hash}`);
  } catch {
    return undefined;
  }
}

/** Frames for a stackless error, or `[]` when there is nothing to say. */
export function stacklessFrames(value: unknown, env: StacklessEnv = hostEnv()): StackFrame[] {
  try {
    const failure = detectModuleLoadFailure(value, env);
    if (failure !== undefined) return [importFrame(failure)];
    const located = engineLocationFrame(value);
    return located === undefined ? [] : [located];
  } catch {
    return [];
  }
}

/** A frame enricher that fills ONLY an empty stack, so a real stack and the async-origin enricher keep precedence. */
export function createStacklessFrameEnricher(env?: StacklessEnv): FrameEnricher {
  return (error, frames) => {
    if (frames.length > 0) return frames;
    const added = stacklessFrames(error, env);
    return added.length > 0 ? added : frames;
  };
}

/**
 * THE frame enricher for every browser-engine client (browser, webview, web/service worker, Electron renderer): the async-origin
 * enricher first when the platform records one (a platform rejection's call site), then the stackless context for what is still
 * empty (a failed dynamic import). One definition of the order, so a client that builds its own `createClient` cannot forget the
 * second half and ship `frames: []` for a failed `import()` reported through `logException`.
 */
export function createBrowserFrameEnricher(asyncOrigin?: FrameEnricher): FrameEnricher {
  // Never empty (the stackless enricher is always present), so the compose helper's `undefined` case cannot occur.
  return composeFrameEnrichers([
    ...(asyncOrigin !== undefined ? [asyncOrigin] : []),
    createStacklessFrameEnricher(),
  ]) as FrameEnricher;
}

/** Report-description lines for a failed import: which module, where the page was, what had just loaded, connectivity. */
export function describeStacklessContext(
  value: unknown,
  env: StacklessEnv = hostEnv(),
): string | undefined {
  try {
    const failure = detectModuleLoadFailure(value, env);
    if (failure === undefined) return undefined;
    const lines: string[] = [];
    if (failure.failedUrl === undefined) {
      lines.push('Failed module: unknown (the browser did not name it)');
    } else if (failure.source === 'timing') {
      lines.push(`Failed module: ${failure.failedUrl} (inferred from resource timing)`);
    } else {
      lines.push(`Failed module: ${failure.failedUrl}`);
    }
    const page = pageOf(env);
    if (page !== undefined) lines.push(`Page: ${page}`);
    const online = env.navigator?.onLine;
    if (typeof online === 'boolean') lines.push(`Online: ${online}`);
    if (failure.recentScripts.length > 0) {
      lines.push('Recently loaded scripts (newest last):');
      for (const script of failure.recentScripts) lines.push(`  ${script}`);
    }
    return lines.join('\n');
  } catch {
    return undefined;
  }
}
