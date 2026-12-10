import { ArrayIsArray } from '@bugsee/util';

// "Is this thrown value an error?" decided once. `instanceof Error` is false for an Error built in another realm (an iframe, a `vm`
// context, a jest/Electron sandbox, a worker's structured clone), so such a value used to take the NON-Error path and its `.stack`
// was discarded: a report with a name and a message and no location. This answers by what the value IS, not which constructor made it.

/** The engine's own tag: `[object Error]` for every native error in any realm, `[object DOMException]` for a DOMException. */
const tagOf = (value: object): string => Object.prototype.toString.call(value);

/**
 * @internal shared by the platform packages; not part of the public API.
 * True for a native Error from ANY realm, a DOMException from any realm, and a plain object shaped like one (a string `message`
 * AND a string `stack`: a serialised error). Never throws: a revoked proxy or a hostile getter answers `false`.
 */
export function isErrorLike(value: unknown): value is Error {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (isGenuineError(value)) return true;
    const shaped = value as { message?: unknown; stack?: unknown };
    return typeof shaped.message === 'string' && typeof shaped.stack === 'string';
  } catch {
    return false;
  }
}

/**
 * @internal A REAL error, not one only shaped like it: a native Error of any realm (or a subclass), or a DOMException of any realm.
 * Its `name` is the developer's (a class), where an object that merely looks like an error carries application data in `name`.
 * Never throws: a revoked proxy or a hostile tag getter answers `false`.
 */
export function isGenuineError(value: object): boolean {
  try {
    if (value instanceof Error) return true;
    const isError = (Error as { isError?: (candidate: unknown) => boolean }).isError;
    if (typeof isError === 'function' && isError(value)) return true;
    const tag = tagOf(value);
    if (tag === '[object DOMException]') return true; // WebIDL gives a DOMException its tag as a `Symbol.toStringTag`
    // A native Error has no `Symbol.toStringTag`: its tag is the engine's own. One that only SAYS `Error` there is a plain object.
    return (
      tag === '[object Error]' &&
      typeof (value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] !== 'string'
    );
  } catch {
    return false;
  }
}

/** @internal A string property read off a thrown value, `''` when absent, not a string, or behind a throwing getter. */
export function stringField(value: unknown, key: 'name' | 'message'): string {
  try {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === 'string' ? field : '';
  } catch {
    return '';
  }
}

/** @internal An arbitrary property of a thrown value, `undefined` behind a throwing getter or a revoked proxy. */
export function readField(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Members of an `AggregateError` that are described in a report; the rest are dropped. */
export const MAX_AGGREGATE_MEMBERS = 10;

/**
 * The first members of an `AggregateError` (`Promise.any`, `Promise.allSettled` wrappers), else `[]`. ONLY a real aggregate: `errors` on an
 * ordinary Error is application data (a validation library's rejected fields and their values) that was never meant to leave the page.
 * Contained: a revoked proxy or a throwing element getter yields what could be read, never a throw.
 */
export function aggregateMembersOf(error: unknown): unknown[] {
  if (stringField(error, 'name') !== 'AggregateError') return [];
  try {
    const errors = readField(error, 'errors');
    if (!ArrayIsArray(errors)) return [];
    const members: unknown = errors.slice(0, MAX_AGGREGATE_MEMBERS);
    return ArrayIsArray(members) ? members : [];
  } catch {
    return [];
  }
}
