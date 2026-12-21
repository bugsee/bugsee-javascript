import 'fake-indexeddb/auto';
import {
  type Bundle,
  type IdentifiedBundle,
  serializeBundle,
  type UploadPipeline,
} from '@bugsee/core';
import { Severity } from '@bugsee/protocol';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createCoexistence, type DeadSiblingRecovery } from './coexistence';
import { type AsyncBlobStore, createIdbBlobStore, createIdbKeyedStore } from './idb';
import { createPersistentReportMarkerStore } from './idb-report-marker-store';
import {
  captureDatabaseName,
  coexistenceDatabaseName,
  instanceLockName,
  markerDatabaseName,
} from './instance-coexistence';
import type { StorageBucketManagerLike } from './storage-bucket';
import { createWebLockLiveness, type LockManagerLike } from './web-lock-liveness';

const TOK = 'app-token';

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

function fakeLocks() {
  const heldForever = new Set<string>();
  const inUse = new Set<string>();
  const manager: LockManagerLike = {
    request(name, options, callback) {
      if (options.ifAvailable) {
        if (heldForever.has(name) || inUse.has(name)) return Promise.resolve(callback(null));
        inUse.add(name);
        return Promise.resolve(callback({ name })).finally(() => inUse.delete(name));
      }
      heldForever.add(name);
      void callback({ name });
      return new Promise<never>(() => {});
    },
  };
  return { manager };
}

const okPipeline = (): UploadPipeline & { enqueue: ReturnType<typeof vi.fn> } => ({
  enqueue: vi.fn(() => Promise.resolve({ ok: true })),
  flush: vi.fn(() => Promise.resolve(true)),
  drop: vi.fn(),
});

/** A fake Storage Bucket manager: its bucket's `indexedDB` is a separate fake database universe. */
function fakeBuckets() {
  const bucketIdb = new IDBFactory();
  const open = vi.fn((_name: string, _options?: unknown) =>
    Promise.resolve({ indexedDB: bucketIdb }),
  );
  return { manager: { open } as StorageBucketManagerLike, open, bucketIdb };
}

const bundleStore = (idb: IDBFactory) =>
  createIdbBlobStore({ databaseName: coexistenceDatabaseName(TOK), indexedDB: idb });
const markerStore = (idb: IDBFactory) =>
  createIdbBlobStore({
    databaseName: markerDatabaseName(TOK),
    storeName: 'markers',
    indexedDB: idb,
  });
const captureStore = (idb: IDBFactory) =>
  createIdbKeyedStore({
    databaseName: captureDatabaseName(TOK),
    storeName: 'capture',
    indexedDB: idb,
  });
const keysOf = (idb: IDBFactory) =>
  bundleStore(idb)
    .loadAll()
    .then((entries) => entries.map(([k]) => k));
const marker = (id: string) =>
  new TextEncoder().encode(
    JSON.stringify({
      generation: 9,
      request: { id, source: { type: 'crash' }, report: { id } },
      attributes: {},
      userIdentifier: null,
    }),
  );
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
/** `idb`, except that `name` reports its open success `ms` late (a slow database). */
const delayOpen = (idb: IDBFactory, name: string, ms: number): IDBFactory =>
  new Proxy(idb, {
    get(target, key, receiver) {
      if (key === 'open') {
        return (dbName: string, ...rest: unknown[]) => {
          const request = (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(
            target,
            dbName,
            ...rest,
          );
          return dbName === name
            ? new Proxy(request, {
                set(req, prop, value) {
                  if (prop === 'onsuccess' && typeof value === 'function') {
                    return Reflect.set(req, prop, (event: unknown) =>
                      setTimeout(() => value.call(req, event), ms),
                    );
                  }
                  return Reflect.set(req, prop, value);
                },
              })
            : request;
        };
      }
      return Reflect.get(target, key, receiver);
    },
  }) as IDBFactory;
const dbNames = async (idb: IDBFactory) => (await idb.databases()).map((d) => d.name).sort();

describe('createCoexistence - Storage Bucket', () => {
  it('writes the bundle queue into the bucket (one well-known name), not the default IndexedDB', async () => {
    const { manager, open, bucketIdb } = fakeBuckets();
    const defaultIdb = globalThis.indexedDB;
    const before = await dbNames(defaultIdb);
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      storageBuckets: manager,
      locks: fakeLocks().manager,
    });
    await coex.bundleStore?.put('b1', new Uint8Array([1]));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0]).toBe('bugsee');
    expect(await keysOf(bucketIdb)).toEqual([`${coex.instanceId}/b1`]);
    expect(await dbNames(defaultIdb)).toEqual(before); // nothing created in the page's own storage
    coex.release();
  });

  it('puts the capture-chunk and marker views in the bucket too', async () => {
    const { manager, bucketIdb } = fakeBuckets();
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      storageBuckets: manager,
      locks: fakeLocks().manager,
    });
    await coex.captureView?.put('m/9/0', new Uint8Array([1]));
    await coex.markerView?.put('mk', marker('mk'));
    expect((await captureStore(bucketIdb).keys('')).length).toBe(1);
    expect((await markerStore(bucketIdb).loadAll()).length).toBe(1);
    coex.release();
  });

  it('every instance opens the SAME bucket, so a later launch recovers a dead one’s bundle from it', async () => {
    const { manager, open } = fakeBuckets();
    const first = createCoexistence({
      appToken: TOK,
      persist: true,
      storageBuckets: manager,
      locks: fakeLocks().manager,
    });
    await first.bundleStore?.put('b1', serializeBundle(aBundle('from the dead tab')));
    // a new tab, whose Web Locks show no holder for the first one's lock: it is dead
    const noHolders: LockManagerLike = {
      request: (name, options, cb) =>
        options.ifAvailable ? Promise.resolve(cb({ name })) : new Promise<never>(() => {}),
    };
    const second = createCoexistence({
      appToken: TOK,
      persist: true,
      storageBuckets: manager,
      locks: noHolders,
    });
    const pipeline = okPipeline();
    await second.recoverDeadSiblings({ uploadPipeline: pipeline });
    expect(open.mock.calls.map((c) => c[0])).toEqual(['bugsee', 'bugsee']);
    expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
    expect((pipeline.enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe(
      'from the dead tab',
    );
    first.release();
    second.release();
  });

  it('does not open a bucket for an injected indexedDB, nor with storageBuckets: null', async () => {
    const { manager, open } = fakeBuckets();
    const injected = createCoexistence({
      appToken: TOK,
      persist: true,
      indexedDB: new IDBFactory(),
      storageBuckets: manager,
      locks: fakeLocks().manager,
    });
    vi.stubGlobal('navigator', { storageBuckets: manager }); // present, yet opted out
    const optedOut = createCoexistence({
      appToken: TOK,
      persist: true,
      storageBuckets: null,
      locks: fakeLocks().manager,
    });
    await injected.bundleStore?.put('b', new Uint8Array([1]));
    vi.unstubAllGlobals();
    await optedOut.bundleStore?.put('b', new Uint8Array([1]));
    expect(open).not.toHaveBeenCalled();
    expect((await keysOf(globalThis.indexedDB)).length).toBeGreaterThan(0); // the opt-out used the default store
    injected.release();
    optedOut.release();
  });

  it('a bucket that will not open fails this launch’s stores, telling onError, and writes NOTHING to the default IndexedDB', async () => {
    const onError = vi.fn();
    const denied = new Error('denied');
    const before = await dbNames(globalThis.indexedDB);
    const coex = createCoexistence({
      appToken: `${TOK}-denied`,
      persist: true,
      storageBuckets: { open: () => Promise.reject(denied) },
      onError,
      locks: fakeLocks().manager,
    });
    await expect(coex.bundleStore?.put('b1', new Uint8Array([1]))).rejects.toBe(denied);
    expect(onError).toHaveBeenCalledWith(denied);
    expect(await dbNames(globalThis.indexedDB)).toEqual(before);
    coex.release();
  });

  it('a bucket that will not open, with no store ever touched, leaks no unhandled rejection', async () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => seen.push(reason);
    const proc = (
      globalThis as unknown as {
        process: {
          on(e: string, f: (r: unknown) => void): void;
          off(e: string, f: (r: unknown) => void): void;
        };
      }
    ).process;
    proc.on('unhandledRejection', listener);
    const coex = createCoexistence({
      appToken: `${TOK}-untouched`,
      persist: false,
      captureRecovery: true,
      storageBuckets: { open: () => Promise.reject(new Error('denied')) },
      onError: () => {},
      locks: fakeLocks().manager,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    proc.off('unhandledRejection', listener);
    expect(seen).toEqual([]);
    coex.release();
  });
});

describe('createCoexistence - migration from the default IndexedDB', () => {
  it('uploads a bundle a dead tab of an older SDK left in the DEFAULT database, and removes it from there', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      await bundleStore(legacy).put(
        'olddead/b1',
        serializeBundle(aBundle('queued before the upgrade')),
      );
      const { manager, bucketIdb } = fakeBuckets();
      await bundleStore(bucketIdb).put(
        'newdead/b2',
        serializeBundle(aBundle('queued in the bucket')),
      );
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: manager,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
      await coex.lateRecovery();
      const summaries = pipeline.enqueue.mock.calls
        .map((c) => (c[0] as Bundle).request.summary)
        .sort();
      expect(summaries).toEqual(['queued before the upgrade', 'queued in the bucket']);
      expect(await keysOf(legacy)).toEqual([]);
      expect(await keysOf(bucketIdb)).toEqual([]);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never touches a LIVE sibling’s default-database data (an older tab still running)', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const locks = fakeLocks();
      createWebLockLiveness(locks.manager).holdSelf(instanceLockName(TOK, 'oldlive'));
      await bundleStore(legacy).put('oldlive/b1', serializeBundle(aBundle('in flight')));
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: fakeBuckets().manager,
        locks: locks.manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
      await coex.lateRecovery();
      expect(pipeline.enqueue).not.toHaveBeenCalled();
      expect(await keysOf(legacy)).toEqual(['oldlive/b1']);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recovers a dead tab’s capture chunks and markers from the default database too', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      await markerStore(legacy).put('olddead/mk1', marker('mk1'));
      await captureStore(legacy).put('olddead/m/9/0', new Uint8Array([1]));
      const recovered: string[] = [];
      const coex = createCoexistence({
        appToken: TOK,
        persist: false,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: ({ markers, captureView }: DeadSiblingRecovery) => {
          recovered.push(
            markers
              .list()
              .map((m) => m.request.id)
              .join(','),
          );
          return captureView.keys('').then((keys) => {
            recovered.push(`chunks:${keys.length}`);
          });
        },
      });
      await coex.lateRecovery();
      expect(recovered).toEqual(['mk1', 'chunks:1']);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('creates no database in the default IndexedDB on a fresh install (nothing legacy to look at)', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: okPipeline() });
      await coex.lateRecovery();
      expect(await dbNames(legacy)).toEqual([]);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens no legacy stores for a launch that already released, and closes them on release', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const seed = bundleStore(legacy);
      await seed.put('olddead/b1', serializeBundle(aBundle('x')));
      seed.close?.();
      const released = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
      });
      released.release();
      const pipeline = okPipeline();
      await released.recoverDeadSiblings({ uploadPipeline: pipeline });
      expect(pipeline.enqueue).not.toHaveBeenCalled();

      const markers = markerStore(legacy);
      const chunks = captureStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      markers.close?.();
      chunks.close?.();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: () => Promise.resolve(),
      });
      await coex.lateRecovery();
      coex.release(); // closes the legacy connections: deleting the databases must not block
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const name of [
        coexistenceDatabaseName(TOK),
        captureDatabaseName(TOK),
        markerDatabaseName(TOK),
      ]) {
        await new Promise<void>((resolve, reject) => {
          const request = legacy.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error(`${name} stayed open`));
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('createCoexistence - migration with the marker journal', () => {
  const run = async (
    legacy: IDBFactory,
    journal: ReturnType<typeof memoryStorage>,
    buckets = fakeBuckets(),
  ) => {
    vi.stubGlobal('indexedDB', legacy);
    const offered: Array<{ markers: string[]; chunks: number }> = [];
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      storageBuckets: buckets.manager,
      locks: fakeLocks().manager,
      journalStorage: journal.storage,
    });
    await coex.recoverDeadSiblings({
      uploadPipeline: okPipeline(),
      recoverReportsForSibling: async ({ markers, captureView }: DeadSiblingRecovery) => {
        const ids = markers.list().map((m) => String(m.request.id));
        offered.push({ markers: ids, chunks: (await captureView.keys('')).length });
        for (const id of ids) markers.remove(id); // what core's recoverReports does once the incident is delivered
      },
    });
    await coex.lateRecovery(); // the default-database pass runs alongside, and is covered by this
    coex.release();
    return offered;
  };

  it('an older tab’s journaled marker is recovered against the capture data it left in the DEFAULT database, once', async () => {
    const legacy = new IDBFactory();
    try {
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const journal = memoryStorage();
      const mk = JSON.stringify({
        request: { id: 'mk1', source: { type: 'crash' }, report: { type: 'crash' } },
      });
      journal.map.set(`${markerDatabaseName(TOK)}:p:olddead/mk1`, `${Date.now()}|${mk}`);
      const offered = await run(legacy, journal);
      expect(offered).toEqual([{ markers: ['mk1'], chunks: 1 }]); // not rebuilt from an empty bucket
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a marker the older tab delivered (committed, tombstone still journaled) is not rebuilt from the default database', async () => {
    const legacy = new IDBFactory();
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const journal = memoryStorage();
      journal.map.set(`${markerDatabaseName(TOK)}:t:olddead/mk1`, String(Date.now()));
      const offered = await run(legacy, journal);
      expect(offered.flatMap((o) => o.markers)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hydrating this launch’s own marker view first does not clear an older tab’s tombstone for the default database', async () => {
    const legacy = new IDBFactory();
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const journal = memoryStorage();
      journal.map.set(`${markerDatabaseName(TOK)}:t:olddead/mk1`, String(Date.now()));
      vi.stubGlobal('indexedDB', legacy);
      const coex = createCoexistence({
        appToken: TOK,
        persist: false,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: journal.storage,
      });
      // what launch does at startup: hydrate the own marker view (a full load of the BUCKET database)
      const own = createPersistentReportMarkerStore(coex.markerView as AsyncBlobStore);
      await own.hydration;
      const offered: string[] = [];
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: ({ markers }: DeadSiblingRecovery) => {
          offered.push(...markers.list().map((m) => String(m.request.id)));
          return Promise.resolve();
        },
      });
      await coex.lateRecovery();
      expect(offered).toEqual([]);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a default marker database that was silent at the journal deadline is recovered again once it answers', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', delayOpen(legacy, markerDatabaseName(TOK), 60)); // answers after the deadline
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const coex = createCoexistence({
        appToken: TOK,
        persist: false,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
        // the deadline passes before IndexedDB answers: the first pass sees a partial list
        journal: { setTimer: (run) => (queueMicrotask(run), 0), clearTimer: () => {} },
      });
      const recover = vi.fn(() => Promise.resolve());
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: recover,
      });
      await coex.lateRecovery();
      expect(recover).toHaveBeenCalledTimes(2); // the partial pass, then the full one
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const name of [captureDatabaseName(TOK), markerDatabaseName(TOK)]) {
        await new Promise<void>((resolve, reject) => {
          const request = legacy.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error(`${name} stayed open after the late pass`));
        });
      }
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a default database that never answers does not hold the bucket’s recovery', async () => {
    const { manager, bucketIdb } = fakeBuckets();
    await bundleStore(bucketIdb).put('newdead/b1', serializeBundle(aBundle('from the bucket')));
    const hung = {
      databases: () => Promise.resolve([{ name: coexistenceDatabaseName(TOK), version: 1 }]),
      open: () => ({}) as IDBOpenDBRequest, // never fires an event
    } as unknown as IDBFactory;
    vi.stubGlobal('indexedDB', hung);
    try {
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: manager,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recovers an older tab whose only trace is its journaled marker (never committed), against its default-database capture data', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const journal = memoryStorage();
      const mk = JSON.stringify({
        request: { id: 'mk1', source: { type: 'crash' }, report: { type: 'crash' } },
      });
      journal.map.set(`${markerDatabaseName(TOK)}:p:olddead/mk1`, `${Date.now()}|${mk}`);
      const offered = await run(legacy, journal);
      expect(offered).toEqual([{ markers: ['mk1'], chunks: 1 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an older launch whose IndexedDB never opened left only a journaled marker: it is still offered', async () => {
    const legacy = new IDBFactory(); // no SDK database at all
    try {
      const journal = memoryStorage();
      const mk = JSON.stringify({
        request: { id: 'mk1', source: { type: 'crash' }, report: { type: 'crash' } },
      });
      journal.map.set(`${markerDatabaseName(TOK)}:p:olddead/mk1`, `${Date.now()}|${mk}`);
      const offered = await run(legacy, journal);
      expect(offered).toEqual([{ markers: ['mk1'], chunks: 0 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['an expired put', `${Date.now() - 8 * 24 * 60 * 60 * 1000}|{}`],
    ['an unstamped put', '{}'],
  ])('%s in the older journal brings no legacy stores (the journal sweeps it)', async (_name, value) => {
    const legacy = new IDBFactory();
    try {
      const journal = memoryStorage();
      journal.map.set(`${markerDatabaseName(TOK)}:p:olddead/mk1`, value);
      await run(legacy, journal);
      expect(await dbNames(legacy)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an unreadable journal storage costs nothing else: the default bundle queue is still recovered', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const seed = bundleStore(legacy);
      await seed.put('olddead/b1', serializeBundle(aBundle('still delivered')));
      seed.close?.();
      const throwing = {
        get length(): number {
          throw new Error('blocked');
        },
        key: () => null,
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      };
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: throwing,
        onError: () => {},
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: pipeline,
        recoverReportsForSibling: () => Promise.resolve(),
      });
      await coex.lateRecovery();
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a journal holding only the bucket namespace, or other keys, does not bring the legacy stores', async () => {
    const legacy = new IDBFactory();
    try {
      const journal = memoryStorage();
      journal.map.set('unrelated', 'x');
      journal.map.set(`${markerDatabaseName(TOK)}:bucket:p:newdead/mk1`, `${Date.now()}|{}`);
      await run(legacy, journal);
      expect(await dbNames(legacy)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an id only the journal knows (its marker is in the bucket) is left to the bucket pass', async () => {
    const legacy = new IDBFactory();
    try {
      const chunks = captureStore(legacy);
      await chunks.put('other/m/9/0', new Uint8Array([1])); // makes the legacy database exist
      chunks.close?.();
      const journal = memoryStorage();
      const mk = JSON.stringify({
        request: { id: 'mk1', source: { type: 'crash' }, report: { type: 'crash' } },
      });
      journal.map.set(`${markerDatabaseName(TOK)}:bucket:p:newdead/mk1`, `${Date.now()}|${mk}`);
      const buckets = fakeBuckets();
      const inBucket = captureStore(buckets.bucketIdb);
      await inBucket.put('newdead/m/9/0', new Uint8Array([1]));
      inBucket.close?.();
      const offered = await run(legacy, journal, buckets);
      // `other` (capture only, in the default database) and `newdead` (journal only): each recovered exactly once
      expect(offered.map((o) => o.markers.join()).sort()).toEqual(['', 'mk1']);
      expect(offered.find((o) => o.markers.length > 0)?.chunks).toBe(1); // against the bucket's own capture data
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('createCoexistence - bucket edge cases', () => {
  it('still recovers a default-database leftover when the bucket will not open', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const seed = bundleStore(legacy);
      await seed.put('olddead/b1', serializeBundle(aBundle('left by the older SDK')));
      seed.close?.();
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: { open: () => Promise.reject(new Error('denied')) },
        onError: () => {},
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
      await coex.lateRecovery();
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens only the legacy databases the default IndexedDB holds', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const seed = bundleStore(legacy);
      await seed.put('olddead/b1', serializeBundle(aBundle('x')));
      seed.close?.();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: okPipeline() });
      await coex.lateRecovery();
      expect(await dbNames(legacy)).toEqual([coexistenceDatabaseName(TOK)]);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const legacyLaunch = () =>
    createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      storageBuckets: fakeBuckets().manager,
      locks: fakeLocks().manager,
      journalStorage: memoryStorage().storage,
    });

  it('the scan has settled the default database’s markers before it returns (an outside queue is reconciled against them)', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const reconcile = vi.fn((_markers: unknown, _complete: boolean) =>
        Promise.resolve(new Set<string>()),
      );
      const coex = legacyLaunch();
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        reconcileOwnQueue: reconcile,
        recoverReportsForSibling: () => Promise.resolve(),
      });
      expect(reconcile).toHaveBeenCalledTimes(1); // without awaiting lateRecovery()
      await coex.lateRecovery();
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recovers from a default database that holds only the marker database', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const offered: string[] = [];
      const coex = legacyLaunch();
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: ({ markers: seen }: DeadSiblingRecovery) => {
          offered.push(...seen.list().map((m) => String(m.request.id)));
          return Promise.resolve();
        },
      });
      await coex.lateRecovery();
      expect(offered).toEqual(['mk1']);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('closes the default database connections once their pass is done (no release needed)', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const seed = bundleStore(legacy);
      await seed.put('olddead/b1', serializeBundle(aBundle('x')));
      seed.close?.();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: okPipeline() });
      await coex.lateRecovery();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise<void>((resolve, reject) => {
        const request = legacy.deleteDatabase(coexistenceDatabaseName(TOK));
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('a connection stayed open'));
      });
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('runs no second pass over the default database when there is no bucket (opt-out)', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const recover = vi.fn(() => Promise.resolve()); // leaves the marker pending: a second pass would offer it again
      const coex = createCoexistence({
        appToken: TOK,
        persist: false,
        captureRecovery: true,
        storageBuckets: null,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: recover,
      });
      await coex.lateRecovery();
      expect(recover).toHaveBeenCalledTimes(1);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('creates no legacy bundle database when only the default capture database exists', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: () => Promise.resolve(),
      });
      await coex.lateRecovery();
      expect(await dbNames(legacy)).not.toContain(coexistenceDatabaseName(TOK));
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('with an integrator-owned queue, the scan waits for the default database’s whole first pass (no deadline)', async () => {
    const legacy = new IDBFactory();
    // the default capture database answers late: past the (immediate) journal deadline
    const slow = new Proxy(legacy, {
      get(target, key, receiver) {
        if (key === 'open') {
          return (name: string, ...rest: unknown[]) => {
            const request = (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(
              target,
              name,
              ...rest,
            );
            return name === captureDatabaseName(TOK)
              ? new Proxy(request, {
                  set(req, prop, value) {
                    if (prop === 'onsuccess' && typeof value === 'function') {
                      // the success is delivered late: the receiver sees it 100 ms after IndexedDB produced it
                      return Reflect.set(req, prop, (event: unknown) =>
                        setTimeout(() => value.call(req, event), 100),
                      );
                    }
                    return Reflect.set(req, prop, value);
                  },
                })
              : request;
          };
        }
        return Reflect.get(target, key, receiver);
      },
    }) as IDBFactory;
    vi.stubGlobal('indexedDB', slow);
    try {
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const reconcile = vi.fn((_m: unknown, _c: boolean) => Promise.resolve(new Set<string>()));
      const coex = createCoexistence({
        appToken: TOK,
        persist: false,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
        journal: { setTimer: (run) => (queueMicrotask(run), 0), clearTimer: () => {} },
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        reconcileOwnQueue: reconcile,
        recoverReportsForSibling: () => Promise.resolve(),
      });
      expect(reconcile).toHaveBeenCalled(); // reconciled BEFORE the scan returned
      await coex.lateRecovery();
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a default IndexedDB that never even lists its databases does not hold the bucket’s recovery', async () => {
    const { manager, bucketIdb } = fakeBuckets();
    await bundleStore(bucketIdb).put('newdead/b1', serializeBundle(aBundle('from the bucket')));
    vi.stubGlobal('indexedDB', { databases: () => new Promise(() => {}), open: () => ({}) });
    try {
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: manager,
        locks: fakeLocks().manager,
        journal: { setTimer: (run) => (queueMicrotask(run), 0), clearTimer: () => {} },
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a quick default-database pass returns the scan at once (the deadline is only a bound) and clears its timer', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const seed = bundleStore(legacy);
      await seed.put('olddead/b1', serializeBundle(aBundle('x')));
      seed.close?.();
      const armed: number[] = [];
      const cleared: unknown[] = [];
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        // a deadline that never fires: only the pass itself can end the wait
        journal: {
          setTimer: (_run, ms) => (armed.push(ms), armed.length),
          clearTimer: (handle) => cleared.push(handle),
        },
      });
      const pipeline = okPipeline();
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      expect(armed.length).toBeGreaterThan(0);
      expect(cleared.length).toBe(armed.length);
      await coex.lateRecovery();
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a default database listing that never answers is bounded for an integrator-owned queue too (5 deadlines), and a bounded launch (1)', async () => {
    const hanging = { databases: () => new Promise<never>(() => {}), open: () => ({}) };
    vi.stubGlobal('indexedDB', hanging);
    try {
      for (const [owned, expectedMs] of [
        [true, 5000],
        [false, 1000],
      ] as const) {
        const armed: number[] = [];
        const coex = createCoexistence({
          appToken: TOK,
          persist: true,
          storageBuckets: fakeBuckets().manager,
          locks: fakeLocks().manager,
          // fires the deadline at once, recording the delay it was armed with
          journal: {
            loadTimeoutMs: 1000,
            setTimer: (run, ms) => (armed.push(ms), queueMicrotask(run), 0),
            clearTimer: () => {},
          },
        });
        const reconcile = vi.fn((_markers: unknown, _complete?: boolean) =>
          Promise.resolve(new Set<string>()),
        );
        const incomplete = vi.fn();
        await coex.recoverDeadSiblings({
          uploadPipeline: okPipeline(),
          scanIncomplete: incomplete,
          ...(owned ? { reconcileOwnQueue: reconcile } : {}),
        });
        expect(armed).toContain(expectedMs);
        // an owned queue is told the scan is INCOMPLETE (a dedicated signal, never a per-sibling reconcile call)
        expect(incomplete).toHaveBeenCalledTimes(owned ? 1 : 0);
        expect(reconcile).not.toHaveBeenCalled();
        await coex.lateRecovery();
        coex.release();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an integrator-owned queue is NOT told the legacy markers are partial when the listing answered (nothing there)', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const reconcile = vi.fn((_markers: unknown, _complete?: boolean) =>
        Promise.resolve(new Set<string>()),
      );
      const incomplete = vi.fn();
      const coex = legacyLaunch();
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        reconcileOwnQueue: reconcile,
        scanIncomplete: incomplete,
      });
      await coex.lateRecovery();
      expect(reconcile).not.toHaveBeenCalled();
      expect(incomplete).not.toHaveBeenCalled(); // the listing answered: the scan is complete
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a timed-out listing opens nothing on the default database even when the journal holds an entry', async () => {
    const opened: string[] = [];
    vi.stubGlobal('indexedDB', {
      databases: () => new Promise<never>(() => {}),
      open: (name: string) => (opened.push(name), {}),
    });
    try {
      const storage = memoryStorage();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: storage.storage,
        journal: { setTimer: (run) => (queueMicrotask(run), 0), clearTimer: () => {} },
      });
      storage.storage.setItem(`${markerDatabaseName(TOK)}:p:k1`, `${Date.now()}|{}`);
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        reconcileOwnQueue: () => Promise.resolve(new Set<string>()),
      });
      expect(opened).toEqual([]);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['an integrator-owned queue', true],
    ['a bounded launch', false],
  ])('a timed-out listing still recovers a marker only the localStorage journal holds (%s; a late listing answer changes nothing)', async (_label, owned) => {
    const opened: string[] = [];
    let answer: (names: Array<{ name: string }>) => void = () => {};
    vi.stubGlobal('indexedDB', {
      databases: () => new Promise((resolve) => (answer = resolve)),
      open: (name: string) => (opened.push(name), {}),
    });
    try {
      const storage = memoryStorage();
      const journalKey = `${markerDatabaseName(TOK)}:p:olddead/mk1`;
      const text = new TextDecoder().decode(marker('mk1'));
      // a tombstone of a marker the unopened database may still hold: a PARTIAL load must leave it hiding that marker
      const oldTombstone = `${markerDatabaseName(TOK)}:t:olddead/zz`;
      storage.storage.setItem(oldTombstone, String(Date.now()));
      storage.storage.setItem(journalKey, `${Date.now()}|${text}`);
      const told: unknown[] = [];
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: storage.storage,
        onError: (error) => told.push(error),
        journal: { setTimer: (run) => (queueMicrotask(run), 0), clearTimer: () => {} },
      });
      const offered: string[] = [];
      const incomplete = vi.fn();
      const completes: boolean[] = [];
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        scanIncomplete: incomplete,
        ...(owned
          ? {
              reconcileOwnQueue: (_markers: unknown, complete: boolean) => (
                completes.push(complete), Promise.resolve(new Set<string>())
              ),
            }
          : {}),
        recoverReportsForSibling: async ({ markers: seen, captureView }) => {
          for (const m of seen.list()) {
            offered.push(String(m.request.id));
          }
          expect(await captureView.keys('')).toEqual([]);
          expect(await captureView.readPrefix('')).toEqual([]);
          seen.remove('mk1'); // retired (delivered): the database that may still hold it was never reached
          await new Promise((resolve) => setTimeout(resolve, 2)); // its refused delete is told (once), then another error follows
          throw new Error('boom');
        },
      });
      // the listing answers late, naming every database: nothing may be opened for it now
      answer([
        { name: coexistenceDatabaseName(TOK) },
        { name: captureDatabaseName(TOK) },
        { name: markerDatabaseName(TOK) },
      ]);
      await coex.lateRecovery();
      expect(offered).toEqual(['mk1']);
      expect(incomplete).toHaveBeenCalledTimes(owned ? 1 : 0);
      expect(told.map(String)).toContain('Error: boom'); // an error after the stand-in's is still passed on
      expect(told.filter((e) => String(e).includes('is not opened')).length).toBe(1); // the unopened stand-in is told once, however many loads and retires touched it
      expect(completes).toEqual(owned ? [false] : []); // the journal-only sibling's list is partial
      expect(opened).toEqual([]); // the hung database was never opened
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(storage.map.has(oldTombstone)).toBe(true);
      // the retire left a tombstone that is NOT cleared (its delete was never confirmed), so the marker the database may hold stays hidden
      expect(storage.map.has(`${markerDatabaseName(TOK)}:t:olddead/mk1`)).toBe(true);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a timed-out listing with an empty journal recovers nothing', async () => {
    vi.stubGlobal('indexedDB', { databases: () => new Promise<never>(() => {}), open: () => ({}) });
    try {
      const told: unknown[] = [];
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
        onError: (error) => told.push(error),
        journal: { setTimer: (run) => (queueMicrotask(run), 0), clearTimer: () => {} },
      });
      const recover = vi.fn(() => Promise.resolve());
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: recover,
      });
      expect(recover).not.toHaveBeenCalled();
      expect(told.map(String).join()).not.toContain('is not opened'); // no stand-in was built
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a launch without capture recovery leaves the default capture and marker databases alone', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const before = await dbNames(legacy);
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: false,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: okPipeline() });
      await coex.lateRecovery();
      expect(await dbNames(legacy)).toEqual(before); // no empty marker database created
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a default-database pass that outlives its launch starts no upload after release()', async () => {
    const legacy = new IDBFactory();
    const seed = bundleStore(legacy);
    await seed.put('olddead/b1', serializeBundle(aBundle('too late')));
    seed.close?.();
    // the default bundle database answers 100 ms late: past the (immediate) deadline, and past the release below
    vi.stubGlobal('indexedDB', delayOpen(legacy, coexistenceDatabaseName(TOK), 100));
    try {
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journal: { setTimer: (run) => (queueMicrotask(run), 0), clearTimer: () => {} },
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline }); // returns at the deadline
      coex.release();
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(pipeline.enqueue).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a pass already running when the launch is released uploads nothing more, and keeps what is left', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const seed = bundleStore(legacy);
      await seed.put('olddead/b1', serializeBundle(aBundle('one')));
      await seed.put('olddead/b2', serializeBundle(aBundle('two')));
      seed.close?.();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
      });
      const enqueue = vi.fn(() => {
        coex.release(); // the launch stops while this upload is in flight
        return Promise.resolve({ ok: true });
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: { enqueue, flush: () => Promise.resolve(true), drop: vi.fn() },
      });
      await coex.lateRecovery();
      expect(enqueue).toHaveBeenCalledTimes(1); // the second bundle was never handed over
      expect((await keysOf(legacy)).length).toBe(1); // and stays for the next launch
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a launch released while its outside queue is reconciled does not start the marker leg', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const coex = legacyLaunch();
      const recover = vi.fn(() => Promise.resolve());
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        reconcileOwnQueue: () => {
          coex.release();
          return Promise.resolve(new Set<string>());
        },
        recoverReportsForSibling: recover,
      });
      await coex.lateRecovery();
      expect(recover).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a launch released while a dead sibling’s bundles are replayed does not reconcile its outside queue', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const bundles = bundleStore(legacy);
      await bundles.put('olddead/b1', serializeBundle(aBundle('staged')));
      bundles.close?.();
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: fakeBuckets().manager,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
      });
      const reconcile = vi.fn((_m: unknown, _c: boolean) => Promise.resolve(new Set<string>()));
      await coex.recoverDeadSiblings({
        uploadPipeline: {
          enqueue: () => {
            coex.release(); // the launch stops while the staged bundle is uploading
            return Promise.resolve({ ok: true });
          },
          flush: () => Promise.resolve(true),
          drop: vi.fn(),
        },
        reconcileOwnQueue: reconcile,
        recoverReportsForSibling: () => Promise.resolve(),
      });
      await coex.lateRecovery();
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a default listing that fails finds no legacy databases and creates none', async () => {
    const { manager, bucketIdb } = fakeBuckets();
    await bundleStore(bucketIdb).put('newdead/b1', serializeBundle(aBundle('from the bucket')));
    const created: string[] = [];
    vi.stubGlobal('indexedDB', {
      databases: () => Promise.reject(new Error('listing failed')),
      open: (name: string) => {
        created.push(name);
        return {};
      },
    });
    try {
      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        storageBuckets: manager,
        locks: fakeLocks().manager,
        journalStorage: memoryStorage().storage,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
      await coex.lateRecovery();
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      expect(created).toEqual([]);
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps durable capture going when the bucket is deleted mid-session (the store reopens through a fresh bucket)', async () => {
    const live = new IDBFactory();
    // a factory taken from a bucket that has since been deleted: every open fails for good
    const dead = {
      open: () => {
        const listeners: Array<() => void> = [];
        const request = {
          error: new DOMException('gone', 'UnknownError'),
          onerror: null as null | (() => void),
          addEventListener: (type: string, run: () => void) => {
            if (type === 'error') listeners.push(run);
          },
        };
        queueMicrotask(() => {
          request.onerror?.();
          for (const run of listeners) run();
        });
        return request as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;
    const open = vi
      .fn()
      .mockResolvedValueOnce({ indexedDB: dead })
      .mockResolvedValue({ indexedDB: live });
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      storageBuckets: { open },
      onError: () => {},
      locks: fakeLocks().manager,
      journalStorage: memoryStorage().storage,
    });
    await expect(coex.captureView?.put('m/9/0', new Uint8Array([1]))).rejects.toThrow();
    await coex.captureView?.put('m/9/1', new Uint8Array([2])); // the next write asks the bucket again
    expect(open).toHaveBeenCalledTimes(2);
    expect((await captureStore(live).keys('')).length).toBe(1);
    coex.release();
  });

  it('hands the marker leg a pipeline that refuses everything once the launch is released', async () => {
    const legacy = new IDBFactory();
    vi.stubGlobal('indexedDB', legacy);
    try {
      const markers = markerStore(legacy);
      await markers.put('olddead/mk1', marker('mk1'));
      markers.close?.();
      const chunks = captureStore(legacy);
      await chunks.put('olddead/m/9/0', new Uint8Array([1]));
      chunks.close?.();
      const coex = legacyLaunch();
      const live = okPipeline();
      const results: unknown[] = [];
      await coex.recoverDeadSiblings({
        uploadPipeline: live,
        recoverReportsForSibling: async ({ uploadPipeline }: DeadSiblingRecovery) => {
          const bundle = aBundle('x');
          results.push(await uploadPipeline.enqueue(bundle));
          coex.release();
          results.push(await uploadPipeline.enqueue(bundle));
          await uploadPipeline.flush();
          uploadPipeline.drop('retention_expired', 'issue');
        },
      });
      await coex.lateRecovery();
      expect(results).toEqual([{ ok: true }, { ok: false }]);
      expect(live.enqueue).toHaveBeenCalledTimes(1);
      expect(live.flush).toHaveBeenCalledTimes(1);
      expect(live.drop).toHaveBeenCalledWith('retention_expired', 'issue');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens no bucket for a launch with no durable stores', async () => {
    const { manager, open } = fakeBuckets();
    const none = createCoexistence({ appToken: TOK, persist: false, storageBuckets: manager });
    const overridden = createCoexistence({
      appToken: TOK,
      persist: true,
      bundleOverride: {
        put: () => Promise.resolve(),
        list: () => [],
        read: () => undefined,
        remove: () => {},
      },
      storageBuckets: manager,
    });
    await new Promise((resolve) => setTimeout(resolve, 0)); // the open starts a microtask after construction
    expect(open).not.toHaveBeenCalled();
    none.release();
    overridden.release();
  });
});
