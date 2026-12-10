import { ArrayIsArray, MathMin, NumberIsSafeInteger } from '@bugsee/util';
/**
 * One way to read a list the SDK did not build (a report list a handler left, an attachment list the application passed, a crash's frames):
 * ONCE, into a plain array. Round 17: every reader read `length` again (a check, then a walk, then a copy), and a Proxy can answer each read
 * differently: a check that saw 1 let a walk see 2^32-1 and never end. A snapshot reads `length` once, copies at most `cap` entries
 * (each index read once, holes kept as holes), all in one try; every later reader walks only the snapshot.
 */

/** What is not an array at all (left to the reader's own type check). */
export const NOT_A_LIST = 'is not an array';
/** A list whose length is not a count, or whose length, an entry or the list itself (a revoked Proxy) throws when read. */
export const LIST_UNREADABLE = 'cannot be read';
/** A list longer than `cap`. */
export const tooLong = (cap: number): string => `is longer than ${cap} entries`;

/**
 * Whether `value` is an array; a revoked Proxy (on which `Array.isArray` THROWS) is `undefined`: neither a list nor a record. Round 18:
 * every `Array.isArray` on a value a handler left threw out of the report path (logException rejected, `upload` threw). Never throws.
 * @internal
 */
export function arrayTag(value: unknown): boolean | undefined {
  try {
    return ArrayIsArray(value);
  } catch {
    return undefined;
  }
}

/** Whether `value` is an object that is not an array (a revoked Proxy is neither). Never throws. @internal */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && arrayTag(value) === false;
}

/**
 * How many entries of `value` a reader that walks it LAZILY may read: its length, read ONCE, at most `cap`; 0 when it is not a list or its
 * length cannot be read (or is not a count). For a reader that stops early (a budget) and reads each entry guarded itself, so entries past
 * where it stops are never read. Never throws.
 * @internal
 */
export function listLength(value: unknown, cap: number): number {
  try {
    if (!ArrayIsArray(value)) return 0;
    const length: unknown = value.length; // the ONE read
    return typeof length === 'number' && NumberIsSafeInteger(length) && length >= 0
      ? MathMin(length, cap)
      : 0;
  } catch {
    return 0;
  }
}

/**
 * `value` as a NEW plain array, or the problem: {@link NOT_A_LIST}, {@link LIST_UNREADABLE}, or {@link tooLong} for a list longer than
 * `cap` (no entry is read then). `truncate`: a longer list is its first `cap` entries instead (a reader that scans a bounded head, such
 * as a crash's frames). Never throws.
 * @internal
 */
export function snapshotList(value: unknown, cap: number, truncate = false): unknown[] | string {
  try {
    if (!ArrayIsArray(value)) return NOT_A_LIST;
    const length: unknown = value.length; // the ONE read
    if (typeof length !== 'number' || !NumberIsSafeInteger(length) || length < 0) {
      return LIST_UNREADABLE;
    }
    if (length > cap && !truncate) return tooLong(cap);
    const count = MathMin(length, cap);
    const copy: unknown[] = new Array(count);
    for (let index = 0; index < count; index += 1) {
      if (index in value) copy[index] = value[index];
    }
    return copy;
  } catch {
    return LIST_UNREADABLE;
  }
}
