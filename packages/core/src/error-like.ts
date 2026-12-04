// "Is this thrown value an error?" decided once. `instanceof Error` is false for an Error built in another realm (an iframe, a `vm`
// context, a jest/Electron sandbox, a worker's structured clone), so such a value used to take the NON-Error path and its `.stack`
// was discarded: a report with a name and a message and no location. This answers by what the value IS, not which constructor made it.

/** The engine's own tag: `[object Error]` for every native error in any realm, `[object DOMException]` for a DOMException. */
const tagOf = (value: object): string => Object.prototype.toString.call(value);

/**
 * True for a native Error from ANY realm, a DOMException from any realm, and a plain object shaped like one (a string `message`
 * AND a string `stack`: a serialised error). Never throws: a revoked proxy or a hostile getter answers `false`.
 */
export function isErrorLike(value: unknown): value is Error {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (value instanceof Error) return true;
    const isError = (Error as { isError?: (candidate: unknown) => boolean }).isError;
    if (typeof isError === 'function' && isError(value)) return true;
    const tag = tagOf(value);
    if (tag === '[object Error]' || tag === '[object DOMException]') return true;
    const shaped = value as { message?: unknown; stack?: unknown };
    return typeof shaped.message === 'string' && typeof shaped.stack === 'string';
  } catch {
    return false;
  }
}

/** A string property read off a thrown value, `''` when absent, not a string, or behind a throwing getter. */
export function stringField(value: unknown, key: 'name' | 'message'): string {
  try {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === 'string' ? field : '';
  } catch {
    return '';
  }
}

/** An arbitrary property of a thrown value, `undefined` behind a throwing getter or a revoked proxy. */
export function readField(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
