import {
  APP_TOKEN_FILENAME,
  BUNDLE_FILE_SUFFIX,
  DEFAULT_FILENAMES,
  type EnvironmentEnvelope,
  type FileType,
  INPUT_STREAM_VERSION,
  MANIFEST_JSON_FILENAME,
  MANIFEST_VERSION,
  type ManifestFileEntry,
  type ManifestJson,
  type Mechanism,
  REPORT_MECHANISMS,
  REPORTING_TRIGGER_TYPES,
  REQUEST_JSON_FILENAME,
  type ReportingTriggerType,
  type RequestJson,
  type Severity,
  severityToWire,
  VIDEO_AUX_VERSION,
} from '@bugsee/protocol';
import type { AttributeValue, IssueType, SeverityName } from '@bugsee/types';
import {
  ArrayIsArray,
  JSONStringify,
  MathFloor,
  NumberIsFinite,
  ObjectEntries,
  ObjectFromEntries,
  ObjectKeys,
} from '@bugsee/util';
import { attachmentData, MAX_REPORT_ATTACHMENT_BYTES, refusalText } from './attachment-data';
import { resolveUserAttachments } from './attachments';
import type { BundleSink } from './bundle-sink';
import { type BundleFile, writeBundleZip } from './bundle-writer';
import type { Clock } from './clock';
import type { CaptureDataEntry } from './contracts';
import { stampCrashProvenance } from './crash';
import { wireCrash } from './crash-wire';
import type { FileStreamEncoder } from './file-stream-encoder';
import { arrayTag, isPlainRecord, NOT_A_LIST, snapshotList } from './list-snapshot';
import {
  defaultSeverity,
  defaultType,
  MAX_REPORT_LIST,
  parseSeverityName,
  type ReportAttachment,
  type ReportingRequest,
} from './reporting';
import {
  type RequestContext,
  type RequestContextSnapshot,
  readContextIds,
  readContextString,
} from './request-context';
import { scrubStackTextBounded, withoutPartialRedaction } from './stack';
import { bounded, MAX_TEXT_FIELD_LENGTH, TRUNCATED } from './text-bound';
import type { Bundle } from './transport';

// Report assembly (trigger path, bundle layout, Android CaptureExporter). Turns
// a ReportingRequest + the captured data (grouped by file type, from CaptureExporter.drain()) into a
// Bundle: request.json (from the Report + Environment + source mechanism), manifest.json (file
// inventory + time bounds + attributes), the apptoken file, and one JSON file per captured file-type,
// zipped. Pure + synchronous; the Client reads the CaptureExporter (drain()) and passes the data.

export interface BundleAssemblyContext {
  /** Plain-text app token (apptoken file). */
  appToken: string;
  /** Platform-built environment envelope (request.json `environment`). */
  environment: EnvironmentEnvelope;
  /** Global attributes (manifest `attrs`). */
  attributes: Record<string, AttributeValue>;
  /**
   * Global user identifier (Environment.getUserIdentifier()); becomes request.json `email` when set —
   * Android maps the user identifier to the `email` field ("email from global scope"). Null when unset.
   */
  userIdentifier?: string | null;
  /**
   * The active request context captured at report-submit time. When present, its
   * `contextId` becomes request.json `context_id`, and its `user`/`attributes` OVERRIDE the global ones
   * (the report reflects the request it fired in). Absent → global behavior unchanged.
   */
  requestContext?: RequestContext | RequestContextSnapshot;
  /**
   * The report's id (`reportIdOf`, or the recovery marker's key): becomes request.json `idempotency_key`, the stable id the collector
   * deduplicates a repeated create-issue on (#708). Minted once per report and carried by its marker and staged bundle, so the live
   * upload and every recovery send the SAME value. Sent only when it fits the wire contract (see {@link IDEMPOTENCY_KEY}).
   */
  idempotencyKey?: string;
  /** Clock for created_on + manifest time bounds. */
  clock: Clock;
  /** Bundle archive name; defaults to `<random20>.bundle.zip`. Injectable for tests. */
  fileName?: () => string;
  /**
   * Per-file-type BINARY encoders. A file type with an encoder here is serialized to bytes by it (e.g.
   * `replay` → the gzipped `replay.bin` rrweb stream, encoder from `@bugsee/replay`) instead of the default
   * JSON path — keeping core codec-free. The encoder receives the type's ordered payloads (`entry.data`).
   */
  fileEncoders?: Partial<Record<FileType, (payloads: unknown[]) => Uint8Array>>;
  /**
   * Per-file-type STREAMING encoders (the replay's `replay.bin`): honoured by the streaming assembler only, and preferred
   * over `fileEncoders` for the same type. See {@link FileStreamEncoder}.
   */
  streamEncoders?: Partial<Record<FileType, FileStreamEncoder>>;
  /** Where the streaming assembler writes the zip as it is built. Default: memory (see {@link BundleSink}). */
  sink?: BundleSink;
  /**
   * Gives the page its turn (the browser's `scheduler.yield()`): the STREAMING assembler awaits it between entries once a slice of
   * its reading has run about 16 ms, so a large report is not one long task. Absent (every other runtime, and a crash) = never
   * yields. It must settle; a rejection is ignored.
   */
  yieldToMain?: () => Promise<void>;
  /** Sink for non-fatal problems (a dropped user attachment). Absent → they are dropped silently. */
  onError?: (error: unknown) => void;
  /**
   * The CONFIGURED default severity of each issue type (`reportDefault{Crash,Error,Bug}Priority`): what a report severity the upload
   * contract does not declare is sent as. A type it does not name, or no map at all (a recovered marker), takes the built-in default.
   */
  defaultSeverities?: Partial<Record<IssueType, SeverityName>>;
}

const ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function randomBundleFileName(): string {
  let name = '';
  for (let i = 0; i < 20; i += 1) {
    name += ALPHANUMERIC.charAt(MathFloor(Math.random() * ALPHANUMERIC.length));
  }
  return name + BUNDLE_FILE_SUFFIX;
}

function defaultSummary(type: IssueType): string {
  if (type === 'crash') {
    return 'Crash';
  }
  if (type === 'error') {
    return 'Error';
  }
  return 'Bug Report';
}

export function fileNameForType(type: FileType): string {
  return type === 'attachment' ? 'attachment' : DEFAULT_FILENAMES[type];
}

/**
 * The JSON text around the comma-joined items of one file type, for the STREAMING assembler: `open` + items + `close`
 * equals `JSON.stringify(serializeFileData(type, payloads))`. `single` is the `profile` file, which is the first item
 * alone (a bare object). An equivalence test pins the two against each other, so a new shape cannot be added to one.
 */
export function fileShape(type: FileType): { open: string; close: string; single: boolean } {
  if (type === 'performance') {
    return { open: '{"transactions":[', close: ']}', single: false };
  }
  if (type === 'video.aux') {
    return {
      open: `{"version":${JSONStringify(VIDEO_AUX_VERSION)},"events":[`,
      close: ']}',
      single: false,
    };
  }
  if (type === 'input') {
    return {
      open: `{"version":${JSONStringify(INPUT_STREAM_VERSION)},"events":[`,
      close: ']}',
      single: false,
    };
  }
  if (type === 'profile') {
    return { open: '', close: '', single: true };
  }
  return { open: '[', close: ']', single: false };
}

// Per-type JSON shape. Most file types serialize to a top-level ARRAY of payloads. Four exceptions:
// `performance.json` = `{ transactions: [...] }`; `profile.json` = the SINGLE bare V8 CPU
// profile object (.cpuprofile — DevTools/speedscope-loadable); and `input.json` and `video.aux.json`
// carry the wire spec's own versioned envelope, `{ version, events: [...] }`
// (`specs/sdk/reporting/bundle/{input,video-aux}.md`). Those two need the version for the same reason:
// a consumer keys its decoding on it — `button`/`buttonMask`/`metaState`/scroll for `input`, and for
// `video.aux` whether the frame is in display pixels (version 1) or in the coordinates' own units
// (version 2), which are the same numbers meaning different things. Binary streams
// (replay/screenshot/attachment) are platform-tier provider concerns; when those land the assembler
// branches further (passing a Uint8Array `data` through).
function serializeFileData(type: FileType, payloads: unknown[]): unknown {
  if (type === 'performance') {
    return { transactions: payloads };
  }
  if (type === 'video.aux') {
    return { version: VIDEO_AUX_VERSION, events: payloads };
  }
  if (type === 'profile') {
    // The single CPU profile captured at report time. The assembler only iterates file types that have
    // ≥1 entry (CaptureExporter.drain seeds non-empty groups; the profile snapshot emits 0-or-1 and omits
    // the key when 0), so payloads[0] is always present here.
    return payloads[0];
  }
  if (type === 'input') {
    return { version: INPUT_STREAM_VERSION, events: payloads };
  }
  return payloads;
}

const REPORT_FIELDS = [
  'id',
  'type',
  'severity',
  'summary',
  'description',
  'email',
  'labels',
  'signatures',
  'attributes',
  'crash',
  'attachments',
  'userAttachments',
] as const;
const SOURCE_FIELDS = ['type', 'mechanism', 'origin'] as const;
const REQUIRED_LISTS: readonly string[] = ['labels', 'signatures'];

/**
 * The request as assembly reads it: its report and source, and each of their fields, read ONCE, guarded, into plain objects (round 18:
 * a request a handler kept and edited later, a forwarded or recovered one, reaches assembly unchecked; a revoked Proxy or a throwing
 * getter in it threw out of assembly and the report was lost, untold). What cannot be read is absent: a report that is not an object
 * is sent with the SDK's defaults (no labels, no signatures). What could not be read is told by {@link buildRequestJson}, in its one
 * diagnostic. A request already made readable is returned as it is. Never throws.
 * @internal
 */
export function readableRequest(request: unknown): ReportingRequest {
  if (typeof request === 'object' && request !== null && readProblems.has(request)) {
    return request as ReportingRequest;
  }
  const problems: string[] = [];
  const read = (owner: unknown, key: string, label: string): unknown => {
    try {
      return (owner as Record<string, unknown>)[key];
    } catch {
      problems.push(`${label} cannot be read`);
      return undefined;
    }
  };
  const record = (
    owner: unknown,
    key: string,
    label: string,
    fields: readonly string[],
  ): Record<string, unknown> => {
    const value = read(owner, key, label);
    const out: Record<string, unknown> = {};
    if (value == null) return out;
    if (!isPlainRecord(value)) {
      problems.push(`${label} is not an object`);
      return out;
    }
    for (const field of fields) {
      const told = problems.length;
      const item = read(value, field, `${label} ${field}`);
      if (item !== undefined) out[field] = item;
      // A list the report must have, unreadable, is sent as none: told once, as unreadable (not again as "not an array").
      else if (problems.length > told && REQUIRED_LISTS.includes(field)) out[field] = [];
    }
    return out;
  };
  const before = problems.length;
  const source = record(request, 'source', 'Report source', SOURCE_FIELDS);
  const report = record(request, 'report', 'Report', REPORT_FIELDS);
  if (problems.length > before && ObjectKeys(report).length === 0) {
    // No report at all: the SDK's defaults, so only what was lost is told (not every list it then lacks).
    report.labels = [];
    report.signatures = [];
  }
  const readable = {
    id: read(request, 'id', 'Report request id'),
    source,
    report,
  } as unknown as ReportingRequest;
  readProblems.set(readable, problems);
  return readable;
}

/** What {@link readableRequest} tells of a source type it cannot read (it is sent anyway, as a trigger: see buildRequestJson). */
const SOURCE_TYPE_UNREAD = 'Report source type cannot be read';

/** What {@link readableRequest} could not read of each request it made, told by {@link buildRequestJson}. */
const readProblems = new WeakMap<object, readonly string[]>();

/** What the collector accepts as `idempotency_key` (spec, bugsee/specs `sdk/reporting/api/issues.md`): 1-64 of `[A-Za-z0-9._:-]`. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,64}$/;

/** request.json: metadata from the Report + the wire source mechanism + the environment. Shared by both assemblers. */
export function buildRequestJson(
  request: ReportingRequest,
  context: BundleAssemblyContext,
  now: number,
): RequestJson {
  const { report, source } = request;
  // Wire `email` = a per-report email if set, else the request-context user (when the report fired in a
  // request), else the global user identifier (Android "email from global scope"). Emitted only when it
  // is a non-empty string.
  // An empty request-context user means "no request user" → fall back to the global user (|| coerces ''
  // to undefined so the ?? chain continues), rather than emitting/suppressing an empty email.
  // Every field assembly had to fix, told in ONE diagnostic for the whole request.
  const unread = readProblems.get(request) ?? [];
  // An unreadable source TYPE is still sent (as its report type's trigger): told once, with what was sent (round 19), not twice.
  const typeUnread = unread.includes(SOURCE_TYPE_UNREAD);
  const fixed: string[] = unread
    .filter((problem) => problem !== SOURCE_TYPE_UNREAD)
    .map((problem) => `${problem}: not sent`);
  const told = (text: string): void => {
    fixed.push(text);
  };
  const type = contractType(report.type, source.type, told);
  const labels = stringsOnly(report.labels, 'labels', told).map(shortText);
  const signatures = stringsOnly(report.signatures, 'signatures', told).map(shortText);
  // A content field of the wrong type (an `after` handler, an async `before` still editing, a forwarded report) is LEFT OUT, or the
  // SDK's own default is sent: never put back from anywhere, so nothing a scrubber removed returns. The members do the same.
  const summary = bounded(
    optionalString(report.summary, 'summary', told, `sent as "${defaultSummary(type)}"`) ??
      defaultSummary(type),
    MAX_SUMMARY_LENGTH,
  );
  // Every frame line scrubbed like the crash frames, whoever wrote the description (a platform detector's `Suppressed:` lines, a
  // forwarded or recovered report, a handler): round 14, a token in a script URL's query reached the wire here. Scrubbed FIRST, then
  // cut (#688): a cut taken first can land inside a multi-line `data:` body and leave body lines the scrubber reads as frames. The scrub
  // reads at most SCRUB_INPUT_LIMIT characters (fail-closed past it), and the cut never ends in half a redaction marker.
  const description = mapDefined(
    optionalString(report.description, 'description', told),
    (text) => {
      const scrubbed = scrubStackTextBounded(text);
      return scrubbed.length > MAX_DESCRIPTION_LENGTH
        ? bounded(scrubbed, MAX_DESCRIPTION_LENGTH, withoutPartialRedaction)
        : scrubbed;
    },
  );
  const ownEmail = optionalString(report.email, 'email', told);
  const crash: unknown = report.crash;
  // What crash.json is written from is fixed (serialised, fitted to the worker's shape) by the members; told HERE, in this one diagnostic.
  if (crash != null && !isPlainRecord(crash)) told('Report crash is not an object: not sent');
  else wireCrash(crash, told);
  const attachments: unknown = report.attachments;
  if (attachments != null && !isList(attachments)) {
    told('Report attachments is not a list: not sent');
  }
  const userAttachments: unknown = report.userAttachments;
  if (userAttachments != null && !isList(userAttachments)) {
    told('Report userAttachments is not a list: not sent');
  }
  // The request context, each field read ONCE and guarded (round 20): the client hands over a plain snapshot, but this is a public
  // assembler, and a context the application broke (a throwing accessor, a revoked trace, a contextId that is not a string) cost the
  // report, or failed the collector's schema. Only the broken field is left out, told here.
  const requestContext = readContextIds(context.requestContext, told);
  const contextUser =
    requestContext === undefined
      ? undefined
      : readContextString(context.requestContext, 'user', told);
  const email = mapDefined(
    ownEmail ?? (contextUser || undefined) ?? context.userIdentifier ?? undefined,
    shortText,
  );
  const origin: unknown = source.origin;
  if (origin != null && typeof origin !== 'string')
    told('Report source origin is not a string: not sent');
  const severity = contractSeverity(
    report.severity,
    context.defaultSeverities?.[type] ?? defaultSeverity(type),
    told,
  );
  reportAttributes(report.attributes, told); // sent by the manifest; told HERE, in this one diagnostic
  const mechanism = contractMechanism(source.mechanism, told);
  const trigger = contractTrigger(source.type, type, typeUnread ? () => undefined : told);
  if (typeUnread) told(`${SOURCE_TYPE_UNREAD}: sent as "${trigger}"`);
  if (fixed.length > 0) context.onError?.(new Error(fixed.join('; ')));

  // request.json: metadata from the Report + the wire source mechanism + the environment.
  return {
    type,
    summary,
    severity,
    source: {
      // The TRIGGER, which the collector classifies on and matches notification filters against.
      type: trigger,
      mechanism,
      ...(typeof origin === 'string' ? { origin: shortText(origin) } : {}), // null is absent: forwarded JSON, a marker
    },
    created_on: new Date(now).toISOString(),
    environment: context.environment,
    // A key that does not fit the contract is left out (the report then dedupes on nothing, as before): never a reason to lose it.
    ...(context.idempotencyKey !== undefined && IDEMPOTENCY_KEY.test(context.idempotencyKey)
      ? { idempotency_key: context.idempotencyKey }
      : {}),
    ...(requestContext?.contextId !== undefined ? { context_id: requestContext.contextId } : {}),
    // The active trace → the cross-project join key on the report envelope.
    ...(requestContext?.trace !== undefined
      ? { trace_id: requestContext.trace.traceId, span_id: requestContext.trace.spanId }
      : {}),
    // `!= null`: JSON's null (a forwarded renderer report, a recovery marker) is absent; the contract types it a string.
    ...(description !== undefined ? { description } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(email !== undefined && email !== '' ? { email } : {}),
    ...(signatures.length > 0 ? { signatures } : {}),
  };
}

// The upload contract's values (`upload-contract.schema.json#/definitions/requestJson`). A value of the right JavaScript type can still be
// one it does not declare: a `before` that returns severity 'urgent', a recovered marker an older SDK wrote, a forwarded renderer report.
// The collector REJECTS an issue type it does not know, and a severity it cannot read reached the wire as none (its "very low"). It is the
// incident, so assembly sends the nearest valid value and tells (`context.onError`); it never drops it. One place, both assemblers.

const ISSUE_TYPES: readonly unknown[] = ['bug', 'crash', 'error'];

/**
 * A value as the told text shows it: a primitive as JSON, anything else by its kind (round 18: `JSON.stringify` of a BigInt threw, and of
 * a Proxy of length 2^32-1 never ended, losing the report the text was about). Never throws.
 */
function shown(value: unknown): string {
  if (typeof value === 'string') return JSONStringify(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  if (value === undefined) return 'undefined';
  if (typeof value !== 'object') return `a ${typeof value}`;
  return arrayTag(value) === true ? 'a list' : 'an object';
}

/** The report's issue type, else the one its trigger gives. */
function contractType(type: unknown, trigger: unknown, told: (text: string) => void): IssueType {
  if (ISSUE_TYPES.includes(type)) return type as IssueType;
  const sent = defaultType(trigger as ReportingTriggerType);
  told(`Report type ${shown(type)} is not an issue type: sent as "${sent}"`);
  return sent;
}

/** The wire severity of a severity name (any case), else of `fallback`: the (configured) default of the type the report is sent as. */
function contractSeverity(
  severity: unknown,
  fallback: SeverityName,
  told: (text: string) => void,
): Severity {
  const name = parseSeverityName(severity);
  if (name !== undefined) return severityToWire(name);
  told(`Report severity ${shown(severity)} is not a severity name: sent as "${fallback}"`);
  return severityToWire(fallback);
}

/** The trigger each issue type is sent with when the report's own `source.type` is not one the contract declares. */
const TRIGGER_OF: Readonly<Record<IssueType, ReportingTriggerType>> = {
  crash: 'crash',
  error: 'error',
  bug: 'unknown',
};

/** A declared trigger, else the one of the issue type the report is sent as, told. */
function contractTrigger(
  trigger: unknown,
  type: IssueType,
  told: (text: string) => void,
): ReportingTriggerType {
  if ((REPORTING_TRIGGER_TYPES as readonly unknown[]).includes(trigger)) {
    return trigger as ReportingTriggerType;
  }
  const sent = TRIGGER_OF[type];
  told(`Report source type ${shown(trigger)} is not a trigger: sent as "${sent}"`);
  return sent;
}

/** A declared mechanism; absent (or null) is `programmatic`, anything else is too, and told. */
function contractMechanism(mechanism: unknown, told: (text: string) => void): Mechanism {
  if ((REPORT_MECHANISMS as readonly unknown[]).includes(mechanism)) return mechanism as Mechanism;
  if (mechanism != null) {
    told(`Report source mechanism ${shown(mechanism)} is not a mechanism: sent as "programmatic"`);
  }
  return 'programmatic';
}

/** The longest `summary` request.json carries, in characters (a longer one is cut, ending in {@link TRUNCATED}). */
export const MAX_SUMMARY_LENGTH = 1024;
/** The longest `description` request.json carries, in characters. */
export const MAX_DESCRIPTION_LENGTH = 64 * 1024;
/** The longest of each other free-text value request.json carries (the email, the source origin, each label and signature), and what a cut one ends in. */
export { MAX_TEXT_FIELD_LENGTH, TRUNCATED };

const shortText = (text: string): string => bounded(text, MAX_TEXT_FIELD_LENGTH);

const mapDefined = <T, U>(value: T | undefined, map: (value: T) => U): U | undefined =>
  value === undefined ? undefined : map(value);

/** An optional string: absent (or null) is absent; anything else that is not a string is left out, and told (`instead`: what is sent). */
function optionalString(
  value: unknown,
  key: string,
  told: (text: string) => void,
  instead = 'not sent',
): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value;
  told(`Report ${key} is not a string: ${instead}`);
  return undefined;
}

/**
 * Whether `value` is a list (an array; a revoked Proxy counts, so the reader that snapshots it tells that it cannot be read). Never throws.
 */
const isList = (value: unknown): boolean => {
  try {
    return ArrayIsArray(value);
  } catch {
    return true;
  }
};

/**
 * The string entries of a list (labels, signatures); how many were left out is told. A value that is not a list, a list that cannot be
 * read, or one longer than MAX_REPORT_LIST sends none, told. Read ONCE ({@link snapshotList}, round 17: a Proxy answered the bound check
 * 1 and the walk 2^32-1); `before` and `after` settle such a list first, so this guards a forwarded or recovered request.
 */
function stringsOnly(value: unknown, key: string, told: (text: string) => void): string[] {
  const list = snapshotList(value, MAX_REPORT_LIST);
  if (typeof list === 'string') {
    told(`Report ${key} ${list}: not sent`);
    return [];
  }
  const kept = list.filter((entry): entry is string => typeof entry === 'string');
  const left = list.length - kept.length;
  if (left > 0) told(`Report ${key}: ${left} of ${list.length} entries are not strings: not sent`);
  return kept;
}

/** The most a report attachment (the SDK's own, a `.dmp`) may hold; a larger one is skipped, told. */
export { MAX_REPORT_ATTACHMENT_BYTES };
/** The longest report attachment name (a zip member name). */
export const MAX_ATTACHMENT_NAME_LENGTH = 255;

/** A report attachment's name is a zip member name: a non-empty string, bounded, with no control character. */
function usableMemberName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '__proto__' &&
    name.length <= MAX_ATTACHMENT_NAME_LENGTH &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
    !/[\u0000-\u001f\u007f]/.test(name)
  );
}

/**
 * The per-report members that are not a rolling capture stream: the crash detail, the report's attachments and the
 * application's attachments. Shared by both assemblers. `dataNames` are the bundle member names already taken by the
 * captured data (an attachment must not clash with one).
 */
export function buildReportMembers(
  report: ReportingRequest['report'],
  context: BundleAssemblyContext,
  dataNames: readonly string[],
): { files: ManifestFileEntry[]; typedFiles: BundleFile[] } {
  const files: ManifestFileEntry[] = [];
  const typedFiles: BundleFile[] = [];
  // Structured crash detail (`crash.json`) — a per-report file (not a rolling capture stream) built
  // from the thrown Error at report time. The backend crash pipeline reads it for stack symbolication.
  //
  // The `source_*` provenance is stamped HERE rather than in `buildCrashJson`, because this is the one
  // place that holds both the crash and the environment this bundle emits — which is what the mirror rule
  // requires (the values must be copies of `request.json`'s, taken in the same code path, so they cannot
  // drift). It also means every crash path gets it for free: handled `logException`, each platform's
  // uncaught detection provider, and the recovered native minidump all converge on this line.
  // Not an object (told by buildRequestJson): no crash.json, never one written from what is not a crash. What is written is a copy
  // that serialises and fits the worker's shape (`wireCrash`; its fixes told by buildRequestJson): a crash a handler left with a
  // cycle threw here, and the whole report was lost.
  const crash = wireCrash(report.crash);
  if (crash !== undefined) {
    const crashFilename = fileNameForType('crash');
    files.push({ filename: crashFilename, type: 'crash' });
    typedFiles.push({
      name: crashFilename,
      data: JSONStringify(stampCrashProvenance(crash as never, context.environment)),
    });
  }

  // Report-level attachments (`attachment`) — extra binary/text files written verbatim (e.g. a
  // harvested native-crash `.dmp` referenced by `crash.minidumpFile`). Listed in the manifest by their own
  // filename so the backend can enumerate them.
  // The name is a zip member name and must be unique among the bundle's members: a clash (a `before` handler
  // or a forwarded renderer report supplying one) would make the zip writer throw and lose the whole
  // incident, so the offending attachment is skipped and reported instead.
  const taken = new Set<string>([
    REQUEST_JSON_FILENAME,
    MANIFEST_JSON_FILENAME,
    APP_TOKEN_FILENAME,
    ...dataNames,
    ...typedFiles.map((file) => file.name),
  ]);
  // Not a list (told by buildRequestJson): none. Read ONCE (round 17); one that cannot be read, or is too long, is none, told.
  const attachments = snapshotList(report.attachments, MAX_REPORT_LIST);
  if (typeof attachments === 'string' && attachments !== NOT_A_LIST) {
    context.onError?.(new Error(`Report attachments ${attachments}: not sent`));
  }
  for (const entry of typeof attachments === 'string' ? [] : attachments) {
    let name: unknown;
    let data: unknown;
    try {
      ({ name, data } = (entry ?? {}) as ReportAttachment);
    } catch {
      name = undefined; // a throwing getter: skipped, told below
    }
    if (!usableMemberName(name) || taken.has(name)) {
      context.onError?.(
        new Error(
          `Report attachment skipped: ${typeof name === 'string' ? JSONStringify(name.slice(0, 64)) : 'its name is not a string'} is not a usable, unused bundle file name`,
        ),
      );
      continue;
    }
    // Read and checked ONCE, here, the one place every report path (a handler's, a recovered marker's, a forwarded renderer's) passes
    // (round 19): the zip writer was handed whatever it was, and `null` lost the report, `{ length: 1e7 }` leaked rejections. Round 20:
    // through the intrinsic getters only, and COPIED ({@link attachmentData}): a value that only claims to be bytes is refused.
    const bytes = attachmentData(data, MAX_REPORT_ATTACHMENT_BYTES);
    if ('refused' in bytes) {
      context.onError?.(
        new Error(`Report attachment ${JSONStringify(name)} skipped: ${refusalText(bytes)}`),
      );
      continue;
    }
    taken.add(name);
    files.push({ filename: name, type: 'attachment' });
    typedFiles.push({ name, data: bytes.data });
  }

  // Application attachments (`Report.userAttachments`, mobile `Report.addAttachment`): limits applied here,
  // the one place every report path passes through. The zip member is `<random20>.attachment.bgsfile` — the
  // mobile layout, never derived from user input — and the label/MIME/download name ride in the manifest
  // entry (`name` + `attrs`), which is where the worker and viewer read them.
  // Not a list (told by buildRequestJson, in its one diagnostic): none. A malformed ENTRY is told by the resolver, one per entry.
  for (const att of resolveUserAttachments(
    isList(report.userAttachments) ? report.userAttachments : undefined,
    context.onError ?? (() => undefined),
  )) {
    files.push({
      filename: att.bundleName,
      type: 'attachment',
      name: att.name,
      attrs: { name: att.name, mimeType: att.mimeType, fileName: att.fileName },
    });
    typedFiles.push({ name: att.bundleName, data: att.data });
  }
  return { files, typedFiles };
}

/**
 * `value` as the manifest `attrs` carry it (`AttributeValue`): a string, a finite number, a boolean, or a COPY of a list of strings of at
 * most MAX_REPORT_LIST entries, read ONCE ({@link snapshotList}: round 16, a sparse list of length 2^32-1 was walked for its whole
 * length; round 17, a Proxy answered the bound check 1 and the walk 2^32-1). `undefined` for anything else, a list that cannot be read
 * included. Also what `setAttribute` keeps (round 18): a global attribute is checked when it is set.
 */
export function attributeValue(value: unknown): AttributeValue | undefined {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return NumberIsFinite(value) ? value : undefined;
  const list = snapshotList(value, MAX_REPORT_LIST);
  return typeof list !== 'string' && list.every((item) => typeof item === 'string')
    ? (list as string[])
    : undefined;
}

/** The longest attribute value, in characters; a list's entries are counted together (Android `CUSTOM_ATTRIBUTE_MAX_LENGTH_LIMIT`). */
export const MAX_ATTRIBUTE_VALUE_LENGTH = 1024;

/**
 * Whether an attribute value is longer than {@link MAX_ATTRIBUTE_VALUE_LENGTH} (round 21: a 50 MB value made every manifest.json 50 MB).
 * Such a value is REFUSED, never cut (Android's `put` returns false): a cut value is a different value.
 */
export function attributeTooLong(value: AttributeValue): boolean {
  let length = 0;
  if (typeof value === 'string') length = value.length;
  else if (ArrayIsArray(value)) for (const item of value) length += item.length;
  return length > MAX_ATTRIBUTE_VALUE_LENGTH;
}

/**
 * @internal What a `setAttribute` keeps of `value` ({@link attributeValue}'s copy), or the text it tells when it refuses it: one rule
 * for the global attributes (the client) and a request context's (the node and edge stores, round 22: an over-long context value
 * replaced the previous one and was then left out of the manifest, so the global value showed through under the key). Never throws.
 */
export function settableAttribute(value: unknown): { kept: AttributeValue } | { refused: string } {
  const kept = attributeValue(value);
  if (kept === undefined)
    return {
      refused:
        'setAttribute: ignoring a value that is not a string, a finite number, a boolean or a list of strings (the attribute is left as it was)',
    };
  if (attributeTooLong(kept))
    return {
      refused: `setAttribute: ignoring a value longer than ${MAX_ATTRIBUTE_VALUE_LENGTH} characters (the attribute is left as it was)`,
    };
  return { kept };
}

/**
 * The report's OWN attributes (`report.attributes`: an HTTP error's `http_*`, what a handler set) as manifest attrs: a copy of each
 * attribute value, the rest left out and told by COUNT (an attribute's name is the application's, as its value is). Absent or null: none
 * (a handler that removed them), untold. Never throws; `told` absent is silent (the members).
 */
function reportAttributes(
  value: unknown,
  told?: (text: string) => void,
  label = 'Report attributes',
  leftOut?: Set<string>,
): Record<string, AttributeValue> {
  if (value == null) return {};
  if (!isPlainRecord(value)) {
    told?.(
      arrayTag(value) === undefined
        ? `${label} cannot be read: not sent`
        : `${label} is not an object: not sent`,
    );
    return {};
  }
  let keys: string[];
  try {
    keys = ObjectKeys(value);
  } catch {
    told?.(`${label} cannot be read: not sent`);
    return {};
  }
  const kept: Array<[string, AttributeValue]> = [];
  let long = 0;
  for (const key of keys) {
    let item: unknown;
    try {
      item = value[key];
    } catch {
      // unreadable: left out
    }
    const sent = attributeValue(item);
    if (sent !== undefined && attributeTooLong(sent)) long += 1;
    else if (sent !== undefined) {
      kept.push([key, sent]);
      continue;
    }
    leftOut?.add(key);
  }
  const wrong = keys.length - kept.length - long;
  if (wrong > 0)
    told?.(
      `${label} left out (not a string, a finite number, a boolean or a list of strings): ${wrong} of ${keys.length}`,
    );
  if (long > 0)
    told?.(
      `${label} left out (longer than ${MAX_ATTRIBUTE_VALUE_LENGTH} characters): ${long} of ${keys.length}`,
    );
  // fromEntries defines own properties: a `__proto__` attribute stays a key, never a prototype.
  return ObjectFromEntries(kept);
}

/**
 * The request context a report is made in, read ONCE (at submit) into a plain snapshot (round 20): its id and trace
 * ({@link readContextIds}), its user (a string) and its attributes, checked like the manifest checks them. The context is the
 * application's object: a throwing accessor, a revoked Proxy or a value of the wrong type lost the report it was read for. Each such
 * field is left out and told; the rest is kept. `undefined` when there is no context. Never throws.
 */
export function snapshotRequestContext(
  context: unknown,
  told: (text: string) => void,
): RequestContextSnapshot | undefined {
  const ids = readContextIds(context, told);
  if (ids === undefined) return undefined;
  const owner = readContextString(context, 'owner', told);
  const user = readContextString(context, 'user', told);
  let attributes: unknown;
  try {
    attributes = (context as { attributes?: unknown }).attributes;
  } catch {
    told('Request context attributes cannot be read: not sent');
  }
  return {
    ...ids,
    ...(owner !== undefined ? { owner } : {}),
    ...(user !== undefined ? { user } : {}),
    attributes: reportAttributes(attributes, told, 'Request context attributes'),
  };
}

/**
 * manifest.json: the file inventory, the capture window and the attributes: the global ones, the request context's over them, and the
 * report's own over both (`reportAttrs`: `report.attributes`, as the report handlers left them). Shared by both assemblers.
 * The global and request-context ones are checked like the report's own (round 18): what an attribute cannot be is left out, and told
 * ONCE (the report's own are told in request.json's diagnostic instead).
 */
export function buildManifest(
  context: BundleAssemblyContext,
  start: number,
  end: number,
  files: ManifestFileEntry[],
  reportAttrs?: unknown,
): ManifestJson {
  const texts: string[] = [];
  const told = (text: string): void => {
    texts.push(text);
  };
  let requestContextAttrs: unknown;
  try {
    requestContextAttrs = context.requestContext?.attributes;
  } catch {
    told('Request context attributes cannot be read: not sent');
  }
  // Round 22: a key the report's own attributes carry is the report's, even when its value cannot be sent (over 1,024 characters, not an
  // attribute value, unreadable): it is sent with NO value, never with a lower layer's value under it as if it were the report's.
  const reportLeftOut = new Set<string>();
  const own = reportAttributes(reportAttrs, undefined, undefined, reportLeftOut);
  const below = ObjectEntries({
    ...reportAttributes(context.attributes, told, 'Global attributes'),
    ...reportAttributes(requestContextAttrs, told, 'Request context attributes'),
  }).filter(([key]) => !reportLeftOut.has(key));
  // fromEntries and spread define own properties: a `__proto__` attribute stays a key, never a prototype.
  const attrs = { ...Object.fromEntries(below), ...own };
  if (texts.length > 0) {
    try {
      context.onError?.(new Error(texts.join('; ')));
    } catch {
      // a throwing sink costs nothing: the manifest is built
    }
  }
  return { version: MANIFEST_VERSION, time: { start, end }, files, attrs };
}

/** The manifest entry of one captured data type. Shared by both assemblers. */
export function manifestEntryForType(type: FileType): ManifestFileEntry {
  const filename = fileNameForType(type);
  return {
    filename,
    type,
    // A video entry with no attrs reads as the default — an h264 MP4 — to the worker (which then skips the
    // transcode a WebM needs) and to the viewer (which labels it `video/mp4`). The container is whatever
    // the file name says it is.
    ...(type === 'video'
      ? { attrs: { format: filename.slice(filename.lastIndexOf('.') + 1) } }
      : {}),
  };
}

/** What the buffered assembler returns: a {@link Bundle} whose body is known to be raw bytes (narrower than `Bundle.body`). */
export type BufferedBundle = Bundle & { body: Uint8Array };

export function assembleBundle(
  request: ReportingRequest,
  capturedByType: Map<FileType, CaptureDataEntry[]>,
  context: BundleAssemblyContext,
): BufferedBundle {
  request = readableRequest(request); // read once, guarded (round 18)
  const { report } = request;
  const now = context.clock.wallNow();

  const requestJson = buildRequestJson(request, context, now);

  // Time bounds: earliest captured entry → trigger moment.
  let start = now;
  const files: ManifestFileEntry[] = [];
  const typedFiles: BundleFile[] = [];
  for (const [type, entries] of capturedByType) {
    for (const entry of entries) {
      if (entry.timestamp < start) {
        start = entry.timestamp;
      }
    }
    const filename = fileNameForType(type);
    files.push(manifestEntryForType(type));
    const payloads = entries.map((entry) => entry.data);
    // A BINARY file type (e.g. `replay` → gzipped `replay.bin`) goes through its injected encoder → bytes;
    // every other type is JSON. Core stays codec-free — the encoder is provided by the platform/extension.
    const encoder = context.fileEncoders?.[type];
    const data =
      encoder !== undefined ? encoder(payloads) : JSONStringify(serializeFileData(type, payloads));
    typedFiles.push({ name: filename, data });
  }

  const reportMembers = buildReportMembers(
    report,
    context,
    typedFiles.map((file) => file.name),
  );
  files.push(...reportMembers.files);
  typedFiles.push(...reportMembers.typedFiles);

  const manifest = buildManifest(context, start, now, files, report.attributes);

  const body = writeBundleZip([
    { name: REQUEST_JSON_FILENAME, data: JSONStringify(requestJson) },
    { name: MANIFEST_JSON_FILENAME, data: JSONStringify(manifest) },
    { name: APP_TOKEN_FILENAME, data: context.appToken },
    ...typedFiles,
  ]);

  return { request: requestJson, body, fileName: (context.fileName ?? randomBundleFileName)() };
}
