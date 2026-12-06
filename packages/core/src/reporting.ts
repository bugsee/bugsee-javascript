import type { Mechanism, ReportingTriggerType } from '@bugsee/protocol';
import type { AttributeValue, IssueType, SeverityName } from '@bugsee/types';
import type { CrashJson, NativeCrashJson } from './crash';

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
}

// The thrown value a request was built from, out-of-band like `derivedSeverity` below, so it is never
// serialized into a marker or a bundle and the request shape is unchanged.
const thrownValues = new WeakMap<ReportingRequest, unknown>();

/** The thrown value `request` was created from (`ReportingRequestInit.thrown`); `undefined` when none. */
export function thrownValueOf(request: ReportingRequest): unknown {
  return thrownValues.get(request);
}

const defaultGenerateId = (): string =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function defaultType(trigger: ReportingTriggerType): IssueType {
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
const derivedSeverity = new WeakSet<Report>();

/** True when the report's severity is the built-in per-type default, not one a caller asked for. */
export function hasDefaultSeverity(report: Report): boolean {
  return derivedSeverity.has(report);
}

function defaultSeverity(type: IssueType): SeverityName {
  return type === 'crash' ? 'blocker' : 'high';
}

export function createReportingRequest(
  init: ReportingRequestInit,
  generateId: () => string = defaultGenerateId,
): ReportingRequest {
  const id = init.id ?? generateId();
  const type = init.type ?? defaultType(init.source.type);
  const severity = init.severity ?? defaultSeverity(type);
  const report: Report = {
    id,
    type,
    severity,
    labels: init.labels ?? [],
    attributes: {},
    signatures: init.signatures ?? [],
    ...(init.summary !== undefined ? { summary: init.summary } : {}),
    ...(init.description !== undefined ? { description: init.description } : {}),
    ...(init.email !== undefined ? { email: init.email } : {}),
    ...(init.crash !== undefined ? { crash: init.crash } : {}),
    ...(init.attachments !== undefined ? { attachments: init.attachments } : {}),
    ...(init.userAttachments !== undefined ? { userAttachments: [...init.userAttachments] } : {}),
  };
  if (init.severity === undefined) {
    derivedSeverity.add(report);
  }
  const request: ReportingRequest = { id, source: init.source, report };
  thrownValues.set(request, init.thrown);
  return request;
}
