import { MathImul } from '@bugsee/util';
// Bounded text: one place for how the SDK cuts a string it did not write (a report field, an attachment label, the message of a value
// the application threw). No imports, so every module that bounds text (crash, assembly, attachments, diagnostics) can use it.

/** The longest of each free-text value the SDK sends or quotes: an email, an origin, a label, an attachment name, a told message. */
export const MAX_TEXT_FIELD_LENGTH = 1024;
/** What a cut text ends in. */
export const TRUNCATED = '… [truncated]';

/** `text` cut to `end` UTF-16 units, backing off one when the cut would leave half of a surrogate pair (a lone surrogate is not valid UTF-8). */
/** @internal */
export function cutAt(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/**
 * @internal `text` in at most `max` characters (round 20: an Error with a 50 MB message made a 100 MB request.json): one that is longer
 * is cut on a code point and ends in {@link TRUNCATED}. `transform` runs on what is kept, never on the
 * whole text (round 21: scrubbing a 50 MB description whole was 36x slower). A SCRUBBER does not belong in it: scrub first, then cut
 * (#688), and give `transform` only what the cut itself needs (the description's `withoutPartialRedaction`).
 */
export function bounded(
  text: string,
  max: number,
  transform = (kept: string): string => kept,
): string {
  const room = max - TRUNCATED.length;
  const over = text.length > max;
  const kept = transform(over ? cutAt(text, room) : text);
  if (!over && kept.length <= max) return kept;
  return `${kept.length > room ? cutAt(kept, room) : kept}${TRUNCATED}`;
}

/** The `message` of an object or a function, read guarded (`undefined` when it throws); a primitive as `String` gives it. */
function rawMessage(value: unknown): unknown {
  if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
    try {
      return (value as { message?: unknown }).message;
    } catch {
      return undefined; // a throwing getter, a revoked Proxy
    }
  }
  return String(value);
}

/**
 * @internal The message of a thrown value as one bounded diagnostic text (round 21: an Error whose `message` getter threw lost the report
 * it was being told about). An object's (or a function's) `message`, its own or inherited (a class may define it as a getter on its
 * prototype), read guarded, when it is a non-empty string; a primitive as `String` gives it; else `fallback`. Never an object's
 * `toString` (it can throw, and it is application data). Never throws.
 */
export function messageText(value: unknown, fallback = 'unknown error'): string {
  const text = rawMessage(value);
  return typeof text === 'string' && text !== '' ? bounded(text, MAX_TEXT_FIELD_LENGTH) : fallback;
}

/** Objects with no message to key on, each its own key. */
const unkeyed = new WeakMap<object, string>();
let unkeyedCount = 0;

/**
 * @internal A key telling apart what two told values SAY (round 22: keyed on {@link messageText}, cut at 1,024 characters, two long
 * different messages sharing those characters were one key). Values whose message is the same string are one key, whatever objects carry
 * it; the WHOLE message is hashed (a 53-bit hash and the length), never cut. A value with no message string (a throwing getter, a revoked
 * Proxy, an object without one) is keyed by its identity. Never throws.
 */
export function messageKey(value: unknown): string {
  const text = rawMessage(value);
  if (typeof text === 'string') {
    // cyrb53 (public domain): two 32-bit lanes mixed into 53 bits
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      h1 = MathImul(h1 ^ code, 2654435761);
      h2 = MathImul(h2 ^ code, 1597334677);
    }
    h1 = MathImul(h1 ^ (h1 >>> 16), 2246822507) ^ MathImul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = MathImul(h2 ^ (h2 >>> 16), 2246822507) ^ MathImul(h1 ^ (h1 >>> 13), 3266489909);
    return `m${text.length}:${4294967296 * (2097151 & h2) + (h1 >>> 0)}`;
  }
  const holder = value as object; // rawMessage stringifies a primitive: only an object or a function gets here
  let key = unkeyed.get(holder);
  if (key === undefined) {
    unkeyedCount += 1;
    key = `o${unkeyedCount}`;
    unkeyed.set(holder, key);
  }
  return key;
}
