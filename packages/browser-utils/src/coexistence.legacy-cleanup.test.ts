import 'fake-indexeddb/auto';
import { type IdentifiedBundle, serializeBundle, type UploadPipeline } from '@bugsee/core';
import { Severity } from '@bugsee/protocol';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CoexistenceOptions,
  createCoexistence,
  type DeadSiblingRecovery,
} from './coexistence';
import { createIdbBlobStore, createIdbKeyedStore } from './idb';
import {
  bucketLockName,
  captureDatabaseName,
  coexistenceDatabaseName,
  hashToken,
  instanceLockName,
  legacyCleanupLockName,
  markerDatabaseName,
} from './instance-coexistence';
import type { LegacyCleanupOutcome } from './legacy-cleanup';
import type { StorageBucketManagerLike } from './storage-bucket';
import type { LockManagerLike } from './web-lock-liveness';

const TOK = 'cleanup-token';
const DAY = 24 * 60 * 60 * 1000;
const MIN_AGE = 3 * DAY;

afterEach(() => vi.unstubAllGlobals());

const aBundle = (summary: string): IdentifiedBundle => ({
  request: {
    type: 'crash',
    summary,
    severity: Severity.Blocker,
    source: { type: 'crash', mechanism: 'uncaught' },
    created_on: '2026-06-29T00:00:00Z',
    environment: {
      platform: { type: 'web', version: '1' },
      runtime: { type: 'web', version: '' },
      sdk: { version: '0', type: 'javascript' },
    },
  },
  body: new Uint8Array([0x50, 0x4b, 1]),
  fileName: 'b.zip',
});

/** A Web Locks fake that also answers `query()`: `hold(name)` is a live realm, `kill(name)` its death. */
function locksWithQuery(withQuery = true) {
  const held = new Set<string>();
  const inUse = new Set<string>();
  const manager: LockManagerLike = {
    request(name, options, callback) {
      if (options.ifAvailable) {
        if (held.has(name) || inUse.has(name)) return Promise.resolve(callback(null));
        inUse.add(name);
        return Promise.resolve(callback({ name })).finally(() => inUse.delete(name));
      }
      held.add(name);
      void callback({ name });
      return new Promise<never>(() => {});
    },
    ...(withQuery
      ? { query: () => Promise.resolve({ held: [...held, ...inUse].map((name) => ({ name })) }) }
      : {}),
  };
  return {
    manager,
    /** An instance of the NEW SDK (both locks) or an older one (the instance lock alone). */
    hold: (id: string, kind: 'new' | 'old') => {
      held.add(instanceLockName(TOK, id));
      if (kind === 'new') held.add(bucketLockName(TOK, id));
    },
    holdRaw: (name: string) => held.add(name),
    kill: (id: string) => {
      held.delete(instanceLockName(TOK, id));
      held.delete(bucketLockName(TOK, id));
    },
  };
}

const memoryStorage = () => {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      get length() {
        return map.size;
      },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
  };
};

const okPipeline = (): UploadPipeline => ({
  enqueue: vi.fn(() => Promise.resolve({ ok: true })),
  flush: vi.fn(() => Promise.resolve(true)),
  drop: vi.fn(),
});

const bundles = (idb: IDBFactory) =>
  createIdbBlobStore({ databaseName: coexistenceDatabaseName(TOK), indexedDB: idb });
const markers = (idb: IDBFactory) =>
  createIdbBlobStore({
    databaseName: markerDatabaseName(TOK),
    storeName: 'markers',
    indexedDB: idb,
  });
const chunks = (idb: IDBFactory) =>
  createIdbKeyedStore({
    databaseName: captureDatabaseName(TOK),
    storeName: 'capture',
    indexedDB: idb,
  });
const dbNames = async (idb: IDBFactory) => (await idb.databases()).map((d) => d.name).sort();
const marker = (id: string) =>
  new TextEncoder().encode(
    JSON.stringify({
      generation: 9,
      request: { id, source: { type: 'crash' }, report: { id } },
      attributes: {},
      userIdentifier: null,
    }),
  );

/** What a core `recoverReports` does for a sibling that delivered: retire its markers and sweep its chunks. */
const drain = async ({ markers: store, captureView }: DeadSiblingRecovery) => {
  // `remove` is fire-and-forget (it returns void), and no wall-clock wait is needed for its IndexedDB delete: the journal's tombstone hides
  // the id at once, and the cleanup's later read is ordered after the delete's transaction by IndexedDB itself.
  for (const entry of store.list()) store.remove(String(entry.request.id));
  await captureView.deletePrefix('');
};

interface World {
  legacy: IDBFactory;
  bucket: IDBFactory;
  locks: ReturnType<typeof locksWithQuery>;
  journal: ReturnType<typeof memoryStorage>;
  clock: { now: number };
}
const world = (): World => {
  const legacy = new IDBFactory();
  vi.stubGlobal('indexedDB', legacy);
  return {
    legacy,
    bucket: new IDBFactory(),
    locks: locksWithQuery(),
    journal: memoryStorage(),
    clock: { now: Date.now() },
  };
};

/** Seed what an older tab left dead: a staged bundle, a marker with its chunks, in the DEFAULT database. */
const seedLegacy = async (w: World, id = 'olddead') => {
  await bundles(w.legacy).put(`${id}/b1`, serializeBundle(aBundle('left by an older tab')));
  await markers(w.legacy).put(`${id}/mk1`, marker('mk1'));
  await chunks(w.legacy).put(`${id}/m/9/0`, new Uint8Array([1]));
};

const nextMacrotask = (run: () => void): void =>
  (globalThis as unknown as { setImmediate: (r: () => void) => void }).setImmediate(run);

/** Let `n` macrotask turns run: everything already settled (promise chains, fake-indexeddb's `setImmediate` hops) gets to proceed. */
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => nextMacrotask(() => resolve()));
};

/**
 * The journal's deadline, driven by the TEST instead of the wall clock. A real `setTimeout(…, 5..30 ms)` raced real
 * fake-indexeddb work (several `setImmediate` hops) and, on a loaded machine, spuriously won it (#656). Here a deadline passes only
 * when the test says so, so a fast database can never be cut short and a silent one is cut exactly when the test intends.
 */
const settleThenFire = async (timers: { fire: () => void }) => {
  await turns(10); // the other (healthy) loads sharing the timers finish and clear theirs first
  timers.fire();
};
const manualTimers = () => {
  const armed = new Set<{ run: () => void }>();
  let passed = 0;
  return {
    /** How many deadlines have passed so far. */
    get passed() {
      return passed;
    },
    options: {
      setTimer: (run: () => void) => {
        const handle = { run };
        armed.add(handle);
        return handle;
      },
      clearTimer: (handle: unknown) => {
        armed.delete(handle as { run: () => void });
      },
    },
    /** Every deadline armed right now passes. */
    fire: () => {
      for (const handle of [...armed]) {
        armed.delete(handle);
        passed += 1;
        handle.run();
      }
    },
  };
};

/**
 * `idb`, except that the MARKER database reports its open LATE: the journal's deadline (fired by `timers`) passes first, the consequences
 * of it settle (`turns`), and only then is the answer delivered (a silent database). `beforeAnswer` runs between the two.
 */
const slowMarkers = (
  idb: IDBFactory,
  timers: ReturnType<typeof manualTimers>,
  beforeAnswer?: () => void,
): IDBFactory => {
  let answered = false; // only the FIRST open of the marker database is silent; later opens behave
  return new Proxy(idb, {
    get(target, key) {
      if (key !== 'open') {
        const member = Reflect.get(target, key, target);
        return typeof member === 'function' ? member.bind(target) : member;
      }
      return (name: string, ...rest: unknown[]) => {
        const request = (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(
          target,
          name,
          ...rest,
        );
        if (name !== markerDatabaseName(TOK) || answered) return request;
        answered = true;
        return new Proxy(request, {
          set(req, prop, value) {
            if ((prop === 'onsuccess' || prop === 'onerror') && typeof value === 'function')
              return Reflect.set(req, prop, (e: unknown) => {
                // The healthy BUCKET database's own load shares these timers and is in flight too: let it finish (it clears its deadline),
                // so that the deadline which passes is the silent database's alone.
                void turns(10)
                  .then(() => {
                    timers.fire();
                    return turns(10);
                  })
                  .then(() => {
                    beforeAnswer?.();
                    value.call(req, e);
                  });
              });
            return Reflect.set(req, prop, value);
          },
        });
      };
    },
  }) as IDBFactory;
};
const earnedClock = (w: World) =>
  w.journal.map.set(`bugsee-legacy-cleanup:${hashToken(TOK)}`, String(w.clock.now - MIN_AGE));

interface LaunchResult {
  outcome: LegacyCleanupOutcome | undefined;
  pipeline: UploadPipeline;
  coex: ReturnType<typeof createCoexistence>;
}
const launch = async (
  w: World,
  extra: Partial<CoexistenceOptions> = {},
  recover: (r: DeadSiblingRecovery) => Promise<void> = drain,
): Promise<LaunchResult> => {
  const pipeline = okPipeline();
  const coex = createCoexistence({
    appToken: TOK,
    persist: true,
    captureRecovery: true,
    storageBuckets: { open: () => Promise.resolve({ indexedDB: w.bucket }) },
    locks: w.locks.manager,
    journalStorage: w.journal.storage,
    deleteDrainedLegacyDatabases: { minAgeMs: MIN_AGE },
    now: () => w.clock.now,
    ...extra,
  });
  await coex.recoverDeadSiblings({ uploadPipeline: pipeline, recoverReportsForSibling: recover });
  await coex.lateRecovery();
  const outcome = await coex.legacyCleanup();
  coex.release();
  return { outcome, pipeline, coex };
};
const CLOCK_KEY = (w: World) =>
  [...w.journal.map.keys()].find((k) => k.startsWith('bugsee-legacy-cleanup:'));

describe('legacy database cleanup - guards', () => {
  it('is OFF by default: a drained legacy database stays, and nothing is reported', async () => {
    const w = world();
    await seedLegacy(w);
    const { outcome, pipeline } = await launch(w, { deleteDrainedLegacyDatabases: undefined });
    expect(outcome).toBeUndefined();
    expect(pipeline.enqueue).toHaveBeenCalled(); // recovered...
    expect(await dbNames(w.legacy)).toEqual(
      [captureDatabaseName(TOK), coexistenceDatabaseName(TOK), markerDatabaseName(TOK)].sort(),
    ); // ...but still there, empty
    expect(CLOCK_KEY(w)).toBeUndefined();
  });

  it('drains and deletes only after the minimum age: the first launch starts the clock, a later one deletes', async () => {
    const w = world();
    await seedLegacy(w);
    const first = await launch(w);
    expect(first.outcome).toBe('too-young'); // recovered everything this launch, but the clock starts now
    expect(first.pipeline.enqueue).toHaveBeenCalledTimes(1);
    expect(await dbNames(w.legacy)).toHaveLength(3);
    expect(w.journal.map.get(CLOCK_KEY(w) as string)).toBe(String(w.clock.now));

    w.clock.now += MIN_AGE - 1; // a hair too early
    expect((await launch(w)).outcome).toBe('too-young');
    expect(await dbNames(w.legacy)).toHaveLength(3);

    w.clock.now += 1;
    expect((await launch(w)).outcome).toBe('deleted');
    expect(await dbNames(w.legacy)).toEqual([]);
    expect(CLOCK_KEY(w)).toBeUndefined();
  });

  it('a clock stamped in the future restarts rather than counting as old', async () => {
    const w = world();
    await seedLegacy(w);
    await launch(w);
    w.journal.map.set(CLOCK_KEY(w) as string, String(w.clock.now + 10 * DAY));
    expect((await launch(w)).outcome).toBe('too-young');
    expect(w.journal.map.get(CLOCK_KEY(w) as string)).toBe(String(w.clock.now));
  });

  it('never deletes the BUCKET’s databases (same names, other universe)', async () => {
    const w = world();
    await seedLegacy(w);
    await bundles(w.bucket).put('newdead/b9', serializeBundle(aBundle('in the bucket')));
    await launch(w);
    w.clock.now += MIN_AGE;
    expect((await launch(w)).outcome).toBe('deleted');
    expect(await dbNames(w.legacy)).toEqual([]);
    expect(await dbNames(w.bucket)).not.toEqual([]);
  });

  it('a marker database alone: the capture database THIS launch’s pass opens for it is deleted too (nothing is left behind)', async () => {
    const w = world();
    const store = markers(w.legacy);
    await store.put('olddead/mk1', marker('mk1'));
    await store.remove('olddead/mk1'); // an empty marker database, the age already earned
    store.close?.();
    w.journal.map.set(`bugsee-legacy-cleanup:${hashToken(TOK)}`, String(w.clock.now - MIN_AGE));
    expect((await launch(w)).outcome).toBe('deleted');
    expect(await dbNames(w.legacy)).toEqual([]);
  });

  it('a database an older tab creates AFTER this launch listed is read too: its keys keep everything', async () => {
    const w = world();
    await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
    await launch(w);
    w.clock.now += MIN_AGE;
    const lateWriter = async (r: DeadSiblingRecovery) => {
      await drain(r);
      await chunks(w.legacy).put('latewriter/m/9/0', new Uint8Array([1])); // a database that did not exist when listed
    };
    await seedLegacy(w, 'olddead2');
    const { outcome } = await launch(w, {}, lateWriter);
    expect(outcome).toBe('not-drained');
    expect(await chunks(w.legacy).keys('')).toEqual(['latewriter/m/9/0']);
  });

  it('only deletes the databases that exist (a bundle-only legacy leaves the others alone)', async () => {
    const w = world();
    await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
    await launch(w);
    w.clock.now += MIN_AGE;
    expect((await launch(w)).outcome).toBe('deleted');
    expect(await dbNames(w.legacy)).toEqual([]);
  });

  it('a launch with nothing legacy reports nothing and creates nothing', async () => {
    const w = world();
    expect((await launch(w)).outcome).toBeUndefined();
    expect(await dbNames(w.legacy)).toEqual([]);
  });

  it('a launch that keeps its data in the DEFAULT database (no bucket) never deletes it', async () => {
    const w = world();
    await seedLegacy(w);
    const { outcome } = await launch(w, { storageBuckets: null });
    w.clock.now += MIN_AGE;
    await launch(w, { storageBuckets: null });
    expect(outcome).toBeUndefined();
    expect(await dbNames(w.legacy)).toHaveLength(3);
  });

  describe('guard 1: the pass must be clean', () => {
    it('a live OLDER tab holding data: nothing recovered, nothing deleted', async () => {
      const w = world();
      await seedLegacy(w, 'oldlive');
      w.locks.hold('oldlive', 'old');
      const first = await launch(w);
      expect(first.outcome).toBe('live-sibling');
      expect(first.pipeline.enqueue).not.toHaveBeenCalled();
      w.clock.now += 30 * DAY;
      expect((await launch(w)).outcome).toBe('live-sibling');
      expect(await bundles(w.legacy).loadAll()).toHaveLength(1); // the live tab's bundle is intact
    });

    it('a live sibling resets a clock the drained databases had already earned', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      const stamp = [...w.journal.map.keys()].filter((k) => k.startsWith('bugsee-legacy-cleanup:'));
      expect(stamp).toHaveLength(1);
      w.clock.now += 30 * DAY;
      await bundles(w.legacy).put('oldlive/b2', serializeBundle(aBundle('y')));
      w.locks.hold('oldlive', 'old');
      expect((await launch(w)).outcome).toBe('live-sibling');
      expect(CLOCK_KEY(w)).toBeUndefined();
      w.locks.kill('oldlive');
      expect((await launch(w)).outcome).toBe('too-young'); // starts over, even though 30 days passed
      expect(await dbNames(w.legacy)).toHaveLength(1);
    });

    it('a NEW-SDK sibling that is alive and holds data in the legacy database is a live sibling too: its data is not touched', async () => {
      const w = world();
      await bundles(w.legacy).put('newlive/b1', serializeBundle(aBundle('x')));
      w.locks.hold('newlive', 'new');
      await launch(w);
      w.clock.now += MIN_AGE;
      const { outcome, pipeline } = await launch(w);
      expect(outcome).toBe('live-sibling'); // the pass saw it (the held locks alone would have let it through)
      expect(pipeline.enqueue).not.toHaveBeenCalled();
    });

    it('a marker database that cannot be read (a partial load) blocks the delete', async () => {
      const w = world();
      await seedLegacy(w);
      const broken = new Proxy(w.legacy, {
        get(target, key) {
          if (key !== 'open') return Reflect.get(target, key, target);
          return (name: string, ...rest: unknown[]) => {
            if (name !== markerDatabaseName(TOK))
              return (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(
                target,
                name,
                ...rest,
              );
            const request = {} as IDBOpenDBRequest;
            queueMicrotask(() => {
              (request as { error: unknown }).error = new Error('marker database unreadable');
              (request.onerror as () => void)();
            });
            return request;
          };
        },
      }) as IDBFactory;
      vi.stubGlobal('indexedDB', broken);
      const first = await launch(w);
      expect(first.outcome).toBe('incomplete-pass');
      w.clock.now += MIN_AGE;
      expect((await launch(w)).outcome).toBe('incomplete-pass');
    });

    it('a pass that finds a NEW leftover past the age restarts the quiet period instead of deleting', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      await bundles(w.legacy).put('olddead2/b2', serializeBundle(aBundle('late sibling')));
      const second = await launch(w);
      expect(second.outcome).toBe('too-young');
      expect(w.journal.map.get(CLOCK_KEY(w) as string)).toBe(String(w.clock.now));
      expect(await dbNames(w.legacy)).toHaveLength(1);
      w.clock.now += MIN_AGE;
      expect((await launch(w)).outcome).toBe('deleted');
    });

    it('a listing of the default databases that never answers deletes nothing and reports nothing', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      const timers = manualTimers();
      w.legacy.databases = () => {
        void settleThenFire(timers); // the listing is silent: its deadline passes now
        return new Promise(() => {});
      };
      const { outcome } = await launch(w, { journal: timers.options });
      expect(outcome).toBeUndefined();
      expect(await bundles(w.legacy).loadAll()).toHaveLength(1);
    });

    it('a marker database that NEVER answers holds the cleanup back for good: nothing is deleted or reported', async () => {
      const w = world();
      await seedLegacy(w);
      const timers = manualTimers();
      const hung = new Proxy(w.legacy, {
        get(target, key) {
          if (key !== 'open') return Reflect.get(target, key, target);
          return (name: string, ...rest: unknown[]) => {
            if (name !== markerDatabaseName(TOK))
              return (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(
                target,
                name,
                ...rest,
              );
            void settleThenFire(timers); // silent: the journal's deadline passes now
            return {} as IDBOpenDBRequest;
          };
        },
      }) as IDBFactory;
      vi.stubGlobal('indexedDB', hung);
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: { open: () => Promise.resolve({ indexedDB: w.bucket }) },
        locks: w.locks.manager,
        journalStorage: w.journal.storage,
        journal: timers.options,
        deleteDrainedLegacyDatabases: { minAgeMs: 0 },
        now: () => w.clock.now,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: drain,
      });
      const settled = await Promise.race([
        coex.legacyCleanup().then(() => 'settled'),
        turns(50).then(() => 'still waiting'), // a database that never answers never settles it, however many turns pass
      ]);
      expect(settled).toBe('still waiting');
      expect(CLOCK_KEY(w)).toBeUndefined();
      coex.release();
      vi.stubGlobal('indexedDB', w.legacy);
      expect(await dbNames(w.legacy)).toHaveLength(3);
    });

    it('a peer that deleted the databases since this launch listed them: nothing is re-created, and it is reported as gone', async () => {
      const w = world();
      await seedLegacy(w);
      await launch(w);
      w.clock.now += MIN_AGE;
      const real = w.legacy.databases.bind(w.legacy);
      const listed = await real();
      let calls = 0;
      // the launch's own listing (call 1) sees the databases; just before the cleanup's fresh one (call 2) a peer deletes them
      w.legacy.databases = async () => {
        if (++calls === 2)
          for (const db of listed)
            await new Promise<void>((resolve) => {
              const request = w.legacy.deleteDatabase(db.name as string);
              request.onsuccess = () => resolve();
            });
        return real();
      };
      const { outcome } = await launch(w);
      expect(outcome).toBe('gone');
      w.legacy.databases = real;
      expect(await dbNames(w.legacy)).toEqual([]); // nothing re-created
    });

    it('a host whose IndexedDB cannot list databases: the cleanup fails closed and deletes nothing', async () => {
      const w = world();
      await seedLegacy(w);
      const errors: unknown[] = [];
      const real = w.legacy.databases;
      (w.legacy as unknown as { databases?: unknown }).databases = undefined;
      await launch(w, { onError: (e) => errors.push(e) });
      w.clock.now += MIN_AGE;
      expect((await launch(w, { onError: (e) => errors.push(e) })).outcome).toBe('failed');
      w.legacy.databases = real;
      expect((await dbNames(w.legacy)).length).toBeGreaterThan(0); // the seeded databases are still there
      expect(errors.map(String).join()).toContain('ended failed');
    });

    it('a legacy that is a journal entry alone (no database exists) is recovered but has nothing to delete: nothing is reported', async () => {
      const w = world();
      w.journal.map.set(
        `${markerDatabaseName(TOK)}:p:olddead/mk3`,
        `${Date.now()}|${JSON.stringify({ request: { id: 'mk3', source: { type: 'crash' }, report: { type: 'crash' } } })}`,
      );
      const offered: string[] = [];
      const { outcome } = await launch(w, {}, async ({ markers: store }) => {
        offered.push(...store.list().map((m) => String(m.request.id)));
        await drain({
          markers: store,
          captureView: { deletePrefix: async () => {} },
        } as unknown as DeadSiblingRecovery);
      });
      expect(offered).toEqual(['mk3']);
      expect(outcome).toBeUndefined();
    });

    it('a failed recovery of a sibling blocks the delete', async () => {
      const w = world();
      await seedLegacy(w);
      const errors: unknown[] = [];
      const failing = async () => {
        throw new Error('upload failed');
      };
      const first = await launch(w, { onError: (e) => errors.push(e) }, failing);
      expect(first.outcome).toBe('incomplete-pass');
      expect(errors.map(String)).toContain('Error: upload failed');
      w.clock.now += 30 * DAY;
      expect((await launch(w, {}, failing)).outcome).toBe('incomplete-pass');
      expect(await dbNames(w.legacy)).toHaveLength(3);
    });

    it('a marker database that answers only after the journal deadline: the late pass settles it before any delete', async () => {
      const w = world();
      await seedLegacy(w);
      const timers = manualTimers();
      const silent = slowMarkers(w.legacy, timers);
      vi.stubGlobal('indexedDB', silent);
      const errors: unknown[] = [];
      const first = await launch(w, { journal: timers.options, onError: (e) => errors.push(e) });
      expect(timers.passed).toBeGreaterThan(0); // deadlines were driven
      expect(errors.map(String).join()).toContain('did not answer within');
      // The first pass was partial (and owed a late one); the late pass read it in full and delivered, which is also what restarts the clock.
      expect(first.outcome).toBe('too-young');
      w.clock.now += 30 * DAY;
      expect(await dbNames(w.legacy)).toHaveLength(3);
      vi.stubGlobal('indexedDB', w.legacy);
      const final = await launch(w); // the clock the first launch started has run out
      expect(final.outcome).toBe('deleted');
    });

    it('a live sibling seen only by the FIRST of two passes (it died before the late one) still blocks the delete', async () => {
      const w = world();
      await seedLegacy(w);
      w.locks.hold('newlive', 'new');
      await bundles(w.legacy).put('newlive/b9', serializeBundle(aBundle('in flight')));
      const timers = manualTimers();
      const killed = vi.fn(() => w.locks.kill('newlive')); // gone just before the late answer, so before the late pass probes it
      const slow = slowMarkers(w.legacy, timers, killed);
      vi.stubGlobal('indexedDB', slow);
      const { outcome } = await launch(w, { journal: timers.options });
      expect(timers.passed).toBeGreaterThan(0);
      expect(killed).toHaveBeenCalledTimes(1); // the sibling died between the two passes: only the first saw it
      expect(outcome).toBe('live-sibling');
    });

    it('leftovers found only by the LATE pass (hidden by a silent marker database) restart the quiet period, age already earned', async () => {
      const w = world();
      const store = markers(w.legacy);
      await store.put('hidden/mk1', marker('mk1')); // the only trace of the sibling: a marker the first, partial load cannot see
      store.close?.();
      earnedClock(w);
      const timers = manualTimers();
      vi.stubGlobal('indexedDB', slowMarkers(w.legacy, timers));
      const errors: unknown[] = [];
      const { outcome } = await launch(w, {
        journal: timers.options,
        onError: (e) => errors.push(e),
      });
      expect(timers.passed).toBeGreaterThan(0);
      expect(errors.map(String).join()).toContain('did not answer within'); // the marker journal itself timed out
      expect(outcome).toBe('too-young');
      expect(w.journal.map.get(CLOCK_KEY(w) as string)).toBe(String(w.clock.now));
    });

    it('leftovers found only by the FIRST pass restart the quiet period too, after a clean late pass', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x'))); // the trace the first pass finds
      const empty = markers(w.legacy); // an empty (but slow) marker database: owes a late pass that finds nothing
      await empty.put('x/y', marker('y'));
      await empty.remove('x/y');
      empty.close?.();
      earnedClock(w);
      const timers = manualTimers();
      vi.stubGlobal('indexedDB', slowMarkers(w.legacy, timers));
      const errors: unknown[] = [];
      const { outcome } = await launch(w, {
        journal: timers.options,
        onError: (e) => errors.push(e),
      });
      expect(timers.passed).toBeGreaterThan(0);
      expect(errors.map(String).join()).toContain('did not answer within'); // the marker journal itself timed out
      expect(outcome).toBe('too-young');
      expect(w.journal.map.get(CLOCK_KEY(w) as string)).toBe(String(w.clock.now));
    });

    it('an error in the FIRST pass is not forgotten by a clean late pass', async () => {
      const w = world();
      await seedLegacy(w);
      const timers = manualTimers();
      vi.stubGlobal('indexedDB', slowMarkers(w.legacy, timers));
      let calls = 0;
      const failsOnce = async (r: DeadSiblingRecovery) => {
        if (++calls === 1) throw new Error('first pass failed');
        await drain(r);
      };
      const { outcome } = await launch(
        w,
        { journal: timers.options, onError: () => {} },
        failsOnce,
      );
      expect(timers.passed).toBeGreaterThan(0);
      expect(outcome).toBe('incomplete-pass');
    });

    it('a leftover recovery did not remove is NOT drained: nothing is deleted', async () => {
      const w = world();
      await seedLegacy(w);
      const noop = async () => {}; // a recovery that settles nothing
      const first = await launch(w, {}, noop);
      expect(first.outcome).toBe('not-drained');
      w.clock.now += 30 * DAY;
      expect((await launch(w, {}, noop)).outcome).toBe('not-drained');
      expect((await markers(w.legacy).loadAll()).length).toBeGreaterThan(0);
    });

    it('a journaled pending marker (an older tab’s unsynced put) is NOT drained, and is kept', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      w.journal.map.set(
        `${markerDatabaseName(TOK)}:p:olddead/mk7`,
        `${Date.now()}|${JSON.stringify({ request: { id: 'mk7', source: { type: 'crash' }, report: { type: 'crash' } } })}`,
      );
      const first = await launch(w, {}, async () => {});
      expect(first.outcome).toBe('not-drained');
      expect(w.journal.map.has(`${markerDatabaseName(TOK)}:p:olddead/mk7`)).toBe(true);
    });
  });

  describe('guard 2: quiescence right before the delete', () => {
    it('an older tab that appears (instance lock, no bucket companion) after the clock started blocks it', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      w.locks.hold('older', 'old'); // alive, holds nothing yet: invisible to the key scan
      expect((await launch(w)).outcome).toBe('live-sibling');
      expect(await dbNames(w.legacy)).toHaveLength(1);
    });

    it('a NEW-SDK sibling (instance + bucket lock) does not count as an older tab', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      w.locks.hold('newer', 'new');
      expect((await launch(w)).outcome).toBe('deleted');
    });

    it('a write that lands DURING the pass (after it listed the database) keeps the database, and the next launch recovers it', async () => {
      const w = world();
      await seedLegacy(w);
      await launch(w);
      w.clock.now += MIN_AGE;
      await seedLegacy(w, 'olddead2');
      const lateWriter = async (r: DeadSiblingRecovery) => {
        await drain(r);
        await bundles(w.legacy).put('latewriter/b2', serializeBundle(aBundle('written late')));
      };
      const during = await launch(w, {}, lateWriter);
      expect(during.outcome).toBe('not-drained');
      expect(CLOCK_KEY(w)).toBeUndefined();
      expect((await bundles(w.legacy).loadAll()).map(([k]) => k)).toEqual(['latewriter/b2']);
      const next = await launch(w);
      expect(
        (next.pipeline.enqueue as ReturnType<typeof vi.fn>).mock.calls.map(
          (c) => (c[0] as IdentifiedBundle).request.summary,
        ),
      ).toEqual(['written late']);
    });

    it('a host whose Web Locks cannot list held locks does not delete', async () => {
      const w = world();
      w.locks = locksWithQuery(false);
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      expect((await launch(w)).outcome).toBe('unsupported');
      expect(await dbNames(w.legacy)).toHaveLength(1);
    });

    it('a locks.query that throws does not delete either', async () => {
      const w = world();
      const base = w.locks.manager;
      w.locks.manager = {
        ...base,
        request: base.request,
        query: () => Promise.reject(new Error('no')),
      };
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      expect((await launch(w)).outcome).toBe('unsupported');
    });
  });

  describe('guard 3: one cleanup at a time', () => {
    it('a launch that finds the cleanup lock held does not delete', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      w.locks.holdRaw(legacyCleanupLockName(TOK));
      expect((await launch(w)).outcome).toBe('lock-busy');
      expect(await dbNames(w.legacy)).toHaveLength(1);
    });

    it('two launches racing the cleanup: exactly one deletes and nobody throws', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      const errors: unknown[] = [];
      const results = await Promise.all([
        launch(w, { onError: (e) => errors.push(e) }),
        launch(w, { onError: (e) => errors.push(e) }),
      ]);
      const outcomes = results.map((r) => r.outcome).sort();
      expect(outcomes.filter((o) => o === 'deleted')).toHaveLength(1);
      expect(outcomes.every((o) => o === 'deleted' || o === 'lock-busy' || o === 'gone')).toBe(
        true,
      );
      expect(errors).toEqual([]);
      expect(await dbNames(w.legacy)).toEqual([]);
    });
  });

  describe('guard 4: blocked is a failure', () => {
    const openOldConnection = (w: World, onVersionChange?: (db: IDBDatabase) => void) =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = w.legacy.open(coexistenceDatabaseName(TOK), 1);
        request.onsuccess = () => {
          const db = request.result;
          if (onVersionChange !== undefined) db.onversionchange = () => onVersionChange(db);
          resolve(db);
        };
        request.onerror = () => reject(request.error);
      });

    it('an older tab that keeps its connection open blocks the delete: reported, nothing lost, the clock restarted', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      const old = await openOldConnection(w); // ignores versionchange: the old SDK's connection
      const told: string[] = [];
      const { outcome } = await launch(w, { onError: (e) => told.push(String(e)) });
      expect(outcome).toBe('blocked');
      expect(told).toEqual([expect.stringContaining('ended blocked')]); // the field signal
      expect(CLOCK_KEY(w)).toBeUndefined();
      expect(await dbNames(w.legacy)).toContain(coexistenceDatabaseName(TOK));
      old.close(); // the queued delete (the browser's) completes now: documented, not preventable
    });

    it('an older tab that closes on versionchange lets it through', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      await openOldConnection(w, (db) => db.close());
      expect((await launch(w)).outcome).toBe('deleted');
    });

    it('an error from the delete is a failure; a delete that never answers is as queued as a blocked one', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      const aged = async () => {
        await launch(w); // a failed delete restarts the clock: earn it again
        w.clock.now += MIN_AGE;
      };
      await aged();
      const real = w.legacy.deleteDatabase.bind(w.legacy);
      w.legacy.deleteDatabase = () => {
        const request = {} as IDBOpenDBRequest;
        queueMicrotask(() => (request.onerror as () => void)());
        return request;
      };
      expect((await launch(w)).outcome).toBe('failed');
      await aged();
      const timers = manualTimers();
      w.legacy.deleteDatabase = () => {
        nextMacrotask(timers.fire); // never answers: the deadline passes now
        return {} as IDBOpenDBRequest;
      };
      expect((await launch(w, { journal: timers.options })).outcome).toBe('blocked');
      await aged();
      w.legacy.deleteDatabase = () => {
        throw new Error('SecurityError');
      };
      expect((await launch(w)).outcome).toBe('failed');
      w.legacy.deleteDatabase = real;
      expect(await dbNames(w.legacy)).toHaveLength(1);
    });
  });

  describe('guard 5: the age gate needs somewhere to keep its clock', () => {
    it('a page with no localStorage never deletes', async () => {
      const w = world();
      vi.stubGlobal('localStorage', undefined);
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      const noStorage = { journalStorage: undefined };
      await launch(w, noStorage);
      w.clock.now += 30 * DAY;
      expect((await launch(w, noStorage)).outcome).toBe('unsupported');
      expect(await dbNames(w.legacy)).toHaveLength(1);
    });

    it('a localStorage that throws on every call degrades the same way, never throws', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      const angry = {
        length: 0,
        key: () => {
          throw new Error('x');
        },
        getItem: () => {
          throw new Error('x');
        },
        setItem: () => {
          throw new Error('x');
        },
        removeItem: () => {
          throw new Error('x');
        },
      };
      const { outcome } = await launch(w, { journalStorage: angry });
      expect(outcome).toBe('too-young'); // the clock could not be written: it can never be old
      w.clock.now += 30 * DAY;
      expect((await launch(w, { journalStorage: angry })).outcome).toBe('too-young');
      expect(await dbNames(w.legacy)).toHaveLength(1);
    });

    it('a host without Web Locks never deletes', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      const noLocks = { locks: undefined };
      vi.stubGlobal('navigator', {});
      await launch(w, noLocks);
      w.clock.now += 30 * DAY;
      expect((await launch(w, noLocks)).outcome).toBe('unsupported');
    });
  });

  describe('the legacy journal namespace', () => {
    it('after the delete, the legacy tombstones and expired puts are swept; another app’s journal is untouched', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      const legacyNs = markerDatabaseName(TOK);
      w.journal.map.set(`${legacyNs}:t:olddead/gone`, String(w.clock.now));
      w.journal.map.set(`${legacyNs}:p:olddead/stale`, `1|{}`); // expired
      w.journal.map.set('other-app:p:x', '1|{}');
      await launch(w);
      w.clock.now += MIN_AGE;
      expect((await launch(w)).outcome).toBe('deleted');
      expect([...w.journal.map.keys()].sort()).toEqual(['other-app:p:x']);
    });

    it('an older tab that journals a marker AFTER the delete is recovered by the next launch (the database is recreated by its write)', async () => {
      const w = world();
      await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
      await launch(w);
      w.clock.now += MIN_AGE;
      expect((await launch(w)).outcome).toBe('deleted');
      w.journal.map.set(
        `${markerDatabaseName(TOK)}:p:late/mk9`,
        `${w.clock.now}|${JSON.stringify({ request: { id: 'mk9', source: { type: 'crash' }, report: { type: 'crash' } } })}`,
      );
      const offered: string[] = [];
      await launch(w, {}, async ({ markers: store }) => {
        offered.push(...store.list().map((m) => String(m.request.id)));
      });
      expect(offered).toEqual(['mk9']);
    });
  });

  it('a launch released before its passes finish deletes nothing and reports nothing', async () => {
    const w = world();
    await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
    await launch(w);
    w.clock.now += MIN_AGE;
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      storageBuckets: {
        open: () => Promise.resolve({ indexedDB: w.bucket }),
      } as StorageBucketManagerLike,
      locks: w.locks.manager,
      journalStorage: w.journal.storage,
      deleteDrainedLegacyDatabases: { minAgeMs: MIN_AGE },
      now: () => w.clock.now,
    });
    const scan = coex.recoverDeadSiblings({
      uploadPipeline: okPipeline(),
      recoverReportsForSibling: drain,
    });
    coex.release();
    await scan;
    await coex.lateRecovery();
    expect(await coex.legacyCleanup()).toBeUndefined();
    expect(await dbNames(w.legacy)).toHaveLength(1);
  });

  it.each([
    ['NaN', Number.NaN],
    ['negative', -5],
    ['a string', '0' as unknown as number],
  ])('a %s minAgeMs does not switch the age gate off: the default week applies', async (_name, bad) => {
    const w = world();
    await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
    await launch(w, { deleteDrainedLegacyDatabases: { minAgeMs: bad } });
    w.clock.now += 1000;
    expect((await launch(w, { deleteDrainedLegacyDatabases: { minAgeMs: bad } })).outcome).toBe(
      'too-young',
    );
  });

  it('default minimum age is a week', async () => {
    const w = world();
    await bundles(w.legacy).put('olddead/b1', serializeBundle(aBundle('x')));
    await launch(w, { deleteDrainedLegacyDatabases: {} });
    w.clock.now += 7 * DAY - 1;
    expect((await launch(w, { deleteDrainedLegacyDatabases: {} })).outcome).toBe('too-young');
    w.clock.now += 1;
    expect((await launch(w, { deleteDrainedLegacyDatabases: {} })).outcome).toBe('deleted');
  });
});
