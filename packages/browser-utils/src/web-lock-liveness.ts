// Web Locks liveness for browser/worker multi-instance IndexedDB coexistence: the browser analog of node's pid-probe + heartbeat, but
// STRICTLY better: a lock held via `navigator.locks` is auto-released the instant its realm dies (tab close /
// crash / worker terminate), so there is no staleness window and no PID-reuse ambiguity. The same lock doubles
// as the recovery CLAIM + serializer: a dead sibling is recovered while HOLDING its lock, so a concurrent peer
// that probes it gets `null` and skips. Available in window + every worker type; degrades (no cross-instance
// recovery + one-time warn) where `navigator.locks` is absent.

export const WEB_LOCKS_UNAVAILABLE_WARNING =
  'navigator.locks unavailable; cross-instance crash recovery (a dead tab/worker recovered by a live one) ' +
  'is disabled. Each instance still delivers its own incidents.';

/** The minimal `LockManager` surface we use (the `(name, options, callback)` form of `navigator.locks`). */
export interface LockManagerLike {
  request(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: unknown) => unknown,
  ): Promise<unknown>;
  /** `LockManager.query()`: the locks held right now (optional: a host without it cannot be asked who is alive). */
  query?(): Promise<{ held?: ReadonlyArray<{ name?: string }> }>;
}

export interface WebLockLiveness {
  /** False when Web Locks is unavailable — cross-instance recovery then degrades to a no-op. */
  readonly available: boolean;
  /** Acquire `name` and HOLD it for the realm's lifetime (released automatically on tab/worker death).
   *  Returns an idempotent `release` for a CLEAN shutdown (`stop()`), so the instance reads as dead and its
   *  leftovers become recoverable by the next launch. */
  holdSelf(name: string): () => void;
  /** If `name` is DEAD (its lock is acquirable), run `fn` while HOLDING the lock (so concurrent peers skip),
   *  then release. Resolves immediately (no-op) when the lock is held (alive) or Web Locks is unavailable.
   *  Resolves with whether `fn` ran: false is a sibling seen ALIVE (or no Web Locks to tell). */
  recoverIfDead(name: string, fn: () => Promise<void>): Promise<boolean>;
  /** Run `fn` while holding `name` exclusively, unless someone holds it already (then it does not run: a peer is at it). Resolves with
   *  whether `fn` ran; false too when Web Locks is unavailable. The same primitive as {@link recoverIfDead}, for a lock that is not an instance's. */
  tryExclusive(name: string, fn: () => Promise<void>): Promise<boolean>;
  /** The names of the locks held right now (by every realm of the origin), or `undefined` when the host cannot say. */
  heldNames(): Promise<string[] | undefined>;
}

/** Build the liveness over a `LockManager` (pass `navigator.locks`, or `undefined` to degrade). */
export function createWebLockLiveness(
  locks: LockManagerLike | undefined,
  warn: (message: string) => void = () => {},
): WebLockLiveness {
  if (locks === undefined) {
    let warned = false;
    return {
      available: false,
      holdSelf: () => {
        if (!warned) {
          warned = true;
          warn(WEB_LOCKS_UNAVAILABLE_WARNING);
        }
        return () => {};
      },
      recoverIfDead: () => Promise.resolve(false),
      tryExclusive: () => Promise.resolve(false),
      heldNames: () => Promise.resolve(undefined),
    };
  }
  const tryExclusive = (name: string, fn: () => Promise<void>): Promise<boolean> =>
    locks.request(name, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      // `ifAvailable` invokes the callback with `null` when the lock is HELD (the owner is alive) → skip;
      // with a non-null lock when it was AVAILABLE (the owner is dead) → run while holding it.
      if (lock === null) return false;
      await fn();
      return true;
    }) as Promise<boolean>;
  return {
    available: true,
    tryExclusive,
    heldNames: async () => {
      if (typeof locks.query !== 'function') return undefined;
      try {
        const state = await locks.query();
        return (state.held ?? []).map((lock) => lock.name ?? '');
      } catch {
        return undefined;
      }
    },
    holdSelf(name) {
      // Hold for the realm's lifetime: a callback that only settles on `release` keeps the lock until the
      // realm is destroyed or the instance shuts down cleanly.
      // A rejected request (e.g. an invalid lock name, or a sandboxed context) must NOT surface as an
      // unhandledrejection — Bugsee would self-report its own internal lock failure as an app error. Swallow
      // it to `warn` and degrade (this instance simply won't be lock-protected; siblings may double-recover
      // its bundles, which the server dedupes by signature).
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      void locks
        .request(name, { mode: 'exclusive' }, () => held)
        .catch((error) => warn(`failed to hold the instance liveness lock: ${String(error)}`));
      return release;
    },
    recoverIfDead: tryExclusive,
  };
}
