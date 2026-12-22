import {
  bucketLockName,
  hashToken,
  INSTANCE_LOCK_PREFIX,
  instanceLockName,
  legacyCleanupLockName,
} from './instance-coexistence';
import type { JournalStorage } from './marker-journal';
import type { WebLockLiveness } from './web-lock-liveness';

// Guarded deletion of the DRAINED legacy databases (#595 item 3). Before the Storage Bucket (#591) every SDK instance kept its durable data
// in the origin's DEFAULT IndexedDB; the bucket-era SDK recovers what such a database holds but never writes to it again. Once it is
// empty it is only clutter in the host's storage. Deleting it is the one SDK operation that can destroy an OLDER SDK's pending
// incident, so it is OFF unless the integrator opts in, and it is guarded five ways (the design in the #595 comment):
//   1. the recovery pass must have been fully clean (no live sibling seen, nothing partial or failed, no silent marker database);
//   2. quiescence right before the delete: every store re-listed (must be empty), the journal re-read, the held locks re-read;
//   3. one cleanup at a time per app token (an exclusive Web Lock): two launches of the new SDK do not race. An OLD SDK does not take it;
//   4. a `blocked` delete is a FAILURE, never awaited (a queued delete cannot be cancelled);
//   5. a minimum age: the databases must have been seen drained at least `minAgeMs` ago, by an earlier launch, a live older tab or a
//      leftover found in between (by a launch that reaches this cleanup) starting the clock over. Without localStorage (the clock's home) nothing is ever deleted.
//
// WHO IS "OLD": a launch holds its instance lock (`bugsee/<hash>/<id>`) and, when it keeps its data in the bucket, a companion lock
// (`bugsee/bucket/<hash>/<id>`). An instance lock WITHOUT the companion is an SDK that still writes the default database, alive and
// possibly about to. Any such lock held blocks the delete, and so does a host that cannot list held locks (`navigator.locks.query`).
//
// RESIDUAL RISK (accepted, documented in docs/research/legacy-db-cleanup.md): an old tab with an open connection that writes between the
// final re-check and the delete, and a delete that is `blocked` and runs later, when the old tab closes, over whatever it wrote since.

/** What one recovery pass over a store set saw: all of it must be clean for the databases to be deleted. */
export interface PassReport {
  /** A sibling's lock was HELD (alive), or Web Locks could not say: its data was not touched. */
  sawLive: boolean;
  /** A marker list was partial (silent or failed), or the pass stopped because the launch was released. */
  partial: boolean;
  /** How many errors the pass met (a failed read, a failed recovery of a sibling). */
  errors: number;
  /** A silent marker database may yet answer: another pass is owed. */
  lateOutstanding: boolean;
  /** How many siblings' leftovers the pass found (and settled): an older SDK produced data in the window, so the quiet period starts over. */
  discovered: number;
}

export type LegacyCleanupOutcome =
  /** The drained legacy databases were deleted. */
  | 'deleted'
  /** An older SDK's instance (or a sibling this pass skipped) is alive. */
  | 'live-sibling'
  /** The pass was partial, failed, or owes a late pass. */
  | 'incomplete-pass'
  /** A database still holds keys, or the journal a pending marker. */
  | 'not-drained'
  /** The databases have not been seen drained for `minAgeMs` yet. */
  | 'too-young'
  /** A peer launch deleted them since this one listed them: nothing left to do. */
  | 'gone'
  /** Another launch is running the cleanup. */
  | 'lock-busy'
  /** The delete was `blocked` by a connection another realm holds open, or never answered (it stays queued in the browser). */
  | 'blocked'
  /** A listing failed or timed out, or a delete errored. */
  | 'failed'
  /** This host cannot do it safely: no Web Locks, no `locks.query`, or no localStorage for the age clock. */
  | 'unsupported';

/** The default minimum age: as long as the marker journal keeps an entry. */
export const LEGACY_CLEANUP_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const cleanPass = (report: PassReport): boolean =>
  !report.sawLive && !report.partial && report.errors === 0 && !report.lateOutstanding;

export interface LegacyCleanupDeps {
  appToken: string;
  instanceId: string;
  report: PassReport;
  liveness: WebLockLiveness;
  minAgeMs: number;
  now: () => number;
  /** Which of `names` the default IndexedDB holds right now. Rejects when it cannot say. */
  presentNames: () => Promise<string[]>;
  /** Every key every legacy store holds right now, read from the database itself. Rejects when a store cannot be read. */
  listKeys: () => Promise<string[]>;
  /** Close this launch's own connections to the legacy databases (they would block the delete). */
  closeStores: () => Promise<void>;
  indexedDB: () => IDBFactory | undefined;
  /** The page's localStorage, the age clock's home. */
  storage: JournalStorage | undefined;
  /** The marker journal namespace of the legacy database, when the set has a marker store. */
  journalNamespace: string | undefined;
  /** `work`, or `fallback` after the delete's own deadline. */
  withDeadline: <T>(work: Promise<T>, fallback: T) => Promise<T>;
  /** The journal's TTL, so an expired pending entry is not mistaken for a live one. */
  journalTtlMs: number;
}

const clockKey = (token: string): string => `bugsee-legacy-cleanup:${hashToken(token)}`;

const quietly = <T>(run: () => T): T | undefined => {
  try {
    return run();
  } catch {
    return undefined;
  }
};

/** Every key of `storage` that starts with one of `prefixes`. */
const keysWith = (storage: JournalStorage, prefixes: string[]): string[] => {
  const found: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null && prefixes.some((prefix) => key.startsWith(prefix))) found.push(key);
  }
  return found;
};

/** Whether a journal put's value is stamped and within the TTL (anything else the journal sweeps on load). */
const livePut = (storage: JournalStorage, key: string, now: number, ttlMs: number): boolean => {
  const stamp = /^(\d+)\|/.exec(storage.getItem(key) ?? '');
  return stamp !== null && now - Number(stamp[1]) <= ttlMs;
};

/** Whether the legacy journal namespace holds a LIVE pending marker: stamped and within the TTL (anything else the journal sweeps on load). */
const journalPending = (
  storage: JournalStorage,
  namespace: string,
  now: number,
  ttlMs: number,
): boolean =>
  keysWith(storage, [`${namespace}:p:`]).some((key) => livePut(storage, key, now, ttlMs));

type DeleteResult = 'ok' | 'blocked' | 'error' | 'timeout';

const deleteDatabase = (
  factory: IDBFactory,
  name: string,
  deps: LegacyCleanupDeps,
): Promise<DeleteResult> =>
  deps.withDeadline(
    new Promise<DeleteResult>((resolve) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory.deleteDatabase(name);
      } catch {
        resolve('error');
        return;
      }
      request.onsuccess = () => resolve('ok');
      request.onerror = () => resolve('error');
      // BLOCKED: another realm keeps a connection open and did not close it on `versionchange`. The delete stays queued in the browser and
      // will run whenever that connection closes; it cannot be cancelled. We neither wait for it nor do anything else to it.
      request.onblocked = () => resolve('blocked');
    }),
    'timeout' as DeleteResult,
  );

/** Whether the origin looks quiet right now: no instance of an older SDK alive, no key and no pending journaled marker left. */
async function quiet(deps: LegacyCleanupDeps): Promise<LegacyCleanupOutcome | undefined> {
  // A listing that never answers (an open queued behind another launch's blocked delete) must not hold the cleanup lock for ever.
  let keys: string[] | undefined;
  try {
    keys = await deps.withDeadline(deps.listKeys(), undefined);
  } catch {
    return 'failed';
  }
  if (keys === undefined) return 'failed';
  // The held locks are read AFTER the (possibly slow) listing: an older SDK takes its lock before it writes, so one that launched during
  // the listing is seen here, and the remaining window is only the closing of the stores plus the delete.
  const held = await deps.liveness.heldNames();
  if (held === undefined) return 'unsupported';
  const heldSet = new Set(held);
  const prefix = `${INSTANCE_LOCK_PREFIX}${hashToken(deps.appToken)}/`;
  const ownLock = instanceLockName(deps.appToken, deps.instanceId);
  const olderAlive = held.some(
    (name) =>
      name.startsWith(prefix) &&
      name !== ownLock &&
      !heldSet.has(bucketLockName(deps.appToken, name.slice(prefix.length))),
  );
  if (olderAlive) return 'live-sibling';
  const pending =
    deps.storage !== undefined &&
    deps.journalNamespace !== undefined &&
    quietly(() =>
      journalPending(
        deps.storage as JournalStorage,
        deps.journalNamespace as string,
        Date.now(), // the journal stamps and expires with the real clock, whatever clock the age gate is given
        deps.journalTtlMs,
      ),
    ) !== false;
  return keys.length > 0 || pending ? 'not-drained' : undefined;
}

/** Delete the drained legacy databases when every guard allows it. Never throws. */
export async function cleanupLegacyDatabases(
  deps: LegacyCleanupDeps,
): Promise<LegacyCleanupOutcome> {
  const { storage } = deps;
  if (!deps.liveness.available || storage === undefined) return 'unsupported';
  const key = clockKey(deps.appToken);
  const resetClock = (): void => void quietly(() => storage.removeItem(key));
  if (!cleanPass(deps.report)) {
    resetClock();
    return deps.report.sawLive ? 'live-sibling' : 'incomplete-pass';
  }
  // Something was left here since the last look (and has just been delivered): an older SDK is still producing, so the databases have not
  // been quiet. The quiet period starts over from now, whether or not this launch wins the cleanup lock below.
  const restart = deps.report.discovered > 0;
  if (restart) quietly(() => storage.setItem(key, String(deps.now())));
  let outcome: LegacyCleanupOutcome = 'failed';
  let entered = false;
  const ran = await deps.liveness
    .tryExclusive(legacyCleanupLockName(deps.appToken), async () => {
      entered = true;
      // What exists NOW (a peer may have deleted the databases since this launch listed them).
      let names: string[] | undefined;
      try {
        names = await deps.withDeadline(deps.presentNames(), undefined);
      } catch {
        names = undefined;
      }
      if (names === undefined) {
        outcome = 'failed';
        return;
      }
      if (names.length === 0) {
        resetClock();
        outcome = 'gone';
        return;
      }
      const first = await quiet(deps);
      if (first !== undefined) {
        // Anything but "unsupported/failed" means the origin is not drained: the clock starts over.
        if (first === 'live-sibling' || first === 'not-drained') resetClock();
        outcome = first;
        return;
      }
      // The databases are drained: start (or keep) the clock, and wait out the minimum age.
      const now = deps.now();
      if (restart) {
        outcome = 'too-young';
        return;
      }
      const since = Number(quietly(() => storage.getItem(key)));
      if (!(since > 0) || since > now) {
        quietly(() => storage.setItem(key, String(now)));
        outcome = 'too-young';
        return;
      }
      if (now - since < deps.minAgeMs) {
        outcome = 'too-young';
        return;
      }
      // QUIESCENCE: re-check everything immediately before the delete (the age gate took no time, but the awaits above did).
      const again = await quiet(deps);
      if (again !== undefined) {
        if (again === 'live-sibling' || again === 'not-drained') resetClock();
        outcome = again;
        return;
      }
      // A peer that settled a leftover during the re-check restarted (or removed) the clock after this launch decided: it is read again.
      if (Number(quietly(() => storage.getItem(key))) !== since) {
        outcome = 'too-young';
        return;
      }
      const factory = deps.indexedDB();
      if (factory === undefined || typeof factory.deleteDatabase !== 'function') {
        outcome = 'unsupported';
        return;
      }
      await deps.closeStores(); // our own connections would block our own delete
      for (const name of names) {
        const result = await deleteDatabase(factory, name, deps);
        if (result !== 'ok') {
          resetClock();
          // a delete that never answered is as queued as a blocked one
          outcome = result === 'blocked' || result === 'timeout' ? 'blocked' : 'failed';
          return;
        }
      }
      // What the legacy journal namespace still holds is moot now: tombstones for a database that is gone, and expired puts.
      if (deps.journalNamespace !== undefined) {
        const ns = deps.journalNamespace;
        quietly(() => {
          // A put an older tab journaled while the delete ran is LIVE and the journal is its only copy: it stays for the next launch.
          for (const stale of keysWith(storage, [`${ns}:p:`, `${ns}:t:`])) {
            const live =
              stale.startsWith(`${ns}:p:`) &&
              livePut(storage, stale, Date.now(), deps.journalTtlMs);
            if (!live) storage.removeItem(stale);
          }
        });
      }
      resetClock();
      outcome = 'deleted';
    })
    .catch(() => false);
  // A throw inside the locked section is a failure (told to `onError`), not a busy lock: the lock was ours.
  if (!ran && entered) return 'failed';
  return ran ? outcome : 'lock-busy';
}
