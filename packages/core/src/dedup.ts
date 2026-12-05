// Instance dedup: remember a thrown object on first capture so a re-capture of the SAME instance is a no-op —
// an error that propagates through several handlers, or one a wrapper captured with `logException` and
// rethrew into the global `error` / `uncaughtException` detector. Distinct from the signature-based 100 ms
// window dedup, which lives in the capture pipeline.
//
// A WeakSet, not a mark written onto the object: it holds nothing alive (an error that is collected leaves
// the set with it), it works for a frozen error and for a Proxy whose traps throw, and it leaves the
// application's object exactly as it was thrown.

const caught = new WeakSet<object>();

function identifiable(err: unknown): err is object {
  return (typeof err === 'object' && err !== null) || typeof err === 'function';
}

/**
 * Returns whether `err` was already caught, and records it if not. A primitive (string, number, null, …)
 * has no identity to remember, so it always reports `false` (never deduped).
 */
export function checkOrSetAlreadyCaught(err: unknown): boolean {
  if (!identifiable(err)) {
    return false;
  }
  if (caught.has(err)) {
    return true;
  }
  caught.add(err);
  return false;
}

/** Whether `err` was already caught, WITHOUT recording it (a primitive is never caught). */
export function isAlreadyCaught(err: unknown): boolean {
  return caught.has(err as object); // `has` of a primitive is simply false
}
