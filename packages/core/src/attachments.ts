import {
  fromBase64,
  JSONStringify,
  MathFloor,
  MathImul,
  ObjectKeys,
  StringFromCharCode,
  toBase64,
} from '@bugsee/util';
import {
  attachmentData,
  byteView,
  MAX_REPORT_ATTACHMENT_BYTES,
  refusalText,
} from './attachment-data';
import { JsonBudget, jsonTree, LENIENT_DEPTH, lenientJsonTree, OMIT } from './bounded-json';
import { wireCrash } from './crash-wire';
import { isPlainRecord, NOT_A_LIST, snapshotList } from './list-snapshot';
import {
  MAX_REPORT_LIST,
  type Report,
  type ReportAttachmentInput,
  type ReportingRequest,
} from './reporting';
import { bounded, MAX_TEXT_FIELD_LENGTH, messageText } from './text-bound';

// Application-supplied report attachments (Android `Report.addAttachment`, iOS `BugseeAttachment`).
// Limits: at most 3 attachments of 3 MB each (iOS `BugseeAttachment`; Android caps at 1000 attachments). An attachment that breaks a rule is
// DROPPED and reported through `onError` — a report is never lost, and the app never sees a throw, because
// the attachment usually rides a crash report that is the only record of the incident.

/** Attachments per report (iOS parity). */
export const MAX_USER_ATTACHMENTS = 3;
/** Bytes per attachment, 3 MB (iOS parity). */
export const MAX_USER_ATTACHMENT_BYTES = 3 * 1024 * 1024;

const MAX_FILE_NAME_LENGTH = 128;
/** The longest media type kept (RFC 6838: a type and a subtype of at most 127 characters each). */
const MAX_MIME_TYPE_LENGTH = 255;
const FALLBACK_FILE_NAME = 'attachment';
const ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyz0123456789';
// ASCII control characters (U+0000-U+001F, U+007F); built from code points so the source has no literal controls.
const CONTROL_CHARS = new RegExp(
  `[${StringFromCharCode(0)}-${StringFromCharCode(31)}${StringFromCharCode(127)}]`,
  'g',
);
// Bidirectional controls (LRM/RLM/ALM, embeddings/overrides U+202A-202E, isolates U+2066-2069): they let a
// name like `invoice\u202Etxt.exe` render as `invoiceexe.txt`.
const BIDI_CHARS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** An attachment after limits/naming: ready for the assembler. */
export interface ResolvedUserAttachment {
  /** The member name inside the bundle zip: `<random20>.attachment.bgsfile` (never user-controlled). */
  bundleName: string;
  /** Display label (manifest `name`). */
  name: string;
  mimeType: string;
  /** Sanitized download name; never contains a path separator. */
  fileName: string;
  data: Uint8Array | string;
}

/**
 * Reduce an arbitrary string to a safe single path segment: control characters removed, anything up to the
 * last `/` or `\` dropped, `.`/`..`/empty replaced by a fixed fallback, capped at 128 characters.
 */
export function sanitizeAttachmentFileName(raw: string): string {
  const base = (
    raw.replace(CONTROL_CHARS, '').replace(BIDI_CHARS, '').split(/[\\/]/).pop() as string
  ).trim();
  if (base === '' || base === '.' || base === '..') {
    return FALLBACK_FILE_NAME;
  }
  const cut = base.slice(0, MAX_FILE_NAME_LENGTH);
  // Never end on half a surrogate pair (an emoji straddling the cut would become a lone surrogate).
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff && base.length > cut.length ? cut.slice(0, -1) : cut;
}

function randomBundleName(): string {
  let name = '';
  for (let i = 0; i < 20; i += 1) {
    name += ALPHANUMERIC.charAt(MathFloor(Math.random() * ALPHANUMERIC.length));
  }
  return name;
}

/** A name as a told text quotes it: bounded, like the name that is sent (round 21: a 10 M-character name was quoted whole). */
const quoted = (name: unknown): string =>
  typeof name === 'string' && name !== ''
    ? `"${bounded(name, MAX_TEXT_FIELD_LENGTH)}"`
    : '(unnamed)';

function label(input: unknown): string {
  return quoted((input as { name?: unknown } | null)?.name);
}

/**
 * Validate and name the application's attachments. Order is preserved; the budget is spent only by attachments
 * that are accepted, so an oversize one never uses up a slot. `generateName` is injectable for tests.
 */
export function resolveUserAttachments(
  inputs: readonly ReportAttachmentInput[] | undefined,
  rawOnError: (error: unknown) => void,
  generateName: () => string = randomBundleName,
): ResolvedUserAttachment[] {
  // The sink is the application's callback: a throw from it must never cost the report these attachments
  // ride on, whether we are reporting a malformed one or the catch below is.
  const onError = (error: unknown): void => {
    try {
      rawOnError(error);
    } catch {
      // swallowed on purpose: the report matters more than the app's diagnostics
    }
  };
  if (inputs == null) {
    return []; // null is absent (requestProblems)
  }
  // Read ONCE, the length before any entry ({@link snapshotList}): round 16, a sparse list of length 2^32-1 was walked hole by hole;
  // round 17, a Proxy answered the bound check 1 and the walk 2^32-1, and one that cannot be read threw out of the public `upload`.
  const list = snapshotList(inputs, MAX_REPORT_LIST);
  if (typeof list === 'string') {
    onError(new Error(`Report attachments ${list}: none were attached`));
    return [];
  }
  const out: ResolvedUserAttachment[] = [];
  const used = new Set<string>();
  for (const input of list) {
    // One bad attachment (a hostile getter, a wrong type) must never lose the report it rides on.
    try {
      const resolved = resolveOne(input, out.length, used, onError, generateName);
      if (resolved !== undefined) {
        out.push(resolved);
      }
    } catch (error) {
      onError(new Error(`Report attachment ${safeLabel(input)} dropped: ${errorText(error)}`));
    }
  }
  return out;
}

// Guarded and bounded (round 21): an Error whose `message` getter threw escaped the catch that told about it, losing the report.
const errorText = (error: unknown): string => messageText(error, 'unreadable');

function safeLabel(input: unknown): string {
  try {
    return label(input);
  } catch {
    return '(unreadable)';
  }
}

function resolveOne(
  input: unknown,
  accepted: number,
  used: Set<string>,
  onError: (error: unknown) => void,
  generateName: () => string,
): ResolvedUserAttachment | undefined {
  const candidate = input as Partial<ReportAttachmentInput> | null;
  // Each field read ONCE: what is checked is what is sent (a getter answering differently per read cannot slip past the check).
  const raw: unknown =
    typeof candidate === 'object' && candidate !== null ? candidate.name : undefined;
  const shown = quoted(raw);
  if (typeof raw !== 'string' || raw === '') {
    onError(new Error(`Report attachment ${shown} is malformed (it needs a name); dropped`));
    return undefined;
  }
  // A display label, cut like every other free text (round 21: a 10 M-character name reached manifest.json twice), silently.
  const name = bounded(raw, MAX_TEXT_FIELD_LENGTH);
  const entry = candidate as Partial<ReportAttachmentInput>;
  if (accepted >= MAX_USER_ATTACHMENTS) {
    onError(
      new Error(
        `Report attachment ${shown} dropped: at most ${MAX_USER_ATTACHMENTS} attachments per report`,
      ),
    );
    return undefined;
  }
  // Read through the intrinsic getters only and COPIED, under the 3 MB bound (round 20, {@link attachmentData}): a value that only
  // claims to be a Uint8Array was walked by the length it claimed, and one that lied about its byteLength passed the bound.
  const bytes = attachmentData(entry.data, MAX_USER_ATTACHMENT_BYTES);
  if ('refused' in bytes) {
    onError(
      new Error(
        `Report attachment ${shown} dropped: ${
          bytes.refused === 'not bytes'
            ? refusalText(bytes)
            : `${bytes.size ?? `more than ${MAX_USER_ATTACHMENT_BYTES}`} bytes exceeds the 3 MB limit`
        }`,
      ),
    );
    return undefined;
  }
  const { data, size } = bytes;
  if (size === 0) {
    onError(new Error(`Report attachment ${shown} dropped: it has no data`));
    return undefined;
  }
  let mimeType = entry.mimeType;
  if (mimeType !== undefined && typeof mimeType !== 'string') {
    onError(new Error(`Report attachment ${shown}: ignoring a non-string mimeType`));
    mimeType = undefined;
  } else if (mimeType !== undefined && mimeType.length > MAX_MIME_TYPE_LENGTH) {
    // Not a media type (round 21: a 10 M-character one reached manifest.json); a cut one would not be one either.
    onError(
      new Error(
        `Report attachment ${shown}: ignoring a mimeType longer than ${MAX_MIME_TYPE_LENGTH} characters`,
      ),
    );
    mimeType = undefined;
  }
  let fileName = entry.fileName;
  if (fileName !== undefined && typeof fileName !== 'string') {
    onError(new Error(`Report attachment ${shown}: ignoring a non-string fileName`));
    fileName = undefined;
  }
  let bundleName = `${generateName()}.attachment.bgsfile`;
  for (let n = 2; used.has(bundleName); n += 1) {
    bundleName = `${generateName()}${n}.attachment.bgsfile`;
  }
  used.add(bundleName);
  return {
    bundleName,
    name,
    mimeType: mimeType ?? (typeof data === 'string' ? 'text/plain' : 'application/octet-stream'),
    fileName: sanitizeAttachmentFileName(fileName ?? name),
    data,
  };
}

/**
 * Apply the limits and naming to `report.userAttachments` NOW, in place — at submit time, before the
 * crash-recovery marker is written, so what the marker persists is already bounded (3 x 3 MB) and valid.
 * Idempotent: the assembler resolves again and finds nothing left to drop.
 */
export function normalizeReportAttachments(
  report: Report,
  onError: (error: unknown) => void,
): void {
  if (report.userAttachments == null) {
    return; // null is absent (requestProblems)
  }
  report.userAttachments = resolveUserAttachments(report.userAttachments, onError).map(
    ({ name, data, mimeType, fileName }) => ({ name, data, mimeType, fileName }),
  );
}

/**
 * A COPY of `request` whose attachments have the limits applied, for a request that could not be normalised in
 * place (a handler froze the report). The marker must never encode attachments the limits would drop - 3 x 3 MB
 * is the bound, not "whatever the app attached". Silent: assembly reports the drops. The request itself
 * is returned when it carries none.
 */
export function limitAttachmentsForMarker(request: ReportingRequest): ReportingRequest {
  let attachments: readonly ReportAttachmentInput[] | undefined;
  let readable = true;
  try {
    attachments = request.report.userAttachments;
  } catch {
    readable = false; // a hostile getter: the marker carries no attachments rather than a guess
  }
  if (readable && attachments == null) {
    return request; // null is absent (requestProblems)
  }
  const report = {} as Record<string, unknown>;
  for (const key of ObjectKeys(request.report)) {
    if (key !== 'userAttachments') {
      report[key] = (request.report as unknown as Record<string, unknown>)[key];
    }
  }
  report.userAttachments = readable
    ? resolveUserAttachments(attachments, () => undefined).map(
        ({ name, data, mimeType, fileName }) => ({ name, data, mimeType, fileName }),
      )
    : [];
  return { ...request, report: report as unknown as Report };
}

// The crash is the part of a report an `after` handler most plausibly SCRUBS (frame locals, source context, the
// cause chain, the message), so it must be in the signature. The WHOLE crash is serialised:
// listing the fields that matter missed `exception.cause`, `exception.name` and `domain`, so scrubbing a cause
// chain left the marker holding the unscrubbed one. Measured 0.05 ms for a 10-frame crash and 1.1 ms for a 1 MB one.
function crashFingerprint(crash: Report['crash']): unknown {
  return crash === undefined ? null : crash;
}

// A 32-bit FNV-1a over the content plus its length: O(n), allocation-free, so a same-length rewrite (mask with
// `*`, `fill(0)`) cannot hide behind an unchanged size. A collision needs an edit that keeps both the length
// and the hash (about 1 in 4 billion); the cost of one is a marker that keeps the pre-edit attachment.
//
// Over `max` (the size the list's attachments are accepted at) the content is signed by its LENGTH only (#806): assembly refuses such an attachment
// whatever it holds, so a same-length edit cannot change what the report sends, and walking it cost 0.9 s for 68 MiB (twice with an `after` handler).
function contentHash(data: unknown, max: number): string {
  // Only real bytes or text are hashed (round 18): a look-alike (a Proxy answering `byteLength` 2^53) is never walked. Round 20: the
  // bytes are located by the intrinsic getters ({@link byteView}), so a real Uint8Array whose own `byteLength` lies is hashed by what
  // it holds, and an ArrayBuffer, a DataView or any typed array is hashed as the bytes it is sent as.
  const content = typeof data === 'string' ? data : byteView(data);
  if (content === undefined) return 'not content';
  let hash = 0x811c9dc5;
  // `content` is a string or the SDK's own view: its `length` is the real one.
  const length = content.length;
  if (length > max) return `${length}${OVER_LIMIT}`;
  for (let i = 0; i < length; i += 1) {
    const unit = typeof content === 'string' ? content.charCodeAt(i) : (content[i] as number);
    hash = MathImul(hash ^ unit, 0x01000193);
  }
  return `${length}:${(hash >>> 0).toString(36)}`;
}

/** The tail of an over-limit attachment's signature (its length, then this): see {@link signatureHasOverLimit}. */
const OVER_LIMIT = ':over-limit';

/**
 * Whether a {@link reportChangeSignature} holds an attachment signed by its length alone (it is over the size it is accepted at). Two
 * different payloads of one length compare EQUAL there, so such a signature must never be read as "unchanged": the caller rewrites the
 * recovery marker, which would otherwise keep what the live report dropped (#809). A false positive (any text of the report that says
 * `:over-limit`) only rewrites the marker once more.
 */
export function signatureHasOverLimit(signature: string): boolean {
  return signature.includes(OVER_LIMIT);
}

/**
 * A cheap signature of what a report-handler can change and the recovery marker carries: the source (its type, mechanism and origin),
 * summary, description, email, severity, labels, attributes, signatures, the whole crash, and every attachment's name, type and
 * CONTENT (a length plus a 32-bit FNV-1a hash: an edit that keeps the size, such as redacting with `*` or zero-filling, is still a
 * change) up to the size the attachment is accepted at; one over that size is signed by its length alone, as it is dropped anyway (#806). Covers both the application's `userAttachments` and the SDK's own `attachments` (a `.dmp`), including their removal.
 * `undefined` when the request cannot be read (a hostile getter, a value JSON cannot hold), which callers treat as "changed" so the
 * marker is rewritten.
 */
export function reportChangeSignature(request: ReportingRequest): string | undefined {
  try {
    const { report, source } = request;
    // Each list read ONCE into a bounded copy (round 18): this runs BEFORE `after` and `settleLists`, on what a `before` that kept the
    // request may have edited since (a Proxy of length 2^32-1 ran the host out of memory here). One that cannot be kept: "changed".
    const listed = (value: unknown): Array<Partial<ReportAttachmentInput>> => {
      if (value == null) return [];
      const list = snapshotList(value, MAX_REPORT_LIST);
      if (typeof list === 'string') throw new Error(list);
      return list as Array<Partial<ReportAttachmentInput>>;
    };
    const attachments = listed(report.userAttachments).map((a) => [
      a.name,
      contentHash(a.data, MAX_USER_ATTACHMENT_BYTES),
      a.mimeType,
      a.fileName,
    ]);
    const sdkAttachments = listed(report.attachments).map((a) => [
      a.name,
      contentHash(a.data, MAX_REPORT_ATTACHMENT_BYTES),
    ]);
    // In bounded work (`jsonTree`, round 15): a shared part of a crash or an attribute bag is re-expanded by JSON at every reference.
    // Over the budget throws: "changed", so the marker is rewritten (by `encodeRequestForMarker`, bounded too).
    return JSONStringify(
      jsonTree([
        source,
        report.type,
        report.severity,
        report.summary,
        report.description,
        report.email,
        report.labels,
        report.attributes,
        report.signatures,
        attachments,
        sdkAttachments,
        crashFingerprint(report.crash),
      ]),
    );
  } catch {
    return undefined;
  }
}

// A marker is JSON on disk and in IndexedDB; `JSON.stringify(Uint8Array)` is `{"0":1,"1":2,...}` (~14 bytes
// per byte, and not recoverable as bytes). Binary attachment data is therefore stored as base64 under
// `dataBase64` (with `data: ''`), and decoded again when the incident is rebuilt.
type MarkerAttachment = ReportAttachmentInput & { dataBase64?: string; dataRefused?: unknown };
/** The fields an encoded attachment carries its data in: only ever the encoder's own. */
const DATA_FIELDS: readonly string[] = ['data', 'dataBase64', 'dataRefused'];

/**
 * `value` as JSON holds it, built WITHOUT ever throwing and in BOUNDED work (`lenientJsonTree`; round 15: a part shared down a chain is
 * re-expanded at every reference, so a marker of `suppressed: [e, e]` never ended): the part that cannot be held (a cycle, a BigInt, a
 * function, a symbol, a throwing toJSON or getter, a value nested deeper than 64 levels) is left out where it sits, and once the
 * marker's budget is spent (`budget`, shared by every field of one marker) the rest is too.
 */
type JsonSafe = (value: unknown) => unknown;

const orNull = (value: unknown): unknown => (value === OMIT ? null : value);

/**
 * The own enumerable fields of a record, each through `field`; never its own toJSON (the SDK reads fields, so the marker holds them).
 * A key in `skip` is never READ (round 22: the encoder reads an attachment's `data` itself, and a getter ran twice).
 */
function fieldsOf(
  record: unknown,
  field: (key: string, value: unknown) => unknown,
  skip: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[] = [];
  try {
    keys = ObjectKeys(record as object);
  } catch {
    // its fields cannot be listed: none
  }
  for (const key of keys) {
    if (skip.includes(key)) continue;
    let kept: unknown = OMIT;
    try {
      kept = field(key, (record as Record<string, unknown>)[key]);
    } catch {
      // unreadable: left out
    }
    if (kept !== OMIT && kept !== undefined) out[key] = kept;
  }
  return out;
}

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

/** A record as {@link fieldsOf} keeps it; anything else as {@link JsonSafe} does (`undefined`: left out). */
const recordOrValue = (
  value: unknown,
  jsonSafe: JsonSafe,
  field = (_key: string, v: unknown) => jsonSafe(v),
): unknown =>
  isPlainRecord(value) ? fieldsOf(value, field) : value === undefined ? OMIT : jsonSafe(value);

/**
 * An attachment list: binary data as base64 under `dataBase64` (`data: ''`); a list that is not one, as JSON holds it. Read ONCE (round
 * 17): one that cannot be read, or is longer than MAX_REPORT_LIST, is left out (the report it rides on is not).
 */
function encodeAttachments(value: unknown, jsonSafe: JsonSafe): unknown {
  const list = snapshotList(value, MAX_REPORT_LIST);
  if (list === NOT_A_LIST) return jsonSafe(value);
  if (typeof list === 'string') return OMIT;
  return list.map((item) => {
    if (!isObject(item)) return orNull(jsonSafe(item));
    let data: unknown;
    try {
      data = (item as { data?: unknown }).data;
    } catch {
      // unreadable: no data, as when it is absent
    }
    // The data fields are the ENCODER's (round 21): the caller's own `dataRefused` dropped a legitimate attachment after a JSON hop, and
    // its own `dataBase64` replaced the data. Only what is written below crosses under those names.
    const encoded = fieldsOf(item, (_key, value) => jsonSafe(value), DATA_FIELDS);
    if (data === undefined) return encoded;
    // The SAME normalisation as assembly (round 20, {@link attachmentData}): binary data of any kind (an ArrayBuffer, a DataView, any
    // typed array, one from another realm) crosses as the bytes the live report sends, and what assembly would refuse crosses as the
    // refusal, which the far side tells (`decodeRequestFromMarker`): JSON of a DataView was `{}`, of a Uint16Array an index map.
    const bytes = attachmentData(data, MAX_REPORT_ATTACHMENT_BYTES);
    if ('refused' in bytes) return { ...encoded, dataRefused: bytes.refused };
    return typeof bytes.data === 'string'
      ? { ...encoded, data: bytes.data }
      : { ...encoded, data: '', dataBase64: toBase64(bytes.data) };
  });
}

/**
 * The JSON form of `request`, for the recovery marker and every JSON hop (an Electron renderer's or a WebView's report): a NEW plain
 * object that `JSON.stringify` always serialises, holding what assembly would send. Never throws, and never returns `request` itself.
 * - Binary attachment data is stored as base64 under `dataBase64` (with `data: ''`), decoded again when the incident is rebuilt:
 *   `JSON.stringify(Uint8Array)` is `{"0":1,...}`, ~14 bytes per byte and not recoverable as bytes.
 * - The crash is what crash.json is written from ({@link wireCrash}): one that cannot be serialised is its stripped copy, so the
 *   marker never holds content the live report would not send.
 * - Any other value JSON cannot hold (a cycle, a BigInt, a throwing toJSON or getter) is left out where it sits. The request's, the
 *   source's and the report's OWN toJSON are never run: their fields are kept, as the SDK reads them.
 *
 * Cost: base64 + JSON of the maximum (3 x 3 MB) is measured at ~279 ms of SYNCHRONOUS work on the thread that
 * reports. It is deliberately not chunked: the marker must be handed to the store in the same turn as the
 * incident (a deferred write can lose it to the very crash it records), and an attachment that large is the
 * application's own choice. Typical attachments (a few KB of state) cost microseconds.
 */
export function encodeRequestForMarker(request: ReportingRequest): ReportingRequest {
  const budget = new JsonBudget({ depth: LENIENT_DEPTH });
  const jsonSafe: JsonSafe = (value) => lenientJsonTree(value, budget);
  return fieldsOf(request, (key, value) => {
    if (key === 'source') return recordOrValue(value, jsonSafe);
    if (key !== 'report') return jsonSafe(value);
    return recordOrValue(value, jsonSafe, (field, inner) => {
      if (field === 'userAttachments' || field === 'attachments')
        return encodeAttachments(inner, jsonSafe);
      if (field === 'crash' && isPlainRecord(inner)) return wireCrash(inner);
      return jsonSafe(inner);
    });
  }) as unknown as ReportingRequest;
}

/** Inverse of {@link encodeRequestForMarker}; an attachment whose payload cannot be decoded is dropped to `onError`. */
export function decodeRequestFromMarker(
  request: ReportingRequest,
  onError: (error: unknown) => void,
): ReportingRequest {
  const { userAttachments, attachments } = request.report as {
    userAttachments?: unknown;
    attachments?: unknown;
  };
  if (userAttachments == null && attachments == null) {
    return request; // null is absent (requestProblems)
  }
  const decode = (value: unknown): ReportAttachmentInput[] => {
    const list = snapshotList(value, MAX_REPORT_LIST); // read once (round 17)
    if (typeof list === 'string') {
      onError(
        new Error(
          `Recovered attachments dropped: ${list === NOT_A_LIST ? 'not a list' : `the list ${list}`}`,
        ),
      );
      return [];
    }
    const decoded: ReportAttachmentInput[] = [];
    for (const item of list) {
      // Marker and renderer input is untrusted: one bad element must not cost the whole incident.
      if (item === null || typeof item !== 'object') {
        onError(new Error('Recovered attachment dropped: not an object'));
        continue;
      }
      const { dataBase64, dataRefused, ...rest } = item as MarkerAttachment;
      if (dataRefused !== undefined) {
        // Data the sending side refused (not bytes, over the bound): told HERE, as assembly would have told it, and dropped.
        onError(
          new Error(
            `Recovered attachment ${safeLabel(rest)} dropped: ${refusalText({
              refused: dataRefused === 'too large' ? 'too large' : 'not bytes',
            })}`,
          ),
        );
        continue;
      }
      if (dataBase64 === undefined) {
        decoded.push(rest);
        continue;
      }
      if (typeof dataBase64 !== 'string') {
        // A damaged marker: decoding a number/object would manufacture garbage bytes, not an attachment.
        onError(
          new Error(`Recovered attachment ${safeLabel(rest)} dropped: its payload is not a string`),
        );
        continue;
      }
      try {
        decoded.push({ ...rest, data: fromBase64(dataBase64) });
      } catch (error) {
        onError(new Error(`Recovered attachment ${safeLabel(rest)} dropped: ${errorText(error)}`));
      }
    }
    return decoded;
  };
  return {
    ...request,
    report: {
      ...request.report,
      ...(userAttachments != null ? { userAttachments: decode(userAttachments) } : {}),
      ...(attachments != null ? { attachments: decode(attachments) as never } : {}),
    },
  };
}

/** Append an attachment to a report (the helper form of writing `report.userAttachments` directly). */
export function addReportAttachment(report: Report, attachment: ReportAttachmentInput): void {
  report.userAttachments = [...(report.userAttachments ?? []), attachment];
}
