// Instance dedup: remember a thrown object when it is captured so a re-capture of the SAME instance within one
// propagation is a no-op — an error that propagates through several handlers, or one a wrapper captured with
// `logException` and rethrew into the global `error` / `uncaughtException` detector. Distinct from the
// signature-based 100 ms window dedup, which lives in the capture pipeline.
//
// A WeakMap, not a mark written onto the object: it holds nothing alive (an error that is collected leaves the
// map with it), it works for a frozen error and for a Proxy whose traps throw, and it leaves the application's
// object exactly as it was thrown.
//
// BOUNDED IN TIME. One propagation (catch → log → rethrow → the global detector; React replaying a render error
// before its boundary; an awaited rejection reaching `unhandledrejection`) completes in well under a second. The
// same object thrown again LATER — a module-level `const TIMEOUT = new Error(...)`, a shared abort reason — is a
// new occurrence and is reported again. A hit does not extend the window, so a steady re-throw is still seen
// once per window rather than never again.

/** How long one capture of an object claims later captures of the same object (ms). */
export const INSTANCE_DEDUP_WINDOW_MS = 10_000;

/**
 * One capture's claim of an object: when it was taken. Its IDENTITY is what an occurrence writes under (round 17: what a `before` that
 * outlived the window left must not land on a newer claim). Shared by every client of the realm (round 18): a fresh claim another client
 * takes ends this client's stale one too.
 */
interface Claim {
  readonly at: number;
}

const caughtAt = new WeakMap<object, Claim>();

/** Whether a thrown value has an identity to remember (an object or a function; a primitive has none). */
export function identifiable(err: unknown): err is object {
  return (typeof err === 'object' && err !== null) || typeof err === 'function';
}

function within(err: object, now: number): boolean {
  const claim = caughtAt.get(err);
  // A clock that stepped back (negative age) is still the same propagation.
  return claim !== undefined && now - claim.at <= INSTANCE_DEDUP_WINDOW_MS;
}

/**
 * Returns whether `err` was already caught within the window, and records it (at `now`) if not. A primitive
 * (string, number, null, …) has no identity to remember, so it always reports `false` (never deduped).
 */
export function checkOrSetAlreadyCaught(err: unknown, now: number = Date.now()): boolean {
  if (!identifiable(err)) {
    return false;
  }
  if (within(err, now)) {
    return true;
  }
  caughtAt.set(err, { at: now });
  return false;
}

/** The claim `err` is held under now, whichever client took it (undefined: none, or a primitive). @internal */
export function currentClaim(err: unknown): object | undefined {
  return caughtAt.get(err as object); // a WeakMap answers undefined for a primitive
}

/**
 * Gives up `claim` of `err` (a capture that failed before it reported anything, round 18): a later capture of the object, a detector
 * meeting the rethrow, reports it. Only while `claim` is still the current one: a newer claim is never released. @internal
 */
export function releaseClaim(err: unknown, claim: object | undefined): void {
  // A WeakMap answers undefined for a primitive and deletes nothing; no claim (undefined) matches only an absent entry.
  if (caughtAt.get(err as object) === claim) caughtAt.delete(err as object);
}

/** Whether `err` was already caught within the window, WITHOUT recording it (a primitive is never caught). */
export function isAlreadyCaught(err: unknown, now: number = Date.now()): boolean {
  return identifiable(err) && within(err, now);
}
