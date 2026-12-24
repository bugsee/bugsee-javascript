import type { AttributeValue } from '@bugsee/types';
import { ArrayIsArray, NumberIsFinite, ObjectFromEntries, ObjectKeys } from '@bugsee/util';
import { arrayTag, isPlainRecord, snapshotList } from './list-snapshot';
import { MAX_REPORT_LIST, type ReportingRequest } from './reporting';
import { type RequestContextSnapshot, readContextIds, readContextString } from './request-context';

// The request and request-context SNAPSHOTS: a request made readable once, guarded (readableRequest), and the
// attribute rules (attributeValue / settableAttribute / reportAttributes / snapshotRequestContext). They are what the
// client reads at submit, independent of how a bundle is assembled, so they live apart from the assemblers: a build
// that carries the client but not the zip assemblers (the injectable WebView bundle) still has them.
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
export const SOURCE_TYPE_UNREAD = 'Report source type cannot be read';

/** What {@link readableRequest} could not read of each request it made, told by {@link buildRequestJson}. */
export const readProblems = new WeakMap<object, readonly string[]>();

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
export function reportAttributes(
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
