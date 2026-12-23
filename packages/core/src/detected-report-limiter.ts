import { FRAMEWORK_REPORT_MECHANISMS, type Mechanism } from '@bugsee/protocol';
import {
  ArrayIsArray,
  JSONStringify,
  MathImul,
  MathMax,
  MathMin,
  NumberIsFinite,
  NumberIsInteger,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectEntries,
  ObjectFreeze,
  ObjectFromEntries,
  ObjectGetPrototypeOf,
} from '@bugsee/util';
import type { Clock } from './clock';
import type { CrashFrame } from './crash';
import { createRateLimiter, type RateLimiter } from './rate-limiter';
import type { ReportingRequest } from './reporting';
import { sharedRegistry } from './shared-registry';

// Flood control for DETECTED reports: the window `error` / `unhandledrejection`, worker and process handlers and HTTP-error detection
// (FLOOD_CONTROLLED_MECHANISMS) that reach the client through the detection sink. A page that throws the same uncaught error in a loop (a
// third-party script retrying an `NS_ERROR_NOT_INITIALIZED` forever) otherwise builds one full report per throw. Two bounds, both in-page,
// both SLIDING windows on `createRateLimiter`:
//   1. per SIGNATURE (the backend's grouping inputs: report type, then name, reason and first non-hidden user frame of the exception and of
//      every signed link of its cause chain): at most `perSignature` reports in any `perSignatureWindowMs` (a burst of that many, then
//      nothing until the oldest leaves the window);
//   2. at most `maxReports` detected reports of any signature in any `maxReportsWindowMs`, for a flood of DIFFERENT errors. A long
//      window, never the life of the client: once it rolls on, reports get through again and carry the count of what was dropped.
// Detected reports do NOT share the client's capture-storm limiter with `logException`: a flood of detected errors must not silence the
// application's own reports (or the reverse), and `limitDetectedReports: false` restores exactly the unlimited detection path.
// TWO-PHASE: `admit` decides without spending anything; `commit` spends the budgets and clears the drop counts the note reported, and is
// called only when the report is really submitted (after the application's `before` filter), so a report the app vetoes costs nothing
// and its note rides on the next one. `release` gives the note back when a committed report never reached the pipeline.
// A drop is counted: the first drop of each kind is reported through `onError` (once, never per drop), and the next DETECTED report sent
// says how many were dropped before it (a line in its description); drops after the last report sent go unnoted. A detected report the
// full report queue would refuse (`refused`) is counted the same way, as a kind of its own, and so is a report a platform dropped before it
// reached the client (`droppedUpstream`: Electron main's per-window rate on what a renderer forwards). The two lines overlap: a dropped repeat
// is counted in both. A FORWARDED report may carry a note its sender counted noted (`carryFloodNote`): whatever keeps it from being sent
// from here (dropped, refused, filtered out or vetoed, released) owes those drops here again, once.
// A report an adapter files through `logException` with `detected: true` (a framework error hook, a server adapter's request error) is a
// DETECTED report too: it is asked here like the window `error` (the client's logException path), and the one thrown object stays ONE
// incident (a drop leaves it vetoed for both report types, so the rethrow's window `error` is not a second report). The application's own
// `logException` never says `detected`: it is its data, and not limited.
// EXEMPT (`floodControlExemption`): a bug report (the user asking), a report that is not a detected in-page error (the application's own
// `logException`, a hang, a dialog), a native crash, and any request marked with `exemptFromFloodControl` (the FIRST report that ends the process: Node marks it
// behind a once-only latch, because the exit waits out a flush window and later uncaught errors in it are limited like any other; an
// Electron renderer that is gone, a process crash with its minidump). A MARKED detected report is never limited but does carry (and, once committed, clear)
// the drop note: a process-fatal crash after a flood is often the only chance left to say what was dropped. `relaunch()` builds a new client, so it starts every budget over.

/**
 * The capture mechanisms of a DETECTED in-page error: the only reports flood control limits.
 * @internal
 */
export const FLOOD_CONTROLLED_MECHANISMS: readonly Mechanism[] = ObjectFreeze([
  'uncaught',
  'unhandledrejection',
  'http-error',
  // a framework error hook's report (handled or not) is the same in-page incident a window `error` is
  ...FRAMEWORK_REPORT_MECHANISMS,
]);

/** The budgets of the `limitDetectedReports` launch option (flood control of detected reports); a field left out keeps its default. */
export interface DetectedReportLimitOptions {
  /** At most this many reports of one signature in any `perSignatureWindowMs` (a sliding window). Default 5. */
  perSignature?: number;
  /** The sliding window of the per-signature budget, in ms. Default 600 000 (10 minutes). */
  perSignatureWindowMs?: number;
  /** At most this many detected reports of any signature in any `maxReportsWindowMs` (a sliding window). Default 100. */
  maxReports?: number;
  /** The sliding window of `maxReports`, in ms. Default 3 600 000 (1 hour). */
  maxReportsWindowMs?: number;
}

/** @internal */
export type ResolvedDetectedReportLimit = Required<DetectedReportLimitOptions>;

/** @internal */
export const DETECTED_REPORT_LIMIT_DEFAULTS: Readonly<ResolvedDetectedReportLimit> = ObjectFreeze({
  perSignature: 5,
  perSignatureWindowMs: 600_000,
  maxReports: 100,
  maxReportsWindowMs: 3_600_000,
});

/** Signatures remembered at once; the least recently seen is forgotten first (its budget then starts over). */
const MAX_SIGNATURES = 256;
/** Every free-text part of the key is clipped: a huge message, name or trace must not make a huge key (a non-Error reason's bound). */
const KEY_PART_LIMIT = 1024;
/** Links of the cause chain signed into the key (the Android cause-chain cap). */
const CAUSE_LIMIT = 10;
/**
 * A signature up to this long is remembered as it is; a longer one by a digest. Clipped parts still allow 11 links x 3 parts x 1024
 * chars (more with JSON escapes), and 256 of those held whole could reach tens of MB.
 */
const MAX_REMEMBERED_KEY = 2048;

/** One 53-bit string hash: cyrb53 (bryc, public domain), two 32-bit lanes mixed per UTF-16 unit, then finalized. Exported for its tests. */
export function hash53(text: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    h1 = MathImul(h1 ^ unit, 2654435761);
    h2 = MathImul(h2 ^ unit, 1597334677);
  }
  h1 = MathImul(h1 ^ (h1 >>> 16), 2246822507) ^ MathImul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = MathImul(h2 ^ (h2 >>> 16), 2246822507) ^ MathImul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * The key the limiter REMEMBERS a signature by: the signature itself when short (nearly all are), else `#<length>:<two 53-bit
 * digests>` (at most 64 chars; a JSON signature starts with `[`, so the two kinds never meet). Two different long signatures sharing a
 * key, and so a budget, needs the length and 106 bits of hash to agree.
 */
export function rememberedSignatureKey(signature: string): string {
  if (signature.length <= MAX_REMEMBERED_KEY) return signature;
  return `#${signature.length}:${hash53(signature, 0).toString(36)}:${hash53(signature, 1).toString(36)}`;
}

const isBag = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !ArrayIsArray(value);

/**
 * The limits from the raw `limitDetectedReports` launch value: `false` turns flood control off; a bag overrides single fields (an
 * invalid field keeps its default and is reported); anything else is the defaults (the boolean gate itself is resolved with the
 * other launch options, so an invalid scalar is reported there).
 * @internal
 */
export function resolveDetectedReportLimit(
  value: unknown,
  onError: (error: unknown) => void,
): ResolvedDetectedReportLimit | false {
  if (value === false) return false;
  const resolved: ResolvedDetectedReportLimit = { ...DETECTED_REPORT_LIMIT_DEFAULTS };
  if (!isBag(value)) return resolved;
  try {
    const field = (
      name: keyof DetectedReportLimitOptions,
      valid: (n: number) => boolean,
      expected: string,
    ): void => {
      const raw = value[name];
      if (raw === undefined) return;
      if (typeof raw === 'number' && valid(raw)) {
        resolved[name] = raw;
      } else {
        onError(
          new Error(
            `Bugsee: ignoring invalid limitDetectedReports.${name} (expected ${expected}); using ${resolved[name]}`,
          ),
        );
      }
    };
    field('perSignature', (n) => NumberIsInteger(n) && n >= 1, 'a positive integer');
    field('perSignatureWindowMs', (n) => NumberIsFinite(n) && n > 0, 'a positive number of ms');
    field('maxReports', (n) => NumberIsInteger(n) && n >= 1, 'a positive integer');
    field('maxReportsWindowMs', (n) => NumberIsFinite(n) && n > 0, 'a positive number of ms');
  } catch (error) {
    onError(error);
    return { ...DETECTED_REPORT_LIMIT_DEFAULTS };
  }
  return resolved;
}

/** The frame the backend takes as the grouping location: the first non-hidden user frame, else the first non-hidden one. */
function locationFrame(frames: readonly CrashFrame[]): CrashFrame | undefined {
  // The first KEY_FRAMES only (round 15: a handler can leave a million): the location is near the top of any real stack.
  const shown = frames.slice(0, KEY_FRAMES).filter((frame) => frame.hidden !== true);
  return shown.find((frame) => frame.user) ?? shown[0];
}

/** How many frames of one link the key looks at for its location. */
const KEY_FRAMES = 1024;

/** A free-text part of the key, clipped; absent (or null, which a forwarded report's JSON may carry for a summary) is null. */
const clipPart = (text: string | null | undefined): string | null =>
  text == null ? null : text.slice(0, KEY_PART_LIMIT);

/**
 * The grouping key of a report, from the same inputs the backend signs (`worker/crash/managed/common.py`): report type, then the
 * exception's name, reason and first non-hidden user frame, then the same three of each link of its `cause` chain (at most 10; the chain
 * ends at a `display_only` link, which the worker does not sign). A report without `crash.json` is keyed by its mechanism and summary.
 * `undefined`: no signature, for a native crash (a minidump has no exception to sign) or a report that cannot even be read.
 * @internal
 */
export function detectedReportSignature(request: ReportingRequest): string | undefined {
  try {
    const { report, source } = request;
    const crash = report.crash;
    if (crash == null) {
      // null is absent (requestProblems): forwarded JSON
      return JSONStringify([report.type, source.mechanism ?? null, clipPart(report.summary)]);
    }
    if (crash.exception_type !== 'error') return undefined; // native: no JS exception to sign
    const { name, reason, frames, cause } = crash.exception;
    const key: unknown[] = [
      report.type,
      clipPart(name),
      clipPart(reason),
      clipPart(locationFrame(frames)?.trace),
    ];
    let link = cause;
    for (
      let depth = 0;
      depth < CAUSE_LIMIT && link != null && link.display_only !== true; // null is absent: forwarded JSON
      depth++
    ) {
      key.push([
        clipPart(link.name),
        clipPart(link.reason),
        clipPart(locationFrame(link.frames)?.trace),
      ]);
      link = link.cause;
    }
    return JSONStringify(key);
  } catch {
    return undefined;
  }
}

/**
 * Why a report is not flood-controlled.
 * @internal
 */
export type FloodControlExemption = 'marked' | 'bug' | 'native' | 'not-detected' | 'unreadable';

const EXEMPT = sharedRegistry('floodExempt', () => new WeakSet<object>());
/** What a marked request's mark asked to be told once the report is SENT (committed): see {@link exemptFromFloodControl}. */
const EXEMPT_SENT = sharedRegistry('floodExemptSent', () => new WeakMap<object, () => void>());

/**
 * Exempt this request from flood control: the first report that ends the process (the reason it died; mark only ONE, see Node's
 * `createFatalLatch`), or a process crash that is not an in-page flood (an Electron renderer that is gone). Returns the request.
 * `onSent` is told once the report is COMMITTED (sent), never when it is only decided: the application's filters (`ignoreErrors`,
 * `before` returning null) may still drop it, and a one-per-process exemption must not be spent on a report that never left.
 * @internal
 */
export function exemptFromFloodControl<T extends ReportingRequest>(
  request: T,
  onSent?: () => void,
): T {
  EXEMPT.add(request);
  if (onSent !== undefined) EXEMPT_SENT.set(request, onSent);
  return request;
}

/** The most drops one carried note may add: a count from another process (an Electron renderer) is untrusted. */
const MAX_CARRIED_NOTE = 1_000_000;
/** How many drops the note on an ADMITTED report reports (set when it is decided). */
const NOTE_COUNTS = sharedRegistry('floodNoteCounts', () => new WeakMap<object, number>());
/** The note count a FORWARDED report carries from the client that already counted it noted. */
const CARRIED_NOTES = sharedRegistry('floodCarriedNotes', () => new WeakMap<object, number>());

/**
 * How many drops the flood-control note this limiter put on `request` reports (0 when it carries none, or was never admitted). A client
 * that forwards its reports to another (an Electron renderer to main) sends this along, so a report the other DROPS does not take the
 * count with it: see {@link carryFloodNote}.
 * @internal
 */
export function floodNoteCount(request: ReportingRequest): number {
  return NOTE_COUNTS.get(request) ?? 0;
}

/** A count from outside (another process, or a caller): a positive whole number, at most 1,000,000; anything else is 0. */
const boundedCount = (count: number): number =>
  NumberIsInteger(count) && count > 0 ? MathMin(count, MAX_CARRIED_NOTE) : 0;

/**
 * Mark a forwarded `request` as carrying a note of `count` drops that its sender already counted noted. Should it not be sent from here
 * (dropped, refused by a full queue, filtered out, or released), those drops are owed here again, ONCE (noted on the next detected report
 * sent); sent, its own description says them. Only a positive whole count is kept, at most 1,000,000. Returns the request.
 * @internal
 */
export function carryFloodNote<T extends ReportingRequest>(request: T, count: number): T {
  const bounded = boundedCount(count);
  if (bounded > 0) CARRIED_NOTES.set(request, bounded);
  return request;
}

/** The carried count of `request`, taken: owed here once, so a second path that does not send it adds nothing. */
function takeCarried(request: ReportingRequest): number {
  const carried = CARRIED_NOTES.get(request) ?? 0;
  CARRIED_NOTES.delete(request);
  return carried;
}

/**
 * `copy` is what an application `before` returned for `original` (a new object, not the one decided): it takes over the count of drops
 * `original`'s note reports, so a client that forwards the copy (an Electron renderer) still sends it along. Returns `copy`.
 */
export function inheritFloodNote<T extends ReportingRequest>(
  original: ReportingRequest,
  copy: T,
): T {
  const count = NOTE_COUNTS.get(original);
  if (count !== undefined) NOTE_COUNTS.set(copy, count);
  return copy;
}

/** Deep enough for a crash frame's data (request.report.crash.exception.frames[i].data.member); below it values are shared. */
const OWN_COPY_DEPTH = 8;

/** `value` with every plain list and record down to `depth` levels copied; anything else (bytes, a class instance) as it is. May throw. */
function ownCopy(value: unknown, depth: number): unknown {
  if (depth === 0 || typeof value !== 'object' || value === null) return value;
  if (ArrayIsArray(value)) return value.map((entry) => ownCopy(entry, depth - 1));
  const proto = ObjectGetPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const copy: Record<string, unknown> = proto === null ? ObjectCreate(null) : {};
  for (const [key, entry] of ObjectEntries(value)) {
    // Defined, never set (an own `__proto__` key stays a key, as the spread kept it).
    ObjectDefineProperty(copy, key, {
      value: ownCopy(entry, depth - 1),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return copy;
}

/**
 * A copy of `request` with a report of its own, for a SUBMISSION of its own (one object submitted again): what flood control then writes
 * into it (the note, its count) never reaches the submission still waiting to send. It keeps the exemption mark, which says what the
 * report IS; not the counts, which belong to the earlier submission. May throw (a getter), as reading the request does.
 */
export function resubmissionOf<T extends ReportingRequest>(request: T): T {
  // Every nested value a handler can edit in place is a copy of its own (review on #346: an `after` that pushed a label onto one submission
  // reached the other): plain lists and records, the crash's frames included. Bytes and class instances are kept as they are.
  const fields = ObjectFromEntries(
    ObjectEntries(request).map(([key, value]) => [key, ownCopy(value, OWN_COPY_DEPTH)]),
  );
  // A report that is no plain record (a class instance) is still a report of its own, one level deep, as it always was.
  if (fields.report === request.report) fields.report = { ...request.report };
  const copy = fields as unknown as T;
  if (EXEMPT.has(request)) EXEMPT.add(copy);
  const onSent = EXEMPT_SENT.get(request);
  if (onSent !== undefined) EXEMPT_SENT.set(copy, onSent);
  return copy;
}

/**
 * Why `request` is exempt from flood control, or `undefined` when it is a detected in-page error that is limited. Never throws.
 * @internal
 */
export function floodControlExemption(
  request: ReportingRequest,
): FloodControlExemption | undefined {
  return EXEMPT.has(request) ? 'marked' : exemptionByKind(request);
}

/** The exemption a request has by what it IS, its mark aside. */
function exemptionByKind(request: ReportingRequest): FloodControlExemption | undefined {
  try {
    const { report, source } = request;
    if (report.type === 'bug') return 'bug';
    const crash = report.crash;
    if (crash != null && crash.exception_type !== 'error') return 'native';
    if (!(FLOOD_CONTROLLED_MECHANISMS as readonly unknown[]).includes(source.mechanism))
      return 'not-detected';
    return detectedReportSignature(request) === undefined ? 'unreadable' : undefined;
  } catch {
    return 'unreadable'; // fail open: it is sent
  }
}

/** @internal */
export interface DetectedReportAdmission {
  admitted: boolean;
  /** On an admitted report after drops: description lines that say how many were not sent. */
  note?: string;
  /** Why the report was admitted without being limited. */
  exemption?: FloodControlExemption;
  /**
   * Spend the budgets and clear the drop counts the note reported. Call it only when the report is really submitted; a decision never
   * committed (the application vetoed the report) costs nothing. Idempotent.
   */
  commit(): void;
  /**
   * The committed report never reached the pipeline (its submission threw): the drops its note reported are owed again, to the next
   * detected report sent. The budgets stay spent. A no-op before `commit`; idempotent.
   */
  release(): void;
}

/** @internal */
export interface DetectedReportLimiter {
  /** Decide a detected report: admitted (nothing spent until `commit`) or dropped (counted). Never throws. */
  admit(request: ReportingRequest): DetectedReportAdmission;
  /**
   * An admitted, LIMITED detected report was NOT committed because the report queue is full (it would have been refused as an
   * overflow): count it as a drop of its own kind, told once through `onError` and noted on the next detected report sent. The client
   * asks only for limited reports with flood control on: an exempt report (a bug, a hang, the first fatal one) or any report with
   * flood control off is submitted as before, its recovery marker kept by the overflow. What `request` carried (see
   * {@link carryFloodNote}) is owed again with it. With flood control off, nothing is counted or told. Never throws.
   */
  refused(request: ReportingRequest): void;
  /**
   * A decided report that is not sent because a filter took it out (the ignore filters, or the application's `before` vetoed it): what
   * it carried (see {@link carryFloodNote}) is owed again, unless flood control is off. It is not a drop itself (the application's
   * verdict) and nothing is told.
   */
  notSent(request: ReportingRequest): void;
  /**
   * `count` reports dropped BEFORE they reached this limiter (an Electron renderer window that forwards more than main's per-window
   * rate): counted as drops, noted on the next detected report sent; each `reason` is told once through `onError`. Only a positive
   * whole count is counted, at most 1,000,000; a count of nothing, or flood control off, counts and tells nothing. Never throws.
   */
  droppedUpstream(count: number, reason: string): void;
}

export interface DetectedReportLimiterDeps {
  /** Told once per kind of drop (the long-window cap, the signature budget). */
  onError?: (error: unknown) => void;
  /** Test seam: how many signatures are remembered. Default 256. */
  maxSignatures?: number;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const noop = (): void => undefined;

/** The drop count each admission's note reports. */
const NOTED_BY = new WeakMap<DetectedReportAdmission, number>();

/** Drops as a running total; `noted` is the total that a SENT report has already reported. */
interface DropCount {
  total: number;
  noted: number;
}

/** One remembered signature: its budget, its drops, and how many of its reports were SENT (committed and not released). */
interface SignatureEntry {
  limiter: RateLimiter;
  drops: DropCount;
  sent: number;
}

/** @internal */
export function createDetectedReportLimiter(
  clock: Clock,
  limits: ResolvedDetectedReportLimit | false,
  deps: DetectedReportLimiterDeps = {},
): DetectedReportLimiter {
  const onError = deps.onError ?? (() => undefined);
  const maxSignatures = deps.maxSignatures ?? MAX_SIGNATURES;
  const bySignature = new Map<string, SignatureEntry>();
  const cap =
    limits === false
      ? undefined
      : createRateLimiter(clock, { limit: limits.maxReports, windowMs: limits.maxReportsWindowMs });
  const drops: DropCount = { total: 0, noted: 0 };
  const told = new Set<string>();
  /**
   * Drops owed to the next detected report sent. OFF (`limits === false`), flood control counts, notes and tells NOTHING, whatever
   * entry point reports them: a forwarded report's own description already says what its client dropped.
   */
  const owe = (count: number): void => {
    if (limits !== false) drops.total += count;
  };

  const tell = (kind: string, message: string, tunable = true): void => {
    if (told.has(kind)) return;
    told.add(kind);
    try {
      onError(
        new Error(
          `Bugsee flood control: ${message}. Further drops are counted and noted on the next detected report sent${tunable ? '; tune or disable with the limitDetectedReports launch option' : ''}.`,
        ),
      );
    } catch {
      // a throwing sink must not change the verdict
    }
  };

  const entryOf = (signature: string, budget: ResolvedDetectedReportLimit): SignatureEntry => {
    let entry = bySignature.get(signature);
    if (entry !== undefined) {
      bySignature.delete(signature); // re-inserted below: the Map's order is least-recently-seen first
    } else {
      entry = {
        limiter: createRateLimiter(clock, {
          limit: budget.perSignature,
          windowMs: budget.perSignatureWindowMs,
        }),
        drops: { total: 0, noted: 0 },
        sent: 0,
      };
      if (bySignature.size >= maxSignatures) {
        bySignature.delete(bySignature.keys().next().value as string); // size ≥ maxSignatures ≥ 1: there is an oldest
      }
    }
    bySignature.set(signature, entry);
    return entry;
  };

  /**
   * The admission of a report that is sent: its note (what was dropped since the drops were last noted) and the commit that spends
   * `spend` and marks those drops noted, with the release that gives them back.
   */
  const admitted = (
    request: ReportingRequest,
    entry: SignatureEntry | undefined,
    spend: () => void,
    exemption?: FloodControlExemption,
  ): DetectedReportAdmission => {
    const repeatsThrough = entry?.drops.total ?? 0;
    const repeats = entry === undefined ? 0 : repeatsThrough - entry.drops.noted;
    const droppedThrough = drops.total;
    const dropped = droppedThrough - drops.noted;
    const lines: string[] = [];
    if (repeats > 0) {
      // "Since its previous report" only when there WAS one: an error whose reports were all vetoed (or released) was never sent.
      lines.push(
        entry !== undefined && entry.sent > 0
          ? `Not sent (flood control): ${plural(repeats, 'repeat', 'repeats')} of this error since its previous report.`
          : `Not sent (flood control): ${plural(repeats, 'earlier occurrence', 'earlier occurrences')} of this error.`,
      );
    }
    if (dropped > 0) {
      // The repeats are among them: the two lines overlap, so say so rather than let a reader add them up.
      lines.push(
        `Not sent (flood control): ${plural(dropped, 'detected report', 'detected reports')} since the previous detected report sent${repeats > 0 ? ' (the repeats above included)' : ''}.`,
      );
    }
    let state: 'decided' | 'committed' | 'released' = 'decided';
    // What THIS commit marked noted, so a release gives back exactly that and never what another report noted.
    let raisedRepeats = 0;
    let raisedDropped = 0;
    const commit = (): void => {
      if (state !== 'decided') return;
      state = 'committed';
      spend();
      // Only what THIS note reported is cleared: drops decided since (or noted by another report in between) stay owed.
      if (entry !== undefined) {
        entry.sent++;
        const was = entry.drops.noted;
        entry.drops.noted = MathMax(was, repeatsThrough);
        raisedRepeats = entry.drops.noted - was;
      }
      const was = drops.noted;
      drops.noted = MathMax(was, droppedThrough);
      raisedDropped = drops.noted - was;
    };
    const release = (): void => {
      if (state !== 'committed') return;
      state = 'released';
      if (entry !== undefined) {
        entry.sent--;
        entry.drops.noted -= raisedRepeats;
      }
      drops.noted -= raisedDropped;
      owe(takeCarried(request)); // the note it carried in never left either
    };
    const admission: DetectedReportAdmission = { admitted: true, commit, release };
    if (lines.length > 0) admission.note = lines.join('\n');
    if (dropped > 0) NOTED_BY.set(admission, dropped);
    if (exemption !== undefined) admission.exemption = exemption;
    return admission;
  };

  /** Remember on the request how many drops its note reports (for a client that forwards it on). */
  const recordNote = (
    request: ReportingRequest,
    admission: DetectedReportAdmission,
  ): DetectedReportAdmission => {
    const count = NOTED_BY.get(admission);
    if (count !== undefined) NOTE_COUNTS.set(request, count);
    return admission;
  };

  return {
    admit(request) {
      const exemption = floodControlExemption(request);
      if (exemption !== undefined) {
        // A MARKED detected report (process-fatal, or forwarded already limited) is not limited, but it is a detected report SENT: it
        // carries the drop note, and is often the only report a dying process still gets out.
        if (exemption === 'marked' && exemptionByKind(request) === undefined) {
          return recordNote(
            request,
            admitted(
              request,
              bySignature.get(rememberedSignatureKey(detectedReportSignature(request) as string)),
              EXEMPT_SENT.get(request) ?? noop,
              exemption,
            ),
          );
        }
        return { admitted: true, exemption, commit: noop, release: noop };
      }
      const signature = rememberedSignatureKey(detectedReportSignature(request) as string); // not exempt, so it has one
      const drop = (entry: SignatureEntry | undefined): DetectedReportAdmission => {
        drops.total += 1 + takeCarried(request);
        if (entry !== undefined) entry.drops.total++;
        return { admitted: false, commit: noop, release: noop };
      };
      // Every bound is ASKED before any is spent, so a report one bound refuses costs the others nothing. The CAP first, and before
      // the signature is remembered: a flood of distinct errors the cap drops must not evict the budgets of the errors it remembers.
      // A cap drop of an error already remembered is still one of its repeats.
      if (limits !== false && cap !== undefined && !cap.canAcquire()) {
        tell(
          'cap',
          `dropping detected reports beyond ${limits.maxReports} per ${limits.maxReportsWindowMs} ms (a sliding window)`,
        );
        return drop(bySignature.get(signature));
      }
      const entry = limits === false ? undefined : entryOf(signature, limits);
      if (limits !== false && entry !== undefined && !entry.limiter.canAcquire()) {
        tell(
          'signature',
          `dropping repeats of an error beyond ${limits.perSignature} per ${limits.perSignatureWindowMs} ms (a sliding window)`,
        );
        return drop(entry);
      }
      return recordNote(
        request,
        admitted(request, entry, () => {
          cap?.tryAcquire();
          entry?.limiter.tryAcquire();
        }),
      );
    },
    refused(request) {
      if (limits === false) return;
      owe(1 + takeCarried(request));
      tell('queue', 'dropping detected reports while the report queue is full', false);
    },
    notSent(request) {
      owe(takeCarried(request));
    },
    droppedUpstream(count, reason) {
      const counted = boundedCount(count);
      if (limits === false || counted === 0) return; // off, or nothing dropped: nothing to count or tell
      owe(counted);
      tell(`upstream:${reason}`, reason, false);
    },
  };
}
