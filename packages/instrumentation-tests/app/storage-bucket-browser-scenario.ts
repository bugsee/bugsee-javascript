// The page `storage-bucket.browser.e2e.ts` runs in REAL Chromium (Storage Buckets exist there: 122+).
//   ?mode=migrate  a DEAD tab of an older SDK left a bundle in the origin's DEFAULT IndexedDB; the upgraded SDK must still upload it.
//   ?mode=offline  the collector is unreachable, so a logged report stays in the durable queue: it must be in the `bugsee` BUCKET.
// `window.__E2E_PROBE__()` reports where every database lives, read from the page.
import { launch } from '@bugsee/browser';

interface StorageBucketManagerLike {
  open(name: string): Promise<{ indexedDB: IDBFactory; estimate(): Promise<{ quota?: number }> }>;
  keys(): Promise<string[]>;
}

import { coexistenceDatabaseName, createIdbBlobStore, makeInstanceId } from '@bugsee/browser-utils';
import { assembleBundle, createReportingRequest, serializeBundle } from '@bugsee/core';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
  __E2E_PROBE__?: () => Promise<unknown>;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const TOKEN = 'e2e-app-token';
const mode = new URLSearchParams(location.search).get('mode') ?? 'migrate';

async function seedDeadTabInDefaultDatabase(): Promise<void> {
  const dead = makeInstanceId(); // no tab holds its lock: dead
  const request = createReportingRequest({
    source: { type: 'crash', mechanism: 'uncaught' },
    id: 'queued-before-upgrade',
    summary: 'queued before the upgrade',
  });
  const bundle = assembleBundle(request, new Map(), {
    appToken: TOKEN,
    environment: {
      platform: { type: 'web' as const, version: '1' },
      runtime: { type: 'web' as const, version: '' },
      sdk: { version: '0.0.0', type: 'javascript' as const },
    },
    attributes: {},
    clock: { wallNow: () => Date.now(), monotonicNow: () => performance.now() },
  });
  const store = createIdbBlobStore({ databaseName: coexistenceDatabaseName(TOKEN) });
  await store.put(
    `${dead}/staged-1`,
    serializeBundle({ ...bundle, reportId: 'queued-before-upgrade' }),
  );
  store.close?.();
}

const names = async (factory: IDBFactory): Promise<string[]> =>
  (await factory.databases()).map((d) => d.name ?? '').sort();

const countKeys = (factory: IDBFactory, database: string, store: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const open = factory.open(database);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(store)) {
        db.close();
        resolve(0);
        return;
      }
      const request = db.transaction(store, 'readonly').objectStore(store).count();
      request.onsuccess = () => {
        db.close();
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    };
  });

async function probe(): Promise<unknown> {
  const buckets = (navigator as unknown as { storageBuckets: StorageBucketManagerLike })
    .storageBuckets;
  const bucketNames = await buckets.keys(); // BEFORE opening it ourselves: what the SDK created
  const bucket = await buckets.open('bugsee');
  return {
    bucketNames,
    bucketQuota: (await bucket.estimate()).quota,
    bucketDatabases: await names(bucket.indexedDB),
    defaultDatabases: await names(indexedDB),
    bucketQueued: await countKeys(bucket.indexedDB, coexistenceDatabaseName(TOKEN), 'bundles'),
    defaultQueued: await countKeys(indexedDB, coexistenceDatabaseName(TOKEN), 'bundles'),
  };
}

async function main(): Promise<void> {
  const endpoint = mode === 'offline' ? 'http://127.0.0.1:9/' : w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') throw new Error('__E2E_COLLECTOR__ is not set');
  w.__E2E_PROBE__ = probe;
  if (mode === 'migrate') await seedDeadTabInDefaultDatabase();
  const client = await launch(TOKEN, {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: true,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  if (mode === 'offline') {
    void client.logException(new Error('stays queued'));
  }
  await new Promise((resolve) => setTimeout(resolve, 800)); // let the launch recovery / staging run
  if (mode === 'migrate') await client.flush();
}

main().then(
  () => {
    bridge.state = 'done';
  },
  (err: unknown) => {
    bridge.error = String(err);
    bridge.state = 'failed';
  },
);
