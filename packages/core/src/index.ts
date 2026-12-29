// @bugsee/core — the SDK kernel: Client, single global Environment, event hubs +
// EventEmitter, Interceptor/CaptureProvider/DetectionProvider + extension registry, ring buffers,
// the event/trigger pipeline, and BundleWriter. Built incrementally, test-first.

export {
  createServiceContainer,
  defineService,
  type InstantiationMode,
  type Provider,
  type Service,
  type ServiceContainer,
  type ServiceFactory,
  type ServiceToken,
  serviceToken,
} from '@bugsee/service';
export {
  createMultiKeyEmitter,
  createTrackerRegistry,
  type EventListener,
  type EventSubscribable,
  InterceptorBase,
  type MultiKeyEmitter,
  MultiKeyEmitterBase,
  type ScreenEvents,
  ScreenTracker,
  type ScreenView,
  type ScreenViewObject,
  type TrackerRegistry,
} from '@bugsee/trackers';
export type { AttributeValue } from '@bugsee/types';
// Diagnostics helpers for packages that read a host option themselves (framework adapters) and must warn about
// an invalid value without ever breaking launch; they live in @bugsee/util. `readCallerOptions` is the one guarded read of an
// application-supplied options argument (round 20), for the adapters that take no direct @bugsee/util dependency.
// `settleThenReport` is @internal (shared by the adapters; not public API; see its definition in @bugsee/util).
export {
  describeValue,
  readCallerOptions,
  reportGuarded,
  resolveFlushTimeout,
  settleThenReport,
} from '@bugsee/util';
export {
  type AppIdentity,
  type AppIdentitySource,
  bundledAppIdentity,
  findNearestPackageVersion,
  PACKAGE_VERSION_MAX_DEPTH,
  type PackageVersionIo,
  resolveAppIdentity,
} from './app-identity';
export { createDisabledClientForMissingToken, isValidAppToken } from './app-token';
/** @internal The platform tiers locate caller-supplied bytes (an HTTP body chunk) through it. */
export { byteView } from './attachment-data';
export {
  addReportAttachment,
  decodeRequestFromMarker,
  encodeRequestForMarker,
  MAX_USER_ATTACHMENT_BYTES,
  MAX_USER_ATTACHMENTS,
} from './attachments';
export {
  type BlackoutChangeOptions,
  type BlackoutGate,
  type BlackoutState,
  BlackoutToken,
  createBlackoutState,
} from './blackout';
export { type BugseeApiOptions, createBugseeApi } from './bugsee-api';
export {
  assembleBundle,
  type BundleAssemblyContext,
  /** @internal The request-context stores apply the global `setAttribute` rule through it. */
  settableAttribute,
} from './bundle-assembler';
export {
  asBody,
  type BundleBody,
  type BundleBodyLike,
  createMemoryBody,
  isBundleBody,
} from './bundle-body';
export {
  type BlobBundleBody,
  type BundleSink,
  type BundleSinkWriter,
  createBlobSink,
  createMemorySink,
  isBlobBundleBody,
} from './bundle-sink';
export { assembleBundleStream } from './bundle-stream-assembler';
export { createBundleUploader } from './bundle-uploader';
export { type BundleFile, writeBundleZip } from './bundle-writer';
export { createCaptureAggregator } from './capture-aggregator';
export {
  type CaptureCoordinator,
  createCaptureCoordinator,
  type OptionGate,
} from './capture-coordinator';
export { CaptureDataEntryBase, defaultEntryFactory } from './capture-data-entry';
export { drainReified, streamReified } from './capture-drain';
export { createCaptureExporter } from './capture-exporter';
export { CaptureProviderBase } from './capture-provider-base';
export {
  createMarkerAwareBundleReplay,
  type MarkerAwareBundleReplay,
  type MarkerAwareBundleReplayOptions,
  type RecoverReportsOptions,
  recoverReports,
} from './capture-recovery';
export {
  BUGSEE_SDK_VERSION,
  type BugseeCarrier,
  type CarrierRelaunchClaim,
  clearCarrierClient,
  contributeServiceManifest,
  getCarrier,
  getCarrierBlackout,
  getCarrierClient,
  getCarrierLifecycleSlot,
  getCarrierOwnRelaunchClaim,
  getCarrierPendingLaunch,
  getCarrierStatus,
  getFilters,
  getForeignCarrierRelaunchClaim,
  getInternal,
  getOrCreateInterceptor,
  getProcessStatus,
  getServiceManifests,
  nextCarrierId,
  openCarrierRelaunchClaim,
  runOwnRelaunchLaunch,
  type ServiceManifest,
  sealCarrierLifecycleSlot,
  setCarrierBlackout,
  setCarrierClient,
  setCarrierLastLaunch,
  setCarrierPendingLaunch,
  setCarrierStatus,
  setProcessLifecycleEventsListener,
} from './carrier';
export type { ChunkBackend, FrozenPart, PartMeta, PartRef } from './chunk-backend';
export { type ChunkCaptureStoreOptions, createChunkCaptureStore } from './chunk-capture-store';
export { type ChunkStorage, ChunkStorageToken, createInMemoryChunkStorage } from './chunk-storage';
export {
  asInternalClient,
  type Breadcrumb,
  type BreadcrumbInput,
  type BugseeClient,
  type CreateClientOptions,
  createClient,
  defaultScheduler,
  type InternalBugseeClient,
  type InternalLogExceptionOptions,
  type InternalPreparedUpload,
  type InternalUploadOptions,
  type LogExceptionOptions,
  type PreparedUpload,
  type ReportSnapshotSource,
  type Scheduler,
  SchedulerToken,
  type UploadOptions,
} from './client';
export { type Clock, ClockToken, createSystemClock } from './clock';
export type {
  CaptureAggregator,
  CaptureDataEntry,
  CaptureEntryFactory,
  CaptureEntryStream,
  CaptureExporter,
  CaptureProvider,
  CaptureProviderInit,
  CaptureSnapshot,
  CaptureStore,
  Client,
  ControllingOption,
  DetectionProvider,
  DetectionReportSink,
  Extension,
  Interceptor,
  Operation,
  OperationDispatcher,
  OperationObserver,
  OptionsContainer,
  SnapshotWindow,
  StoredEntry,
} from './contracts';
export { CaptureStoreToken } from './contracts';
export {
  attachDisplayOnlyContext,
  type BuildCrashOptions,
  buildCrashJson,
  type CrashException,
  type CrashFrame,
  type CrashJson,
  type CrashProvenance,
  composeFrameEnrichers,
  deferSdkProbes,
  describeSuppressed,
  describeThrown,
  detachDisplayOnlyContext,
  displayOnlyContextOf,
  errorName,
  errorSummary,
  type FrameEnricher,
  isUserFrame,
  markSdkFrames,
  markSdkPatch,
  markSdkWrapper,
  type NativeCrashJson,
  stackOf,
  stackWithHeader,
  stampCrashProvenance,
  takeDisplayOnlyContext,
  withSuppressed,
} from './crash';
export {
  applyDebugIds,
  attachDebugIds,
  buildDebugIdMap,
  type DebugIdOptions,
  debugIdsForFiles,
  type RegistrationVerifier,
  readDebugIds,
  runtimeMapsStacks,
  setDebugIdRegistrationVerifier,
} from './debug-id';
export { checkOrSetAlreadyCaught } from './dedup';
export {
  carryFloodNote,
  createDetectedReportLimiter,
  DETECTED_REPORT_LIMIT_DEFAULTS,
  type DetectedReportAdmission,
  type DetectedReportLimiter,
  type DetectedReportLimitOptions,
  detectedReportSignature,
  exemptFromFloodControl,
  FLOOD_CONTROLLED_MECHANISMS,
  type FloodControlExemption,
  floodControlExemption,
  floodNoteCount,
  type ResolvedDetectedReportLimit,
  resolveDetectedReportLimit,
} from './detected-report-limiter';
export {
  createDetectionCoordinator,
  type DetectionCoordinator,
  type ReportListener,
} from './detection-coordinator';
export { DetectionProviderBase } from './detection-provider-base';
export {
  createDiskPressure,
  DISK_LOW_BYTES,
  DISK_NONE_BYTES,
  DISK_RECOVERY_MARGIN_BYTES,
  type DiskPressure,
  type DiskPressureLevel,
  type DiskPressureOptions,
  type DiskPressureState,
  DiskPressureToken,
  isOutOfSpaceError,
  isStorageFullSuspect,
} from './disk-pressure';
export { withDiskPressure } from './disk-pressure-backend';
export {
  type BundleStore,
  BundleStoreToken,
  createDurableUploadPipeline,
  DEFAULT_DURABLE_RETENTION,
  type DurableQueueRetention,
  type DurableUploadPipeline,
  type DurableUploadPipelineOptions,
  deserializeBundle,
  deserializeBundleFrame,
  frameHeader,
  type IdentifiedBundle,
  serializeBundle,
} from './durable-upload-pipeline';
export { createEnvironment, type Environment } from './environment';
export {
  aggregateMembersOf,
  isErrorLike,
  isGenuineError,
  readField,
  stringField,
} from './error-like';
export { BugseeError, type BugseeErrorOptions } from './errors';
export { createEventEmitter, type EventEmitter, type Listener } from './event-emitter';
export type { InputEvent, LogEvent, VideoAuxEvent } from './events';
export { InputTool } from './events';
export { createExtensionRegistry, type ExtensionRegistry } from './extension-registry';
export { createFileCaptureStore, type FileCaptureStoreOptions } from './file-capture-store';
export { createFileChunkBackend, type FileChunkBackendOptions } from './file-chunk-backend';
export type { ExportPlan, FileStreamEncoder, StreamEncoderSession } from './file-stream-encoder';
export {
  type BreadcrumbFilter,
  createFilterStore,
  type FilterableSpan,
  type FilterStore,
  FiltersToken,
  type LogEventFilter,
  type NetworkEventFilter,
  type ReportHandler,
  runFilter,
  type SpanFilter,
} from './filters';
export { redactHomePath } from './home-path';
export {
  type LaunchRecoveryOptions,
  type ReconcileOwnQueue,
  runLaunchRecovery,
} from './launch-recovery';
export { BugseeStatus } from './launch-status';
export {
  createLifecycleEmitter,
  type LifecycleEmitter,
  LifecycleEvents,
  type LifecycleEventsListener,
  type LifecycleEventType,
  type LifecycleListenerSlot,
} from './lifecycle-events';
export { isLogLevelEnabled, parseLogLevelName } from './log-level';
export {
  createMemoryCaptureStore,
  type MemoryCaptureStoreOptions,
} from './memory-capture-store';
export { createMemoryChunkBackend, type MemoryChunkBackendOptions } from './memory-chunk-backend';
export {
  type CrashpadSessionMarker,
  type HarvestedDump,
  type HarvestedDumps,
  type NativeCrashRecoveryResult,
  type NativeCrashSource,
  nativeCrashKey,
  type RecoverNativeCrashesOptions,
  recoverNativeCrashes,
} from './native-crash-recovery';
export { own as engineMethod } from './native-reads';
export { guarded, neverThrow } from './never-throw';
export {
  createNotifyRelay,
  type NotifyInput,
  type NotifyRelay,
  type NotifyRelayOptions,
  type NotifySnapshot,
  type RelayTimers,
} from './notify-relay';
export { createOperationDispatcher } from './operation-dispatcher';
export {
  BOOLEAN_OPTION,
  BOOLEAN_OR_BAG_OPTION,
  COMMON_OPTION_DEFINITIONS,
  createOptionsContainer,
  DETECTED_REPORT_LIMIT_OPTION_KEY,
  FAIL_CLOSED_BOOLEAN_OPTION,
  FAIL_CLOSED_BOOLEAN_OR_BAG_OPTION,
  FAIL_ON_BOOLEAN_OPTION,
  IGNORE_ERRORS_OPTION_KEY,
  IGNORE_EXTENSION_ERRORS_OPTION_KEY,
  IGNORE_SCRIPT_URLS_OPTION_KEY,
  type OptionDefinition,
  REPORT_UNHANDLED_REJECTIONS_AS_HANDLED_OPTION_KEY,
  type ResolvedLaunchOptions,
  resolveFailClosedBoolean,
  resolveFailOnBoolean,
  resolveLaunchOptions,
} from './options';
export {
  createPartitionedCaptureStore,
  type PartitionedCaptureStore,
  type PartitionedCaptureStoreOptions,
  resolveMaxPartitions,
} from './partitioned-capture-store';
export {
  createRateLimiter,
  type RateLimiter,
  type RateLimiterOptions,
} from './rate-limiter';
export {
  plainRejectionValue,
  rejectedAtDescription,
  rejectionLabel,
  rejectionOf,
  unlocatedRejectionLine,
} from './rejection';
export {
  clientBeingRelaunched,
  LAUNCH_DURING_RELAUNCH_MESSAGE,
  RELAUNCH_KEPT_OPTIONS,
  relaunchHost,
  relaunchWith,
} from './relaunch';
export type { IgnoreErrorRule } from './report-ignore';
export {
  legacyMarkerKey,
  type ReportMarker,
  type ReportMarkerStore,
  ReportMarkerStoreToken,
} from './report-marker-store';
export {
  attributesSettled,
  carryAttributeDecision,
  createReportingRequest,
  emailSettled,
  generateReportId,
  hasDefaultSeverity,
  idempotencyKeyOf,
  isReportId,
  MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH,
  MAX_WITHHELD_ATTRIBUTE_KEYS,
  neutralizeRequest,
  parseSeverityName,
  type Report,
  type ReportAttachment,
  type ReportAttachmentInput,
  type ReportingRequest,
  type ReportingRequestInit,
  type ReportingSource,
  type ReportingTriggerType,
  type RequestSkeleton,
  readAttributeKeyList,
  removedAttributes,
  requestProblems,
  requestSkeleton,
  settleAttributes,
  settleEmail,
  thrownValueOf,
  unassemblableProblems,
  upgradeTargetOf,
  withheldAttributes,
  withholdAttributes,
} from './reporting';
export {
  type ContextProvider,
  ContextProviderToken,
  type RequestContext,
  type RequestContextIds,
  readContextIds,
  readContextString,
  w3cId,
} from './request-context';
export { createRingBuffer, type RingBuffer } from './ring-buffer';
export { screenTrackerFor } from './screen-state';
export { isUrlFiltered, markUrlFiltered } from './script-url-filter';
export {
  BUGSEE_BLOCK_SELECTOR,
  BUGSEE_MASK_SELECTOR,
  isInsideLatchedSensitiveInput,
  isLatchedSensitiveInput,
  isLatchLeased,
  isSensitiveInput,
  isSensitiveInputType,
  latchSensitiveInput,
  latchSensitiveInputWhile,
  latchSensitiveTypeFlip,
  PASSWORD_STAMP_ATTRIBUTE,
  RRWEB_MARKER_SELECTOR,
  SENSITIVE_INPUT_MATCHERS,
  SENSITIVE_INPUT_SELECTOR,
  type TypeFlipRecord,
  wasLatchedSensitiveInput,
} from './sensitive-input';
export {
  coverSensitiveLatch,
  isSensitiveLatchCovered,
  type LatchCoverWatcher,
  type SensitiveLatchCover,
  setSensitiveLatchWatcher,
} from './sensitive-latch-cover';
export {
  forgetRecentReplacements,
  latchSensitiveReplacements,
  listLength,
  openShadowRootsIn,
  type ReplacementRecord,
} from './sensitive-replacement';
export type { ServiceRegistrar, ServiceResolver } from './services';
export {
  captureCallSiteStack,
  dataFrameSeparator,
  type FrameContext,
  formatStack,
  isDataFrameFile,
  parseLocation,
  parseV8Stack,
  /** @internal Cross-package seam, not public API (no README): the password of a `file://` / `webpack://` url, for the capture scrubber's url pass (#755). */
  redactFileUrlPassword,
  /** @internal Cross-package seam, not public API (no README): the bound of `scrubStackTextBounded`, for cross-package tests. */
  SCRUB_INPUT_LIMIT,
  type StackFrame,
  sanitizeQueryTail,
  scrubFramePath,
  /** @internal Cross-package seam, not public API (no README): the console capture scrubs an Error argument's stack through it, bounded and fail-closed, before any length cap (#700). */
  scrubStackTextBounded,
  setStackAppRoot,
} from './stack';
export {
  createStreamingCaptureStore,
  type StreamingCaptureEntry,
  type StreamingCaptureStoreOptions,
} from './streaming-capture-store';
/** @internal The platform tiers' listeners on application emitters read a thrown value's message through it: guarded and bounded. */
export { bounded, MAX_TEXT_FIELD_LENGTH, messageText } from './text-bound';
export type {
  BugseeApi,
  Bundle,
  BundleUploader,
  DropReason,
  HttpRequestOptions,
  HttpResponse,
  HttpTransport,
  IssueCreateResult,
  NotifyItem,
  NotifyResult,
  OutcomeCategory,
  PutBundleOptions,
  PutResult,
  UploadHint,
  UploadPipeline,
  UploadResult,
} from './transport';
export {
  classifyServerErrorCode,
  isRetryableHttpStatus,
  isUploadSettled,
  SERVER_ERROR_CATEGORIES,
  type ServerErrorCategory,
  TransportToken,
  UploadPipelineToken,
} from './transport';
export { withTransportHeaders } from './transport-headers';
export {
  createTriggerPipeline,
  type TriggerPipeline,
  type TriggerPipelineOptions,
} from './trigger-pipeline';
export {
  createUploadPipeline,
  type PipelineOutcome,
  type UploadPipelineOptions,
} from './upload-pipeline';
export { createVisualResetGate, type VisualResetGateOptions } from './visual-reset-gate';
