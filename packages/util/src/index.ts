// @bugsee/util
// Pure utilities: env detection, Deferred, base64, sha256, deep-merge, json-safe-stringify, exponential-backoff, fflate re-export

export type { BackoffOptions } from './backoff';
export { computeBackoff } from './backoff';
export { fromBase64, toBase64 } from './base64';
export type { PlainObject } from './deep-merge';
export { deepMerge } from './deep-merge';
export type { Deferred } from './deferred';
export { createDeferred, isThenable } from './deferred';
export { describeValue } from './describe-value';
export {
  isBrowser,
  isBun,
  isCloudflareWorker,
  isElectronMain,
  isElectronRenderer,
  isNode,
  isServiceWorker,
  isVercelEdge,
  isWebWorker,
} from './env';
export {
  gunzipSync,
  gzipSync,
  strFromU8,
  strToU8,
  unzipSync,
  Zip,
  ZipDeflate,
  ZipPassThrough,
  zipSync,
} from './fflate';
export {
  aggregateInteractionTiming,
  computeInteractionSubParts,
  type InteractionSubParts,
  type InteractionTimingLike,
} from './interaction-timing';
export * from './intrinsics';
export { jsonSafeStringify } from './json-safe-stringify';
export { MAX_TIMER_DELAY_MS, normalizeTimeout } from './normalize-timeout';
export * from './pinned-global';
export { randomId } from './random-id';
export { readCallerOptions } from './read-options';
export { guardedSink, reportGuarded, withGuardedOnError } from './report-guarded';
export { reportOncePerMessage } from './report-once';
export { resolveFlushTimeout } from './resolve-flush-timeout';
export { type SettleThenReportOptions, settleThenReport } from './settle-then-report';
export { sha256Hex } from './sha256';
export { sha256HexSyncShort } from './sha256-sync';
export { resolveTimeOrigin } from './time-origin';
export { startQuietTimer } from './unpatched-timer';
export { utf8ByteLength } from './utf8-byte-length';
