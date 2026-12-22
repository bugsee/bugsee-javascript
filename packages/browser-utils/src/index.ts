// @bugsee/browser-utils
// Browser runtime primitives shared by the browser / web-worker / service-worker tiers:
// the fetch HttpTransport + IndexedDB-backed durable stores (DOM instrumentation — pending).
export {
  type Coexistence,
  type CoexistenceOptions,
  createCoexistence,
  type DeadSiblingRecovery,
  type RecoverDeadSiblingsOptions,
} from './coexistence';
export {
  createFetchTransport,
  type FetchLike,
  type FetchTransportOptions,
  fetchTransport,
} from './fetch-transport';
export {
  type AsyncBlobStore,
  type AsyncKeyedStore,
  createIdbBlobStore,
  createIdbKeyedStore,
  type IdbBlobStoreOptions,
} from './idb';
export {
  createPersistentBundleStore,
  type PersistentBundleStore,
} from './idb-bundle-store';
export {
  createIdbChunkBackend,
  createIdbChunkCaptureStore,
  type IdbChunkBackendOptions,
  type IdbChunkCaptureStoreOptions,
} from './idb-chunk-backend';
export {
  createPersistentReportMarkerStore,
  type PersistentReportMarkerStore,
} from './idb-report-marker-store';
export {
  captureDatabaseName,
  coexistenceDatabaseName,
  createPrefixedBlobStore,
  createPrefixedKeyedStore,
  hashToken,
  INSTANCE_LOCK_PREFIX,
  instanceLockName,
  makeInstanceId,
  markerDatabaseName,
  splitInstanceKey,
} from './instance-coexistence';
export {
  LEGACY_CLEANUP_MIN_AGE_MS,
  type LegacyCleanupOutcome,
} from './legacy-cleanup';
export { recoverSiblingBundleQueue } from './recover-dead-instances';
export {
  STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_QUOTA_BYTES,
  type StorageBucketLike,
  type StorageBucketManagerLike,
} from './storage-bucket';
export {
  isTerminationMarker,
  TERMINATION_ORIGIN,
  TERMINATION_PROBABLE,
  terminationRecordIds,
} from './termination-records';
export {
  createWebLockLiveness,
  type LockManagerLike,
  WEB_LOCKS_UNAVAILABLE_WARNING,
  type WebLockLiveness,
} from './web-lock-liveness';
export {
  announceWorkerSession,
  observeWorkerSessions,
  type PageEvents,
  WORKER_SESSIONS_CHANNEL,
  type WorkerSessionChannel,
  type WorkerSessionChannelFactory,
  type WorkerSessionObserver,
  type WorkerSessionOptions,
} from './worker-sessions';
