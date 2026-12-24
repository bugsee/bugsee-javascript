import type { Mechanism, ReportingTriggerType } from '@bugsee/protocol';
import type { AttributeValue, IssueType, SeverityName } from '@bugsee/types';
import {
  ArrayIsArray,
  isThenable,
  ObjectEntries,
  ObjectFreeze,
  ObjectGetPrototypeOf,
  ObjectIsFrozen,
  ObjectKeys,
  ReflectDeleteProperty,
  ReflectSet,
} from '@bugsee/util';
import { attachmentData, MAX_REPORT_ATTACHMENT_BYTES } from './attachment-data';
import { jsonTree } from './bounded-json';
import type { CrashJson, NativeCrashJson } from './crash';
import { strippedCrash, wireCrash } from './crash-wire';
import { arrayTag, isPlainRecord, NOT_A_LIST, snapshotList, tooLong } from './list-snapshot';
import { sharedRegistry } from './shared-registry';

/** An extra per-report binary/text file written verbatim into the bundle (e.g. a harvested native-crash
 *  `.dmp`). Its `name` is the bundle filename the crash.json references (e.g. `crash.minidumpFile`). */
export interface ReportAttachment {
  name: string;
  data: Uint8Array | string;
}

/**
 * A file the application attaches to a report (Android `Report.addAttachment`, iOS `BugseeAttachment`).
 * At most 3 of 3 MB each (iOS's limits) travel with a report; an empty or malformed one, and the rest, are
 * dropped and reported through `onError`, never thrown. The limits apply when the report is SUBMITTED, so what
 * the crash-recovery marker persists is already bounded.
 */
export interface ReportAttachmentInput {
  /** Human-readable label shown for the attachment. */
  name: string;
  /** The content; a string is encoded as UTF-8. */
  data: Uint8Array | string;
  /** MIME type; `text/plain` for a string and `application/octet-stream` for bytes when omitted. */
  mimeType?: string;
  /** Suggested download file name (directory parts are stripped); derived from `name` when omitted. */
  fileName?: string;
}

// Report assembly request (Android BugseeReportingRequest / ReportingSource / Report parity). A
// detection provider (or a manual entry point) builds a ReportingRequest and submits it; the trigger
// pipeline assembles it into request.json + a bundle. This replaces the lightweight TriggerHint.
//
// Android's filesystem/Bitmap/encryption/disk-stage machinery is platform-specific and intentionally
// omitted here — the JS v3 bundle path is in-memory (CaptureExporter.drain() → request.json → zip).

// The trigger vocabulary lives in @bugsee/protocol, because it is a WIRE value (`request.json`
// `source.type`) that the collector reads, not an internal one. Re-exported here so the reporting
// API keeps reading naturally.
export type { ReportingTriggerType } from '@bugsee/protocol';

/** The origin of a reporting request (Android ReportingSource). */
export interface ReportingSource {
  /** Why the report fired (crash/error/shake/upload/…). */
  type: ReportingTriggerType;
  /**
   * How the underlying event originated — the capture mechanism (uncaught/programmatic/console-error
   * /…). Set by the capturing code (an interceptor knows 'uncaught'); maps directly to
   * request.json `source.mechanism`. Optional: assembly defaults it for manual triggers.
   */
  mechanism?: Mechanism;
  /** Additional context about what initiated the report (e.g. 'window.onerror'). */
  origin?: string;
}

/** Mutable issue metadata (Android Report); resolved into request.json at assembly. */
export interface Report {
  readonly id: string;
  type: IssueType;
  summary?: string;
  description?: string;
  email?: string;
  severity: SeverityName;
  labels: string[];
  attributes: Record<string, AttributeValue>;
  signatures: string[];
  /** Structured crash detail written to the bundle as `crash.json` (the backend crash pipeline's input).
   *  A JS-exception ({@link CrashJson}) or a native-minidump ({@link NativeCrashJson}) container; absent for
   *  manual/bug reports. */
  crash?: CrashJson | NativeCrashJson;
  /** Extra binary/text files written verbatim into the bundle (e.g. a native-crash `.dmp`). */
  attachments?: readonly ReportAttachment[];
  /**
   * Files the APPLICATION attaches (see {@link ReportAttachmentInput}); writable from `ReportHandler.before`
   * or with `addReportAttachment`. Limits and naming are applied at submit (and again, idempotently, at assembly), so an over-limit entry
   * is dropped there rather than throwing here.
   */
  userAttachments?: ReportAttachmentInput[];
}

/** A report being assembled (Android ReportingRequest), carrying its source and metadata. */
export interface ReportingRequest {
  readonly id: string;
  readonly source: ReportingSource;
  readonly report: Report;
}

// Never throws (round 18): a revoked Proxy is neither a record nor a list.
const isRecord = isPlainRecord;

const isString = (value: unknown): boolean => typeof value === 'string';
/**
 * The longest report list (labels, signatures, attachments, userAttachments) the SDK reads. Every reader walks a list to its length, and
 * a hole costs none of them a budget: a sparse list of length 2^32-1 a handler left took about 43 s (labels) or never ended
 * (attachments), a Proxy of length 2^53 never ended (round 16). A longer list is a problem of its own (left out, told), never walked.
 */
export const MAX_REPORT_LIST = 1_000;
const TOO_LONG = tooLong(MAX_REPORT_LIST);
const isList = (value: unknown): boolean | string =>
  arrayTag(value) === true && ((value as unknown[]).length <= MAX_REPORT_LIST || TOO_LONG);
/**
 * A crash: an object that serialises (round 14: one with a cycle, a BigInt, a throwing toJSON or getter made assembly throw, and the
 * report was lost) and is native or holds an exception object. The phrase is the problem; `false` is "not an object". Measured
 * ~0.05 ms for a 10-frame crash. Read only after `fieldOk`/`check` established the field is readable (a getter may still throw: the
 * callers guard).
 */
const UNSERIALISABLE = 'cannot be serialised';
const isCrash = (value: unknown): boolean | string => {
  if (!isRecord(value)) return false;
  try {
    jsonTree(value); // bounded (round 15): what wireCrash copies, under the same budget, so the two agree
  } catch {
    return UNSERIALISABLE;
  }
  // What crash.json cannot be written from (assembly sends none): a JavaScript crash with no exception object (`{}`, a Map).
  const native = value.exception_type === 'native' || value.ndkCrash === true;
  return native || isRecord(value.exception) || 'has no exception object';
};
/**
 * Optional: absent, or null. JSON has null where JavaScript has undefined (a forwarded renderer report, a recovery marker, an older
 * SDK's marker), so for an OPTIONAL field null is absent everywhere this definition is used, and every reader treats it so: the
 * assembler (`!= null`), the marker codec, the flood limiter and the flood note.
 */
const optional =
  (check: (value: unknown) => boolean | string) =>
  (value: unknown): boolean | string =>
    value === undefined || value === null || check(value);

/** One reason a request does not have a request's shape. */
interface RequestProblem {
  readonly text: string;
  /**
   * Whether assembly still builds a bundle the upload contract accepts despite it: the field is one assembly does not read (the ids:
   * recovery keys by the store's key; the report's attributes: a marker carries its own), or one it leaves out with a diagnostic (since
   * round 13, every report content field of the wrong type). When false (no source with a type, no report object), assembly throws.
   */
  readonly assemblable: boolean;
}

/**
 * The report fields the SDK reads, in the order their problems are named: key, check, what it must be. Assembly handles each that fails
 * (see {@link RequestProblem.assemblable}): it sends a type or severity the contract does not declare (any value, or none) as the nearest
 * valid one, ignores the id and the attributes, and since round 13 leaves out a content field of the wrong type (labels, signatures,
 * summary, description, email, crash, attachments), telling each; it never puts one back.
 */
const REPORT_FIELDS: ReadonlyArray<
  readonly [key: string, ok: (value: unknown) => boolean | string, kind: string]
> = [
  ['id', isString, 'a string'],
  ['type', isString, 'a string'],
  ['severity', isString, 'a string'],
  ['labels', isList, 'an array'],
  ['signatures', isList, 'an array'],
  ['attributes', optional(isRecord), 'an object'], // removed (absent, null): none, as a handler meant
  ['summary', optional(isString), 'a string'],
  ['description', optional(isString), 'a string'],
  ['email', optional(isString), 'a string'],
  ['crash', optional(isCrash), 'an object'],
  ['attachments', optional(isList), 'an array'],
  ['userAttachments', optional(isList), 'an array'],
];

/**
 * Every reason `request` (an object) does not have a request's shape, in order; empty when it has. A field the SDK reads must be the
 * object's OWN enumerable one: the recovery marker is JSON, so an inherited or hidden field would upload live and vanish on recovery.
 * May throw (a getter). The ONE definition: the live path and Electron's main judge every problem ({@link requestProblems}), recovery
 * only those assembly cannot handle ({@link unassemblableProblems}).
 */
function requestShapeProblems(request: Record<string, unknown>): RequestProblem[] {
  const problems: RequestProblem[] = [];
  /** Whether `owner[key]` is fine; when not, its problem is recorded. */
  const check = (
    owner: Record<string, unknown>,
    key: string,
    label: string,
    ok: (value: unknown) => boolean | string,
    kind: string,
    assemblable = false,
  ): boolean => {
    if (key in owner && !Object.prototype.propertyIsEnumerable.call(owner, key)) {
      problems.push({ text: `${label} is inherited or hidden`, assemblable });
      return false;
    }
    const verdict = ok(owner[key]);
    if (verdict !== true) {
      // A phrase names the problem itself ("cannot be serialised"); false is "not <kind>".
      problems.push({
        text: `${label} ${verdict === false ? `is not ${kind}` : verdict}`,
        // Too long is assemblable too (review on #346): assembly reads its length ONCE and sends none of it, told. A live `before` /
        // `after` empties one first (settleLists), so only a recovered marker or a forwarded renderer report meets it here.
        assemblable,
      });
      return false;
    }
    return true;
  };
  // Optional: Electron's main checks a renderer's `{ source, report }` before giving it the report's id, and a marker an older SDK wrote
  // may hold none (recovery keys by the store's key).
  check(request, 'id', 'its id', optional(isString), 'a string', true);
  if (check(request, 'source', 'its source', isRecord, 'an object')) {
    check(
      request.source as Record<string, unknown>,
      'type',
      "its source's type",
      isString,
      'a string',
    );
  }
  if (!check(request, 'report', 'its report', isRecord, 'an object')) return problems;
  const report = request.report as Record<string, unknown>;
  const field = (
    key: string,
    ok: (value: unknown) => boolean | string,
    kind: string,
    assemblable = false,
  ): void => {
    check(report, key, `its report's ${key}`, ok, kind, assemblable);
  };
  for (const [key, ok, kind] of REPORT_FIELDS) field(key, ok, kind, true);
  return problems;
}

const isSource = (value: unknown): boolean => isRecord(value) && isString(value.type);

/** Whether `owner[key]` is the object's own, enumerable, and passes `ok` (absent passes only an optional check). May throw (a getter). */
const fieldOk = (
  owner: Record<string, unknown>,
  key: string,
  ok: (value: unknown) => boolean | string,
): boolean =>
  !(key in owner && !Object.prototype.propertyIsEnumerable.call(owner, key)) &&
  ok(owner[key]) === true;

/**
 * The STRUCTURAL strings of a request, which carry no user content: its id, its source's type and mechanism, its report's id, type and
 * severity. Taken before a `ReportHandler.before` runs; {@link neutralizeRequest} takes ONLY these from it, when the handler broke them.
 * Whatever is not a string is left out. Never throws.
 * @internal
 */
export interface RequestSkeleton {
  readonly id?: string;
  readonly source: { readonly type?: string; readonly mechanism?: string };
  readonly report: { readonly id?: string; readonly type?: string; readonly severity?: string };
  /**
   * The MINIMAL crash of a request that had a JavaScript one: its `handled` flag and nothing else (an exception named `Error`, one constant
   * marker frame: round 18).
   * Sent when the handler left no usable crash. Round 17: it was the content-stripped ORIGINAL (names and frames), which put back the
   * frames a handler had scrubbed in place before it broke the crash; nothing of the original's content is kept now.
   */
  readonly crash?: CrashJson;
}

/** `owner[key]` when it is the object's own, enumerable string; `undefined` when not, or when it cannot be read. */
const ownString = (owner: unknown, key: string): string | undefined => {
  try {
    if (isRecord(owner) && fieldOk(owner, key, isString)) return owner[key] as string;
  } catch {
    // unreadable: left out
  }
  return undefined;
};

/** The strings of `owner` at `keys` that are present, as an object (absent ones left out). */
const strings = (owner: unknown, keys: readonly string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = ownString(owner, key);
    if (value !== undefined) out[key] = value;
  }
  return out;
};

/** The report's lists: key, and whether the field is required (a list that cannot be kept is then sent empty, else left out). */
const LIST_FIELDS: ReadonlyArray<readonly [key: string, required: boolean]> = [
  ['labels', true],
  ['signatures', true],
  ['attachments', false],
  ['userAttachments', false],
];
const LIST_KEYS: ReadonlySet<string> = new Set(LIST_FIELDS.map(([key]) => key));

/** The one diagnostic of the lists of a report that were left out (`problems`: each `<field> <problem>`). */
const listsLeftOut = (problems: readonly string[]): Error =>
  new Error(`Report lists left out (${problems.join('; ')}): the report was sent without them`);

/** `owner[key]` when it is the object's own, enumerable field; `undefined` when not, when absent, or when it cannot be read. */
const ownField = (owner: Record<string, unknown>, key: string): unknown => {
  try {
    return Object.prototype.propertyIsEnumerable.call(owner, key) ? owner[key] : undefined;
  } catch {
    return undefined; // unreadable: the shape checks tell it
  }
};

/**
 * Every list of `request`'s report (labels, signatures, attachments, userAttachments, and each attribute that is a list) replaced IN PLACE
 * by its {@link snapshotList} (round 17): the one read of it, before any check or walk; everything after walks only the snapshot. A list
 * that cannot be read (a throwing length or entry, a revoked Proxy) or is longer than {@link MAX_REPORT_LIST} is dropped: a required one
 * (labels, signatures) is emptied, an optional one or an attribute left out. Only that field: the report is sent. Told once, in one
 * diagnostic naming the fields (never an attribute's name: it is the application's). What is not a list is left to the shape checks.
 * Returns what to go on with: `request` itself, settled in place; or, when a field could not be written (a frozen report, a Proxy that
 * refuses the write), a COPY of it (its own fields, its report's and its attributes' one level down) holding the snapshots, so that no
 * list is read a second time; `request` as it is when even that copy cannot be made (a field that throws). Never throws.
 * @internal
 */
export function settleLists(request: unknown, onError: (error: Error) => void): unknown {
  let report: unknown;
  try {
    report = (request as { report?: unknown }).report;
  } catch {
    return request; // unreadable: the shape checks tell it
  }
  if (!isRecord(report)) return request;
  const problems: string[] = [];
  /** The snapshot of `value`, or undefined (and `onProblem`) when it is a list that cannot be kept; `value` when it is not a list. */
  const settled = (value: unknown, onProblem: (problem: string) => void): unknown => {
    const snapshot = snapshotList(value, MAX_REPORT_LIST);
    if (snapshot === NOT_A_LIST) return value;
    if (typeof snapshot !== 'string') return snapshot;
    onProblem(snapshot);
    return undefined;
  };
  const fields = new Map<string, unknown>(); // what each list field of the report becomes (undefined: removed)
  for (const [key, required] of LIST_FIELDS) {
    const value = ownField(report, key); // absent or null: not a list, kept as it is
    const kept = settled(value, (problem) => problems.push(`${key} ${problem}`));
    if (kept !== value) fields.set(key, kept ?? (required ? [] : undefined));
  }
  const attributes = ownField(report, 'attributes');
  const attributeFields = new Map<string, unknown>();
  if (isRecord(attributes)) {
    let keys: string[] = [];
    try {
      keys = ObjectKeys(attributes);
    } catch {
      // unreadable: the assembler tells it
    }
    const dropped = new Map<string, number>();
    for (const key of keys) {
      const value = ownField(attributes, key);
      const kept = settled(value, (problem) =>
        dropped.set(problem, (dropped.get(problem) ?? 0) + 1),
      );
      if (kept !== value) attributeFields.set(key, kept);
    }
    for (const [problem, count] of dropped) {
      problems.push(`attributes: ${count} list${count === 1 ? '' : 's'} ${problem}`);
    }
  }
  if (problems.length > 0) {
    onError(listsLeftOut(problems));
  }
  // Nothing to write (no field is replaced): both writes hold, and the request is returned as it is.
  if (
    writeAll(report, fields) &&
    (attributeFields.size === 0 || writeAll(attributes as Record<string, unknown>, attributeFields))
  ) {
    return request;
  }
  try {
    // Frozen again where the handler froze it: the copy stands in for its object, and what the SDK could not do to that (normalise the
    // attachments, upgrade the report to a crash) it does not do to this either.
    const copy = withFields({ ...(report as Record<string, unknown>) }, fields);
    if (attributeFields.size > 0) {
      copy.attributes = frozenLike(
        attributes,
        withFields({ ...(attributes as Record<string, unknown>) }, attributeFields),
      );
    }
    return frozenLike(request, {
      ...(request as Record<string, unknown>),
      report: frozenLike(report, copy),
    });
  } catch {
    return request; // a field that throws when copied: the shape checks tell it
  }
}

/** `fields` written into `owner` (undefined: removed); false when one is refused or does not hold (a frozen object). Never throws. */
function writeAll(owner: Record<string, unknown>, fields: ReadonlyMap<string, unknown>): boolean {
  try {
    for (const [key, value] of fields) {
      const done =
        value === undefined
          ? ReflectDeleteProperty(owner, key)
          : ReflectSet(owner, key, value) && owner[key] === value;
      if (!done) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** `copy`, frozen when `original` is (may throw: a Proxy's trap). */
function frozenLike<T extends object>(original: unknown, copy: T): T {
  return ObjectIsFrozen(original) ? ObjectFreeze(copy) : copy;
}

/** `owner` (a plain copy) with `fields` set (undefined: removed). */
function withFields(
  owner: Record<string, unknown>,
  fields: ReadonlyMap<string, unknown>,
): Record<string, unknown> {
  for (const [key, value] of fields) {
    if (value === undefined) delete owner[key];
    else owner[key] = value;
  }
  return owner;
}

/**
 * See {@link RequestSkeleton}.
 * @internal
 */
export function requestSkeleton(request: ReportingRequest): RequestSkeleton {
  let source: unknown;
  let report: unknown;
  try {
    ({ source, report } = request);
  } catch {
    // unreadable: nothing structural to keep
  }
  let crash: unknown;
  try {
    crash = (report as Record<string, unknown>).crash;
  } catch {
    // unreadable (or no report): no crash to strip
  }
  const stripped = strippedCrash(crash);
  return {
    ...strings(request, ['id']),
    source: strings(source, ['type', 'mechanism']),
    report: strings(report, ['id', 'type', 'severity']),
    ...(stripped !== undefined ? { crash: minimalCrash(stripped.handled) } : {}),
  };
}

/** The function the one frame of a minimal crash names: a constant, nothing of the original. */
export const UNUSABLE_CRASH_FUNCTION = '<unusable crash>';

/**
 * A crash with no content: `handled`, and an exception named `Error` whose one frame is a CONSTANT marker (owner decision, round 18: with
 * no frame the worker made no signature, and each such report was an issue of its own; the marker gives every one the same frames, so
 * they group per app: into TWO issues, handled and not, because the worker hashes `handled` into the signature, round 19). No file,
 * line or content of the original. (A crash the handler left with an exception object of
 * its own never needs it: one that serialises is fitted by `wireCrash`, keeping its name; one that does not is stripped from itself.)
 */
function minimalCrash(handled: boolean): CrashJson {
  return {
    exception_type: 'error',
    ndkCrash: false,
    handled,
    exception: {
      name: 'Error',
      frames: [
        {
          trace: `at ${UNUSABLE_CRASH_FUNCTION} (<unknown>)`,
          user: true,
          data: { member: UNUSABLE_CRASH_FUNCTION },
        },
      ],
    },
  };
}

/** Whether `owner` (a report) is a record whose `key` is absent or null, read without throwing: the field was REMOVED, not broken. */
const removed = (owner: unknown, key: string): boolean => {
  try {
    return (
      isRecord(owner) &&
      owner[key] == null &&
      !(key in owner && !Object.prototype.propertyIsEnumerable.call(owner, key))
    );
  } catch {
    return false;
  }
};

/** The report fields whose value is STRUCTURAL (no user content): a broken one is the skeleton's. */
const STRUCTURAL_FIELDS: readonly string[] = ['id', 'type', 'severity'];
/** The REQUIRED report fields that hold content: a broken one is sent EMPTY. Every other content field is optional: left out. */
const EMPTY_FIELDS: Readonly<Record<string, () => unknown>> = {
  labels: () => [],
  signatures: () => [],
  attributes: () => ({}),
};

/** A JSON copy (what a crash, an attribute bag or a nested value is sent as), in bounded work; `undefined` when it cannot be serialised. */
function jsonCopy(value: unknown): unknown {
  try {
    return jsonTree(value);
  } catch {
    return undefined;
  }
}

// Never throws (round 18): a prototype that cannot be read (a Proxy's trap throws) is not a plain value.
const isPlain = (value: unknown): boolean => {
  if (!isRecord(value) && arrayTag(value) !== true) return false;
  let proto: unknown;
  try {
    proto = ObjectGetPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === Array.prototype || proto === null;
};

/** A list entry {@link detachedEntry} could not copy: left out of the list. */
const DROPPED = Symbol('dropped');

/** A list entry (an attachment) copied a level down: its bytes copied, a plain object or list in it JSON-copied (left out when it cannot be). */
function detachedEntry(entry: unknown): unknown {
  if (!isPlain(entry) || ArrayIsArray(entry)) return entry; // a string label, or what is not an entry: as it is (plain: never revoked)
  let keys: string[];
  try {
    keys = ObjectKeys(entry as Record<string, unknown>);
  } catch {
    // Round 19: a Proxy whose `ownKeys` throws passes every check; it threw here and cost the whole report. Only the entry is dropped.
    return DROPPED;
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    let value: unknown;
    try {
      value = (entry as Record<string, unknown>)[key];
    } catch {
      continue; // a throwing getter: left out (round 14, found by the leak fuzz: it threw the report into the detector)
    }
    // Bytes of any kind copied through the intrinsic getters (round 20, `attachmentData`): `value.slice()` on an object that only
    // claimed to be a Uint8Array threw the whole report away. What is not bytes (or is over the bound) is kept as it is: assembly tells it.
    let copy: unknown = value;
    if (isPlain(value)) copy = jsonCopy(value);
    else if (typeof value === 'object' && value !== null) {
      const bytes = attachmentData(value, MAX_REPORT_ATTACHMENT_BYTES);
      if ('data' in bytes) copy = bytes.data;
    }
    if (copy !== undefined) out[key] = copy;
  }
  return out;
}

/**
 * A copy of a field's value that later edits of the handler's object cannot reach (round 14: an attachment ENTRY's data edited after an
 * async `before` returned reached the bundle through a one-level copy); `undefined` when it cannot be copied. A list is copied entry
 * by entry ({@link detachedEntry}: attachments are flat records of strings and bytes); a record (a crash, an attribute bag) as JSON,
 * which is what it is sent as. Bounded by the value itself (JSON fails on a cycle, the entries are copied one level down).
 */
function detachedValue(value: unknown): unknown {
  // Never a revoked Proxy here: a list is a snapshot, any other field passed its check (isRecord, isCrash, a string) first.
  if (ArrayIsArray(value)) return value.map(detachedEntry).filter((entry) => entry !== DROPPED);
  return isRecord(value) ? jsonCopy(value) : value;
}

/**
 * `produced` (what a `ReportHandler.before` made of a request: the copy it returned, or the request it edited in place) as a NEW request
 * the SDK can send, built ONLY from what the handler produced. A field the SDK reads that fails its check (not the object's own, of the
 * wrong type, unreadable) is NEVER put back from the request as it was: the handler may have removed it on purpose (a scrubber). A
 * structural field (the ids, the type, the severity, the source's type and mechanism) is taken from the `skeleton`; a required content
 * field (labels, signatures, attributes) is sent empty; an optional one (summary, description, email, crash, attachments,
 * userAttachments) is left out. A source that is not one is the skeleton's type and mechanism (never its origin). A copy without a
 * report gets a minimal one. Other own fields of the report are kept as they are. `detach` copies every kept field's value too (an
 * async `before` keeps editing its object after it returned). Never throws.
 * @internal
 */
export function neutralizeRequest(
  produced: unknown,
  skeleton: RequestSkeleton,
  detach = false,
): ReportingRequest {
  const read = (owner: unknown, key: string, ok: (value: unknown) => boolean | string): unknown => {
    try {
      if (isRecord(owner) && fieldOk(owner, key, ok)) return owner[key];
    } catch {
      // unreadable: left out
    }
    return undefined;
  };
  /** A list field as its snapshot; undefined (absent, null, not a list, unreadable, too long) otherwise: left out, or sent empty. */
  const listField = (owner: unknown, key: string): unknown => {
    const snapshot = snapshotList(
      read(owner, key, () => true),
      MAX_REPORT_LIST,
    );
    return typeof snapshot === 'string' ? undefined : snapshot;
  };
  const edited = read(produced, 'report', isRecord);
  const report: Record<string, unknown> = {};
  try {
    // Copied as entries (each an own data property of the copy), never by `Object.assign`, which SETS each key (round 20): an own
    // `__proto__` key became the copy's prototype (its fields inherited into the report, a setter on it threw). It is no report field.
    for (const [key, value] of ObjectEntries(edited as object)) {
      if (key !== '__proto__') report[key] = value;
    }
  } catch {
    // its other fields cannot be read: only the fields the SDK reads
  }
  const skeletonReport = skeleton.report as Record<string, unknown>;
  for (const [key, ok] of REPORT_FIELDS) {
    // A list is read once, into its snapshot, and CHECKED as that snapshot (round 17): what is checked, copied and sent is the one read,
    // never the handler's list read again.
    let value = LIST_KEYS.has(key) ? listField(edited, key) : read(edited, key, ok);
    if (value === undefined) {
      value = STRUCTURAL_FIELDS.includes(key) ? skeletonReport[key] : EMPTY_FIELDS[key]?.();
    } else if (detach) {
      value = detachedValue(value);
    }
    // No usable crash (no report at all, or one that fails its check) is the skeleton's MINIMAL crash (round 17): `Error`, one constant marker frame (round 18);
    // nothing of the original (its frames had been scrubbed in place by the handler that broke it). A crash the handler REMOVED (absent,
    // null) stays removed.
    // A crash kept is FITTED to what crash.json is written from (`wireCrash`, silently: this request's one diagnostic is the handler's),
    // which is a JSON copy too.
    if (key === 'crash' && value !== undefined && value !== null) value = wireCrash(value);
    // One the handler LEFT that cannot be serialised (over the JSON budget, a cycle) is stripped from what the handler left, as `after`
    // is at assembly, never from the original (round 16: frames scrubbed in place came back when the handler also made the crash too
    // big): none when it has no exception.
    if (key === 'crash' && value === undefined && !removed(edited, key)) {
      const left = read(edited, key, isRecord);
      value =
        left !== undefined && isCrash(left) === UNSERIALISABLE
          ? strippedCrash(left)
          : skeleton.crash;
    }
    if (value === undefined) delete report[key];
    else report[key] = value;
  }
  const source = read(produced, 'source', isSource);
  const request: Record<string, unknown> = {
    source:
      source === undefined
        ? { ...skeleton.source }
        : detach
          ? (sourceCopy(source) ?? { ...skeleton.source })
          : source,
    report,
  };
  const id = read(produced, 'id', optional(isString)) ?? skeleton.id;
  if (id != null) request.id = id;
  return request as unknown as ReportingRequest;
}

/**
 * A detached copy of a source that passed its check, or `undefined` when it cannot be copied (round 19: a Proxy whose `ownKeys` throws
 * passes the check, and the spread threw the whole report away; the caller then takes the skeleton's).
 */
function sourceCopy(source: unknown): Record<string, unknown> | undefined {
  try {
    return { ...(source as object) };
  } catch {
    return undefined;
  }
}

/** {@link requestShapeProblems} of any value, never throwing: a value that is not an object, or cannot be read, is never assemblable. */
function allProblems(value: unknown): readonly RequestProblem[] {
  const whole = (text: string): RequestProblem[] => [{ text, assemblable: false }];
  if (value === undefined || value === null) return whole(String(value));
  if (isThenable(value)) return whole('a thenable');
  if (typeof value !== 'object') return whole(`a ${typeof value}`);
  if (arrayTag(value) === true) return whole('an array'); // a revoked Proxy: the shape checks below throw, and it cannot be read
  try {
    return requestShapeProblems(value as Record<string, unknown>);
  } catch {
    return whole('it cannot be read');
  }
}

/**
 * Every reason `value` is NOT a reporting request, in words for a diagnostic, in order: its kind when it is not an object at all
 * (`undefined`, `a boolean`, `an array`, `a thenable`), else each field that is wrong (`its report is not an object`), or
 * `it cannot be read`. Empty when it has a request's shape: a source with a type, and a report whose fields have the types the SDK
 * reads (optional ones may be absent or null), each the object's own. Never throws.
 * @internal
 */
export function requestProblems(value: unknown): readonly string[] {
  return allProblems(value).map((problem) => problem.text);
}

/**
 * The {@link requestProblems} assembly cannot handle, in the same order: those it throws on, or would write into request.json /
 * crash.json against the upload contract: since round 13 only a missing source, source type or report. Recovery drops a marker only for one
 * of these; any other problem is one assembly ignores (an id, the report's attributes) or leaves out with a diagnostic (a content field of
 * the wrong type), so the incident is still recovered. Never throws.
 */
export function unassemblableProblems(value: unknown): readonly string[] {
  return allProblems(value)
    .filter((problem) => !problem.assemblable)
    .map((problem) => problem.text);
}

/**
 * What `value` is when it is NOT a reporting request, in words for a diagnostic (`undefined`, `a thenable`,
 * `an object that is not a request (its report is not an object)`): its first problem (see {@link requestProblems}) that is not among
 * `known`; `undefined` when it has none. `known` is what the request ARRIVED with before a `ReportHandler.before` ran: the SDK never
 * judges the request it built or forwarded (Electron's main forwards a renderer's JSON as it is), only what `before` made of it.
 */
export function describeNonRequest(
  value: unknown,
  known: readonly string[] = [],
): string | undefined {
  const problem = requestProblems(value).find((p) => !known.includes(p));
  if (problem === undefined) return undefined;
  return isRecord(value) && !isThenable(value)
    ? `an object that is not a request (${problem})`
    : problem;
}

export interface ReportingRequestInit {
  source: ReportingSource;
  /** Explicit id; generated when omitted. */
  id?: string;
  /** Issue type; derived from the source when omitted. */
  type?: IssueType;
  /** Severity; derived from the type when omitted. */
  severity?: SeverityName;
  summary?: string;
  description?: string;
  email?: string;
  labels?: string[];
  signatures?: string[];
  /** Structured crash detail → `crash.json` (see {@link Report.crash}). */
  crash?: CrashJson | NativeCrashJson;
  /** Extra binary/text bundle files (see {@link Report.attachments}). */
  attachments?: readonly ReportAttachment[];
  /** Application-supplied attachments (see {@link Report.userAttachments}). */
  userAttachments?: readonly ReportAttachmentInput[];
  /**
   * The thrown value this report describes (a detector's `event.error` / rejection reason). Kept OFF the
   * request (see {@link thrownValueOf}): the client uses it only to tell whether `logException` already
   * reported this very object, so one thrown error is one report.
   */
  thrown?: unknown;
  /**
   * Marks this request as the CRASH the process turned out to be for a report a detector filed earlier as a surviving error (the host's
   * `uncaughtException` listener then exited the process): the client upgrades that report if assembly has not read it yet, and files
   * NOTHING otherwise (never a second report). Kept off the request, as {@link upgradeTargetOf} reads it.
   */
  upgradeOf?: ReportingRequest;
  /**
   * The key this report is submitted under, when its producer already knows it (#731: a renderer-gone report that holds a Crashpad dump
   * sends the `nc-` key a later recovery of that dump derives, so the collector de-duplicates the two). It becomes the report id the
   * client keys the submission by and the wire `idempotency_key`. Used only when it is a valid report id of at most 64 characters (the
   * collector's limit); otherwise ignored and a fresh key is generated. Kept off the request, as {@link idempotencyKeyOf} reads it.
   */
  idempotencyKey?: string;
}

const idempotencyKeys = new WeakMap<ReportingRequest, string>();

/** Carries the key `from` asked to be submitted under onto `to`, a copy it became (`before` returned one, #731). @internal */
export function carryIdempotencyKey(from: ReportingRequest, to: ReportingRequest): void {
  const key = idempotencyKeys.get(from);
  if (key !== undefined && !idempotencyKeys.has(to)) idempotencyKeys.set(to, key);
}

/** The key `request` asked to be submitted under (`ReportingRequestInit.idempotencyKey`), when it is a usable one. @internal */
export function idempotencyKeyOf(request: ReportingRequest): string | undefined {
  const key = idempotencyKeys.get(request);
  return key !== undefined && isReportId(key) && key.length <= 64 ? key : undefined;
}

// The report an upgrade-only request stands for (see `ReportingRequestInit.upgradeOf`), out-of-band like the thrown value.
const upgradeTargets = sharedRegistry(
  'upgradeTargets',
  () => new WeakMap<ReportingRequest, ReportingRequest>(),
);

/** The earlier report `request` upgrades when it can (`ReportingRequestInit.upgradeOf`); `undefined` for an ordinary request. */
export function upgradeTargetOf(request: ReportingRequest): ReportingRequest | undefined {
  return upgradeTargets.get(request);
}

// The thrown value a request was built from, out-of-band like `derivedSeverity` below, so it is never
// serialized into a marker or a bundle and the request shape is unchanged.
const thrownValues = new WeakMap<ReportingRequest, unknown>();

/** The thrown value `request` was created from (`ReportingRequestInit.thrown`); `undefined` when none. */
export function thrownValueOf(request: ReportingRequest): unknown {
  return thrownValues.get(request);
}

/**
 * A fresh report id, the kind {@link createReportingRequest} gives a request built without one.
 *
 * It is also the `idempotency_key` the collector deduplicates a create-issue on (#708), so a collision makes it drop a DIFFERENT
 * report as a repeat. It is therefore `<ms timestamp>-<128 random bits as 32 lowercase hex>` from Web Crypto where there is one
 * (about 42 characters: inside the spec's 1-64 of `[A-Za-z0-9._:-]`, a valid {@link isReportId} token, and never a `.`, the
 * namespace the legacy marker keys live in). Only where no crypto answers does it fall back to the timestamp plus about 41 bits of
 * `Math.random`. `crypto` is reached through `globalThis` (never `node:crypto`), so it stays runtime-portable.
 * @internal
 */
export const generateReportId = (): string => {
  const stamp = Date.now().toString(36);
  try {
    const webCrypto = (
      globalThis as unknown as { crypto?: { getRandomValues?: (bytes: Uint8Array) => Uint8Array } }
    ).crypto;
    if (typeof webCrypto?.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      webCrypto.getRandomValues(bytes);
      let hex = '';
      for (let i = 0; i < 16; i++) hex += (bytes[i] as number).toString(16).padStart(2, '0');
      return `${stamp}-${hex}`;
    }
  } catch {
    // no usable entropy source: fall through to the weak scheme rather than lose the report
  }
  return `${stamp}-${Math.random().toString(36).slice(2, 10)}`;
};
const defaultGenerateId = generateReportId;

const REPORT_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

/**
 * Whether `value` can key a report: a plain token (letters, digits, `_`, `-`, and dots after the first character), at most 128
 * characters. Recovery markers and the durable queue name FILES by it, so what is not (`undefined`, `''`, `..`, `../x`) never names one.
 * @internal
 */
export function isReportId(value: unknown): value is string {
  return typeof value === 'string' && REPORT_ID.test(value);
}

/** The issue type a trigger gives a report (`crash` → crash, `error`/`assert` → error, anything else → bug). @internal */
export function defaultType(trigger: ReportingTriggerType): IssueType {
  if (trigger === 'crash') {
    return 'crash';
  }
  if (trigger === 'error' || trigger === 'assert') {
    return 'error';
  }
  return 'bug';
}

const SEVERITY_NAMES: readonly string[] = [
  'verylow',
  'low',
  'medium',
  'high',
  'critical',
  'blocker',
];

/** A severity name from untrusted input (a launch option): the canonical name, else `undefined`. */
export function parseSeverityName(value: unknown): SeverityName | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const name = value.trim().toLowerCase();
  return SEVERITY_NAMES.includes(name) ? (name as SeverityName) : undefined;
}

// Reports whose severity was DERIVED from their type rather than given. The client replaces those with
// the configured `reportDefault{Crash,Error}Priority`; an explicit severity always wins. Tracked
// out-of-band so the `Report` shape (and everything that serializes or compares it) is unchanged.
const derivedSeverity = sharedRegistry('derivedSeverity', () => new WeakSet<Report>());

// Requests whose email was SETTLED by another client's filters (an Electron renderer's: its user, its `before`), so this client does not fill
// one in (round 15: a renderer `before` that deleted the email was undone by main's user identifier). Out-of-band, like the severity mark.
const settledEmail = sharedRegistry('settledEmail', () => new WeakSet<object>());

/**
 * Mark `request` as one whose email another client already settled: absent stays absent (no user identifier filled in). Returns it.
 * @internal
 */
export function settleEmail<T extends ReportingRequest>(request: T): T {
  settledEmail.add(request);
  return request;
}

/** Whether {@link settleEmail} marked `request`. @internal */
export function emailSettled(request: ReportingRequest): boolean {
  return settledEmail.has(request);
}

// What the report handlers decided about a request's attributes. A request whose `report.attributes` already hold the global and
// request-context attributes (`settled`: Android copies the global attributes into the report before its handlers run) adds neither layer
// again at assembly, so a key a handler removed stays removed. `shown` is every key the handlers were shown (the merged attributes);
// `removedAttributes` is what of it they took out, which a forwarding client (an Electron renderer, a WebView) sends to the receiving side so
// IT does not add its own global attribute of that name back. `withheld` is that list on the receiving side: its global attributes of those
// names are not added. Out-of-band, like the email mark; carried to the copies a request becomes (`carryAttributeDecision`).
interface AttributeDecision {
  readonly settled: boolean;
  readonly shown: readonly string[];
  readonly withheld: readonly string[];
}
const attributeDecisions = sharedRegistry(
  'attributeDecisions',
  () => new WeakMap<object, AttributeDecision>(),
);
const NO_KEYS: readonly string[] = [];

/** The most keys a forwarded removed-attributes list carries (a longer list is cut: the cut keys are not withheld on the other side). */
export const MAX_WITHHELD_ATTRIBUTE_KEYS = 1000;
/** The longest key a forwarded removed-attributes list carries (a longer key is left out of it). */
export const MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH = 256;

/**
 * Mark `request` as one whose `report.attributes` already carry the global and request-context attributes (the handlers saw them and
 * decided what stays): assembly adds neither layer again. `shown`: the keys the handlers were shown. Returns it.
 * @internal
 */
export function settleAttributes<T extends ReportingRequest>(
  request: T,
  shown: readonly string[] = NO_KEYS,
): T {
  attributeDecisions.set(request, {
    settled: true,
    shown,
    withheld: attributeDecisions.get(request)?.withheld ?? NO_KEYS,
  });
  return request;
}

/** Whether {@link settleAttributes} marked `request`. @internal */
export function attributesSettled(request: ReportingRequest): boolean {
  return attributeDecisions.get(request)?.settled === true;
}

/**
 * Mark `request` as one whose global attributes of these names are NOT to be added (the renderer's handler removed them, see
 * {@link removedAttributes}). Returns it. @internal
 */
export function withholdAttributes<T extends ReportingRequest>(
  request: T,
  keys: readonly string[],
): T {
  const decision = attributeDecisions.get(request);
  attributeDecisions.set(request, {
    settled: decision?.settled === true,
    shown: decision?.shown ?? NO_KEYS,
    withheld: keys,
  });
  return request;
}

/** The names of the global attributes {@link withholdAttributes} kept out of `request`. @internal */
export function withheldAttributes(request: ReportingRequest): readonly string[] {
  return attributeDecisions.get(request)?.withheld ?? NO_KEYS;
}

/**
 * The keys the handlers were shown that are no longer in `sent.report.attributes` (`sent`: what actually crosses the wire, the request
 * encoded; default `request`): what they REMOVED (deleted, replaced the object) or what the encoding dropped (a BigInt, a function, a
 * symbol, or an attributes object that cannot be read). Bounded for the wire (count and key length), never throws; `[]` when no decision was made. @internal
 */
export function removedAttributes(
  request: ReportingRequest,
  sent: ReportingRequest = request,
): string[] {
  const shown = attributeDecisions.get(request)?.shown;
  if (shown === undefined || shown.length === 0) return [];
  let present = new Set<string>();
  try {
    // A key whose value is `undefined` is gone too: locally it is left out, and JSON drops it. Absent, a list, a string or unreadable (a
    // throwing getter, a revoked Proxy): none present, so every shown key is removed (what crosses the wire has no attributes).
    const attributes: unknown = sent.report.attributes;
    if (typeof attributes === 'object' && attributes !== null && !ArrayIsArray(attributes))
      present = new Set(
        ObjectKeys(attributes).filter(
          (key) => (attributes as Record<string, unknown>)[key] !== undefined,
        ),
      );
  } catch {
    // unreadable: nothing is present
  }
  const removed: string[] = [];
  for (const key of shown) {
    if (present.has(key) || key.length > MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH) continue;
    if (removed.length >= MAX_WITHHELD_ATTRIBUTE_KEYS) break;
    removed.push(key);
  }
  return removed;
}

/**
 * A removed-attributes list read from the wire: the names, or `undefined` for a list that is not one (not an array, a name that is not a
 * string, too many names, a name too long). Untrusted input (a renderer, a page): a malformed list is IGNORED, so the receiving side merges
 * every global attribute (the behaviour without the list). @internal
 */
export function readAttributeKeyList(value: unknown): string[] | undefined {
  if (!ArrayIsArray(value) || value.length > MAX_WITHHELD_ATTRIBUTE_KEYS) return undefined;
  for (const key of value) {
    if (typeof key !== 'string' || key.length > MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH) return undefined;
  }
  return value as string[];
}

/** `to` stands for `from` (a copy the request became): it carries what the handlers decided. @internal */
export function carryAttributeDecision(from: ReportingRequest, to: ReportingRequest): void {
  const decision = attributeDecisions.get(from);
  if (decision !== undefined) attributeDecisions.set(to, decision);
}

/** True when the report's severity is the built-in per-type default, not one a caller asked for. */
export function hasDefaultSeverity(report: Report): boolean {
  return derivedSeverity.has(report);
}

/** The severity a report of `type` has when none is given. @internal */
export function defaultSeverity(type: IssueType): SeverityName {
  return type === 'crash' ? 'blocker' : 'high';
}

/**
 * `onError`: where a list of `init` that cannot be kept is told (round 17: the application's lists, passed to `upload` or `logException`).
 */
export function createReportingRequest(
  init: ReportingRequestInit,
  generateId: () => string = defaultGenerateId,
  onError?: (error: Error) => void,
): ReportingRequest {
  const id = init.id ?? generateId();
  const type = init.type ?? defaultType(init.source.type);
  const severity = init.severity ?? defaultSeverity(type);
  // Each list as its snapshot (round 17): read once, a COPY (later edits of the application's list do not reach the report), and never
  // walked again. One that cannot be read, or is longer than MAX_REPORT_LIST, is left out (labels and signatures: none), told once.
  // What is not a list is kept as it is: assembly tells it.
  const problems: string[] = [];
  const list = <T>(value: T | undefined, key: string): T | undefined => {
    if (value === undefined) return undefined;
    const snapshot = snapshotList(value, MAX_REPORT_LIST);
    if (snapshot === NOT_A_LIST) return value;
    if (typeof snapshot !== 'string') return snapshot as T;
    problems.push(`${key} ${snapshot}`);
    return undefined;
  };
  const attachments = list(init.attachments, 'attachments');
  const userAttachments = list(
    init.userAttachments as ReportAttachmentInput[] | undefined, // a snapshot: the report's own copy
    'userAttachments',
  );
  const report: Report = {
    id,
    type,
    severity,
    labels: list(init.labels, 'labels') ?? [],
    attributes: {},
    signatures: list(init.signatures, 'signatures') ?? [],
    ...(init.summary !== undefined ? { summary: init.summary } : {}),
    ...(init.description !== undefined ? { description: init.description } : {}),
    ...(init.email !== undefined ? { email: init.email } : {}),
    ...(init.crash !== undefined ? { crash: init.crash } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(userAttachments !== undefined ? { userAttachments } : {}),
  };
  if (problems.length > 0) {
    onError?.(listsLeftOut(problems));
  }
  if (init.severity === undefined) {
    derivedSeverity.add(report);
  }
  const request: ReportingRequest = { id, source: init.source, report };
  thrownValues.set(request, init.thrown);
  if (init.upgradeOf !== undefined) {
    upgradeTargets.set(request, init.upgradeOf);
  }
  if (init.idempotencyKey !== undefined) {
    idempotencyKeys.set(request, init.idempotencyKey);
  }
  return request;
}
