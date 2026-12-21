// A tiny async key→bytes store over IndexedDB — the durable substrate for the browser's persistent
// stores (bundle queue now, capture store later). It exposes the minimal async surface the in-memory
// mirror needs (load-all on open, put, remove); the sync-contract adaptation lives in the mirror, not
// here. The IDBFactory is injectable so tests run against fake-indexeddb (or a real browser).

/** The minimal async key→bytes durable store the in-memory mirrors write through to. */
/** A load that says whether it is ALL a store holds (see {@link AsyncBlobStore.loadAllStatus}). */
export interface BlobLoad {
  entries: Array<[string, Uint8Array]>;
  /** False: the store did not answer in time, or failed; it may hold more than `entries`. */
  complete: boolean;
  /** A load that was partial because the store was only SILENT: settles once it has answered (never, if it never does). */
  late?: Promise<void>;
}

export interface AsyncBlobStore {
  /** Read every [id, bytes] pair currently persisted (for hydrating the mirror on open). */
  loadAll(): Promise<Array<[string, Uint8Array]>>;
  /**
   * {@link loadAll}, telling a complete answer from a partial one. Only a store that can answer partially has it (the marker journal,
   * which does not wait on IndexedDB for ever); without it a load that resolves is complete and one that rejects is not.
   */
  loadAllStatus?(): Promise<BlobLoad>;
  /** Persist `bytes` under `id`, replacing any existing value. */
  put(id: string, bytes: Uint8Array): Promise<void>;
  /** Remove the value under `id`; a no-op if absent. */
  remove(id: string): Promise<void>;
  /** Close the database connection (a later call lazily reopens it). Optional: wrappers/fakes may omit it. */
  close?(): void;
}

export interface IdbBlobStoreOptions {
  /** IndexedDB database name. Default 'bugsee'. */
  databaseName?: string;
  /** Object store name. Default 'bundles'. */
  storeName?: string;
  /**
   * IDB factory; injectable for tests. Default globalThis.indexedDB. May be a PROMISE of one, or a function that returns one
   * (asked at every open): a Storage Bucket's `indexedDB` is only known once the bucket has opened, and a deleted bucket's factory
   * must be replaced (`storage-bucket.ts`).
   */
  indexedDB?: IDBFactory | PromiseLike<IDBFactory> | (() => PromiseLike<IDBFactory>);
}

// Close a connection once it has opened; a connection that never opened has nothing to close.
const closeQuietly = (pending: Promise<IDBDatabase> | undefined): void => {
  void pending?.then(
    (db) => db.close(),
    () => undefined,
  );
};

// Run `use` against the factory, waiting for it when it is a promise (a bucket still opening). A plain factory is used
// synchronously, exactly as before.
const withFactory = <T>(
  source: IDBFactory | PromiseLike<IDBFactory> | (() => PromiseLike<IDBFactory>),
  use: (factory: IDBFactory) => Promise<T>,
): Promise<T> =>
  typeof source === 'function'
    ? Promise.resolve(source()).then(use)
    : typeof (source as PromiseLike<IDBFactory> | undefined)?.then === 'function'
      ? Promise.resolve(source as PromiseLike<IDBFactory>).then(use)
      : use(source as IDBFactory);

const reqError = (req: { error: DOMException | null }): Error =>
  req.error ?? new Error('indexedDB request failed');

// The host's `indexedDB`: a sandboxed frame throws on the read itself. Unreadable = absent (the lazy `open()`
// then rejects, which the store's callers already treat as "no persistence").
export function ambientIndexedDb(): IDBFactory {
  try {
    return globalThis.indexedDB;
  } catch {
    // Typed as present to match `globalThis.indexedDB`; the lazy `idb.open` inside the open promise then
    // throws a TypeError, which rejects exactly like a host that has no IndexedDB at all.
    return undefined as unknown as IDBFactory;
  }
}

/**
 * One lazily opened IndexedDB connection that heals: a failed open is not cached (the next call tries again), a connection the
 * browser closes under us (a full disk, an eviction or deleted bucket, a `versionchange` from another tab) is forgotten so the NEXT
 * call reopens instead of failing forever with InvalidStateError, and `close()` releases it (a later call lazily reopens).
 */
function createConnection(
  idb: NonNullable<IdbBlobStoreOptions['indexedDB']>,
  databaseName: string,
  storeName: string,
): { withDb: <T>(use: (db: IDBDatabase) => Promise<T>) => Promise<T>; close: () => void } {
  let dbPromise: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    if (dbPromise === undefined) {
      const mine: Promise<IDBDatabase> = withFactory(
        idb,
        (factory) =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const request = factory.open(databaseName, 1);
            request.onupgradeneeded = () => {
              request.result.createObjectStore(storeName);
            };
            request.onsuccess = () => {
              const db = request.result;
              // The browser may close a connection under us (a full disk, an eviction, a `versionchange` from another
              // tab): forget it so the NEXT call reopens instead of failing forever with InvalidStateError.
              const forget = (): void => {
                if (dbPromise === mine) {
                  dbPromise = undefined;
                }
              };
              db.onclose = forget;
              db.onversionchange = () => {
                forget();
                db.close();
              };
              resolve(db);
            };
            request.onerror = () => reject(reqError(request));
          }),
      );
      dbPromise = mine;
      // A failed open is not cached forever: the next call tries again.
      mine.catch(() => {
        if (dbPromise === mine) {
          dbPromise = undefined;
        }
      });
    }
    return dbPromise;
  };

  // A call that finds the connection already closing throws `InvalidStateError` from `db.transaction()`: the cached
  // handle is dead, so drop it and let the next call reopen (the failing call itself still fails, and says why).
  const withDb = <T>(use: (db: IDBDatabase) => Promise<T>): Promise<T> => {
    const attempt = open();
    return attempt.then(use).catch((error: unknown) => {
      // Only if the cached connection is still the one that failed: another call may have reopened a newer one since,
      // and dropping THAT would orphan an open connection nothing can close (it blocks other tabs' upgrades).
      if (
        (error as { name?: unknown } | null)?.name === 'InvalidStateError' &&
        dbPromise === attempt
      ) {
        dbPromise = undefined;
        closeQuietly(attempt);
      }
      throw error;
    });
  };

  // Release the connection (clean shutdown). A later call lazily reopens, so a straggling write is never lost.
  const close = (): void => {
    const pending = dbPromise;
    dbPromise = undefined;
    closeQuietly(pending);
  };

  return { withDb, close };
}

/** Build an {@link AsyncBlobStore} over IndexedDB (lazily opening the database on first use). */
export function createIdbBlobStore(options: IdbBlobStoreOptions = {}): AsyncBlobStore {
  const databaseName = options.databaseName ?? 'bugsee';
  const storeName = options.storeName ?? 'bundles';
  const idb = options.indexedDB ?? ambientIndexedDb();

  const { withDb, close } = createConnection(idb, databaseName, storeName);

  // Run a single-request read/write transaction and resolve with the request result — ON COMMIT.
  //
  // IndexedDB makes a write durable at COMMIT, not at request success: a transaction can report every
  // request successful and still abort at commit (commit-time quota accounting, disk-full at flush, an
  // I/O error, a UA-initiated abort). Resolving on `request.onsuccess` therefore told the durable bundle
  // queue that a bundle was staged which IndexedDB then rolled back — and the queue answers
  // `UploadResult.retained` from that, on the strength of which the client retires the incident's report
  // marker. The report AND its recording were then gone, with no next launch able to rebuild them.
  // `loadAll` below already waited for the transaction; the writers did not.
  const run = <T>(
    mode: IDBTransactionMode,
    exec: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> =>
    withDb(
      (db) =>
        new Promise<T>((resolve, reject) => {
          const transaction = db.transaction(storeName, mode);
          const request = exec(transaction.objectStore(storeName));
          transaction.oncomplete = () => resolve(request.result);
          transaction.onabort = () => reject(transaction.error ?? reqError(request));
          request.onerror = () => reject(reqError(request));
        }),
    );

  return {
    loadAll: () =>
      withDb(
        (db) =>
          new Promise<Array<[string, Uint8Array]>>((resolve, reject) => {
            const transaction = db.transaction(storeName, 'readonly');
            const store = transaction.objectStore(storeName);
            const keysRequest = store.getAllKeys();
            const valuesRequest = store.getAll();
            transaction.oncomplete = () => {
              const keys = keysRequest.result;
              const values = valuesRequest.result as Uint8Array[];
              resolve(keys.map((key, index) => [String(key), values[index] as Uint8Array]));
            };
            transaction.onerror = () =>
              reject(transaction.error ?? new Error('indexedDB loadAll failed'));
            // an ABORTED read (the connection closing under it) fires onabort, not onerror: without this it never settled
            transaction.onabort = () =>
              reject(transaction.error ?? new Error('indexedDB loadAll aborted'));
          }),
      ),
    put: (id, bytes) => run('readwrite', (store) => store.put(bytes, id)).then(() => undefined),
    remove: (id) => run('readwrite', (store) => store.delete(id)).then(() => undefined),
    close,
  };
}

/**
 * A minimal async keyed byte store with PREFIX range reads/deletes — the durable substrate for the
 * IndexedDB chunk backend (the durable-as-captured capture store). Keys are strings; a prefix scan uses
 * an inclusive [prefix, prefix+'￿'] key range, so fixed-width zero-padded keys (`d/<gen>/<chunk>/
 * <seq>`, `m/<gen>/<chunk>`) read/delete a chunk or generation as one range.
 */
export interface AsyncKeyedStore {
  /** Persist `bytes` under `key`, replacing any existing value. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Read every [key, bytes] whose key starts with `prefix`, ascending by key. */
  readPrefix(prefix: string): Promise<Array<[string, Uint8Array]>>;
  /** List every KEY starting with `prefix`, ascending — values NOT read (cheap `getAllKeys`, for
   *  enumerating instance prefixes during multi-instance discovery without loading the data). */
  keys(prefix: string): Promise<string[]>;
  /** Delete every key starting with `prefix`; a no-op if none match. */
  deletePrefix(prefix: string): Promise<void>;
  /** Close the database connection (a later call lazily reopens it). Optional: wrappers/fakes may omit it. */
  close?(): void;
}

/** Build an {@link AsyncKeyedStore} over IndexedDB (lazily opening the database on first use). */
export function createIdbKeyedStore(options: IdbBlobStoreOptions = {}): AsyncKeyedStore {
  const databaseName = options.databaseName ?? 'bugsee';
  const storeName = options.storeName ?? 'keyed';
  const idb = options.indexedDB ?? ambientIndexedDb();

  const { withDb, close } = createConnection(idb, databaseName, storeName);

  // The inclusive prefix range: all keys k with prefix ≤ k ≤ prefix+'￿'. With fixed-width padded
  // keys this matches exactly the intended chunk/generation group and nothing beyond it.
  const prefixRange = (prefix: string): IDBKeyRange => IDBKeyRange.bound(prefix, `${prefix}￿`);

  return {
    // Resolved on COMMIT, for the same reason as `run` above — this is the durable-as-captured chunk
    // store, where "the entry is safely on disk" is the whole contract.
    put: (key, bytes) =>
      withDb(
        (db) =>
          new Promise<void>((resolve, reject) => {
            const transaction = db.transaction(storeName, 'readwrite');
            const request = transaction.objectStore(storeName).put(bytes, key);
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error ?? reqError(request));
            request.onerror = () => reject(reqError(request));
          }),
      ),

    readPrefix: (prefix) =>
      withDb(
        (db) =>
          new Promise<Array<[string, Uint8Array]>>((resolve, reject) => {
            const transaction = db.transaction(storeName, 'readonly');
            const store = transaction.objectStore(storeName);
            const range = prefixRange(prefix);
            const keysRequest = store.getAllKeys(range);
            const valuesRequest = store.getAll(range);
            transaction.oncomplete = () => {
              const keys = keysRequest.result;
              const values = valuesRequest.result as Uint8Array[];
              resolve(keys.map((key, index) => [String(key), values[index] as Uint8Array]));
            };
            transaction.onerror = () =>
              reject(transaction.error ?? new Error('indexedDB readPrefix failed'));
            // an ABORTED read (the connection closing under it) fires onabort, not onerror: without this it never settled
            transaction.onabort = () =>
              reject(transaction.error ?? new Error('indexedDB readPrefix aborted'));
          }),
      ),

    keys: (prefix) =>
      withDb(
        (db) =>
          new Promise<string[]>((resolve, reject) => {
            const request = db
              .transaction(storeName, 'readonly')
              .objectStore(storeName)
              .getAllKeys(prefixRange(prefix));
            request.onsuccess = () => resolve(request.result.map((key) => String(key)));
            request.onerror = () => reject(reqError(request));
          }),
      ),

    deletePrefix: (prefix) =>
      withDb(
        (db) =>
          new Promise<void>((resolve, reject) => {
            const request = db
              .transaction(storeName, 'readwrite')
              .objectStore(storeName)
              .delete(prefixRange(prefix));
            request.onsuccess = () => resolve();
            request.onerror = () => reject(reqError(request));
          }),
      ),

    close,
  };
}
