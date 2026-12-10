import {
  ObjectGetOwnPropertyDescriptor,
  ObjectGetPrototypeOf,
  ReflectApply,
  utf8ByteLength,
} from '@bugsee/util';

// An attachment's data, as every path that sends or forwards one reads it (round 20): the application's `userAttachments`, the SDK's own
// `attachments` (a `.dmp`), the recovery marker and every JSON hop (an Electron renderer's, a WebView's report). The data is the
// CALLER's: an object can claim to be a Uint8Array (its prototype), a real one can override `length`/`byteLength` (a subclass), and a
// Proxy can answer anything; trusting any of those walked 2^32-1 elements, let 70 MiB past a 64 MiB bound, or handed the zip writer
// what it cannot write (the report lost, rejections leaked). So the bytes are located ONLY through the engine's own getters, captured
// here at load (they read the internal slots, which no object can fake: a Proxy or a spoof makes them throw), and copied ONCE into a
// plain new Uint8Array, under the bound, before anything else sees them.

/** The most a report attachment may hold, in bytes (a string: its UTF-8 bytes). */
export const MAX_REPORT_ATTACHMENT_BYTES = 64 * 1024 * 1024;

const apply = ReflectApply;
const Bytes = Uint8Array;
const isView = ArrayBuffer.isView;
const getter = (owner: object, key: string): ((...args: unknown[]) => unknown) =>
  (ObjectGetOwnPropertyDescriptor(owner, key) as PropertyDescriptor).get as never;
const TYPED_ARRAY = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedBuffer = getter(TYPED_ARRAY, 'buffer');
const typedOffset = getter(TYPED_ARRAY, 'byteOffset');
const typedLength = getter(TYPED_ARRAY, 'byteLength');
const viewBuffer = getter(DataView.prototype, 'buffer');
const viewOffset = getter(DataView.prototype, 'byteOffset');
const viewLength = getter(DataView.prototype, 'byteLength');
const bufferLength = getter(ArrayBuffer.prototype, 'byteLength');
const typedSet = (TYPED_ARRAY as { set: (...args: unknown[]) => void }).set;

/** Where `value`'s bytes are: its buffer, offset and length, read through the intrinsic getters only. Throws when it is not binary data. */
function locate(value: unknown): [buffer: ArrayBuffer, offset: number, length: number] {
  if (!isView(value)) return [value as ArrayBuffer, 0, apply(bufferLength, value, []) as number];
  try {
    return [
      apply(typedBuffer, value, []) as ArrayBuffer,
      apply(typedOffset, value, []) as number,
      apply(typedLength, value, []) as number,
    ];
  } catch {
    // not a typed array: a DataView (anything else throws below)
    return [
      apply(viewBuffer, value, []) as ArrayBuffer,
      apply(viewOffset, value, []) as number,
      apply(viewLength, value, []) as number,
    ];
  }
}

/**
 * A Uint8Array over the SAME memory as `value`'s bytes (an ArrayBuffer, a typed array of any element size, a DataView; offset views
 * included), found through the intrinsic getters; `undefined` for anything else (a string, a spoof, a Proxy). Never throws, never copies.
 */
export function byteView(value: unknown): Uint8Array | undefined {
  try {
    const [buffer, offset, length] = locate(value);
    // A detached buffer: its views have no bytes (constructing a view on it would throw).
    return length === 0 ? new Bytes(0) : new Bytes(buffer, offset, length);
  } catch {
    return undefined;
  }
}

/** Data an attachment may carry: a string (sent as UTF-8), or a plain Uint8Array COPY of the caller's bytes; `size` in bytes. */
export interface AttachmentBytes {
  data: Uint8Array | string;
  size: number;
}

/** Why data was refused: `not bytes` (not a string or binary data), or `too large` (`size`: its bytes, absent when only a bound is known). */
export type AttachmentRefusal = { refused: 'not bytes' } | { refused: 'too large'; size?: number };

/** What a report attachment's refused data is told as, against {@link MAX_REPORT_ATTACHMENT_BYTES}. */
export function refusalText(refusal: AttachmentRefusal): string {
  return refusal.refused === 'not bytes'
    ? 'its data is not a string, an ArrayBuffer, a typed array or a DataView'
    : `its data is over ${MAX_REPORT_ATTACHMENT_BYTES} bytes`;
}

/**
 * `value` as an attachment carries it: a string as it is, or binary data (an ArrayBuffer, any typed array, a DataView, from any realm)
 * as a COPY of its bytes; refused when it is anything else, or over `max` BYTES (a string: its UTF-8 bytes, refused unscanned when it
 * has more characters than `max`, since every character is at least one byte). Bounded: no getter of the value's own is ever run, and
 * nothing larger than `max` is copied. Never throws.
 */
export function attachmentData(value: unknown, max: number): AttachmentBytes | AttachmentRefusal {
  if (typeof value === 'string') {
    if (value.length > max) return { refused: 'too large' };
    const size = utf8ByteLength(value);
    return size > max ? { refused: 'too large', size } : { data: value, size };
  }
  const view = byteView(value);
  if (view === undefined) return { refused: 'not bytes' };
  const size = apply(typedLength, view, []) as number;
  if (size > max) return { refused: 'too large', size };
  const copy = new Bytes(size);
  apply(typedSet, copy, [view]);
  return { data: copy, size };
}
