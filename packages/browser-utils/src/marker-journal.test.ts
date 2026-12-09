import { describe, expect, it, vi } from 'vitest';
import type { AsyncBlobStore } from './idb';
import { createPersistentReportMarkerStore } from './idb-report-marker-store';
import {
  createJournaledBlobStore,
  JOURNAL_LOAD_TIMEOUT_MS,
  JOURNAL_MAX_ENTRY_CHARS,
  JOURNAL_MAX_TOMBSTONE_CHARS,
  JOURNAL_MAX_TOTAL_CHARS,
  JOURNAL_TTL_MS,
  type JournalOptions,
  type JournalStorage,
  pageLocalStorage,
} from './marker-journal';

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** A Storage over a Map, in insertion order, like localStorage; `quota` (characters, keys and values) makes setItem throw past it. */
function memoryStorage(quota = Number.POSITIVE_INFINITY): JournalStorage & {
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const used = (): number => [...map].reduce((sum, [k, v]) => sum + k.length + v.length, 0);
  return {
    map,
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      const before = map.get(key);
      const grown = used() - (before === undefined ? 0 : key.length + before.length);
      if (grown + key.length + String(value).length > quota) {
        throw new Error('QuotaExceededError');
      }
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

/** An AsyncBlobStore whose writes settle only when released: a write the page left before its commit is one never released. */
function heldBlob(initial: Array<[string, string]> = []) {
  const map = new Map(initial.map(([k, v]) => [k, enc(v)] as [string, Uint8Array]));
  const pending: Array<{ apply: () => void; resolve: () => void; reject: (e: unknown) => void }> =
    [];
  const write = (apply: () => void): Promise<void> =>
    new Promise<void>((resolve, reject) => pending.push({ apply, resolve, reject }));
  const blob: AsyncBlobStore = {
    loadAll: () => Promise.resolve([...map.entries()]),
    put: (id, bytes) => write(() => map.set(id, bytes)),
    remove: (id) => write(() => map.delete(id)),
    close: vi.fn(),
  };
  /** Commit every write issued so far, in order. */
  const commit = async (): Promise<void> => {
    for (const w of pending.splice(0)) {
      w.apply();
      w.resolve();
    }
    await new Promise((r) => setTimeout(r, 0));
  };
  /** Fail every write issued so far. */
  const fail = async (error: unknown): Promise<void> => {
    for (const w of pending.splice(0)) w.reject(error);
    await new Promise((r) => setTimeout(r, 0));
  };
  return { blob, map, commit, fail, pending };
}

const NS = 'bugsee-markers-x';
const T = 1_700_000_000_000; // the fixed clock of these tests (an epoch time: a stamp is never negative)
const at = (text: string, ms = T): string => `${ms}|${text}`;
const journaled = (
  blob: AsyncBlobStore,
  storage: JournalStorage | undefined,
  more: Partial<JournalOptions> = {},
): AsyncBlobStore =>
  createJournaledBlobStore(blob, { storage, namespace: NS, now: () => T, ...more });
const loaded = async (store: AsyncBlobStore): Promise<Record<string, string>> =>
  Object.fromEntries((await store.loadAll()).map(([k, v]) => [k, dec(v)]));

/**
 * `pending`'s value once it has settled within a few microtask turns; THROWS while it is still pending. A load the code under test fails
 * to bound (a missing race against the deadline) then fails the test at once, instead of hanging it until the runner's timeout (round 19:
 * that mutant took 151 s to be caught). Microtasks only, so it works under fake timers too.
 */
async function settled<T>(pending: Promise<T>): Promise<T> {
  let outcome: { value: T } | { error: unknown } | undefined;
  pending.then(
    (value) => {
      outcome = { value };
    },
    (error: unknown) => {
      outcome = { error };
    },
  );
  for (let turn = 0; turn < 50 && outcome === undefined; turn += 1) await Promise.resolve();
  if (outcome === undefined) throw new Error('still pending');
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
/** Whether `pending` has settled within a few microtask turns. */
const isSettled = (pending: Promise<unknown>): Promise<boolean> =>
  settled(pending).then(
    () => true,
    (error: unknown) => (error as Error).message !== 'still pending',
  );

describe('createJournaledBlobStore', () => {
  it('a put is journaled synchronously, stamped: a page left before the IndexedDB commit still loads it', async () => {
    const storage = memoryStorage();
    const first = heldBlob();
    const store = journaled(first.blob, storage);
    void store.put('i/r1', enc('{"a":1}'));
    expect(storage.map.get(`${NS}:p:i/r1`)).toBe(at('{"a":1}'));
    // never committed: the page is gone. The next page's store reads the same IndexedDB + storage.
    expect(await loaded(journaled(first.blob, storage))).toEqual({ 'i/r1': '{"a":1}' });
  });

  it('the journal entry is cleared once IndexedDB commits the same value', async () => {
    const storage = memoryStorage();
    const { blob, commit } = heldBlob();
    const store = journaled(blob, storage);
    const written = store.put('i/r1', enc('{"a":1}'));
    await commit();
    await written;
    expect(storage.map.size).toBe(0);
    expect(await loaded(store)).toEqual({ 'i/r1': '{"a":1}' });
  });

  it('a rewrite issued before the first commit keeps its own journal entry when the first commits', async () => {
    const storage = memoryStorage();
    const { blob, pending } = heldBlob();
    let clock = T;
    const store = journaled(blob, storage, { now: () => clock });
    void store.put('i/r1', enc('{"v":1}'));
    clock += 1;
    void store.put('i/r1', enc('{"v":2}'));
    const [firstWrite] = pending.splice(0, 1);
    firstWrite?.apply();
    firstWrite?.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(storage.map.get(`${NS}:p:i/r1`)).toBe(at('{"v":2}', T + 1));
    // the second never commits: the journal still serves the rewrite over the first value
    expect(await loaded(journaled(blob, storage))).toEqual({ 'i/r1': '{"v":2}' });
  });

  it('a remove is tombstoned synchronously, stamped: a page left before the delete commits never loads the marker again', async () => {
    const storage = memoryStorage();
    const { blob } = heldBlob([['i/r1', '{"a":1}']]);
    void journaled(blob, storage).remove('i/r1');
    expect(storage.map.get(`${NS}:t:i/r1`)).toBe(String(T));
    expect(await loaded(journaled(blob, storage))).toEqual({});
  });

  it('the tombstone of a remove is cleared once ITS delete commits', async () => {
    const storage = memoryStorage();
    const held = heldBlob([['i/r1', '{"a":1}']]);
    const removed = journaled(held.blob, storage).remove('i/r1');
    expect(storage.map.has(`${NS}:t:i/r1`)).toBe(true);
    await held.commit();
    await removed;
    expect(storage.map.size).toBe(0);
  });

  it('a remove drops a pending journal entry; a put drops a tombstone', async () => {
    const storage = memoryStorage();
    const { blob } = heldBlob();
    const store = journaled(blob, storage);
    void store.put('i/r1', enc('{"a":1}'));
    void store.remove('i/r1');
    expect([...storage.map.keys()]).toEqual([`${NS}:t:i/r1`]);
    void store.put('i/r1', enc('{"a":2}'));
    expect([...storage.map.keys()]).toEqual([`${NS}:p:i/r1`]);
    expect(await loaded(store)).toEqual({ 'i/r1': '{"a":2}' });
  });

  it('loading re-issues the delete a page left uncommitted, and clears the tombstone once it commits', async () => {
    const storage = memoryStorage();
    const held = heldBlob([['i/r1', '{"a":1}']]);
    void journaled(held.blob, storage).remove('i/r1');
    held.pending.splice(0); // the page left: this delete never runs
    expect(await loaded(journaled(held.blob, storage))).toEqual({});
    expect(held.pending).toHaveLength(1); // the delete, re-issued
    await held.commit();
    expect(held.map.has('i/r1')).toBe(false);
    expect(storage.map.size).toBe(0);
  });

  // Round 20, item 6: a tombstone expires once a COMPLETE load shows its key absent from IndexedDB: there is nothing left for it to hide.
  // Without this, a delete that IndexedDB refused for a key it never held (its put failed too) kept the tombstone for good.
  it('a COMPLETE load that shows a tombstone’s key absent from IndexedDB clears it, without issuing its delete again', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:t:i/gone`, String(T - 5));
    storage.setItem(`${NS}:t:i/held`, String(T - 5));
    const held = heldBlob([['i/held', '{}']]);
    expect(await loaded(journaled(held.blob, storage))).toEqual({});
    expect([...storage.map.keys()]).toEqual([`${NS}:t:i/held`]); // still in IndexedDB: kept until its delete commits
    expect(held.pending).toHaveLength(1); // only i/held's delete is issued again
    await held.commit();
    expect(storage.map.size).toBe(0);
  });

  it('a tombstone whose key the journal also holds a put for is never cleared by a load (it is what hides that put)', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/both`, at('{"b":1}'));
    storage.setItem(`${NS}:t:i/both`, String(T));
    const held = heldBlob();
    expect(await loaded(journaled(held.blob, storage))).toEqual({});
    expect(storage.map.get(`${NS}:t:i/both`)).toBe(String(T));
    expect(await loaded(journaled(held.blob, storage))).toEqual({}); // and so the put stays hidden
  });

  it('a tombstone replaced by a put before its delete commits is left to the put', async () => {
    const storage = memoryStorage();
    const { blob, pending } = heldBlob([['i/r1', '{"a":1}']]);
    const store = journaled(blob, storage);
    void store.remove('i/r1');
    void store.put('i/r1', enc('{"a":2}'));
    const [del] = pending.splice(0, 1);
    del?.apply();
    del?.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect([...storage.map.keys()]).toEqual([`${NS}:p:i/r1`]);
  });

  it('loading clears a journal entry IndexedDB already holds, and keeps one it does not; other namespaces untouched', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/same`, at('{"s":1}'));
    storage.setItem(`${NS}:p:i/newer`, at('{"n":2}'));
    storage.setItem('unrelated', 'x');
    storage.setItem(`${NS}-other:p:i/z`, '{}');
    const { blob } = heldBlob([
      ['i/same', '{"s":1}'],
      ['i/newer', '{"n":1}'],
    ]);
    expect(await loaded(journaled(blob, storage))).toEqual({
      'i/same': '{"s":1}',
      'i/newer': '{"n":2}',
    });
    expect([...storage.map.keys()].sort()).toEqual(
      [`${NS}-other:p:i/z`, `${NS}:p:i/newer`, 'unrelated'].sort(),
    );
  });

  it('an entry over the size bound is not journaled (and an older entry of it is dropped); IndexedDB still gets it', async () => {
    const storage = memoryStorage();
    const { blob, pending } = heldBlob();
    const store = journaled(blob, storage, { maxEntryChars: 8 });
    void store.put('i/r1', enc('12345678'));
    expect(storage.map.get(`${NS}:p:i/r1`)).toBe(at('12345678'));
    void store.put('i/r1', enc('123456789'));
    expect(storage.map.size).toBe(0);
    expect(pending).toHaveLength(2);
  });

  it(`the default size bound is ${JOURNAL_MAX_ENTRY_CHARS} characters`, () => {
    const storage = memoryStorage();
    const store = journaled(heldBlob().blob, storage, {
      maxTotalChars: 4 * JOURNAL_MAX_ENTRY_CHARS,
    });
    void store.put('i/a', enc('x'.repeat(JOURNAL_MAX_ENTRY_CHARS)));
    void store.put('i/b', enc('x'.repeat(JOURNAL_MAX_ENTRY_CHARS + 1)));
    expect([...storage.map.keys()]).toEqual([`${NS}:p:i/a`]);
  });

  it('bytes that are not UTF-8 text are not journaled', async () => {
    const storage = memoryStorage();
    const { blob, pending } = heldBlob();
    void journaled(blob, storage).put('i/r1', new Uint8Array([0xff, 0xfe]));
    expect(storage.map.size).toBe(0);
    expect(pending).toHaveLength(1);
  });

  it('a storage that throws on every call costs the journal, never the write', async () => {
    const onError = vi.fn();
    const throwing: JournalStorage = {
      length: 1,
      key: () => {
        throw new Error('denied');
      },
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    const held = heldBlob([['i/old', '{}']]);
    const store = journaled(held.blob, throwing, { onError });
    const written = store.put('i/r1', enc('{"a":1}'));
    const removed = store.remove('i/old');
    await held.commit();
    await expect(written).resolves.toBeUndefined();
    await expect(removed).resolves.toBeUndefined();
    expect(await loaded(store)).toEqual({ 'i/r1': '{"a":1}' });
  });

  it('a failed IndexedDB write rejects as before and keeps its journal entry', async () => {
    const storage = memoryStorage();
    const held = heldBlob();
    const store = journaled(held.blob, storage);
    const written = store.put('i/r1', enc('{"a":1}'));
    const removed = store.remove('i/r2');
    await held.fail(new Error('quota'));
    await expect(written).rejects.toThrow('quota');
    await expect(removed).rejects.toThrow('quota');
    expect(storage.map.get(`${NS}:t:i/r2`)).toBe(String(T));
    expect(storage.map.get(`${NS}:p:i/r1`)).toBe(at('{"a":1}'));
  });

  it('a re-issued delete that fails is told; the tombstone stays', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:t:i/r1`, String(T));
    const onError = vi.fn();
    const held = heldBlob([['i/r1', '{}']]);
    expect(await loaded(journaled(held.blob, storage, { onError }))).toEqual({});
    await held.fail(new Error('blocked'));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'blocked' }));
    expect(storage.map.get(`${NS}:t:i/r1`)).toBe(String(T));
  });

  it('a re-issued delete that fails with no onError given is swallowed', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:t:i/r1`, String(T));
    const held = heldBlob([['i/r1', '{}']]);
    const store = createJournaledBlobStore(held.blob, { storage, namespace: NS, now: () => T });
    expect(await loaded(store)).toEqual({});
    await held.fail(new Error('blocked')); // an unhandled rejection would fail the run
    expect(storage.map.get(`${NS}:t:i/r1`)).toBe(String(T));
  });

  it('an entry gone between listing and reading (another tab cleared it) is skipped', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/gone`, at('{"g":1}'));
    const vanishing: JournalStorage = {
      ...storage,
      length: 1,
      key: storage.key,
      getItem: () => null,
    };
    const { blob } = heldBlob([['i/kept', '{}']]);
    expect(await loaded(journaled(blob, vanishing))).toEqual({ 'i/kept': '{}' });
  });

  it('closes the store it wraps (and a store without close is fine)', () => {
    const held = heldBlob();
    journaled(held.blob, memoryStorage()).close?.();
    expect(held.blob.close).toHaveBeenCalledTimes(1);
    const bare: AsyncBlobStore = {
      loadAll: () => Promise.resolve([]),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    expect(() => journaled(bare, memoryStorage()).close?.()).not.toThrow();
  });

  it('no storage: the store itself', () => {
    const held = heldBlob();
    expect(journaled(held.blob, undefined)).toBe(held.blob);
  });

  it('the default clock stamps the entries', () => {
    const storage = memoryStorage();
    const before = Date.now();
    const store = createJournaledBlobStore(heldBlob().blob, { storage, namespace: NS });
    void store.put('i/r1', enc('{}'));
    const stamp = Number(storage.map.get(`${NS}:p:i/r1`)?.split('|')[0]);
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(Date.now());
  });
});

// Round 17: the journal heals itself and never starves the host page.
describe('createJournaledBlobStore — self-healing', () => {
  it(`sweeps, when created, every PUT older than the TTL (default ${JOURNAL_TTL_MS} ms), of ANY instance; a fresh one stays`, () => {
    const storage = memoryStorage();
    const old = T - JOURNAL_TTL_MS - 1;
    storage.setItem(`${NS}:p:dead/r1`, at('{}', old)); // a sibling that never came back
    storage.setItem(`${NS}:p:i/edge`, at('{}', T - JOURNAL_TTL_MS)); // exactly the TTL: kept
    storage.setItem(`${NS}:p:i/fresh`, at('{}'));
    storage.setItem(`${NS}-other:p:x`, at('{}', 0)); // another namespace: not this journal's
    storage.setItem('host', 'page data');
    journaled(heldBlob().blob, storage);
    expect([...storage.map.keys()].sort()).toEqual(
      [`${NS}:p:i/edge`, `${NS}:p:i/fresh`, `${NS}-other:p:x`, 'host'].sort(),
    );
  });

  // Round 19, finding 5: a tombstone hides a marker IndexedDB may still hold (its delete never committed). Expired after the TTL, it let
  // the next launch recover that marker and upload the incident again (+8 days: 2 uploads, in every engine). A tombstone goes only once
  // ITS delete is confirmed (`remove`, or the delete a load issues again), however old it is.
  it('never sweeps a tombstone by age: its IndexedDB copy may still be recovered', async () => {
    const storage = memoryStorage();
    const ancient = T - 10 * JOURNAL_TTL_MS;
    storage.setItem(`${NS}:t:dead/r2`, String(ancient));
    const held = heldBlob([['dead/r2', '{}']]);
    const store = journaled(held.blob, storage);
    expect(storage.map.get(`${NS}:t:dead/r2`)).toBe(String(ancient));
    expect(await loaded(store)).toEqual({}); // still hidden
    expect(storage.map.has(`${NS}:t:dead/r2`)).toBe(true); // until the delete the load issued again commits
    await held.commit();
    expect(held.map.has('dead/r2')).toBe(false);
    expect(storage.map.has(`${NS}:t:dead/r2`)).toBe(false);
  });

  // Round 20, item 6: with tombstones that never expire counted against the namespace's total, an IndexedDB whose deletes always fail
  // left one per report, and after ~2,900 reports every PUT was refused: the journal, then the only marker persistence, stopped. Puts and
  // tombstones now have a share EACH (`maxTotalChars`, `maxTombstoneChars`), and neither is ever dropped to make room for the other.
  it('the sweep bounds puts and tombstones each by its own share, oldest first: neither is dropped for the other', () => {
    const storage = memoryStorage();
    const put = (n: number): [string, string] => [`${NS}:p:i/${n}`, at('x'.repeat(30), T - 50 + n)];
    const tomb = (n: number): [string, string] => [`${NS}:t:i/t${n}`, String(T - 100 + n)];
    // Not in age order: the sweep sorts by the stamp.
    for (const entry of [put(1), tomb(2), put(3), tomb(1), put(2), tomb(3)])
      storage.setItem(...entry);
    const size = ([k, v]: [string, string]): number => k.length + v.length;
    journaled(heldBlob().blob, storage, {
      maxTotalChars: size(put(2)) + size(put(3)), // two puts
      maxTombstoneChars: size(tomb(3)), // one tombstone
    });
    expect([...storage.map.keys()].sort()).toEqual([put(2)[0], put(3)[0], tomb(3)[0]].sort());
  });

  it('within its shares the sweep drops nothing: the tombstones do not count against the puts, nor the puts against them', () => {
    const storage = memoryStorage();
    const put: [string, string] = [`${NS}:p:i/1`, at('x'.repeat(30), T - 50)];
    const tomb: [string, string] = [`${NS}:t:i/t1`, String(T - 100)];
    for (const entry of [put, tomb]) storage.setItem(...entry);
    journaled(heldBlob().blob, storage, {
      maxTotalChars: put[0].length + put[1].length,
      maxTombstoneChars: tomb[0].length + tomb[1].length,
    });
    expect([...storage.map.keys()]).toEqual([put[0], tomb[0]]);
  });

  it('a tombstone that would pass the tombstones’ share drops the OLDEST tombstones until it fits, never a put; told once', () => {
    const storage = memoryStorage();
    const onError = vi.fn();
    const held = heldBlob();
    let clock = T;
    const tombSize = `${NS}:t:i/aa`.length + String(T).length; // 36
    const store = journaled(held.blob, storage, {
      maxTombstoneChars: 2 * tombSize + 1,
      maxTotalChars: 60,
      onError,
      now: () => clock,
    });
    void store.put('i/p', enc('x'.repeat(10))); // 46 characters: counted against the tombstones, the first two would not fit
    void store.remove('i/bb');
    clock += 1;
    void store.remove('i/aa'); // both fit; `bb` is the older, though it sorts after `aa`
    clock += 1;
    void store.remove('i/cc'); // `bb` goes
    expect([...storage.map.keys()].sort()).toEqual(
      [`${NS}:p:i/p`, `${NS}:t:i/aa`, `${NS}:t:i/cc`].sort(),
    );
    clock += 1;
    void store.remove('i/dd'); // `aa` goes
    expect([...storage.map.keys()].sort()).toEqual(
      [`${NS}:p:i/p`, `${NS}:t:i/cc`, `${NS}:t:i/dd`].sort(),
    );
    expect(held.pending).toHaveLength(5); // IndexedDB still gets every write
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'Report marker journal: its tombstones passed their share of localStorage (73 characters), the oldest are dropped; a marker whose delete never committed may be recovered again',
      }),
    );
  });

  it('a tombstone over the share ON ITS OWN is not written (its pending put still dropped, its delete issued), and drops no other; told', () => {
    const storage = memoryStorage();
    const onError = vi.fn();
    const held = heldBlob();
    const store = journaled(held.blob, storage, { maxTombstoneChars: 45, onError });
    void store.remove('i/aa'); // 36: fits
    void store.put('i/long-key-of-a-report', enc('{}'));
    void store.remove('i/long-key-of-a-report'); // 54 on its own: never fits
    expect([...storage.map.keys()]).toEqual([`${NS}:t:i/aa`]);
    expect(held.pending).toHaveLength(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'Report marker journal: its tombstones’ share of localStorage (45 characters) is used up; a marker written just before the page leaves may be lost',
      }),
    );
  });

  // The fill, measured (round 20): one launch a day, ten reports a launch, IndexedDB failing every write. Before, the 2,943rd put was
  // refused. Now every put is journaled however many reports there are (2,000 here: past the ~1,500 that fill the tombstones' share),
  // and the tombstones stay within their share.
  it('an IndexedDB that fails every write: thousands of reports, every put still journaled, the tombstones within their share', async () => {
    // `memoryStorage().key(i)` copies its keys on every call: thousands of entries need a cached list.
    const map = new Map<string, string>();
    let keys: string[] | undefined;
    const storage = {
      map,
      get length() {
        return map.size;
      },
      key: (index: number) => {
        keys ??= [...map.keys()];
        return keys[index] ?? null;
      },
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (!map.has(key)) keys = undefined;
        map.set(key, value);
      },
      removeItem: (key: string) => {
        if (map.delete(key)) keys = undefined;
      },
    };
    const failing: AsyncBlobStore = {
      loadAll: () => Promise.reject(new Error('open failed')),
      put: () => Promise.reject(new Error('put failed')),
      remove: () => Promise.reject(new Error('delete failed')),
    };
    let clock = T;
    const tombShare = (): number =>
      [...storage.map]
        .filter(([k]) => k.startsWith(`${NS}:t:`))
        .reduce((sum, [k, v]) => sum + k.length + v.length, 0);
    const marker = enc(JSON.stringify({ request: { report: { summary: 'x'.repeat(200) } } }));
    for (let launch = 0; launch < 200; launch += 1) {
      const store = journaled(failing, storage, { now: () => clock, onError: () => {} });
      const instance = `${launch}`.padStart(32, '0');
      for (let report = 0; report < 10; report += 1) {
        const key = `${instance}/${'r'.repeat(20)}${report}`;
        void store.put(key, marker).catch(() => {});
        expect(storage.map.has(`${NS}:p:${key}`)).toBe(true);
        void store.remove(key).catch(() => {});
      }
      clock += 24 * 60 * 60 * 1000;
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(tombShare()).toBeLessThanOrEqual(JOURNAL_MAX_TOMBSTONE_CHARS);
    expect(tombShare()).toBeGreaterThan(JOURNAL_MAX_TOMBSTONE_CHARS - 100); // full: the oldest were dropped, not the newest refused
    expect(storage.map.has(`${NS}:t:${'199'.padStart(32, '0')}/${'r'.repeat(20)}9`)).toBe(true);
    expect(storage.map.has(`${NS}:t:${'0'.padStart(32, '0')}/${'r'.repeat(20)}0`)).toBe(false);
    // ~1.5 s locally; 40 s on a loaded CI coverage runner (#346), past the 30 s default: every op re-reads the whole journal.
  }, 120_000);

  it('a rewritten tombstone counts once (its own older value is not counted against it)', () => {
    const storage = memoryStorage();
    let clock = T;
    const tombSize = `${NS}:t:i/aa`.length + String(T).length;
    const store = journaled(heldBlob().blob, storage, {
      maxTombstoneChars: tombSize,
      now: () => clock,
    });
    void store.remove('i/aa');
    clock += 1;
    void store.remove('i/aa');
    expect(storage.map.get(`${NS}:t:i/aa`)).toBe(String(T + 1));
  });

  it('an entry without a stamp written AFTER the sweep (an older SDK in another tab) is never replayed', async () => {
    const storage = memoryStorage();
    const store = journaled(heldBlob().blob, storage);
    storage.setItem(`${NS}:p:i/legacy`, '{"a":1}');
    storage.setItem(`${NS}:p:i/stamp-only`, String(T)); // a stamp and no text: not a put this journal wrote
    storage.setItem(`${NS}:p:i/legacy-bar`, '{"a":"b|c"}'); // a `|` in unstamped JSON: no stamp before it
    storage.setItem(`${NS}:p:i/mine`, at('{"b":2}'));
    expect(await loaded(store)).toEqual({ 'i/mine': '{"b":2}' });
  });

  it('an entry without a stamp (the round-16 format, or not one this journal wrote) is swept as stale', () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/legacy`, '{"a":1}');
    storage.setItem(`${NS}:t:i/legacy-tomb`, '1x');
    storage.setItem(`${NS}:p:i/long-stamp`, at('{}', 1e16)); // over 15 digits: not a stamp
    journaled(heldBlob().blob, storage, { ttlMs: Number.POSITIVE_INFINITY });
    expect(storage.map.size).toBe(0);
  });

  it('a custom TTL', () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/a`, at('{}', T - 11));
    storage.setItem(`${NS}:p:i/b`, at('{}', T - 10));
    journaled(heldBlob().blob, storage, { ttlMs: 10 });
    expect([...storage.map.keys()]).toEqual([`${NS}:p:i/b`]);
  });

  it("sweeps the OLDEST entries while the namespace is over its total; the host page's own data is never touched", () => {
    const storage = memoryStorage();
    const entry = (n: number): [string, string] => [
      `${NS}:p:i/${n}`,
      at('x'.repeat(50), T - 100 + n),
    ];
    for (const n of [3, 1, 2]) storage.setItem(...entry(n));
    storage.setItem('host', 'y'.repeat(500));
    const size = entry(1)[0].length + entry(1)[1].length;
    journaled(heldBlob().blob, storage, { maxTotalChars: 2 * size });
    expect([...storage.map.keys()].sort()).toEqual([`${NS}:p:i/2`, `${NS}:p:i/3`, 'host'].sort());
  });

  // Round 18: the sweep counted the value only. A key is the namespace + the instance + the report id, often longer than a tombstone.
  it('the sweep counts each entry by its key AND its value', () => {
    const storage = memoryStorage();
    const id = 'k'.repeat(200);
    const entry = (n: number): [string, string] => [`${NS}:t:${id}${n}`, String(T - 100 + n)];
    for (const n of [1, 2]) storage.setItem(...entry(n));
    const [key, value] = entry(1);
    // Values alone (2 x 13) fit; keys and values (2 x ~240) do not: the older goes.
    journaled(heldBlob().blob, storage, { maxTombstoneChars: key.length + value.length });
    expect([...storage.map.keys()]).toEqual([entry(2)[0]]);
  });

  // Round 18: the defaults pinned as numbers (a test that reads the constant passes whatever it is).
  it('the defaults: 128 KiB an entry, 256 KiB of puts and 128 KiB of tombstones a namespace, 7 days, 2 s for IndexedDB to answer', () => {
    expect(JOURNAL_MAX_ENTRY_CHARS).toBe(131_072);
    expect(JOURNAL_MAX_TOTAL_CHARS).toBe(262_144);
    expect(JOURNAL_MAX_TOMBSTONE_CHARS).toBe(131_072);
    expect(JOURNAL_TTL_MS).toBe(604_800_000);
    expect(JOURNAL_LOAD_TIMEOUT_MS).toBe(2_000);
  });

  it(`the default tombstones' share is ${JOURNAL_MAX_TOMBSTONE_CHARS} characters`, () => {
    const storage = memoryStorage();
    const store = journaled(heldBlob().blob, storage);
    const prefix = `${NS}:t:`;
    const fits = JOURNAL_MAX_TOMBSTONE_CHARS - prefix.length - String(T).length;
    const key = 'k'.repeat(fits);
    void store.remove(key);
    expect(storage.map.has(`${prefix}${key}`)).toBe(true);
    void store.remove(`${key}x`); // one more: over the share on its own
    expect(storage.map.has(`${prefix}${key}x`)).toBe(false);
    expect(storage.map.has(`${prefix}${key}`)).toBe(true); // and it costs the older one nothing
  });

  it(`a put that would pass the namespace's total (default ${JOURNAL_MAX_TOTAL_CHARS}) is not journaled, its older entry dropped; told ONCE`, async () => {
    const storage = memoryStorage();
    const onError = vi.fn();
    const held = heldBlob();
    const store = journaled(held.blob, storage, { maxTotalChars: 60, onError });
    void store.put('i/a', enc('x'.repeat(20))); // `<NS>:p:i/a` + `<T>|xxx…`: 20 + 28 = 48
    expect(storage.map.has(`${NS}:p:i/a`)).toBe(true);
    void store.put('i/a', enc('x'.repeat(22))); // the rewrite of the same key replaces it: 50, fits
    expect(storage.map.get(`${NS}:p:i/a`)).toBe(at('x'.repeat(22)));
    void store.put('i/b', enc('x'.repeat(5))); // 50 + 33 > 60: not journaled
    void store.put('i/a', enc('x'.repeat(40))); // over on its own: not journaled, and the older entry dropped
    expect(storage.map.size).toBe(0);
    expect(held.pending).toHaveLength(4); // IndexedDB still gets every write
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'Report marker journal: its share of localStorage (60 characters) is used up; a marker written just before the page leaves may be lost',
      }),
    );
  });

  it(`the default total is ${JOURNAL_MAX_TOTAL_CHARS} characters`, () => {
    const storage = memoryStorage();
    const store = journaled(heldBlob().blob, storage, { maxEntryChars: Number.POSITIVE_INFINITY });
    const key = `${NS}:p:i/a`;
    const fits = JOURNAL_MAX_TOTAL_CHARS - key.length - `${T}|`.length;
    void store.put('i/a', enc('x'.repeat(fits)));
    expect(storage.map.has(key)).toBe(true);
    void store.put('i/a', enc('x'.repeat(fits + 1)));
    expect(storage.map.has(key)).toBe(false);
  });

  it('localStorage FULL (setItem throws): the older entry and tombstone are removed, never left to stand in; told ONCE', async () => {
    const storage = memoryStorage(120);
    const onError = vi.fn();
    const held = heldBlob();
    let clock = T;
    const store = journaled(held.blob, storage, { onError, now: () => clock });
    void store.put('i/r1', enc('{"v":1}'));
    expect(storage.map.get(`${NS}:p:i/r1`)).toBe(at('{"v":1}'));
    storage.setItem('host', 'h'.repeat(70)); // the page fills its storage
    clock += 1;
    void store.put('i/r1', enc('{"v":2,"more":"data"}')); // refused: the old {"v":1} must not stand in for it
    expect(storage.map.has(`${NS}:p:i/r1`)).toBe(false);
    void store.put('i/r2', enc('x'.repeat(60))); // refused too: told once only
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'Report marker journal: localStorage refused the entry (QuotaExceededError); a marker written just before the page leaves may be lost',
      }),
    );
    expect(held.pending).toHaveLength(3);
    // the next page does not resurrect the old value over IndexedDB's
    await held.commit();
    expect(await loaded(journaled(held.blob, storage))).toEqual({
      'i/r1': '{"v":2,"more":"data"}',
      'i/r2': 'x'.repeat(60),
    });
  });

  it('localStorage FULL on a tombstone: the pending put is still dropped, an older tombstone kept; told', () => {
    const storage = memoryStorage();
    const onError = vi.fn();
    const store = journaled(heldBlob().blob, storage, { onError });
    void store.put('i/r1', enc('{}'));
    expect(storage.map.has(`${NS}:p:i/r1`)).toBe(true); // pending
    const refusing: JournalStorage = {
      ...storage,
      get length() {
        return storage.length;
      },
      setItem: () => {
        throw new Error('full');
      },
    };
    const second = journaled(heldBlob().blob, refusing, { onError });
    void second.remove('i/r1');
    expect(storage.map.has(`${NS}:p:i/r1`)).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'Report marker journal: localStorage refused a tombstone (full); a marker written just before the page leaves may be lost',
      }),
    );
    const older = memoryStorage();
    older.setItem(`${NS}:t:i/r9`, String(T - 5));
    const refusingOlder: JournalStorage = {
      ...older,
      get length() {
        return older.length;
      },
      setItem: () => {
        throw 'not an Error';
      },
    };
    const toldOlder = vi.fn();
    void journaled(heldBlob().blob, refusingOlder, { onError: toldOlder }).remove('i/r9');
    expect(older.map.get(`${NS}:t:i/r9`)).toBe(String(T - 5));
    expect(toldOlder).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('refused a tombstone (not an Error)'),
      }),
    );
  });

  it('a non-Error thrown by setItem is told by its text', () => {
    const onError = vi.fn();
    const storage = memoryStorage();
    const refusing: JournalStorage = {
      ...storage,
      get length() {
        return storage.length;
      },
      setItem: () => {
        throw 'quota';
      },
    };
    void journaled(heldBlob().blob, refusing, { onError }).put('i/r1', enc('{}'));
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('refused the entry (quota)') }),
    );
  });

  it('IndexedDB that does not open: the journal is still replayed (and the failure told), its tombstones still hide', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/pending`, at('{"p":1}'));
    storage.setItem(`${NS}:t:i/gone`, String(T));
    const onError = vi.fn();
    const removes: string[] = [];
    const store = journaled(
      {
        loadAll: () => Promise.reject(new Error('open failed')),
        put: () => Promise.resolve(),
        remove: (id) => {
          removes.push(id);
          return Promise.reject(new Error('delete failed'));
        },
      },
      storage,
      { onError },
    );
    expect(await loaded(store)).toEqual({ 'i/pending': '{"p":1}' });
    await new Promise((r) => setTimeout(r, 0));
    expect(removes).toEqual(['i/gone']);
    expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      'open failed', // the load
      'delete failed', // the tombstone's delete, issued again
    ]);
    expect(storage.map.get(`${NS}:t:i/gone`)).toBe(String(T)); // a FAILED load never clears it: only its committed delete, or a complete load without its key
  });

  // Round 18 item 8: the TTL held only when a store was created, so a long-lived page let a stale entry of a sibling (or of a tab of an app
  // token that is gone) keep counting against the budget. A write expires them too, and they no longer count.
  it('a put expires what has outlived the TTL since the store was created, and does not count it against the total', () => {
    const storage = memoryStorage();
    let clock = T;
    const store = journaled(heldBlob().blob, storage, {
      now: () => clock,
      ttlMs: 100,
      maxTotalChars: 120,
    });
    storage.setItem(`${NS}:p:dead/r1`, at('x'.repeat(40), clock)); // a sibling's, written after this store was created
    storage.setItem(`${NS}:p:dead/r2`, 'unstamped'); // not one this journal wrote
    storage.setItem('host', 'page data');
    clock += 101; // past the TTL now
    void store.put('i/a', enc('y'.repeat(40))); // fits only with the stale entries not counted
    expect([...storage.map.keys()].sort()).toEqual([`${NS}:p:i/a`, 'host'].sort());
  });

  it('a put keeps a tombstone past the TTL (round 19, finding 5), and does not count it (round 20: tombstones have their own share)', () => {
    const storage = memoryStorage();
    const onError = vi.fn();
    let clock = T;
    const store = journaled(heldBlob().blob, storage, {
      now: () => clock,
      ttlMs: 100,
      maxTotalChars: 80,
      onError,
    });
    storage.setItem(`${NS}:t:dead/r2`, String(clock));
    clock += 101;
    void store.put('i/a', enc('y'.repeat(30))); // 66 fits 80; with the 39 of the tombstone counted it would not
    expect([...storage.map.keys()]).toEqual([`${NS}:t:dead/r2`, `${NS}:p:i/a`]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a put keeps what is still within the TTL and counts it', () => {
    const storage = memoryStorage();
    const onError = vi.fn();
    let clock = T;
    const store = journaled(heldBlob().blob, storage, {
      now: () => clock,
      ttlMs: 100,
      maxTotalChars: 120,
      onError,
    });
    storage.setItem(`${NS}:p:sib/r1`, at('x'.repeat(40), clock));
    clock += 100; // exactly the TTL: kept
    void store.put('i/a', enc('y'.repeat(40)));
    expect(storage.map.has(`${NS}:p:sib/r1`)).toBe(true);
    expect(storage.map.has(`${NS}:p:i/a`)).toBe(false); // over the total with the sibling's counted
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

// Round 18 item 7: an IndexedDB that never answers (its open hangs) held the journal's replay forever: `loadAll` awaited it, and so did
// the marker store's `whenReady` and coexistence's recovery of a dead sibling, so nothing was recovered. The journal is read FIRST, and
// IndexedDB is raced against a timeout: past it, the journal alone is replayed, told ONCE per store.
describe('createJournaledBlobStore — an IndexedDB that never answers', () => {
  /** A timer the test fires by hand. */
  const manualTimer = () => {
    const timers = new Map<number, () => void>();
    let next = 0;
    return {
      setTimer: (run: () => void, _ms: number): unknown => {
        next += 1;
        timers.set(next, run);
        return next;
      },
      clearTimer: (handle: unknown): void => {
        timers.delete(handle as number);
      },
      fire: (): void => {
        for (const [handle, run] of [...timers]) {
          timers.delete(handle);
          run();
        }
      },
      timers,
    };
  };
  const hung = (): AsyncBlobStore & { answer: (entries: Array<[string, string]>) => void } => {
    let answer: (entries: Array<[string, Uint8Array]>) => void = () => {};
    return {
      loadAll: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      put: () => new Promise(() => {}),
      remove: () => new Promise(() => {}),
      answer: (entries) => answer(entries.map(([k, v]) => [k, enc(v)])),
    };
  };
  const TIMEOUT_TEXT =
    'Report marker journal: IndexedDB did not answer within 2000 ms; the journal alone is replayed, and what IndexedDB holds is recovered once it answers';

  it('past the timeout (default 2000 ms), the journal alone is replayed, its tombstones still hide; told once', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/pending`, at('{"p":1}'));
    storage.setItem(`${NS}:p:i/gone`, at('{"g":1}'));
    storage.setItem(`${NS}:t:i/gone`, String(T));
    const onError = vi.fn();
    const timer = manualTimer();
    const delays: number[] = [];
    const blob = hung();
    const store = journaled(blob, storage, {
      onError,
      setTimer: (run, ms) => {
        delays.push(ms);
        return timer.setTimer(run, ms);
      },
      clearTimer: timer.clearTimer,
    });
    const first = loaded(store);
    timer.fire();
    expect(await settled(first)).toEqual({ 'i/pending': '{"p":1}' });
    expect(delays).toEqual([2000]);
    const second = loaded(store); // a second load (coexistence's, then the marker store's): told once only
    expect(await settled(second)).toEqual({ 'i/pending': '{"p":1}' });
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([TIMEOUT_TEXT]);
    expect(storage.map.get(`${NS}:t:i/gone`)).toBe(String(T)); // a PARTIAL load never clears a tombstone
  });

  it('a custom timeout', async () => {
    const timer = manualTimer();
    const delays: number[] = [];
    const store = journaled(hung(), memoryStorage(), {
      loadTimeoutMs: 50,
      setTimer: (run, ms) => {
        delays.push(ms);
        return timer.setTimer(run, ms);
      },
      clearTimer: timer.clearTimer,
    });
    const load = store.loadAll();
    timer.fire();
    await settled(load);
    expect(delays).toEqual([50]);
  });

  it('an IndexedDB that answers in time is merged as ever, and its timer is cleared', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/pending`, at('{"p":1}'));
    const timer = manualTimer();
    const onError = vi.fn();
    const blob = hung();
    const store = journaled(blob, storage, {
      onError,
      setTimer: timer.setTimer,
      clearTimer: timer.clearTimer,
    });
    const load = loaded(store);
    blob.answer([['i/held', '{"h":1}']]);
    expect(await settled(load)).toEqual({ 'i/held': '{"h":1}', 'i/pending': '{"p":1}' });
    expect(timer.timers.size).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  it('the journal is read BEFORE IndexedDB answers: an entry the page writes while it waits is the live store’s, not replayed', async () => {
    const storage = memoryStorage();
    const timer = manualTimer();
    const blob = hung();
    const store = journaled(blob, storage, {
      setTimer: timer.setTimer,
      clearTimer: timer.clearTimer,
    });
    const load = loaded(store);
    void store.put('i/live', enc('{"l":1}')); // a live write while IndexedDB is silent
    timer.fire();
    expect(await settled(load)).toEqual({});
  });

  it('a marker store hydrates once, from the journal, and does not merge the late answer itself: it is told the load was partial', async () => {
    const storage = memoryStorage();
    const marker = JSON.stringify({ request: { id: 'r1', source: { type: 'error' }, report: {} } });
    storage.setItem(`${NS}:p:r1`, at(marker));
    const timer = manualTimer();
    const blob = hung();
    const markers = createPersistentReportMarkerStore(
      journaled(blob, storage, { setTimer: timer.setTimer, clearTimer: timer.clearTimer }),
    );
    timer.fire();
    const hydration = await settled(markers.hydration);
    expect(hydration.complete).toBe(false);
    expect(markers.list().map((m) => m.request.id)).toEqual(['r1']);
    blob.answer([
      ['r1', marker],
      ['r2', marker.replace('"r1"', '"r2"')],
    ]); // IndexedDB wakes up
    await settled(hydration.late as Promise<void>);
    expect(markers.list().map((m) => m.request.id)).toEqual(['r1']); // r2 is for a new load (coexistence runs one)
  });

  it('the default timer is the global one, and the default clear disarms it', async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const store = journaled(hung(), memoryStorage(), { onError });
      const load = store.loadAll();
      await vi.advanceTimersByTimeAsync(1999);
      expect(onError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(load)).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(1);
      // An answer in time: the global clearTimeout disarms the deadline (no timer is left behind).
      const answering = hung();
      const quick = journaled(answering, memoryStorage(), { onError });
      const answered = quick.loadAll();
      expect(vi.getTimerCount()).toBe(1);
      answering.answer([]);
      await settled(answered);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Round 19, finding 1: a load that is not all IndexedDB holds must SAY so. A marker store hydrated from the journal alone listed only what
// the page could not commit, and recovery took that for every pending incident: a dead sibling's staged bundle whose marker lives only in
// IndexedDB was uploaded unreconciled, and the next launch rebuilt the same incident from that marker (two uploads). `loadAllStatus` tells
// a complete load from a partial one, and, when IndexedDB was only late, when it has answered.
describe('createJournaledBlobStore — the load status, and one deadline', () => {
  const manualTimer = () => {
    const timers = new Map<number, () => void>();
    let next = 0;
    return {
      setTimer: vi.fn((run: () => void, _ms: number): unknown => {
        next += 1;
        timers.set(next, run);
        return next;
      }),
      clearTimer: (handle: unknown): void => {
        timers.delete(handle as number);
      },
      fire: (): void => {
        for (const [handle, run] of [...timers]) {
          timers.delete(handle);
          run();
        }
      },
      timers,
    };
  };
  /** A store whose every load waits until the test answers (or fails) it; `loads` counts the loads asked of it. */
  const answerable = () => {
    const waiting: Array<{
      resolve: (entries: Array<[string, Uint8Array]>) => void;
      reject: (e: unknown) => void;
    }> = [];
    const blob = {
      loads: 0,
      loadAll: () =>
        new Promise<Array<[string, Uint8Array]>>((resolve, reject) => {
          blob.loads += 1;
          waiting.push({ resolve, reject });
        }),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      answer: (entries: Array<[string, string]>) => {
        for (const w of waiting.splice(0)) w.resolve(entries.map(([k, v]) => [k, enc(v)]));
      },
      fail: (error: unknown) => {
        for (const w of waiting.splice(0)) w.reject(error);
      },
    };
    return blob;
  };
  const status = (store: AsyncBlobStore) =>
    (store.loadAllStatus as NonNullable<AsyncBlobStore['loadAllStatus']>)();
  const text = (entries: Array<[string, Uint8Array]>) =>
    Object.fromEntries(entries.map(([k, v]) => [k, dec(v)]));

  it('an answer in time is complete, with nothing late', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/j`, at('{"j":1}'));
    const blob = answerable();
    const timer = manualTimer();
    const store = journaled(blob, storage, timer);
    const load = status(store);
    blob.answer([['i/h', '{"h":1}']]);
    const result = await settled(load);
    expect(result.complete).toBe(true);
    expect(result.late).toBeUndefined();
    expect(text(result.entries)).toEqual({ 'i/h': '{"h":1}', 'i/j': '{"j":1}' });
  });

  it('past the deadline the load is partial, and `late` settles only once IndexedDB has answered', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/j`, at('{"j":1}'));
    const blob = answerable();
    const timer = manualTimer();
    const store = journaled(blob, storage, timer);
    const load = status(store);
    timer.fire();
    const result = await settled(load);
    expect(result.complete).toBe(false);
    expect(text(result.entries)).toEqual({ 'i/j': '{"j":1}' });
    const late = result.late as Promise<void>;
    expect(late).toBeInstanceOf(Promise);
    expect(await isSettled(late)).toBe(false);
    blob.answer([['i/h', '{}']]);
    expect(await isSettled(late)).toBe(true);
  });

  it('a late FAILURE settles `late` too (a new load then asks again)', async () => {
    const blob = answerable();
    const timer = manualTimer();
    const store = journaled(blob, memoryStorage(), timer);
    const load = status(store);
    timer.fire();
    const late = (await settled(load)).late as Promise<void>;
    blob.fail(new Error('open failed late'));
    await expect(settled(late)).resolves.toBeUndefined();
  });

  it('an IndexedDB that fails is partial, with nothing late: there is nothing to wait for', async () => {
    const onError = vi.fn();
    const blob = answerable();
    const store = journaled(blob, memoryStorage(), { ...manualTimer(), onError });
    const load = status(store);
    blob.fail(new Error('open failed'));
    const result = await settled(load);
    expect(result).toEqual({ entries: [], complete: false });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'open failed' }));
  });

  it('ONE deadline: a load while IndexedDB is still silent answers at once, without asking it again or arming a timer', async () => {
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/j`, at('{"j":1}'));
    const blob = answerable();
    const timer = manualTimer();
    const store = journaled(blob, storage, timer);
    const first = status(store);
    timer.fire();
    const firstLate = (await settled(first)).late;
    const second = await settled(status(store)); // a dead sibling's hydration after the discovery timed out: no second 2 s
    expect(second.complete).toBe(false);
    expect(second.late).toBe(firstLate);
    expect(text(second.entries)).toEqual({ 'i/j': '{"j":1}' });
    expect(blob.loads).toBe(1);
    expect(timer.setTimer).toHaveBeenCalledTimes(1);
  });

  it('once IndexedDB has answered, the next load asks it again, in full', async () => {
    const blob = answerable();
    const timer = manualTimer();
    const store = journaled(blob, memoryStorage(), timer);
    const first = status(store);
    timer.fire();
    const late = (await settled(first)).late as Promise<void>;
    blob.answer([]);
    await settled(late);
    const next = status(store);
    expect(blob.loads).toBe(2);
    blob.answer([['i/h', '{}']]);
    const result = await settled(next);
    expect(result.complete).toBe(true);
    expect(text(result.entries)).toEqual({ 'i/h': '{}' });
    expect(timer.setTimer).toHaveBeenCalledTimes(2);
  });

  // Round 20, item 8: the reviewer's `j-told-every` (tell on every silence) survived: no test made IndexedDB silent twice in one store.
  it('the silence is told ONCE per store, even when IndexedDB answers late and is then silent again', async () => {
    const onError = vi.fn();
    const blob = answerable();
    const timer = manualTimer();
    const store = journaled(blob, memoryStorage(), { ...timer, onError });
    const first = status(store);
    timer.fire();
    const late = (await settled(first)).late as Promise<void>;
    blob.answer([]);
    await settled(late);
    const second = status(store); // a new deadline: IndexedDB was heard from in between
    expect(blob.loads).toBe(2);
    timer.fire();
    expect((await settled(second)).complete).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('concurrent loads share one deadline, which is disarmed only when the last of them has its answer', async () => {
    const timer = manualTimer();
    const answers: Array<() => void> = [];
    const blob: AsyncBlobStore = {
      loadAll: () =>
        new Promise((resolve) => {
          answers.push(() => resolve([]));
        }),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    const store = journaled(blob, memoryStorage(), timer);
    const a = status(store);
    const b = status(store);
    expect(timer.setTimer).toHaveBeenCalledTimes(1);
    answers[0]?.();
    expect((await settled(a)).complete).toBe(true);
    expect(timer.timers.size).toBe(1); // b still waits on it
    timer.fire();
    expect((await settled(b)).complete).toBe(false);
    // ...and a load after the deadline passed (the silent load still pending) arms none
    await settled(status(store));
    expect(timer.setTimer).toHaveBeenCalledTimes(1);
  });

  it('a deadline that fired before a concurrent load took it still counts for that load', async () => {
    const timer = manualTimer();
    const blob = answerable();
    const store = journaled(blob, memoryStorage(), timer);
    const a = status(store);
    timer.fire();
    const b = status(store); // started in the task the deadline fired in, before `a` saw it
    const ra = await settled(a);
    const rb = await settled(b);
    expect([ra.complete, rb.complete]).toEqual([false, false]);
    expect(rb.late).toBe(ra.late);
    expect(timer.setTimer).toHaveBeenCalledTimes(1);
  });

  it('`loadAll` is the entries of `loadAllStatus`', async () => {
    const blob = answerable();
    const timer = manualTimer();
    const storage = memoryStorage();
    storage.setItem(`${NS}:p:i/j`, at('{"j":1}'));
    const load = journaled(blob, storage, timer).loadAll();
    blob.answer([['i/h', '{}']]);
    expect(text(await settled(load))).toEqual({ 'i/h': '{}', 'i/j': '{"j":1}' });
  });
});

describe('pageLocalStorage', () => {
  it("is the page's localStorage", () => {
    const storage = memoryStorage();
    expect(pageLocalStorage({ localStorage: storage })).toBe(storage);
  });
  it('absent (a worker): undefined, nothing told', () => {
    const onError = vi.fn();
    expect(pageLocalStorage({}, onError)).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });
  it('a throwing getter (a sandboxed frame, storage blocked): undefined, and told', () => {
    const onError = vi.fn();
    const blocked = {
      get localStorage(): JournalStorage {
        throw new Error('SecurityError');
      },
    };
    expect(pageLocalStorage(blocked, onError)).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'localStorage is blocked (SecurityError): report markers are not journaled',
      }),
    );
    const blockedText = {
      get localStorage(): JournalStorage {
        throw 'denied';
      },
    };
    expect(pageLocalStorage(blockedText, onError)).toBeUndefined();
    expect(onError).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: expect.stringContaining('blocked (denied)') }),
    );
    expect(pageLocalStorage(blocked)).toBeUndefined(); // no sink: still undefined
  });
  it('defaults to globalThis', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    try {
      expect(pageLocalStorage()).toBe(storage);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
