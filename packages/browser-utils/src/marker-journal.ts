import type { AsyncBlobStore, BlobLoad } from './idb';

// A SYNCHRONOUS journal in front of the report-marker IndexedDB store (round 16, R1/R2). A marker is written when the report is taken and
// retired once its upload settles, both through IndexedDB, which commits ASYNCHRONOUSLY: an error thrown in the same task as
// `location.reload()` (or a navigation) issued its marker put a few milliseconds before `pagehide`, and the transaction never committed,
// so the next page had nothing to recover. Measured: on Chromium no report at all. A retire that never committed left a marker for an
// incident already uploaded, so the next page uploaded it again.
//
// localStorage writes are synchronous: each put is ALSO written there (`<namespace>:p:<key>`), and each remove leaves a tombstone
// (`<namespace>:t:<key>`), at the moment of the call. Each is cleared once IndexedDB commits the same change. Loading overlays the
// journal on what IndexedDB holds: a pending put wins, a tombstone hides the key (and its delete is issued again).
//
// Best effort, never in the way: a storage that is absent (a worker), blocked (a sandboxed frame) or full costs the journal, never the
// write; an entry over `maxEntryChars`, or bytes that are not UTF-8 text, are not journaled. A marker is JSON text.
//
// Self-healing (round 17). The page's localStorage is the HOST's (about 5 MB per origin): the pending puts of a namespace (every
// instance of the app token, each under its own key prefix) never hold more than `maxTotalChars`, a put that would pass it is not
// journaled; its tombstones never hold more than `maxTombstoneChars`, their OWN share (round 20: counted against the puts' total, the
// tombstones of an IndexedDB whose deletes always fail filled it and every put was refused). Each entry is stamped with the time it was
// written (`<ms>|<text>`, a tombstone `<ms>`); a PUT older than `ttlMs`, of any instance (a sibling whose IndexedDB never opened again, a
// tab of an app token that is gone), is swept when a store is created, and so is what is still over either share, oldest first; a put
// expires the stale ones too, and never counts them (round 18). A tombstone never expires by age (round 19): it goes once its delete is
// confirmed, or once a COMPLETE load shows its key absent from IndexedDB (round 20); past its share the oldest go, told once. An entry
// without a stamp (the round-16 format) counts as stale. localStorage expires nothing by itself: an origin the app never runs on again
// keeps its entries.
//
// Replaying the journal does not depend on IndexedDB (round 18): the journal is read first, and IndexedDB is waited for at most
// `loadTimeoutMs`, one deadline for the loads that run together. A load that fails, or that does not answer in time, is told (the silence
// once per store), and the journal alone is loaded, AS A PARTIAL LOAD (round 19): `loadAllStatus` says so, and, when IndexedDB was only
// silent, when it has answered. Recovery acts on a partial load only where it cannot upload an incident twice (`coexistence.ts`).

/** The part of the Web Storage API the journal uses. */
export interface JournalStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The longest entry journaled by default, in UTF-16 units. */
export const JOURNAL_MAX_ENTRY_CHARS = 128 * 1024;
/** The most the pending PUTS of one namespace hold by default (keys and values, UTF-16 units). */
export const JOURNAL_MAX_TOTAL_CHARS = 256 * 1024;
/**
 * The most the TOMBSTONES of one namespace hold by default (keys and values, UTF-16 units), on top of the puts' share: with them, a few
 * hundred KiB of the host's ~5 MB. A tombstone is ~90 characters (the namespace, the instance and the report id, and its stamp), so about
 * 1,500 retires whose delete IndexedDB never confirmed.
 */
export const JOURNAL_MAX_TOMBSTONE_CHARS = 128 * 1024;
/** How long an entry is kept by default: a marker is recovered at the next launch, and one a week old is stale. */
export const JOURNAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a load waits for IndexedDB by default before the journal is replayed alone. */
export const JOURNAL_LOAD_TIMEOUT_MS = 2000;

export interface JournalOptions {
  /** The synchronous storage (the page's localStorage); `undefined` journals nothing (the store itself is returned). */
  storage: JournalStorage | undefined;
  /** Prefixes every journal key: the marker database's name (one per app token). */
  namespace: string;
  /** The longest entry journaled, in UTF-16 units. Default {@link JOURNAL_MAX_ENTRY_CHARS}. */
  maxEntryChars?: number;
  /** The most the namespace's pending puts hold, keys and values, in UTF-16 units. Default {@link JOURNAL_MAX_TOTAL_CHARS}. */
  maxTotalChars?: number;
  /** The most the namespace's tombstones hold, keys and values, in UTF-16 units. Default {@link JOURNAL_MAX_TOMBSTONE_CHARS}. */
  maxTombstoneChars?: number;
  /** How long an entry is kept. Default {@link JOURNAL_TTL_MS}. */
  ttlMs?: number;
  /** The clock entries are stamped with. Default `Date.now`. */
  now?: () => number;
  /** How long a load waits for IndexedDB before the journal is replayed alone. Default {@link JOURNAL_LOAD_TIMEOUT_MS}. */
  loadTimeoutMs?: number;
  /** The timer the load's wait is bounded with. Default the global `setTimeout` / `clearTimeout`. */
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /**
   * Where a re-issued delete that failed, a load of IndexedDB that failed, and (ONCE per store) a journal that is full and an
   * IndexedDB that did not answer a load in time are told.
   */
  onError?: (error: unknown) => void;
}

/**
 * The page's localStorage; `undefined` where there is none (a worker) or reading it throws (a sandboxed frame, storage blocked). A blocked
 * one is told to `onError` (round 17): the markers then go unjournaled, which the application should know.
 */
export function pageLocalStorage(
  scope: { localStorage?: JournalStorage } = globalThis as { localStorage?: JournalStorage },
  onError?: (error: unknown) => void,
): JournalStorage | undefined {
  try {
    return scope.localStorage ?? undefined;
  } catch (error) {
    onError?.(
      new Error(
        `localStorage is blocked (${error instanceof Error ? error.message : String(error)}): report markers are not journaled`,
      ),
    );
    return undefined;
  }
}

const quietly = <T>(run: () => T): T | undefined => {
  try {
    return run();
  } catch {
    return undefined;
  }
};

/** A journal value's stamp (ms) and its text: `<ms>|<text>` for a put, `<ms>` (no text) for a tombstone; no stamp for what is neither. */
function parseEntry(value: string): { at: number | undefined; text: string | undefined } {
  const bar = value.indexOf('|');
  const stamp = bar < 0 ? value : value.slice(0, bar);
  const at = /^\d{1,15}$/.test(stamp) ? Number(stamp) : undefined;
  return { at, text: bar < 0 ? undefined : value.slice(bar + 1) };
}

/** `blob` with every put journaled and every remove tombstoned synchronously in `storage`; see the module comment. */
export function createJournaledBlobStore(
  blob: AsyncBlobStore,
  options: JournalOptions,
): AsyncBlobStore {
  const {
    storage,
    namespace,
    maxEntryChars = JOURNAL_MAX_ENTRY_CHARS,
    maxTotalChars = JOURNAL_MAX_TOTAL_CHARS,
    maxTombstoneChars = JOURNAL_MAX_TOMBSTONE_CHARS,
    ttlMs = JOURNAL_TTL_MS,
    now = Date.now,
    loadTimeoutMs = JOURNAL_LOAD_TIMEOUT_MS,
    setTimer = (run, ms) => globalThis.setTimeout(run, ms),
    clearTimer = (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    onError = () => {},
  } = options;
  if (storage === undefined) return blob;
  const putPrefix = `${namespace}:p:`;
  const tombPrefix = `${namespace}:t:`;
  const putKey = (key: string): string => `${putPrefix}${key}`;
  const tombKey = (key: string): string => `${tombPrefix}${key}`;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  /** Removes `key` when it still holds `value` (a later write of the same key owns it otherwise). */
  const clearIf = (key: string, value: string): void => {
    quietly(() => {
      if (storage.getItem(key) === value) storage.removeItem(key);
    });
  };
  /** Every journal key of this namespace and its value (an unreadable storage: none). */
  const journal = (): Array<[key: string, value: string]> =>
    quietly(() => {
      const out: Array<[string, string]> = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key === null || !(key.startsWith(putPrefix) || key.startsWith(tombPrefix))) continue;
        const value = storage.getItem(key);
        if (value !== null) out.push([key, value]);
      }
      return out;
    }) ?? [];
  let toldFull = false;
  /** Told ONCE per store: the journal could not take an entry (the page's storage is full, or the journal's share of it is). */
  const full = (why: string): void => {
    if (toldFull) return;
    toldFull = true;
    onError(
      new Error(
        `Report marker journal: ${why}; a marker written just before the page leaves may be lost`,
      ),
    );
  };

  /**
   * Whether an entry goes regardless of the budget: a PUT that has outlived the TTL, or anything without a stamp (not one this journal
   * wrote). Never a stamped tombstone (round 19, finding 5): it hides a marker IndexedDB may still hold, and expiring it let the next
   * launch recover that marker and upload its incident again. A tombstone goes once ITS delete is confirmed.
   */
  const expired = (key: string, value: string): boolean => {
    const { at } = parseEntry(value);
    return at === undefined || (key.startsWith(putPrefix) && at < now() - ttlMs);
  };
  /**
   * The entries of one kind (`prefix`: puts or tombstones) besides `target`, each with its stamp and size, in characters; the expired
   * entries (of either kind) are removed on the way, never listed.
   */
  const othersOfKind = (
    prefix: string,
    target: string,
  ): Array<{ key: string; at: number; size: number }> => {
    const out: Array<{ key: string; at: number; size: number }> = [];
    for (const [key, value] of journal()) {
      if (expired(key, value)) storage.removeItem(key);
      else if (key !== target && key.startsWith(prefix))
        out.push({ key, at: parseEntry(value).at as number, size: key.length + value.length });
    }
    return out;
  };
  const sizeOf = (entries: Array<{ size: number }>): number => {
    let total = 0;
    for (const entry of entries) total += entry.size;
    return total;
  };
  /** Removes the OLDEST of `entries` until they hold at most `budget`; whether any went. */
  const dropOldest = (
    entries: Array<{ key: string; at: number; size: number }>,
    budget: number,
  ): boolean => {
    let total = sizeOf(entries);
    let dropped = false;
    for (const entry of [...entries].sort((a, b) => a.at - b.at)) {
      if (total <= budget) break;
      storage.removeItem(entry.key);
      total -= entry.size;
      dropped = true;
    }
    return dropped;
  };
  let toldDropped = false;
  /** Told ONCE per store: tombstones were dropped to make room (each may let a marker its delete never reached be recovered again). */
  const droppedTombstones = (): void => {
    if (toldDropped) return;
    toldDropped = true;
    onError(
      new Error(
        `Report marker journal: its tombstones passed their share of localStorage (${maxTombstoneChars} characters), the oldest are dropped; a marker whose delete never committed may be recovered again`,
      ),
    );
  };
  let toldSilent = false;

  // The sweep: the expired entries of every instance, then the oldest puts while the puts are over their share, and the oldest
  // tombstones while the tombstones are over theirs (round 20). Each kind has its own share: a tombstone never costs a put (with
  // IndexedDB failing every delete, the tombstones that never expire once filled the namespace's single total and every put was refused),
  // nor a put a tombstone.
  quietly(() => {
    dropOldest(othersOfKind(putPrefix, ''), maxTotalChars);
    dropOldest(othersOfKind(tombPrefix, ''), maxTombstoneChars);
  });

  /**
   * The journal overlaid on what IndexedDB answered: a pending put wins, a tombstone hides its key (and its delete is issued again).
   * When the answer is `complete`, a tombstone whose key IndexedDB does not hold has nothing left to hide, and is cleared (round 20),
   * unless the journal holds a put of that key too: the tombstone is what hides it.
   */
  const replay = (
    listed: Array<[key: string, value: string]>,
    entries: Array<[string, Uint8Array]>,
    complete: boolean,
  ): Array<[string, Uint8Array]> => {
    const held = new Map(entries);
    const merged = new Map(entries);
    for (const [key, value] of listed) {
      if (!key.startsWith(putPrefix)) continue;
      const id = key.slice(putPrefix.length);
      const { at, text } = parseEntry(value);
      if (at === undefined || text === undefined) continue; // not a put this journal wrote
      const stored = held.get(id);
      if (stored !== undefined && quietly(() => decoder.decode(stored)) === text) {
        clearIf(key, value); // IndexedDB has it: the page left after the commit, before the clear
      } else {
        merged.set(id, new TextEncoder().encode(text));
      }
    }
    const puts = new Set(listed.map(([key]) => key));
    for (const [key, value] of listed) {
      if (!key.startsWith(tombPrefix)) continue;
      const id = key.slice(tombPrefix.length);
      merged.delete(id);
      if (complete && !held.has(id) && !puts.has(putKey(id))) clearIf(key, value);
      else blob.remove(id).then(() => clearIf(key, value), onError);
    }
    return [...merged.entries()];
  };

  // ONE deadline for the loads of this store (round 19): the loads that run together share one timer, and once it has fired a load
  // started while IndexedDB is still silent does not wait again (each dead sibling's hydration used to wait its own 2 s after the
  // discovery had already waited 2 s).
  /** The deadline the loads now in flight race, and how many race it. */
  let wait: { passed: Promise<'silent'>; handle: unknown; racing: number } | undefined;
  /** IndexedDB is past a deadline and has not answered yet: settles once it has (the `late` of every load in the meantime). */
  let silent: Promise<void> | undefined;

  const loadAllStatus = async (): Promise<BlobLoad> => {
    // The journal FIRST (round 18): it is what the page could not commit, and it is replayed whatever IndexedDB does. An entry the page
    // writes while IndexedDB is awaited is the live store's own (it tracks what it wrote), never replayed.
    const listed = journal();
    if (silent !== undefined)
      return { entries: replay(listed, [], false), complete: false, late: silent };
    if (wait === undefined) {
      let handle: unknown;
      const passed = new Promise<'silent'>((resolve) => {
        handle = setTimer(() => resolve('silent'), loadTimeoutMs);
      });
      wait = { passed, handle, racing: 0 };
    }
    const deadline = wait;
    deadline.racing += 1;
    const loading = blob.loadAll();
    try {
      const answer = await Promise.race([loading, deadline.passed]);
      if (answer !== 'silent') return { entries: replay(listed, answer, true), complete: true };
      // An IndexedDB that never answers (an open that hangs) held this load, the marker store's `whenReady` and a dead sibling's
      // recovery forever. The load is PARTIAL, and says so: recovery must not act as if the journal were all there is. When IndexedDB
      // answers at last, `late` settles, and a new load reads it in full.
      if (silent === undefined) {
        const answered: Promise<void> = loading.then(
          () => {},
          () => {},
        );
        silent = answered.then(() => {
          silent = undefined;
        });
      }
      if (!toldSilent) {
        toldSilent = true;
        onError(
          new Error(
            `Report marker journal: IndexedDB did not answer within ${loadTimeoutMs} ms; the journal alone is replayed, and what IndexedDB holds is recovered once it answers`,
          ),
        );
      }
      return { entries: replay(listed, [], false), complete: false, late: silent };
    } catch (error) {
      onError(error); // the journal is still replayed: what it holds is what the page could not commit
      return { entries: replay(listed, [], false), complete: false };
    } finally {
      deadline.racing -= 1;
      if (deadline.racing === 0) {
        clearTimer(deadline.handle);
        wait = undefined; // it was this one: a new deadline is armed only once none is
      }
    }
  };

  return {
    loadAllStatus,
    loadAll: () => loadAllStatus().then((load) => load.entries),
    put(key, bytes) {
      const text = quietly(() => decoder.decode(bytes));
      const entry = text === undefined ? undefined : `${now()}|${text}`;
      const journaled =
        quietly(() => {
          storage.removeItem(tombKey(key));
          const target = putKey(key);
          if (entry === undefined || (text as string).length > maxEntryChars) {
            storage.removeItem(target); // an older entry must not stand in for this value
            return false;
          }
          // What has outlived the TTL since the store was created (a sibling's, a gone tab's) expires HERE too, and is not counted
          // (round 18: the TTL held only at creation, so on a long-lived page it kept a stale entry against the budget). Only the puts
          // count (round 20): the tombstones have their own share.
          if (
            sizeOf(othersOfKind(putPrefix, target)) + target.length + entry.length >
            maxTotalChars
          ) {
            storage.removeItem(target);
            full(`its share of localStorage (${maxTotalChars} characters) is used up`);
            return false;
          }
          try {
            storage.setItem(target, entry);
          } catch (error) {
            storage.removeItem(target); // the older entry must not stand in for this value
            full(
              `localStorage refused the entry (${error instanceof Error ? error.message : String(error)})`,
            );
            return false;
          }
          return true;
        }) === true;
      const written = blob.put(key, bytes);
      written.then(
        () => {
          if (journaled) clearIf(putKey(key), entry as string);
        },
        () => {}, // the caller has `written`; the entry stays, so the marker still survives the page
      );
      return written;
    },
    remove(key) {
      const tombstone = String(now());
      quietly(() => {
        storage.removeItem(putKey(key));
        // A tombstone no longer expires by age (round 19): the tombstones' own share bounds them (round 20). The OLDEST make room for
        // this one (the newest hides the marker most likely still to be recovered); one too long for the share on its own is not written.
        const target = tombKey(key);
        const size = target.length + tombstone.length;
        if (size > maxTombstoneChars) {
          full(
            `its tombstones’ share of localStorage (${maxTombstoneChars} characters) is used up`,
          );
          return;
        }
        if (dropOldest(othersOfKind(tombPrefix, target), maxTombstoneChars - size))
          droppedTombstones();
        try {
          storage.setItem(target, tombstone);
        } catch (error) {
          // The pending put is already gone (above); an older tombstone of the key still hides it, which is what a remove means.
          full(
            `localStorage refused a tombstone (${error instanceof Error ? error.message : String(error)})`,
          );
        }
      });
      const removed = blob.remove(key);
      removed.then(
        () => clearIf(tombKey(key), tombstone),
        () => {},
      );
      return removed;
    },
    close() {
      blob.close?.();
    },
  };
}
