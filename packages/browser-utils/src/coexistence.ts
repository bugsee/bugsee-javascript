import {
  type BundleStore,
  createMarkerAwareBundleReplay,
  type ReportMarkerStore,
  type UploadPipeline,
} from '@bugsee/core';
import { NumberIsFinite } from '@bugsee/util';
import {
  type AsyncBlobStore,
  type AsyncKeyedStore,
  ambientIndexedDb,
  type BlobLoad,
  createIdbBlobStore,
  createIdbKeyedStore,
} from './idb';
import { createPersistentBundleStore } from './idb-bundle-store';
import { createPersistentReportMarkerStore } from './idb-report-marker-store';
import {
  bucketLockName,
  captureDatabaseName,
  coexistenceDatabaseName,
  createPrefixedBlobStore,
  createPrefixedKeyedStore,
  createReadOnlyKeyedStore,
  instanceLockName,
  makeInstanceId,
  markerDatabaseName,
  splitInstanceKey,
} from './instance-coexistence';
import {
  cleanupLegacyDatabases,
  LEGACY_CLEANUP_MIN_AGE_MS,
  type LegacyCleanupOutcome,
  type PassReport,
} from './legacy-cleanup';
import {
  createJournaledBlobStore,
  JOURNAL_LOAD_TIMEOUT_MS,
  JOURNAL_TTL_MS,
  type JournalOptions,
  type JournalStorage,
  pageLocalStorage,
} from './marker-journal';
import { recoverSiblingBundleQueue } from './recover-dead-instances';
import {
  ambientStorageBuckets,
  createBucketFactoryProvider,
  defaultIndexedDbNames,
  type StorageBucketManagerLike,
} from './storage-bucket';
import { createWebLockLiveness, type LockManagerLike } from './web-lock-liveness';

// The browser/worker multi-instance IndexedDB coexistence root. IndexedDB is origin-scoped, so N tabs + the page's workers all share it; this gives each
// launch its OWN per-instance namespace (a `"<instanceId>/"` key prefix) inside per-APP-TOKEN databases, has
// it hold ONE Web Lock for its lifetime (liveness), and — after launch — recovers ONLY DEAD siblings'
// leftover data (under each sibling's lock so concurrent peers don't double-recover). It covers, per
// instance, up to three durable stores, all keyed by the SAME instanceId + gated by the SAME lock:
//   • the durable BUNDLE queue        (db `bugsee-<hash>`)
//   • the capture-CHUNK store         (db `bugsee-capture-<hash>` — opt-in via `captureRecovery`)
//   • the report-MARKER store         (db `bugsee-markers-<hash>`)
// All recovery is DEAD-SIBLING recovery: a fresh instanceId per launch ⇒ self's namespaces are empty,
// so the prior crashed session is just a dead sibling. A LIVE sibling holds its lock ⇒ it is skipped ⇒ its
// data is never read, recovered, or swept (this is what closes the multi-tab capture-sweep hazard).

export interface CoexistenceOptions {
  /** The app token — namespaces every database + the per-instance lock names (the wrong-project guard). */
  appToken: string;
  /** Build the durable IndexedDB bundle queue (the platform's `persist` decision). */
  persist: boolean;
  /** Build per-instance capture-chunk + report-marker store VIEWS (browser capture recovery). Default false. */
  captureRecovery?: boolean;
  /** An explicit bundle-store override — bypasses bundle-queue coexistence (the caller owns bundle durability). */
  bundleOverride?: BundleStore;
  /** Best-effort error sink; durability/recovery must never throw into launch. */
  onError?: (error: unknown) => void;
  /** Web Locks manager. Default `navigator.locks` (degrades to no cross-instance recovery when absent). */
  locks?: LockManagerLike;
  /**
   * IDBFactory; injectable for tests. Default: the SDK's Storage Bucket where `navigator.storageBuckets` exists (Chromium 122+),
   * else `globalThis.indexedDB`. An explicit factory is used as given, and no bucket is opened.
   */
  indexedDB?: IDBFactory;
  /**
   * The Storage Bucket manager. Default `navigator.storageBuckets`; `null` opts out (default IndexedDB only). Ignored when
   * `indexedDB` is given. Data an earlier SDK left in the DEFAULT IndexedDB is still recovered (see `storage-bucket.ts`).
   */
  storageBuckets?: StorageBucketManagerLike | null;
  /**
   * The synchronous storage the report markers are journaled in, so a marker written or retired just before the page leaves is not
   * lost with its IndexedDB transaction (`marker-journal.ts`). Default the page's localStorage; none in a worker.
   */
  journalStorage?: JournalStorage;
  /**
   * OPT-IN, off by default: delete the legacy default-IndexedDB databases once they are drained, guarded against an older SDK still in
   * use in another tab (`legacy-cleanup.ts`). Only where this launch keeps its data in the Storage Bucket (else the default database IS
   * the live one, and is never deleted). `minAgeMs`: how long they must have been seen drained (default 7 days).
   */
  deleteDrainedLegacyDatabases?: { minAgeMs?: number };
  /** The clock the cleanup's age gate reads; injectable for tests. Default `Date.now`. */
  now?: () => number;
  /** The journal's deadline for IndexedDB, and its timer (`marker-journal.ts`); injectable for tests. Default 2 s, the global timer. */
  journal?: Pick<JournalOptions, 'loadTimeoutMs' | 'setTimer' | 'clearTimer'>;
}

/** What a launch's per-sibling capture/marker recovery is handed (see {@link RecoverDeadSiblingsOptions}). */
export interface DeadSiblingRecovery {
  /** The dead sibling's prefixed capture-chunk view — wrap it in `createIdbChunkBackend`. */
  captureView: AsyncKeyedStore;
  /** Its report-marker store, ALREADY hydrated — and the same handle the bundle-queue leg reconciled
   *  against, so the two legs cannot disagree about which incidents are still owed. It may list only
   *  PART of the sibling's markers (round 19: the marker database was silent, or failed); `captureView`
   *  is then read-only, so the leg cannot sweep a generation a marker it was not given still needs. */
  markers: ReportMarkerStore;
  /** Incidents the bundle-queue leg already settled with; pass straight to `recoverReports`. */
  skipReportIds: ReadonlySet<string>;
  /**
   * The upload pipeline the recovered incidents go through: the launch's own, except that once the launch is released it hands
   * nothing over (a bundle is refused as not settled, so its marker and chunks stay for the next launch). Pass it to
   * `recoverReports` instead of the launch's pipeline, since a pass can outlive its launch.
   */
  uploadPipeline: UploadPipeline;
}

export interface RecoverDeadSiblingsOptions {
  /** The base (direct) upload pipeline a dead sibling's already-assembled bundles are re-uploaded through. */
  uploadPipeline: UploadPipeline;
  /**
   * Reconcile a bundle queue that lives OUTSIDE coexistence — an explicit `bundleStore` override, which the
   * integrator keeps stable across launches — against ONE dead sibling's pending markers. Called (under that
   * sibling's lock, with its hydrated marker store) after its own prefixed queue has been replayed and BEFORE
   * its marker leg runs; the ids it returns are withheld from that leg exactly like the coexisting queue's.
   *
   * Without it an overridden store replays launch N−1's staged bundle while the marker leg rebuilds the SAME
   * incident from its still-pending marker — two uploads with differing payloads. Absent (the per-instance
   * IndexedDB queue) ⇒ nothing outside coexistence to reconcile.
   */
  reconcileOwnQueue?: (
    markers: Pick<ReportMarkerStore, 'list' | 'remove'>,
    complete: boolean,
  ) => Promise<ReadonlySet<string>>;
  /**
   * Called (at most once per scan, only with {@link reconcileOwnQueue}) when the scan could not look at every sibling: the default
   * database listing timed out, so which siblings and markers it holds is UNKNOWN. A dedicated signal, not a call of
   * `reconcileOwnQueue` (whose contract is one call per sibling that has markers).
   */
  scanIncomplete?: () => void;
  /** Launch-provided capture/marker recovery for ONE dead sibling. The launch builds the chunk backend over
   *  {@link DeadSiblingRecovery.captureView} and calls core `recoverReports` with its own context, passing
   *  the supplied `markers` + `skipReportIds` through unchanged.
   *  Omitted ⇒ only the bundle queue is recovered (a launch with capture recovery off). */
  recoverReportsForSibling?: (recovery: DeadSiblingRecovery) => Promise<void>;
}

/** The three shared per-token databases one pass discovers dead siblings in. */
interface StoreSet {
  bundleShared: AsyncBlobStore | undefined;
  captureShared: AsyncKeyedStore | undefined;
  markerShared: AsyncBlobStore | undefined;
}

export interface Coexistence {
  /** This launch's instance id (the key prefix + the lock id). */
  readonly instanceId: string;
  /** The durable bundle store to register (the override, the per-instance IDB store, or `undefined`). */
  readonly bundleStore: BundleStore | undefined;
  /** The per-instance capture-chunk store view (or `undefined`). Wrap in `createIdbChunkCaptureStore`. */
  readonly captureView: AsyncKeyedStore | undefined;
  /** The per-instance report-marker blob view (or `undefined`). Wrap in `createPersistentReportMarkerStore`. */
  readonly markerView: AsyncBlobStore | undefined;
  /**
   * Whether the marker store has a synchronous localStorage journal. Without one a removal issued during `pagehide` is an IndexedDB
   * delete the browser may drop, so a record meant to say "this page exited cleanly" cannot rely on it.
   */
  readonly markerJournaled: boolean;
  /** After launch: recover every DEAD sibling (re-upload its bundles + run its capture/marker recovery), each
   *  under its own lock. A no-op when this instance has no coexisting durable data. Safe to fire-and-forget. */
  recoverDeadSiblings(options: RecoverDeadSiblingsOptions): Promise<void>;
  /**
   * Settles once the recovery a SILENT marker database deferred has run (round 19). When the marker database had not answered by the
   * journal's deadline, `recoverDeadSiblings` recovered only what it could not upload twice; once the database answers (even after that
   * promise settled), the dead siblings are recovered again, in full, ONCE, unless `release()` came first. Settles at once when nothing
   * is deferred, and never while the database stays silent: nothing waits on it but a test.
   */
  lateRecovery(): Promise<void>;
  /**
   * What the opt-in legacy-database cleanup decided (it runs after the bucket's and the default database's passes, never holding the launch). Settles with
   * `undefined` when it is off, this launch keeps its data in the default database (no Storage Bucket), the launch was released first, there is
   * no durable store, it was called before `recoverDeadSiblings()`, the default-database listing timed out (unknown, not
   * "clean") or there was nothing to clean. Never rejects (unless the integrator's `onError` throws); it may stay pending while a bucket or default database
   * stays silent (as `lateRecovery()` can).
   */
  legacyCleanup(): Promise<LegacyCleanupOutcome | undefined>;
  /** Clean shutdown (idempotent): release the instance liveness lock — so this instance reads as dead and
   *  its leftovers are recoverable by the next launch — and close the shared IndexedDB connections. Call it
   *  AFTER the capture store has flushed; a later use of a store lazily reopens its connection. */
  release(): void;
}

/**
 * Whether `storage` holds a LIVE pending journaled PUT in `namespace`: stamped (`<ms>|<text>`) and within the journal's TTL, since
 * the journal sweeps anything else on load and there is then nothing to recover. A tombstone only matters beside a marker in a
 * database that exists. An unreadable storage holds none.
 */
const journalHasEntries = (storage: JournalStorage | undefined, namespace: string): boolean => {
  try {
    for (let index = 0; index < (storage?.length ?? 0); index += 1) {
      const key = storage?.key(index) ?? '';
      if (!key.startsWith(`${namespace}:p:`)) continue;
      const stamp = /^(\d+)\|/.exec(storage?.getItem(key) ?? '');
      if (stamp !== null && Date.now() - Number(stamp[1]) <= JOURNAL_TTL_MS) {
        return true;
      }
    }
  } catch {
    // unreadable: none
  }
  return false;
};

/** The host's default IndexedDB factory, or undefined when it cannot be read. */
const ambientIndexedDbOrUndefined = (): IDBFactory | undefined => ambientIndexedDb() ?? undefined;

/** The page's `navigator.locks`, or undefined when absent; a throwing getter (sandboxed frames) counts as absent. */
function pageLocks(): LockManagerLike | undefined {
  try {
    return (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  } catch {
    return undefined;
  }
}

/** How many journal deadlines an integrator-owned queue waits for the default database listing (it must see the pass, so longer than a bounded launch, but never unbounded). */
const OWNED_QUEUE_LISTING_FACTOR = 5;

/** What stands in for a default-IndexedDB database that was never opened (its listing timed out): it holds nothing, answers nothing. */
const UNOPENED = new Error(
  'the default IndexedDB did not answer its listing; the database is not opened',
);
/** A write that is never confirmed (so a tombstone is kept: the database may still hold the marker). */
const refuse = (): Promise<never> => Promise.reject(UNOPENED);
const unopenedBlobs: AsyncBlobStore = {
  loadAll: refuse, // a FAILED load: the journal alone is replayed, as a partial one
  put: refuse,
  remove: refuse,
};
const unopenedChunks: AsyncKeyedStore = {
  put: refuse, // never written: a journal-only pass is partial, so its capture view is read-only
  readPrefix: () => Promise.resolve([]),
  keys: () => Promise.resolve([]),
  deletePrefix: refuse,
};

/** Build the multi-instance-safe coexistence root for a launch (bundle queue + optional capture/markers). */
export function createCoexistence(options: CoexistenceOptions): Coexistence {
  const { appToken, persist, captureRecovery, bundleOverride } = options;
  // The stand-in for a default database that was never opened rejects on every touch: that is told ONCE, not per load/tombstone/retire.
  let toldUnopened = false;
  const onError =
    options.onError === undefined
      ? undefined
      : (error: unknown): void => {
          if (error === UNOPENED) {
            if (toldUnopened) return;
            toldUnopened = true;
          }
          options.onError?.(error);
        };
  // Every instance of the origin opens the SAME bucket (a constant name), else siblings could not find each other's leftovers. A
  // bucket that will not open fails this launch's stores (told to onError), never the launch itself.
  // Opened only when some store will use it: a launch with no durable data must not create a bucket.
  const usesStores = (bundleOverride === undefined && persist) || captureRecovery === true;
  const bucketManager =
    options.indexedDB !== undefined || options.storageBuckets === null || !usesStores
      ? undefined
      : (options.storageBuckets ?? ambientStorageBuckets());
  const bucketFactory =
    bucketManager !== undefined ? createBucketFactoryProvider(bucketManager, onError) : undefined;
  // A bucket that will not open fails the stores built over it; a launch whose stores are never touched must not leak that
  // rejection into the host as `unhandledrejection`. (The provider keeps the first outcome, so this also starts the open.)
  bucketFactory?.().catch(() => undefined);
  const idbOption =
    options.indexedDB !== undefined
      ? { indexedDB: options.indexedDB }
      : bucketFactory !== undefined
        ? { indexedDB: bucketFactory }
        : {};
  const instanceId = makeInstanceId();

  // The durable bundle queue: an explicit override bypasses coexistence; else `persist` builds the
  // per-instance IndexedDB store under db `bugsee-<hash>`.
  let bundleStore: BundleStore | undefined;
  let bundleShared: AsyncBlobStore | undefined;
  if (bundleOverride !== undefined) {
    bundleStore = bundleOverride;
  } else if (persist) {
    bundleShared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName(appToken),
      ...idbOption,
    });
    bundleStore = createPersistentBundleStore(
      createPrefixedBlobStore(bundleShared, instanceId),
      onError,
    );
  }

  // The marker journal lives in the page's localStorage, one namespace per DATABASE (below), so the legacy marker view is
  // journaled through the SAME storage as the primary one.
  const journalStorage =
    captureRecovery === true
      ? (options.journalStorage ?? pageLocalStorage(undefined, onError)) // blocked: told
      : undefined;
  // The journal replays over EVERY entry of its namespace and drops the tombstones the loaded database does not hold, so two
  // databases must never share one: the bucket's gets its own, and the default database keeps the namespace every earlier SDK
  // (and the legacy view below) journals in. An older tab's tombstone is then read only against the database it was made for.
  const journaled = (raw: AsyncBlobStore, namespace: string): AsyncBlobStore =>
    createJournaledBlobStore(raw, {
      storage: journalStorage as JournalStorage,
      namespace,
      ...options.journal,
      ...(onError !== undefined ? { onError } : {}),
    });

  // The capture-chunk + report-marker stores: per-token databases, per-instance prefixed VIEWS the launch
  // wraps. Only built when capture recovery is enabled.
  let captureView: AsyncKeyedStore | undefined;
  let markerView: AsyncBlobStore | undefined;
  let captureShared: AsyncKeyedStore | undefined;
  let markerShared: AsyncBlobStore | undefined;
  if (captureRecovery === true) {
    captureShared = createIdbKeyedStore({
      databaseName: captureDatabaseName(appToken),
      storeName: 'capture',
      ...idbOption,
    });
    // Journaled UNDER the instance prefix (it wraps the shared store), so a dead sibling's journal is read by its recovery too.
    markerShared = journaled(
      createIdbBlobStore({
        databaseName: markerDatabaseName(appToken),
        storeName: 'markers',
        ...idbOption,
      }),
      bucketManager !== undefined
        ? `${markerDatabaseName(appToken)}:bucket`
        : markerDatabaseName(appToken),
    );
    captureView = createPrefixedKeyedStore(captureShared, instanceId);
    markerView = createPrefixedBlobStore(markerShared, instanceId);
  }

  // Hold the instance lock for this realm's lifetime iff there is per-instance durable data a sibling could
  // recover. The same lock covers bundles + chunks + markers (all keyed by this instanceId).
  const liveness = createWebLockLiveness(
    options.locks ?? pageLocks(),
    onError !== undefined ? (message) => onError(new Error(message)) : undefined,
  );
  const coexisting = bundleShared !== undefined || captureShared !== undefined;
  const releaseInstance = coexisting
    ? liveness.holdSelf(instanceLockName(appToken, instanceId))
    : () => {};
  // The companion lock says "this instance keeps its data in the bucket, never in the default database": what a cleanup of the legacy
  // databases tells a newer SDK from an older one by (`legacy-cleanup.ts`).
  const releaseBucket =
    coexisting && bucketManager !== undefined
      ? liveness.holdSelf(bucketLockName(appToken, instanceId))
      : () => {};
  const releaseLock = (): void => {
    releaseInstance();
    releaseBucket();
  };

  let released = false;
  /** The recovery a silent marker database deferred, once it has answered; settled when there is none. */
  let deferred: Promise<void> = Promise.resolve();
  let legacyCleanupResult: Promise<LegacyCleanupOutcome | undefined> = Promise.resolve(undefined);

  const primary: StoreSet = { bundleShared, captureShared, markerShared };
  // The DEFAULT-IndexedDB databases an earlier SDK left, opened only for recovery (nothing is ever written to them) and only the
  // ones the default IndexedDB actually holds, so a fresh install creates none. The capture and marker databases are one leg
  // (a sibling's chunks are recovered against its markers), so either one present brings both.
  let legacyStores: Promise<StoreSet | undefined> | undefined;
  /** The default-database listing missed its deadline: what it holds is UNKNOWN, not absent. */
  let legacyListingTimedOut = false;
  /** What the default IndexedDB held of ours when it was listed, and every name this launch's stores could make a database of. */
  let legacyNames: string[] = [];
  let legacyWanted: string[] = [];
  const legacySet = (bounded: boolean): Promise<StoreSet | undefined> => {
    legacyStores ??= (async () => {
      if (bucketFactory === undefined || released) {
        return undefined;
      }
      const wanted: string[] = [];
      legacyWanted = wanted;
      if (bundleShared !== undefined) wanted.push(coexistenceDatabaseName(appToken));
      if (captureShared !== undefined)
        wanted.push(captureDatabaseName(appToken), markerDatabaseName(appToken));
      // Listing the databases can hang too (a stuck IndexedDB): bounded like the pass; a listing that fails finds none, and a late one is UNKNOWN (nothing is opened; a journal-held marker is still recovered, and an owned queue is told the scan is incomplete).
      const listing = defaultIndexedDbNames(wanted);
      // An integrator-owned queue must see this pass, so it gets a longer bound, never none: a listing that hangs would hold the launch forever.
      const listed = await withDeadline(
        listing,
        undefined,
        bounded ? 1 : OWNED_QUEUE_LISTING_FACTOR,
      );
      if (listed === undefined) {
        legacyListingTimedOut = true;
        // Unknown, not absent: nothing is opened on a default IndexedDB that just hung. But a marker an older launch left in the page's
        // localStorage journal is readable without it: recovered from the journal alone (a PARTIAL load, so nothing is swept and every
        // tombstone stays). Known limit, accepted (the merge base had it too): the incident is delivered from the marker without the capture
        // chunks and any staged bundle the default database holds, which that database was never opened to match.
        return captureShared !== undefined &&
          journalHasEntries(journalStorage, markerDatabaseName(appToken))
          ? {
              bundleShared: undefined,
              captureShared: unopenedChunks,
              markerShared: journaled(unopenedBlobs, markerDatabaseName(appToken)),
            }
          : undefined;
      }
      const present = listed;
      const hasBundles = present.includes(coexistenceDatabaseName(appToken));
      // An older launch whose IndexedDB would not open can leave a marker in the page's localStorage journal alone.
      const hasCapture =
        present.includes(captureDatabaseName(appToken)) ||
        present.includes(markerDatabaseName(appToken)) ||
        journalHasEntries(journalStorage, markerDatabaseName(appToken));
      if (!hasBundles && !hasCapture) {
        return undefined;
      }
      legacyNames = present;
      const bundleRaw = hasBundles
        ? createIdbBlobStore({ databaseName: coexistenceDatabaseName(appToken) })
        : undefined;
      const captureRaw = hasCapture
        ? createIdbKeyedStore({ databaseName: captureDatabaseName(appToken), storeName: 'capture' })
        : undefined;
      const markerRaw = hasCapture
        ? createIdbBlobStore({ databaseName: markerDatabaseName(appToken), storeName: 'markers' })
        : undefined;
      return {
        bundleShared: bundleRaw,
        captureShared: captureRaw,
        // Journaled in the namespace earlier SDKs used (the bucket's view has its own), so a marker an older tab journaled but
        // never committed, or a tombstone it left for one it delivered, is read against the database that holds its capture data.
        markerShared:
          markerRaw !== undefined ? journaled(markerRaw, markerDatabaseName(appToken)) : undefined,
      };
    })();
    return legacyStores;
  };

  const setTimer =
    options.journal?.setTimer ?? ((run: () => void, ms: number) => globalThis.setTimeout(run, ms));
  const clearTimer =
    options.journal?.clearTimer ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  /** `work`, or `fallback` once the journal's deadline passes first (the timer is armed per call and always cleared). */
  const withDeadline = async <T>(work: Promise<T>, fallback: T, factor = 1): Promise<T> => {
    let handle: unknown;
    const deadline = new Promise<T>((resolve) => {
      handle = setTimer(
        () => resolve(fallback),
        (options.journal?.loadTimeoutMs ?? JOURNAL_LOAD_TIMEOUT_MS) * factor,
      );
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimer(handle);
    }
  };

  const closeNow = (legacy: StoreSet | undefined): void => {
    legacy?.bundleShared?.close?.();
    legacy?.captureShared?.close?.();
    legacy?.markerShared?.close?.();
  };
  const closeLegacy = (): void => {
    void legacyStores?.then(closeNow);
  };

  /**
   * One recovery pass over every dead sibling. Resolves with `late`, when the marker database answers, if it was SILENT at the
   * journal's deadline during this pass (some marker load was partial, and IndexedDB may yet answer in full).
   */
  const recoverPass = async (
    { bundleShared, captureShared, markerShared }: StoreSet,
    {
      uploadPipeline: livePipeline,
      recoverReportsForSibling,
      reconcileOwnQueue,
    }: RecoverDeadSiblingsOptions,
  ): Promise<{ late?: Promise<void>; report: PassReport }> => {
    const report: PassReport = {
      sawLive: false,
      partial: false,
      errors: 0,
      lateOutstanding: false,
      discovered: 0,
    };
    // Every error this pass meets is counted (a pass with any is not clean enough to delete a database over), then told.
    const passError = (error: unknown): void => {
      report.errors += 1;
      onError?.(error);
    };
    // A pass can outlive its launch (the default-database pass is only bounded by a deadline): once `release()` has run, nothing
    // more is handed to the stopped launch's upload pipeline. A refused bundle is simply retained (not settled) for the next launch.
    const uploadPipeline: UploadPipeline = {
      ...livePipeline, // the pipelines are plain objects of closures
      enqueue: (bundle, enqueueOptions) =>
        released ? Promise.resolve({ ok: false }) : livePipeline.enqueue(bundle, enqueueOptions),
    };
    let late = undefined as Promise<void> | undefined;
    // Discover dead-sibling instanceIds from the union of every shared store we have: the bundle +
    // marker blobs (cheap full loads) and the capture store (a keys-only scan — no values). A read failure
    // on any source is isolated to onError and just contributes no ids.
    const ids = new Set<string>();
    const collect = async (loader: () => Promise<string[]>): Promise<void> => {
      try {
        for (const key of await loader()) {
          const split = splitInstanceKey(key);
          if (split !== undefined && split.instanceId !== instanceId) {
            ids.add(split.instanceId);
          }
        }
      } catch (error) {
        passError(error);
      }
    };
    const sources: Array<Promise<void>> = [];
    if (bundleShared !== undefined) {
      const blob = bundleShared;
      sources.push(collect(() => blob.loadAll().then((es) => es.map(([k]) => k))));
    }
    if (markerShared !== undefined) {
      const blob = markerShared;
      // A partial marker load can hide a sibling whose only trace is a marker IndexedDB holds: it is found by the pass the late
      // answer runs.
      const load = (): Promise<BlobLoad> =>
        blob.loadAllStatus?.() ?? blob.loadAll().then((entries) => ({ entries, complete: true }));
      sources.push(
        collect(() =>
          load().then((status) => {
            late ??= status.late;
            if (!status.complete) report.partial = true;
            return status.entries.map(([k]) => k);
          }),
        ),
      );
    }
    if (captureShared !== undefined) {
      const keyed = captureShared;
      sources.push(collect(() => keyed.keys('')));
    }
    await Promise.all(sources);
    report.discovered = ids.size;

    // Recover each dead sibling under its lock (a live sibling holds it ⇒ skipped). Re-upload its bundles
    // directly (no re-persist into our queue) + run its capture/marker recovery. Per-sibling failures are
    // isolated so one bad sibling doesn't abort the others.
    //
    // Recovery double-upload: those two legs can both hold the SAME incident. `client.ts`'s
    // submitReport writes an incident's report marker before assembly and clears it only once the upload
    // SETTLES, while the durable queue stages the assembled bundle before that upload — a tab/worker
    // killed inside that window leaves both. Core's `createMarkerAwareBundleReplay` reconciles them PER
    // INCIDENT (on the report id the durable frame carries): the staged bundle is delivered and its
    // now-redundant marker retired, and only that id is withheld from the marker leg. Everything else —
    // a blob whose incident has no pending marker, or a frame too old to carry an id — replays exactly
    // as before. This lives HERE, not in a tier above, so the browser and the (service) worker share one
    // implementation; both drive their queue replay through the same wrapped pipeline.
    //
    // A PARTIAL marker list (round 19: the marker database was silent at the journal's deadline, or failed) is not every incident the
    // sibling still owes. Each leg then does only what it can retire: the replay defers a blob whose incident is not listed (its marker
    // may be one IndexedDB holds), the marker leg rebuilds what is listed but sweeps nothing, and an outside queue holds back what names
    // an incident.
    await Promise.all(
      [...ids].map((deadId) =>
        liveness
          .recoverIfDead(instanceLockName(appToken, deadId), async () => {
            if (released) {
              report.partial = true;
              return;
            }
            // The sibling's markers, read ONCE and shared by both legs. Built only when the launch has a
            // marker leg at all — with none, the queue is the only path and there is nothing to dedup.
            let markers: ReportMarkerStore | undefined;
            let complete = true;
            if (
              recoverReportsForSibling !== undefined &&
              captureShared !== undefined &&
              markerShared !== undefined
            ) {
              const store = createPersistentReportMarkerStore(
                createPrefixedBlobStore(markerShared, deadId),
                passError,
              );
              const hydration = await store.hydration; // list() must reflect what the dead instance actually left
              complete = hydration.complete;
              if (!complete) report.partial = true;
              late ??= hydration.late;
              markers = store;
            }

            const skipReportIds = new Set<string>();
            if (bundleShared !== undefined) {
              const replay =
                markers !== undefined
                  ? createMarkerAwareBundleReplay({
                      markers,
                      pipeline: uploadPipeline,
                      onError: passError,
                      complete,
                    })
                  : undefined;
              await recoverSiblingBundleQueue(
                bundleShared,
                deadId,
                replay?.pipeline ?? uploadPipeline,
                passError,
              );
              if (replay !== undefined) {
                for (const id of replay.skipReportIds) {
                  skipReportIds.add(id);
                }
              }
            }
            if (released) {
              report.partial = true;
              return; // stopped meanwhile: what is left stays for the next launch
            }
            // …and the same reconciliation for a queue OUTSIDE coexistence (an explicit `bundleStore`),
            // which is shared by every launch and so can hold this dead sibling's staged bundles.
            if (markers !== undefined && reconcileOwnQueue !== undefined) {
              for (const id of await reconcileOwnQueue(markers, complete)) {
                skipReportIds.add(id);
              }
            }

            if (released) {
              report.partial = true;
              return;
            }
            if (markers !== undefined && captureShared !== undefined) {
              const view = createPrefixedKeyedStore(captureShared, deadId);
              await recoverReportsForSibling?.({
                captureView: complete ? view : createReadOnlyKeyedStore(view),
                markers,
                skipReportIds,
                uploadPipeline,
              });
            }
          })
          .then((ran) => {
            if (!ran) report.sawLive = true; // held: alive (or Web Locks cannot say), its data untouched
          })
          .catch(passError),
      ),
    );
    report.lateOutstanding = late !== undefined;
    // Wrapped: an async function that returned the promise itself would adopt it, and wait for IndexedDB after all.
    return late === undefined ? { report } : { late, report };
  };

  return {
    instanceId,
    bundleStore,
    captureView,
    markerView,
    markerJournaled: journalStorage !== undefined,
    release: () => {
      released = true;
      releaseLock();
      bundleShared?.close?.();
      captureShared?.close?.();
      markerShared?.close?.();
      closeLegacy();
    },
    recoverDeadSiblings: async (recoverOptions) => {
      if (!coexisting) {
        return;
      }
      // One pass over a store set, then (once a silent marker database answers) ONE more, in full. Resolves, after the first pass, with
      // the promise of that second one; wrapped, because an async function returning the promise itself would adopt it.
      // `report` settles with what the set's passes saw, once the late one (if any) has run: the first pass's sightings of a live sibling
      // or an error stand, and what is partial or owed is what the LAST pass left.
      const withLate = async (
        set: StoreSet,
      ): Promise<{ done: Promise<void>; report: Promise<PassReport> }> => {
        const { late, report: first } = await recoverPass(set, recoverOptions);
        if (late === undefined) return { done: Promise.resolve(), report: Promise.resolve(first) };
        const report = late
          .then(async (): Promise<PassReport> => {
            if (released) return { ...first, partial: true };
            const last = (await recoverPass(set, recoverOptions)).report;
            return {
              sawLive: first.sawLive || last.sawLive,
              errors: first.errors + last.errors,
              partial: last.partial,
              lateOutstanding: last.lateOutstanding,
              discovered: first.discovered + last.discovered,
            };
          })
          /* v8 ignore start -- defensive: recoverPass isolates every failure itself and `late` never rejects; this only keeps a surprise off `unhandledrejection` */
          .catch((error: unknown): PassReport => {
            onError?.(error);
            return { ...first, errors: first.errors + 1, partial: true };
          });
        /* v8 ignore stop */
        return { done: report.then(() => undefined), report };
      };
      // What the default IndexedDB still holds (an earlier SDK's leftovers) runs ALONGSIDE the bucket's pass. Its FIRST pass is
      // part of this scan (the launch's recovery reconciles an integrator-owned queue right after the scan returns, and must see
      // the markers that pass settles), but only up to the journal's deadline: a default database that never answers must not hold
      // the healthy bucket's recovery (except for an integrator-owned queue, below). Its late second pass is covered by `lateRecovery()` (a test, never a `stop()`).
      let legacyTail: Promise<void> = Promise.resolve();
      let legacyReport: Promise<PassReport> | undefined;
      const legacyBounded = legacySet(recoverOptions.reconcileOwnQueue === undefined)
        .then(async (legacy) => {
          // A listing that timed out is an INCOMPLETE scan (whatever the journal gave): an owned queue cannot know which incidents the
          // default markers still claim, so it is told, and holds back every bundle that names an incident (no double upload next launch).
          if (legacyListingTimedOut && recoverOptions.reconcileOwnQueue !== undefined) {
            recoverOptions.scanIncomplete?.();
          }
          if (legacy === undefined) return;
          const first = withLate(legacy);
          legacyTail = first.then((settled) => settled.done);
          legacyReport = first.then((settled) => settled.report);
          // An integrator-owned queue is reconciled right after the scan returns and must see what this pass settles (core would
          // otherwise release blobs whose incidents the marker leg is about to rebuild), so it waits for the whole first pass.
          if (recoverOptions.reconcileOwnQueue !== undefined) {
            await first;
            return;
          }
          await withDeadline(first, undefined);
        })
        /* v8 ignore start -- defensive: recoverPass isolates every failure itself; this only keeps a surprise off `unhandledrejection` */
        .catch((error: unknown) => onError?.(error));
      /* v8 ignore stop */
      /* v8 ignore start -- defensive, as above */
      const tell = (error: unknown): void => onError?.(error);
      /* v8 ignore stop */
      // The opt-in cleanup of the drained legacy databases runs once the default database's passes (the late one too) have settled.
      const cleanup = options.deleteDrainedLegacyDatabases;
      // A fresh listing of what the default IndexedDB holds of ours (a peer may have deleted it since this launch listed): a listing that
      // fails throws, and is never taken for "drained".
      const presentNow = async (): Promise<string[]> => {
        const factory = ambientIndexedDb();
        // Without a listing, nothing can be read without risking the creation of a database that does not exist: fail closed.
        if (typeof factory.databases !== 'function')
          throw new Error('indexedDB.databases() is unavailable');
        const all = (await factory.databases()).map((db) => db.name ?? '');
        // Names this launch's passes may themselves have created (a sibling's capture leg opens its database) count, so they go too.
        return legacyWanted.filter((name) => all.includes(name));
      };
      const cleanupStorage =
        cleanup === undefined ? undefined : (options.journalStorage ?? pageLocalStorage(undefined));
      // It waits for the bucket's own pass too: a sibling that pass is recovering holds its instance lock for the while, which a
      // cleanup would read as an older tab alive.
      let primarySettled!: () => void;
      const primaryGate = new Promise<void>((resolve) => {
        primarySettled = resolve;
      });
      legacyCleanupResult = legacyBounded
        .then(() => legacyTail)
        .then(() => (cleanup === undefined ? undefined : primaryGate)) // an opted-out launch does not wait on the bucket's pass
        .then(async (): Promise<LegacyCleanupOutcome | undefined> => {
          if (
            cleanup === undefined ||
            legacyReport === undefined ||
            released ||
            legacyNames.length === 0
          ) {
            return undefined;
          }
          const report = await legacyReport;
          const outcome = await cleanupLegacyDatabases({
            appToken,
            instanceId,
            presentNames: presentNow,
            report,
            liveness,
            // a NaN, negative or missing age must not switch the age gate off
            minAgeMs:
              typeof cleanup.minAgeMs === 'number' &&
              NumberIsFinite(cleanup.minAgeMs) &&
              cleanup.minAgeMs >= 0
                ? cleanup.minAgeMs
                : LEGACY_CLEANUP_MIN_AGE_MS,
            now: options.now ?? Date.now,
            listKeys: async () => {
              // Every database that EXISTS NOW is read, with a store of its own (one an older tab created after this launch listed is
              // read too; opening one that does not exist would create it).
              const present = await presentNow();
              const keys: string[] = [];
              if (present.includes(coexistenceDatabaseName(appToken))) {
                const store = createIdbBlobStore({
                  databaseName: coexistenceDatabaseName(appToken),
                });
                try {
                  keys.push(...(await store.loadAll()).map(([k]) => k));
                } finally {
                  store.close?.();
                }
              }
              if (present.includes(captureDatabaseName(appToken))) {
                const store = createIdbKeyedStore({
                  databaseName: captureDatabaseName(appToken),
                  storeName: 'capture',
                });
                try {
                  keys.push(...(await store.keys('')));
                } finally {
                  store.close?.();
                }
              }
              if (present.includes(markerDatabaseName(appToken))) {
                const store = createIdbBlobStore({
                  databaseName: markerDatabaseName(appToken),
                  storeName: 'markers',
                });
                try {
                  keys.push(...(await store.loadAll()).map(([k]) => k));
                } finally {
                  store.close?.();
                }
              }
              return keys;
            },
            closeStores: async () => await legacyStores?.then(closeNow),
            indexedDB: ambientIndexedDbOrUndefined,
            storage: cleanupStorage,
            // The legacy journal namespace is this launch's concern whenever it has a marker leg at all.
            journalNamespace:
              captureShared !== undefined ? markerDatabaseName(appToken) : undefined,
            withDeadline: (work, fallback) =>
              withDeadline(work, fallback, OWNED_QUEUE_LISTING_FACTOR),
            journalTtlMs: JOURNAL_TTL_MS,
          });
          // Told, so an integrator can see the one outcome that matters in the field: a delete that stays QUEUED in the browser (and will run
          // whenever the older tab's connection closes), or a listing/delete that failed.
          if (outcome === 'blocked' || outcome === 'failed') {
            onError?.(
              new Error(
                `legacy IndexedDB cleanup: the delete of the drained default databases ended ${outcome}`,
              ),
            );
          }
          return outcome;
        })
        /* v8 ignore start -- defensive: the cleanup never throws (every step is isolated); this only keeps a surprise off `unhandledrejection` */
        .catch((error: unknown): undefined => {
          onError?.(error);
          return undefined;
        });
      /* v8 ignore stop */
      const legacyDone = legacyBounded.then(() =>
        legacyTail
          .catch(tell)
          .then(() => legacyCleanupResult)
          .finally(() => closeLegacy()),
      );
      let primaryFirst: { done: Promise<void> };
      try {
        [primaryFirst] = await Promise.all([withLate(primary), legacyBounded]);
        /* v8 ignore start -- defensive: a pass isolates its own failures, so this only guarantees the cleanup is never left waiting on a pass that threw */
      } catch (error) {
        primarySettled();
        throw error;
      }
      /* v8 ignore stop */
      primaryFirst.done.then(primarySettled, primarySettled);
      // Not awaited: a database that never answers must not hold the launch's recovery, nor a `stop()` that waits for it.
      deferred = Promise.all([primaryFirst.done, legacyDone]).then(() => undefined);
    },
    lateRecovery: () => deferred,
    legacyCleanup: () => legacyCleanupResult,
  };
}
