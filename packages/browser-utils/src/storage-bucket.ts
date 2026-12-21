import { ambientIndexedDb } from './idb';

// A dedicated Storage Bucket (Chromium 122+, `navigator.storageBuckets`) for the durable capture buffer + bundle queue.
//
// WHY: the origin's default IndexedDB is evicted as ONE unit under storage pressure, and is the same quota the app's own
// heavy storage use runs into. In a named bucket our data is evicted (and quota-accounted) independently of the app's: the
// app's data is not taken down with ours, and ours is not taken down with the app's.
//
// CHOICES, and why:
//  - durability 'relaxed': a committed IndexedDB transaction already survives a tab kill or a browser crash (that is a process
//    death, not an OS one); 'strict' additionally fsyncs every commit, which only buys survival of an OS crash / power loss and
//    would put that cost on the capture hot path (one commit per chunk). Crash recovery is about the former.
//  - persisted NOT requested: `persisted: true` would make the bucket exempt from eviction, i.e. a monitoring SDK claiming
//    unevictable space out of the APP's quota, which is the app's call not ours, and where granted it is a heuristic that may
//    also be denied. A non-persistent bucket still gains the isolation above.
//  - quota: a hard cap on the bucket, so a runaway capture buffer hits `QuotaExceededError` inside OUR bucket (which the stores
//    already treat as "no more durability") instead of eating the app's allowance.
//
// ONE NAME for every instance in the origin (tabs, workers, SDK versions): instances only find each other's leftovers when
// they open the SAME bucket, so the name is a constant, never derived from options.
//
// EVICTION: the browser may delete this bucket at any time (storage pressure). Pending bundles and capture chunks in it are
// then gone (a bucket deleted mid-session makes its factory fail every open: `createBucketFactoryProvider` asks the bucket again
// for the next one, so durable capture resumes in the fresh bucket): that is the same loss as an eviction of the default database, just no longer coupled to the app's data. The next
// launch opens a fresh empty bucket and carries on; nothing throws.
//
// MIGRATION: data a previous SDK left in the DEFAULT IndexedDB is never copied: `coexistence.ts` recovers dead siblings from the
// bucket AND, alongside it, from the legacy default databases (journaled in the namespace earlier SDKs used; the bucket's marker
// journal has its own, since a journal replay clears tombstones the loaded database does not hold). A queued report is uploaded
// whichever store holds it. A bucket that cannot be opened leaves THIS launch with no durable stores (reported to onError): the
// legacy leftovers are still recovered. RECOVERY READS ONE WAY: a later launch that opts out of the bucket (`storageBuckets: null`,
// an injected `indexedDB`) never opens it, so what a bucket-era sibling left there is not recovered by that launch.

export const STORAGE_BUCKET_NAME = 'bugsee';
/**
 * The bucket's hard quota in bytes (1 GiB). ONE bucket is shared by every tab and worker of the origin plus dead siblings'
 * leftovers (each instance's durable window defaults to 30 MB and `maxDataSize` is the host's), so this is a runaway guard, not a
 * tight budget. The disk-pressure monitor reads origin-wide headroom, which this cap never undercuts by much.
 */
export const STORAGE_BUCKET_QUOTA_BYTES = 1024 * 1024 * 1024;

/** The slice of `StorageBucket` the stores use. */
export interface StorageBucketLike {
  readonly indexedDB: IDBFactory;
}

/** The slice of `StorageBucketManager` (`navigator.storageBuckets`) used to open the bucket. */
export interface StorageBucketManagerLike {
  open(
    name: string,
    options?: { durability?: 'strict' | 'relaxed'; persisted?: boolean; quota?: number },
  ): Promise<StorageBucketLike>;
}

/** `navigator.storageBuckets` (page or worker), or undefined where absent; a throwing getter counts as absent. */
export function ambientStorageBuckets(): StorageBucketManagerLike | undefined {
  try {
    const manager = (globalThis as { navigator?: { storageBuckets?: StorageBucketManagerLike } })
      .navigator?.storageBuckets;
    return typeof manager?.open === 'function' ? manager : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Open the SDK's bucket and resolve with its IndexedDB factory. REJECTS (after telling `onError`) when the bucket cannot be opened
 * (denied, quota, a sandboxed frame): the stores built over it then fail like any store whose database will not open, so this
 * launch has no durable stores. It does NOT fall back to the default IndexedDB: the marker journal is named for the database a
 * launch writes to, and a launch that silently wrote to another one would split an incident's journal and its data.
 */
export function openStorageBucketFactory(
  manager: StorageBucketManagerLike,
  onError?: (error: unknown) => void,
): Promise<IDBFactory> {
  return Promise.resolve()
    .then(() =>
      manager.open(STORAGE_BUCKET_NAME, {
        durability: 'relaxed',
        persisted: false,
        quota: STORAGE_BUCKET_QUOTA_BYTES,
      }),
    )
    .then((bucket) => {
      const factory = bucket.indexedDB;
      if (factory == null) {
        throw new Error('storage bucket has no indexedDB');
      }
      return factory;
    })
    .catch((error: unknown) => {
      onError?.(error);
      throw error;
    });
}

/**
 * The subset of `names` the default IndexedDB holds (a database the SDK never created is not opened, so a fresh install leaves
 * none). A host that cannot list databases at all gets every name (look); a listing that FAILS gets none: guessing would create
 * empty databases in the app's storage, and the next launch looks again.
 */
export async function defaultIndexedDbNames(names: readonly string[]): Promise<string[]> {
  try {
    const factory = ambientIndexedDb();
    if (typeof factory.databases !== 'function') {
      return [...names];
    }
    const present = await factory.databases();
    return names.filter((name) => present.some((db) => db.name === name));
  } catch {
    return [];
  }
}

/**
 * A provider of the bucket's IndexedDB factory that SURVIVES the bucket being deleted mid-session (eviction under storage
 * pressure): a factory taken from a deleted bucket fails every later open for good, while a fresh `storageBuckets.open()` works.
 * The first call opens the bucket (and a failure to open is kept, so a denied bucket is asked once); a database open that then
 * ERRORS (event or synchronous throw) on the returned factory forgets it, so the next open asks the bucket again.
 */
export function createBucketFactoryProvider(
  manager: StorageBucketManagerLike,
  onError?: (error: unknown) => void,
): () => Promise<IDBFactory> {
  let current: Promise<IDBFactory> | undefined;
  return () => {
    current ??= openStorageBucketFactory(manager, onError).then(
      (real) =>
        ({
          open: (name: string, version?: number) => {
            // A dead (deleted) bucket's factory fails EITHER by throwing from `open()` or by firing `error` on the request: both forget it.
            const forget = (): void => {
              if (current === mine) current = undefined;
            };
            let request: IDBOpenDBRequest;
            try {
              request = real.open(name, version);
            } catch (error) {
              forget();
              throw error;
            }
            request.addEventListener('error', forget);
            return request;
          },
        }) as unknown as IDBFactory, // the stores only ever call `open`
    );
    const mine = current;
    return current;
  };
}
