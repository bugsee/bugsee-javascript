import { tmpdir } from 'node:os';
import process from 'node:process';
import { isMainThread } from 'node:worker_threads';
import {
  createAsyncOriginReporting,
  createConsoleInterceptor,
  createHttpErrorDetectionProvider,
  createLogCaptureProvider,
  createSystemEventsProvider,
  createSystemTracesProvider,
  deriveRefreshMs,
  installNetworkCapture,
  installRejectionOrigins,
  type NetworkCapture,
  type PropagationTarget,
  type SystemEventSource,
  type TraceProducer,
  type TraceSample,
} from '@bugsee/capture';
import {
  type AppIdentitySource,
  asInternalClient,
  BOOLEAN_OPTION,
  BUGSEE_SDK_VERSION,
  type BugseeApi,
  type BugseeClient,
  BugseeStatus,
  type BundleAssemblyContext,
  type BundleStore,
  BundleStoreToken,
  bundledAppIdentity,
  type CaptureStore,
  ChunkStorageToken,
  type Clock,
  COMMON_OPTION_DEFINITIONS,
  clearCarrierClient,
  clientBeingRelaunched,
  composeFrameEnrichers,
  createBugseeApi,
  createBundleUploader,
  createClient,
  createDisabledClientForMissingToken,
  createDiskPressure,
  createDurableUploadPipeline,
  createFileCaptureStore,
  createMemoryCaptureStore,
  createServiceContainer,
  createSystemClock,
  createUploadPipeline,
  type DetectedReportLimitOptions,
  type DiskPressureState,
  DiskPressureToken,
  defaultScheduler,
  defineService,
  getCarrierClient,
  getCarrierStatus,
  getOrCreateInterceptor,
  getProcessStatus,
  getServiceManifests,
  type HttpTransport,
  LAUNCH_DURING_RELAUNCH_MESSAGE,
  LifecycleEvents,
  type LifecycleEventsListener,
  type NativeCrashSource,
  type OptionDefinition,
  parseV8Stack,
  type ReconcileOwnQueue,
  ReportMarkerStoreToken,
  type ReportSnapshotSource,
  relaunchWith,
  resolveAppIdentity,
  resolveFailOnBoolean,
  resolveLaunchOptions,
  runLaunchRecovery,
  type Scheduler,
  SchedulerToken,
  setCarrierClient,
  setCarrierLastLaunch,
  setCarrierStatus,
  setDebugIdRegistrationVerifier,
  setStackAppRoot,
  TransportToken,
  withTransportHeaders,
} from '@bugsee/core';
import {
  createBatchedFsChunkStorage,
  createCaptureRingWriter,
  createFileBundleSink,
  createNodeBundleStore,
  createNodeCrashpadSessionMarkerStore,
  createNodeReportMarkerStore,
  createWorkerThreadRingWorker,
  httpRequest,
  nodeSha256Fallback,
  nodeSha256Stream,
  sweepStaleExports,
  writeFileSecure,
} from '@bugsee/node-utils';
import type { ActiveSpanStore } from '@bugsee/performance';
import { BugseeOption, DEFAULT_FILENAMES, type EnvironmentEnvelope } from '@bugsee/protocol';
import { processTrackerFor } from '@bugsee/trackers/node';
import {
  normalizeTimeout,
  ObjectIs,
  readCallerOptions,
  reportGuarded,
  reportOncePerMessage,
  withGuardedOnError,
} from '@bugsee/util';
import { createRequestScopedActiveSpanStore } from './active-span-store';
import { createNodeAppIdentitySource } from './app-identity-source';
import { type CpuProfiler, createCpuProfiler } from './cpu-profiler';
import { type CapturedDataStore, ensureSecureDataRoot, resolveDataLocation } from './data-location';
import { createStampedBundleVerifier, createStampedDebugIdReader } from './debug-id-verifier';
import {
  createExitSlot,
  createFatalLatch,
  createUncaughtExceptionProvider,
  createUnhandledRejectionProvider,
  type ProcessEvents,
} from './detection-providers';
import { startDiskPressureFeed } from './disk-pressure-feed';
import { createDiskSpaceProducer, type StatFs } from './disk-space-producer';
import {
  buildNodeEnvironment,
  type HardwareExtras,
  realSystemProbe,
  type SystemProbe,
  SystemProbeToken,
  withoutUptime,
} from './environment';
import type { EventLoopWatchdog, EventLoopWatchdogDeps } from './event-loop-watchdog';
import { createHangDetectionProvider } from './hang-detection-provider';
import { createNodeHttpInterceptor } from './http-interceptor';
import { createHttpServerInterceptor, type ServerInstallable } from './http-server-interceptor';
import {
  claimInstanceRoot,
  createInstanceLayout,
  type InstanceIdentity,
  isInstanceRootLive,
  releaseInstanceRoot,
  writeInstanceOwner,
} from './instance-layout';
import { startLivenessHeartbeat } from './liveness-heartbeat';
import {
  createFrameEnricher,
  createInspectorSession,
  createLocalVariablesCapture,
  type LocalVariablesOptions,
} from './local-variables';
import { withModuleLoadFrames } from './module-load-failure';
import {
  NODE_PRIVACY_OPTION_DEFINITIONS,
  NODE_TRACE_OPTION_DEFINITIONS,
  NodePrivacyOption,
  NodeTraceOption,
  PROFILING_OPTION_DEFINITIONS,
  ProfilingOption,
} from './options';
import {
  foreignListenerCount,
  foreignListenersBeforeEmit,
  markOwnHandler,
  nodeTerminatesOnRejection,
  printFatal,
  type RejectionRuntime,
  recordForeignListeners,
  rejectionAsRaised,
  rejectionIsStrict,
  rejectionRaisesUncaught,
  rejectionSetsExitCode,
  releaseSignalToDefault,
  removeListeners,
  resolveUnhandledRejectionMode,
  type UnhandledRejectionMode,
} from './process-policy';
import { createProfilingController, type ProfilingController } from './profiling-controller';
import { recoverInstances } from './recover-instances';
import {
  createNodeRequestContextStore,
  type RequestContextStore,
  RequestContextStoreToken,
} from './request-context-store';
import type { TraceResponseConfig } from './server-instrument';
import { createSourceContextEnricher, type SourceContextOptions } from './source-context';
import { sweepAgedInstances } from './sweep-instances';
import { createNodeSystemEventsSource } from './system-events';
import { createNodeSystemTraceProducers, type NodeTraceProducerDeps } from './trace-producers';
import { buildTracePropagationDecorator } from './trace-propagation';

// @bugsee/node launch() — the Node composition root. It assembles the runtime-agnostic
// kernel (createClient) with Node's platform pieces and the shared capture layer, then starts it:
//   transport (node:http) → BugseeApi + BundleUploader → UploadPipeline ─┐
//   node EnvironmentEnvelope ───────────────────────────────────────────┤→ createClient
//   capture store (in-memory, or file-backed when dataDir is set) ───────┘
//   providers: console→log · network (fetch/xhr/ws/sse/wt + node:http) · system traces · system events
//   detection: uncaughtException (crash if the process ends, else error) · unhandledRejection (error)
//   crash policy: on uncaughtException, flush the just-submitted crash report then exit (opt-in).
// Each option toggle gates its provider via the coordinator; the returned client IS the public
// surface (event/trace/log/addBreadcrumb/logException/setUserIdentifier/stop/flush).

const SDK_VERSION = BUGSEE_SDK_VERSION;
const DEFAULT_ENDPOINT = 'https://api.bugsee.com';
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3000;
// Node/Electron capture buffer ceiling (50 MB on Node, 10 MB on browser/edge).
const DEFAULT_MAX_DATA_SIZE_MB = 50;
// Periodic flush cadence for the batched capture writer — bounds the un-catchable-kill loss window.
const CAPTURE_FLUSH_MS = 1000;
// Ordered capture file-type names (index = the typeIndex the off-thread ring writer packs into a pathId so
// the worker reconstructs the path). Ephemeral per launch — recovery reads files by NAME, so the order is
// not persisted; derived from the protocol's canonical set + the caller-named `attachment`.
const CAPTURE_FILE_TYPES: readonly string[] = [...Object.keys(DEFAULT_FILENAMES), 'attachment'];

// Node's launch-option definitions = the shared cross-runtime set plus Node's own. maxDataSize is
// platform-local because its default differs per runtime (50 MB on Node/Electron vs 10 MB on
// browser/edge), so it does not belong in COMMON_OPTION_DEFINITIONS; its canonical identifier still
// lives in @bugsee/protocol (BugseeOption.MaxDataSize) for cross-SDK / wire parity.
const NODE_OPTION_DEFINITIONS: readonly OptionDefinition[] = [
  ...COMMON_OPTION_DEFINITIONS,
  { friendly: 'maxDataSize', key: BugseeOption.MaxDataSize, default: DEFAULT_MAX_DATA_SIZE_MB },
  ...PROFILING_OPTION_DEFINITIONS,
  ...NODE_TRACE_OPTION_DEFINITIONS,
  ...NODE_PRIVACY_OPTION_DEFINITIONS,
  // Hang detection (Android BugseeDetectionHang parity). Default ON — the worker heartbeat is ~free
  // (benchmarked); thresholds are Android-canonical (3000 / 5000 / 10000 ms).
  { friendly: 'detectHangs', key: BugseeOption.DetectHang, default: true, ...BOOLEAN_OPTION },
  { friendly: 'hangFairMs', key: BugseeOption.DetectHangFairMs, default: 3000 },
  { friendly: 'hangMediumMs', key: BugseeOption.DetectHangMediumMs, default: 5000 },
  { friendly: 'hangSevereMs', key: BugseeOption.DetectHangSevereMs, default: 10_000 },
];

/**
 * Signals that mean "shut down" and therefore have to flush.
 *
 * SIGTERM is the orchestrator's stop (Kubernetes, Docker, systemd), SIGINT is Ctrl-C in a terminal, SIGHUP
 * is a closed terminal or a supervisor reload. SIGKILL is deliberately absent — it cannot be caught, which
 * is precisely why the durable store appends every entry as captured rather than relying on a flush.
 */
const FLUSH_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/** The Node runtime surface launch needs: process lifecycle events + a way to exit on crash. */
export interface NodeRuntime extends ProcessEvents {
  exit(code?: number): void;
  exitCode?: number | string | null | undefined;
  prependListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  nextTick?(callback: () => void): void;
  emit?(event: string, ...args: unknown[]): unknown;
  reallyExit?(code: number): void;
  /** Whether this is the main thread. Default: what `node:worker_threads` says (no process carries it). */
  isMainThread?: boolean;
}

export interface BugseeLaunchOptions {
  /** API origin (no trailing slash). Default https://api.bugsee.com. */
  endpoint?: string;
  /** SDK version reported in the environment + user-agent. Default the package version. */
  sdkVersion?: string;
  /**
   * The application's root directory, used to relativise stack-frame paths. Default `process.cwd()`.
   *
   * Pass `''` to keep absolute paths — they identify the machine the code was built on, so the default
   * is to drop that.
   */
  appRoot?: string;
  /** app.package_id. */
  appId?: string;
  /**
   * app.version. When omitted it is detected: a build-time constant, then `appIdentitySource`, then the
   * `BUGSEE_APP_VERSION` environment variable, then the nearest `package.json` (from `appRoot`, else the
   * working directory). `npm_package_version` is not read: it names the package whose script started the
   * process, which a child process inherits.
   */
  appVersion?: string;
  /**
   * app.build. When omitted it is detected the same way; the environment step reads `BUGSEE_APP_BUILD`
   * and the commit variables CI systems and hosts set (`GITHUB_SHA`, `VERCEL_GIT_COMMIT_SHA`, ...).
   */
  appBuild?: string;
  /**
   * An extra place to look for the app version and build, consulted after build-time constants and
   * before the environment and `package.json`. Desktop shells use it to supply their own version.
   */
  appIdentitySource?: AppIdentitySource;
  /** hardware.device_id — caller-supplied only; Node never generates or persists one. */
  deviceId?: string;

  /** Capture console output as logs. Default true. */
  captureLogs?: boolean;
  /** Capture network (fetch/xhr/ws/sse/webtransport + node:http). Default true. */
  captureNetwork?: boolean;
  /**
   * How an unhandled promise rejection is disposed of. Default `'preserve'`: capture it, then
   * reproduce the runtime's own outcome (Node and Bun: print + exit 1; an Electron main process: it keeps
   * running). `'warn'` captures and prints but stays alive (Sentry's default); `'none'` installs no
   * listener, leaving the runtime's behaviour completely untouched.
   *
   * On Bun a rejection handled after the event loop has drained ends the process at once (exit code 1), before
   * the report can be uploaded: it is sent by the next launch, which needs disk capture (the default).
   */
  unhandledRejections?: UnhandledRejectionMode;
  /**
   * Record where a promise was rejected with a value that is NOT an Error (`Promise.reject('x')`, `reject('x')` in a `new Promise`
   * executor), so the report names the call site instead of just the string. Wraps the global `Promise` (constructor, `reject`,
   * `withResolvers`; an Error that has its own stack is never recorded) and restores it on `stop()`; it stays out when another
   * library already replaced `Promise` (core-js, Bluebird). Costs about 0.14 µs per `new Promise`. Side effect: `new Promise(f).constructor === Promise` is false while the hook is on (the global is a constructor proxy; async functions and `await` are untouched). Only boolean `false` opts out. Default true.
   */
  captureRejectionOrigins?: boolean;
  /** Test seam: the realm whose `Promise` the rejection hook wraps. Default `globalThis`. */
  rejectionGlobal?: object;
  /** Capture request/response bodies (bounded read). Default true. */
  captureNetworkBodies?: boolean;
  /**
   * Apply the built-in network PII sanitizer (URL, headers, bodies, error text). Default true. A
   * `setNetworkEventFilter` filter REPLACES it; compose with `getDefaultNetworkSanitizer()`.
   */
  captureNetworkDefaultSanitizer?: boolean;
  /** Minimum level of a log record to capture: `error | warning | info | debug | verbose`. Default `verbose`. */
  captureLogsLevel?: 'error' | 'warning' | 'info' | 'debug' | 'verbose' | 1 | 2 | 3 | 4 | 5;
  /** Capture breadcrumbs (`addBreadcrumb` and adapter-supplied ones). Default true (mobile defaults to false). */
  captureBreadcrumbs?: boolean;
  /** Max captured request/response body size in bytes. Default 20480. */
  maxNetworkBodySize?: number;
  /** Capture a body even when its Content-Type is missing/blank. Default false. */
  captureNetworkBodyWithoutType?: boolean;
  /**
   * Inject W3C `traceparent` + the `bugsee=` tracestate on outgoing requests for cross-project distributed
   * tracing. Default `true` (the feature is on), but a backend has no
   * same-origin concept, so nothing is injected without `tracePropagationTargets` — never leak the trace to
   * third-party APIs the backend calls. `false` disables it entirely.
   */
  propagateTrace?: boolean;
  /** Targets (substring, RegExp, URLPattern, or a URLPattern init object; init objects need a platform `URLPattern` (Node 24+, Bun, modern browsers) and are ignored (and reported) where it is missing) allowed to receive the trace headers — your own downstream services. */
  tracePropagationTargets?: ReadonlyArray<PropagationTarget>;
  /**
   * BE→FE return headers on instrumented incoming responses (return path), so a browser
   * frontend can adopt the backend's span as a child. `serverTiming` and `traceresponse` default ON
   * (no backend configuration needed; the frontend adopts the span id only after verifying it, #579: strictly by trace id when the browser propagates a `traceparent` (`propagateTrace`), otherwise, as a weaker guarantee, only when Resource Timing proves a network delivery, so a CDN/shared-cache replay, a 304 or a service-worker response can still be adopted); `false` per switch, or `traceResponse: false`, opts out. The
   * cross-origin switches (`timingAllowOrigin`, `exposeTraceresponse`) stay opt-in. `traceresponse` = the W3C trace-context-L2 draft header;
   * `serverTiming` = a `Server-Timing` entry exposing the trace context to browser RUM (PerformanceObserver).
   */
  traceResponse?: TraceResponseConfig | false;
  /**
   * Capture periodic system traces (memory/cpu/event-loop lag/utilization). Default true. They share ONE 1 s tracker
   * sampling timer with the `gc` system event, so `false` alone does not make a launch timer-free: also set
   * `captureSystemEvents: false`.
   */
  captureSystemTraces?: boolean;
  /**
   * Capture system events (process lifecycle, and the `gc` event on Node). Default true. The `gc` event owns the GC
   * observer and arms the shared 1 s tracker sampling timer while events are captured; `false` attaches neither.
   */
  captureSystemEvents?: boolean;
  /** Report `disk_mem_free` / `disk_mem_total` (integer MB) for the volume the data dir lives on (and, in Electron main, the `capture` trace's disk states). Opt-in telemetry; needs a data dir (explicit or the default on-disk root), else one `onError` report. Default false. Does not gate the store protection (`diskProtection`). */
  captureDiskSpace?: boolean;
  /**
   * The capture store's disk-pressure protection (iOS runs it always): below 50 MiB free the on-disk store stops persisting
   * replay, log and network data, below 10 MiB it persists nothing, and the in-memory window is kept either way, so a live
   * report stays complete. Polls `statfs` of the data dir every 5 s, only while an on-disk store exists. Default true; only
   * boolean `false` opts out (any other value keeps it on).
   */
  diskProtection?: boolean;
  /** Test seam: replaces `fs.promises.statfs` for `captureDiskSpace`. */
  diskStatfs?: StatFs;
  /**
   * Platform-extension seam (advanced; `@bugsee/electron` main uses it): the disk-pressure state this launch feeds and
   * its file capture store obeys, so the platform can follow it too (the `capture` trace). Used only where the launch
   * would create its own (a durable store and `diskProtection` not `false`); otherwise ignored. Default: one created by
   * the launch.
   */
  diskPressure?: DiskPressureState;
  /**
   * Platform-extension seam (advanced; `@bugsee/electron` uses it). Called ONCE at launch with the node
   * `events.system` source; the SOURCE it returns is what the events provider subscribes to, so a platform can mux its
   * own events (e.g. Electron's `child-process-gone`) into the one `events.system` provider (a second provider with
   * the same name is rejected). The wrapper MUST attach lazily — in its own `on()`/activation, never when built — and
   * release on its last unsubscribe: it is only subscribed while `captureSystemEvents` is on, and unsubscribed on
   * `client.stop()`; subscribing to `inner` at construction would install the node source's signal handlers even with
   * system events off. It must not re-emit `process_started` (the inner source already does). A throwing factory is
   * reported through `onError` and the plain node source is used.
   */
  wrapSystemEventsSource?: (inner: SystemEventSource) => SystemEventSource;
  /** Detect uncaught exceptions + unhandled rejections. Default true. */
  detectCrashes?: boolean;
  /** Report outbound HTTP SERVER errors (500-599) as `error` reports, once per session per (method, templated URL, status); 4xx, transport failures and aborts are not reported (mobile parity). Default false. */
  detectHttpErrors?: boolean;
  /** Severity a crash report starts with: `verylow | low | medium | high | critical | blocker`. Default `blocker`. */
  reportDefaultCrashPriority?: 'verylow' | 'low' | 'medium' | 'high' | 'critical' | 'blocker';
  /** Severity an error report starts with. Default `high`. */
  reportDefaultErrorPriority?: 'verylow' | 'low' | 'medium' | 'high' | 'critical' | 'blocker';
  /** Severity a bug report (an `upload()`, a shake, ...) starts with when none is given. Default `high`. */
  reportDefaultBugPriority?: 'verylow' | 'low' | 'medium' | 'high' | 'critical' | 'blocker';
  /**
   * `notify()` batching window in ms: after the first notification, wait this long so more can join its
   * request. Default 0 (send as soon as the current tick ends); `urgent` notifications skip the wait.
   */
  notifyFlushDelay?: number;
  /**
   * Drop crash and handled-error reports whose message matches: a string matches as a SUBSTRING, a RegExp as a
   * search (anchor it, `/^Script error\.$/`, for an exact match). Matched against the report summary, the exception
   * reason and `Name: reason`. The report is built first and then dropped, so an opaque cross-origin "Script error."
   * can be filtered. A dropped report is neither uploaded nor queued nor recovered, and a user-initiated bug report
   * is never dropped. A rule may also be `{ source, flags }` (a RegExp that went through JSON, as in a framework
   * adapter's config). A RegExp is never run on a message longer than 1000 characters (the report is sent) and must
   * itself be safe from catastrophic backtracking. An invalid value ignores nothing (reports keep flowing) and is
   * reported through `onError`.
   * For logic beyond patterns use `client.setReportHandler({ ignore })`. Default none.
   */
  ignoreErrors?: ReadonlyArray<string | RegExp | { source: string; flags: string }>;
  /**
   * Drop a DETECTED error (an uncaught error or unhandled rejection; never an explicit `logException`) whose EVERY script frame's URL
   * (of the error and of each error in its `cause` chain) matches: a string matches as a SUBSTRING, a RegExp as a search, a `{ source, flags }` as a RegExp that went through JSON. Meant for
   * third-party scripts whose errors are not the application's (a chat widget, an ad tag). It needs ALL frames to match, not the top
   * one: an application error that merely passes through a matched script (its callback, a patched `fetch`) is still reported. Frames
   * with no script (`[native code]`) are skipped; a report with no frame to judge is sent. An invalid value ignores nothing and is
   * reported through `onError`. A RegExp is never run on a URL longer than 1000 characters (it does not match, so the report is sent). A `data:` script is matched by its redacted name `data:%3Credacted%3E` (a frame never carries its inline body), so a rule that depends on the body never matches; a rule matching the name (the text `data:`) does. Default none.
   */
  ignoreScriptUrls?: ReadonlyArray<string | RegExp | { source: string; flags: string }>;
  /**
   * Drop a DETECTED error whose every script frame (of the error and of each error in its `cause` chain) is a browser extension's (`chrome-extension://`, `moz-extension://`,
   * `safari-web-extension://`): another party's code in the page, not the application's to fix. Counted, and told through `onError`
   * at the 1st, 10th, 100th... drop, never silently. An explicit `logException` is never dropped, nor an application that IS an extension (the SDK running from a `chrome-extension://` script). Browser-only in effect (no other runtime has extension frames). Limitation: only the frames the engine captured are judged (V8 keeps 10 by default), so an application error buried under more than that many extension frames can look extension-only. Safari hides extension URLs from page stacks, so this rule does not catch Safari extensions. Set `false` to report them. Default `true`.
   */
  ignoreExtensionErrors?: boolean;
  /**
   * Report an unhandled promise rejection as HANDLED (`crash.json` `handled: true`) instead of unhandled. A rejection is an `error` report
   * either way (never a crash) with the `unhandledrejection` mechanism. For an app that treats a stray rejection as expected noise. Not applied to Angular rejections zone.js routes to its `ErrorHandler` (inside NgZone). Never applied to the rejection that ENDS a Node process (it stays `handled: false`), and an Electron renderer's own setting wins over main's for the reports it forwards. Default `false`.
   */
  reportUnhandledRejectionsAsHandled?: boolean;
  /**
   * Flood control of DETECTED errors: uncaught errors, unhandled rejections and detected HTTP errors. Never limited by
   * it: your own `logException` (under its own storm guard; the errors a framework adapter or a server adapter reports for you, an Angular/React/Vue error hook or a request error, are DETECTED reports and are limited), a bug report or `upload()`, a hang, a native crash, and the FIRST report that ends a Node
   * process (its exiting `uncaughtException` / `unhandledRejection`; later errors thrown while it flushes before exiting
   * are limited like any other).
   * With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet for the window `error` of the same object (one incident); the first report that ends a Node process is still filed. An Electron renderer's detected errors are limited in the renderer and again in main,
   * whose budgets are shared by every window and survive a reload. Default ON, two SLIDING windows: at most
   * `perSignature` (5) reports of the same error (same type, and the same name, reason and first user frame of the error
   * and of each link of its cause chain) in any `perSignatureWindowMs` (10 minutes): a burst of 5, then nothing until the
   * oldest leaves the window, then a fresh burst; and at most `maxReports` (100) detected reports in any
   * `maxReportsWindowMs` (1 hour). Detected reports do not share the 100-per-minute storm guard of `logException`, so
   * neither can starve the other. Budgets are spent only by reports really sent (one your `before` handler vetoes costs
   * nothing), and `relaunch()` starts them over. Dropped reports are counted, and so is a detected report the full report
   * queue (100 waiting to be assembled) refuses: the first drop of each kind is reported through `onError` once, and the
   * next detected report sent (a process-ending one included) says how many were not sent before it; its two lines
   * overlap (a dropped repeat of that error is counted in both). Only a report that is never sent at all (the process
   * ends first) goes unnoted. `false` turns flood control off (detected reports are then not limited at all); an invalid
   * scalar keeps it ON and is reported; an invalid field of the object keeps that field's default and is reported.
   */
  limitDetectedReports?: boolean | DetectedReportLimitOptions;
  /** Detect main-thread/event-loop hangs and report them (Android BugseeDetectionHang). Default true. */
  detectHangs?: boolean;
  /**
   * Capture LOCAL VARIABLES in scope at the moment of a throw, onto the crash's stack frames. **Off by
   * default**, and deliberately so on two counts.
   *
   * COST: enabling the V8 debugger costs ~3% steady-state (measured, best-of-7 after warm-up), and
   * pausing on CAUGHT exceptions as well costs ~36µs per throw — which an application that uses
   * exceptions for control flow would pay continuously. The default pauses on uncaught only; opt into
   * `{ includeCaught: true }` knowing that.
   *
   * PRIVACY: locals hold whatever the code held. Names matching the SDK's sensitive-key definition are
   * redacted and values are truncated, but a variable called `row` can still contain a customer record.
   * This is why it is opt-in rather than a default with an opt-out.
   */
  captureLocalVariables?: boolean | LocalVariablesOptions;
  /**
   * Attach SOURCE CONTEXT — the line that threw plus a window either side — to the crash's frames.
   * **Off by default.**
   *
   * Only APPLICATION frames are read: after frame-path scrubbing a dependency frame reads
   * `node_modules/express/...` and does not resolve, and reading a dependency's source is neither
   * useful in a report nor something the SDK should do. Files are read once and cached.
   *
   * Off by default because it uploads the customer's own SOURCE CODE, which a stack trace does not —
   * a line number is a reference, a line is the thing itself. Peers default this ON; under this SDK's
   * rule that privacy-relevant data is obscured by default, it is the customer's call to make.
   */
  captureSourceContext?: boolean | SourceContextOptions;
  /** Hang escalation thresholds in ms. Defaults 3000 (fair) / 5000 (medium) / 10000 (severe). */
  hangFairMs?: number;
  hangMediumMs?: number;
  hangSevereMs?: number;
  /** Attach a rolling V8 CPU profile to incident bundles (profile.json). Default false (overhead). */
  profiling?: boolean;
  /**
   * CPU profiler sampling interval in microseconds. Default 1000 (1 ms) on Node, 10000 (10 ms) on Bun, whose rollover stall grows with the sample count (#736).
   * Measured (#737, shared Apple M4 Pro host, an Express app): at saturation 1 ms costs +12-20% CPU per request and ~-10% peak throughput (not measurable at 200 req/s),
   * plus 13-24 MB of memory; 10 ms and 100 ms are not distinguishable from noise. On Node a chunk rollover keeps the sampler running (no `Profiler.start` pause) unless another inspector session with the Profiler enabled (a DevTools) is attached, which brings the pause back.
   */
  profilingSamplingIntervalMicros?: number;

  /** Rolling recording window in seconds. Default 60. */
  maxRecordingTime?: number;
  /** Max captured data kept in the rolling buffer, in megabytes (memory/disk bound). Default 50. */
  maxDataSize?: number;
  /**
   * Where the rolling capture buffer lives: `'disk'` (the default on node/bun — durable capture out of
   * the box, so a crash/OOM that beats bundle assembly still delivers the recording on the next launch) or
   * `'memory'` (the legacy in-RAM path, no capture on disk and none recovered). On disk with no `dataDir`, data lives under
   * `os.tmpdir()/bugsee`. With `'memory'` and a `dataDir`, report bundles are still staged there, and a later launch sends what a
   * dead one left (unless `recover` is off).
   */
  capturedDataStore?: CapturedDataStore;
  /** Persist on-disk data (capture chunks + durable bundles) to this directory. Default `os.tmpdir()/bugsee`. */
  dataDir?: string;
  /**
   * Base directory for the DEFAULT on-disk root (`<dataRootBase>/bugsee/<appTokenHash>`). Default
   * `os.tmpdir()`. Ignored when an explicit `dataDir` is given. The default root is hardened + ownership/
   * mode-verified before use (a foreign/unsafe root degrades to in-memory); an explicit `dataDir` is not.
   */
  dataRootBase?: string;
  /**
   * Capture write path: `'inline'` (default) — the batched main-thread writer; or
   * `'worker'` — an off-thread worker_threads writer over a shared zero-copy SAB ring, so the host thread
   * never blocks on a write() even under a pathologically slow disk (drop-oldest sheds load). Only applies to
   * the disk path.
   */
  captureWriter?: 'inline' | 'worker';
  /** Budget (ms) to flush the crash report before exiting. Default 3000. */
  shutdownTimeoutMs?: number;
  /**
   * Call process.exit(1) after flushing an uncaught EXCEPTION. Default true.
   *
   * It also decides the report's type: an exception that ends the process (this option on, no host listener) is a `crash`; one the
   * process survives (this option off, or a host listener) is an unhandled `error` (mechanism `uncaught`).
   * A host `uncaughtException` listener counts as "the process survives" when the exception arrives, so its report starts as an
   * `error`. If that listener then ENDS the process with a non-zero code (`e => { log(e); process.exit(1) }`), the last such report is upgraded to the `crash` it was, provided it has not been read for upload yet
   * (a synchronous `process.exit` in a listener registered after `launch()` always meets that, since a listener registered before it runs first and the SDK never sees the exception; the exit must also come within 3 s; a report already uploaded stays an `error`, and an exit code of 0 is never a crash).
   *
   * Governs the `uncaughtException` path only. The unhandled-REJECTION path is governed by
   * {@link NodeLaunchOptions.unhandledRejections}: set it to `'warn'` to keep the process alive there.
   * Setting this to `false` does not affect rejections — it used to, which silently downgraded the
   * `preserve` default and turned a crashing service into one reporting exit 0.
   */
  exitOnUncaught?: boolean;
  /**
   * Durably persist each bundle as it is submitted for upload (the upload does not wait for the write) and re-upload any left behind by a crashed/killed run
   * on the next launch (guaranteed crash delivery). Requires a persistent location (dataDir or an
   * injected bundleStore); a no-op for an in-memory store. Default true.
   */
  recover?: boolean;
  /** Internal-error sink (provider-start / operation failures). Default no-op. */
  onError?: (error: unknown) => void;
  /**
   * The application's lifecycle listener (Android `setLifecycleEventsListener`): Launching, Launched,
   * Stopping, Stopped, Blackout*, report events. Installed BEFORE the client launches, so Launching and
   * Launched are observable, and held on the process carrier, so it survives `relaunch()`. The same
   * listener can be set later with `client.setLifecycleEventsListener(...)`.
   */
  lifecycleEventsListener?: LifecycleEventsListener;

  // Injectable seams (advanced / tests) — defaults target the real Node runtime.
  /** HTTP primitive. Default node-utils httpRequest. */
  transport?: HttpTransport;
  /** Process for lifecycle events + exit. Default the global process. */
  process?: NodeRuntime;
  /** Time source. Default the system clock (createClient's default). */
  clock?: Clock;
  /** Scheduler for the capture-store tick + system-traces sampling. Its timers MUST be `unref`'d (or
   *  otherwise not hold the loop open) — several SDK timers rely on it, and a plain `setInterval`
   *  implementation stops the host process from ever exiting. Default global timers. */
  scheduler?: Scheduler;
  /** Capture store override; wins over dataDir/capturedDataStore. Default file-backed on disk; 'memory' opts out. */
  captureStore?: CaptureStore;
  /**
   * Called when the byte cap forced every visual (replay) base out of the store, so a recorder that feeds it must take a
   * fresh snapshot. For a host whose recorders live elsewhere (the Electron main, whose renderers stream into this store);
   * it is not called for a `captureStore` you supply (that store is yours). Called at most once per drop, off the write path,
   * with the lane (an Electron window) that lost its bases, or no argument for the unkeyed lane.
   */
  onVisualReset?: (lane?: string) => void;
  /** System probe for the environment envelope. Default realSystemProbe. */
  systemProbe?: SystemProbe;
  /**
   * Extra `environment.hardware` data a platform extension can supply (today only `gpu`:
   * `{vendor?, renderer?, gl_version?, gl_extensions?}`; @bugsee/electron fills it from `app.getGPUInfo`).
   * Called LIVE on every environment assemble, so a value that settles after launch appears on the next
   * report and is simply absent before. Only the typed `gpu` key is merged (unknown keys are dropped); it
   * never overrides the built-in hardware fields; `undefined`, an empty/unusable result, or a throw adds
   * nothing (a throw is reported through `onError`).
   */
  hardwareExtras?: () => HardwareExtras | undefined;
  /**
   * CPU profiler override (advanced / tests — avoids the real node:inspector). Default the V8 profiler.
   * CONTRACT: `collect()` must return a V8 `.cpuprofile` WITH timestamped samples (`samples` and `timeDeltas` arrays, a `timeDeltas` entry for every sample):
   * retained 60 s chunks are merged by sample time, so a profile without them cannot be placed in the window. Samples
   * without a time delta are left out of `profile.json` (no `profile.json` when none has one) and the first profile that breaks this contract since launch is reported ONCE through `onError`.
   */
  cpuProfiler?: CpuProfiler;
  /** Hang watchdog factory (advanced / tests — avoids the real worker_threads). Default the real one. */
  hangWatchdogFactory?: (deps: EventLoopWatchdogDeps) => EventLoopWatchdog;
  /** Caller-supplied system-traces sampler; REPLACES the built-in `systemTraceProducers` when set. */
  systemMetricsSampler?: () => readonly TraceSample[];
  /**
   * Trace producers (each subscribes to trackers; the provider starts/stops them). Default: the node set
   * (`createNodeSystemTraceProducers`, wired to this launch's `scheduler`/`onError`). A supplied
   * `systemMetricsSampler` wins over this.
   *
   * PER-LAUNCH ONLY: producers are stateful — a producer's `start()` is a no-op while it is already started —
   * so build a fresh set for each launch (it is RESET on relaunch). A producer instance already owned by another
   * running client is skipped and reported through `onError` when one is supplied (first owner wins; ownership is released on stop).
   * On Bun a caller-supplied `systemTraceProducers` (or `systemMetricsSampler`) REPLACES the runtime's
   * default set, including its gates (e.g. an event-loop-lag opt-out), so pass
   * `createNodeSystemTraceProducers({ measuresEventLoopDelay: false, … })` yourself there.
   */
  systemTraceProducers?: readonly TraceProducer[];
  /** Durable bundle store override; wins over dataDir/pending. Default fs-backed when dataDir is set. */
  bundleStore?: BundleStore;
  /** Carrier host for the process-global interceptor singletons; injectable for tests. Default `globalThis`. */
  carrier?: object;
  /**
   * Per-request context store (for framework adapters). Wired by default as
   * the core ContextProvider so the Express adapter can open per-request contexts; a no-op until a
   * context is opened. Injectable for tests. Default a fresh AsyncLocalStorage-backed store.
   */
  requestContextStore?: RequestContextStore;

  /**
   * Extra report-time snapshot sources (pulled at report assembly, merged into the bundle) — the seam a
   * platform extension uses to contribute an async-produced artifact (e.g. the Electron pixel-capture video).
   * Concatenated AFTER the internal profiling snapshot, so a caller's sources never drop it.
   */
  reportSnapshots?: readonly ReportSnapshotSource[];
  /**
   * Per-file-type BINARY encoders threaded into the bundle assembler (e.g. the Electron video encoder for the
   * `video` file). A platform extension registers its encoder here; JSON file types need no encoder.
   */
  fileEncoders?: BundleAssemblyContext['fileEncoders'];
  /**
   * Per-file-type STREAMING encoders (the replay's `replay.bin`). A type that has one is split into one member per visual source
   * lane (a window of the Electron main), and a recovered bundle uses the same encoders. Without one the type's records are
   * written as they are, merged.
   */
  streamEncoders?: BundleAssemblyContext['streamEncoders'];

  /**
   * Auto-instrument INCOMING HTTP servers (the node:http emit patch + any injected native serve wraps) for
   * a per-request context + an `http.server` APM transaction. ON BY DEFAULT — set `false` to opt out (the
   * escape hatch). An INVALID value (anything but a boolean: `0`, `null`, `'false'`) is treated as OFF and
   * reported through `onError`, never as ON. Captures NO handled errors (the framework swallows them before node:http) and NO
   * headers/bodies; coexists with the framework adapters via first-owner-wins re-entrancy (exactly one
   * context + one transaction per request).
   */
  instrumentIncomingRequests?: boolean;
  /**
   * Additional server instrumentations installed (when `instrumentIncomingRequests` is on) AFTER node's own
   * node:http interceptor — the seam `@bugsee/bun` uses to inject its native Bun.serve
   * wrap. Concatenated (not spread-replaced), so a caller's array never drops the platform's.
   */
  serverInstrumentations?: ServerInstallable[];
  /** The node:http server interceptor (advanced / tests — avoids patching the real prototype). Default the real one. */
  serverInterceptor?: ServerInstallable;
  /**
   * Override the per-instance identity (`<pid>-<threadId>-<nonce>`) that names this aggregator's on-disk
   * subtree under `dataDir` (multi-instance coexistence). Advanced / tests — pin a deterministic id. Default
   * derives from the real process + worker_threads + a random nonce.
   */
  instanceIdentity?: InstanceIdentity;
  /**
   * Native-crash harvesting (Electron/Crashpad). When set,
   * launch persists a crashpad-session marker (this generation + session -> `dumpDir`) at START and threads
   * `source` into instance recovery, so the NEXT launch harvests a dead sibling's pending `.dmp`s and
   * synthesizes session-stitched crash bundles. `@bugsee/electron` supplies the seam; bare Node leaves it
   * unset (no native crash reporter).
   */
  nativeCrash?: { source: NativeCrashSource; dumpDir: string };
}

/** The launched Bugsee client — the public Node SDK surface. */
export type Bugsee = BugseeClient;

/**
 * The internal wiring `launchCore` hands back alongside the client — the seam the `bugsee` umbrella uses
 * to wire on-by-default extensions (performance / OpenTelemetry) WITHOUT `@bugsee/node` depending on them.
 * Shaped like `@bugsee/browser`'s `LaunchInternals` so the umbrella's wiring stays runtime-agnostic
 * (the umbrella reads the shared fields through its own optional-fielded interface — a server-only
 * addition like `activeSpanStore` below does not need a browser counterpart). Exposes only what is NOT
 * already resolvable from the client's DI container (the clock/scheduler ARE): the authenticated api +
 * transport + base URL + environment builder, the network capture umbrella (its `.interceptor` is the
 * listenable source + request-decorator seam), and the app version/build + error sink. NOT a stable
 * public API — the composition root's internal handoff.
 */
export interface LaunchInternals {
  /** API origin (no trailing slash) for extension endpoints. */
  baseUrl: string;
  /** The authenticated control-plane API (session/Bearer); reused so extensions share the session. */
  api: BugseeApi;
  /** The internal-tagged transport (carries X-Bugsee-Internal) the SDK uses for all its own requests. */
  transport: HttpTransport;
  /** Rebuilds the environment envelope on demand (an extension's `send` needs it for `ensureSession`). */
  getEnvironment: () => EnvironmentEnvelope;
  /** The network capture umbrella — `.interceptor` is the listenable source + accepts request decorators. */
  network: NetworkCapture;
  /** app.version, if provided. */
  appVersion: string | undefined;
  /** app.build, if provided. */
  appBuild: string | undefined;
  /** Caller-supplied device id only — Node never mints one. */
  deviceId: string | undefined;
  /** The internal-error sink. */
  onError: ((error: unknown) => void) | undefined;
  /**
   * Where the performance controller's active transaction lives: keyed off the
   * AsyncLocalStorage-backed request context, so concurrent requests stay isolated.
   * The umbrella passes it to `wirePerformance`; a bare `@bugsee/node` consumer never reads it.
   */
  activeSpanStore: ActiveSpanStore;
}

/**
 * The result of `launchCore`: the public client plus the internal wiring. `internals` is `undefined` on a
 * repeat launch (a prior call already owns the process singleton, so there is nothing new to wire).
 */
export interface LaunchResult {
  client: Bugsee;
  internals: LaunchInternals | undefined;
}

// Wrap the transport so EVERY SDK request (control-plane sessions/issues AND the signed S3 PUT)
// carries X-Bugsee-Internal — the network capture's default self-isolation skips it, so the SDK
// never records its own traffic. An extra unsigned header is harmless to the S3 signature.
const internalTagged = (transport: HttpTransport): HttpTransport =>
  withTransportHeaders(transport, { 'x-bugsee-internal': '1' });

/** Export files older than this at launch are leftovers of a dead run (a live export is deleted within one upload). */
const EXPORT_FILE_MAX_AGE_MS = 60 * 60 * 1000;

/** The running entry script: Bun's `Bun.main`, else Node's `process.argv[1]`. */
const runtimeEntryPoint = (): string | undefined => {
  const main = (globalThis as unknown as { Bun?: { main?: unknown } }).Bun?.main;
  const entry = typeof main === 'string' && main !== '' ? main : process.argv[1];
  return typeof entry === 'string' && entry !== '' ? entry : undefined;
};

/** `process.cwd()` can throw when the working directory has been deleted out from under the process. */
const safeCwd = (): string | undefined => {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
};

const warnToConsole = (message: string): void => {
  (globalThis as unknown as { console?: { warn?: (message: string) => void } }).console?.warn?.(
    message,
  );
};

/**
 * What a runtime built on this composition (Bun) changes in it, beyond the options an application passes. Applied only by a launch
 * that is ACCEPTED: building the default trace producers rebinds the process-wide tracker to the launch's `onError` and scheduler, so
 * an ignored launch (a repeat, a missing token) must not build them.
 * @internal
 */
export interface RuntimeLaunchDefaults {
  /** The gates of the default system trace producers (`createNodeSystemTraceProducers`); this launch's `scheduler`/`onError` win. */
  systemTraceDefaults?: Omit<NodeTraceProducerDeps, 'onError' | 'scheduler'>;
  /**
   * The CPU profiler's defaults on this runtime (Node's own: 1 ms and 60 s chunks). `samplingIntervalMicros` is only a DEFAULT: the
   * application's `profilingSamplingIntervalMicros` still wins. `chunkMs` is the longest one profiler chunk runs, decoupled from the
   * retention window (`maxRecordingTime`): a report still merges every chunk of its window, so a shorter chunk changes how often the
   * profiler is stopped (and what each stop costs), not the window a report covers (each chunk carries its own call tree, so the
   * retained-node backstop is reached sooner on a very large window: the oldest chunk is dropped and the profile marked truncated).
   */
  profiling?: { samplingIntervalMicros?: number; chunkMs?: number };
}

// The public composition root's lifecycle shell: it publishes Launched once a client was built (the Node
// launch is synchronous, so Launching is never observable here) and records the arguments for relaunch().
export function launchCore(
  appToken: string,
  rawOptions: BugseeLaunchOptions = {},
  runtime: RuntimeLaunchDefaults = {},
): LaunchResult {
  // The application's onError, made safe ONCE: every part of the SDK it is handed to (launch diagnostics, timers, IPC, interceptors)
  // then calls a sink whose throw or rejection is contained, never a raw one.
  // Read ONCE, guarded (round 20, the round-19 fix of the other launches): `null`, a revoked Proxy or a throwing getter is ignored (what
  // cannot be read is told to `onError`), never thrown out of the application's startup.
  const options = withGuardedOnError(readCallerOptions<BugseeLaunchOptions>('launch', rawOptions));
  // A missing / empty / non-string token (`launch(process.env.BUGSEE_APP_TOKEN)` with the variable unset) must not
  // crash the host at startup: report once, hand back a disabled client, claim nothing.
  const disabled = createDisabledClientForMissingToken(appToken, options);
  if (disabled !== undefined) {
    return { client: disabled, internals: undefined };
  }
  const result = buildLaunch(appToken, options, runtime);
  if (result.internals !== undefined) {
    setCarrierLastLaunch(appToken, options, options.carrier);
    setCarrierStatus(BugseeStatus.Launched, options.carrier);
  }
  return result;
}

function buildLaunch(
  appToken: string,
  options: BugseeLaunchOptions,
  runtime: RuntimeLaunchDefaults,
): LaunchResult {
  const proc = options.process ?? (process as unknown as NodeRuntime);
  // Settled once (an invalid value is reported through onError and falls back to 'preserve'); every use below reads this.
  const rejectionMode = resolveUnhandledRejectionMode(options.unhandledRejections, options.onError);
  // Tell core's frame scrubber where the application starts, so stack frames beneath it ship RELATIVE
  // (`./src/checkout.js`) instead of carrying the OS username, the home-directory layout and often an
  // internal project codename into every crash and every `console.trace`. Set before anything can
  // capture. Dependency frames are already handled without this — they truncate at `node_modules` —
  // but application frames have no such landmark.
  setStackAppRoot(options.appRoot ?? safeCwd());
  // #185: under `--enable-source-maps` a debug-ID registration can be mapped to an original file; core only joins
  // on registrations whose top-frame file still carries the stamp (the filesystem half core cannot have).
  setDebugIdRegistrationVerifier(
    createStampedBundleVerifier({ appRoot: options.appRoot ?? safeCwd() }),
  );
  const sdkVersion = options.sdkVersion ?? SDK_VERSION;
  const baseUrl = options.endpoint ?? DEFAULT_ENDPOINT;

  // Bugsee is a per-process singleton: if a client was already launched (same SDK version on
  // the process Carrier), warn and return it rather than building a second client / second handler set.
  const carrier = options.carrier;
  // A relaunch in progress owns the slot while the old client drains (#326): a synchronous launch cannot wait for it, so it gets
  // the client being replaced back (it records nothing) with its own message, and the relaunch's options apply (Android refuses
  // such a launch).
  const replaced = clientBeingRelaunched<Bugsee>(carrier);
  if (replaced !== undefined) {
    options.onError?.(new Error(LAUNCH_DURING_RELAUNCH_MESSAGE));
    return { client: replaced, internals: undefined };
  }
  const alreadyLaunched = getCarrierClient<Bugsee>(carrier);
  if (alreadyLaunched !== undefined) {
    options.onError?.(
      new Error(
        'Bugsee.launch() called more than once in this process; the repeat call is ignored',
      ),
    );
    return { client: alreadyLaunched, internals: undefined };
  }

  // Settled once: the explicit options win, then build-time constants, the caller's source, and finally
  // what the process environment and package.json say. A missing version is warned about, once.
  const appIdentity = resolveAppIdentity(
    {
      ...(options.appVersion !== undefined ? { version: options.appVersion } : {}),
      ...(options.appBuild !== undefined ? { build: options.appBuild } : {}),
    },
    [
      bundledAppIdentity,
      ...(options.appIdentitySource !== undefined ? [options.appIdentitySource] : []),
      createNodeAppIdentitySource({
        ...(options.appRoot !== undefined ? { appRoot: options.appRoot } : {}),
        entryPoint: runtimeEntryPoint,
      }),
    ],
    warnToConsole,
    'Pass `appVersion` (and `appBuild`) to launch(), set BUGSEE_APP_VERSION (and BUGSEE_APP_BUILD), or give your package.json a version.',
  );

  // Resolve the friendly launch options to canonical com.bugsee.option.* form ONCE: the gate the
  // coordinators query (by each provider's controllingOption identifier), the OptionsContainer
  // providers read, and the canonical record sent (wire-form) in environment.sdk.options.
  const resolved = resolveLaunchOptions(
    options as unknown as Record<string, unknown>,
    // A runtime's own default interval replaces the definition's default (an option the application sets still wins, and is validated alike).
    runtime.profiling?.samplingIntervalMicros === undefined
      ? NODE_OPTION_DEFINITIONS
      : NODE_OPTION_DEFINITIONS.map((d) =>
          d.key === ProfilingOption.SamplingInterval
            ? { ...d, default: runtime.profiling?.samplingIntervalMicros }
            : d,
        ),
    options.onError,
  );

  // The internal service container (the client's "BugseeInternal"). Node registers its platform
  // services into it here (the register() step); launch resolves them to assemble the
  // pipeline, then hands the SAME container to createClient. Increment 1: the HTTP transport.
  const services = createServiceContainer();
  services.addService(
    defineService(TransportToken, () => internalTagged(options.transport ?? httpRequest)),
  );

  // Transport → control plane + data plane → upload pipeline.
  const transport = services.getProvider(TransportToken).getImmediate();
  const api = createBugseeApi(transport, { baseUrl, appToken, sdkVersion });
  const uploader = createBundleUploader(transport);
  // The PUT checksum digest. Core's default is @bugsee/util's WebCrypto-only `sha256Hex` (util ships in
  // browser/edge bundles, so it cannot name `node:crypto`); where this runtime has no `crypto.subtle`
  // (unflagged Node 18, Electron mains on it) node supplies the `node:crypto` digest instead. Inherited by
  // bun and electron main, which all compose this launch.
  const baseUploadPipeline = createUploadPipeline({
    api,
    uploader,
    sha256: nodeSha256Fallback(),
    // A bundle built into a temp file is hashed from its stream (node:crypto, incremental) instead of being read whole.
    sha256Stream: nodeSha256Stream,
  });

  // Per-instance on-disk subtree (multi-instance coexistence; design: multi-instance-disk-coexistence.md).
  // When file-backed, every store lives under <dataDir>/<instanceId>/ so several aggregators (worker_threads
  // / processes) sharing one dataDir never collide. owner.json is written up front so a peer can attribute +
  // liveness-check this subtree. `clock` is hoisted here (used by the owner timestamp + later wiring).
  const clock = options.clock ?? createSystemClock();
  // Resolve where on-disk data lives + whether capture goes to disk (disk is the default on servers).
  // `effectiveDataDir` is the explicit dataDir, else os.tmpdir()/bugsee/<appTokenHash> when disk capture is
  // on, else undefined (a pure in-memory launch). Every on-disk seam below keys off `effectiveDataDir`.
  // (let, not const: a disk-setup failure below clears them to degrade to the in-memory path.)
  let { dataDir: effectiveDataDir, diskCapture } = resolveDataLocation(
    options,
    options.dataRootBase ?? tmpdir(),
    appToken,
  );
  // Only the PREDICTABLE, shared default root (<tmp>/bugsee/<appTokenHash>) is hardened/verified below; an
  // explicit `dataDir` is the caller's own security decision (it may intentionally be a shared/symlinked dir).
  const usingDefaultRoot = options.dataDir === undefined && diskCapture;
  let instanceLayout =
    effectiveDataDir !== undefined
      ? createInstanceLayout(effectiveDataDir, options.instanceIdentity ?? {})
      : undefined;
  if (instanceLayout !== undefined) {
    try {
      // Harden + verify the shared default root against an attacker-pre-created/symlinked dir (CWE-377/59)
      // BEFORE writing any capture there — a foreign/unsafe root throws here and degrades to memory below.
      if (usingDefaultRoot && effectiveDataDir !== undefined) {
        ensureSecureDataRoot(effectiveDataDir);
      }
      // The first eager fs write — the canary that the data root is usable. If it fails (a contended/
      // read-only/full tmp, or a foreign-owned shared root), an observability SDK must NEVER crash the host
      // app: report it and DEGRADE this launch to in-memory capture by clearing the on-disk seams.
      writeInstanceOwner(instanceLayout, clock.wallNow(), sdkVersion);
    } catch (error) {
      options.onError?.(error);
      instanceLayout = undefined;
      effectiveDataDir = undefined;
      diskCapture = false;
    }
  }

  // Durable bundle queue (guaranteed crash delivery): persist each bundle alongside its upload and re-upload
  // any left behind by a crashed/killed run. Needs a stable on-disk location — the bundleStore
  // override, else <subtree>/pending; with neither (in-memory store) there's nothing durable to do.
  const bundleStore =
    options.bundleStore ??
    (instanceLayout !== undefined ? createNodeBundleStore(instanceLayout.pendingDir) : undefined);
  if (bundleStore !== undefined) {
    services.addService(defineService(BundleStoreToken, () => bundleStore)); // container service
  }
  const durable =
    (options.recover ?? true) && bundleStore !== undefined
      ? createDurableUploadPipeline({
          store: bundleStore,
          pipeline: baseUploadPipeline,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : undefined;
  // An export file a previous launch of THIS instance identity left behind (it died between building the zip and deleting it)
  // is of no use to anyone: a pinned identity reuses its subtree, so sweep it here rather than let them pile up.
  if (instanceLayout !== undefined) {
    sweepStaleExports(instanceLayout.exportDir, EXPORT_FILE_MAX_AGE_MS); // never throws: a missing dir or a vanished file is skipped
  }
  const uploadPipeline = durable ?? baseUploadPipeline;

  // Node environment envelope, rebuilt at each report so it reflects current state. The canonical
  // (dotted) options are wire-translated to colon form inside buildNodeEnvironment.
  const probe = options.systemProbe ?? realSystemProbe;
  services.addService(defineService(SystemProbeToken, () => probe)); // container service
  const environmentOnError = reportOncePerMessage(options.onError);
  // app.uptime_s is a SNAPSHOT at session start (launch), not re-read per report; a relaunch re-stamps it.
  let sessionUptimeSeconds: number | undefined;
  try {
    sessionUptimeSeconds = probe.uptimeSeconds?.();
  } catch (error) {
    reportGuarded(options.onError, error); // a throwing custom probe omits the field, never breaks launch
  }
  const getEnvironment = () =>
    buildNodeEnvironment(
      {
        sdkVersion,
        options: resolved.canonical,
        ...(sessionUptimeSeconds !== undefined ? { uptimeSeconds: sessionUptimeSeconds } : {}),
        ...(options.appId !== undefined ? { appId: options.appId } : {}),
        ...(appIdentity.version !== undefined ? { appVersion: appIdentity.version } : {}),
        ...(appIdentity.build !== undefined ? { appBuild: appIdentity.build } : {}),
        ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
        ...(options.hardwareExtras !== undefined ? { hardwareExtras: options.hardwareExtras } : {}),
        // a hardwareExtras that throws on every report build reaches the host sink once, not once per report
        ...(options.onError !== undefined ? { onError: environmentOnError } : {}),
      },
      probe,
    );

  // Capture store: explicit override > file-backed (dataDir) > in-memory. The platform owns store
  // construction (and its byte/time bounds) for both paths so the maxDataSize ceiling is wired the
  // same way regardless of backend. Bounds: maxRecordingTime (s → ms window) + maxDataSize (MB →
  // byte cap, drop-oldest parts past either).
  const maxRecordingTime = resolved.options.get(BugseeOption.Duration, 60);
  const maxDataSize = resolved.options.get(BugseeOption.MaxDataSize, DEFAULT_MAX_DATA_SIZE_MB);
  const storeOptions = {
    maxRecordingTimeMs: maxRecordingTime * 1000,
    maxDataSizeBytes: maxDataSize * 1024 * 1024,
    ...(options.onVisualReset !== undefined ? { onVisualReset: options.onVisualReset } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  };
  // This launch's capture generation (the launch epoch); shared by the live store, the marker hook, the
  // recovery read-back, and — for the off-thread writer — the worker's path derivation.
  const captureGeneration = clock.wallNow();
  // The chunk-storage medium exists only when a dataDir is used without an explicit captureStore; it is
  // a container service and the input to the file-backed store. Two write paths:
  //   'inline' (default, server write-path): the BATCHED main-thread writer — per-entry appends are
  //     buffered + `writev`-coalesced off the open-fd-per-chunk (a blocking write's multi-second freeze
  //     becomes a ~10 ms tail).
  //   'worker' (opt-in insurance): the off-thread RING writer — the host thread encodes each frame
  //     IN PLACE into a shared SAB ring (zero-copy) + a worker_threads worker drains it to disk, so the host
  //     NEVER blocks on a write() even under a pathologically slow disk; drop-oldest sheds load.
  // Disk pressure (C7). The PROTECTION is on by default wherever a durable store exists (iOS runs it always; only its
  // telemetry sits behind `captureDiskSpace`): the data dir volume's free space, read by the shared StorageTracker
  // every 5 s, drives the file capture store, which stops persisting replay/log/network below 50 MiB free and
  // everything below 10 MiB while keeping the in-memory window. `diskProtection: false` opts out. No durable store
  // (in-memory launch, an explicit `captureStore`) = nothing persisted = nothing to protect, and no polling.
  // A write the medium refuses for lack of room (ENOSPC / EDQUOT) pins `none` until a durable write succeeds again:
  // every writer reports EACH failure and its first success (`onWriteFailure` / `onWriteRecovered`).
  const durableStore =
    options.captureStore === undefined && instanceLayout !== undefined && diskCapture;
  const diskPressure: DiskPressureState | undefined =
    durableStore && resolved.isEnabled(NodeTraceOption.CaptureDiskProtection)
      ? (options.diskPressure ??
        createDiskPressure({
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        }))
      : undefined;
  if (diskPressure !== undefined) {
    services.addService(defineService(DiskPressureToken, () => diskPressure));
  }
  // The telemetry was asked for but there is nothing to observe: say so once instead of silently doing nothing.
  if (resolved.isEnabled(NodeTraceOption.CaptureDiskSpace) && effectiveDataDir === undefined) {
    reportGuarded(
      options.onError,
      new Error(
        'Bugsee: captureDiskSpace needs an on-disk data directory (none in use: in-memory launch or a degraded data dir); disk space is not observed',
      ),
    );
  }
  const writerHealth =
    diskPressure === undefined
      ? {}
      : {
          onWriteFailure: (error: unknown): void => {
            diskPressure.noteWriteError(error);
          },
          onWriteRecovered: (): void => diskPressure.noteWriteRecovered(),
        };
  const chunkStorage =
    durableStore && instanceLayout !== undefined
      ? options.captureWriter === 'worker'
        ? createCaptureRingWriter(instanceLayout.captureDir, {
            generation: captureGeneration,
            fileTypes: CAPTURE_FILE_TYPES,
            workerFactory: createWorkerThreadRingWorker,
            ...writerHealth,
            ...(options.onError !== undefined ? { onError: options.onError } : {}),
          })
        : createBatchedFsChunkStorage(instanceLayout.captureDir, {
            ...writerHealth,
            ...(options.onError !== undefined ? { onError: options.onError } : {}),
          })
      : undefined;
  if (chunkStorage !== undefined) {
    services.addService(defineService(ChunkStorageToken, () => chunkStorage));
  }
  // Capture recovery (the detected-incident gap): the marker store is a stable on-disk location under this
  // instance's subtree, distinct from chunks.
  const recoverEnabled = (options.recover ?? true) && chunkStorage !== undefined;
  const reportMarkers =
    recoverEnabled && instanceLayout !== undefined
      ? createNodeReportMarkerStore(instanceLayout.incidentsDir, options.onError)
      : undefined;
  if (reportMarkers !== undefined) {
    services.addService(defineService(ReportMarkerStoreToken, () => reportMarkers)); // container service
  }
  const captureStore =
    options.captureStore ??
    (chunkStorage !== undefined
      ? createFileCaptureStore(chunkStorage, {
          ...storeOptions,
          generation: captureGeneration,
          cleanOtherGenerations: !recoverEnabled,
          ...(diskPressure !== undefined
            ? {
                diskPressure,
                // A durable write that throws synchronously keeps its record in the window and pins `none`.
                onDiskWriteError: (error: unknown): void => {
                  diskPressure.noteWriteError(error);
                  reportGuarded(options.onError, error);
                },
                // a durable read that fails serves the in-memory window and must not be silent
                onDiskReadError: (error: unknown): void => reportGuarded(options.onError, error),
              }
            : {}),
        })
      : createMemoryCaptureStore(storeOptions));
  // The feed starts with the launch and is released by stop(): the tracker polls only while someone listens.
  const stopDiskFeed =
    diskPressure !== undefined && effectiveDataDir !== undefined
      ? startDiskPressureFeed(diskPressure, {
          dataDir: effectiveDataDir,
          ...(options.diskStatfs !== undefined ? { statfs: options.diskStatfs } : {}),
          ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : undefined;

  // CPU profiling (opt-in): a rolling V8 profiler whose current segment is pulled into the incident
  // bundle as profile.json at report time. The controller is built AFTER createClient (it needs the
  // resolved scheduler service), so the report-snapshot source is late-bound to it here.
  const profilingEnabled = resolved.isEnabled(ProfilingOption.Enabled);
  let profilingController: ProfilingController | undefined;
  const profilingSnapshot: ReportSnapshotSource = (now) =>
    profilingController !== undefined ? profilingController.snapshot(now) : [];

  // Report-time snapshot sources: the internal profiling snapshot (when enabled) FIRST, then any a platform
  // extension contributed (e.g. the Electron pixel-capture video) — concatenated so neither drops the other.
  const reportSnapshots: ReportSnapshotSource[] = [
    ...(profilingEnabled ? [profilingSnapshot] : []),
    ...(options.reportSnapshots ?? []),
  ];

  // Per-request context store: one AsyncLocalStorage-backed store, wired as the core
  // ContextProvider (so capture entries are stamped + reports merge the active context) AND registered as
  // a container service so adapters resolve it for run()/setUser/setAttribute. A no-op until run() opens a
  // context, so non-adapter apps are unaffected.
  const requestContextStore =
    options.requestContextStore ??
    createNodeRequestContextStore(undefined, {
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
  services.addService(defineService(RequestContextStoreToken, () => requestContextStore));

  // Local variables (opt-in). Built BEFORE the client so its lookup can be handed in as the frame
  // enricher; inert when the runtime has no usable inspector.
  // Both opt-ins are gated on the RESOLVED value: only `true` or an options object turns them on, and a
  // malformed value (`null`, `0`, `''`, `'false'`) is off and reported. The bag itself is read from the host's options.
  const localVariablesBag =
    typeof options.captureLocalVariables === 'object' && options.captureLocalVariables !== null
      ? options.captureLocalVariables
      : undefined;
  const sourceContextBag =
    typeof options.captureSourceContext === 'object' && options.captureSourceContext !== null
      ? options.captureSourceContext
      : undefined;
  const localVariables = !resolved.isEnabled(NodePrivacyOption.CaptureLocalVariables)
    ? undefined
    : createLocalVariablesCapture({
        // This launch's timers, BEFORE the caller's object so an explicitly-passed seam still wins.
        // The caught-exception throttle measures its backoff on the monotonic clock and recovers on a
        // scheduler tick; left on the global timers it would ignore a host that injected its own.
        clock,
        ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
        ...(localVariablesBag ?? {}),
        ...(localVariablesBag?.session !== undefined ? {} : { session: createInspectorSession() }),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });

  // Rejection origins: wrap the global Promise now, before the application's first call, so a non-Error rejection carries its call site.
  // The recorder's enricher goes FIRST so the locals / source-context enrichers below see the call-site frames it supplies.
  const rejectionOrigins = resolveFailOnBoolean(options.captureRejectionOrigins, true)
    ? installRejectionOrigins({
        ...(options.rejectionGlobal !== undefined ? { global: options.rejectionGlobal } : {}),
        hasFrames: (stack) => parseV8Stack(stack).length > 0,
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      })
    : undefined;
  const originReporting =
    rejectionOrigins === undefined
      ? undefined
      : createAsyncOriginReporting(rejectionOrigins, parseV8Stack);
  // A launch that throws after the hook went in must not leave the global wrapped (a later launch would then see our marker and stay out).
  try {
    // Frame enrichers, in the order their output composes: locals first, then the source those locals
    // belong to. Both opt-in, so the common case wires nothing at all.
    const enrichFrames = composeFrameEnrichers([
      ...(originReporting !== undefined ? [originReporting.enrichFrames] : []),
      ...(localVariables !== undefined ? [createFrameEnricher(localVariables)] : []),
      ...(!resolved.isEnabled(NodePrivacyOption.CaptureSourceContext)
        ? []
        : [
            createSourceContextEnricher({
              ...(sourceContextBag ?? {}),
              ...(options.onError !== undefined ? { onError: options.onError } : {}),
            }),
          ]),
    ]);

    const client = createClient({
      // Process-level state (the lifecycle listener, the blackout flag) lives on the carrier so it survives a
      // relaunch, which builds a new client.
      carrier: carrier ?? globalThis,
      // stop() tears down what this tier armed (heartbeat, exit/signal handlers, server instrumentation, the
      // carrier slot), so a stopped client must not be restarted in place: see `markStopped` below.
      restartable: false,
      detectedReportLimit: options.limitDetectedReports,
      ...(options.lifecycleEventsListener !== undefined
        ? { lifecycleEventsListener: options.lifecycleEventsListener }
        : {}),
      isEnabled: resolved.isEnabled,
      // The client's own path (logException) needs the failed module too; the providers below add it themselves, so it is not
      // part of the shared `enrichFrames` they receive.
      enrichFrames: withModuleLoadFrames(enrichFrames),
      // Called at the boundary of logException, while the caller's catch block is still on the stack —
      // the one instant at which the scope the report was made FROM can still be read.
      ...(localVariables !== undefined
        ? { onReportSite: (error: unknown) => localVariables.captureReportSite(error) }
        : {}),
      launchOptions: resolved.options,
      launchOptionsView: { effective: resolved.canonical, host: resolved.host },
      services, // the internal container launch populated (transport + later seams)
      uploadPipeline,
      // `client.notify()` rides the same transport and app token as the session/issue calls.
      notifySender: (items) => api.notify(items),
      appToken,
      getEnvironment,
      captureStore,
      contextProvider: requestContextStore,
      ...(reportMarkers !== undefined
        ? { reportMarkers: { store: reportMarkers, generation: captureGeneration } }
        : {}),
      ...(reportSnapshots.length > 0 ? { reportSnapshots } : {}),
      ...(options.fileEncoders !== undefined ? { fileEncoders: options.fileEncoders } : {}),
      ...(options.streamEncoders !== undefined ? { streamEncoders: options.streamEncoders } : {}),
      // With an on-disk instance the report's zip is built straight into a temp file under it (and streamed from there to
      // the durable queue and the upload), so a large report never sits in the heap; without one, memory as before.
      ...(instanceLayout !== undefined
        ? { bundleSink: createFileBundleSink(instanceLayout.exportDir) }
        : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      scheduler: options.scheduler ?? defaultScheduler,
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });

    if (profilingEnabled) {
      profilingController = createProfilingController({
        profiler:
          options.cpuProfiler ??
          createCpuProfiler({
            samplingIntervalMicros: resolved.options.get(ProfilingOption.SamplingInterval, 1000),
          }),
        scheduler: client.getService(SchedulerToken),
        rollingIntervalMs: maxRecordingTime * 1000, // the retention window: the chunks (60 s, or the runtime's own length) are kept for all of it
        ...(runtime.profiling?.chunkMs !== undefined ? { chunkMs: runtime.profiling.chunkMs } : {}),
        stampedDebugId: createStampedDebugIdReader(), // #649: a profile frame is never source-mapped, so the script's own stamp joins
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
    }

    // Run every service manifest contributed to the carrier (extensions / framework adapters / user code):
    // their contract-first services join the internal container — resolving deps from it — without launch
    // naming them. The container is fully populated (transport + the core seams) by this point, so a
    // contributed service can wire itself from any of them.
    for (const manifest of getServiceManifests(carrier)) {
      manifest(client);
    }

    // Capture providers (each gated by its controllingOption). Console→log, network umbrella with the
    // Node-native node:http source folded in, periodic system traces, and process system events. Each
    // interceptor that patches a global is obtained through the process Carrier (getOrCreateInterceptor,
    // keyed by name), so duplicated module copies share ONE instance / ONE patch (#47).
    const consoleInterceptor = getOrCreateInterceptor(
      'console',
      () => createConsoleInterceptor(),
      carrier,
    );
    client.addCaptureProvider(createLogCaptureProvider(consoleInterceptor));
    // Body-capture policy (shared by node:http + the cross-runtime fetch/xhr leaves).
    const captureBodies = resolved.options.get(BugseeOption.CaptureNetworkBodies, true);
    const maxBodyBytes = resolved.options.get(BugseeOption.CaptureNetworkBodySizeLimit, 20480);
    const nodeHttp = getOrCreateInterceptor(
      'node-http',
      () => createNodeHttpInterceptor({ captureBodies, maxBodyBytes }),
      carrier,
    );
    // The interceptor is a process singleton: a relaunch gets the FIRST launch's instance back, so this launch's body policy is
    // stated explicitly (the fetch/xhr leaves get the same `setBodyPolicy` seam, #837, so all three leaves agree).
    (
      nodeHttp as unknown as {
        setBodyPolicy?: (p: { captureBodies: boolean; maxBodyBytes: number }) => void;
      }
    ).setBodyPolicy?.({
      captureBodies,
      maxBodyBytes,
    });
    const network = installNetworkCapture({
      additionalSources: [nodeHttp],
      carrier,
      captureBodies,
      maxBodyBytes,
    });
    client.addCaptureProvider(network.provider);
    // Native trace-context propagation: inject traceparent + bugsee= on outgoing requests from the active
    // per-request context, default-on but allowlist-gated (no same-origin on a backend). Owns propagation in
    // the base — the OTel extension no longer needs to wire it.
    const propagationDecorator = buildTracePropagationDecorator(requestContextStore, api, {
      propagateTrace: resolved.isEnabled(NodePrivacyOption.PropagateTrace),
      ...(options.tracePropagationTargets !== undefined
        ? { tracePropagationTargets: options.tracePropagationTargets }
        : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    if (propagationDecorator !== undefined) {
      network.interceptor.addRequestDecorator(propagationDecorator);
    }
    const baseTraceProducers =
      options.systemTraceProducers ??
      createNodeSystemTraceProducers({
        ...runtime.systemTraceDefaults,
        // the tracker's sampling timer honors an injected scheduler, and its poll errors are reported
        ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
    // Opt-in disk space: the volume the SDK's data dir lives on, so only when there IS one (an in-memory or
    // degraded launch has none, and never falls back to `/` or the cwd). Appended to caller-supplied producers
    // too: the option is an explicit request, and Bun builds its own producer list. NOT built when the legacy
    // `systemMetricsSampler` replaces the producer list: it would never be started, and merely building it touches
    // the shared per-volume tracker.
    const traceProducers =
      options.systemMetricsSampler === undefined &&
      resolved.isEnabled(NodeTraceOption.CaptureDiskSpace) &&
      effectiveDataDir !== undefined
        ? [
            ...baseTraceProducers,
            createDiskSpaceProducer({
              dataDir: effectiveDataDir,
              ...(options.diskStatfs !== undefined ? { statfs: options.diskStatfs } : {}),
              ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
              ...(options.onError !== undefined ? { onError: options.onError } : {}),
            }),
          ]
        : baseTraceProducers;
    client.addCaptureProvider(
      createSystemTracesProvider({
        ...(options.systemMetricsSampler !== undefined
          ? { sample: options.systemMetricsSampler } // legacy injector wins (tests)
          : { producers: traceProducers }),
        refreshMs: deriveRefreshMs(maxRecordingTime * 1000),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
        ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
      }),
    );
    // The `gc` event rides the SAME per-process tracker as the traces (it owns the one GC observer and arms it only
    // while a `gc` listener exists). Merely resolving it is free; the source subscribes only once events are captured.
    // Bun's `measuresGc:false` (set when its producer set was built) lives in that shared tracker.
    const nodeEventsSource = createNodeSystemEventsSource(proc, {
      // No seams handed over here: the producer set (built above, or by Bun) already bound this launch's, and a
      // second bind would clobber a producer set's own timer seam.
      processTracker: processTrackerFor({}, options.onError),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    let eventsSource: SystemEventSource = nodeEventsSource;
    if (options.wrapSystemEventsSource !== undefined) {
      try {
        eventsSource = options.wrapSystemEventsSource(nodeEventsSource);
      } catch (error) {
        reportGuarded(options.onError, error); // a broken platform extension must not cost the node events
      }
    }
    client.addCaptureProvider(createSystemEventsProvider(eventsSource));

    // Detection providers: uncaughtException → crash (error when the process survives), unhandledRejection → error, event-loop hang → error
    // (Android BugseeDetectionHang). Each is gated by its controllingOption (the coordinator skips it when
    // disabled), so they are added unconditionally.
    // The enricher is passed HERE too, not only to the client: this path builds its own crash.json
    // and never goes through `logException`, so a client-configured enricher was skipped for every
    // uncaught crash — the one case local variables exist for.
    // The recorder lives and dies with the client: stopping the detection providers (stop() and the collector's KILL_SDK alike) releases it,
    // even when the rejection provider itself is off (`unhandledRejections: 'none'`, `detectCrashes: false`).
    if (rejectionOrigins !== undefined) {
      client.addDetectionProvider({
        name: 'rejection-origin-recorder',
        start: () => undefined,
        stop: () => rejectionOrigins.stop(),
      });
    }
    // Will this event END the process? Asked per report, as the process policy below decides it. Only the FIRST report that ends the
    // process is exempt from flood control (the reason the process died): the exit waits out a flush window, and every uncaught
    // exception thrown inside it would also answer "fatal", so the latch (shared by both providers) hands the exemption out once.
    const firstFatal = createFatalLatch();
    // Round 23: "does the HOST handle this?" is answered from the listeners present when the emit BEGAN, read by a first-in-line
    // sentinel installed next to launch's own handlers below (released on stop): read inside our own listener, a host listener added
    // with `once` / `prependOnceListener` had already run and removed itself, and the SDK exited 1 on an exception or a rejection the
    // host had handled, and re-raised a SIGTERM the host was shutting down gracefully on.
    const emitRecordReleases: Array<() => void> = [];
    const exitsOnUncaught = (): boolean =>
      (options.exitOnUncaught ?? true) &&
      foreignListenersBeforeEmit(proc, 'uncaughtException') === 0;
    // The rejection being thrown again for the runtime to hand to the host's uncaughtException handling: not a second report. One
    // slot, set right before the throw, so nothing piles up when no listener gets it (a capture callback, `detectCrash: false`).
    let handedOver: { readonly reason: unknown } | undefined;
    const isHandedOver = (thrown: unknown): boolean => {
      if (handedOver === undefined || !ObjectIs(handedOver.reason, thrown)) return false;
      handedOver = undefined;
      return true;
    };
    /** Without the SDK the runtime would have handed a rejection to the host's `uncaughtException` handling. */
    const hasCaptureCallback = (): boolean =>
      (
        proc as { hasUncaughtExceptionCaptureCallback?: () => boolean }
      ).hasUncaughtExceptionCaptureCallback?.() === true;
    const hostCatchesRejection = (): boolean =>
      rejectionRaisesUncaught(proc as RejectionRuntime) &&
      // Under `strict` the runtime has raised it already, so a `once` listener is gone by now: count what was there before.
      ((rejectionIsStrict(proc as RejectionRuntime)
        ? foreignListenersBeforeEmit(proc, 'uncaughtException')
        : foreignListenerCount(proc, 'uncaughtException')) > 0 ||
        hasCaptureCallback());
    const exitsOnRejection = (): boolean =>
      rejectionMode === 'preserve' &&
      foreignListenersBeforeEmit(proc, 'unhandledRejection') === 0 &&
      nodeTerminatesOnRejection(proc as RejectionRuntime) &&
      !hostCatchesRejection();
    // Both detectors file reports an exit may turn into the crash; only the newest.
    const exitSlot = createExitSlot();
    const uncaughtDetection = createUncaughtExceptionProvider(
      proc,
      enrichFrames,
      firstFatal(exitsOnUncaught),
      () => clock.monotonicNow(),
      isHandedOver,
      exitSlot,
    );
    client.addDetectionProvider(uncaughtDetection);
    const handsRejectionToHost = (): boolean =>
      rejectionMode === 'preserve' &&
      // (under `strict` the runtime raised it first, and the exception's own report is the one upgraded)
      !rejectionIsStrict(proc as RejectionRuntime) &&
      foreignListenersBeforeEmit(proc, 'unhandledRejection') === 0 &&
      hostCatchesRejection();
    let rejectionDetection: ReturnType<typeof createUnhandledRejectionProvider> | undefined;
    // Outbound HTTP server errors (5xx) → `error` reports (mechanism http-error). Off unless `detectHttpErrors`.
    client.addDetectionProvider(createHttpErrorDetectionProvider(network.interceptor));
    if (rejectionMode !== 'none') {
      rejectionDetection = createUnhandledRejectionProvider(
        proc,
        enrichFrames,
        originReporting,
        firstFatal(exitsOnRejection),
        () => clock.monotonicNow(),
        handsRejectionToHost,
        exitSlot,
      );
      client.addDetectionProvider(rejectionDetection);
    }
    client.addDetectionProvider(
      createHangDetectionProvider({
        thresholds: {
          fairMs: resolved.options.get(BugseeOption.DetectHangFairMs, 3000),
          mediumMs: resolved.options.get(BugseeOption.DetectHangMediumMs, 5000),
          severeMs: resolved.options.get(BugseeOption.DetectHangSevereMs, 10_000),
        },
        scheduler: client.getService(SchedulerToken),
        // The stall's frames come from the rolling CPU profile (opt-in): without profiling a hang keeps its
        // fixed AppHang::* signature. Late-bound — the controller is built above, but only when profiling is on.
        ...(profilingController !== undefined
          ? {
              blockingProfile: (stallMs, startedAt) =>
                profilingController?.hold(stallMs, startedAt) ?? Promise.resolve(undefined),
            }
          : {}),
        ...(options.hangWatchdogFactory !== undefined
          ? { createWatchdog: options.hangWatchdogFactory }
          : {}),
      }),
    );

    client.launch();

    // Start the rolling CPU profiler (after launch, so the scheduler service is live).
    profilingController?.start();
    // A collector kill verdict switches the SDK off WITHOUT going through stop(): stop sampling then too.
    // (The ANR watchdog is a detection provider, halted by the same kill.)
    if (profilingController !== undefined) {
      const profiling = profilingController;
      asInternalClient(client).onKill(() => profiling.stop());
    }

    // Liveness heartbeat: while this instance lives it re-writes its `.live` (mtime) so a peer's recovery does
    // not reclaim its subtree (multi-instance coexistence). Started after launch (scheduler service is live).
    const heartbeat =
      instanceLayout !== undefined
        ? startLivenessHeartbeat({
            liveFile: instanceLayout.liveFile,
            scheduler: client.getService(SchedulerToken),
            ...(options.onError !== undefined ? { onError: options.onError } : {}),
          })
        : undefined;

    // Periodic flush of the batched capture writer's buffers to the OS page cache — bounds the data an
    // un-catchable kill (SIGKILL/OOM) can lose to ~CAPTURE_FLUSH_MS (a chunk seal flushes sooner under load).
    const captureFlushTimer = chunkStorage?.flushSync
      ? client.getService(SchedulerToken).setInterval(() => {
          try {
            chunkStorage.flushSync?.();
          } catch (error) {
            options.onError?.(error);
          }
        }, CAPTURE_FLUSH_MS)
      : undefined;

    // A collector kill verdict switches the SDK off WITHOUT stop(): release the disk-pressure poll, the flush timer
    // and (worker threads only) the `.live` heartbeat then too (all idempotent, so a later stop() is harmless).
    // Android keeps its process-lifetime `.live` lock after a kill verdict, so a killed MAIN-thread instance keeps
    // beating too: its subtree stays fresh for as long as its process lives (also against the 7-day age sweep).
    // A killed WORKER-thread instance stops beating, so its subtree ages into recoverable by a peer.
    asInternalClient(client).onKill(() => {
      stopDiskFeed?.();
      if (instanceLayout?.threadId !== 0) {
        heartbeat?.stop();
      }
      if (captureFlushTimer !== undefined) {
        client.getService(SchedulerToken).clearInterval(captureFlushTimer);
      }
    });

    // Disk hygiene: with disk capture default-on, reclaim ABANDONED sibling subtrees (a dead process,
    // aged past the TTL) so os.tmpdir()/bugsee doesn't accumulate. Runs synchronously BEFORE recovery (so the
    // two never race on the same subtree) and regardless of `recoverEnabled` — it's pure hygiene. The TTL is
    // generous, so the FRESH dead siblings recovery wants are untouched here.
    if (instanceLayout !== undefined && effectiveDataDir !== undefined) {
      sweepAgedInstances({
        dataDir: effectiveDataDir,
        ownInstanceId: instanceLayout.instanceId,
        now: () => clock.wallNow(), // the launch clock (testable; matches the owner.startedAt timebase)
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
    }

    // Native-crash harvesting (Electron/Crashpad): persist THIS launch's crashpad-session marker at START so
    // the next launch can tie a harvested `.dmp` to this session's capture generation. A native crash kills
    // the process instantly (no incident handler runs), so the link MUST exist before the crash. Attributes /
    // user are the launch-time snapshot (a native crash carries no crash-time global state).
    if (options.nativeCrash !== undefined && recoverEnabled && instanceLayout !== undefined) {
      try {
        createNodeCrashpadSessionMarkerStore(instanceLayout.incidentsDir, options.onError).put({
          generation: captureGeneration,
          sessionId: api.sessionId,
          dumpDir: options.nativeCrash.dumpDir,
          attributes: client.getAllAttributes(),
          userIdentifier: client.getUserIdentifier(),
        });
      } catch (error) {
        options.onError?.(error);
      }
    }

    // The launch's recovery SEQUENCE — own queue, dead-sibling scan, release pass — is core's
    // `runLaunchRecovery`: ONE definition, which the browser and worker tiers had copied verbatim. It
    // never rejects, and it runs the release pass even when the scan throws — which an unreadable
    // `owner.json` makes a persistent, every-launch condition rather than a one-off.
    //
    // The scan itself is this tier's own: walk the SIBLING instance subtrees under the shared dataDir and
    // recover each DEAD one's pending bundles + detected-incident markers (rebuilt from its capture
    // chunks) through THIS instance's upload pipeline, then remove the fully-delivered subtree. It
    // subsumes the old "recover my own prior generations" — a prior crashed run is just a dead sibling. A
    // LIVE sibling is skipped by the liveness gate, and two SIMULTANEOUS launches are serialized by the
    // recovery claim (`recovery-claim.ts`).
    //
    // The scan delivers through the BASE pipeline, never the durable queue (the browser/worker scan does
    // the same). A dead sibling's own artifacts (its staged blob, its marker + chunks, its crash dump) are
    // already durable, and they stay the ONE owner of the incident until it settles. Routing them through
    // the durable queue staged a fresh copy here BEFORE the upload while the original stayed behind on a
    // retryable failure or on a process that ended mid-upload, so every offline relaunch added one more
    // copy and the collector got the incident once per copy.
    // Staged bundles are sent by any launch that recovers (`recover`); raw capture, markers and dumps only by one that records its
    // capture to disk itself (`recoverEnabled`): a memory-mode launch must still send what a dead instance staged (#1006).
    const scan =
      (options.recover ?? true) && instanceLayout !== undefined && effectiveDataDir !== undefined
        ? (reconcileOwnQueue?: ReconcileOwnQueue): Promise<void> =>
            recoverInstances({
              dataDir: effectiveDataDir,
              ...(recoverEnabled ? {} : { bundlesOnly: true }),
              ownInstanceId: instanceLayout.instanceId,
              uploadPipeline: baseUploadPipeline,
              // a recovered incident belongs to a PRIOR process: this launch's uptime would be wrong for it, so it is omitted
              context: () => ({
                appToken,
                environment: withoutUptime(getEnvironment()),
                clock,
                // The same encoders as the live export: without them a recovered multi-window replay merges into one member.
                ...(options.streamEncoders !== undefined
                  ? { streamEncoders: options.streamEncoders }
                  : {}),
              }),
              ...(options.nativeCrash !== undefined
                ? { nativeCrashSource: options.nativeCrash.source }
                : {}),
              ...(options.onError !== undefined ? { onError: options.onError } : {}),
              ...(reconcileOwnQueue !== undefined ? { reconcileOwnQueue } : {}),
              // evidence that the previous run did not stop cleanly. Told only to a client that is
              // still running: one that has been stopped since has already said Stopped.
              onCrashEvidence: () => {
                if (client.isLaunched()) {
                  asInternalClient(client).emitLifecycleEvent(LifecycleEvents.RelaunchedAfterCrash);
                }
              },
            })
        : (): Promise<void> => Promise.resolve();
    // Kept (not `void`ed): stop() must not mark this instance's subtree recoverable while the recovery is
    // still running (its own-queue replay may still be uploading from it). The promise never rejects.
    let recoverySettled = false;
    const recoveryDone = runLaunchRecovery({
      ...(durable !== undefined ? { queue: durable } : {}),
      // An INJECTED `bundleStore` is the integrator's, outside the per-instance layout and stable across
      // launches, so the dead-sibling scan must get first refusal on it (see the option's docs in core).
      shared: options.bundleStore !== undefined,
      pipeline: baseUploadPipeline,
      scan,
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    }).finally(() => {
      recoverySettled = true;
    });

    // Crash flush-then-exit: on uncaughtException the detection provider (its listener
    // was registered during launch, so BEFORE this one) submits the crash report; flush() now awaits
    // that in-flight report, so the bundle is delivered before we exit. With the durable queue the
    // bundle is also staged alongside its upload (the flush waits for that write), and until it lands the report marker covers the incident (with disk capture only: in-memory capture writes no marker).
    // Installed only when crash detection is enabled.
    const detectCrash = resolved.isEnabled(BugseeOption.DetectCrash);
    const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    // Write where Node's own default handler would have written. Installing a listener SUPPRESSES that
    // default, so without this the operator loses the stack from their stdout/stderr pipeline — the first
    // artifact they reach for.
    const writeStderr = (text: string): void => {
      const stderr = (proc as { stderr?: { write?: (text: string) => void } }).stderr;
      if (typeof stderr?.write === 'function') {
        stderr.write(text);
      }
    };
    /** True when Bugsee is the ONLY handler for `event`, i.e. Node's default disposition would have applied.
     *  If the host installed its own handler it intends to survive (or to print/exit its own way), and acting
     *  here would change the outcome purely because the SDK is installed. */
    const bugseeIsSoleHandler = (event: string): boolean =>
      foreignListenersBeforeEmit(proc, event) === 0;

    // Set when the SDK ends the process with 1 itself (a fatal event it flushes before exiting): an exit with 1 is then not a host
    // listener's doing, and its flush window may have timed out with an earlier surviving report still unread.
    let sdkSetExitCode = false;
    const restoreExitCode = markOwnHandler((): void => {
      proc.exitCode = 1;
    });
    // The process is ending with 1 as it would have without the SDK, which only delays it to flush the report. The code is set NOW:
    // Bun may run the handler once its loop has drained and end the process there. And it is restored on the way out: an application
    // that exits during the flush, with whatever code, would already have been dead. Prepended: a host `exit` listener added later still
    // has the last word.
    const holdFatalExitCode = (): void => {
      proc.exitCode = 1;
      sdkSetExitCode = true;
      proc.off('exit', restoreExitCode);
      (proc.prependListener ?? proc.on).call(proc, 'exit', restoreExitCode);
    };
    // In a worker thread `process.exit` ends the thread without an `error` event, so the parent would take the crash for a clean
    // exit. There the value is thrown again once the report is flushed, with no listener of ours left to catch it: the runtime ends the
    // worker as it would have without the SDK.
    const inWorker = !(proc.isMainThread ?? isMainThread);
    let fatalInWorker = false;
    const throwOutOfWorker = (thrown: unknown, disarm: () => void): void => {
      // None of them would have run: ours reported it already, and the app's either did not exist when it happened or are not given
      // this (a rejection in Bun, a throwing listener).
      removeListeners(proc, 'uncaughtException');
      if (hasCaptureCallback()) {
        disarm();
        proc.exit(1); // the throw would be handed to it, and the thread would live
        return;
      }
      (proc.nextTick?.bind(proc) ?? queueMicrotask)(() => {
        disarm();
        throw thrown;
      });
    };
    /** Flush, then end the process (or the worker thread) as the fatal `thrown` would have; `last` runs right before a worker's throw. */
    const endOnFatal = (thrown: unknown, last?: () => void): void => {
      if (!inWorker) {
        void client.flush(shutdownTimeoutMs).finally(() => {
          proc.exit(1);
        });
        return;
      }
      if (fatalInWorker) return; // the first one is what would have ended the thread
      fatalInWorker = true;
      // The thread would end on a drained loop, before the throw and without its `error` event.
      /* v8 ignore next -- the timer only holds the loop: it is cleared by the time it would fire */
      const alive = setInterval(() => undefined, shutdownTimeoutMs);
      // An application that leaves during the flush would already have been dead, and the parent has to hear why: thrown from
      // inside that `exit`, the value still reaches it. Added last, so that the listeners there are now all run.
      const throwOnExit = markOwnHandler((): void => {
        if (hasCaptureCallback()) return; // it would be handed the throw
        removeListeners(proc, 'uncaughtException');
        throw thrown;
      });
      proc.on('exit', throwOnExit);
      void client.flush(shutdownTimeoutMs).finally(() => {
        clearInterval(alive);
        throwOutOfWorker(thrown, () => {
          proc.off('exit', throwOnExit);
          last?.();
        });
      });
    };
    const onUncaughtException = markOwnHandler((error: unknown): void => {
      // Synchronously flush the batched capture writer FIRST, so the crash report (assembled from capture)
      // and the rolling buffer are durable before we exit — a catchable crash loses nothing.
      try {
        chunkStorage?.flushSync?.();
      } catch {
        // a flush failure must never replace the crash's own handling
      }
      const sole = bugseeIsSoleHandler('uncaughtException');
      if (sole) {
        printFatal('[bugsee] uncaught exception:', error, writeStderr);
      }
      // Decided NOW, by the same predicate that (behind the once-only latch) exempted the first such report from flood control.
      // Exit only when Node would have exited anyway. A host that registered its own handler has taken
      // responsibility for the outcome; killing its process because Bugsee happens to be installed is the
      // same class of defect as the rejection suppression below, in the opposite direction.
      // Round 24: the flush exists to deliver BEFORE that exit, and a flush holds the upload's retry back-offs for its caller: run
      // without an exit, it kept a process the host had kept alive running for `shutdownTimeoutMs` for nothing. The report still
      // uploads in the background: staged by the durable queue, its retries do not hold the process (the next launch redelivers it);
      // with no durable copy (an in-memory launch, recover:false, a failed staging write) its own upload holds the process until it
      // settles, or it would be lost (round 25, core's upload pipeline).
      if (exitsOnUncaught()) {
        holdFatalExitCode();
        drainServerInstrumentation(true); // a held server report must be in the flush that precedes the exit
        endOnFatal(error);
      }
    });
    if (detectCrash) {
      proc.on('uncaughtException', onUncaughtException);
      emitRecordReleases.push(recordForeignListeners(proc, 'uncaughtException'));
    }

    // Unhandled rejections. Registering ANY listener disables Node's default disposition —
    // since Node 15, throw-and-exit-1 — so a passive reporting listener silently converts a crashing service
    // into one that keeps running and reports exit 0 to systemd/k8s/CI. `preserve` reproduces the
    // outcome the host would have had; `warn` is Sentry's default (alive, but visible); `none` installs
    // nothing at all, leaving Node entirely untouched.
    const onUnhandledRejection = markOwnHandler((reason: unknown): void => {
      if (!bugseeIsSoleHandler('unhandledRejection')) {
        return; // the host already handles rejections — Node's default was never in play
      }
      // `warn` is the caller's choice to print and keep running: the host's uncaughtException handling stays out of it.
      if (rejectionMode === 'preserve' && hostCatchesRejection()) {
        // Our listener stopped the runtime from handing it over, so hand it over. Under `strict` the runtime already has.
        if (!rejectionIsStrict(proc as RejectionRuntime)) {
          const isBun = (proc as RejectionRuntime).versions?.bun !== undefined;
          // Handed over as the runtime would: the wrapped reason, the origin, the monitor first. A capture callback cannot be
          // called from here, so that one is thrown for the runtime to give it.
          const deliver = (): void => {
            const raised = rejectionAsRaised(reason);
            handedOver = { reason: raised };
            rejectionDetection?.delivered(reason);
            if (hasCaptureCallback()) throw raised;
            try {
              proc.emit?.('uncaughtExceptionMonitor', raised, 'unhandledRejection');
              proc.emit?.('uncaughtException', raised, 'unhandledRejection');
            } catch (error) {
              // A handler that throws is fatal to the runtime, with exit code 7.
              printFatal('[bugsee] the uncaughtException handler threw:', error, writeStderr);
              if (inWorker) {
                upgradeOnExit(7); // the thread dies of it: the rejection's report is the crash
                holdFatalExitCode();
                // Node runs no `exit` listener after a throwing handler, so none may run on the way out. Bun does.
                endOnFatal(
                  error,
                  isBun
                    ? undefined
                    : () => {
                        flushBuffers(); // the SDK's own `exit` hooks go with them
                        removeListeners(proc, 'exit');
                      },
                );
                return;
              }
              // Node runs no `exit` listener on this way out, so one cannot change the code. Bun does.
              if (proc.reallyExit !== undefined && !isBun) {
                upgradeOnExit(7); // the SDK's own `exit` hooks are not run either
                flushBuffers();
                proc.reallyExit(7);
              } else proc.exit(7);
            }
          };
          // Bun runs nothing scheduled here once its loop has drained. Node: on the next tick, after the report is filed.
          if (isBun) deliver();
          else (proc.nextTick?.bind(proc) ?? queueMicrotask)(deliver);
        }
        return;
      }
      printFatal('[bugsee] unhandled promise rejection:', reason, writeStderr);
      // Round 24: no exit, no flush (it would only hold a process node keeps alive): `warn`, and `preserve` under a host-set
      // `--unhandled-rejections=warn|none|warn-with-error-code` (see below).
      // The process lives on, so this is not an exit of the SDK's: `sdkSetExitCode` stays off.
      if (rejectionSetsExitCode(proc as RejectionRuntime)) {
        proc.exitCode = 1;
      }
      if (rejectionMode !== 'preserve' || !nodeTerminatesOnRejection(proc as RejectionRuntime)) {
        return;
      }
      holdFatalExitCode();
      try {
        chunkStorage?.flushSync?.();
      } catch {
        // a flush failure must never replace the rejection's own handling
      }
      drainServerInstrumentation(true);
      // `exitOnUncaught` is NOT consulted here: it is named for uncaught EXCEPTIONS, and `unhandledRejections`
      // is the authority for this path. Composing them looked reasonable — both read as "do not end my
      // process on the SDK's account" — but it let an exception option silently downgrade `preserve`, which
      // is the DEFAULT and the only thing keeping a crashing service crashing. Since Node 15 an unhandled
      // rejection terminates the process, so suppressing the exit here reports 0 to systemd/k8s/CI purely
      // because the SDK is installed. (The comment that stood here claimed "the uninstrumented equivalent
      // stays alive" — it does not; it dies.) A host that wants neither path to exit sets
      // `unhandledRejections:'warn'`, which is exactly what that mode is for.
      //
      // …but "Node's outcome" is not a constant. A host running `--unhandled-rejections=warn` (or `none`,
      // or via NODE_OPTIONS) keeps its process alive, and exiting here would kill a process Node would have
      // kept — the exact inversion of the bug this mode prevents, with the previous workaround
      // (`exitOnUncaught:false`) no longer gating this path. So `preserve` asks (above, before flushing).
      // Where the runtime raises a rejection as an exception it wraps the reason; Bun by default ends with the reason itself.
      endOnFatal(
        rejectionRaisesUncaught(proc as RejectionRuntime) ? rejectionAsRaised(reason) : reason,
      );
    });
    if (detectCrash && rejectionMode !== 'none') {
      proc.on('unhandledRejection', onUnhandledRejection);
      emitRecordReleases.push(recordForeignListeners(proc, 'unhandledRejection'));
    }

    // A host `uncaughtException` listener that ends the process (`process.exit(1)` called synchronously) made the
    // detector file a SURVIVING error for a process that died: on a non-zero exit it is upgraded to the crash it was (the provider bounds it to a short window of the
    // exception, core only upgrades a report assembly has not read, and the SDK's own exit is skipped here). Any other exit code (0) changes nothing. The
    // marker rewrite is synchronous, so the order against the buffer flush below does not matter.
    const upgradeOnExit = (code: unknown): void => {
      // Any other non-zero code is one the host chose.
      if (sdkSetExitCode && code === 1) return;
      uncaughtDetection.upgradeOnExit(code); // the slot is shared: a rejection's report too
    };
    if (detectCrash) {
      proc.on('exit', upgradeOnExit);
    }

    // Flush-on-exit: node's `'exit'` event is the LAST synchronous hook before the process goes — it
    // fires on a drained event loop, an explicit process.exit(), and after the crash handler's exit. Flush the
    // batched writer's buffers here so a graceful/clean shutdown reaches the page cache and loses nothing
    // (bounding the un-flushed window the 1 s timer otherwise covers to ~0). Non-intrusive: it only does sync
    // work DURING exit and never alters exit behavior. Installed only when the batched writer is in use;
    // removed on stop().
    const flushBuffers = (): void => {
      try {
        chunkStorage?.flushSync?.();
      } catch (error) {
        options.onError?.(error);
      }
    };
    const flushesOnExit = chunkStorage?.flushSync !== undefined;
    if (flushesOnExit) {
      proc.on('exit', flushBuffers);
    }

    // …and on a SIGNAL. `'exit'` covers a drained loop and an explicit process.exit(), but it does
    // NOT fire on a signal — measured against a real process: `kill -TERM` exits 143 with the handler never
    // called. SIGTERM is how Kubernetes, Docker and systemd stop a service, so the hook above was installed
    // for the rarest shutdown and missing from the normal one, and every graceful shutdown lost the buffer.
    //
    // The reason this was avoided until now — a signal listener SUPPRESSES Node's default termination — is
    // real, and it is what `releaseSignalToDefault` exists to undo: flush, remove self, and re-raise only if
    // no listener remains, so the process still dies with the right code and a host handler still wins.
    const signalFlushHandlers = new Map<string, () => void>();
    if (flushesOnExit) {
      for (const signal of FLUSH_SIGNALS) {
        const handler = markOwnHandler((): void => {
          flushBuffers();
          releaseSignalToDefault(proc, signal, handler);
        });
        signalFlushHandlers.set(signal, handler);
        proc.on(signal, handler);
        emitRecordReleases.push(recordForeignListeners(proc, signal));
      }
    }

    // Incoming-server auto-instrumentation (ON BY DEFAULT; `instrumentIncomingRequests: false` opts out). When on, install the node:http emit patch + any injected native serve
    // wraps (bun). getClient is lazy (the carrier client, resolved per request, so install order vs
    // setCarrierClient does not matter). One patch per process — launch is a per-process singleton, so this
    // install runs once; uninstalled on stop(). The framework adapters coexist via first-owner-wins
    // re-entrancy (the owner here run-scopes the context + http.server txn; an adapter refines it).
    const serverInstallables: ServerInstallable[] = [];
    if (resolved.isEnabled(NodePrivacyOption.InstrumentIncomingRequests)) {
      serverInstallables.push(
        options.serverInterceptor ??
          createHttpServerInterceptor({
            getClient: () => getCarrierClient<Bugsee>(carrier),
            ...(options.traceResponse !== undefined
              ? { traceResponse: options.traceResponse }
              : {}),
          }),
      );
      serverInstallables.push(...(options.serverInstrumentations ?? []));
      try {
        for (const installable of serverInstallables) {
          installable.install();
        }
      } catch (error) {
        // Instrumentation must never break launch: undo any partial install (restoring the patched globals)
        // and report. The client is still returned + registered, so a retry launch won't double-patch.
        for (const installable of serverInstallables) {
          installable.uninstall();
        }
        options.onError?.(error);
      }
    }

    // The public client. stop() also (a) removes launch's crash handler — the core client cleans up the
    // detection providers but knows nothing about this listener — and (b) clears the process Carrier slot
    // so a later launch() starts a fresh client (the singleton is released on stop).
    const stopCore = client.stop;
    let tornDown = false;
    // A CLEAN stop (everything drained) marks this instance's subtree recoverable. The owning pid stays
    // alive across a launch -> stop -> launch cycle, so no sibling would ever judge the subtree dead and every
    // cycle stranded up to `maxDataSize` of capture files; the marker lets the NEXT launch recover whatever
    // is undelivered (retained bundles, pending incident markers) and remove the rest. A timed-out drain is
    // NOT marked: its upload may still be running in this process, and recovering it now would duplicate it.
    //
    // The marker is written only when it can still be TRUE: the drain completed, the launch-time recovery has
    // settled (its own-queue replay may still be uploading from the subtree), and no OTHER live launch uses the same subtree root
    // (tracked process-wide by `instance-layout`; a plain relaunch has a FRESH root, so the old one is still
    // marked, whereas a relaunch into the same PINNED `instanceIdentity` is live in this subtree; `writeInstanceOwner` clears the
    // marker at that launch, and an old drain finishing late must not put it back). A stopped client never
    // comes back to life (core is created `restartable: false`, so `client.launch()` after `stop()` is
    // refused): restarting only core would bring capture back with the heartbeat, the exit/signal
    // handlers, the server instrumentation and the carrier slot all still torn down, and the subtree
    // marked recoverable under a live writer. A new client is built by `launch(appToken)` / `relaunch()`.
    //
    // WHO writes it: the marker follows the ONE shared real drain, not any single stop() call. Every
    // stop() — including one that timed out and returned false — leaves a background observer on that drain,
    // and the caller of a stop() that sees the drain finish marks too; whichever gets there first writes, once.
    let marked = false;
    const markStopped = (): void => {
      if (marked || instanceLayout === undefined || !recoverySettled) {
        return;
      }
      if (isInstanceRootLive(instanceLayout)) {
        return; // another live launch writes into THIS subtree (a pinned identity): not recoverable
      }
      marked = true;
      try {
        writeFileSecure(instanceLayout.stoppedFile, '');
      } catch (error) {
        marked = false; // the write failed: a later observer may retry
        options.onError?.(error);
      }
    };
    let observingDrain = false;
    /** Observe the shared real drain once (core hands the same unbounded promise to every `stopCore()`). */
    const observeDrain = (): void => {
      if (observingDrain) {
        return;
      }
      observingDrain = true;
      // Round 24: observed through the internal `stopDrain()`, never a repeat `stop()`: a stop() caller holds the upload's retry
      // back-offs (keeps the process alive) while it awaits, and this observer awaits nothing on the application's behalf; through
      // stop() it held the process ~70 s after `stop(timeout)` had answered.
      asInternalClient(client)
        .stopDrain()
        .then(
          (drained) => (drained ? recoveryDone.then(markStopped) : undefined),
          /* v8 ignore next -- defensive: the shared drain never rejects (every pipeline flush swallows its failures); the caller's own stop() promise would carry a rejection */
          () => undefined,
        );
    };
    /** Wait for the launch-time recovery, bounded by the caller's own deadline (a long recovery upload must
     *  not hold up a deadline-bound stop). */
    const awaitRecovery = async (timeout: number | undefined): Promise<void> => {
      if (recoverySettled) {
        return;
      }
      const bound = normalizeTimeout(timeout);
      if (bound === undefined) {
        await recoveryDone;
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        recoveryDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, bound);
        }),
      ]);
      clearTimeout(timer);
    };
    const finishStop = (drained: boolean, timeout: number | undefined) =>
      (drained ? awaitRecovery(timeout) : Promise.resolve()).then(() => {
        if (drained) {
          markStopped();
        }
        return drained;
      });
    // Parked server reports (a Bun.serve report waiting for the app's own error callback) are filed unhandled before a flush: it must
    // deliver them. `stop()` gets the same through each installable's `uninstall()`.
    const drainServerInstrumentation = (final: boolean): void => {
      for (const installable of serverInstallables) {
        try {
          installable.drain?.(final);
        } catch (error) {
          options.onError?.(error);
        }
      }
    };
    const publicClient: Bugsee = {
      ...client,
      flush(timeout?: number): Promise<boolean> {
        drainServerInstrumentation(false); // routine flush: a running app callback may still recover
        return client.flush(timeout);
      },
      stop(timeout?: number): Promise<boolean> {
        // Settled: Stopped — unless a relaunch has already taken the process state over.
        const settle = (): void => {
          if (owned && getCarrierStatus(carrier) === BugseeStatus.Stopping) {
            setCarrierStatus(BugseeStatus.Stopped, carrier);
          }
        };
        // A repeat stop() (or one after the collector killed the SDK) has nothing left to tear down; running
        // the teardown again would double-dispose the writer and could evict a relaunched client's slot.
        if (tornDown) {
          const repeat = stopCore(timeout).then((drained) => finishStop(drained, timeout));
          observeDrain();
          return repeat;
        }
        tornDown = true;
        if (instanceLayout !== undefined) {
          releaseInstanceRoot(instanceLayout); // this launch no longer writes into its subtree
        }
        const owned = getCarrierClient(carrier) === publicClient;
        if (owned) {
          setCarrierStatus(
            client.isLaunched() ? BugseeStatus.Stopping : BugseeStatus.Stopped,
            carrier,
          );
        }
        if (detectCrash) {
          proc.off('uncaughtException', onUncaughtException);
          // …and the rejection policy listener. Leaving it behind meant a STOPPED SDK still suppressed
          // Node's default disposition: `warn` + stop() + a rejection kept the process alive (control exits
          // 1), and `preserve` + stop() called flushSync on a disposed store and exit(1) from a stopped
          // client. launch→stop→launch accumulated listeners: 3 after two cycles, two prints, two exits.
          proc.off('unhandledRejection', onUnhandledRejection);
        }
        proc.off('exit', upgradeOnExit);
        if (flushesOnExit) {
          proc.off('exit', flushBuffers); // the dispose() below already flushes + closes
          for (const [signal, handler] of signalFlushHandlers) {
            proc.off(signal, handler); // …and leave the host's signal disposition exactly as we found it
          }
          signalFlushHandlers.clear();
        }
        for (const release of emitRecordReleases.splice(0)) {
          release(); // remove the recording sentinels with the handlers they serve
        }
        profilingController?.stop(); // clear the rolling timer + stop the profiler
        stopDiskFeed?.(); // release the shared StorageTracker's poll
        heartbeat?.stop(); // stop touching .live (this instance is shutting down cleanly)
        if (captureFlushTimer !== undefined) {
          client.getService(SchedulerToken).clearInterval(captureFlushTimer);
        }
        chunkStorage?.dispose?.(); // flush + close the batched writer's handles
        for (const installable of serverInstallables) {
          installable.uninstall(); // restore http.Server.prototype / Bun.serve
        }
        clearCarrierClient(publicClient, carrier);
        const stopping = stopCore(timeout)
          .then((drained) => finishStop(drained, timeout))
          .finally(settle);
        observeDrain();
        return stopping;
      },
    };
    setCarrierClient(publicClient, carrier);
    // Live in the subtree only now that nothing after this can throw; `stop()` releases it.
    if (instanceLayout !== undefined) {
      claimInstanceRoot(instanceLayout);
    }

    // The internal wiring the umbrella needs (everything not already a DI service). The clock/scheduler are
    // intentionally omitted — they are resolvable via client.getService(ClockToken/SchedulerToken).
    const internals: LaunchInternals = {
      baseUrl,
      api,
      transport,
      getEnvironment,
      network,
      appVersion: appIdentity.version,
      appBuild: appIdentity.build,
      deviceId: options.deviceId,
      onError: options.onError,
      // The request-context store is the SAME instance registered as the ContextProvider above, so the
      // request the auto-instrumentation opens a context for is the request this store keys off. A
      // broken (throwing) store degrades to the ambient slot and warns through onError, once.
      activeSpanStore: createRequestScopedActiveSpanStore(requestContextStore, {
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      }),
    };
    return { client: publicClient, internals };
  } catch (error) {
    rejectionOrigins?.stop();
    throw error;
  }
}

/** The process lifecycle state (Stopped / Launching / Launched / Stopping), also while no client exists.
 *  `carrier` is the host the launch used (default `globalThis`). */
export function getStatus(carrier?: object): BugseeStatus {
  return getProcessStatus(carrier);
}

/** Stop the running client (if any) and launch again with the same token; `options` replace the previous
 *  launch options when given. Uses the process carrier of `options.carrier` (default `globalThis`). */
export function relaunch(givenOptions?: BugseeLaunchOptions): Promise<Bugsee> {
  // Read ONCE, guarded (round 20): `options?.carrier` was read RAW, so a revoked Proxy threw synchronously out of relaunch().
  const options = readCallerOptions<BugseeLaunchOptions>('relaunch', givenOptions);
  return relaunchWith(launch, options, options?.carrier);
}

// The public composition root: the launched client. Equivalent to `launchCore(...).client` — `launchCore`
// additionally surfaces the internal wiring (`LaunchInternals`) the `bugsee` umbrella uses to wire
// on-by-default extensions; bare `@bugsee/node` callers use this and never see the internals.
/**
 * Launch the Node SDK. A per-process singleton (a repeat call is ignored). Returns the started client.
 * A `launch()` made WHILE `relaunch()` is replacing the client (during its stop drain) is ignored and its options are dropped; the relaunch's options apply. This function is synchronous and cannot wait, so it returns the client being stopped, which will not record (`logException()` and `upload()` on it are dropped), and tells `onError` so. Use the client `relaunch()` resolves to.
 */
export function launch(appToken: string, options: BugseeLaunchOptions = {}): Bugsee {
  return launchCore(appToken, options).client;
}
