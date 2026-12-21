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
import { createIdbBlobStore, createIdbKeyedStore } from './idb';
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

  it('falls back to the default IndexedDB, telling onError, when the bucket will not open', async () => {
    const onError = vi.fn();
    const denied = new Error('denied');
    const coex = createCoexistence({
      appToken: `${TOK}-fallback`,
      persist: true,
      storageBuckets: { open: () => Promise.reject(denied) },
      onError,
      locks: fakeLocks().manager,
    });
    await coex.bundleStore?.put('b1', new Uint8Array([1]));
    expect(onError).toHaveBeenCalledWith(denied);
    const stored = await createIdbBlobStore({
      databaseName: coexistenceDatabaseName(`${TOK}-fallback`),
    }).loadAll();
    expect(stored.map(([k]) => k)).toEqual([`${coex.instanceId}/b1`]);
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
