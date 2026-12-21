import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ambientStorageBuckets,
  createBucketFactoryProvider,
  defaultIndexedDbNames,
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

  it('rejects, telling onError, when the bucket will not open (rejection or sync throw): no silent switch of database', async () => {
    const onError = vi.fn();
    const denied = new Error('denied');
    await expect(
      openStorageBucketFactory({ open: () => Promise.reject(denied) }, onError),
    ).rejects.toBe(denied);
    expect(onError).toHaveBeenCalledWith(denied);
    const thrown = new Error('sync');
    await expect(
      openStorageBucketFactory(
        {
          open: () => {
            throw thrown;
          },
        },
        onError,
      ),
    ).rejects.toBe(thrown);
    expect(onError).toHaveBeenLastCalledWith(thrown);
  });

  it('rejects when the bucket exposes no indexedDB, and works without an onError', async () => {
    const open = () => Promise.resolve({} as { indexedDB: IDBFactory });
    await expect(openStorageBucketFactory({ open })).rejects.toThrow('no indexedDB');
  });
});

describe('defaultIndexedDbNames', () => {
  it('returns only the names the default IndexedDB holds', async () => {
    const open = (name: string) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open(name, 1);
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
      });
    expect(await defaultIndexedDbNames(['bugsee-probe-a'])).toEqual([]);
    await open('bugsee-probe-a');
    expect(await defaultIndexedDbNames(['bugsee-probe-b', 'bugsee-probe-a'])).toEqual([
      'bugsee-probe-a',
    ]);
    expect(await defaultIndexedDbNames(['bugsee-probe-b'])).toEqual([]);
  });

  it('returns every name (look) only when the host cannot list databases at all', async () => {
    vi.stubGlobal('indexedDB', {});
    expect(await defaultIndexedDbNames(['x', 'y'])).toEqual(['x', 'y']);
  });

  it('returns none when listing FAILS or there is no IndexedDB (guessing would create empty databases)', async () => {
    vi.stubGlobal('indexedDB', { databases: () => Promise.reject(new Error('no')) });
    expect(await defaultIndexedDbNames(['x'])).toEqual([]);
    vi.stubGlobal('indexedDB', undefined);
    expect(await defaultIndexedDbNames(['x'])).toEqual([]);
  });
});

describe('createBucketFactoryProvider', () => {
  const fakeFactory = () => {
    const errors: Array<() => void> = [];
    const opened: string[] = [];
    const factory = {
      open: (name: string, version?: number) => {
        opened.push(`${name}@${version}`);
        // only an 'error' listener heals the provider: record the event type so a test can pin it
        return {
          addEventListener: (type: string, run: () => void) => {
            if (type === 'error') errors.push(run);
          },
        };
      },
    } as unknown as IDBFactory;
    return { factory, errors, opened };
  };

  it('opens the bucket once, and hands out a factory that forwards open to it', async () => {
    const fake = fakeFactory();
    const open = vi.fn(() => Promise.resolve({ indexedDB: fake.factory }));
    const provider = createBucketFactoryProvider({ open });
    const first = await provider();
    expect(await provider()).toBe(first);
    first.open('db', 3);
    expect(fake.opened).toEqual(['db@3']);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('asks the bucket again after a database open on its factory ERRORS (a deleted bucket’s factory is dead for good)', async () => {
    const first = fakeFactory();
    const second = fakeFactory();
    const open = vi
      .fn()
      .mockResolvedValueOnce({ indexedDB: first.factory })
      .mockResolvedValueOnce({ indexedDB: second.factory });
    const provider = createBucketFactoryProvider({ open });
    (await provider()).open('db');
    first.errors[0]?.(); // the open failed: the bucket is gone
    const next = await provider();
    next.open('db');
    expect(open).toHaveBeenCalledTimes(2);
    expect(second.opened).toEqual(['db@undefined']);
  });

  it('asks the bucket again after open() THROWS synchronously (a deleted bucket), and rethrows to the caller', async () => {
    const boom = new Error('InvalidStateError');
    const dead = {
      open: () => {
        throw boom;
      },
    } as unknown as IDBFactory;
    const fresh = fakeFactory();
    const open = vi
      .fn()
      .mockResolvedValueOnce({ indexedDB: dead })
      .mockResolvedValueOnce({ indexedDB: fresh.factory });
    const provider = createBucketFactoryProvider({ open });
    const factory = await provider();
    expect(() => factory.open('db')).toThrow(boom);
    (await provider()).open('db');
    expect(open).toHaveBeenCalledTimes(2);
    expect(fresh.opened).toEqual(['db@undefined']);
  });

  it('a stale factory failing late does not forget the NEWER one', async () => {
    const first = fakeFactory();
    const second = fakeFactory();
    const open = vi
      .fn()
      .mockResolvedValueOnce({ indexedDB: first.factory })
      .mockResolvedValueOnce({ indexedDB: second.factory });
    const provider = createBucketFactoryProvider({ open });
    (await provider()).open('db');
    (await provider()).open('db');
    first.errors[0]?.(); // the first bucket died
    (await provider()).open('db'); // the bucket is asked again: second factory is current
    first.errors[1]?.(); // the STALE factory's other open fails late: must not forget the newer one
    await provider();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed bucket open (asked once, not on every call)', async () => {
    const open = vi.fn(() => Promise.reject(new Error('denied')));
    const provider = createBucketFactoryProvider({ open }, () => {});
    await expect(provider()).rejects.toThrow('denied');
    await expect(provider()).rejects.toThrow('denied');
    expect(open).toHaveBeenCalledTimes(1);
  });
});
