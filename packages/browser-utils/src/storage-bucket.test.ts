import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ambientStorageBuckets,
  defaultIndexedDbHasAny,
  openStorageBucketFactory,
  STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_QUOTA_BYTES,
} from './storage-bucket';

afterEach(() => vi.unstubAllGlobals());

describe('ambientStorageBuckets', () => {
  it('returns navigator.storageBuckets when it can open a bucket', () => {
    const manager = { open: vi.fn() };
    vi.stubGlobal('navigator', { storageBuckets: manager });
    expect(ambientStorageBuckets()).toBe(manager);
  });

  it('is undefined without a navigator, without the API, or with one that cannot open', () => {
    vi.stubGlobal('navigator', undefined);
    expect(ambientStorageBuckets()).toBeUndefined();
    vi.stubGlobal('navigator', {});
    expect(ambientStorageBuckets()).toBeUndefined();
    vi.stubGlobal('navigator', { storageBuckets: {} });
    expect(ambientStorageBuckets()).toBeUndefined();
  });

  it('treats a throwing getter (sandboxed frame) as absent', () => {
    vi.stubGlobal('navigator', {
      get storageBuckets(): never {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    expect(ambientStorageBuckets()).toBeUndefined();
  });
});

describe('openStorageBucketFactory', () => {
  it('opens the one well-known bucket (relaxed, not persisted, quota-capped) and returns its factory', async () => {
    const idb = new IDBFactory();
    const open = vi.fn(() => Promise.resolve({ indexedDB: idb }));
    expect(await openStorageBucketFactory({ open })).toBe(idb);
    expect(open).toHaveBeenCalledWith('bugsee', {
      durability: 'relaxed',
      persisted: false,
      quota: 1024 * 1024 * 1024,
    });
    expect(STORAGE_BUCKET_NAME).toBe('bugsee');
    expect(STORAGE_BUCKET_QUOTA_BYTES).toBe(1024 * 1024 * 1024);
  });

  it('falls back to the default factory, telling onError, when the bucket will not open (rejection or sync throw)', async () => {
    const onError = vi.fn();
    const denied = new Error('denied');
    expect(await openStorageBucketFactory({ open: () => Promise.reject(denied) }, onError)).toBe(
      globalThis.indexedDB,
    );
    expect(onError).toHaveBeenCalledWith(denied);
    const thrown = new Error('sync');
    expect(
      await openStorageBucketFactory(
        {
          open: () => {
            throw thrown;
          },
        },
        onError,
      ),
    ).toBe(globalThis.indexedDB);
    expect(onError).toHaveBeenLastCalledWith(thrown);
  });

  it('falls back when the bucket exposes no indexedDB, and works without an onError', async () => {
    const open = () => Promise.resolve({} as { indexedDB: IDBFactory });
    expect(await openStorageBucketFactory({ open })).toBe(globalThis.indexedDB);
  });
});

describe('defaultIndexedDbHasAny', () => {
  it('is true only when the default IndexedDB holds one of the names', async () => {
    const open = (name: string) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open(name, 1);
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
      });
    expect(await defaultIndexedDbHasAny(['bugsee-probe-a'])).toBe(false);
    await open('bugsee-probe-a');
    expect(await defaultIndexedDbHasAny(['bugsee-probe-b', 'bugsee-probe-a'])).toBe(true);
    expect(await defaultIndexedDbHasAny(['bugsee-probe-b'])).toBe(false);
  });

  it('looks (true) when the host cannot list databases, and also when it throws (it then looks)', async () => {
    vi.stubGlobal('indexedDB', {});
    expect(await defaultIndexedDbHasAny(['x'])).toBe(true);
    vi.stubGlobal('indexedDB', { databases: () => Promise.reject(new Error('no')) });
    expect(await defaultIndexedDbHasAny(['x'])).toBe(true);
    vi.stubGlobal('indexedDB', undefined);
    expect(await defaultIndexedDbHasAny(['x'])).toBe(true);
  });
});
