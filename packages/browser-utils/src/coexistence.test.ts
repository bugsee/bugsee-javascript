import 'fake-indexeddb/auto';
import {
  type Bundle,
  type IdentifiedBundle,
  legacyMarkerKey,
  recoverReports,
  serializeBundle,
  type UploadPipeline,
} from '@bugsee/core';
import { Severity } from '@bugsee/protocol';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCoexistence, type DeadSiblingRecovery } from './coexistence';
import {
  type AsyncBlobStore,
  type AsyncKeyedStore,
  createIdbBlobStore,
  createIdbKeyedStore,
} from './idb';
import { createIdbChunkBackend } from './idb-chunk-backend';
import {
  captureDatabaseName,
  coexistenceDatabaseName,
  hashToken,
  instanceLockName,
  markerDatabaseName,
} from './instance-coexistence';
import { createWebLockLiveness, type LockManagerLike } from './web-lock-liveness';

const TOK = 'app-token';

const aBundle = (summary: string, reportId?: string): IdentifiedBundle => ({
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
  ...(reportId !== undefined ? { reportId } : {}),
});

// In-memory Web Locks fake (node has no navigator.locks). `held()` exposes the lifetime-held (live) locks.
function fakeLocks() {
  const heldForever = new Set<string>();
  const inUse = new Set<string>();
  const manager: LockManagerLike = {
    request(name, options, callback) {
      if (options.ifAvailable) {
        if (heldForever.has(name) || inUse.has(name)) {
          return Promise.resolve(callback(null));
        }
        inUse.add(name);
        return Promise.resolve(callback({ name })).finally(() => inUse.delete(name));
      }
      heldForever.add(name);
      void callback({ name });
      return new Promise<never>(() => {});
    },
  };
  return {
    manager,
    held: () => [...heldForever],
    kill: (name: string) => heldForever.delete(name),
  };
}

const okPipeline = (): UploadPipeline & { enqueue: ReturnType<typeof vi.fn> } => ({
  enqueue: vi.fn(() => Promise.resolve({ ok: true })),
  flush: vi.fn(() => Promise.resolve(true)),
  drop: vi.fn(),
});

// Seed a bundle into another instance's prefix within the per-token bundle-queue database.
async function seedSibling(
  idb: IDBFactory,
  instanceId: string,
  bundleId: string,
  b: Bundle,
  firstSeenMs?: number,
) {
  const shared = createIdbBlobStore({ databaseName: coexistenceDatabaseName(TOK), indexedDB: idb });
  await shared.put(`${instanceId}/${bundleId}`, serializeBundle(b, firstSeenMs));
}
// Seed a report marker into a sibling's prefix within the per-token marker database. The bytes are a
// REAL serialized ReportMarker — coexistence now hydrates these to reconcile them against the bundle queue.
const seedMarker = (idb: IDBFactory, instanceId: string, markerId: string, generation = 9) =>
  createIdbBlobStore({
    databaseName: markerDatabaseName(TOK),
    storeName: 'markers',
    indexedDB: idb,
  }).put(
    `${instanceId}/${markerId}`,
    new TextEncoder().encode(
      JSON.stringify({
        generation,
        request: { id: markerId, source: { type: 'crash' }, report: { id: markerId } },
        attributes: {},
        userIdentifier: null,
      }),
    ),
  );
// Seed a capture chunk into a sibling's prefix within the per-token capture database.
const seedCapture = (idb: IDBFactory, instanceId: string, innerKey: string) =>
  createIdbKeyedStore({
    databaseName: captureDatabaseName(TOK),
    storeName: 'capture',
    indexedDB: idb,
  }).put(`${instanceId}/${innerKey}`, new Uint8Array([1]));

const rawKeys = (idb: IDBFactory) =>
  createIdbBlobStore({ databaseName: coexistenceDatabaseName(TOK), indexedDB: idb })
    .loadAll()
    .then((entries) => entries.map(([k]) => k));

// An IDBFactory whose open() always fails → every store op (including discovery loadAll/keys) rejects.
function openFailsFactory(): IDBFactory {
  return {
    open() {
      const request = {
        error: new DOMException('open fail'),
        result: undefined,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      queueMicrotask(() => request.onerror?.());
      return request as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

afterEach(() => vi.unstubAllGlobals());

/**
 * `pending`, failed FAST when it has not settled within `ms` of real time (round 20, item 8). Recovery here runs over fake-indexeddb, a
 * few ms; a regression that makes it wait for the late answer (`recoverDeadSiblings` awaiting it) or for a second deadline (a load that
 * re-waits while IndexedDB is still silent) hung each test until vitest's 120 s timeout, or the whole run for minutes.
 */
const within = <T>(pending: Promise<T>, what: string, ms = 2_000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([pending, bound]).finally(() => clearTimeout(timer));
};

describe('createCoexistence markerJournaled', () => {
  const build = (over: Partial<Parameters<typeof createCoexistence>[0]>) =>
    createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: new IDBFactory(),
      locks: fakeLocks().manager,
      ...over,
    });
  const storage = {
    length: 0,
    key: () => null,
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };

  it('is true when the marker store is journaled in a synchronous storage', () => {
    const coex = build({ journalStorage: storage });
    expect(coex.markerJournaled).toBe(true);
    coex.release();
  });

  it('is false when localStorage is blocked or absent (a removal then rests on IndexedDB alone)', () => {
    vi.stubGlobal('localStorage', undefined);
    const coex = build({});
    expect(coex.markerJournaled).toBe(false);
    coex.release();
    vi.unstubAllGlobals();
  });

  it('is false when there is no capture recovery (no marker store at all)', () => {
    const coex = build({ captureRecovery: false, journalStorage: storage });
    expect(coex.markerJournaled).toBe(false);
    coex.release();
  });
});

describe('createCoexistence — pass-through', () => {
  it('returns an explicit bundle override and never builds a coexistence layer', async () => {
    const idb = new IDBFactory();
    const bundleOverride = { put: vi.fn(), list: () => [], read: () => undefined, remove: vi.fn() };
    const pipeline = okPipeline();
    await seedSibling(idb, 'deadsib', 'b1', aBundle('orphan'));

    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      bundleOverride,
      indexedDB: idb,
      locks: fakeLocks().manager,
    });
    expect(coex.bundleStore).toBe(bundleOverride);
    expect(coex.captureView).toBeUndefined();
    expect(coex.markerView).toBeUndefined();
    await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
    expect(pipeline.enqueue).not.toHaveBeenCalled(); // override ⇒ no sibling recovery
    expect(await rawKeys(idb)).toContain('deadsib/b1'); // untouched
  });

  it('builds nothing when neither persist nor captureRecovery is set', async () => {
    const pipeline = okPipeline();
    const coex = createCoexistence({ appToken: TOK, persist: false, locks: fakeLocks().manager });
    expect(coex.bundleStore).toBeUndefined();
    expect(coex.captureView).toBeUndefined();
    expect(coex.markerView).toBeUndefined();
    await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
    expect(pipeline.enqueue).not.toHaveBeenCalled();
  });
});

describe('createCoexistence — the dead-sibling age bound, end to end', () => {
  // The coordinator wires `recoverSiblingBundleQueue` with its DEFAULTS, so this is what actually
  // decides how long a browser or worker keeps re-offering an undeliverable blob. Unit-testing the leg
  // alone proves the arithmetic; only driving the real coordinator over real IndexedDB proves it is
  // reached at all. On this tier an instance is dead the moment its tab closes, so before the bound a
  // blob the collector never settled was replayed on every launch for the lifetime of the installation.
  const DAY = 24 * 60 * 60 * 1000;

  const unreachable = () => {
    // Never settles: the collector is offline, or answering a bare 4xx this SDK keeps retrying.
    const enqueue = vi.fn<UploadPipeline['enqueue']>(() => Promise.resolve({ ok: false }));
    const drop = vi.fn<UploadPipeline['drop']>();
    return { enqueue, drop, flush: () => Promise.resolve(true) } satisfies UploadPipeline;
  };

  const coexist = (idb: IDBFactory) =>
    createCoexistence({
      appToken: TOK,
      persist: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
    });

  it('gives up on a blob a dead sibling staged 90 days ago, and keeps yesterday’s', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 'ancient', aBundle('ancient'), Date.now() - 90 * DAY);
    await seedSibling(idb, 'deadsib', 'recent', aBundle('recent'), Date.now() - DAY);
    const pipeline = unreachable();

    await coexist(idb).recoverDeadSiblings({ uploadPipeline: pipeline });

    expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
    expect((pipeline.enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('recent');
    expect(pipeline.drop).toHaveBeenCalledWith('retention_expired', 'issue');
    const keys = await rawKeys(idb);
    expect(keys).not.toContain('deadsib/ancient');
    expect(keys).toContain('deadsib/recent'); // still pending — the next launch tries again
  });

  it('re-offers the SAME recent blob on launch after launch — the bound is age, not attempts', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 'b1', aBundle('kept'), Date.now() - DAY);
    for (let launch = 0; launch < 3; launch += 1) {
      const pipeline = unreachable();
      await coexist(idb).recoverDeadSiblings({ uploadPipeline: pipeline });
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      expect(pipeline.drop).not.toHaveBeenCalled();
    }
    expect(await rawKeys(idb)).toContain('deadsib/b1');
  });

  it('never expires a blob staged by an older SDK, which carries no timestamp at all', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 'legacy', aBundle('legacy')); // no firstSeenMs
    const pipeline = unreachable();
    await coexist(idb).recoverDeadSiblings({ uploadPipeline: pipeline });
    expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
    expect(pipeline.drop).not.toHaveBeenCalled();
    expect(await rawKeys(idb)).toContain('deadsib/legacy');
  });
});

describe('createCoexistence — clean release', () => {
  it('release() frees the instance lock so the next launch recovers this instance as a dead sibling', async () => {
    const idb = new IDBFactory();
    const held = new Set<string>();
    const locks: LockManagerLike = {
      request(name, options, callback) {
        if (options.ifAvailable && held.has(name)) {
          return Promise.resolve(callback(null));
        }
        held.add(name);
        return Promise.resolve(callback({ name })).finally(() => held.delete(name));
      },
    };
    const first = createCoexistence({ appToken: TOK, persist: true, indexedDB: idb, locks });
    const store = first.bundleStore as NonNullable<typeof first.bundleStore> & {
      whenReady: Promise<void>;
    };
    await store.whenReady;
    store.put('left-over', serializeBundle(aBundle('left over')));
    await vi.waitFor(async () => expect(await rawKeys(idb)).toHaveLength(1));
    expect(held.size).toBe(1);

    // While held, a second instance must leave it alone (live).
    const second = createCoexistence({ appToken: TOK, persist: true, indexedDB: idb, locks });
    const pipeline = okPipeline();
    await second.recoverDeadSiblings({ uploadPipeline: pipeline });
    expect(pipeline.enqueue).not.toHaveBeenCalled();

    first.release();
    first.release(); // idempotent
    await vi.waitFor(() => expect(held.size).toBe(1)); // only second's own lock remains
    await second.recoverDeadSiblings({ uploadPipeline: pipeline });
    expect(pipeline.enqueue).toHaveBeenCalledTimes(1); // released -> dead -> recovered
  });

  it('release() closes every shared IndexedDB connection (bundles, capture and markers)', async () => {
    const real = new IDBFactory();
    let open = 0;
    const idb = {
      open: (name: string, version?: number) => {
        const request = real.open(name, version);
        request.addEventListener('success', () => {
          open += 1;
          const db = request.result;
          const close = db.close.bind(db);
          db.close = () => {
            open -= 1;
            close();
          };
        });
        return request;
      },
    } as unknown as IDBFactory;
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
    });
    // Touch all three databases so each opens a connection.
    await (coex.bundleStore as unknown as { whenReady: Promise<void> }).whenReady;
    await coex.captureView?.put('k', new Uint8Array([1]));
    await coex.markerView?.loadAll();
    expect(open).toBe(3);
    coex.release();
    await vi.waitFor(() => expect(open).toBe(0));
  });

  it('a marker put is journaled synchronously in the page storage, under the marker database and the instance key', async () => {
    const map = new Map<string, string>();
    const storage = {
      get length() {
        return map.size;
      },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    const idb = new IDBFactory();
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
      journalStorage: storage,
    });
    const written = coex.markerView?.put('r1', new TextEncoder().encode('{"m":1}'));
    // synchronously, before IndexedDB has even opened
    expect(map.get(`${markerDatabaseName(TOK)}:p:${coex.instanceId}/r1`)).toMatch(
      /^\d+\|\{"m":1\}$/,
    );
    await written;
    await vi.waitFor(() => expect(map.size).toBe(0));
    // the default page storage: none in this runtime, so nothing is journaled and the view still works
    const bare = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: new IDBFactory(),
      locks: fakeLocks().manager,
    });
    await bare.markerView?.put('r2', new TextEncoder().encode('{}'));
    expect((await bare.markerView?.loadAll())?.map(([k]) => k)).toEqual(['r2']);
    coex.release();
    bare.release();
  });

  // Round 17 (the surviving mutants of round 16): the page's localStorage is the default, and the journal tells the coexistence's sink.
  it("journals in the page's localStorage by default; a blocked one, and a journal that is full, are told to its onError", async () => {
    const map = new Map<string, string>();
    const page = {
      get length() {
        return map.size;
      },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (k.includes('full')) throw new Error('QuotaExceededError');
        map.set(k, v);
      },
      removeItem: (k: string) => void map.delete(k),
    };
    vi.stubGlobal('localStorage', page);
    const onError = vi.fn();
    try {
      const coex = createCoexistence({
        appToken: TOK,
        persist: false,
        captureRecovery: true,
        indexedDB: new IDBFactory(),
        locks: fakeLocks().manager,
        onError,
      });
      void coex.markerView?.put('r1', new TextEncoder().encode('{}'));
      expect(map.get(`${markerDatabaseName(TOK)}:p:${coex.instanceId}/r1`)).toMatch(/^\d+\|\{\}$/);
      await coex.markerView?.put('full', new TextEncoder().encode('{}'));
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('localStorage refused the entry'),
        }),
      );
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
    vi.stubGlobal('localStorage', undefined);
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    const blocked = vi.fn();
    try {
      const coex = createCoexistence({
        appToken: TOK,
        persist: false,
        captureRecovery: true,
        indexedDB: new IDBFactory(),
        locks: fakeLocks().manager,
        onError: blocked,
      });
      expect(blocked).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'localStorage is blocked (SecurityError): report markers are not journaled',
        }),
      );
      coex.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('release() with nothing coexisting (no persistence) is a harmless no-op', () => {
    const coex = createCoexistence({ appToken: TOK, persist: false });
    expect(() => coex.release()).not.toThrow();
  });
});

describe('createCoexistence — bundle queue', () => {
  it('writes under a per-token database + per-instance prefix and holds the instance lock', async () => {
    const idb = new IDBFactory();
    const locks = fakeLocks();
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      indexedDB: idb,
      locks: locks.manager,
    });
    const store = coex.bundleStore as NonNullable<typeof coex.bundleStore> & {
      whenReady: Promise<void>;
    };
    await store.whenReady;
    store.put('mine', serializeBundle(aBundle('local')));
    await Promise.resolve(); // let the async write-through settle

    const keys = await rawKeys(idb);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{32}\/mine$/); // <instanceId>/mine, in bugsee-<hash>

    const held = locks.held();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatch(new RegExp(`^bugsee/${hashToken(TOK)}/[0-9a-f]{32}$`));
  });

  it('recovers a DEAD sibling bundle (re-uploads + drops it) and SKIPS a LIVE sibling', async () => {
    const idb = new IDBFactory();
    const locks = fakeLocks();
    createWebLockLiveness(locks.manager).holdSelf(instanceLockName(TOK, 'livesib')); // a live sibling
    await seedSibling(idb, 'deadsib', 'b1', aBundle('dead crash'));
    await seedSibling(idb, 'livesib', 'b2', aBundle('live, in flight'));

    const pipeline = okPipeline();
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      indexedDB: idb,
      locks: locks.manager,
    });
    await coex.recoverDeadSiblings({ uploadPipeline: pipeline });

    expect(pipeline.enqueue).toHaveBeenCalledTimes(1); // only the dead sibling
    expect((pipeline.enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('dead crash');
    const keys = await rawKeys(idb);
    expect(keys).not.toContain('deadsib/b1'); // delivered → removed
    expect(keys).toContain('livesib/b2'); // alive → left for its own instance
  });

  it("NEVER recovers a different app token's bundles (separate per-token database)", async () => {
    const idb = new IDBFactory();
    const appA = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('app-A'),
      indexedDB: idb,
    });
    await appA.put('sib/secret', serializeBundle(aBundle("app A's incident")));

    const pipeline = okPipeline();
    const coex = createCoexistence({
      appToken: 'app-B',
      persist: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
    });
    await coex.recoverDeadSiblings({ uploadPipeline: pipeline });

    expect(pipeline.enqueue).not.toHaveBeenCalled(); // wrong-project guard: B never delivers A's bundle
    expect((await appA.loadAll()).map(([k]) => k)).toContain('sib/secret'); // A's bundle left untouched
  });

  it('falls back to globalThis.indexedDB when none is injected', async () => {
    const coex = createCoexistence({
      appToken: 'global-idb-tok',
      persist: true,
      locks: fakeLocks().manager,
    });
    const store = coex.bundleStore as NonNullable<typeof coex.bundleStore> & {
      whenReady: Promise<void>;
    };
    await store.whenReady;
    store.put('g', serializeBundle(aBundle('via global idb')));
    await Promise.resolve();
    expect(store.list()).toContain('g'); // round-trips through the ambient IndexedDB
  });

  it('isolates a discovery read failure to onError and recovers nothing (never throws)', async () => {
    const onError = vi.fn();
    const pipeline = okPipeline();
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      indexedDB: openFailsFactory(), // bundle-store loadAll (discovery) rejects
      locks: fakeLocks().manager,
      onError,
    });
    await expect(coex.recoverDeadSiblings({ uploadPipeline: pipeline })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalled(); // the discovery loadAll failure routed to onError
    expect(pipeline.enqueue).not.toHaveBeenCalled(); // no ids discovered → nothing recovered
  });

  it('a throwing navigator.locks getter (sandboxed frame) degrades like absent locks instead of throwing', () => {
    vi.stubGlobal('navigator', {
      get locks(): never {
        throw new Error('denied');
      },
    });
    const onError = vi.fn();
    expect(() =>
      createCoexistence({ appToken: TOK, persist: true, indexedDB: new IDBFactory(), onError }),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1); // the one-time unavailable warning
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('navigator.locks unavailable');
  });

  it('degrades when Web Locks is unavailable: still persists locally, recovers no sibling', async () => {
    vi.stubGlobal('navigator', undefined); // no navigator.locks
    const idb = new IDBFactory();
    const onError = vi.fn();
    await seedSibling(idb, 'deadsib', 'b1', aBundle('orphan'));

    const pipeline = okPipeline();
    const coex = createCoexistence({ appToken: TOK, persist: true, indexedDB: idb, onError });
    const store = coex.bundleStore as NonNullable<typeof coex.bundleStore> & {
      whenReady: Promise<void>;
    };
    await store.whenReady;
    store.put('mine', serializeBundle(aBundle('local')));
    await Promise.resolve();
    expect((await rawKeys(idb)).some((k) => k.endsWith('/mine'))).toBe(true); // local persistence works

    await coex.recoverDeadSiblings({ uploadPipeline: pipeline });
    expect(pipeline.enqueue).not.toHaveBeenCalled(); // no liveness ⇒ no cross-instance recovery
    expect(await rawKeys(idb)).toContain('deadsib/b1'); // the orphan is left untouched
    expect(onError).toHaveBeenCalledTimes(1); // the one-time unavailable warning
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('navigator.locks unavailable');
  });
});

describe('createCoexistence — capture + marker recovery', () => {
  it('exposes per-instance capture + marker VIEWS in per-token databases and holds a lock', async () => {
    const idb = new IDBFactory();
    const locks = fakeLocks();
    const coex = createCoexistence({
      appToken: TOK,
      persist: false, // capture recovery alone is enough to coexist + hold a lock
      captureRecovery: true,
      indexedDB: idb,
      locks: locks.manager,
    });
    expect(coex.bundleStore).toBeUndefined();
    const captureView = coex.captureView as AsyncKeyedStore;
    const markerView = coex.markerView as AsyncBlobStore;

    await captureView.put('m/5/0', new Uint8Array([7]));
    await markerView.put('mk1', new Uint8Array([9]));
    // Physically prefixed in the per-token capture/marker databases.
    const rawCap = await createIdbKeyedStore({
      databaseName: captureDatabaseName(TOK),
      storeName: 'capture',
      indexedDB: idb,
    }).keys('');
    expect(rawCap).toEqual([`${coex.instanceId}/m/5/0`]);
    const rawMk = await createIdbBlobStore({
      databaseName: markerDatabaseName(TOK),
      storeName: 'markers',
      indexedDB: idb,
    }).loadAll();
    expect(rawMk.map(([k]) => k)).toEqual([`${coex.instanceId}/mk1`]);

    expect(locks.held()).toHaveLength(1); // coexisting via capture recovery ⇒ lock held
  });

  it('runs capture/marker recovery for DEAD siblings (from markers ∪ capture) and SKIPS a LIVE one', async () => {
    const idb = new IDBFactory();
    const locks = fakeLocks();
    createWebLockLiveness(locks.manager).holdSelf(instanceLockName(TOK, 'livesib')); // a live sibling
    await seedMarker(idb, 'deadsib', 'mk1'); // a dead sibling with a pending incident marker
    await seedCapture(idb, 'caponly', 'm/9/0'); // a dead sibling with capture but NO marker/bundle
    await seedMarker(idb, 'livesib', 'mk2'); // a LIVE sibling's marker — must NOT be touched
    await seedCapture(idb, 'livesib', 'm/9/0');

    const recovered: string[] = [];
    const recoverReportsForSibling = vi.fn(({ markers }: DeadSiblingRecovery) => {
      const ids = markers.list().map((m) => m.request.id);
      recovered.push(ids.length > 0 ? `markers:${ids.join(',')}` : 'capture-only');
      return Promise.resolve();
    });

    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: idb,
      locks: locks.manager,
    });
    await coex.recoverDeadSiblings({ uploadPipeline: okPipeline(), recoverReportsForSibling });

    expect(recoverReportsForSibling).toHaveBeenCalledTimes(2); // deadsib + caponly, NOT livesib
    expect(recovered.sort()).toEqual(['capture-only', 'markers:mk1']); // each got ITS OWN prefixed view
  });

  // Round 18 item 7: the marker database never answers (its open hangs). The journal of the page that died holds its marker: recovery
  // used to await IndexedDB forever (0 of 3 recovered); now it waits at most the journal's timeout and recovers from the journal alone.
  it('a marker database that never answers: a dead sibling is still recovered, from the journal', async () => {
    const idb = new IDBFactory();
    await seedCapture(idb, 'deadsib', 'm/9/0');
    const hanging = new Proxy(idb, {
      get(target, key, receiver) {
        if (key === 'open') {
          return (name: string, ...rest: unknown[]) =>
            name === markerDatabaseName(TOK)
              ? ({} as IDBOpenDBRequest) // never fires a single event
              : (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(target, name, ...rest);
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const map = new Map<string, string>();
    const marker = JSON.stringify({
      request: { id: 'mk1', source: { type: 'crash' }, report: { type: 'crash' } },
    });
    map.set(`${markerDatabaseName(TOK)}:p:deadsib/mk1`, `${Date.now()}|${marker}`);
    const storage = {
      get length() {
        return map.size;
      },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    const onError = vi.fn();
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: hanging as IDBFactory,
      locks: fakeLocks().manager,
      journalStorage: storage,
      // The deadline passes as soon as it is armed (round 19: this test waited 2 s of real time per load, 4 s in all).
      journal: {
        setTimer: (run) => {
          queueMicrotask(run);
          return 0;
        },
        clearTimer: () => {},
      },
      onError,
    });
    const recovered: string[] = [];
    await within(
      coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: ({ markers }: DeadSiblingRecovery) => {
          recovered.push(...markers.list().map((m) => String(m.request.id)));
          return Promise.resolve();
        },
      }),
      'recoverDeadSiblings',
    );
    expect(recovered).toEqual(['mk1']);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      expect.stringContaining('IndexedDB did not answer within 2000 ms'),
    ]);
    coex.release();
  });

  // origin/main stored a marker under whatever id a `before` returned. A dead sibling's marker under such a key is that application's
  // incident: its sibling store lists it under `legacyMarkerKey` (re-stored in the real IndexedDB, the old key removed), never purges it.
  it.each([
    'order:42',
    'my report',
    '.x',
    'a'.repeat(129),
  ])('a dead sibling marker under the legacy key %j is offered for recovery, re-keyed', async (legacy) => {
    const idb = new IDBFactory();
    await seedMarker(idb, 'deadsib', legacy);
    const onError = vi.fn();
    const offered: Array<{ id: string; reportId: unknown }> = [];
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
      onError,
    });
    await coex.recoverDeadSiblings({
      uploadPipeline: okPipeline(),
      recoverReportsForSibling: ({ markers }: DeadSiblingRecovery) => {
        for (const m of markers.list())
          offered.push({ id: m.request.id, reportId: m.request.report.id });
        return Promise.resolve();
      },
    });
    expect(offered).toHaveLength(1);
    expect(offered[0]?.reportId).toBe(legacy);
    expect(offered[0]?.id).toBe(legacyMarkerKey(legacy));
    const keys = await vi.waitFor(async () => {
      const k = (
        await createIdbBlobStore({
          databaseName: markerDatabaseName(TOK),
          storeName: 'markers',
          indexedDB: idb,
        }).loadAll()
      ).map(([key]) => key);
      expect(k).not.toContain(`deadsib/${legacy}`);
      return k;
    });
    expect(keys).toEqual([`deadsib/${offered[0]?.id}`]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('recovers bundles AND reports for one dead sibling under a single lock acquisition', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 'b1', aBundle('dead crash')); // bundle
    await seedMarker(idb, 'deadsib', 'mk1'); // + a marker, same instance

    const pipeline = okPipeline();
    const reports = vi.fn(() => Promise.resolve());
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
    });
    await coex.recoverDeadSiblings({ uploadPipeline: pipeline, recoverReportsForSibling: reports });

    expect(pipeline.enqueue).toHaveBeenCalledTimes(1); // its bundle re-uploaded
    expect(reports).toHaveBeenCalledTimes(1); // AND its reports recovered (one dead sibling, deduped)
  });

  it("NEVER recovers a different app token's capture/markers (separate per-token databases)", async () => {
    const idb = new IDBFactory();
    await createIdbBlobStore({
      databaseName: markerDatabaseName('app-A'),
      storeName: 'markers',
      indexedDB: idb,
    }).put('sib/mk', new Uint8Array([1]));

    const reports = vi.fn(() => Promise.resolve());
    const coex = createCoexistence({
      appToken: 'app-B',
      persist: false,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
    });
    await coex.recoverDeadSiblings({
      uploadPipeline: okPipeline(),
      recoverReportsForSibling: reports,
    });
    expect(reports).not.toHaveBeenCalled(); // B's per-token marker db never sees A's marker
  });

  it('isolates ONE dead sibling recovery failure to onError — the others still recover', async () => {
    const idb = new IDBFactory();
    const onError = vi.fn();
    await seedMarker(idb, 'bad', 'mk1'); // this sibling's recovery will throw
    await seedMarker(idb, 'good', 'mk2'); // this one must still recover

    const recovered: string[] = [];
    const recoverReportsForSibling = vi.fn(({ markers }: DeadSiblingRecovery) => {
      const ids = markers.list().map((m) => m.request.id);
      if (ids.includes('mk1')) {
        return Promise.reject(new Error('boom on bad sibling')); // one sibling's recovery rejects
      }
      recovered.push(ids.join(','));
      return Promise.resolve();
    });

    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
      onError,
    });
    await expect(
      coex.recoverDeadSiblings({ uploadPipeline: okPipeline(), recoverReportsForSibling }),
    ).resolves.toBeUndefined(); // never throws into launch
    expect(recoverReportsForSibling).toHaveBeenCalledTimes(2); // both attempted
    expect(recovered).toEqual(['mk2']); // the good sibling recovered despite the bad one failing
    expect(onError).toHaveBeenCalledTimes(1); // the bad one's rejection isolated to onError
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('boom on bad sibling');
  });

  it('isolates a single discovery-source failure: ids from the working sources still recover', async () => {
    const idb = new IDBFactory();
    const onError = vi.fn();
    await seedMarker(idb, 'msib', 'mk1'); // a dead sibling visible ONLY in the (working) marker db
    // A factory that fails to open ONLY the capture database; the marker/bundle dbs open normally.
    const failCaptureOpen: IDBFactory = {
      open: (name: string, version?: number) =>
        name === captureDatabaseName(TOK) ? openFailsFactory().open(name) : idb.open(name, version),
    } as unknown as IDBFactory;

    const reports = vi.fn(() => Promise.resolve());
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: failCaptureOpen,
      locks: fakeLocks().manager,
      onError,
    });
    await coex.recoverDeadSiblings({
      uploadPipeline: okPipeline(),
      recoverReportsForSibling: reports,
    });

    expect(onError).toHaveBeenCalled(); // the capture-store keys() discovery failure routed to onError
    expect(reports).toHaveBeenCalledTimes(1); // 'msib' (from the working marker db) still recovered
  });

  // Recovery double-upload: a tab/worker killed between the durable stage and the upload settling
  // leaves BOTH a staged bundle and its incident's report marker; recovering the two legs independently
  // reported it twice. Reconciliation is PER INCIDENT, on the report id the durable frame carries — the
  // browser and the (service) worker share this one implementation.
  describe('bundle-queue ↔ report-marker reconciliation', () => {
    it('uploads an incident ONCE when a dead sibling left both its staged bundle and its marker', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'inc1');
      await seedSibling(idb, 'deadsib', 'b1', aBundle('inc1 (pre-crash assembly)', 'inc1'));

      const pipeline = okPipeline();
      let seen: DeadSiblingRecovery | undefined;
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: pipeline,
        recoverReportsForSibling: (recovery) => {
          seen = recovery;
          return Promise.resolve();
        },
      });

      expect(pipeline.enqueue).toHaveBeenCalledTimes(1); // NOT twice
      expect(pipeline.enqueue.mock.calls[0]?.[0].request.summary).toBe('inc1 (pre-crash assembly)');
      expect([...(seen?.skipReportIds ?? [])]).toEqual(['inc1']); // withheld from the marker leg
      expect(seen?.markers.list()).toEqual([]); // …and retired, since its bundle really uploaded
      expect(await rawKeys(idb)).toEqual([]); // the delivered blob is gone
    });

    // origin/main staged the bundle under whatever id a `before` returned (`order:42`), and stored its marker under the same key. The
    // marker store re-keys that marker on hydration, BEFORE the replay reads it: the old key rides along as `supersedes`, so the staged
    // bundle still finds its marker and the incident is uploaded once, not by both legs.
    it('uploads an incident ONCE when the dead sibling staged it under a legacy id its marker is re-keyed from', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'order:42');
      await seedSibling(idb, 'deadsib', 'b1', aBundle('order 42 (pre-crash assembly)', 'order:42'));

      const pipeline = okPipeline();
      let seen: DeadSiblingRecovery | undefined;
      const onError = vi.fn();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
        onError,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: pipeline,
        recoverReportsForSibling: (recovery) => {
          seen = recovery;
          return Promise.resolve();
        },
      });

      expect(pipeline.enqueue).toHaveBeenCalledTimes(1); // NOT twice
      expect(pipeline.enqueue.mock.calls[0]?.[0].request.summary).toBe(
        'order 42 (pre-crash assembly)',
      );
      expect([...(seen?.skipReportIds ?? [])].sort()).toEqual(
        ['order:42', legacyMarkerKey('order:42')].sort(),
      ); // withheld from the marker leg under either key
      expect(seen?.markers.list()).toEqual([]); // retired, its bundle really uploaded
      expect(await rawKeys(idb)).toEqual([]);
      await vi.waitFor(async () => {
        const markerKeys = (
          await createIdbBlobStore({
            databaseName: markerDatabaseName(TOK),
            storeName: 'markers',
            indexedDB: idb,
          }).loadAll()
        ).map(([key]) => key);
        expect(markerKeys).toEqual([]); // neither the re-stored marker nor the one it came from survives
      });
      expect(onError).not.toHaveBeenCalled();
    });

    // The case the `hadMarkers` set-emptiness key silently deleted: the staged bundle belongs to a
    // DIFFERENT incident than the marker (its own marker was cleared on a non-ok upload settle).
    it('replays a staged bundle whose incident has NO marker, even when the sibling has other markers', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'inc1');
      await seedSibling(
        idb,
        'deadsib',
        'b2',
        aBundle('inc2 (staged, marker already cleared)', 'inc2'),
      );

      const pipeline = okPipeline();
      let seen: DeadSiblingRecovery | undefined;
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: pipeline,
        recoverReportsForSibling: (recovery) => {
          seen = recovery;
          return Promise.resolve();
        },
      });

      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      expect(pipeline.enqueue.mock.calls[0]?.[0].request.summary).toBe(
        'inc2 (staged, marker already cleared)',
      ); // uploaded, NOT dropped
      expect([...(seen?.skipReportIds ?? [])]).toEqual([]); // inc1 is still the marker leg's to deliver
      expect(seen?.markers.list().map((m) => m.request.id)).toEqual(['inc1']);
    });

    it('keeps both traces (and skips the marker leg) when the staged bundle fails to upload', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'inc1');
      await seedSibling(idb, 'deadsib', 'b1', aBundle('inc1 (pre-crash assembly)', 'inc1'));

      const failing: UploadPipeline = {
        enqueue: vi.fn(() => Promise.resolve({ ok: false })),
        flush: vi.fn(() => Promise.resolve(true)),
        drop: vi.fn(),
      };
      let seen: DeadSiblingRecovery | undefined;
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: failing,
        recoverReportsForSibling: (recovery) => {
          seen = recovery;
          return Promise.resolve();
        },
      });

      expect([...(seen?.skipReportIds ?? [])]).toEqual(['inc1']); // not attempted twice in one pass
      expect(seen?.markers.list().map((m) => m.request.id)).toEqual(['inc1']); // still owed
      expect(await rawKeys(idb)).toEqual(['deadsib/b1']); // the blob is kept for the next launch
    });

    it('replays a frame with no report id (older SDK) without reconciling it against any marker', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'inc1');
      await seedSibling(idb, 'deadsib', 'legacy', aBundle('legacy frame'));

      const pipeline = okPipeline();
      let seen: DeadSiblingRecovery | undefined;
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: pipeline,
        recoverReportsForSibling: (recovery) => {
          seen = recovery;
          return Promise.resolve();
        },
      });

      expect(pipeline.enqueue).toHaveBeenCalledTimes(1); // uploaded, never freed
      expect([...(seen?.skipReportIds ?? [])]).toEqual([]);
      expect(seen?.markers.list().map((m) => m.request.id)).toEqual(['inc1']);
    });

    // An explicit `bundleStore` override BYPASSES coexistence, so its blobs live in a store that is
    // stable across launches while the incident's marker sits in this dead sibling's namespace. The launch
    // reconciles that store through `reconcileOwnQueue`; whatever it settles with is withheld from the
    // marker leg alongside the coexisting queue's own ids.
    it('withholds the incidents an OUTSIDE queue reconciled, unioned with the coexisting one’s', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'inc1');
      await seedMarker(idb, 'deadsib', 'inc2');
      await seedSibling(idb, 'deadsib', 'b1', aBundle('inc1 (staged)', 'inc1'));

      const pipeline: UploadPipeline & { enqueue: ReturnType<typeof vi.fn> } = {
        enqueue: vi.fn(() => Promise.resolve({ ok: false })), // NOT ok, so the marker survives the queue leg
        flush: vi.fn(() => Promise.resolve(true)),
        drop: vi.fn(),
      };
      const handed: Array<string[]> = [];
      let seen: DeadSiblingRecovery | undefined;
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: pipeline,
        reconcileOwnQueue: (markers) => {
          handed.push(
            markers
              .list()
              .map((m) => m.request.id)
              .sort(),
          ); // the SAME hydrated store
          return Promise.resolve(new Set(['inc2']));
        },
        recoverReportsForSibling: (recovery) => {
          seen = recovery;
          return Promise.resolve();
        },
      });

      expect(handed).toEqual([['inc1', 'inc2']]);
      expect([...(seen?.skipReportIds ?? [])].sort()).toEqual(['inc1', 'inc2']); // the UNION
    });

    it('withholds an OUTSIDE queue’s incidents even when this sibling has no coexisting queue', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'inc1');

      let seen: DeadSiblingRecovery | undefined;
      const coex = createCoexistence({
        appToken: TOK,
        persist: false, // no coexisting bundle queue at all — an injected store took its place
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        reconcileOwnQueue: () => Promise.resolve(new Set(['inc1'])),
        recoverReportsForSibling: (recovery) => {
          seen = recovery;
          return Promise.resolve();
        },
      });

      expect([...(seen?.skipReportIds ?? [])]).toEqual(['inc1']);
    });

    it('replays the queue untouched when the launch has no marker leg at all', async () => {
      const idb = new IDBFactory();
      await seedMarker(idb, 'deadsib', 'inc1'); // a marker from an earlier, recovery-enabled run
      await seedSibling(idb, 'deadsib', 'b1', aBundle('staged', 'inc1'));

      const pipeline = okPipeline();
      const coex = createCoexistence({
        appToken: TOK,
        persist: true,
        captureRecovery: true,
        indexedDB: idb,
        locks: fakeLocks().manager,
      });
      await coex.recoverDeadSiblings({ uploadPipeline: pipeline }); // no recoverReportsForSibling

      expect(pipeline.enqueue).toHaveBeenCalledTimes(1); // the only leg that runs — no double report
      expect(await rawKeys(idb)).toEqual([]);
      // the marker is left alone: with no marker leg, nothing here vouches for having delivered it
      const markerKeys = await createIdbBlobStore({
        databaseName: markerDatabaseName(TOK),
        storeName: 'markers',
        indexedDB: idb,
      }).loadAll();
      expect(markerKeys.map(([k]) => k)).toEqual(['deadsib/inc1']);
    });
  });
});

// Round 19, finding 1: the marker database is SILENT (its open hangs, or answers after the journal's deadline). The journal alone was
// replayed and taken for every pending marker: a dead sibling's staged bundle whose marker lives only in IndexedDB was uploaded
// unreconciled, and the next launch (or IndexedDB's late answer) rebuilt the same incident from that marker. Two uploads.
describe('createCoexistence — a marker database that is silent (round 19)', () => {
  /** The marker database of TOK answers its open only once `answer()` is called (never, for a hung one). */
  function silentMarkerDb(idb: IDBFactory) {
    let answer: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const factory = new Proxy(idb, {
      get(target, key, receiver) {
        if (key !== 'open') return Reflect.get(target, key, receiver);
        return (name: string, ...rest: unknown[]) => {
          const real = (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(
            target,
            name,
            ...rest,
          );
          if (name !== markerDatabaseName(TOK)) return real;
          const held = {
            onupgradeneeded: null as ((e: unknown) => void) | null,
            onsuccess: null as ((e: unknown) => void) | null,
            onerror: null as ((e: unknown) => void) | null,
            get result() {
              return real.result;
            },
            get error() {
              return real.error;
            },
          };
          real.onupgradeneeded = (e) => held.onupgradeneeded?.(e);
          real.onsuccess = (e) => void gate.then(() => held.onsuccess?.(e));
          real.onerror = (e) => void gate.then(() => held.onerror?.(e));
          return held as unknown as IDBOpenDBRequest;
        };
      },
    });
    return { factory: factory as IDBFactory, answer };
  }
  /**
   * The FIRST deadline armed (or the `passing`-th) passes at once (IndexedDB is silent by then); a later one never does (the database has answered, and
   * answers in time). Counts the timers armed.
   */
  const passedDeadline = (passing = 1) => {
    const armed = vi.fn((run: () => void, _ms: number): unknown => {
      if (armed.mock.calls.length === passing) queueMicrotask(run);
      return armed.mock.calls.length;
    });
    return { setTimer: armed, clearTimer: () => {} };
  };
  /** A deadline that never passes (IndexedDB answers in time). */
  const neverDeadline = { setTimer: (): unknown => 0, clearTimer: () => {} };
  const memoryJournal = () => {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      map,
    };
  };
  /** The browser launch's marker leg, as it builds it (core `recoverReports` over the sibling's chunk backend). */
  const markerLeg =
    (pipeline: UploadPipeline) =>
    async ({ captureView, markers, skipReportIds }: DeadSiblingRecovery): Promise<void> => {
      const backend = createIdbChunkBackend(captureView, {
        generation: -1,
        cleanOtherGenerations: false,
      });
      await recoverReports({
        backend,
        currentGeneration: -1,
        markers,
        context: () => ({
          appToken: TOK,
          environment: aBundle('').request.environment,
          clock: { wallNow: () => Date.now(), monotonicNow: () => 0 } as never,
        }),
        uploadPipeline: pipeline,
        skipReportIds,
      });
      await backend.flush?.();
    };
  const markerKeys = (idb: IDBFactory) =>
    createIdbBlobStore({
      databaseName: markerDatabaseName(TOK),
      storeName: 'markers',
      indexedDB: idb,
    })
      .loadAll()
      .then((entries) => entries.map(([k]) => k));
  /** The dead sibling of the repro: its marker COMMITTED (the journal cleared) and its staged bundle, for the SAME incident. */
  const seedIncident = async (idb: IDBFactory) => {
    await seedMarker(idb, 'deadsib', 'inc1');
    await seedSibling(idb, 'deadsib', 'b1', aBundle('staged inc1', 'inc1'));
  };
  const uploaded = (pipeline: ReturnType<typeof okPipeline>) =>
    pipeline.enqueue.mock.calls.map(([b]) => (b as IdentifiedBundle).reportId);

  it('HUNG, then a healthy launch: the incident is uploaded exactly once', async () => {
    const idb = new IDBFactory();
    await seedIncident(idb);
    const journal = memoryJournal();
    const silent = silentMarkerDb(idb);
    const first = okPipeline();
    const legs: DeadSiblingRecovery[] = [];
    const onError = vi.fn();
    const coex1 = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: journal,
      journal: passedDeadline(),
      onError,
    });
    await within(
      coex1.recoverDeadSiblings({
        uploadPipeline: first,
        recoverReportsForSibling: async (recovery) => {
          legs.push(recovery);
          await markerLeg(first)(recovery);
        },
      }),
      'recoverDeadSiblings',
    );
    expect(uploaded(first)).toEqual([]); // the staged bundle waits: its marker may be one the journal does not hold
    expect(legs).toHaveLength(1);
    expect(await rawKeys(idb)).toEqual(['deadsib/b1']);
    expect(await markerKeys(idb)).toEqual(['deadsib/inc1']);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      expect.stringContaining('IndexedDB did not answer within 2000 ms'),
    ]);

    const second = okPipeline();
    const coex2 = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
      journalStorage: journal,
      journal: neverDeadline,
    });
    await within(
      coex2.recoverDeadSiblings({
        uploadPipeline: second,
        recoverReportsForSibling: markerLeg(second),
      }),
      'recoverDeadSiblings',
    );
    expect(uploaded(second)).toEqual(['inc1']); // ONCE, the staged bundle, and its marker retired with it
    expect(second.enqueue.mock.calls[0]?.[0].request.summary).toBe('staged inc1');
    expect(await rawKeys(idb)).toEqual([]);
    expect(await markerKeys(idb)).toEqual([]);
  });

  it('LATE: once IndexedDB answers, the same launch reconciles (one upload), and the next launch uploads nothing', async () => {
    const idb = new IDBFactory();
    await seedIncident(idb);
    const journal = memoryJournal();
    const silent = silentMarkerDb(idb);
    const first = okPipeline();
    const coex1 = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: journal,
      journal: passedDeadline(),
    });
    await within(
      coex1.recoverDeadSiblings({
        uploadPipeline: first,
        recoverReportsForSibling: markerLeg(first),
      }),
      'recoverDeadSiblings',
    );
    expect(uploaded(first)).toEqual([]);
    silent.answer(); // IndexedDB wakes up
    await within(coex1.lateRecovery(), 'lateRecovery');
    expect(uploaded(first)).toEqual(['inc1']);
    expect(first.enqueue.mock.calls[0]?.[0].request.summary).toBe('staged inc1');
    expect(await rawKeys(idb)).toEqual([]);
    expect(await markerKeys(idb)).toEqual([]);

    const second = okPipeline();
    const coex2 = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
      journalStorage: journal,
      journal: neverDeadline,
    });
    await within(
      coex2.recoverDeadSiblings({
        uploadPipeline: second,
        recoverReportsForSibling: markerLeg(second),
      }),
      'recoverDeadSiblings',
    );
    expect(uploaded(second)).toEqual([]);
  });

  it('IN TIME: one upload at once, nothing late, and the next launch uploads nothing', async () => {
    const idb = new IDBFactory();
    await seedIncident(idb);
    const journal = memoryJournal();
    const silent = silentMarkerDb(idb);
    silent.answer(); // answers before any deadline
    const first = okPipeline();
    const coex1 = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: journal,
      journal: neverDeadline,
    });
    await within(
      coex1.recoverDeadSiblings({
        uploadPipeline: first,
        recoverReportsForSibling: markerLeg(first),
      }),
      'recoverDeadSiblings',
    );
    expect(uploaded(first)).toEqual(['inc1']);
    await within(coex1.lateRecovery(), 'lateRecovery');
    expect(uploaded(first)).toEqual(['inc1']);
    const second = okPipeline();
    await createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: idb,
      locks: fakeLocks().manager,
      journalStorage: journal,
      journal: neverDeadline,
    }).recoverDeadSiblings({ uploadPipeline: second, recoverReportsForSibling: markerLeg(second) });
    expect(uploaded(second)).toEqual([]);
  });

  it('a marker the JOURNAL holds is still reconciled while IndexedDB is silent (its staged bundle wins, the marker is retired)', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 'b1', aBundle('staged inc1', 'inc1'));
    const journal = memoryJournal();
    const marker = JSON.stringify({
      generation: 9,
      request: { id: 'inc1', source: { type: 'crash' }, report: { id: 'inc1' } },
    });
    journal.setItem(`${markerDatabaseName(TOK)}:p:deadsib/inc1`, `${Date.now()}|${marker}`);
    const first = okPipeline();
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: silentMarkerDb(idb).factory, // hung
      locks: fakeLocks().manager,
      journalStorage: journal,
      journal: passedDeadline(),
    });
    await within(
      coex.recoverDeadSiblings({
        uploadPipeline: first,
        recoverReportsForSibling: markerLeg(first),
      }),
      'recoverDeadSiblings',
    );
    expect(uploaded(first)).toEqual(['inc1']);
    expect([...journal.map.keys()]).toEqual([`${markerDatabaseName(TOK)}:t:deadsib/inc1`]); // retired: the tombstone hides it
  });

  it('while the markers are incomplete the marker leg cannot sweep the sibling’s capture; once complete it can', async () => {
    const idb = new IDBFactory();
    await seedCapture(idb, 'deadsib', 'm/9/0');
    const capture = createIdbKeyedStore({
      databaseName: captureDatabaseName(TOK),
      storeName: 'capture',
      indexedDB: idb,
    });
    const silent = silentMarkerDb(idb);
    const sweepAll = ({ captureView }: DeadSiblingRecovery) => captureView.deletePrefix('');
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: passedDeadline(),
    });
    await within(
      coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: sweepAll,
      }),
      'recoverDeadSiblings',
    );
    expect(await capture.keys('deadsib/')).toEqual(['deadsib/m/9/0']); // kept: a marker not read may need it
    silent.answer();
    await within(coex.lateRecovery(), 'lateRecovery');
    expect(await capture.keys('deadsib/')).toEqual([]); // the complete pass may
  });

  it("an OUTSIDE queue's reconciler is told whether the markers are complete", async () => {
    const idb = new IDBFactory();
    await seedMarker(idb, 'deadsib', 'inc1');
    const silent = silentMarkerDb(idb);
    const told: Array<boolean | undefined> = [];
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: passedDeadline(),
    });
    // The discovery reads the markers too: the sibling is known from its capture.
    await seedCapture(idb, 'deadsib', 'm/9/0');
    const options = {
      uploadPipeline: okPipeline(),
      recoverReportsForSibling: () => Promise.resolve(),
      reconcileOwnQueue: (_markers: unknown, complete?: boolean) => {
        told.push(complete);
        return Promise.resolve(new Set<string>());
      },
    };
    await within(coex.recoverDeadSiblings(options), 'recoverDeadSiblings');
    silent.answer();
    await within(coex.lateRecovery(), 'lateRecovery');
    expect(told).toEqual([false, true]);
  });

  it('a late answer after release() recovers nothing more (the launch stopped)', async () => {
    const idb = new IDBFactory();
    await seedIncident(idb);
    const silent = silentMarkerDb(idb);
    const first = okPipeline();
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: passedDeadline(),
    });
    await within(
      coex.recoverDeadSiblings({
        uploadPipeline: first,
        recoverReportsForSibling: markerLeg(first),
      }),
      'recoverDeadSiblings',
    );
    coex.release();
    silent.answer();
    await within(coex.lateRecovery(), 'lateRecovery');
    expect(uploaded(first)).toEqual([]);
    expect(await rawKeys(idb)).toEqual(['deadsib/b1']); // still staged, for the next launch
  });

  it('a failed late recovery is told, never thrown', async () => {
    const idb = new IDBFactory();
    await seedMarker(idb, 'deadsib', 'inc1');
    await seedCapture(idb, 'deadsib', 'm/9/0');
    const silent = silentMarkerDb(idb);
    const onError = vi.fn();
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: passedDeadline(),
      onError,
    });
    let passes = 0;
    await within(
      coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: () => {
          passes += 1;
          return passes === 1 ? Promise.resolve() : Promise.reject(new Error('late leg failed'));
        },
      }),
      'recoverDeadSiblings',
    );
    silent.answer();
    await expect(within(coex.lateRecovery(), 'lateRecovery')).resolves.toBeUndefined();
    expect(passes).toBe(2);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'late leg failed' }));
  });

  it('a sibling whose ONLY trace is a marker IndexedDB holds is found by the pass the late answer runs', async () => {
    const idb = new IDBFactory();
    await seedMarker(idb, 'deadsib', 'inc1'); // no capture, no bundle: the discovery's marker load is its only source
    const silent = silentMarkerDb(idb);
    const seen: string[][] = [];
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: passedDeadline(),
    });
    const recoverReportsForSibling = ({ markers }: DeadSiblingRecovery) => {
      seen.push(markers.list().map((m) => m.request.id));
      return Promise.resolve();
    };
    await within(
      coex.recoverDeadSiblings({ uploadPipeline: okPipeline(), recoverReportsForSibling }),
      'recoverDeadSiblings',
    );
    expect(seen).toEqual([]); // not seen at all yet
    silent.answer();
    await within(coex.lateRecovery(), 'lateRecovery');
    expect(seen).toEqual([['inc1']]);
  });

  it("a sibling's hydration that goes silent after the discovery had its answer is recovered again once it answers", async () => {
    const idb = new IDBFactory();
    await seedIncident(idb);
    // The marker database opens; its readonly transactions after the first (the discovery's) complete only once `answer()` is called.
    let answer: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let reads = 0;
    const stalling = new Proxy(idb, {
      get(target, key, receiver) {
        if (key !== 'open') return Reflect.get(target, key, receiver);
        return (name: string, ...rest: unknown[]) => {
          const real = (target.open as (...a: unknown[]) => IDBOpenDBRequest).call(
            target,
            name,
            ...rest,
          );
          if (name !== markerDatabaseName(TOK)) return real;
          return new Proxy(real, {
            get(req, prop) {
              const value = Reflect.get(req, prop, req);
              if (prop !== 'result') return typeof value === 'function' ? value.bind(req) : value;
              const db = value as IDBDatabase;
              return new Proxy(db, {
                get(d, p) {
                  if (p !== 'transaction') {
                    const v = Reflect.get(d, p, d);
                    return typeof v === 'function' ? v.bind(d) : v;
                  }
                  return (stores: string, mode?: IDBTransactionMode) => {
                    const tx = d.transaction(stores, mode);
                    if (mode !== 'readonly') return tx;
                    reads += 1;
                    if (reads === 1) return tx;
                    return new Proxy(tx, {
                      get(t, q) {
                        const v = Reflect.get(t, q, t);
                        return typeof v === 'function' ? v.bind(t) : v;
                      },
                      set(t, q, handler) {
                        if (q === 'oncomplete') {
                          t.oncomplete = (e) => void gate.then(() => handler.call(t, e));
                          return true;
                        }
                        return Reflect.set(t, q, handler, t);
                      },
                    });
                  };
                },
              });
            },
            set(req, prop, handler) {
              return Reflect.set(req, prop, handler, req);
            },
          });
        };
      },
    });
    const first = okPipeline();
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      captureRecovery: true,
      indexedDB: stalling as IDBFactory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: passedDeadline(2), // the discovery answers in time; the hydration does not
    });
    await within(
      coex.recoverDeadSiblings({
        uploadPipeline: first,
        recoverReportsForSibling: markerLeg(first),
      }),
      'recoverDeadSiblings',
    );
    expect(uploaded(first)).toEqual([]);
    answer();
    await within(coex.lateRecovery(), 'lateRecovery');
    expect(uploaded(first)).toEqual(['inc1']);
  });

  it('a late recovery that fails with no onError given settles quietly (no unhandled rejection)', async () => {
    const idb = new IDBFactory();
    await seedCapture(idb, 'deadsib', 'm/9/0');
    const silent = silentMarkerDb(idb);
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: silent.factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: passedDeadline(),
    });
    let passes = 0;
    await expect(
      within(
        coex.recoverDeadSiblings({
          uploadPipeline: okPipeline(),
          recoverReportsForSibling: () => {
            passes += 1;
            return passes === 1 ? Promise.resolve() : Promise.reject(new Error('late leg failed'));
          },
        }),
        'recoverDeadSiblings',
      ),
    ).resolves.toBeUndefined();
    silent.answer();
    await expect(within(coex.lateRecovery(), 'lateRecovery')).resolves.toBeUndefined();
    expect(passes).toBe(2);
  });

  it('nothing pending: lateRecovery() settles at once (before any recovery, and after a complete one)', async () => {
    const coex = createCoexistence({
      appToken: TOK,
      persist: true,
      indexedDB: new IDBFactory(),
      locks: fakeLocks().manager,
    });
    await expect(within(coex.lateRecovery(), 'lateRecovery')).resolves.toBeUndefined();
    await within(coex.recoverDeadSiblings({ uploadPipeline: okPipeline() }), 'recoverDeadSiblings');
    await expect(within(coex.lateRecovery(), 'lateRecovery')).resolves.toBeUndefined();
  });

  it('ONE deadline for the launch: the discovery and every dead sibling’s hydration under a silent database arm one timer', async () => {
    const idb = new IDBFactory();
    for (const sib of ['sib1', 'sib2', 'sib3']) await seedCapture(idb, sib, 'm/9/0');
    const deadline = passedDeadline();
    const legs = vi.fn(() => Promise.resolve());
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: silentMarkerDb(idb).factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: deadline,
    });
    await within(
      coex.recoverDeadSiblings({ uploadPipeline: okPipeline(), recoverReportsForSibling: legs }),
      'recoverDeadSiblings',
    );
    expect(legs).toHaveBeenCalledTimes(3);
    expect(deadline.setTimer).toHaveBeenCalledTimes(1); // was 1 + 3: 2 s per dead sibling on top of the discovery's 2 s
  });

  it('the journal deadline defaults to 2000 ms', async () => {
    const idb = new IDBFactory();
    await seedCapture(idb, 'deadsib', 'm/9/0');
    const delays: number[] = [];
    const coex = createCoexistence({
      appToken: TOK,
      persist: false,
      captureRecovery: true,
      indexedDB: silentMarkerDb(idb).factory,
      locks: fakeLocks().manager,
      journalStorage: memoryJournal(),
      journal: {
        setTimer: (run, ms) => {
          delays.push(ms);
          queueMicrotask(run);
          return 0;
        },
        clearTimer: () => {},
      },
      onError: () => {},
    });
    await within(
      coex.recoverDeadSiblings({
        uploadPipeline: okPipeline(),
        recoverReportsForSibling: () => Promise.resolve(),
      }),
      'recoverDeadSiblings',
    );
    expect(delays).toEqual([2000]);
  });
});
