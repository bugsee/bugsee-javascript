import { REDACTED, unfinishedSecretStart } from '@bugsee/protocol';
import {
  ArrayIsArray,
  JSONStringify,
  MathCeil,
  NumberIsFinite,
  NumberIsNaN,
  ObjectDefineProperty,
  ObjectKeys,
} from '@bugsee/util';

// Span attribute values: bounding, safe copying and the wire flattening of complex values.
//
// Context. Before OpenTelemetry API 1.10 an attribute was a string, number, boolean or a homogeneous array of
// those. 1.10 widened `Attributes` to the spec's AnyValue (OTEP 4485): nested maps, arrays of mixed values,
// byte arrays and null. `sdk-trace@3.0.0` keeps all of those on `ReadableSpan.attributes` (and itself drops
// bigint/Date/function/symbol/cyclic values); an older or third-party SDK can hand us anything. The consume
// bridge (`@bugsee/opentelemetry`) runs inside the customer's `span.end()`, so this module is TOTAL (it never
// throws) and BOUNDED in work and in memory, not only in output size.
//
// THE PIPELINE (normalize LATE, flatten at the wire):
//   1. consume    `normalizeAttributeValue`: scalars and homogeneous scalar arrays pass through (strings
//                 capped); everything else becomes a bounded, JSON-safe COPY of the tree (maps stay maps,
//                 bytes become base64, bigint exact-or-decimal-text). It is NOT stringified here.
//   2. redaction  the span filter / default sanitizer sees the TREE, so key-based redaction works on nested
//                 keys (`user: { password }`, `http.request.headers: { authorization }`). Stringifying first
//                 would hide those keys inside text the key-based scrub cannot read.
//   3. wire       `flattenTransactionAttributes` (run by the performance extension AFTER the filter) turns any
//                 remaining complex value into one bounded JSON string, because the Bugsee attribute model
//                 and viewer read scalar attribute values. Produce-direction OTLP therefore sees strings.
// Rejected: flattening to dotted keys (key explosion, no stable form for arrays) and dropping (silent loss of
// exactly the data OTEP 4485 exists to carry).

/** Longest JSON text kept for one attribute value, in UTF-16 units (the marker included). */
export const MAX_ATTRIBUTE_JSON_LENGTH = 8192;
/** Deepest container nesting copied; a deeper container is replaced by a marker. */
export const MAX_ATTRIBUTE_DEPTH = 8;
/** Most values (containers and scalars) visited per attribute before the rest is replaced by a marker. */
export const MAX_ATTRIBUTE_NODES = 1024;
/** Longest homogeneous scalar array passed through unchanged; a longer one goes the bounded tree route. */
export const MAX_ATTRIBUTE_ARRAY_LENGTH = 1024;
/**
 * Longest scalar string attribute kept, in UTF-16 units. A scalar is passed through otherwise unchanged, but
 * an unbounded string would make the cost of `span.end()` proportional to whatever instrumentation recorded
 * (a request body, a prompt). 32 KiB keeps ordinary SQL statements and URLs whole.
 */
export const MAX_ATTRIBUTE_STRING_LENGTH = 32768;
/** Most characters of string leaves and keys copied into one tree before the rest is marked truncated. */
export const MAX_ATTRIBUTE_TREE_CHARS = 32768;
/** Appended when text had to be cut. */
export const TRUNCATION_MARKER = '...[truncated]';

/** Longest single leaf string or key in a tree (leaves a little room for the JSON around it). */
const MAX_LEAF_LENGTH = MAX_ATTRIBUTE_JSON_LENGTH - 64;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** RFC 4648 base64 with padding. Hand-rolled: `btoa`/`Buffer` are runtime-specific and this is portable. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const full = bytes.length - (bytes.length % 3);
  for (let i = 0; i < full; i += 3) {
    const n =
      ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63);
    out += B64.charAt((n >> 6) & 63) + B64.charAt(n & 63);
  }
  const rest = bytes.length - full;
  if (rest === 1) {
    const n = (bytes[full] as number) << 16;
    out += `${B64.charAt((n >> 18) & 63)}${B64.charAt((n >> 12) & 63)}==`;
  } else if (rest === 2) {
    const n = ((bytes[full] as number) << 16) | ((bytes[full + 1] as number) << 8);
    out += `${B64.charAt((n >> 18) & 63)}${B64.charAt((n >> 12) & 63)}${B64.charAt((n >> 6) & 63)}=`;
  }
  return out;
}

/** Enough bytes that their base64 form always exceeds the text cap, so an oversize array is cut and marked. */
const MAX_BYTES_ENCODED = MathCeil((MAX_ATTRIBUTE_JSON_LENGTH * 3) / 4) + 3;

/**
 * The bytes of an AnyValue byte array: a `Uint8Array` (a Node `Buffer` is one), plus the other ways an
 * instrumentation hands over binary data (`ArrayBuffer`, `DataView`, and a `Uint8Array` from another realm,
 * which fails `instanceof` but still has the slot). Other typed arrays are lists of numbers, not bytes.
 * Wrapping is O(1) and `boundedBase64` windows the result before encoding, so the work stays bounded.
 */
export function asBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof DataView) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Object.prototype.toString.call(value) === '[object Uint8Array]') {
    return value as Uint8Array; // readable by index; boundedBase64 windows it before encoding
  }
  return undefined;
}

/** Characters a secret-shaped token is made of (JWT, `ghp_`, `sk_live_`, AWS keys, base64url). */
const isTokenChar = (code: number): boolean =>
  (code >= 48 && code <= 57) || // 0-9
  (code >= 65 && code <= 90) || // A-Z
  (code >= 97 && code <= 122) || // a-z
  code === 95 || // _
  code === 45 || // -
  code === 46 || // .
  code === 61 || // =
  code === 43 || // +
  code === 47; // /

/**
 * Cut `text` to `max` characters, ending with the marker. With `dropPartialToken`, a token the cut lands INSIDE
 * is dropped whole: redaction runs after the cap, and a secret shape only matches when complete, so a JWT cut
 * after its payload (claims readable) or a `ghp_` token cut at 15 of 36 characters would otherwise ship
 * unredacted. A token that ends exactly at the cut is complete and kept.
 */
const capText = (text: string, max: number, dropPartialToken = false): string => {
  if (text.length <= max) return text;
  let end = max - TRUNCATION_MARKER.length;
  if (dropPartialToken && isTokenChar(text.charCodeAt(end))) {
    const cut = end;
    while (end > 0 && isTokenChar(text.charCodeAt(end - 1))) end--;
    // No boundary at all: one long unbroken run (a hash, a URL path, `id_token=<jwt>`). Keep its prefix, which
    // carries the data that matters, but back off before a secret the cut lands INSIDE: a half-written
    // secret no longer matches `redactShapes`, so its readable part would ship as is. A secret that is already
    // complete in the prefix (a JWT cut inside its signature) is left for redaction, which matches it whole.
    if (end === 0) {
      const start = unfinishedSecretStart(text.slice(0, cut));
      end = start === -1 ? cut : start;
    }
  }
  return text.slice(0, end) + TRUNCATION_MARKER;
};

/** Base64 of a byte array, bounded in work (encodes at most what could fit) and in length. */
export function boundedBase64(bytes: Uint8Array): string {
  const head = bytes.length > MAX_BYTES_ENCODED ? bytes.subarray(0, MAX_BYTES_ENCODED) : bytes;
  return capText(bytesToBase64(head), MAX_ATTRIBUTE_JSON_LENGTH);
}

const SKIP = Symbol('skip');

/**
 * Limits shared by ALL the attributes of one span. Each attribute has its own node and character budget, but a
 * span can carry 128 of them, so without a span-level cap the work of one `span.end()` was 128 x the
 * per-attribute bound (measured: 128 attributes of 1024-node maps cost 1.2 s in the redaction step).
 */
export const MAX_SPAN_ATTRIBUTE_NODES = 4096;
export const MAX_SPAN_ATTRIBUTE_CHARS = 65536;

/** A running total across the attributes of one span. */
export interface SpanBudget {
  nodes: number;
  chars: number;
}

/** A fresh span-level budget (one per span, root and children each get their own). */
export const createSpanBudget = (): SpanBudget => ({ nodes: 0, chars: 0 });

/** A bigint as JSON can carry it: a number when exact, decimal text beyond the safe range. */
const bigintToJson = (value: bigint): number | string =>
  value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value.toString();

const UrlClass = ():
  | (new (
      input: string,
    ) => { href: string; username: string; password: string })
  | undefined =>
  (
    globalThis as unknown as {
      URL?: new (input: string) => { href: string; username: string; password: string };
    }
  ).URL;

interface Budget {
  nodes: number;
  chars: number;
  span?: SpanBudget;
}

const exhausted = (budget: Budget): boolean =>
  budget.nodes >= MAX_ATTRIBUTE_NODES ||
  budget.chars >= MAX_ATTRIBUTE_TREE_CHARS ||
  (budget.span !== undefined &&
    (budget.span.nodes >= MAX_SPAN_ATTRIBUTE_NODES ||
      budget.span.chars >= MAX_SPAN_ATTRIBUTE_CHARS));

const countNode = (budget: Budget): void => {
  budget.nodes++;
  if (budget.span !== undefined) budget.span.nodes++;
};

const setOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  // `target[key] = v` with key "__proto__" rewrites the prototype instead of adding a key.
  ObjectDefineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

/** A string leaf or key, cut at the leaf cap and counted against the tree's character budget. */
function leafText(text: string, budget: Budget, dropPartialToken = true): string {
  const cut = capText(text, MAX_LEAF_LENGTH, dropPartialToken);
  budget.chars += cut.length;
  if (budget.span !== undefined) budget.span.chars += cut.length;
  return cut;
}

/** Copy a value into a tree containing only JSON-safe values, within the depth/node/character budget. */
function toSafe(value: unknown, depth: number, budget: Budget, ancestors: Set<object>): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
      return leafText(value, budget);
    case 'boolean':
      return value;
    case 'number':
      if (NumberIsFinite(value)) return value;
      return NumberIsNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity';
    case 'bigint':
      return bigintToJson(value);
    case 'object':
      break;
    default:
      return SKIP; // undefined, function, symbol
  }
  const bytes = asBytes(value);
  if (bytes !== undefined) return leafText(boundedBase64(bytes), budget, false);
  if (value instanceof Date) {
    const time = value.getTime();
    return NumberIsNaN(time) ? null : new Date(time).toISOString();
  }
  // A URL used to export its href (through toJSON); keep that, minus any credentials in the authority.
  const Url = UrlClass();
  if (Url !== undefined && value instanceof Url) {
    const bare = new Url(value.href);
    bare.username = '';
    bare.password = '';
    return leafText(bare.href, budget);
  }
  // An Error has no enumerable own properties; name and message are what identify it (never the stack).
  if (value instanceof Error) {
    const out: Record<string, unknown> = {};
    setOwn(out, 'name', leafText(String(value.name), budget));
    setOwn(out, 'message', leafText(String(value.message), budget));
    return out;
  }
  if (depth >= MAX_ATTRIBUTE_DEPTH) return '[MaxDepth]';
  if (exhausted(budget)) return '[Truncated]';
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    // A typed array that is not a byte array (Float32Array embeddings, ...) is a list of numbers; reading it
    // by index is bounded by the node budget, where Object.keys would allocate every index string.
    if (ArrayIsArray(value) || ArrayBuffer.isView(value)) {
      return listToSafe(value as ArrayLike<unknown>, depth, budget, ancestors);
    }
    return objectToSafe(value as Record<string, unknown>, depth, budget, ancestors);
  } catch {
    return '[Unreadable]';
  } finally {
    ancestors.delete(value);
  }
}

function listToSafe(
  items: ArrayLike<unknown>,
  depth: number,
  budget: Budget,
  ancestors: Set<object>,
): unknown[] {
  const out: unknown[] = [];
  countNode(budget);
  for (let i = 0; i < items.length; i++) {
    if (exhausted(budget)) {
      out.push('[Truncated]');
      break;
    }
    countNode(budget);
    let item: unknown;
    try {
      item = toSafe(items[i], depth + 1, budget, ancestors);
    } catch {
      item = '[Unreadable]';
    }
    out.push(item === SKIP ? null : item);
  }
  return out;
}

function objectToSafe(
  source: Record<string, unknown>,
  depth: number,
  budget: Budget,
  ancestors: Set<object>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  countNode(budget);
  for (const key of ObjectKeys(source)) {
    if (exhausted(budget)) {
      setOwn(out, '[Truncated]', true);
      break;
    }
    countNode(budget);
    let member: unknown;
    if (key.length > MAX_LEAF_LENGTH) {
      // The key is cut below, and a cut can remove the very word (`password`) a key-based redaction looks
      // for. A key this long is not a real field name: keep neither its tail nor its value.
      member = REDACTED;
    } else {
      try {
        member = toSafe(source[key], depth + 1, budget, ancestors);
      } catch {
        member = '[Unreadable]';
      }
    }
    if (member !== SKIP) setOwn(out, leafText(key, budget), member);
  }
  return out;
}

/**
 * A bounded, JSON-safe COPY of an AnyValue, or `undefined` when it has no representation at all
 * (undefined/function/symbol). Never throws; never follows a cycle; bytes become base64, bigint decimal text,
 * non-finite numbers the OTLP spellings, `toJSON` and other user code is never called.
 */
export function safeAnyValue(value: unknown, span?: SpanBudget): unknown {
  let safe: unknown;
  try {
    safe = toSafe(
      value,
      0,
      { nodes: 0, chars: 0, ...(span !== undefined ? { span } : {}) },
      new Set(),
    );
  } catch {
    safe = '[Unreadable]';
  }
  return safe === SKIP ? undefined : safe;
}

/**
 * The JSON text of an AnyValue, bounded and never throwing (see {@link safeAnyValue}). Returns `undefined`
 * when the value has no JSON form at all.
 */
export function stringifyAnyValue(value: unknown): string | undefined {
  try {
    const safe = safeAnyValue(value);
    return safe === undefined ? undefined : capText(JSONStringify(safe), MAX_ATTRIBUTE_JSON_LENGTH);
  } catch {
    return capText('"[Unreadable]"', MAX_ATTRIBUTE_JSON_LENGTH);
  }
}

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/**
 * A COPY of an array whose non-null elements are all strings, all numbers or all booleans (the pre-1.10
 * shape) and which is small, else `undefined`. Read by INDEX, once per element: an overridden
 * `Symbol.iterator` cannot hide an element from the check, a getter cannot answer differently later, and the
 * result does not alias the caller's array (a later `push({ password })` must not reach the store).
 */
function scalarArrayCopy(value: unknown[]): unknown[] | undefined {
  // `length` is read ONCE: a Proxy (or an array being appended to) can answer differently every time, which
  // would walk past the limit that was just checked.
  const length = value.length;
  if (length > MAX_ATTRIBUTE_ARRAY_LENGTH) return undefined;
  const copy: unknown[] = [];
  let kind: string | undefined;
  let chars = 0;
  for (let i = 0; i < length; i++) {
    const item = value[i];
    copy.push(item);
    // OTel 2/3 keep null/undefined entries in a homogeneous array (`['a', null, 'b']`); they pass through.
    if (item === null || item === undefined) continue;
    if (!isScalar(item)) return undefined;
    kind ??= typeof item;
    if (typeof item !== kind) return undefined;
    if (typeof item === 'string') {
      chars += item.length;
      if (chars > MAX_ATTRIBUTE_STRING_LENGTH) return undefined;
    }
  }
  return copy;
}

const isPassThroughArray = (value: unknown[]): boolean => scalarArrayCopy(value) !== undefined;

/**
 * Normalize one OTel attribute value for the Bugsee attribute model (the pipeline at the top of this file).
 * Scalars pass through (a string is capped at {@link MAX_ATTRIBUTE_STRING_LENGTH}; a bigint becomes a number
 * when exact, decimal text otherwise); a small homogeneous scalar array passes through; a byte array becomes
 * base64; everything else becomes a bounded JSON-safe tree. `undefined` means no representation: the
 * attribute is dropped.
 */
export function normalizeAttributeValue(value: unknown, span?: SpanBudget): unknown {
  if (value === null || value === undefined) return undefined;
  // Only CUT: a top-level string is never shape-scanned, so dropping its unfinished token protects nothing.
  if (typeof value === 'string') return capText(value, MAX_ATTRIBUTE_STRING_LENGTH);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return bigintToJson(value);
  const bytes = asBytes(value);
  if (bytes !== undefined) return boundedBase64(bytes);
  if (ArrayIsArray(value)) {
    const copy = scalarArrayCopy(value);
    if (copy !== undefined) return copy;
  }
  const safe = safeAnyValue(value, span);
  return safe === null ? undefined : safe; // an invalid Date: no value
}

/**
 * Normalize an attributes record: own enumerable string keys only, each value normalized. One attribute that
 * cannot be read (a throwing getter) is skipped without losing its siblings, and a record whose keys cannot
 * be listed (a Proxy with a throwing `ownKeys`) yields no attributes rather than throwing.
 */
export function normalizeAttributes(
  attributes: Record<string, unknown>,
  span: SpanBudget = createSpanBudget(),
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = ObjectKeys(attributes);
  } catch {
    return out;
  }
  for (const key of keys) {
    try {
      const value = normalizeAttributeValue(attributes[key], span);
      if (value !== undefined) setOwn(out, key, value);
    } catch {
      // unreadable attribute: skip it, keep the rest
    }
  }
  return out;
}

/**
 * The wire form of one attribute value: scalars and small homogeneous scalar arrays unchanged, anything else
 * one bounded JSON string. Total: never throws. `undefined` = drop the attribute.
 */
export function flattenAttributeValue(value: unknown, span?: SpanBudget): unknown {
  if (ArrayIsArray(value)) {
    // A custom span filter may have set an array it still holds: copy, never hand the same one on.
    const copy = scalarArrayCopy(value);
    if (copy !== undefined) return copy;
  }
  const normal = normalizeAttributeValue(value, span);
  if (normal === null || typeof normal !== 'object') return normal;
  return ArrayIsArray(normal) && isPassThroughArray(normal) ? normal : stringifyAnyValue(normal);
}

/**
 * Flatten an attributes record for the wire. Returns the SAME record only when every value is already a scalar;
 * an array value is always copied (see {@link flattenAttributeValue}), so a record with one is a new record.
 */
export function flattenAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
  const span = createSpanBudget();
  let changed = false;
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = ObjectKeys(attributes);
  } catch {
    return {};
  }
  for (const key of keys) {
    try {
      const raw = attributes[key];
      const flat = flattenAttributeValue(raw, span);
      if (flat !== raw) changed = true;
      if (flat !== undefined) setOwn(out, key, flat);
    } catch {
      changed = true; // unreadable attribute: dropped
    }
  }
  return changed ? out : attributes;
}
