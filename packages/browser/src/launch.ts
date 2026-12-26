import {
  createCoexistence,
  createFetchTransport,
  createIdbChunkBackend,
  createIdbChunkCaptureStore,
  createPersistentReportMarkerStore,
  type LockManagerLike,
  observeWorkerSessions,
  type PageEvents,
  type StorageBucketManagerLike,
  terminationRecordIds,
} from '@bugsee/browser-utils';
import {
  CaptureStateProducer,
  createAsyncOriginReporting,
  createConsoleInterceptor,
  createHttpErrorDetectionProvider,
  createInputProvider,
  createLogCaptureProvider,
  createNetworkSourceProvider,
  createSystemEventsProvider,
  createSystemTracesProvider,
  createTraceSuppression,
  createVideoAuxProvider,
  deriveRefreshMs,
  installAsyncOrigins,
  installNetworkCapture,
  installRejectionOrigins,
  isTraceSuppression,
  mergeOriginRecorders,
  type NetworkCapture,
  type ResourceTimingEnv,
  resolveResourceTimingInstall,
  type TraceSample,
  type TraceSuppression,
  withoutTraceNames,
} from '@bugsee/capture';
import {
  asInternalClient,
  BlackoutToken,
  BOOLEAN_OPTION,
  type BreadcrumbInput,
  BUGSEE_SDK_VERSION,
  type BugseeApi,
  type BugseeClient,
  BugseeStatus,
  type BundleStore,
  BundleStoreToken,
  bundledAppIdentity,
  type CaptureDataEntry,
  type CaptureStore,
  type Clock,
  COMMON_OPTION_DEFINITIONS,
  clearCarrierClient,
  createBugseeApi,
  createBundleUploader,
  createCaptureExporter,
  createClient,
  createDisabledClientForMissingToken,
  createDiskPressure,
  createDurableUploadPipeline,
  createMemoryCaptureStore,
  createServiceContainer,
  createSystemClock,
  createUploadPipeline,
  createVisualResetGate,
  type DetectedReportLimitOptions,
  type DiskPressureState,
  DiskPressureToken,
  defaultScheduler,
  defineService,
  FAIL_CLOSED_BOOLEAN_OPTION,
  FAIL_CLOSED_BOOLEAN_OR_BAG_OPTION,
  FAIL_ON_BOOLEAN_OPTION,
  type FileStreamEncoder,
  getCarrierClient,
  getCarrierOwnRelaunchClaim,
  getCarrierPendingLaunch,
  getCarrierStatus,
  getFilters,
  getForeignCarrierRelaunchClaim,
  getOrCreateInterceptor,
  getProcessStatus,
  getServiceManifests,
  type HttpTransport,
  LifecycleEvents,
  type LifecycleEventsListener,
  type OptionDefinition,
  parseSeverityName,
  ReportMarkerStoreToken,
  type ReportSnapshotSource,
  recoverReports,
  relaunchWith,
  resolveAppIdentity,
  resolveFailOnBoolean,
  resolveLaunchOptions,
  runFilter,
  runLaunchRecovery,
  type Scheduler,
  screenTrackerFor,
  setCarrierClient,
  setCarrierLastLaunch,
  setCarrierPendingLaunch,
  setCarrierStatus,
  TransportToken,
  type TriggerPipeline,
  type UploadResult,
  withTransportHeaders,
} from '@bugsee/core';
import { BugseeOption, type EnvironmentEnvelope, TraceName } from '@bugsee/protocol';
import { applicationTrackerFor } from '@bugsee/trackers/browser';
import {
  ArrayIsArray,
  MathMax,
  MathMin,
  NumberIsFinite,
  normalizeTimeout,
  ObjectAssign,
  ObjectHasOwn,
  randomId,
  readCallerOptions,
  reportGuarded,
  withGuardedOnError,
} from '@bugsee/util';
import {
  createTerminationSentinel,
  linkPageSession,
  type PageSessionStorage,
  vetTerminationMarkers,
} from './abnormal-termination';
import { BROWSER_APP_VERSION_HINT, metaAppIdentity, warnToConsole } from './app-identity';
import { type BackgroundScheduler, createBackgroundScheduler } from './background-scheduler';
import { cookieChangeSourceFor, createCookieChangeProvider } from './cookie-change-source';
import { createCspViolationProvider, createCspViolationSource } from './csp-violation-source';
import type { WindowEvents } from './detection-providers';
import { createUnhandledRejectionProvider, createWindowErrorProvider } from './detection-providers';
import { type DeviceIdEnv, realDeviceIdEnv, resolveBrowserDeviceId } from './device-id';
import { startBrowserDiskPressureFeed } from './disk-pressure';
import { bufferEarlyWindowErrors, type EarlyErrorBuffer } from './early-errors';
import {
  type BrowserProbe,
  BrowserProbeToken,
  buildBrowserEnvironment,
  realBrowserProbe,
  withoutPageState,
} from './environment';
import {
  type AsyncEnvironment,
  collectAsyncEnvironment,
  type NavigatorLike,
} from './environment-extras';
import { createGraphicsContextSource, mergeSystemEventSources } from './graphics-context-source';
import { boundMatchMedia, hostRead } from './host-global';
import { bindInputBlackout, createBrowserInputSource } from './input-source';
import { createLateRejections } from './late-rejections';
import { createMediaHealthProvider, mediaHealthSourceFor } from './media-health-source';
import { createNavigationApiProvider, navigationApiSourceFor } from './navigation-api-source';
import { nextTask } from './next-task';
import { documentVisibility, installPageHideFlush } from './page-lifecycle';
import { createCpuPressureProducers } from './pressure-producer';
import {
  createReportDialogLauncher,
  type ReportDialogOptions,
  type SeverityName,
} from './report-dialog';
import {
  createBrowserReportProvider,
  createBrowserReportSource,
} from './reporting-observer-source';
import {
  bufferEarlyResourceErrors,
  createResourceErrorSource,
  type EarlyResourceBuffer,
  type FontFaceSetLike,
  type ResourceErrorEnv,
} from './resource-error-source';
import { respectingNetworkFilter } from './respecting-network-filter';
import { createSelfProfiler, type ProfilerCtor, type SelfProfiler } from './self-profiler';
import {
  BROWSER_PROFILING_OPTION_DEFINITIONS,
  BrowserProfilingOption,
  DEFAULT_BROWSER_PROFILING_INTERVAL_MICROS,
} from './self-profiler-options';
import { watchSensitiveTypeFlips } from './sensitive-latch-watch';
import { createServiceWorkerProvider, createServiceWorkerSource } from './service-worker-source';
import {
  createBrowserReportErrorProvider,
  createCspViolationReportProvider,
  createGraphicsContextLossReportProvider,
  createNavigationErrorReportProvider,
  createResourceErrorReportProvider,
  SIGNAL_REPORT_OPTION_DEFINITIONS,
  withActivationReplay,
} from './signal-reports';
import { parseStack } from './stack';
import { createBrowserFrameEnricher } from './stackless-error-context';
import { createBrowserSystemEventsSource } from './system-events';
import { browserTraceEnvFrom, createBrowserSystemTraceProducers } from './trace-producers';
import { canvasWorkerBlocked } from './trusted-types-worker';
import { createUiBreadcrumbProvider, createUiBreadcrumbSource } from './ui-breadcrumb-source';
import { createUiStateProvider, uiStateSourceFor } from './ui-state-source';
import { sanitizeAddressWithHook, type UrlProducerDeps, urlProducerDepsFor } from './url-producer';
import { createUserIdentifierStore } from './user-identifier-store';
import { createBrowserViewportSource } from './viewport-source';
import { createViewtreeSnapshotSource } from './viewtree';
import { createWebStateSnapshotSource, type WebStateNavigator } from './web-state-snapshot';
import { createWebRtcBreadcrumbProvider, createWebRtcStatsProducer } from './webrtc-health';
import { webRtcSourceFor } from './webrtc-source';

// @bugsee/browser launch() — the browser composition root, the fetch/DOM analog of node's
// launch(). It assembles the runtime-agnostic kernel (createClient) with the browser's platform pieces
// and the shared capture layer, then starts it:
//   fetch transport → BugseeApi + BundleUploader → UploadPipeline ─┐
//   browser EnvironmentEnvelope (navigator/screen) ────────────────┤→ createClient
//   in-memory capture store (IndexedDB persistence lands in B5) ────┘
//   providers: console→log · network (fetch/xhr/ws/sse/webtransport) · system traces (performance.memory)
//              · system events (process_started + pagehide)
//   detection: window error (unhandled error) · unhandledrejection (error)
// Unlike node there is no process.exit window and no signal, so the last reliable moment is a page-hide:
// `pagehide` / `visibilitychange`→hidden commit the capture store and drain the client. The
// returned client IS the public surface.

const SDK_VERSION = BUGSEE_SDK_VERSION;
// How long the page-hide flush waits for the client to drain. Short on purpose: a hiding page
// has no guaranteed time at all, so this bounds the attempt rather than promising it completes — what makes
// the data safe is that it becomes DURABLE, and the next page load recovers it.
const PAGE_HIDE_FLUSH_MS = 1000;
const DEFAULT_ENDPOINT = 'https://api.bugsee.com';
// The byte cap on the rolling capture window: 20 MB while the window lives in memory, 30 MB when the IndexedDB capture store
// holds it (the window is then not in the heap, so a larger one costs quota rather than heap; if IndexedDB refuses writes the
// store keeps those records in memory, still bounded by this cap). Both used to be 10 MB, which a few seconds of rrweb DOM
// events fill (BGSVIEWER-12). A bigger in-memory window is a real heap cost (about 2x its serialized size); what the streaming
// export changes is the REPORT-TIME copy of it, which used to add another 1-2x (docs/design/streaming-export.md section 9).
const DEFAULT_MAX_DATA_SIZE_MB = 20;
/** The default of `captureResourceTiming` in the browser (#831, owner decision 2026-12-26): ON, `false` opts out. One constant per launch package (the WebView's is OFF: native opts in). */
export const RESOURCE_TIMING_DEFAULT = true;
const DEFAULT_DURABLE_MAX_DATA_SIZE_MB = 30;

// Browser launch-option definitions = the shared cross-runtime set plus the browser's own maxDataSize
// (20 MB default, 30 MB with the IndexedDB store, vs node's 50 — its canonical identifier lives in @bugsee/protocol for wire parity).
/** Canonical identifier of the (browser-local) `replay` switch: no cross-SDK identity, so it lives here. */
/** How long persistence must hold before the replay recorder restarts for a fresh snapshot (see the disk-pressure hook). */
const REPLAY_CHECKOUT_QUIET_MS = 5000;
/** Longest replay checkout cadence (rrweb default) and the shortest we derive from a short window. */
const REPLAY_CHECKOUT_MAX_MS = 60_000;
const REPLAY_CHECKOUT_MIN_MS = 5000;
/**
 * The longest a report waits for the lazy replay chunk (a cold ESM load fetches it over the network). Past it the report ships
 * without a replay: a slow or failing chunk must not hold an incident back.
 */
const REPLAY_CHUNK_WAIT_MAX_MS = 3000;
/**
 * The longest a held report waits, once the recorder exists, for its opening snapshot. The snapshot is sliced: the fork caps
 * the sliced pass at 2 s (`sliceSnapshot.maxDurationMs`) and finishes it in one go after that. A wait armed while the chunk was
 * loading is re-armed with this bound when the recorder is created, so a slow chunk and a slow snapshot do not share 3 s.
 */
const REPLAY_SNAPSHOT_WAIT_MAX_MS = 3000;
const REPLAY_OPTION_KEY = 'com.bugsee.option.replay.enabled';
/** Canonical identifier of the (browser-local) `persist` switch: no cross-SDK identity, so it lives here. */
const PERSIST_OPTION_KEY = 'com.bugsee.option.browser.persist';
/**
 * Canonical identifier of the (browser-local) `captureUserIdle` switch (no cross-SDK identity). Exported so the
 * WebView launch, which shares the producers, declares the very same option.
 */
export const CAPTURE_USER_IDLE_OPTION_KEY = 'com.bugsee.option.browser.capture-user-idle';

/**
 * Canonical identifier of the (browser-local) `captureUrl` switch (no cross-SDK identity). Exported so the WebView
 * launch, which shares the producers, declares the very same option.
 */
export const CAPTURE_URL_OPTION_KEY = 'com.bugsee.option.browser.capture-url';

/** Canonical identifiers of the (browser-local) `capturePermissions` / `captureGpu` switches: no cross-SDK identity. */
const CAPTURE_PERMISSIONS_OPTION_KEY = 'com.bugsee.option.browser.capture-permissions';
const CAPTURE_GPU_OPTION_KEY = 'com.bugsee.option.browser.capture-gpu';
const CAPTURE_MEDIA_HEALTH_OPTION_KEY = 'com.bugsee.option.browser.capture-media-health';
const CAPTURE_WEBRTC_OPTION_KEY = 'com.bugsee.option.browser.capture-webrtc';
const CAPTURE_COOKIE_CHANGES_OPTION_KEY = 'com.bugsee.option.browser.capture-cookie-changes';
/** Canonical identifier of the (browser-local) `captureCpuPressure` switch (no cross-SDK identity). */
const CAPTURE_CPU_PRESSURE_OPTION_KEY = 'com.bugsee.option.browser.capture-cpu-pressure';
/** How long launch waits for UA-CH, so the very first report and the session carry the real OS and browser versions. */
const UA_CH_LAUNCH_WAIT_MS = 500;

/** Whether the page exposes an IndexedDB object; a throwing getter (sandboxed frames) counts as absent. */
const indexedDbPresent = (): boolean => {
  try {
    return (globalThis as { indexedDB?: unknown }).indexedDB != null;
  } catch {
    return false;
  }
};

/**
 * Whether the page exposes Web Locks (`navigator.locks`, a secure-context API); a throwing getter counts as
 * absent. Without it a previous launch's durable data is never recovered or swept (liveness cannot tell a
 * dead sibling from a live one), so the unattended persist default requires it.
 */
const navigatorLocksPresent = (): boolean => {
  try {
    return (globalThis as { navigator?: { locks?: unknown } }).navigator?.locks != null;
  } catch {
    return false;
  }
};

const BROWSER_OPTION_DEFINITIONS: readonly OptionDefinition[] = [
  ...COMMON_OPTION_DEFINITIONS,
  { friendly: 'maxDataSize', key: BugseeOption.MaxDataSize, default: DEFAULT_MAX_DATA_SIZE_MB },
  // Input capture is browser/DOM-only (Node has no user input), so its gate lives here, not in COMMON.
  {
    friendly: 'captureInteractions',
    key: BugseeOption.CaptureInteractions,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  // View hierarchy is browser/DOM-only too.
  {
    friendly: 'captureViewHierarchy',
    key: BugseeOption.CaptureViewHierarchy,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  // A page that must load already blacked out (see BugseeLaunchOptions.startInBlackout).
  {
    friendly: 'startInBlackout',
    key: BugseeOption.CaptureStartInBlackout,
    default: false,
    // Safe side is ON: an invalid value (`'true'`, `1`, `null`) means DARK, never "not dark".
    ...FAIL_ON_BOOLEAN_OPTION,
  },
  // Environment hints that read as sensitive (private-browsing detection): the browser launch default is true, so
  // `false` disables. An invalid value is OFF and reported (never read as consent to detect).
  {
    friendly: 'captureEnvironmentHints',
    key: BugseeOption.CaptureEnvironmentHints,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  // Session replay: on by default, `false` opts out, an object customises it. It COLLECTS data, so an invalid
  // scalar (`0`, `null`, `''`, `'false'`, ...) is OFF and reported; it must never throw.
  // Masking is fail-closed regardless.
  {
    friendly: 'replay',
    key: REPLAY_OPTION_KEY,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OR_BAG_OPTION,
  },
  // Free-space TELEMETRY (opt-in, iOS `monitorDiskSpace`): the `capture` trace's disk states. The store protection is not
  // behind it (`diskProtection`, on by default). Only boolean `true` enables it.
  {
    friendly: 'captureDiskSpace',
    key: BugseeOption.CaptureDiskSpace,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // The store protection: ON by default (iOS runs it always), only boolean `false` opts out; invalid stays ON.
  {
    friendly: 'diskProtection',
    key: BugseeOption.CaptureDiskProtection,
    default: true,
    ...FAIL_ON_BOOLEAN_OPTION,
  },
  // Persistence collects data at rest, so only boolean `true`/`false` count: anything else is OFF and reported
  // (the launch substitutes the IndexedDB default only when the option is absent).
  { friendly: 'persist', key: PERSIST_OPTION_KEY, default: false, ...FAIL_CLOSED_BOOLEAN_OPTION },
  // The report dialog (`showReportDialog`) is browser/DOM-only. Defaults are the mobile SDKs': nothing
  // required, labels and the severity picker hidden, new bugs start at `high`.
  {
    friendly: 'reportSummaryRequired',
    key: BugseeOption.ReportingUiSummaryRequired,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'reportDescriptionRequired',
    key: BugseeOption.ReportingUiDescriptionRequired,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'reportEmailRequired',
    key: BugseeOption.ReportingUiEmailRequired,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'reportLabelsEnabled',
    key: BugseeOption.ReportingUiLabelsEnabled,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'reportLabelsRequired',
    key: BugseeOption.ReportingUiLabelsRequired,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'reportPrioritySelectorEnabled',
    key: BugseeOption.ReportingUiPrioritySelectorEnabled,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // iOS persists the user identifier across launches; the browser does too (localStorage, per app token).
  // Browser-only: server tiers keep it in memory. Opt out when the identifier is PII not to be stored.
  {
    friendly: 'persistUserIdentifier',
    key: BugseeOption.PersistUserIdentifier,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // `user_idle_state` is behavioural data (active / idle / screen locked), so it is OPT-IN: only boolean `true`
  // enables it, anything else stays OFF (and an invalid value is reported).
  {
    friendly: 'captureUserIdle',
    key: CAPTURE_USER_IDLE_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // The `url` trace records the page's own (sanitized) address and is ON by default (spec traces.md `url`): an invalid
  // value turns it OFF and is reported (fail closed), like every default-on capture switch.
  {
    friendly: 'captureUrl',
    key: CAPTURE_URL_OPTION_KEY,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  // Permission grants are user state and a WebGPU adapter request can start the GPU process, so both are OPT-IN: only
  // boolean `true` enables them, anything else stays OFF (and an invalid value is reported).
  {
    friendly: 'capturePermissions',
    key: CAPTURE_PERMISSIONS_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'captureGpu',
    key: CAPTURE_GPU_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // Cookie NAMES can reveal the vendor stack, so the `cookie.change` breadcrumbs are OPT-IN (only boolean `true` enables).
  {
    friendly: 'captureCookieChanges',
    key: CAPTURE_COOKIE_CHANGES_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // `media.*` breadcrumbs (stalls, MediaError, dropped frames) are OPT-IN (only boolean `true` enables).
  {
    friendly: 'captureMediaHealth',
    key: CAPTURE_MEDIA_HEALTH_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // WebRTC connection health wraps the page's `RTCPeerConnection`, so it is OPT-IN (only boolean `true` enables it).
  {
    friendly: 'captureWebRtc',
    key: CAPTURE_WEBRTC_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // `cpu_pressure` (Compute Pressure API) is OPT-IN: only boolean `true` enables it, anything else stays OFF (reported).
  {
    friendly: 'captureCpuPressure',
    key: CAPTURE_CPU_PRESSURE_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
];

/** Session-replay options (a structural subset of `@bugsee/replay`'s options — no runtime dep here; replay
 *  is lazy-loaded). All masking defaults are fail-closed. */
export interface ReplayLaunchOptions {
  /** Mask every text node. Default true. */
  maskAllText?: boolean;
  /** Mask every input value. Default true. */
  maskAllInputs?: boolean;
  /** Block all media/iframes. Default true. */
  blockAllMedia?: boolean;
  /** Block all `<canvas>` — record only canvases opted in via `.bugsee-show`/`[data-bugsee-show]`. Default
   *  false (the opt-in `canvas` add-on is the primary gate; this is the extra-strict per-canvas mode). */
  blockAllCanvas?: boolean;
  /** Additional CSS selector whose text to mask. */
  maskTextSelector?: string;
  /** Additional CSS selector to block. */
  blockSelector?: string;
  /** Additional CSS selector whose input events to ignore. */
  ignoreSelector?: string;
  /** Full-snapshot cadence (ms) — bounds the retained window. Default 60000. */
  checkoutEveryNms?: number;
  /**
   * Opt-in canvas recording (rrweb `<canvas>` capture). `true` or an options object enables it;
   * `@bugsee/replay-canvas` is lazy-`import()`ed only then, so a no-canvas replay never loads it. Off by
   * default. A structural subset of `@bugsee/replay-canvas`'s `CanvasReplayOptions` (no static dep here).
   */
  canvas?:
    | boolean
    | {
        fps?: number | 'all';
        quality?: number;
        imageType?: 'image/webp' | 'image/jpeg';
        /**
         * Trusted Types. On a page that enforces `require-trusted-types-for 'script'`, the snapshot canvas worker's `blob:`
         * URL must be a `TrustedScriptURL`. The recorder creates ONE private policy, `bugsee-rrweb`, for that (it only ever
         * passes its own worker URL; no default policy is installed), which works unless the page's `trusted-types` CSP
         * allowlist refuses the name: add `bugsee-rrweb` to the allowlist, or pass your own policy here (anything with
         * `createScriptURL(url)`, e.g. one from `trustedTypes.createPolicy`, or a `(url) => TrustedScriptURL` function).
         * If neither works, snapshot canvas stays OFF for the page (one `onError` notice) and the DOM replay is unaffected.
         * `fps: 'all'` builds no worker and needs none of this.
         */
        trustedTypesPolicy?: { createScriptURL(url: string): unknown } | ((url: string) => unknown);
      };
  /**
   * OPT-IN (default off, #482): gzip the replay on a dedicated worker when a report is built, instead of on the main thread (Chromium
   * compresses on the calling thread: about 60-70 ms per 8.5 MB event, of which about 10 ms stay). The main thread still serializes the
   * already-masked events and only posts the text. The worker code is a lazy chunk (in the ESM build), loaded only when this is on.
   *
   * It never costs a report: where the page refuses the worker (a CSP `worker-src` without `blob:`, Trusted Types), or the worker fails,
   * crashes, or does not answer within `timeoutMs` (default 10000), you get ONE `onError` and the report is gzipped on the main thread as
   * without the option. `workerUrl` serves the worker from a file you host, for a CSP that allows same-origin workers only: write the string
   * `GZIP_WORKER_SOURCE` (from `@bugsee/replay/gzip-worker-source`) to a `.js` file served from your origin and pass its URL (build it from the SAME `@bugsee/replay` version the SDK runs: pin it in your own dependencies).
   *
   * Costs: the deadline starts when the report asks for the result and does not scale with the report's size (raise `timeoutMs` for very
   * large windows on slow devices; one timeout stops the worker for the rest of the session). Until the worker answers, the posted text is
   * kept in memory next to the worker's own copy (bounded by the report's data size cap), which a memory-tight page should weigh.
   *
   * Trusted Types (`require-trusted-types-for 'script'`): the worker's URL goes through `trustedTypesPolicy`, else
   * `replay.canvas.trustedTypesPolicy` (one application policy for both of the SDK's workers), else the SDK's private `bugsee-worker`
   * policy (add that name to your `trusted-types` allowlist; no `default` policy is ever created), else as a plain string.
   */
  compressionWorker?:
    | boolean
    | {
        workerUrl?: string;
        timeoutMs?: number;
        trustedTypesPolicy?: { createScriptURL(url: string): unknown } | ((url: string) => unknown);
      };
}

export interface BugseeLaunchOptions {
  /** API origin (no trailing slash). Default https://api.bugsee.com. */
  endpoint?: string;
  /** SDK version reported in the environment. Default the package version. */
  sdkVersion?: string;
  /** app.package_id. */
  appId?: string;
  /** app.version. */
  appVersion?: string;
  /** app.build. */
  appBuild?: string;

  /** Capture console output as logs. Default true. */
  captureLogs?: boolean;
  /** Minimum level of a log record to capture: `error | warning | info | debug | verbose`. Default `verbose`. */
  captureLogsLevel?: 'error' | 'warning' | 'info' | 'debug' | 'verbose' | 1 | 2 | 3 | 4 | 5;
  /**
   * Capture breadcrumbs (`addBreadcrumb` and the automatic UI-interaction ones). Default true. Mobile SDKs
   * default this to false; on the web UI breadcrumbs are a core signal, so JS keeps them on.
   */
  captureBreadcrumbs?: boolean;
  /** Capture network (fetch/xhr/ws/sse/webtransport). Default true. */
  captureNetwork?: boolean;
  /**
   * Capture sub-resource rows (scripts, stylesheets, images, fonts, frames the page loads by itself) from Resource Timing: a leaf switch UNDER `captureNetwork`
   * (#831). The rows carry `mechanism: 'resource'` and no headers or bodies; a status only when the engine exposes one. A `fetch`/XHR/beacon the SDK
   * intercepts never appears twice. Default `true` (owner decision 2026-12-26; `false` opts out; a non-boolean fails closed, i.e. off, and is reported). Bounded: a token bucket, 5,000 rows per session and about 3% of `maxDataSize`.
   */
  captureResourceTiming?: boolean;
  /** Capture request/response bodies (bounded read). Default true. */
  captureNetworkBodies?: boolean;
  /**
   * Apply the built-in network PII sanitizer (URL, headers, bodies, error text). Default true. A
   * `setNetworkEventFilter` filter REPLACES it; compose with `getDefaultNetworkSanitizer()`.
   */
  captureNetworkDefaultSanitizer?: boolean;
  /** Max captured request/response body size in bytes. Default 20480. */
  maxNetworkBodySize?: number;
  /** Capture a body even when its Content-Type is missing/blank. Default false. */
  captureNetworkBodyWithoutType?: boolean;
  /** Capture periodic system traces (performance.memory). Default true. */
  captureSystemTraces?: boolean;
  /** Capture system events (process_started + pagehide). Default true. */
  captureSystemEvents?: boolean;
  /**
   * Capture user interactions. Device presses (pointer/key) become entries on the SDK-captured `input`
   * stream; state changes (change/submit/focus) become `ui.*` breadcrumbs. Never `events.user`, which is
   * reserved for application-supplied `client.event()` data. Default true.
   */
  captureInteractions?: boolean;
  /** Capture a DOM view hierarchy (→ viewtree) at report time. Default true. */
  captureViewHierarchy?: boolean;
  /**
   * Attach a rolling sampled CPU profile (`profile.json`, the format node uses) to incident bundles, from the JS Self-Profiling API.
   * Chromium only, and the page must be served with the response header `Document-Policy: js-profiling`; without either, one
   * error is reported to `onError` and profiling stays off. Default false (it costs CPU while sampling).
   */
  profiling?: boolean;
  /** CPU profiler sampling interval in microseconds. Default 10000 (10 ms). Chromium may raise it to its own minimum. */
  profilingSamplingIntervalMicros?: number;
  /**
   * Launch with a blackout ALREADY in force: visual and interaction capture (replay, input, wheel, UI
   * breadcrumbs, the view hierarchy) stays suppressed from the first instant until you call
   * `endBlackout()`. Use it when the page shows sensitive content from its first frame, so there is no
   * moment to call `startBlackout()` before capture could begin. Logs, network, traces and events carry on
   * (see `startBlackout()` for exactly what a blackout covers). Default false.
   */
  startInBlackout?: boolean;
  /**
   * INTERNAL (the Electron renderer): launch dark like `startInBlackout`, but as a SILENT hold the owner
   * releases with `getService(BlackoutToken).end({ silent: true })` — no lifecycle event for the hold
   * itself. Not a Bugsee option and not reported in `sdk.options`.
   */
  holdBlackout?: boolean;
  /** Report dialog: the summary must be filled in before Send. Default false (as on mobile). */
  reportSummaryRequired?: boolean;
  /** Report dialog: the description must be filled in. Default false. */
  reportDescriptionRequired?: boolean;
  /** Report dialog: the reporter email must be filled in. Default false. */
  reportEmailRequired?: boolean;
  /** Report dialog: show the labels field. Default false. */
  reportLabelsEnabled?: boolean;
  /** Report dialog: at least one label is required (only with `reportLabelsEnabled`). Default false. */
  reportLabelsRequired?: boolean;
  /** Report dialog: show the severity picker. Default false. */
  reportPrioritySelectorEnabled?: boolean;
  /** Severity a dialog report starts with: `low | medium | high | critical | blocker`. Default `high`. */
  reportDefaultBugPriority?: SeverityName;
  /**
   * Persist the user identifier (`setUserIdentifier`) in `localStorage` — one entry per app token — and
   * restore it on the next page load, before any report (iOS persists it across app launches).
   * **Opt-in, default false:** the identifier is often an email, i.e. PII, and a browser may be shared —
   * whoever opens the page next would be reported as the previous user. Enable it only for an app whose
   * users sign in on their own device, and call `clearUserIdentifier()` on logout. While off, nothing is
   * written, a value left by an earlier opted-in launch is removed at launch, and `clearUserIdentifier()`
   * always removes it. Storage failures never break the SDK; they go to `onError`.
   *
   * "Nothing is written" is about THIS identifier store only, whatever this option says: a report's email (the
   * identifier at the time of the report) is part of the report, and so of every copy kept until it is uploaded.
   * That is a pending incident marker (the crash-recovery record in IndexedDB, and, from the moment the report is
   * taken until IndexedDB commits the marker, its copy in the `localStorage` marker journal, so a report taken
   * just before the page leaves is not lost) and a report already assembled into the upload queue. Each keeps the
   * email it was created with until it is uploaded or expires, and `clearUserIdentifier()` does not rewrite them: the
   * clear applies to reports created afterwards. A journal entry is expired 7 days after it was written by the SDK
   * of the same app token, at its next launch or write on this origin; localStorage cannot expire anything on its
   * own, so an origin the app never runs on again keeps the entry until the browser clears the site's data.
   */
  persistUserIdentifier?: boolean;
  /**
   * Observe environment hints that read as sensitive. Today: the private-browsing HEURISTIC (a storage-quota probe)
   * behind a `private_mode_detected` system event, emitted only for a `yes` answer and never as a certainty
   * (constrained storage can false-positive).
   * Default in the browser launch: `true` (the protocol layer defines the option key and its boolean type, not a
   * default); pass `false` to turn it off. A non-boolean value is treated as off and reported. Language and time-zone changes (`language_changed`, `timezone_changed`) are always observed. Hint states are not read at all;
   * permission states only with `capturePermissions`.
   */
  captureEnvironmentHints?: boolean;
  /**
   * Add a snapshot of the page's permission grants (`geolocation`, `notifications`, `camera`, `microphone`, clipboard, …) to
   * the environment as `app.permissions`. Read-only (the Permissions API reports a state and never prompts). It is a LAUNCH-TIME snapshot, taken once at idle: a grant or revocation made later is not reflected, so read it as "what the page could do when it started". Default FALSE: a
   * grant is user state, and it explains denied-permission failures only for the apps that care. Only boolean `true` enables it.
   */
  capturePermissions?: boolean;
  /**
   * Add the GPU vendor, renderer and architecture (WebGPU adapter info) to the environment as `hardware.gpu`. Default FALSE:
   * requesting an adapter can start the browser's GPU process. Deferred to idle time when on. Only boolean `true` enables it.
   */
  captureGpu?: boolean;
  /**
   * Record a `cookie.change` breadcrumb when a cookie is set, changed or deleted (the Cookie Store API's `change` event:
   * Chromium 87+, Firefox 140+, Safari 18.4+; absent elsewhere, then nothing happens). NAMES, and scope (`domain`/`path`) and
   * session-ness where the engine reports them (Chromium; Firefox/WebKit give neither), only: a cookie VALUE is never read, a name the key denylist flags is `<redacted>`, and
   * the SDK's own cookie is skipped. Capped per event and per 10 s. Default FALSE: names can reveal the vendor stack. Only
   * boolean `true` enables it. Needs `captureBreadcrumbs`.
   */
  captureCookieChanges?: boolean;
  /**
   * Observe the page's WebRTC connections (wraps the `RTCPeerConnection` constructor; only connections built through it
   * after launch are seen, not ones made from a constructor reference or subclass saved earlier):
   * `webrtc.connection` / `webrtc.ice` breadcrumbs on state changes, a `webrtc.ice_error` breadcrumb per `icecandidateerror`
   * (`errorCode`, `errorText` scrubbed of IP addresses, the ICE server as `scheme:host[:port]`, never an IP address), and the
   * `webrtc_rtt_ms`, `webrtc_packet_loss_pct`, `webrtc_jitter_ms` and `webrtc_outgoing_bitrate_bps` traces from `getStats()`
   * every 5 s. ICE candidates, addresses and SDP are never read. Default FALSE. Only boolean `true` enables it. Breadcrumbs
   * need `captureBreadcrumbs`, traces need `captureSystemTraces` (and are ignored with a `systemMetricsSampler`).
   */
  captureWebRtc?: boolean;
  /**
   * Record media playback health as breadcrumbs: `media.stall` (`waiting` / `stalled` on a `<video>` / `<audio>`), `media.error`
   * (with the element's `MediaError` code) and `media.dropped-frames` (a burst of dropped frames, from
   * `getVideoPlaybackQuality()` sampled every 5 s per PLAYING video only). The element is described by tag / id / class, never its
   * content; an element under `[data-bugsee-hidden]`, replay's block / mask markers or a sensitive field is skipped (a custom replay selector is not consulted), the source URL is sanitized and goes through the network veto (`captureNetwork: false` / `setNetworkEventFilter` hide it), and
   * volume is capped. No `mediaCapabilities` results: those exist only for queries the app made. Default FALSE. Only boolean
   * `true` enables it. Needs `captureBreadcrumbs`.
   */
  captureMediaHealth?: boolean;
  /**
   * Record the `cpu_pressure` system trace (`nominal` / `fair` / `serious` / `critical`) from the Compute Pressure API
   * (Chromium 125+ desktop, secure contexts; no permission and no prompt). Default FALSE. The state folds CPU load with
   * thermal throttling, so it is its own trace and never `thermal_state`. Only boolean `true` enables it; any other
   * value stays off and is reported. Needs `captureSystemTraces`; ignored when a `systemMetricsSampler` is supplied.
   */
  captureCpuPressure?: boolean;
  /**
   * Record the `user_idle_state` system trace (`active` / `idle` / `locked`, from the Idle Detection API). Default
   * FALSE: it is behavioural data, and a page's own `idle-detection` grant is not consent to upload it. Even when
   * true the trace exists only if the page's permission is ALREADY `granted`: the SDK never prompts for it.
   * Only boolean `true` enables it; any other value stays off and is reported. Needs `captureSystemTraces`.
   */
  captureUserIdle?: boolean;
  /**
   * Record the `url` system trace: the page's own address, SANITIZED (userinfo password, sensitive query/fragment/matrix
   * values, secret shapes, URLs nested in a query value; `data:`/`javascript:` bodies, `blob:` paths and `file:`
   * directories are dropped), as a held step curve written at start and on every navigation. Default true. Only boolean
   * `false` turns it off; any other non-boolean value turns it off too and is reported. Needs `captureSystemTraces`.
   * Independent of the performance extension.
   */
  captureUrl?: boolean;
  /**
   * The application's own sanitizer for the `url` trace. Runs AFTER the default sanitizer and receives its
   * (already sanitized) result; the string it returns is written as given, so it is the application's job not to
   * reintroduce what the default removed. Return `null` to write nothing for that URL. It is not a network filter
   * and does not touch breadcrumbs or transaction names. A throw, or a non-string non-null result, is reported through
   * `onError` and writes nothing (fails closed); a non-function value is ignored and reported. Kept by `relaunch()`.
   */
  urlSanitizer?: (url: string) => string | null;
  /**
   * Disk-space TELEMETRY: with replay on, the `capture` trace also states `low_disk_space` / `no_disk_space`. Opt-in,
   * default FALSE; only boolean `true` enables it. It needs the protection below (a durable store) and is reported once
   * through `onError` when there is none.
   */
  captureDiskSpace?: boolean;
  /**
   * Protect the capture store from a full quota (iOS runs this always). The SDK watches `navigator.storage.estimate()`
   * headroom (`quota - usage`; an estimate, not device free space; Chromium reports a flat generous one) every 5 minutes
   * and every 30 s under 500 MiB. Under 50 MiB the IndexedDB store stops persisting replay, log and network data, under
   * 10 MiB it persists nothing, a state is left only 10 MiB above its threshold, and a `QuotaExceededError` write failure
   * moves to out-of-space until a write succeeds again. The in-memory window is kept either way, so a live report is
   * complete. Only where a durable store exists (`persist`). Default TRUE; only boolean `false` opts out.
   */
  diskProtection?: boolean;
  /**
   * Detect window errors + unhandled rejections, and (with `persist`, Web Locks and `localStorage`) a page session that ended abnormally
   * (a tab crash, an out-of-memory kill), reported as a probable `AppExit::Unknown` crash by the next launch. That report is
   * rebuilt after the page is gone, so it does NOT pass `before` / `ignore`: an app that must send nothing without consent sets
   * this to `false` (or `recover: false`). Default true.
   */
  detectCrashes?: boolean;
  /**
   * Record where an asynchronous platform call was made (`video.play()`, `navigator.clipboard.*`, `getUserMedia`, ...), so that a
   * rejection that carries no stack (a `NotSupportedError` from `play()` has none) is reported WITH its call site and the element it
   * was made on. Wraps the promise-returning methods of the page window (about 100, a few more after the first stackless rejection)
   * and restores them on `stop()`. Only boolean `false` opts out. Default true.
   */
  captureAsyncOrigins?: boolean;
  /**
   * Record where a promise was rejected with a value that is NOT an Error (`Promise.reject('Object Not Found')`, `reject('x')` in a
   * `new Promise` executor), so the report names the call site instead of just the string. Wraps the page's global `Promise` (its
   * constructor, `reject` and `withResolvers`; an Error that has its own stack is never recorded) and restores it on `stop()`. It stays
   * out when another library already replaced `Promise` (zone.js, core-js, Bluebird). Side effect: `new Promise(f).constructor === Promise` is false while the hook is on (the global is a constructor proxy; async functions and `await` are untouched). Only boolean `false` opts out. Default true.
   */
  captureRejectionOrigins?: boolean;
  /** Report HTTP SERVER errors (500-599) as `error` reports, once per session per (method, templated URL, status); 4xx, transport failures and aborts are not reported (mobile parity). Default false. */
  detectHttpErrors?: boolean;
  /**
   * Also file an `error` report when a client-side navigation FAILS (Navigation API `navigateerror`, a rejected `intercept()` handler;
   * an `AbortError` is a superseded navigation and never reported). An app that also awaits `navigation.navigate(...).finished` without catching it files the `unhandledrejection` report too: two reports. Once per session per (error class, templated destination), at most 10 per minute.
   * Default false: the failure stays a `navigation.error` breadcrumb. Only boolean `true` enables it.
   */
  detectNavigationErrors?: boolean;
  /**
   * Also file an `error` report when a resource fails to load (`<img>`, `<script>`, `<link>`, media, web font). Once per session per (kind,
   * templated URL), at most 10 per minute; a URL the `setNetworkEventFilter` filter drops is not reported (failures from before `launch()` returned are reported before a filter can be set). Default false: the failure
   * stays a network entry. A resource a CSP blocks also fires `detectCspViolations`: with both on it files two reports. Only boolean `true` enables it.
   */
  detectResourceErrors?: boolean;
  /**
   * Also file an `error` report when the page's Content Security Policy BLOCKS something (`disposition: enforce`; a report-only policy blocked
   * nothing). The violation `sample` is never read. Once per session per violation, at most 10 per minute. Default false: it stays a
   * `csp.violation` breadcrumb. Only boolean `true` enables it.
   */
  detectCspViolations?: boolean;
  /**
   * Also file an `error` report for a browser deprecation or intervention report (`ReportingObserver`; deprecations at `low`, interventions
   * at `medium`). Once per session per report, at most 10 per minute. Default false: it stays a `browser.*` breadcrumb. Only boolean `true` enables it.
   */
  detectBrowserReports?: boolean;
  /**
   * Also file an `error` report when a WebGL or 2D canvas context is LOST (`webglcontextlost` / `contextlost`), at once and not after
   * a wait for a restore (a WebGL context is restored only if the page cancelled the loss event, so for a page that did not the loss is
   * permanent; a 2D context is restored by default, so its report is `low` severity, WebGL's `medium`). Once per session per (api, canvas label), at most 10 per minute (canvases that share a label, such as all masked ones or several bare `canvas` elements, are one report). At most 50 losses per launch are seen at all (the source's cap). Not seen: an OffscreenCanvas, a canvas outside the document, in a shadow root or in an iframe. A restore files nothing. Default false: a loss stays
   * a `graphics_context_lost` system event. Only boolean `true` enables it.
   */
  detectGraphicsContextLoss?: boolean;
  /** Severity a crash report starts with. Default `blocker`. */
  reportDefaultCrashPriority?: SeverityName;
  /** Severity an error report starts with. Default `high`. */
  reportDefaultErrorPriority?: SeverityName;
  /**
   * `notify()` batching window in ms: after the first notification, wait this long so more can join its
   * request. Default 0 (send as soon as the current tick ends); `urgent` notifications skip the wait.
   */
  notifyFlushDelay?: number;
  /**
   * Drop crash and error reports (handled or not) whose message matches: a string matches as a SUBSTRING, a RegExp as a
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
   * at the 1st, 10th, 100th... drop, never silently. An explicit `logException` is never dropped, nor is anything on a page that is
   * itself an extension, nor an application that IS an extension (the SDK running from a `chrome-extension://` script). Limitation: only the frames the engine captured are judged (V8 keeps 10 by default), so an application error buried under more than that many extension frames can look extension-only. Safari hides extension URLs from page stacks, so this rule does not catch Safari extensions. Set `false` to report them. Default `true`.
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
  /**
   * Session replay (rrweb). **On by default** — parity with the iOS/Android SDKs, which record by default.
   * An options object customises it; `false` opts out entirely. Masking is FAIL-CLOSED (mask all
   * text/inputs, block all media) whether or not the option is given.
   *
   * `@bugsee/replay` is lazy-`import()`ed, so it is a separate chunk that is fetched only when replay runs,
   * and `replay: false` therefore keeps the errors-only bundle genuinely free of it.
   *
   * An INVALID value (anything but a boolean or a plain options object: `0`, `null`, `''`, `'false'`, an array) is
   * treated as OFF and reported through `onError`: replay captures page content, so it never stays on by accident.
   *
   * Replay also requires a DOM. In a DOM-less host — an SSR / pre-render pass of any of the five
   * meta-framework adapters — the chunk is not fetched and nothing is recorded, whatever this option
   * says, silently. See the gate in `launchCore` for why the skip does not report through `onError`.
   */
  replay?: boolean | ReplayLaunchOptions;

  /** Rolling recording window in seconds. Default 60. */
  maxRecordingTime?: number;
  /** Max captured data kept in the rolling buffer, in megabytes. Default 20 (30 when the IndexedDB capture store holds it). */
  maxDataSize?: number;
  /**
   * Keep the rolling capture window and the report queue in IndexedDB, so the recent past survives a
   * reload or a browser restart and a report interrupted mid-upload is re-uploaded on the next launch.
   * On by default wherever the page has BOTH IndexedDB and Web Locks (`navigator.locks`, or an injected
   * `locks`): without locks a previous launch's data is never recovered or cleaned up, so the default stays
   * in memory and nothing survives a reload. `true` persists anyway (best effort, no cross-tab recovery);
   * `false` keeps everything in memory. An explicit `bundleStore` or `captureStore` overrides the matching part.
   */
  persist?: boolean;
  /**
   * Re-upload any bundle left behind by a prior reload/crash on the next launch. Requires a persistent
   * bundle store (`persist` or an injected `bundleStore`); a no-op without one. Default true.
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

  // Injectable seams (advanced / tests) — defaults target the real browser runtime.
  /** HTTP primitive. Default the browser fetch transport. */
  transport?: HttpTransport;
  /**
   * The window the SDK is bound to: event target for detection + system events, AND the source of the traces'
   * `navigator` / `performance` / `screen` / `requestAnimationFrame` (an absent one omits its trace; nothing falls
   * back to the host globals). Default the global `window`.
   */
  window?: WindowEvents;
  /** DOM document for input capture (clicks/keys/…) + the report-time viewtree. Default `window.document`. */
  document?: Document;
  /**
   * Host composition seam (set by `@bugsee/electron`'s renderer launch and the WebView launch): system trace names the HOST
   * of this page already writes, which this launch must not write too (one writer per name per session; spec
   * platforms/javascript.md "Host-owned traces"). Every listed name is dropped from `traces.system` (the producers still
   * exist, so a host that hands a name back through its handshake gets it). Pass an array for a fixed list, or a live
   * `TraceSuppression` (from `@bugsee/capture`) when the host declares its names in a handshake after launch. A standalone
   * browser leaves it unset.
   */
  hostOwnedTraces?: readonly string[] | TraceSuppression;
  /**
   * For a host whose store lives elsewhere (the Electron renderer streams into main's): called once at launch with a function
   * that restarts the replay recorder for a fresh full snapshot (a no-op until the recorder exists, or when there is none).
   * The host decides WHEN (it paces its own restarts); a standalone browser needs none, its own store restarts the recorder.
   */
  onReplayRestart?: (restart: () => void) => void;
  /** Time source. Default the system clock (createClient's default). */
  clock?: Clock;
  /** Scheduler for the capture-store tick + system-traces sampling. Default global timers. */
  scheduler?: Scheduler;
  /** Capture store override. Default in-memory. */
  captureStore?: CaptureStore;
  /**
   * Replace the report path: every detected incident and explicit `logException` is routed here INSTEAD of
   * being assembled into a bundle and uploaded. Default: the built-in assemble + upload.
   *
   * Exists for hosts where this process is not the uploader. `@bugsee/electron` renderers stream their
   * capture UP to the main process, so a renderer that assembled locally would produce a bundle from a
   * streaming store that yields nothing, under its own session id, while the main session holding all the
   * capture recorded no incident.
   *
   * Symmetric with `captureStore` above — the same shape of seam, for the read side of the same problem.
   */
  triggerPipeline?: TriggerPipeline;
  /** System probe for the environment envelope. Default realBrowserProbe. */
  systemProbe?: BrowserProbe;
  /**
   * LEGACY polled system-traces override. It REPLACES the default heap/connection/orientation traces (as on
   * Node); battery stays a tracker-backed producer that (with `url`/`route`/`view`) owns its trace names; sampler rows under them are dropped. The defaults are producers, not a sampler.
   */
  systemMetricsSampler?: () => readonly TraceSample[];
  /** Durable bundle store override (crash recovery across reloads). Default none (until B5). */
  bundleStore?: BundleStore;
  /** Carrier host for the process-global interceptor singletons; injectable for tests. Default `globalThis`. */
  carrier?: object;
  /** Web Locks manager for multi-instance liveness. Default `navigator.locks` (degrades when absent). */
  locks?: LockManagerLike;
  /**
   * IDBFactory for the durable bundle queue; injectable for tests. Default: the SDK's own Storage Bucket (`bugsee`) where the browser has
   * `navigator.storageBuckets` (Chromium 122+), else `globalThis.indexedDB`. Given, it is used as is and no bucket is opened.
   */
  indexedDB?: IDBFactory;
  /** The Storage Bucket manager the durable stores open their bucket from. Default `navigator.storageBuckets`; `null` opts out. */
  storageBuckets?: StorageBucketManagerLike | null;
  /**
   * OPT-IN (default off): delete the legacy default-IndexedDB databases an SDK from before the Storage Bucket left, once they are
   * drained. Guarded (no older SDK tab alive, quiescence re-check, one cleanup at a time, a minimum age of `minAgeMs`, default 7 days),
   * and only where this launch keeps its data in the bucket. See docs/research/legacy-db-cleanup.md for the residual risk.
   */
  deleteDrainedLegacyDatabases?: boolean | { minAgeMs?: number };
  /** Injectable device-id storage seams (tests). Default real browser stores. */
  deviceIdEnv?: DeviceIdEnv;
}

/** The launched Bugsee client — the public browser SDK surface. */
export type Bugsee = BugseeClient & {
  /**
   * Show the built-in bug-report form over the page (the web counterpart of the mobile
   * `showReportDialog()`), and send what the user fills in as a `code_dialog` report.
   *
   * Resolves the upload result, or `null` when the user cancels, a dialog is already open, or the SDK is
   * not running. Never throws into the page.
   */
  showReportDialog(options?: ReportDialogOptions): Promise<UploadResult | null>;
};

/**
 * The internal wiring `launchCore` hands back alongside the client — the seam the `bugsee` umbrella uses
 * to wire on-by-default extensions (performance) WITHOUT `@bugsee/browser` depending on them. It exposes
 * only what is NOT already resolvable from the client's DI container (the clock/scheduler ARE — read via
 * `getService(ClockToken/SchedulerToken)`): the authenticated api + transport + base URL + environment
 * builder (to construct an extension's `send`), the network capture umbrella (its `.interceptor` is the
 * listenable source for http spans), and the app version/build + error sink. NOT a stable public API —
 * it is the composition-root's internal handoff.
 */
export interface LaunchInternals {
  /** API origin (no trailing slash) for extension endpoints, e.g. `${baseUrl}/v2/performance/...`. */
  baseUrl: string;
  /** The authenticated control-plane API (session/Bearer); reused so extensions share the session. */
  api: BugseeApi;
  /** The internal-tagged transport (carries X-Bugsee-Internal) the SDK uses for all its own requests. */
  transport: HttpTransport;
  /** Rebuilds the environment envelope on demand (an extension's `send` needs it for `ensureSession`). */
  getEnvironment: () => EnvironmentEnvelope;
  /** The network capture umbrella — `.interceptor` is the listenable source of ALL network events. */
  network: NetworkCapture;
  /** app.version, if provided. */
  appVersion: string | undefined;
  /** app.build, if provided. */
  appBuild: string | undefined;
  /** Persisted browser device id resolved once per page. */
  deviceId: string;
  /** The internal-error sink (defaults undefined → extensions use their own no-op). */
  onError: ((error: unknown) => void) | undefined;
  /**
   * Where the performance controller's active transaction lives. ALWAYS `undefined` here:
   * the browser keeps the process-wide single slot, which is correct for its one in-flight
   * navigation/interaction. Declared REQUIRED rather than optional so the choice is stated, not
   * defaulted — a platform that forgets the field fails to typecheck at `wireUmbrella` instead of
   * silently inheriting a slot that is wrong under concurrency. Typed `undefined` rather than
   * `ActiveSpanStore | undefined` so this package needs no `@bugsee/performance` import.
   */
  activeSpanStore: undefined;
}

/**
 * The result of `launchCore`: the public client plus the internal wiring. `internals` is `undefined` on
 * a repeat launch (a prior call already owns the process singleton, so there is nothing new to wire).
 */
export interface LaunchResult {
  client: Bugsee;
  internals: LaunchInternals | undefined;
}

// Wrap the transport so EVERY SDK request carries X-Bugsee-Internal — the network capture's default
// self-isolation skips it, so the SDK never records its own traffic.
const internalTagged = (transport: HttpTransport): HttpTransport =>
  withTransportHeaders(transport, { 'x-bugsee-internal': '1' });

function reportInvalidHostOwned(onError: ((error: unknown) => void) | undefined): void {
  reportGuarded(
    onError,
    new Error(
      'Bugsee: hostOwnedTraces must be an array of trace-name strings; anything else is ignored',
    ),
  );
}

/** Names the producers that run alongside a caller sampler (`sensors: false`) own: battery x4, route, view, url when built, and capture when replay is on. */
function producerOwnedNames(withUrl: boolean, withCapture: boolean): ReadonlySet<string> {
  return new Set<string>([
    TraceName.BATTERY,
    TraceName.CHARGING,
    TraceName.BATTERY_CHARGING_TIME_S,
    TraceName.BATTERY_DISCHARGING_TIME_S,
    TraceName.ROUTE,
    TraceName.VIEW,
    ...(withUrl ? [TraceName.URL] : []),
    ...(withCapture ? [TraceName.CAPTURE] : []),
  ]);
}

/** The injected window's document, read guarded (a revoked or throwing host object reads as none). */
function safeWindowDocument(win: object | undefined): Document | undefined {
  try {
    return (win as { document?: Document } | undefined)?.document;
  } catch {
    return undefined;
  }
}

// The public composition root's lifecycle shell: publishes Launching while the (async) composition is in
// flight, Launched once it has built a client, and falls back to Stopped if it throws. A repeat launch
// (a client already owns the slot) leaves the state alone.
export async function launchCore(
  appToken: string,
  rawOptions: BugseeLaunchOptions = {},
): Promise<LaunchResult> {
  // The application's onError, made safe ONCE: every part of the SDK it is handed to then calls a sink whose throw or rejection is
  // contained, never a raw one.
  // Read ONCE, guarded (round 20, the round-19 fix of the other launches): `null`, a revoked Proxy or a throwing getter is ignored (what
  // cannot be read is told to `onError`), never a rejection of the application's startup.
  const options = withGuardedOnError(readCallerOptions<BugseeLaunchOptions>('launch', rawOptions));
  // The browser's scheduler (#519) unless the application injected one: deferrable SDK work yields to the page's interactions.
  options.scheduler ??= createBackgroundScheduler(
    undefined,
    // The same document the page-hide flush and the rest of the launch watch.
    { document: options.document ?? safeWindowDocument(options.window) },
  );
  // A missing / empty / non-string token must not reject the host's startup: report once, return a disabled client.
  const disabled = createDisabledClientForMissingToken(appToken, options, {
    waitsForRelaunch: true,
  });
  if (disabled !== undefined) {
    return disabledResult(disabled);
  }
  const carrier = options.carrier;
  // Installed HERE, synchronously, before the first await (the wait below included): a page that throws straight
  // after an un-awaited `launch()` would otherwise raise an event nobody listens to yet, and when the launch this call
  // waits for fails, that launch drops what IT buffered. Released once the providers have taken it over (or the launch
  // ends any other way, a repeat call included).
  const early = options.detectCrashes === false ? undefined : startEarlyErrorBuffer(options);
  // Same reason for element load failures (#492), which the window `error` buffer cannot hold (they do not bubble).
  const earlyResources =
    options.captureNetwork === false && options.detectResourceErrors !== true
      ? undefined
      : startEarlyResourceBuffer(options);
  // The default transport is this launch's own (round 22), and it is built HERE, before the first await (round 23): its check of the
  // page having left is decided when it is built, from the realm's document, and a page that has begun to leave answers that document's
  // `defaultView === null` (the check is then off for good). Built after the wait below or the device id's IndexedDB open, a page that
  // left meanwhile was never refused. Its refusal of such a page's requests is told to the application's onError, never kept silent.
  const transport =
    options.transport ??
    createFetchTransport(
      undefined,
      options.onError !== undefined ? { onError: options.onError } : {},
    );
  // A launch is already being built (an un-awaited `launch()`, React StrictMode's double effect, an adapter plus the
  // app, a second SDK copy of this version on the page): wait for it rather than build a second client, which the
  // repeat check below would miss because the client is registered only at the END of the async build. Once it
  // settles the client is there (this call is then the ignored, warned repeat), or the launch failed and released the
  // slot (this call builds). A loop, so of several callers waiting on a failed launch only the first to resume builds.
  // Each pending launch is waited for once: one left on the carrier after it settled must not spin this loop forever
  // on microtasks (that would freeze the page).
  // A `relaunch()` in progress is waited for the same way (#326): its `stop()` frees the slot while the old client drains, and a plain
  // launch that claimed it then would build the client the relaunch is about to build, with the plain call's options. Behind it the
  // relaunch's own client is there, and this call is the warned repeat (Android: a launch during a relaunch's stop is refused).
  // The relaunch's OWN launch is never made to wait for itself ({@link getForeignCarrierRelaunchClaim}).
  // Own-ness is the CLAIM this call started under, captured now (while still synchronously inside the relaunch's launch call): after
  // an await below the call is no longer "inside" it, and it must still not wait for its own relaunch.
  const ownClaim = getCarrierOwnRelaunchClaim(carrier);
  const blocker = (): Promise<unknown> | undefined =>
    getCarrierPendingLaunch(carrier) ?? getForeignCarrierRelaunchClaim(carrier, ownClaim)?.done;
  let waited: Promise<unknown> | undefined;
  for (let pending = blocker(); pending !== undefined && pending !== waited; pending = blocker()) {
    waited = pending;
    await pending.then(noop, noop);
  }
  // The token guard stood aside for a relaunch in progress (#326); one that failed leaves no client to hand back, so a bad token is judged
  // again now (it must not build).
  if (getCarrierClient(carrier) === undefined) {
    const lateDisabled = createDisabledClientForMissingToken(appToken, options);
    if (lateDisabled !== undefined) {
      early?.release();
      earlyResources?.release();
      return disabledResult(lateDisabled);
    }
  }
  // From here to the claim of the slot below everything runs synchronously, so no other call can slip in between.
  const owned = getCarrierClient(carrier) === undefined;
  if (owned) {
    setCarrierStatus(BugseeStatus.Launching, carrier);
  }
  // The build is async, so `relaunch()` must be able to wait for it: until the client exists there is
  // nothing on the carrier to stop, and a relaunch that ran now would build a second client (or be handed
  // this one back with its own options dropped). Registered synchronously, cleared when it settles.
  const building = buildLaunch(appToken, options, transport, early, earlyResources);
  const inFlight = owned ? building.then(noop, noop) : undefined;
  if (inFlight !== undefined) {
    setCarrierPendingLaunch(inFlight, carrier);
  }
  try {
    const result = await building;
    if (result.internals !== undefined) {
      setCarrierLastLaunch(appToken, options, carrier);
      setCarrierStatus(BugseeStatus.Launched, carrier);
    }
    return result;
  } catch (error) {
    if (owned && getCarrierClient(carrier) === undefined) {
      setCarrierStatus(BugseeStatus.Stopped, carrier);
    }
    throw error;
  } finally {
    early?.release();
    earlyResources?.release();
    if (inFlight !== undefined && getCarrierPendingLaunch(carrier) === inFlight) {
      setCarrierPendingLaunch(undefined, carrier);
    }
  }
}

function startEarlyErrorBuffer(options: BugseeLaunchOptions): EarlyErrorBuffer {
  return bufferEarlyWindowErrors(
    options.window ?? (globalThis as { window?: Partial<WindowEvents> }).window,
  );
}

function startEarlyResourceBuffer(options: BugseeLaunchOptions): EarlyResourceBuffer {
  const win = options.window ?? (globalThis as { window?: Partial<ResourceErrorEnv> }).window;
  return bufferEarlyResourceErrors(
    win === undefined ? undefined : resourceEnvOf(win, options.onError),
  );
}

/** The window as the resource-error source/buffer see it: its events, its `performance` and `document.fonts` (both read guarded). */
function resourceEnvOf(
  win: object | undefined,
  onError: BugseeLaunchOptions['onError'],
): Partial<ResourceErrorEnv> {
  // Read through `hostRead`: touching a property of a hostile window (a throwing getter) must not fail the launch.
  const target = (win ?? {}) as Partial<ResourceErrorEnv>;
  const listens = hostRead(() => typeof target.addEventListener === 'function', onError) === true;
  return {
    ...(listens
      ? {
          addEventListener: (type, listener, capture) =>
            target.addEventListener?.(type, listener, capture),
          removeEventListener: (type, listener, capture) =>
            target.removeEventListener?.(type, listener, capture),
        }
      : {}),
    performance: hostRead(() => target.performance, onError),
    fonts: hostRead(
      () => (target as { document?: { fonts?: FontFaceSetLike } }).document?.fonts,
      onError,
    ),
  };
}

/**
 * The Resource Timing environment of the BOUND window (#849): its own `PerformanceObserver`, `performance` and timers. The host's
 * globals are never used for the observer or the clock: a source built from them would describe the host document while the
 * failed-resource source listens on the injected window, so failure claims could not match. A window without them gets no
 * sub-resource rows (the install helper checks support). Timers carry no document data, so a window without its own falls back to
 * the host's.
 *
 * Hostile windows (a throwing getter, a torn-down frame) cost only these rows: every window read is guarded through `hostRead`.
 * What `launch()` itself needs (the support check, the time origin) is read ONCE here, so the capture source never touches the
 * window's objects during launch; the lookups that happen later (clock, timers) are per call, like the default environment's (a
 * fake clock installed after launch still applies), and report a failing getter ONCE.
 * `performance` is passed in already read (the resource-error env reads it too: one read, one report).
 */
function resourceTimingEnvOf(
  win: object,
  performance: { now?: () => number; timeOrigin?: number } | undefined,
  onError: BugseeLaunchOptions['onError'],
): ResourceTimingEnv {
  type Timers = {
    setTimeout?: (callback: () => void, ms: number) => unknown;
    clearTimeout?: (handle: unknown) => void;
  };
  const target = win as { PerformanceObserver?: ResourceTimingEnv['PerformanceObserver'] } & Timers;
  const reported = new Set<string>();
  const readOnce = <T>(name: string, read: () => T): T | undefined =>
    hostRead(read, (error) => {
      if (reported.has(name)) return;
      reported.add(name);
      reportGuarded(onError, error);
    });
  const observer = hostRead(() => target.PerformanceObserver, onError);
  // Normalised inside ONE guarded read: only a real constructor whose `supportedEntryTypes` is an array listing 'resource' counts
  // (anything else, a number, a Proxy whose `includes` throws, null, is unsupported), so the install helper's unguarded support
  // check below can never throw on it.
  const resourceSupported =
    typeof observer === 'function' &&
    hostRead(() => {
      const types: unknown = observer.supportedEntryTypes;
      return ArrayIsArray(types) && types.includes('resource');
    }, onError) === true;
  // A constructor whose static `supportedEntryTypes` is that snapshot: neither the support check nor the source reads the
  // window's constructor again, so a getter that throws later cannot fail the launch.
  const Snapshot = resourceSupported
    ? (ObjectAssign(
        function SnapshotObserver(callback: never): object {
          return new (observer as unknown as new (cb: never) => object)(callback);
        },
        { supportedEntryTypes: ['resource'] },
      ) as unknown as ResourceTimingEnv['PerformanceObserver'])
    : undefined;
  const hasClock = hostRead(() => typeof performance?.now === 'function', onError) === true;
  return {
    PerformanceObserver: Snapshot,
    performance: hasClock
      ? {
          now: () => readOnce('performance.now', () => performance?.now?.call(performance)) ?? 0,
          // Only bridge rows (a native host's anchor) use the origin; this browser composition writes stored rows.
          timeOrigin: hostRead(() => performance?.timeOrigin, onError) ?? 0,
        }
      : undefined,
    now: () => Date.now(),
    setTimer: (callback, ms) => {
      const set = readOnce('setTimeout', () => target.setTimeout);
      return typeof set === 'function' ? set.call(win, callback, ms) : setTimeout(callback, ms);
    },
    clearTimer: (handle) => {
      const clear = readOnce('clearTimeout', () => target.clearTimeout);
      if (typeof clear === 'function') clear.call(win, handle);
      else clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
    },
  };
}

/** Add the window-bound `env` (built only when the source will exist) to the resolved Resource Timing install options; otherwise the source is off, so nothing falls back to the host's globals. */
function withResourceTimingEnv<
  T extends { captureResourceTiming?: boolean; resourceTiming?: object },
>(resolved: T, wanted: boolean, env: () => ResourceTimingEnv): T {
  if (resolved.captureResourceTiming !== true) return resolved;
  return wanted
    ? { ...resolved, resourceTiming: { ...resolved.resourceTiming, env: env() } }
    : { ...resolved, captureResourceTiming: false };
}

const noop = (): void => {};

// The placeholder a missing token gets: never started, and with a report dialog that opens nothing.
const disabledResult = (disabled: BugseeClient): LaunchResult => ({
  client: { ...disabled, showReportDialog: async () => null },
  internals: undefined,
});

const withUrl = (url: UrlProducerDeps | undefined): { url?: UrlProducerDeps } =>
  url !== undefined ? { url } : {};

/** What a failing build leaves for the wrapper to release: the instance's locks and IndexedDB handles, from the moment they exist. */
interface BuildGuard {
  coexistence?: { release(): unknown };
  /** Stops the deferred permissions/GPU probe, armed before the failed-launch teardown opens. */
  stopEnvCollection?: () => void;
  /** Set by the build's own failed-launch teardown, which releases in the right order after the providers stopped. */
  tornDown?: boolean;
}

// One step of a failed launch's teardown: told to `onError`, never thrown, so the launch's own error is the one that propagates.
function quietlyReport(step: () => void, onError: BugseeLaunchOptions['onError']): void {
  try {
    step();
  } catch (stepError) {
    reportGuarded(onError, stepError);
  }
}

// The build, with a guard around the span BEFORE its own failed-launch teardown opens (#804): the coexistence (instance lock +
// IndexedDB handles) is created ~430 lines before that `try`, and a host-injected seam (`clock.wallNow()`) can throw in between.
// This guard releases the coexistence and ends the deferred environment probe, the two things that span arms before a throw can
// reach it. The later resources (the capture store's cleanup scan, the flip watch, the origin hooks) are NOT covered: nothing
// between them and the `try` is known to throw a host error EXCEPT the page window's `Error` read inside installAsyncOrigins, which
// predates this guard (flip watch left observing). If that is hardened or another throwing line is found, move the `try` above it.
async function buildLaunch(
  appToken: string,
  options: BugseeLaunchOptions,
  sendThrough: HttpTransport,
  early?: EarlyErrorBuffer,
  earlyResources?: EarlyResourceBuffer,
): Promise<LaunchResult> {
  const guard: BuildGuard = {};
  try {
    return await buildLaunchGuarded(guard, appToken, options, sendThrough, early, earlyResources);
  } catch (error) {
    if (guard.tornDown !== true) {
      quietlyReport(() => guard.stopEnvCollection?.(), options.onError);
      quietlyReport(() => guard.coexistence?.release(), options.onError);
    }
    throw error;
  }
}

async function buildLaunchGuarded(
  guard: BuildGuard,
  appToken: string,
  options: BugseeLaunchOptions,
  sendThrough: HttpTransport,
  early?: EarlyErrorBuffer,
  earlyResources?: EarlyResourceBuffer,
): Promise<LaunchResult> {
  const sdkVersion = options.sdkVersion ?? SDK_VERSION;
  const baseUrl = options.endpoint ?? DEFAULT_ENDPOINT;
  const win = options.window ?? window;

  // Bugsee is a per-process singleton: if a client was already launched (same SDK version on
  // the process Carrier), warn and return it rather than building a second client / second handler set.
  // Checked BEFORE the first await, i.e. in the same tick `launchCore` decided this call is a repeat: a `stop()`
  // landing during an await would otherwise let the repeat build a client nobody can reach.
  const carrier = options.carrier;
  const alreadyLaunched = getCarrierClient<Bugsee>(carrier);
  if (alreadyLaunched !== undefined) {
    options.onError?.(
      new Error(
        'Bugsee.launch() called more than once in this process; the repeat call is ignored',
      ),
    );
    return { client: alreadyLaunched, internals: undefined };
  }
  // Resolve friendly options to canonical com.bugsee.option.* form once (the gate, the OptionsContainer,
  // and the wire-form record in environment.sdk.options).
  const resolved = resolveLaunchOptions(
    options as unknown as Record<string, unknown>,
    // The profiling definitions are spread HERE, not into the module-level list: that list survives tree-shaking in the WebView bundle,
    // and a spread in it would keep the profiling options module (opt-in, browser-launch only) in it.
    [
      ...BROWSER_OPTION_DEFINITIONS,
      ...BROWSER_PROFILING_OPTION_DEFINITIONS,
      ...SIGNAL_REPORT_OPTION_DEFINITIONS,
    ],
    options.onError,
  );

  // The internal service container (the client's "BugseeInternal"). Register the fetch transport, then
  // resolve it to assemble the pipeline; hand the SAME container to createClient.
  const services = createServiceContainer();
  // The application's transport, or the default one `launchCore` built before its first await.
  services.addService(defineService(TransportToken, () => internalTagged(sendThrough)));

  const transport = services.getProvider(TransportToken).getImmediate();
  const api = createBugseeApi(transport, { baseUrl, appToken, sdkVersion, sendUserAgent: false });
  const uploader = createBundleUploader(transport);
  const baseUploadPipeline = createUploadPipeline({ api, uploader });

  // Multi-instance-safe coexistence root: several tabs (+ the page's workers) share the origin's IndexedDB,
  // so each launch namespaces ALL its durable data — the bundle queue AND (when `persist`) the capture-chunk
  // + report-marker stores — under its own per-instance prefix in per-APP-TOKEN databases, holds ONE Web Lock
  // for liveness, and recovers only DEAD siblings (never one a live tab holds). `durableCapture` builds the
  // per-instance capture/marker VIEWS the launch wraps; `recoverEnabled` additionally records + recovers
  // markers. A fresh instanceId per launch ⇒ self's namespaces are empty, so a prior crash is a dead sibling.
  // Durable by default wherever an IndexedDB object AND Web Locks exist, so the rolling window survives a
  // reload or a browser restart. Locks are required because recovery and the sweep of a previous launch's
  // prefix both run through the liveness lock: without them the old data is never read or deleted and each
  // reload would strand up to `maxDataSize` in the origin's shared quota. An explicit `persist: true` still
  // opts into that no-locks degrade. `persist: false` opts out; a non-boolean value is OFF and reported.
  // Presence is all that is probed: if the store later cannot commit, writes fail into `onError`.
  const persist =
    options.persist === undefined
      ? (options.indexedDB !== undefined || indexedDbPresent()) &&
        (options.locks !== undefined || navigatorLocksPresent())
      : resolved.options.get<boolean>(PERSIST_OPTION_KEY, false);
  // The canonical record is what the client and `sdk.options` report as in effect: say what the capability
  // check decided instead of the static `false` default (for an explicit or invalid value this is a no-op).
  resolved.canonical[PERSIST_OPTION_KEY] = persist;
  // `persist: false` means no databases: the device id then lives only in localStorage + the cookie (no IndexedDB,
  // Cache API or Cookie Store entry), so it still survives a reload without creating storage the host opted out of.
  const deviceId = await resolveBrowserDeviceId({
    ...realDeviceIdEnv(options.deviceIdEnv ?? {}),
    ...(persist ? {} : { durable: false }),
  });
  const durableCapture = persist && options.captureStore === undefined;
  // The durable window is not in the heap: a host that did not choose a cap gets the larger durable default (and the
  // report's `sdk.options` says so, like `persist` above).
  if (durableCapture && !ObjectHasOwn(resolved.host, BugseeOption.MaxDataSize)) {
    resolved.canonical[BugseeOption.MaxDataSize] = DEFAULT_DURABLE_MAX_DATA_SIZE_MB;
  }
  const recoverEnabled = (options.recover ?? true) && durableCapture;
  const coexistence = createCoexistence({
    appToken,
    persist,
    captureRecovery: durableCapture,
    ...(options.bundleStore !== undefined ? { bundleOverride: options.bundleStore } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.locks !== undefined ? { locks: options.locks } : {}),
    ...(options.indexedDB !== undefined ? { indexedDB: options.indexedDB } : {}),
    ...(options.storageBuckets !== undefined ? { storageBuckets: options.storageBuckets } : {}),
    ...(options.deleteDrainedLegacyDatabases === true
      ? { deleteDrainedLegacyDatabases: {} }
      : typeof options.deleteDrainedLegacyDatabases === 'object' &&
          options.deleteDrainedLegacyDatabases !== null
        ? { deleteDrainedLegacyDatabases: options.deleteDrainedLegacyDatabases }
        : {}),
  });
  guard.coexistence = coexistence;
  const bundleStore = coexistence.bundleStore;
  if (bundleStore !== undefined) {
    services.addService(defineService(BundleStoreToken, () => bundleStore));
  }
  const durable =
    (options.recover ?? true) && bundleStore !== undefined
      ? createDurableUploadPipeline({
          store: bundleStore,
          pipeline: baseUploadPipeline,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : undefined;
  const uploadPipeline = durable ?? baseUploadPipeline;

  // Browser environment envelope, rebuilt at each report. Canonical options are wire-translated inside.
  const probe = options.systemProbe ?? realBrowserProbe;
  services.addService(defineService(BrowserProbeToken, () => probe));
  const appIdentity = resolveAppIdentity(
    { version: options.appVersion, build: options.appBuild },
    [
      bundledAppIdentity,
      // guarded: reading a host window's `document` can throw (blocked frame) and must never fail launch
      metaAppIdentity(
        options.document ??
          hostRead(() => (win as { document?: Document }).document, options.onError),
      ),
    ],
    warnToConsole,
    BROWSER_APP_VERSION_HINT,
  );
  // app.uptime_s is a SNAPSHOT at session start (launch), not re-read per report.
  let sessionUptimeSeconds: number | undefined;
  try {
    sessionUptimeSeconds = probe.uptimeSeconds?.();
  } catch (error) {
    reportGuarded(options.onError, error); // a throwing custom probe omits the field, never breaks launch
  }
  // UA-CH (always on: versions, nothing about the user) is awaited here, bounded, so the first report and the session
  // (created once, from the first environment) carry the real OS and browser versions instead of the frozen ones. The
  // permissions and the GPU (each opt-in) are deferred to idle, so none of that runs on the launch path (a WebGPU adapter
  // request can start the GPU process), and merged into every report built after they arrive. Skipped when the host supplied
  // its own probe (the environment is meant to be exactly what that probe says) or its own window: the default probe reads
  // the GLOBAL navigator, and values from a different navigator would be merged into the wrong environment.
  let asyncEnv: AsyncEnvironment | undefined;
  let envCollectionStopped = false;
  guard.stopEnvCollection = (): void => {
    envCollectionStopped = true;
  };
  const winNavigator = hostRead(
    () => (win as { navigator?: NavigatorLike }).navigator,
    options.onError,
  );
  if (
    options.systemProbe === undefined &&
    winNavigator !== undefined &&
    winNavigator === hostRead(() => globalThis.navigator as NavigatorLike, options.onError)
  ) {
    // Never rejects: every source is guarded inside.
    asyncEnv = await collectAsyncEnvironment(winNavigator, UA_CH_LAUNCH_WAIT_MS);
    const permissions = resolved.options.get<boolean>(CAPTURE_PERMISSIONS_OPTION_KEY, false);
    const gpu = resolved.options.get<boolean>(CAPTURE_GPU_OPTION_KEY, false);
    if (permissions || gpu) {
      const collect = (): void => {
        if (envCollectionStopped) return;
        void collectAsyncEnvironment(winNavigator, undefined, {
          uaData: false,
          permissions,
          gpu,
        }).then((collected) => {
          if (!envCollectionStopped) asyncEnv = { ...asyncEnv, ...collected };
        });
      };
      const idle = (
        win as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }
      ).requestIdleCallback;
      if (typeof idle === 'function') idle.call(win, collect, { timeout: 2000 });
      else setTimeout(collect, 0);
    }
  }
  const getEnvironment = () =>
    buildBrowserEnvironment(
      {
        sdkVersion,
        ...(asyncEnv !== undefined ? { asyncEnv } : {}),
        deviceId,
        options: resolved.canonical,
        ...(sessionUptimeSeconds !== undefined ? { uptimeSeconds: sessionUptimeSeconds } : {}),
        ...(options.appId !== undefined ? { appId: options.appId } : {}),
        ...(appIdentity.version !== undefined ? { appVersion: appIdentity.version } : {}),
        ...(appIdentity.build !== undefined ? { appBuild: appIdentity.build } : {}),
      },
      probe,
    );

  // Capture store: explicit override > (persist → per-instance IndexedDB durable chunk store) > in-memory.
  // Bounds: maxRecordingTime (s → ms window) + maxDataSize (MB → byte cap). The persistent store is the
  // chunk store over the coexistence capture VIEW (per-instance prefix in db 'bugsee-capture-<hash>'),
  // durable-as-captured: each entry written through as captured, only chunk metadata in RAM. `generation`
  // can stay wall-time — collisions across tabs are impossible (each tab has a distinct instance prefix), and
  // self's namespace is fresh, so `cleanOtherGenerations` is left at its harmless default (nothing to clean).
  const maxRecordingTime = resolved.options.get(BugseeOption.Duration, 60);
  const maxDataSize = resolved.options.get(BugseeOption.MaxDataSize, DEFAULT_MAX_DATA_SIZE_MB);
  // Set once the replay recorder exists. The store calls it when the byte cap forced every replay base out, so the
  // recorder takes a fresh FullSnapshot; rate-limited so an oversized snapshot cannot loop snapshot -> drop -> snapshot.
  let restartReplay: (() => void) | undefined;
  try {
    options.onReplayRestart?.((): void => restartReplay?.());
  } catch (error) {
    reportGuarded(options.onError, error); // a host callback must never fail the launch
  }
  const storeBounds = {
    maxRecordingTimeMs: maxRecordingTime * 1000,
    maxDataSizeBytes: maxDataSize * 1024 * 1024,
    // Resets that keep coming mean one snapshot does not fit the cap: the gate backs off (doubling, up to 5 min) instead
    // of snapshotting the whole DOM every few seconds, and a reset before the recorder exists spends none of its budget.
    onVisualReset: createVisualResetGate({
      now: () => clock.monotonicNow(),
      ready: () => restartReplay !== undefined,
      restart: () => restartReplay?.(),
    }),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  };
  const clock = options.clock ?? createSystemClock();
  const captureGeneration = clock.wallNow();
  // The report-marker store records detected-incident metadata at incident time over the coexistence
  // marker VIEW; built only when recovery is on. The capture VIEW backs the durable chunk store.
  const captureKeyed = coexistence.captureView;
  const reportMarkers =
    recoverEnabled && coexistence.markerView !== undefined
      ? createPersistentReportMarkerStore(coexistence.markerView, options.onError)
      : undefined;
  if (reportMarkers !== undefined) {
    services.addService(defineService(ReportMarkerStoreToken, () => reportMarkers));
  }
  // Disk pressure (C7). The PROTECTION is on by default wherever the page has a durable store (iOS runs it always; only
  // its telemetry sits behind `captureDiskSpace`): the origin's storage HEADROOM drives the IndexedDB store, which stops
  // persisting replay/log/network below 50 MiB and everything below 10 MiB while keeping the in-memory window.
  // `diskProtection: false` opts out. No durable store (`persist` off, an injected `captureStore`, a streaming store in
  // an Electron renderer) = nothing persisted = nothing to protect, so no pressure and no polling. A write refused with
  // `QuotaExceededError` pins `none` until a durable write succeeds again (the store reports every failure and its
  // first success). NOTE: Chromium's `estimate()` reports a flat, generous headroom (measured: usage + 10 GiB), so on
  // Chrome this pin is the effective trigger; the headroom reading matters on browsers that report a real quota.
  const diskPressure: DiskPressureState | undefined =
    captureKeyed !== undefined &&
    options.captureStore === undefined &&
    resolved.isEnabled(BugseeOption.CaptureDiskProtection)
      ? createDiskPressure({
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : undefined;
  // Telemetry asked for but nothing to observe: say so once instead of silently doing nothing.
  if (resolved.isEnabled(BugseeOption.CaptureDiskSpace) && diskPressure === undefined) {
    reportGuarded(
      options.onError,
      new Error(
        'Bugsee: captureDiskSpace needs a durable capture store (persist) and diskProtection on; disk space is not observed',
      ),
    );
  }
  if (diskPressure !== undefined) {
    services.addService(defineService(DiskPressureToken, () => diskPressure));
  }
  const captureStore =
    options.captureStore ??
    (captureKeyed !== undefined
      ? createIdbChunkCaptureStore(captureKeyed, {
          ...storeBounds,
          generation: captureGeneration,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
          ...(diskPressure !== undefined
            ? {
                diskPressure,
                onWriteFailure: (error: unknown): void => {
                  // Chromium reports a refused write on a full disk as AbortError / InvalidStateError, not Quota...
                  // (the backend calls this only for failed WRITES, so the wider reading cannot misfire on a read).
                  diskPressure.noteWriteError(error, { suspect: true });
                },
                // An unreadable durable half (a closed connection) serves what is queued or refused in memory, and says so ONCE PER STREAK of
                // failed reads (a read that succeeds ends the streak; while it lasts each report waits at most 2 s for the database).
                onDiskReadError: (error: unknown): void => reportGuarded(options.onError, error),
                onWriteRecovered: (): void => diskPressure.noteWriteRecovered(),
              }
            : {}),
        })
      : createMemoryCaptureStore(storeBounds));

  // The DOM document drives BOTH input capture and the report-time viewtree (the same physical object).
  // Reading `window.document` can throw (cross-origin proxy, torn-down frame): that must not fail launch.
  const domDocument: Document | undefined =
    options.document ??
    (() => {
      try {
        return (win as { document?: Document }).document;
      } catch (error) {
        try {
          options.onError?.(error);
        } catch {
          /* the reporter itself failed */
        }
        return undefined;
      }
    })();
  // The show-password latch's flip watch, for the life of this client: `describeTarget` backs the viewtree, interaction
  // crumbs, media health and origin reporting as well as the input / UI-breadcrumb sources, and those must not describe a
  // revealed password as an ordinary input either (the sources start the same shared watch while they run).
  const releaseFlipWatch =
    domDocument !== undefined ? watchSensitiveTypeFlips({ target: domDocument }) : undefined;
  // View hierarchy: a DOM snapshot PULLED at report assembly → a `viewtree` entry (browser/DOM-only,
  // gated). The source self-noops where there is no DOM, so it is safe to register unconditionally when on.
  const captureViewtree = resolved.options.get(BugseeOption.CaptureViewHierarchy, true);
  let clientRef: BugseeClient | undefined;
  const reportSnapshots = captureViewtree
    ? [
        createViewtreeSnapshotSource({
          document: domDocument,
          // The source is built before the client (it is an input to it), so it reads the client's blackout
          // through a late-bound reference. A report cannot be assembled before the client exists.
          blackout: { isActive: () => clientRef?.isBlackout() === true },
        }),
      ]
    : undefined;

  // Session replay (lazy). When enabled, a shared fileEncoders map is threaded into the client's report
  // assembly — @bugsee/replay writes its `replay.bin` encoder into it after the lazy import resolves.
  // ON BY DEFAULT (an opt-OUT): video is Bugsee's headline feature and both mobile SDKs record by default,
  // so a web integrator who never sets the option gets a session recording too. `replay: false` is the
  // explicit errors-only path — the value that keeps @bugsee/replay out of the loaded bundle.
  //
  // …AND a DOM must exist. rrweb records the DOM, so replay is meaningless without one. This matters
  // BECAUSE the option is now an opt-out: `@bugsee/browser` is launched in DOM-less hosts for real — all
  // five meta-framework adapters (nextjs/nuxt/remix/sveltekit/astro) server-render — and without this gate
  // every server render would dynamic-`import()` ~56KB of rrweb, call `record()`, throw, and have the
  // rejection swallowed by the `.catch(onError)` below whenever no onError is configured. The probe is the
  // SAME `domDocument` binding the input source and the viewtree snapshot already gate on (resolved just
  // above), not a bespoke `typeof window` test: one definition of "this host has a DOM" for the whole file,
  // and it honours the injected `document` seam. `@bugsee/replay` self-skips too (defence in depth, for a
  // consumer that imports it directly) — but only THIS gate keeps the chunk from being fetched at all,
  // which is the entire point of the import being dynamic.
  //
  // The skip is SILENT — no onError. A DOM-less host is a supported environment, not a misconfiguration,
  // and this is now the DEFAULT path: reporting it would fire an internal "error" on every single server
  // render. It is also not actionable, since meta-framework integrations share one options object across
  // the server and client renders — an explicit `replay: true` legitimately reaches the server render, and
  // the correct behaviour there is to record nothing and say nothing. This matches how every cross-runtime
  // capture interceptor treats a missing global (see @bugsee/capture's sse/web-socket interceptors).
  const replayEnabled =
    resolved.options.get<boolean>(REPLAY_OPTION_KEY, true) !== false && domDocument !== undefined;
  const fileEncoders: Record<'replay', (payloads: unknown[]) => Uint8Array> | undefined =
    replayEnabled ? ({} as Record<'replay', (payloads: unknown[]) => Uint8Array>) : undefined;

  // The lazy replay chunk is a network fetch on a cold ESM load, so a report built right after launch() can be assembled before
  // the recorder exists, and its window then holds no replay at all (#356). Such a report is HELD for the chunk (bounded), and the
  // recorder's opening snapshot, which lands in the store only after that report's window was frozen, is read back in as a
  // report-time snapshot. The same holds after a restart (`rebaseReplay`: a checkout, a blackout end), until the new base lands.
  // A report whose window was frozen with the wait settled has its replay in the window: nothing to do.
  let replaySettled = false;
  // Latched by the bound: one hung chunk costs the application ONE deadline, not one per report (assembly is serial).
  let replayGaveUp = false;
  // A departure (flush(), so a page hide; or stop()) LATCHES "no more waits" for the rest of the cold window. Assembly is serial and
  // a flush(timeout) answers at its timeout while its drain goes on, so no counter of drains in flight can say which reports the
  // departure covers: one queued behind a slow upload would arm a fresh wait after the flush returned and be lost with
  // `persist: false`. Trade-off, deliberate: a report logged after an explicit flush() during the cold window (a few seconds,
  // until the chunk settles, after which every window holds the recorder entries) ships without a replay; after a page hide a
  // replay no longer matters. Core cannot tell the source when a report was logged, and this tier does not change core for it.
  let replayDeparted = false;
  const replayTimers = globalThis as unknown as {
    setTimeout(cb: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  // The wait every report that needs it SHARES: armed by the first, ended by the chunk, the bound, or a departure.
  let replayWait: { done: Promise<void>; end: () => void; rearm: (ms: number) => void } | undefined;
  // The bound of a fresh wait: the chunk's until the recorder exists, then its (sliced) snapshot's.
  let replayWaitMs = REPLAY_CHUNK_WAIT_MAX_MS;
  const endReplayWait = (): void => replayWait?.end();
  const giveUpReplay = (): void => {
    replayGaveUp = true;
    endReplayWait();
  };
  const armReplayWait = (): Promise<void> => {
    if (replayWait === undefined) {
      let end!: () => void; // assigned by the executor below, which runs synchronously
      const done = new Promise<void>((resolve) => {
        end = resolve;
      });
      let timer = replayTimers.setTimeout(giveUpReplay, replayWaitMs);
      const wait = {
        done,
        end: (): void => {
          replayTimers.clearTimeout(timer);
          if (replayWait === wait) {
            replayWait = undefined;
          }
          end();
        },
        rearm: (ms: number): void => {
          replayTimers.clearTimeout(timer);
          timer = replayTimers.setTimeout(giveUpReplay, ms);
        },
      };
      replayWait = wait;
    }
    return replayWait.done;
  };
  // Whether the last settle brought a base into the store: only then is there something the frozen window lacks. A settle
  // without one (a blackout, stop, a dropped snapshot, a failed chunk) reads nothing back: the store's older replay, if
  // any, is already in the window.
  let replayLandedAt: number | undefined;
  const settleReplay = (base?: number): void => {
    replaySettled = true;
    replayLandedAt = base;
    endReplayWait();
  };
  // The recorder restarts (a byte-cap reset, the disk-pressure checkout, a host's `onReplayRestart`, the end of a blackout):
  // its store holds no base of the new recording until the new (sliced) snapshot lands, so a report frozen meanwhile waits
  // for it, on a fresh bound, and reads it back, as at a cold start. The reset gate's back-off bounds how often a restart can
  // cost a report a wait.
  const rebaseReplay = (): void => {
    replaySettled = false;
    replayGaveUp = false;
    replayLandedAt = undefined;
  };

  // The streaming counterpart of `fileEncoders`: the replay registers its entry-by-entry encoder here, and the client reads
  // the same map by reference at every report (so the lazy-loaded chunk can still add to it).
  const streamEncoders: Record<'replay', FileStreamEncoder> | undefined = replayEnabled
    ? ({} as Record<'replay', FileStreamEncoder>)
    : undefined;

  // FIRST in the list: the client calls the sources in order, the first one synchronously right after it froze the window, so
  // `replaySettled` is read at the freeze. Behind another (awaiting) source, the chunk could settle in between and the report
  // would then skip both the window's (frozen without it) and this read.
  const replaySource: ReportSnapshotSource | undefined = replayEnabled
    ? async () => {
        if (replaySettled || replayGaveUp || replayDeparted) {
          return [];
        }
        await armReplayWait();
        const landedAt = replayLandedAt;
        if (!replaySettled || landedAt === undefined) {
          return [];
        }
        // A fresh read of the store: only the replay entries are kept (the frozen window already holds the rest), and only from
        // the base that settled the wait on. It was captured after the freeze (the wait was unsettled then), so nothing from it
        // on is in the window; what came before it is (after a restart) or there is nothing before it (a cold start). Found by
        // its timestamp: if the store did not keep it, nothing is read back (an older base would be a duplicate).
        const entries: CaptureDataEntry[] = [];
        let base = -1;
        for await (const entry of createCaptureExporter(captureStore, undefined, (error) =>
          reportGuarded(options.onError, error),
        ).stream()) {
          if (entry.type === 'replay') {
            if (
              entry.timestamp === landedAt &&
              (entry.data as { type?: unknown } | null)?.type === 2
            ) {
              const before = entries[entries.length - 1];
              // Its Meta comes right before it (the fork emits nothing between them).
              base =
                before !== undefined && (before.data as { type?: unknown } | null)?.type === 4
                  ? entries.length - 1
                  : entries.length;
            }
            entries.push(entry);
          }
        }
        return base === -1 ? [] : entries.slice(base);
      }
    : undefined;
  // Late-bound: the host-owned suppression is resolved further down, but a report only runs after launch.
  let webStateSuppression: TraceSuppression | undefined;
  const pageNavigator = (() => {
    try {
      return (win as { navigator?: WebStateNavigator } | undefined)?.navigator;
    } catch {
      return undefined; // a sandboxed/hostile window: an injected window never falls back to the host's navigator
    }
  })();
  // CPU profiling (opt-in): the controller is built after the client starts; the source is late-bound to it.
  let selfProfiler: SelfProfiler | undefined;
  const profilingEnabled = resolved.isEnabled(BrowserProfilingOption.Enabled);
  const reportSources: ReportSnapshotSource[] = [
    ...(replaySource !== undefined ? [replaySource] : []),
    ...(reportSnapshots ?? []),
    // Report-time `web_locks` + `user_activation` (system traces: off with `captureSystemTraces: false`; each part self-skips
    // where its API is absent). Last: it awaits. An injected window supplies its own navigator, never the host's.
    ...(resolved.options.get(BugseeOption.CaptureSystemTraces, true)
      ? [
          createWebStateSnapshotSource({
            ...(win !== undefined ? { navigator: pageNavigator } : {}),
            isSuppressed: (name) => webStateSuppression?.has(name) === true,
          }),
        ]
      : []),
    // LAST: it awaits the profiler's stop, which must delay neither the replay's freeze-time read nor the view tree (a report-moment DOM snapshot).
    ...(profilingEnabled ? [(now: number) => selfProfiler?.snapshot(now) ?? []] : []),
  ];

  // Async origin capture: wrap the page window's promise-returning platform methods BEFORE the application's first call, so a
  // stackless rejection (BGSVIEWER-14) can be reported with where it was called from. Stopped with the client.
  const platformOrigins = resolveFailOnBoolean(options.captureAsyncOrigins, true)
    ? installAsyncOrigins({
        global: win,
        // One definition of "this stack has frames": the parser the report itself uses.
        hasFrames: (stack) => parseStack(stack).length > 0,
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      })
    : undefined;
  // The rejection hook wraps the page's own `Promise`, so it lives in the realm of `win`; the recorders answer as one.
  const rejectionOrigins = resolveFailOnBoolean(options.captureRejectionOrigins, true)
    ? installRejectionOrigins({
        global: win,
        hasFrames: (stack) => parseStack(stack).length > 0,
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      })
    : undefined;
  const asyncOrigins = mergeOriginRecorders([platformOrigins, rejectionOrigins]);
  const originReporting =
    asyncOrigins === undefined ? undefined : createAsyncOriginReporting(asyncOrigins, parseStack);
  // A launch that throws after the hook went in must not leave the global wrapped (a later launch would then see our marker and stay out).
  let built: ReturnType<typeof createClient> | undefined;
  let releaseDiskFeed: (() => void) | undefined;
  let armedSentinel: { disarm(): void } | undefined;
  let armedPageHideFlush: (() => void) | undefined;
  let armedRecovery: Promise<void> | undefined;
  try {
    const client = createClient({
      // Process-level state (the lifecycle listener, the blackout flag) lives on the carrier so it survives a
      // relaunch, which builds a new client.
      carrier: carrier ?? globalThis,
      // stop() tears down what this tier armed (the page-hide flush, the carrier slot, the liveness lock), so a
      // stopped client must not be restarted in place: a new one comes from `launch(appToken)`/`relaunch()`.
      restartable: false,
      detectedReportLimit: options.limitDetectedReports,
      ...(options.lifecycleEventsListener !== undefined
        ? { lifecycleEventsListener: options.lifecycleEventsListener }
        : {}),
      isEnabled: resolved.isEnabled,
      launchOptions: resolved.options,
      launchOptionsView: { effective: resolved.canonical, host: resolved.host },
      services,
      uploadPipeline,
      // `client.notify()` rides the same transport and app token as the session/issue calls.
      notifySender: (items) => api.notify(items),
      appToken,
      getEnvironment,
      captureStore,
      ...(options.triggerPipeline !== undefined
        ? { triggerPipeline: options.triggerPipeline }
        : {}),
      // The browser's multi-engine (V8/SpiderMonkey/JavaScriptCore) stack parser → so logException's crash.json
      // parses non-V8 stacks too (the detection providers already use it directly).
      stackParser: parseStack,
      // The same enricher the detection providers use: without it a handled report of a failed dynamic import (logException, so
      // every framework adapter's error boundary) shipped an empty stack.
      enrichFrames: createBrowserFrameEnricher(originReporting?.enrichFrames),
      // logException (so every framework adapter) gets the same Target line the detection providers do.
      ...(originReporting !== undefined ? { describeTarget: originReporting.describeTarget } : {}),
      // A logged report waits one task before assembly (round 15): the application's `catch (e) { logException(e); throw e }` then
      // gives ONE report, an unhandled error, on every engine. WebKit fires the window `error` event after the queued microtasks, which used to
      // read the logged report first: two reports. flush() / stop() end the wait, so a page hide (which flushes) loses nothing.
      holdLoggedReport: nextTask,
      ...(fileEncoders !== undefined ? { fileEncoders } : {}),
      ...(streamEncoders !== undefined ? { streamEncoders } : {}),
      ...(reportSources.length > 0 ? { reportSnapshots: reportSources } : {}),
      ...(reportMarkers !== undefined
        ? { reportMarkers: { store: reportMarkers, generation: captureGeneration } }
        : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    built = client;

    clientRef = client;

    // startInBlackout: raise the blackout BEFORE any provider is added or started (everything below, and
    // `client.launch()`, runs after this synchronously), so no visual/interaction source can observe a single
    // event before the app is able to call `startBlackout()` itself. Goes through the state service, the same
    // one `client.startBlackout()` drives; the lifecycle events fire as for any blackout.
    const blackout = client.getService(BlackoutToken);
    const startInBlackout = resolved.options.get(BugseeOption.CaptureStartInBlackout, false);
    const wasBlackedOut = blackout.isActive();
    if (startInBlackout || resolveFailOnBoolean(options.holdBlackout, false)) {
      // SILENT: the client has not launched yet, and a BlackoutStarted that precedes Launching describes a
      // client the application cannot observe. The event for a real `startInBlackout` is emitted after launch.
      blackout.start({ silent: true });
    }

    // The identifier store. Persistence is OPT-IN (PII): when off the store is still created, but only ever
    // used to REMOVE a value an earlier opted-in launch (or another tab) left behind. When on, restore the
    // persisted identifier NOW — synchronously, before any provider starts, any service manifest runs or the
    // client is handed back — so the first report already carries it and an identifier the app (or a
    // manifest) sets afterwards simply overwrites it.
    const persistIdentifier = resolved.options.get(BugseeOption.PersistUserIdentifier, false);
    const identifierStore = createUserIdentifierStore(appToken, {
      storage: options.deviceIdEnv?.localStorage,
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    if (persistIdentifier) {
      const restoredIdentifier = identifierStore.read();
      if (restoredIdentifier !== null) {
        client.setUserIdentifier(restoredIdentifier);
      }
    } else {
      identifierStore.clear();
    }

    // Run every contributed service manifest against the now-populated container.
    for (const manifest of getServiceManifests(carrier)) {
      manifest(client);
    }

    // Capture providers (each gated by its controllingOption). Console→log; network umbrella over the
    // cross-runtime fetch/xhr/ws/sse/webtransport leaves; system traces (performance.memory); system
    // events (process_started + pagehide). Each global-patching interceptor is shared via the Carrier.
    const consoleInterceptor = getOrCreateInterceptor(
      'console',
      // Same dialect-dispatching parser the client's `logException` path uses above. Without it the
      // interceptor falls back to core's V8-only parser, and `console.trace()`'s stack — the entire point
      // of that method — is silently dropped on Firefox and Safari: `Error.captureStackTrace` EXISTS on
      // both, so a stack is produced, just in the `fn@loc` dialect that the V8 parser yields zero frames
      // for. One parser per platform, chosen once, used by every stack-reading path in it.
      () => createConsoleInterceptor({ stackParser: parseStack }),
      carrier,
    );
    client.addCaptureProvider(createLogCaptureProvider(consoleInterceptor));
    const captureBodies = resolved.options.get(BugseeOption.CaptureNetworkBodies, true);
    const maxBodyBytes = resolved.options.get(BugseeOption.CaptureNetworkBodySizeLimit, 20480);
    const resourceEnv = resourceEnvOf(win, options.onError);
    const network = installNetworkCapture({
      carrier,
      captureBodies,
      maxBodyBytes,
      ...withResourceTimingEnv(
        resolveResourceTimingInstall({
          value: options.captureResourceTiming,
          defaultOn: RESOURCE_TIMING_DEFAULT,
          durationSec: resolved.options.get(BugseeOption.Duration, 60),
          maxDataSizeBytes:
            resolved.options.get(BugseeOption.MaxDataSize, DEFAULT_MAX_DATA_SIZE_MB) * 1024 * 1024,
          report: (error) => reportGuarded(options.onError, error),
        }),
        resolved.options.get(BugseeOption.CaptureNetwork, true),
        () => resourceTimingEnvOf(win, resourceEnv.performance, options.onError),
      ),
    });
    client.addCaptureProvider(network.provider);
    // Sub-resource rows (#831): their own provider (never the umbrella), the same captureNetwork gate.
    if (network.resourceTiming !== undefined) {
      client.addCaptureProvider(network.resourceTiming.provider);
    }
    // Failed <img>/<script>/<link>/media loads fire a NON-bubbling `error` on the element: a capture-phase window listener
    // (#492) feeds a SECOND network provider, so they take the same option/redaction/filter path as fetch/xhr but never
    // reach the umbrella (its http-error detector and APM spans would take them for real fetch requests).
    const resourceErrorSource =
      resourceEnv.addEventListener !== undefined
        ? createResourceErrorSource(resourceEnv as ResourceErrorEnv, {
            ...(earlyResources !== undefined ? { early: earlyResources } : {}),
            ...(carrier !== undefined ? { carrier } : {}),
          })
        : undefined;
    if (resourceErrorSource !== undefined) {
      // The timing provider (added first) activates this source and so takes its one-time replay of the failures from before
      // `launch()`; this provider would miss them, so it reads what the activation replayed (#831).
      client.addCaptureProvider(
        createNetworkSourceProvider(
          'network-resource-errors',
          network.resourceTiming !== undefined
            ? withActivationReplay(
                resourceErrorSource,
                () => resourceErrorSource.activationReplay(),
                true,
              )
            : resourceErrorSource,
        ),
      );
      // A load that source reports as failed is not written a second time as a sub-resource row (#831).
      network.resourceTiming?.source.addFailureSource(resourceErrorSource);
    }
    // ONE lifecycle tracker over the injected window+document, shared by the traces' connection/app_state
    // producers and the events source: the listeners are bound in a single place. (Orientation, screen size, fps and
    // dark mode come from the per-window UiTracker, not from here.)
    const lifecycle = applicationTrackerFor(
      { window: win, ...(domDocument !== undefined ? { document: domDocument } : {}) },
      options.onError,
    );
    // A public option: an array of trace names, or a LIVE `TraceSuppression` (what `@bugsee/electron`'s renderer and the WebView
    // launch pass, so the host's handshake reply can change the names after launch). Anything else is IGNORED (every
    // producer stays on) and reported, never a failed launch; a non-string element of an array is dropped and reported.
    const rawHostOwned: unknown = options.hostOwnedTraces;
    let suppression: TraceSuppression | undefined;
    if (isTraceSuppression(rawHostOwned)) {
      suppression = rawHostOwned;
    } else if (ArrayIsArray(rawHostOwned)) {
      const names = rawHostOwned.filter((n): n is string => typeof n === 'string');
      suppression = createTraceSuppression({ host: names });
      if (names.length !== rawHostOwned.length) reportInvalidHostOwned(options.onError);
    } else if (rawHostOwned !== undefined) {
      reportInvalidHostOwned(options.onError);
    }
    webStateSuppression = suppression;
    // The `capture` trace (C7): only where visual capture is configured (rrweb replay on). Whether this launch may WRITE the
    // name is the provider suppression's call, live (a WebView / Electron renderer leaves it to its native host / main, and a
    // host can hand it back in its handshake). It writes `active`/`blackout` once the recorder
    // really started (below) and the disk states under `captureDiskSpace`; blackout and pressure are bound now, the
    // recorder's own signal later.
    let stopReplayCheckout: (() => void) | undefined;
    const feedNavigator =
      diskPressure !== undefined
        ? browserTraceEnvFrom(win, domDocument, options.onError).navigator
        : undefined;
    const captureState = replayEnabled ? new CaptureStateProducer() : undefined;
    captureState?.bindBlackout(blackout);
    if (diskPressure !== undefined && resolved.isEnabled(BugseeOption.CaptureDiskSpace)) {
      captureState?.bindPressure(diskPressure); // the disk STATES are telemetry: behind the opt-in, the protection is not
    }
    const captureUrl = resolved.options.get<boolean>(CAPTURE_URL_OPTION_KEY, true);
    // Opt-in WebRTC connection health: one carrier-shared source feeds the breadcrumbs and the traces. Self-skips without `RTCPeerConnection`.
    const webRtcSource = resolved.options.get<boolean>(CAPTURE_WEBRTC_OPTION_KEY, false)
      ? webRtcSourceFor(win, {
          ...(carrier !== undefined ? { carrier } : {}),
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : undefined;
    client.addCaptureProvider(
      createSystemTracesProvider({
        // A `systemMetricsSampler` REPLACES the sensor traces (heap, connection, orientation, app_state, fps), as on Node; battery still
        // runs alongside it and OWNS its names (battery, charging, the two battery times, route, view, url when captured, capture when replay is on): a sampler row
        // under those names is dropped (one writer per trace name, #154).
        ...(options.systemMetricsSampler !== undefined
          ? {
              sample: withoutTraceNames(
                options.systemMetricsSampler,
                producerOwnedNames(captureUrl, captureState !== undefined),
              ),
            }
          : {}),
        ...(suppression !== undefined ? { suppression } : {}),
        producers: [
          ...createBrowserSystemTraceProducers(
            {
              // Every surface comes from the INJECTED window/document, never the host globals.
              ...browserTraceEnvFrom(win, domDocument, options.onError),
              ...(options.systemMetricsSampler !== undefined ? { sensors: false } : {}),
              captureUserIdle: resolved.options.get<boolean>(CAPTURE_USER_IDLE_OPTION_KEY, false),
              // The page's own sanitized address: written from the navigation source, not from the performance extension.
              ...(captureUrl
                ? withUrl(
                    urlProducerDepsFor(win, {
                      ...(carrier !== undefined ? { carrier } : {}),
                      urlSanitizer: options.urlSanitizer,
                      ...(options.onError !== undefined ? { onError: options.onError } : {}),
                    }),
                  )
                : {}),
              // `route` / `view`: what `client.setRoute` / `setView` (the framework adapters) report, shared through the carrier.
              routeViewState: screenTrackerFor(carrier, options.onError),
              lifecycle,
              ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
            },
            options.onError,
          ),
          // Opt-in `cpu_pressure` from the Compute Pressure API; a caller sampler replaces the sensor traces, so it skips this one too.
          ...(options.systemMetricsSampler === undefined &&
          resolved.options.get<boolean>(CAPTURE_CPU_PRESSURE_OPTION_KEY, false)
            ? createCpuPressureProducers(win, domDocument, options.onError)
            : []),
          ...(options.systemMetricsSampler === undefined && webRtcSource !== undefined
            ? [createWebRtcStatsProducer(webRtcSource, options.scheduler)]
            : []),
          ...(captureState !== undefined ? [captureState] : []),
        ],
        refreshMs: deriveRefreshMs(resolved.options.get(BugseeOption.Duration, 60) * 1000),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
        ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
      }),
    );
    const matchMedia = boundMatchMedia(win, options.onError);
    // Shared with the `detectGraphicsContextLoss` report provider below (one listener set, one set of caps).
    const graphicsContextSource = createGraphicsContextSource({
      window: win,
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    client.addCaptureProvider(
      createSystemEventsProvider(
        mergeSystemEventSources(
          createBrowserSystemEventsSource({
            window: win,
            lifecycle,
            // The window's environment singleton (EnvironmentTracker): language/timezone events, and the private-mode
            // heuristic (on by default, `captureEnvironmentHints: false` opts out).
            ...(domDocument !== undefined ? { document: domDocument } : {}),
            detectPrivateMode: resolved.options.get(BugseeOption.CaptureEnvironmentHints, true),
            ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
            // from the INJECTED window (bound to it); never the host global
            ...(matchMedia !== undefined ? { matchMedia } : {}),
            ...(options.onError !== undefined ? { onError: options.onError } : {}),
          }),
          // WebGL / 2D canvas context loss and restore (own module: kept out of the WebView bundle).
          graphicsContextSource,
          options.onError,
        ),
      ),
    );
    // Service-worker lifecycle + `messageerror` → `events.system` (observe-only; own module, kept out of the WebView bundle).
    client.addCaptureProvider(
      createServiceWorkerProvider(
        createServiceWorkerSource({
          window: win,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        }),
      ),
    );
    // Input capture: one carrier-shared DOM source (capture-phase, passive, observe-only) → the dedicated
    // `input` stream (`input.json`). NOT `events.user` — that stream belongs to the application's own
    // `client.event()` data and SDK capture must never be written into a `user.*` stream.
    const inputSource = getOrCreateInterceptor(
      'browser-input',
      () => createBrowserInputSource({ target: domDocument, blackout }),
      carrier,
    );
    // The source is carrier-shared and may belong to an earlier (relaunched-away) client: bind it to THIS
    // client's blackout gate, or it keeps reading the dead client's state.
    bindInputBlackout(inputSource, blackout);
    client.addCaptureProvider(createInputProvider(inputSource, { blackout }));
    // The FRAME those coordinates belong to, over time → the `video.aux` stream. Without it a consumer has
    // to guess the frame from `environment.hardware.screen` — the whole monitor, captured once at launch,
    // in CSS px, so it shrinks under page zoom while `clientX` does not, and the click renders off the
    // frame. Carrier-shared and gated by the same option as `input`, because it exists to place `input`.
    // No `onError` here, deliberately: the source is carrier-shared (the FIRST launch's config wins), so a reporter
    // captured now would be handed to the shared per-window UiTracker at every activation and pin the first launch's
    // sink over a later launch's. The tracker's reporter is rebound by every launch's own consumers (latest wins).
    const viewportSource = getOrCreateInterceptor(
      'browser-viewport',
      () => createBrowserViewportSource({ window: win }),
      carrier,
    );
    client.addCaptureProvider(createVideoAuxProvider(viewportSource));
    // STATE-CHANGE signals (change / submit / focusin) are NOT input — they are breadcrumbs. Android draws
    // the same line inside its input-interception coordinator: the INPUT dispatcher feeds `input.json`,
    // while the GESTURE dispatcher feeds `BreadcrumbInputGesture`, whose `ui.<gesture>` breadcrumb shape
    // this source reproduces. Emitted through `client.addBreadcrumb`, so the app's breadcrumb filter runs
    // over them like any other crumb. Gated by `captureInteractions` (see the provider's own note): the
    // option means "do not watch what I click and type", which must hold whatever stream it lands on.
    const uiBreadcrumbSource = getOrCreateInterceptor(
      'browser-ui-breadcrumbs',
      () => createUiBreadcrumbSource({ target: domDocument }),
      carrier,
    );
    client.addCaptureProvider(
      createUiBreadcrumbProvider(
        uiBreadcrumbSource,
        (crumb) => {
          client.addBreadcrumb(crumb);
        },
        blackout,
      ),
    );
    // CSP violations (`securitypolicyviolation`) → `csp.violation` breadcrumbs: what the page's policy blocked.
    // The event's `sample` is never read; URLs are sanitized in the source. Gated by `captureBreadcrumbs`.
    const cspViolationSource = getOrCreateInterceptor(
      'browser-csp-violations',
      () => createCspViolationSource({ target: domDocument }),
      carrier,
    );
    client.addCaptureProvider(
      createCspViolationProvider(cspViolationSource, (crumb) => {
        client.addBreadcrumb(crumb);
      }),
    );

    // Browser deprecation / intervention reports (`ReportingObserver`, buffered) → `browser.*` breadcrumbs. CSP reports are
    // left to the DOM source above. Self-skips where `ReportingObserver` is absent. Gated by `captureBreadcrumbs`.
    const browserReportSource = getOrCreateInterceptor(
      'browser-reporting-observer',
      () => createBrowserReportSource(),
      carrier,
    );
    client.addCaptureProvider(
      createBrowserReportProvider(browserReportSource, (crumb) => {
        client.addBreadcrumb(crumb);
      }),
    );

    // Navigation API diagnostics: `navigateerror` (a failed `intercept()`) and how the page was activated, as breadcrumbs.
    // Self-skips where the window has no `navigation`.
    const navigationApiSource = navigationApiSourceFor(win, {
      ...(carrier !== undefined ? { carrier } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    if (navigationApiSource !== undefined) {
      client.addCaptureProvider(
        createNavigationApiProvider(navigationApiSource, (crumb) => {
          client.addBreadcrumb(crumb);
        }),
      );
    }

    // Print / picture-in-picture / fullscreen-element / multi-monitor state as breadcrumbs (dropped during a blackout).
    const uiStateSource = uiStateSourceFor(win, domDocument, carrier, options.onError);
    if (uiStateSource !== undefined) {
      const sink = (crumb: BreadcrumbInput): void => {
        client.addBreadcrumb(crumb);
      };
      // pip / fullscreen name the element the user was on: also under `captureInteractions`, like ui.dialog / ui.popover
      client.addCaptureProvider(createUiStateProvider(uiStateSource, sink, blackout, 'state'));
      client.addCaptureProvider(
        createUiStateProvider(uiStateSource, sink, blackout, 'interaction'),
      );
    }

    // Cookie changes (opt-in): names only, via the Cookie Store API's `change` event. Self-skips without `cookieStore`.
    if (resolved.options.get<boolean>(CAPTURE_COOKIE_CHANGES_OPTION_KEY, false)) {
      const cookieSource = cookieChangeSourceFor(win, {
        ...(carrier !== undefined ? { carrier } : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
      if (cookieSource !== undefined) {
        client.addCaptureProvider(
          createCookieChangeProvider(cookieSource, (crumb) => {
            client.addBreadcrumb(crumb);
          }),
        );
      }
    }

    // Media playback health (opt-in): stalls, MediaError and dropped-frame bursts as breadcrumbs, from capture-phase document listeners.
    if (resolved.options.get<boolean>(CAPTURE_MEDIA_HEALTH_OPTION_KEY, false)) {
      let mediaProbe = 0; // a unique id per address shown to the filter: a filter may remember vetoed ids
      const mediaSource = mediaHealthSourceFor(domDocument, {
        ...(carrier !== undefined ? { carrier } : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
        ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
      });
      if (mediaSource !== undefined) {
        client.addCaptureProvider(
          createMediaHealthProvider(
            mediaSource,
            (crumb) => {
              client.addBreadcrumb(crumb);
            },
            blackout,
            undefined,
            // The app's network veto (`captureNetwork: false`, `setNetworkEventFilter`) covers the media address too.
            (url) => {
              if (!resolved.options.get(BugseeOption.CaptureNetwork, true)) return undefined;
              const store = getFilters(carrier);
              if (store?.network == null) return url;
              mediaProbe += 1;
              const out = runFilter(
                store.network,
                {
                  timestamp: 0,
                  id: `media${mediaProbe}`,
                  sequence: `media${mediaProbe}`,
                  mechanism: 'fetch',
                  url,
                  method: 'GET',
                  type: 'error',
                  // Marked as what it is, like the resource-load source's entries: a media address, not a request.
                  customError: 'media playback',
                  custom: { error: 'media' },
                },
                store.onError,
              );
              return out === null ? undefined : out.url;
            },
          ),
        );
      }
    }

    if (webRtcSource !== undefined) {
      client.addCaptureProvider(
        createWebRtcBreadcrumbProvider(webRtcSource, (crumb) => {
          client.addBreadcrumb(crumb);
        }),
      );
    }

    // Session replay: lazy-`import()` @bugsee/replay unless it was opted OUT (`replay: false`) or this host
    // has no DOM (SSR / pre-render) — a separate chunk, so the errors-only opt-out keeps its ≤15KB bundle,
    // nobody pays for rrweb who turned replay off, and no server render pays for it at all. Then install the
    // recorder + register the replay.bin encoder into the shared map. The
    // import resolves a tick after launch; recording starts then. Fire-and-forget (launch returns sync).
    if (replayEnabled && fileEncoders !== undefined) {
      // The bag is read from the host's own options (the resolved record only says "on"); an invalid value
      // resolved to OFF (never reaching here), so anything that is not a plain object is `{}`.
      const replayOptions: ReplayLaunchOptions =
        typeof options.replay === 'object' &&
        options.replay !== null &&
        !ArrayIsArray(options.replay)
          ? options.replay
          : {};
      const {
        canvas: canvasOption,
        compressionWorker: compressionWorkerOption,
        ...replayMasking
      } = replayOptions;
      // Canvas pixels are recorded UNMASKED, so only boolean `true` or a plain object enables the add-on; anything
      // else (`0`, `null`, `''`, `'false'`, an array) is OFF and reported.
      const canvasIsBag =
        typeof canvasOption === 'object' && canvasOption !== null && !ArrayIsArray(canvasOption);
      const canvasEnabled = canvasOption === true || canvasIsBag;
      // The report-time gzip worker is opt-in: only boolean `true` or a plain object turns it on. One application policy serves both workers.
      const compressionWorker =
        compressionWorkerOption === true
          ? {}
          : typeof compressionWorkerOption === 'object' &&
              compressionWorkerOption !== null &&
              !ArrayIsArray(compressionWorkerOption)
            ? compressionWorkerOption
            : undefined;
      if (
        compressionWorkerOption !== undefined &&
        compressionWorkerOption !== false &&
        compressionWorker === undefined
      ) {
        reportGuarded(
          options.onError,
          new Error(
            'Bugsee: replay.compressionWorker must be a boolean or an options object; the gzip worker stays OFF',
          ),
        );
      }
      // A throwing getter on the application's canvas bag is its own problem: told, and the worker just has no inherited policy.
      let canvasPolicy: unknown;
      if (
        canvasIsBag &&
        compressionWorker !== undefined &&
        compressionWorker.trustedTypesPolicy === undefined
      ) {
        try {
          canvasPolicy = (canvasOption as { trustedTypesPolicy?: unknown }).trustedTypesPolicy;
        } catch (error) {
          reportGuarded(options.onError, error);
        }
      }
      if (canvasOption !== undefined && canvasOption !== false && !canvasEnabled) {
        reportGuarded(
          options.onError,
          new Error(
            'Bugsee: replay.canvas must be a boolean or an options object; canvas replay stays OFF',
          ),
        );
      }
      // A base (FullSnapshot) must exist at the start of the window or the replay opens on orphans: snapshot at least
      // twice per window (a non-finite window falls back to the longest cadence). Adaptive stretching (below) may relax
      // this to once per window for a costly snapshot; the store keeps the newest base at or before the window start,
      // so the replay still opens on a base.
      const derivedCheckoutMs = NumberIsFinite(maxRecordingTime)
        ? MathMax(
            REPLAY_CHECKOUT_MIN_MS,
            MathMin(REPLAY_CHECKOUT_MAX_MS, (maxRecordingTime * 1000) / 2),
          )
        : REPLAY_CHECKOUT_MAX_MS;
      const pinnedCheckout =
        typeof replayMasking.checkoutEveryNms === 'number' && replayMasking.checkoutEveryNms > 0;
      void import('@bugsee/replay')
        .then(async (m) => {
          // Canvas is an opt-in add-on: lazy-`import()` @bugsee/replay-canvas ONLY when replay.canvas is set,
          // resolve the rrweb canvas options, and thread them into the recorder. A no-canvas
          // replay never loads it.
          const canvasConfig = canvasEnabled
            ? (await import('@bugsee/replay-canvas')).createCanvasRecordConfig(
                canvasIsBag
                  ? (canvasOption as Exclude<typeof canvasOption, boolean | undefined>)
                  : {},
              )
            : undefined;
          // Snapshot mode builds an image-bitmap worker from a blob:/data: URL (a Trusted Types sink). The recorder passes it
          // through the app's `canvas.trustedTypesPolicy`, else its own private `bugsee-rrweb` policy; only where the page
          // refuses both would the recorder fail to start and take the WHOLE replay with it (#545, #576). Record DOM-only
          // then and say so once. (`fps: 'all'` builds no worker.) The probe is the recorder's own, on the GLOBAL (its
          // `new Worker` is a bare global); it creates the named policy the recording then reuses.
          const canvasBlocked =
            canvasConfig !== undefined &&
            canvasConfig.sampling.canvas !== 'all' &&
            canvasWorkerBlocked(
              globalThis,
              () => m.canBuildCanvasWorker(canvasConfig.workerScriptURLPolicy),
              options.onError,
            );
          if (canvasBlocked) {
            reportGuarded(
              options.onError,
              new Error(
                "Bugsee: this page refuses the canvas snapshot worker's script URL (Trusted Types, require-trusted-types-for 'script', and no usable policy: add 'bugsee-rrweb' to the trusted-types allowlist or pass replay.canvas.trustedTypesPolicy); canvas replay stays OFF and the DOM replay is unaffected. Use replay.canvas.fps 'all' (no worker) to keep canvas on this page",
              ),
            );
          }
          const canvas = canvasBlocked ? undefined : canvasConfig;
          const recorder = m.registerReplay(client, fileEncoders, {
            ...(streamEncoders !== undefined ? { streamEncoders } : {}),
            // A base (FullSnapshot) must exist at the start of the window or the replay opens on orphans: snapshot at
            // least twice per window (once per window at most, when adaptively stretched). An explicit positive replay.checkoutEveryNms wins; undefined / 0 / NaN do not
            // (they would silently restore the 60 s default, or disable periodic snapshots).
            ...replayMasking,
            checkoutEveryNms: pinnedCheckout ? replayMasking.checkoutEveryNms : derivedCheckoutMs,
            // A cadence the application did not pin follows the measured snapshot cost: a big page's checkout is
            // stretched (never past the window, the longest cadence, or below the derived one), a small page keeps it.
            // (Always set here, after the spread: an untyped caller's own `replay.adaptiveCheckout` never overrides a pin.)
            adaptiveCheckout: pinnedCheckout
              ? undefined
              : {
                  maxEveryNms: NumberIsFinite(maxRecordingTime)
                    ? MathMax(
                        derivedCheckoutMs,
                        MathMin(REPLAY_CHECKOUT_MAX_MS, maxRecordingTime * 1000),
                      )
                    : REPLAY_CHECKOUT_MAX_MS,
                },
            // The recorder follows the client's blackout: stopped for its whole span, restarted (a fresh full
            // snapshot) at the end — and never started at all if a blackout began before this chunk loaded.
            blackout: client.getService(BlackoutToken),
            ...(canvas !== undefined ? { canvas } : {}),
            ...(compressionWorker !== undefined
              ? {
                  compressionWorker: {
                    ...compressionWorker,
                    ...(compressionWorker.trustedTypesPolicy === undefined &&
                    canvasPolicy !== undefined
                      ? {
                          trustedTypesPolicy: canvasPolicy as NonNullable<
                            typeof compressionWorker.trustedTypesPolicy
                          >,
                        }
                      : {}),
                  },
                }
              : {}),
            // Give replay's masking resolver a sink: it drops an invalid caller selector rather than letting
            // it disable privacy page-wide, and that downgrade must not be silent.
            ...(options.onError !== undefined ? { onError: options.onError } : {}),
            // The recorder's opening Meta + FullSnapshot are in the store when this runs (synchronously from the capture that
            // stored them): a window frozen from then on holds them, so a held report must stop reading them back this very
            // tick. The snapshot is sliced (`sliceSnapshot`), so it may come tasks after registerReplay returns; it also
            // runs when no snapshot will come (a blackout, stop). The wait's own bound still caps a held report.
            onOpening: (base) => settleReplay(base),
            onRebase: rebaseReplay,
          });
          if (recorder === undefined) {
            settleReplay(); // a DOM-less host: nothing will record
          }
          // `undefined` = a DOM-less host, where nothing records: only a real recorder makes `capture` claim `active`.
          if (recorder !== undefined) {
            // The chunk is in: a report already waiting now waits for the (sliced) opening snapshot on its own bound.
            replayWaitMs = REPLAY_SNAPSHOT_WAIT_MAX_MS;
            replayWait?.rearm(REPLAY_SNAPSHOT_WAIT_MAX_MS);
            restartReplay = (): void => recorder.checkout(); // the provider calls `onRebase`, then `onOpening`
            captureState?.setVisualCapture(true);
            // Replay stops being persisted under pressure (the window stays in memory), so the durable stream has a
            // gap of incremental events. When persistence resumes, restart the recorder: the resumed tail then begins
            // with a fresh FullSnapshot and a chunk-recovered replay never applies mutations to nodes it never saw.
            if (diskPressure !== undefined) {
              // `onChange` fires only on a real transition, so reaching `normal` means replay was being held back.
              // DEBOUNCED: a medium that accepts a probe but still refuses real records flaps normal/none, and a
              // full-DOM snapshot per flap would cost more than the replay it protects. The restart happens only once
              // persistence has held for REPLAY_CHECKOUT_QUIET_MS, and leaving `normal` cancels a pending one.
              const timers = globalThis as unknown as {
                setTimeout(cb: () => void, ms: number): unknown;
                clearTimeout(handle: unknown): void;
              };
              let pendingCheckout: unknown;
              let hasPendingCheckout = false;
              const cancelCheckout = (): void => {
                if (hasPendingCheckout) {
                  timers.clearTimeout(pendingCheckout);
                  hasPendingCheckout = false;
                }
              };
              const offChange = diskPressure.onChange((level) => {
                cancelCheckout();
                if (level === 'normal') {
                  hasPendingCheckout = true;
                  pendingCheckout = timers.setTimeout(() => {
                    hasPendingCheckout = false;
                    recorder.checkout();
                  }, REPLAY_CHECKOUT_QUIET_MS);
                }
              });
              stopReplayCheckout = (): void => {
                offChange();
                cancelCheckout();
              };
            }
          }
        })
        .catch((error) => {
          // A failed chunk (or wiring) has no replay to wait for: a held report stops waiting.
          settleReplay();
          try {
            options.onError?.(error);
          } catch {
            // A throwing host sink must never become an unhandled rejection.
          }
        });
    }

    // Detection providers: window error → unhandled error, unhandledrejection → error.
    // The recorder lives and dies with the capture machinery: stop() AND the collector's KILL_SDK transition both halt the detection
    // providers, so one that releases the recorder covers both (the public stop() below stops it too; the recorder's stop is idempotent).
    if (asyncOrigins !== undefined) {
      client.addDetectionProvider({
        name: 'async-origin-recorder',
        start: () => undefined,
        stop: () => asyncOrigins.stop(),
      });
    }
    client.addDetectionProvider(
      createWindowErrorProvider(
        win,
        originReporting,
        // Only when network capture is on: subscribing would otherwise activate the fetch/XHR/WS/SSE patches.
        resolved.options.get(BugseeOption.CaptureNetwork, true)
          ? respectingNetworkFilter(network.interceptor)
          : undefined,
        // A Worker that runs Bugsee files its own error; the page must not file the browser's echo of it too (#265).
        observeWorkerSessions({
          // Parked across back/forward navigations so an open channel never blocks the bfcache.
          page: win as unknown as PageEvents,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        }),
        early,
      ),
    );
    client.addDetectionProvider(
      createUnhandledRejectionProvider(
        win,
        originReporting,
        early,
        // Same gate as the error provider: subscribing would otherwise activate the fetch/XHR/WS/SSE patches. Through the user's network
        // filter: a host the application vetoed must not reappear in a report description.
        resolved.options.get(BugseeOption.CaptureNetwork, true)
          ? respectingNetworkFilter(network.interceptor)
          : undefined,
        // A rejection the page handles only after it was reported (`rejectionhandled`): a breadcrumb on what follows.
        (lateWin, lateEarly) =>
          createLateRejections(
            lateWin,
            lateEarly,
            (crumb) => {
              client.addBreadcrumb(crumb);
            },
            () => Date.now(),
          ),
      ),
    );
    // fetch/xhr server errors (5xx) → `error` reports (mechanism http-error). Off unless `detectHttpErrors`.
    client.addDetectionProvider(createHttpErrorDetectionProvider(network.interceptor));
    // Detected signals as `error` reports (#572), each OFF unless its `detect*` option is true. The providers subscribe to the
    // sources above; the resource source goes through the user's network filter, as its network entries do.
    if (resourceErrorSource !== undefined) {
      client.addDetectionProvider(
        createResourceErrorReportProvider(
          respectingNetworkFilter(
            withActivationReplay(resourceErrorSource, () => resourceErrorSource.activationReplay()),
          ),
        ),
      );
    }
    client.addDetectionProvider(createCspViolationReportProvider(cspViolationSource));
    client.addDetectionProvider(createBrowserReportErrorProvider(browserReportSource));
    client.addDetectionProvider(createGraphicsContextLossReportProvider(graphicsContextSource));
    if (navigationApiSource !== undefined) {
      client.addDetectionProvider(createNavigationErrorReportProvider(navigationApiSource));
    }

    // The deferred event of `startInBlackout`: owed only when this launch raised the blackout (a carried one is
    // not a new event; an internal hold never announces itself). Core announces it after Launching/Launched when
    // the client is still launched and dark, and ahead of the Ended of a Launching listener that lifts the blackout
    // at once, so the application never hears an Ended without its Started.
    if (startInBlackout && !wasBlackedOut) {
      asInternalClient(client).deferBlackoutStarted();
    }
    if (profilingEnabled) {
      selfProfiler = createSelfProfiler({
        // A throwing getter reads as "no API": the profiler's own one-time report covers it (no onError here, or it would be two).
        profilerCtor: hostRead(
          () => (globalThis as unknown as { Profiler?: ProfilerCtor }).Profiler,
        ),
        scheduler: options.scheduler ?? defaultScheduler,
        windowMs: maxRecordingTime * 1000,
        ...(domDocument !== undefined ? { visibility: documentVisibility(domDocument) } : {}),
        sampleIntervalMs:
          resolved.options.get(
            BrowserProfilingOption.SamplingInterval,
            DEFAULT_BROWSER_PROFILING_INTERVAL_MICROS,
          ) / 1000,
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
      selfProfiler.start();
      // A collector kill verdict switches the SDK off WITHOUT stop(): stop sampling then too (stop() stays idempotent).
      const profiler = selfProfiler;
      asInternalClient(client).onKill(() => profiler.stop());
    }
    // Free-space observation: the window's StorageTracker (headroom of the origin's quota) feeds the pressure. Released
    // by stop(); a host without the Storage API simply never reports, and the state never leaves `normal`.
    const stopDiskFeed =
      diskPressure !== undefined
        ? startBrowserDiskPressureFeed(diskPressure, {
            window: win,
            ...(feedNavigator !== undefined ? { navigator: feedNavigator } : {}),
            ...(domDocument !== undefined ? { document: domDocument } : {}),
            ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
            ...(options.onError !== undefined ? { onError: options.onError } : {}),
          })
        : undefined;
    releaseDiskFeed = stopDiskFeed;
    client.launch();

    // Recovery on the next launch. Self's own namespaces are empty (a fresh instanceId per launch), so the
    // prior crashed session is just a DEAD SIBLING — ALL recovery is dead-sibling recovery, gated by each
    // sibling's Web Lock so a LIVE tab's data is never read, recovered, or swept (this is what closes the
    // multi-tab capture-sweep hazard).
    //
    // The SEQUENCE — own queue, dead-sibling scan, release pass — is core's `runLaunchRecovery`: ONE
    // definition, which the node and worker tiers had copied verbatim. This tier supplies only what is
    // genuinely its own: the IndexedDB scan, and the mirror-hydration promise below.
    //
    // The queue is only readable once its mirror has hydrated — an IndexedDB-backed store serves list()
    // from RAM, so reading it earlier simply sees nothing. A synchronous (injected) store has none.
    const queueReady = (bundleStore as { whenReady?: Promise<void> } | undefined)?.whenReady;
    // The scan: per DEAD sibling, under its lock, re-upload its leftover bundles AND — when recovery is
    // enabled — rebuild + deliver its detected incidents from its preserved capture chunks (core
    // `recoverReports` over the sibling's prefixed views, `currentGeneration: -1` ⇒ every one of its
    // generations is eligible). A recovered report uploads via the BASE pipeline (its marker + chunks ARE
    // the durability — kept + retried on failure). The coordinator reads the shared stores directly (no
    // mirror hydration needed) and hands this callback the sibling's hydrated marker store plus the
    // incidents its bundle-queue leg already settled with (`skipReportIds`), so one incident is delivered
    // once even when the sibling left BOTH a staged bundle and that incident's marker (the recovery
    // double-upload — reconciled in browser-utils).
    // Abnormal tab termination (#600): this page session's liveness record, plus the link to the session a discard restore replaces.
    const crashId = randomId();
    // Without Web Locks nothing can ever recover (or remove) a dead instance's record, so none is written.
    // `detectCrashes: false` is the opt-out of crash reports, and this is one.
    const abnormalTermination =
      reportMarkers !== undefined &&
      coexistence.markerJournaled && // the clean exit's removal must survive the page: only the synchronous journal guarantees it
      resolved.isEnabled(BugseeOption.DetectCrash) &&
      (options.locks !== undefined || navigatorLocksPresent());
    const discardedCrashId = (() => {
      if (!abnormalTermination) return undefined; // the feature is off: nothing is written, not even into the page's sessionStorage
      const previous = linkPageSession(
        hostRead(
          () => (win as { sessionStorage?: PageSessionStorage } | undefined)?.sessionStorage,
        ),
        appToken,
        crashId,
        options.onError,
      );
      return hostRead(
        () => (domDocument as { wasDiscarded?: boolean } | undefined)?.wasDiscarded,
      ) === true
        ? previous
        : undefined;
    })();
    // The address and the heap size are system-trace values: they are recorded only where those traces are (`captureUrl` needs
    // `captureSystemTraces`), so neither opt-out is bypassed by this record.
    const systemTraces = resolved.isEnabled(BugseeOption.CaptureSystemTraces);
    const recordRoute = systemTraces && resolved.options.get<boolean>(CAPTURE_URL_OPTION_KEY, true);
    const urlHook = typeof options.urlSanitizer === 'function' ? options.urlSanitizer : undefined; // an invalid one is ignored, as for the `url` trace
    // The app's own default for a crash (`reportDefaultCrashPriority`): this record does not pass the filter that applies it.
    const crashSeverity = parseSeverityName(
      resolved.options.get<unknown>(BugseeOption.ReportingDefaultCrashPriority, 'blocker'),
    );
    const terminationSentinel =
      reportMarkers !== undefined && abnormalTermination
        ? createTerminationSentinel({
            markers: reportMarkers,
            generation: captureGeneration,
            crashId,
            route: () => {
              if (!recordRoute) return undefined; // `captureUrl: false`: the address is not recorded by any path
              const href = hostRead(
                () => (win as { location?: { href?: string } })?.location?.href,
              );
              if (typeof href !== 'string') return undefined;
              try {
                return sanitizeAddressWithHook(href, urlHook);
              } catch (error) {
                reportGuarded(options.onError, error);
                return undefined;
              }
            },
            now: () => clock.wallNow(),
            ...(crashSeverity !== undefined ? { severity: crashSeverity } : {}),
            ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
            heapBytes: () => {
              if (!systemTraces) return undefined;
              const used = hostRead(
                () =>
                  (win as { performance?: { memory?: { usedJSHeapSize?: number } } })?.performance
                    ?.memory?.usedJSHeapSize,
              );
              return typeof used === 'number' ? used : undefined;
            },
            ...(win !== undefined ? { window: win as never } : {}),
            ...(domDocument !== undefined ? { document: domDocument as never } : {}),
            ...(options.onError !== undefined ? { onError: options.onError } : {}),
          })
        : undefined;
    terminationSentinel?.start();
    armedSentinel = terminationSentinel;
    // A switched-off SDK (a collector KILL verdict) sends nothing more, and leaves no record that would file a report for it.
    asInternalClient(client).onKill(() => terminationSentinel?.disarm());
    // KILL_SDK halts the SDK without the public stop wrapper below: the launch-owned flip watch is released here too (idempotent).
    asInternalClient(client).onKill(() => releaseFlipWatch?.());
    let recoverySettled = false;
    let crashSignalled = false; // RelaunchedAfterCrash is told at most once per launch
    const recoveryDone = runLaunchRecovery({
      ...(durable !== undefined ? { queue: durable } : {}),
      // An explicit `bundleStore` bypasses coexistence: it is the integrator's own and stable across
      // launches, so the dead-sibling scan must get first refusal on it (see the option's docs in core).
      shared: options.bundleStore !== undefined,
      pipeline: baseUploadPipeline,
      ...(queueReady !== undefined ? { whenReady: queueReady } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
      scan: (reconcileOwnQueue, scanIncomplete) =>
        coexistence.recoverDeadSiblings({
          uploadPipeline: baseUploadPipeline,
          ...(reconcileOwnQueue !== undefined ? { reconcileOwnQueue } : {}),
          ...(scanIncomplete !== undefined ? { scanIncomplete } : {}),
          ...(recoverEnabled
            ? {
                recoverReportsForSibling: async ({
                  captureView,
                  markers,
                  skipReportIds,
                  uploadPipeline: recoveryPipeline,
                }) => {
                  // First: judge the sibling's abnormal-termination records (a hidden or discarded page is no crash), so the
                  // check below and the rebuild after it see only the ones that are reported.
                  // A page without the journal cannot see the tombstone a clean exit left for a dropped delete, so it cannot judge a
                  // record: it leaves them for a page that can (as a worker does), and they are no evidence of a crash here.
                  // `detectCrashes: false` is the opt-out of crash reports: a record an earlier session of this origin left is dropped
                  // (it would otherwise be reported, or pin its capture for ever), and is no evidence of a crash either.
                  if (!resolved.isEnabled(BugseeOption.DetectCrash)) {
                    for (const id of terminationRecordIds(markers)) markers.remove(id);
                  }
                  const unjudged = coexistence.markerJournaled
                    ? new Set<string>()
                    : terminationRecordIds(markers);
                  if (coexistence.markerJournaled) {
                    vetTerminationMarkers({
                      markers,
                      now: clock.wallNow(),
                      discardedCrashId,
                      ...(options.onError !== undefined ? { onError: options.onError } : {}),
                    });
                  }
                  // A dead sibling that left an incident marker behind never settled that incident, which is
                  // the honest evidence this tier has that the previous run did not end cleanly. (A tab closed
                  // normally after a failed upload leaves one too, so this can over-report; it never invents one.)
                  if (
                    !crashSignalled &&
                    markers.list().some((marker) => !unjudged.has(marker.request.id)) &&
                    client.isLaunched()
                  ) {
                    crashSignalled = true;
                    asInternalClient(client).emitLifecycleEvent(
                      LifecycleEvents.RelaunchedAfterCrash,
                    );
                  }
                  const backend = createIdbChunkBackend(captureView, {
                    generation: -1,
                    cleanOtherGenerations: false,
                    ...(options.onError !== undefined ? { onError: options.onError } : {}),
                  });
                  await recoverReports({
                    backend,
                    currentGeneration: -1,
                    markers,
                    // a recovered incident belongs to a PRIOR page/process: this launch's uptime would be wrong for it
                    context: () => ({
                      appToken,
                      environment: withoutPageState(getEnvironment()),
                      clock,
                    }),
                    uploadPipeline: recoveryPipeline,
                    skipReportIds:
                      unjudged.size === 0
                        ? skipReportIds
                        : new Set([...skipReportIds, ...unjudged]),
                    ...(options.onError !== undefined ? { onError: options.onError } : {}),
                  });
                  // recoverReports deletes the sibling's generations through the backend's write QUEUE, which
                  // it does not await. Settle it here so the cleanup lands before this scan counts as done
                  // (and before a stop() closes the connection under it).
                  await backend.flush?.();
                },
              }
            : {}),
        }),
    }).finally(() => {
      recoverySettled = true;
    });
    armedRecovery = recoveryDone;

    // Flush on page hide. The browser is the one runtime with no shutdown hook at all — no
    // `'exit'`, no signal — and a mobile browser kills a backgrounded tab with no further callbacks. Until
    // now the SDK listened to `pagehide` only to RECORD a `process_exiting` event; nothing consumed it, so
    // "the browser flushes via the pipeline / pagehide" was an intention rather than a code path.
    //
    // Two legs, because they lose different things:
    //   · the capture store commits whatever it still has queued for IndexedDB (the async write queue is
    //     what makes `add()` non-blocking, and it is exactly what a kill discards);
    //   · `client.flush()` drains a report still ASSEMBLING, which has not reached the durable queue yet —
    //     the last error before a tab is backgrounded is the one most likely to be lost.
    //
    // Neither races the kill: what they buy is that the data is DURABLE, so the next page load recovers and
    // uploads it. A page-hide window is far too short to rely on the network.
    const uninstallPageHideFlush = installPageHideFlush(
      () => {
        // First: the flush below may assemble a report, and `pagehide` fires before visibility reads hidden (#519).
        (options.scheduler as Partial<BackgroundScheduler> | undefined)?.markLeaving?.();
        // Sub-resource rows still waiting out the failed-load hold are written now, so the store commit below keeps them (#831).
        network.resourceTiming?.source.flushHeld();
        void captureStore.flush?.();
        void publicClient.flush(PAGE_HIDE_FLUSH_MS);
      },
      {
        ...(win !== undefined ? { window: win } : {}),
        ...(domDocument !== undefined ? { document: domDocument } : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      },
    );
    armedPageHideFlush = uninstallPageHideFlush;
    // The public client. stop() clears the process Carrier slot so a later launch() starts fresh.
    const stopCoreRaw = client.stop;
    // A stopped client must not start reading permissions or the GPU after the fact.
    const stopCore: typeof stopCoreRaw = (...args) => {
      envCollectionStopped = true;
      releaseFlipWatch?.();
      return stopCoreRaw(...args);
    };
    // WHEN the lock is released: it follows the ONE shared real drain, not any single stop() call. Every
    // stop() leaves a background observer on that drain (a stop(timeout) that gave up still gets its release when
    // the upload finishes), and the caller of a stop() that sees the drain finish releases too; whoever is first
    // releases, once. Instances are distinct (their own lock + IndexedDB prefix), so a relaunch needs no guard.
    let released = false;
    const releaseIfSafe = (): void => {
      if (!released && recoverySettled) {
        released = true;
        coexistence.release();
      }
    };
    // Commit the capture store's queued writes ONCE per stop, however many paths (the caller, the background
    // observer) reach this point: closing IndexedDB under its write queue would lose the queue's tail.
    let storeFlushed: Promise<void> | undefined;
    /** A sink that throws must not turn a background step into an unhandled rejection. */
    const reportSafe = (error: unknown): void => {
      try {
        options.onError?.(error);
      } catch {
        // the host's own sink threw: nothing left to tell
      }
    };
    const flushStore = async (): Promise<void> => {
      try {
        await captureStore.flush?.();
      } catch (error) {
        reportSafe(error);
      }
    };
    const makeDurable = (): Promise<void> => {
      storeFlushed ??= flushStore();
      return storeFlushed;
    };
    let observingDrain = false;
    const observeDrain = (wasLaunched: boolean): void => {
      if (observingDrain) {
        return;
      }
      observingDrain = true;
      stopCore().then(
        async (drained) => {
          if (!drained) {
            return;
          }
          try {
            if (wasLaunched) {
              // A FRESH flush, not the memoized one: a stop(timeout) that gave up memoized its flush
              // BEFORE the drain finished, and the drain's own writes (deferred chunk deletes) must be durable
              // before the connections are released.
              await flushStore();
            }
            await recoveryDone;
            releaseIfSafe();
          } catch (error) {
            reportSafe(error); // a throwing release()/sink is reported, never an unhandled rejection
          }
        },
        /* v8 ignore next -- defensive: the shared drain never rejects (every pipeline flush swallows its failures); the caller's own stop() promise would carry a rejection */
        () => undefined,
      );
    };
    const reportUi = resolved.options;
    // `reportDefaultBugPriority` is a COMMON option: the resolver has already validated it (an invalid value
    // was reported there, naming every severity) and core applies it to every derived bug severity - an
    // `upload()` included. The dialog only needs it to pre-select a severity.
    const defaultSeverity = reportUi.get<SeverityName>(
      BugseeOption.ReportingDefaultBugPriority,
      'high',
    );
    // The public setters: update the Environment (authoritative, in memory), then persist best-effort. The
    // report dialog goes through these too, so what the reporter types survives a reload.
    const clearUserIdentifier = (): void => {
      client.clearUserIdentifier();
      identifierStore.clear(); // always: a value stored by an earlier opted-in launch must be erasable
    };
    const setUserIdentifier = (id: string): void => {
      // `null` / `undefined` / a non-string is "clear" on the mobile SDKs; never store the text "null".
      if (typeof id !== 'string') {
        clearUserIdentifier();
        return;
      }
      client.setUserIdentifier(id);
      if (persistIdentifier) {
        identifierStore.write(id);
      }
    };
    const showReportDialog = createReportDialogLauncher({
      // No DOM (a worker, SSR) → there is nothing to draw on; the launcher then resolves null.
      document: domDocument as Document,
      prepare: () => asInternalClient(client).prepareUpload(),
      isLaunched: () => domDocument !== undefined && client.isLaunched(),
      getUserIdentifier: () => client.getUserIdentifier(),
      setUserIdentifier: (email) => setUserIdentifier(email),
      clearUserIdentifier: () => clearUserIdentifier(),
      sdkVersion: SDK_VERSION,
      emitLifecycleEvent: (eventType, data) =>
        asInternalClient(client).emitLifecycleEvent(eventType, data),
      ui: {
        summaryRequired: reportUi.get(BugseeOption.ReportingUiSummaryRequired, false),
        descriptionRequired: reportUi.get(BugseeOption.ReportingUiDescriptionRequired, false),
        emailRequired: reportUi.get(BugseeOption.ReportingUiEmailRequired, false),
        labelsEnabled: reportUi.get(BugseeOption.ReportingUiLabelsEnabled, false),
        labelsRequired: reportUi.get(BugseeOption.ReportingUiLabelsRequired, false),
        prioritySelectorEnabled: reportUi.get(
          BugseeOption.ReportingUiPrioritySelectorEnabled,
          false,
        ),
        defaultSeverity,
      },
    });
    const publicClient: Bugsee = {
      ...client,
      setUserIdentifier,
      clearUserIdentifier,
      showReportDialog,
      // A departure ends a held report's wait for the replay chunk: flush() is what a page hide calls, and it must find the report
      // assembling (a held one is not in the durable queue yet, and with `persist: false` there is no marker either).
      flush(timeout?: number): Promise<boolean> {
        replayDeparted = true;
        endReplayWait();
        return client.flush(timeout);
      },
      async stop(timeout?: number): Promise<boolean> {
        replayDeparted = true;
        endReplayWait();
        const wasLaunched = client.isLaunched();
        // Release the process slot, but only if it is still OURS: a repeat/late stop() must not evict a
        // client that has since been relaunched.
        const owned = getCarrierClient(carrier) === publicClient;
        if (owned) {
          setCarrierStatus(wasLaunched ? BugseeStatus.Stopping : BugseeStatus.Stopped, carrier);
          clearCarrierClient(publicClient, carrier);
        }
        uninstallPageHideFlush();
        terminationSentinel?.disarm(); // a stop() is a clean exit: no record may outlive it
        asyncOrigins?.stop();
        stopDiskFeed?.();
        stopReplayCheckout?.();
        let drained = false;
        try {
          network.resourceTiming?.source.flushHeld(); // held sub-resource rows are written before the pipeline stops (#831)
          const stopping = stopCore(timeout);
          observeDrain(wasLaunched);
          drained = await stopping;
          return drained;
        } finally {
          // After the drain: a report still being assembled (a logged one waits a task) pulls the profile at assembly.
          selfProfiler?.stop();
          // Make the data durable first (a launched client only: a killed one has no live store to flush).
          if (wasLaunched) {
            await makeDurable();
          }
          // The launch-time dead-sibling scan may still be reading IndexedDB (a quick launch -> stop); closing
          // under it would just make it reopen the connection and leak it. Let it settle first — bounded by
          // the caller's own timeout, since a long recovery upload must not hold up a deadline-bound stop.
          let timer: ReturnType<typeof setTimeout> | undefined;
          const recoveryBound = normalizeTimeout(timeout);
          await (recoveryBound === undefined
            ? recoveryDone
            : Promise.race([
                recoveryDone,
                new Promise<void>((r) => {
                  timer = setTimeout(r, recoveryBound);
                }),
              ]));
          clearTimeout(timer);
          // Let go of the instance liveness lock (this instance now reads as dead, so the NEXT launch can
          // recover any leftovers) and the IndexedDB connections ONLY when that is true: the drain
          // completed (a timed-out drain's upload may still be running here, and another tab that saw this
          // instance as dead would upload it again), the launch recovery has settled (it may still be
          // reading or writing). A killed client is released too: the collector switched it off, so nothing
          // of it is in flight.
          if (drained) {
            releaseIfSafe();
          }
          if (owned && getCarrierStatus(carrier) === BugseeStatus.Stopping) {
            setCarrierStatus(BugseeStatus.Stopped, carrier);
          }
        }
      },
    };

    setCarrierClient(publicClient, carrier);

    // The internal wiring the umbrella needs (everything not already a DI service). The clock/scheduler
    // are intentionally omitted — they are resolvable via client.getService(ClockToken/SchedulerToken).
    const internals: LaunchInternals = {
      baseUrl,
      api,
      transport,
      getEnvironment,
      network,
      appVersion: appIdentity.version,
      appBuild: appIdentity.build,
      deviceId,
      onError: options.onError,
      activeSpanStore: undefined, // the single-slot default is correct here — see the interface note
    };
    return { client: publicClient, internals };
  } catch (error) {
    guard.tornDown = true; // this teardown releases the coexistence itself, after the providers stopped
    // Every step is absorbed on its own (a host-patched listener API can throw from any of them): one failure must neither skip the rest
    // (the lock release included) nor replace the launch's own error.
    const quietly = (step: () => void): void => quietlyReport(step, options.onError);
    quietly(() => asyncOrigins?.stop());
    quietly(() => releaseFlipWatch?.());
    // The providers (input, UI breadcrumbs, ...) were started by `client.launch()` and hold DOM listeners and shared observers: stop the
    // half-built client so a failed launch leaves none behind (#787). Best effort, and the launch's own error is the one thrown.
    envCollectionStopped = true; // the deferred permissions/GPU probe must not run for a launch that failed
    quietly(() => releaseDiskFeed?.());
    quietly(() => selfProfiler?.stop());
    // What the later arming steps put in place goes too, the way stop() takes it down: a sentinel left armed would keep writing its marker for a
    // launch that failed, and a later tab kill would file a false crash report.
    quietly(() => armedSentinel?.disarm());
    quietly(() => armedPageHideFlush?.());
    // A report held on the replay wait must not make the drain below sit out the bound (up to REPLAY_CHUNK_WAIT_MAX_MS) before the lock is
    // released: the departure the public stop() latches, for the same reason (#798).
    quietly(() => {
      replayDeparted = true;
      endReplayWait();
    });
    // Then, in the order stop() uses: halt the providers, commit the capture store's queued writes, let a started recovery settle, and ONLY
    // THEN release the liveness locks + IndexedDB stores (closing them under a write queue or a scan loses its tail / leaks a reopened
    // connection), so a dead launch stops reading as alive to sibling tabs.
    // Each step is absorbed on its own: a stop() or flush() that rejects must not skip the recovery wait, or the release would close the stores
    // under a scan that is still reading them.
    void (async (): Promise<void> => {
      const attempt = async (step: () => unknown): Promise<void> => {
        try {
          await step();
        } catch (stepError) {
          reportGuarded(options.onError, stepError); // told, never thrown: the launch's own error is the one that propagates
        }
      };
      await attempt(() => built?.stop());
      await attempt(() => captureStore.flush?.());
      await attempt(() => armedRecovery); // a recovery reports its own failures; a rejection is still told
      // The last step too: a release() that throws must not become an unhandled rejection.
      quietly(() => coexistence.release());
    })();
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

// The public composition root: the launched client. Equivalent to `(await launchCore(...)).client` —
// `launchCore` additionally surfaces the internal wiring (`LaunchInternals`) that the `bugsee` umbrella
// uses to wire on-by-default extensions; bare `@bugsee/browser` callers use this and never see the internals.
export async function launch(appToken: string, options: BugseeLaunchOptions = {}): Promise<Bugsee> {
  return (await launchCore(appToken, options)).client;
}
