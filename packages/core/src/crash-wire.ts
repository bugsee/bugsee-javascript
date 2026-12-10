// What crash.json is written from. Two guarantees every report path needs, whoever last touched the crash (a `before` or `after`
// handler, a forwarded renderer report, a recovery marker): the crash SERIALISES (a cycle, a BigInt, a throwing toJSON or getter
// made assembly throw, and the whole report was lost), and it has the SHAPE the worker reads (`crash/javascript.py` and
// `crash/managed/common.py` call `.get` on the exception and each cause, iterate the frames, and `.encode()` the name, the reason
// and the frame trace: a string exception, a frame that is not an object or a numeric trace raised there, and the crash was never
// processed). Runtime-portable, pure.
import { ArrayIsArray } from '@bugsee/util';
import { jsonTree } from './bounded-json';
import type { CrashException, CrashFrame, CrashJson } from './crash';
import { listLength } from './list-snapshot';
import { messageText } from './text-bound';

/** Whether `value` is an array; a revoked Proxy counts (a list that cannot be read: its snapshot is none). Never throws. */
const isArray = (value: unknown): boolean => {
  try {
    return ArrayIsArray(value);
  } catch {
    return true;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !isArray(value);

/** `owner[key]`, or `undefined` when it cannot be read (a throwing getter, a Proxy trap). */
const peek = (owner: unknown, key: string | number): unknown => {
  try {
    return (owner as Record<string | number, unknown>)[key];
  } catch {
    return undefined;
  }
};

/**
 * How many links a stripped crash keeps IN ALL (the exception, its causes, its suppressed links, theirs): the worker reads 16. A TOTAL, not
 * a depth: `suppressed: [e, e]` down a chain is 2^depth links when only the depth is bounded (round 15: a host out of memory).
 */
const MAX_LINKS = 64;
/** How many frames of one link a stripped crash keeps (the stack trace limit is 10 by default; this bounds a hostile list). */
const MAX_FRAMES = 256;
/** How many entries of one link's frame list are looked at for them (a list of a million non-frames is not walked). */
const MAX_FRAME_SCAN = 4 * MAX_FRAMES;
/**
 * How many entries of one link's `suppressed` list are looked at for links (round 16: a hole or a primitive takes no link from the
 * budget, so a sparse list of length 2^32-1 was walked to its length, about 53 s; a Proxy of length 2^53 never ended).
 */
const MAX_LINK_SCAN = 4 * MAX_LINKS;
/** How deep `fitException` follows a cause (its input is a bounded JSON copy; this keeps the chain the worker reads). */
const MAX_CHAIN = 64;

const isNative = (crash: unknown): boolean =>
  peek(crash, 'exception_type') === 'native' || peek(crash, 'ndkCrash') === true;

/** The fields of a frame's `data` and the type of each (what the worker reads). */
const DATA_FIELDS: Readonly<Record<string, string>> = {
  source: 'string',
  member: 'string',
  line: 'number',
  column: 'number',
};

/** The typed `data` of a frame: only its source, member, line and column, each of its type. */
function strippedData(data: Record<string, unknown>): NonNullable<CrashFrame['data']> {
  const out: Record<string, unknown> = {};
  for (const key in DATA_FIELDS) {
    const value = peek(data, key);
    if (typeof value === DATA_FIELDS[key]) out[key] = value;
  }
  return out;
}

/** A frame's STRUCTURAL fields (no locals, no source lines); `undefined` for what is not a frame with a string trace. */
function strippedFrame(frame: unknown): CrashFrame | undefined {
  if (!isRecord(frame)) return undefined;
  const trace = peek(frame, 'trace');
  if (typeof trace !== 'string') return undefined;
  const out: CrashFrame = { trace, user: peek(frame, 'user') === true };
  const data = peek(frame, 'data');
  if (isRecord(data)) out.data = strippedData(data);
  const debugId = peek(frame, 'debug_id');
  if (typeof debugId === 'string') out.debug_id = debugId;
  if (peek(frame, 'hidden') === true) out.hidden = true;
  if (peek(frame, 'origin') === 'call') out.origin = 'call';
  return out;
}

// Each list's length is read ONCE (`listLength`, round 17: a Proxy answers each read of it as it likes), its entries lazily and guarded
// (`peek`): a walk that ends early (the frame or link budget) never reads past where it stopped.

function strippedFrames(frames: unknown): CrashFrame[] {
  const out: CrashFrame[] = [];
  const scan = listLength(frames, MAX_FRAME_SCAN);
  for (let i = 0; i < scan && out.length < MAX_FRAMES; i += 1) {
    const frame = strippedFrame(peek(frames, i));
    if (frame !== undefined) out.push(frame);
  }
  return out;
}

type StrippedException = CrashException & { suppressed?: StrippedException[] };

/** What one stripping may still take: links in all ({@link MAX_LINKS}), and the links already taken (each object once: a cycle, a DAG). */
interface Strip {
  links: number;
  readonly seen: Set<object>;
}

function strippedException(value: unknown, strip: Strip): StrippedException | undefined {
  if (!isRecord(value) || strip.links <= 0 || strip.seen.has(value)) return undefined;
  strip.seen.add(value);
  strip.links -= 1;
  const name = peek(value, 'name');
  const out: StrippedException = {
    name: typeof name === 'string' ? name : 'Error',
    frames: strippedFrames(peek(value, 'frames')),
  };
  const cause = strippedException(peek(value, 'cause'), strip);
  if (cause !== undefined) out.cause = cause;
  if (peek(value, 'display_only') === true) out.display_only = true;
  const suppressed = peek(value, 'suppressed');
  if (isArray(suppressed)) {
    const kept: StrippedException[] = [];
    // A million entries are not walked: the loop ends with the budget, or at the scan cap (holes and primitives take no link).
    const scan = listLength(suppressed, MAX_LINK_SCAN);
    for (let i = 0; i < scan && strip.links > 0; i += 1) {
      const link = strippedException(peek(suppressed, i), strip);
      if (link !== undefined) kept.push(link);
    }
    out.suppressed = kept;
  }
  return out;
}

/**
 * The CONTENT-STRIPPED copy of a JavaScript crash: the exception's name and frames, and the same of every link of its cause chain
 * (and of its suppressed links); never a reason, a domain, a frame's locals or source lines, nor any other field. What the worker
 * groups on without a reason (`sha1_noreason`: each link's name and location) is unchanged, so a report sent with it joins the
 * issue of the full report rather than opening a new one. `undefined` for a native crash and for what is not a crash with an
 * exception. Reads guarded; never throws.
 * @internal
 */
export function strippedCrash(crash: unknown): CrashJson | undefined {
  if (!isRecord(crash) || isNative(crash)) return undefined;
  const exception = strippedException(peek(crash, 'exception'), {
    links: MAX_LINKS,
    seen: new Set(),
  });
  if (exception === undefined) return undefined;
  return {
    exception_type: 'error',
    ndkCrash: false,
    handled: peek(crash, 'handled') === true,
    exception,
  };
}

/** A path in the crash, built only when it is told (a valid entry of a 100k-node copy builds none). */
type Path = () => string;

/** How many fixes a diagnostic names; the rest are counted. */
const MAX_TOLD = 32;

/** The fixes of one crash: the first {@link MAX_TOLD} named, the rest counted (a list of a million bad frames is not a million paths). */
class Fixes {
  readonly named: string[] = [];
  more = 0;
  add(text: Path): void {
    if (this.named.length < MAX_TOLD) this.named.push(text());
    else this.more += 1;
  }
  get empty(): boolean {
    return this.named.length === 0;
  }
  toString(): string {
    return this.more > 0 ? `${this.named.join(', ')} and ${this.more} more` : this.named.join(', ');
  }
}

/** Delete `owner[key]` when it is present, not null, and fails `ok`; records the path. */
function fit(
  owner: Record<string, unknown>,
  key: string,
  ok: (value: unknown) => boolean,
  path: Path,
  fixed: Fixes,
): void {
  const value = owner[key];
  if (value != null && !ok(value)) {
    delete owner[key];
    fixed.add(() => `${path()}.${key}`);
  }
}

const isString = (value: unknown): boolean => typeof value === 'string';

/** The optional fields of a frame and the type of each (`object`: a record). */
const FRAME_FIELDS: Readonly<Record<string, string>> = {
  user: 'boolean',
  hidden: 'boolean',
  debug_id: 'string',
  origin: 'string',
  variables: 'object',
  context: 'object',
  data: 'object',
};

/** Fit every field of `fields` in `owner` to its type. */
function fitFields(
  owner: Record<string, unknown>,
  fields: Readonly<Record<string, string>>,
  path: Path,
  fixed: Fixes,
): void {
  for (const key in fields) {
    const kind = fields[key];
    fit(owner, key, (v) => (kind === 'object' ? isRecord(v) : typeof v === kind), path, fixed);
  }
}

/** Fit one frame (a record with a string trace, checked by the caller) in place. */
function fitFrame(frame: Record<string, unknown>, path: Path, fixed: Fixes): void {
  fitFields(frame, FRAME_FIELDS, path, fixed);
  if (isRecord(frame.data)) fitFields(frame.data, DATA_FIELDS, () => `${path()}.data`, fixed);
}

/** Keep the entries of `list` that `keep` accepts (fitting each), recording how many were left out. */
function fitList(
  list: unknown[],
  keep: (entry: unknown, path: Path) => boolean,
  path: Path,
  fixed: Fixes,
): unknown[] {
  const kept = list.filter((entry, index) => keep(entry, () => `${path()}[${index}]`));
  if (kept.length < list.length)
    fixed.add(() => `${path()}: ${list.length - kept.length} of ${list.length} entries`);
  return kept;
}

/** Fit one exception link (a record, checked by the caller) in place. */
function fitException(
  link: Record<string, unknown>,
  path: Path,
  fixed: Fixes,
  depth: number,
): void {
  if ('name' in link && typeof link.name !== 'string') {
    // null too (round 15): the worker formats it; absent stays absent
    link.name = 'Error';
    fixed.add(() => `${path()}.name (sent as "Error")`);
  }
  fit(link, 'reason', isString, path, fixed);
  fit(link, 'domain', isString, path, fixed);
  if ('frames' in link && !ArrayIsArray(link.frames)) {
    link.frames = []; // `common._get_crash_location` iterates `exception.get('frames', [])`: null raises there too
    fixed.add(() => `${path()}.frames`);
  } else if (ArrayIsArray(link.frames)) {
    link.frames = fitList(
      link.frames,
      (frame, at) => {
        if (!isRecord(frame) || typeof frame.trace !== 'string') return false;
        fitFrame(frame, at, fixed);
        return true;
      },
      () => `${path()}.frames`,
      fixed,
    );
  }
  const linked = (entry: unknown, at: Path): boolean => {
    if (!isRecord(entry)) return false;
    fitException(entry, at, fixed, depth + 1);
    return true;
  };
  if (link.cause != null) {
    if (!isRecord(link.cause)) {
      delete link.cause;
      fixed.add(() => `${path()}.cause`);
    } else if (depth + 1 >= MAX_CHAIN) {
      delete link.cause;
      fixed.add(() => `${path()}.cause (too deep)`);
    } else {
      fitException(link.cause, () => `${path()}.cause`, fixed, depth + 1);
    }
  }
  if (link.suppressed != null) {
    if (!ArrayIsArray(link.suppressed)) {
      delete link.suppressed;
      fixed.add(() => `${path()}.suppressed`);
    } else {
      link.suppressed = fitList(link.suppressed, linked, () => `${path()}.suppressed`, fixed);
    }
  }
}

/** The first line of the message of a thrown value, for a one-line diagnostic (V8 explains a cycle over three lines). Guarded, bounded. */
const messageOf = (error: unknown): string => messageText(error).split('\n')[0] as string;

/**
 * What crash.json is written from: a JSON copy of `crash` that serialises and has the shape the worker reads, or `undefined` when
 * no crash.json is sent. Never throws; what it fixes is told ONCE through `told` (absent: silent, the recovery marker's encoding).
 * - Not an object: `undefined`, untold (assembly tells that itself).
 * - Cannot be serialised: the {@link strippedCrash} of it (names and frames, no content), or none when it has no exception.
 * - A native crash (`exception_type: 'native'`): passed through (the worker reads only its `minidumpFile`).
 * - A JavaScript crash whose `exception` is not an object: not sent.
 * - Every nested part of the wrong type is left out: a frame that is not an object with a string `trace`, a frame field, the
 *   reason, the domain, a cause or suppressed link that is not an object; a `frames` that is not a list is sent as `[]`, an
 *   exception name that is not a string as `"Error"`. `null` is absent and stays.
 * @internal
 */
export function wireCrash(
  crash: unknown,
  told?: (text: string) => void,
): Record<string, unknown> | undefined {
  if (!isRecord(crash)) return undefined;
  let copy: unknown;
  try {
    // In BOUNDED work (`jsonTree`: JSON's copy, under a budget of nodes, characters and depth): JSON.stringify re-expands a shared part
    // every time it is referenced, so `suppressed: [e, e]` down a chain, or a getter that returns a fresh object on every read, never
    // ended (round 15: a host out of memory). Over the budget is "cannot be serialised": the stripped copy below.
    copy = jsonTree(crash);
  } catch (error) {
    const stripped = strippedCrash(crash);
    told?.(
      `Report crash cannot be serialised (${messageOf(error)}): ${stripped !== undefined ? 'sent stripped to its exception names and frames' : 'not sent'}`,
    );
    return stripped as Record<string, unknown> | undefined;
  }
  if (!isRecord(copy)) {
    told?.('Report crash is not an object once serialised: not sent');
    return undefined;
  }
  if (isNative(copy)) return copy;
  if (!isRecord(copy.exception)) {
    told?.("Report crash's exception is not an object: not sent");
    return undefined;
  }
  const fixed = new Fixes();
  fitException(copy.exception, () => 'exception', fixed, 0);
  if (
    copy.signatures != null &&
    !(ArrayIsArray(copy.signatures) && copy.signatures.every(isString))
  ) {
    delete copy.signatures; // the worker appends its own to it: `crash.get('signatures', []) + signatures`
    fixed.add(() => 'signatures');
  }
  if (!fixed.empty) told?.(`Report crash does not fit crash.json, parts left out: ${fixed}`);
  return copy;
}
