import { fetchTransport } from '@bugsee/browser-utils';
import {
  createAsyncOriginReporting,
  createConsoleInterceptor,
  createHttpErrorDetectionProvider,
  createLogCaptureProvider,
  installNetworkCapture,
  installRejectionOrigins,
} from '@bugsee/capture';
import {
  BUGSEE_SDK_VERSION,
  type BugseeClient,
  BugseeStatus,
  bundledAppIdentity,
  type CaptureStore,
  CaptureStoreToken,
  type Clock,
  COMMON_OPTION_DEFINITIONS,
  clearCarrierClient,
  clientBeingRelaunched,
  createBugseeApi,
  createBundleUploader,
  createClient,
  createDisabledClientForMissingToken,
  createMemoryCaptureStore,
  createPartitionedCaptureStore,
  createServiceContainer,
  createUploadPipeline,
  type DetectedReportLimitOptions,
  defaultScheduler,
  defineService,
  getCarrierClient,
  getCarrierStatus,
  getOrCreateInterceptor,
  getServiceManifests,
  type HttpTransport,
  LAUNCH_DURING_RELAUNCH_MESSAGE,
  type LifecycleEventsListener,
  parseV8Stack,
  type RequestContext,
  resolveAppIdentity,
  resolveFailOnBoolean,
  resolveLaunchOptions,
  resolveMaxPartitions,
  type Scheduler,
  serviceToken,
  setCarrierClient,
  setCarrierLastLaunch,
  setCarrierStatus,
  TransportToken,
  withTransportHeaders,
} from '@bugsee/core';
import { BugseeOption, type RuntimeType } from '@bugsee/protocol';
import {
  describeValue,
  MathFloor,
  MathMax,
  readCallerOptions,
  reportGuarded,
  withGuardedOnError,
} from '@bugsee/util';
import { createEdgeAppIdentity, EDGE_APP_VERSION_HINT, warnToConsole } from './app-identity';
import { createDeferredTimers, retryOnAdd } from './deferred-timers';
import { createEdgeUnhandledRejectionProvider, type EdgeGlobalEvents } from './detection';
import { edgeYield } from './edge-yield';
import { buildEdgeEnvironment } from './environment';
import {
  createEdgeRequestContextStore,
  type EdgeContextStoreLogger,
  type EdgeRequestContextStore,
  type RunScopedStore,
} from './request-context-store';

// The edge composition root — the fetch/memory analog of node's launch,
// stripped for a V8 isolate: NO node:*/DOM, NO durable bundle queue / crash-recovery / IndexedDB (the isolate
// is ephemeral → memory-only), NO window/process detection. It assembles the runtime-agnostic kernel
// (createClient) with the WinterCG fetch transport + an in-memory capture store + the edge environment + the
// run()-only ALS context store, then wires console→log + network (fetch; xhr/ws/sse self-skip absent globals).
// Capture is INCIDENT-DRIVEN: nothing uploads until logException/crash; the upload then completes inside the
// request's `ctx.waitUntil(client.flush())` (the fetch-handler wrapper). The edge context store is
// registered under EdgeContextStoreToken so the wrapper can open a per-request context via `run()`.

const SDK_VERSION = BUGSEE_SDK_VERSION;
const DEFAULT_ENDPOINT = 'https://api.bugsee.com';
// Edge capture buffer ceiling (10 MB on browser/edge).
const DEFAULT_MAX_DATA_SIZE_MB = 10;
// NOTE: there is deliberately no local partition-count default. `resolveMaxPartitions` (core) owns it, and
// a second copy here could drift from the one that actually applies — which is what the doc comment on
// `maxTenantPartitions` promises callers.

const EDGE_OPTION_DEFINITIONS = [
  ...COMMON_OPTION_DEFINITIONS,
  { friendly: 'maxDataSize', key: BugseeOption.MaxDataSize, default: DEFAULT_MAX_DATA_SIZE_MB },
];

/** DI token for the edge request-context store — the fetch-handler wrapper resolves it to open a
 *  per-request context via `run()` (the same instance is also registered as the core ContextProvider). */
export const EdgeContextStoreToken = serviceToken<EdgeRequestContextStore>(
  'edge-request-context-store',
);

/** A report severity / priority name (the `Severity` scale of the report). */
type SeverityLevel = 'verylow' | 'low' | 'medium' | 'high' | 'critical' | 'blocker';

export interface BugseeEdgeLaunchOptions {
  /**
   * The run()-scoped async store backing per-request context. Default: probe `globalThis.AsyncLocalStorage`,
   * degrading to a single-slot fallback when absent.
   *
   * **Supply this on Cloudflare Workers.** `globalThis.AsyncLocalStorage` does NOT exist on `workerd` under
   * any compatibility flag — it is reachable only as an export of `node:async_hooks` — so the probe always
   * misses there and per-request context silently degrades (verified on real workerd). This tier cannot import `node:async_hooks` itself without breaking bundles for
   * deployments that lack `nodejs_compat`, so the store is injected instead:
   *
   * ```ts
   * import { AsyncLocalStorage } from 'node:async_hooks';
   * launch(env.BUGSEE_TOKEN, { asyncLocalStorage: new AsyncLocalStorage() });
   * ```
   */
  asyncLocalStorage?: RunScopedStore<RequestContext>;
  /**
   * Keep each TENANT's capture in its own partition, so an incident uploads only the faulting tenant's
   * data. Set by `@bugsee/cloudflare`, where many Durable Objects for different customers share one
   * isolate and therefore one capture ring — the leak proven on real workerd.
   *
   * Default false on Vercel Edge and plain fetch handlers (single-tenant: partitioning there would be overhead
   * with nothing to separate). `@bugsee/cloudflare` defaults it to TRUE.
   *
   * This option PROTECTS data, so an INVALID value (`'true'`, `1`, `null`, `0`, `''`) is treated as ON and reported
   * through `onError`; only boolean `false` switches it off. On Cloudflare an explicit `false` silently reinstates
   * the cross-tenant leak the default prevents, so `@bugsee/cloudflare` warns about it once per isolate.
   */
  partitionCaptureByTenant?: boolean;
  /**
   * Max TENANT partitions retained when `partitionCaptureByTenant` is on (default 8). The `maxDataSize`
   * budget is DIVIDED across `maxTenantPartitions + 1` rings (the +1 is the unattributed default), so total
   * capture memory stays within `maxDataSize` no matter how many tenants appear.
   *
   * Dividing rather than replicating is deliberate: giving every partition the full budget put 9 x 10 MB
   * against a 128 MB Workers isolate — a measured 116 MB heap ceiling, leaving ~12 MB for the customer's own
   * code.
   */
  maxTenantPartitions?: number;
  /** API origin (no trailing slash). Default https://api.bugsee.com. */
  endpoint?: string;
  /** SDK version reported in the environment. Default the package version. */
  sdkVersion?: string;
  /** app.package_id / app.version / app.build. */
  appId?: string;
  appVersion?: string;
  appBuild?: string;
  /**
   * The host's bindings object (Cloudflare's per-deployment `env`), read for the app identity when
   * `process.env` is empty: `BUGSEE_APP_VERSION` / `BUGSEE_APP_BUILD`, and a `CF_VERSION_METADATA` binding
   * (its `tag` is the version, its `id` the build). Only those keys are read, once, at launch.
   */
  bindings?: Record<string, unknown>;

  /** Capture console output as logs. Default true. */
  captureLogs?: boolean;
  /** Capture network (fetch; xhr/ws/sse/webtransport self-skip where the global is absent). Default true. */
  captureNetwork?: boolean;
  /** Capture request/response bodies (bounded read). Default true. */
  captureNetworkBodies?: boolean;
  /** Max captured request/response body size in bytes. Default 20480. */
  maxNetworkBodySize?: number;
  /** Minimum level of a log record to capture: `error | warning | info | debug | verbose`, or the integer 1-5. Default `verbose`. */
  captureLogsLevel?: 'error' | 'warning' | 'info' | 'debug' | 'verbose' | 1 | 2 | 3 | 4 | 5;
  /** Capture breadcrumbs (`addBreadcrumb`). Default true (mobile defaults to false). */
  captureBreadcrumbs?: boolean;
  /**
   * Apply the built-in network PII sanitizer (URL, headers, bodies, error text). Default true; off ONLY for an
   * explicit `false`. A `setNetworkEventFilter` filter REPLACES it; compose with `getDefaultNetworkSanitizer()`.
   */
  captureNetworkDefaultSanitizer?: boolean;
  /**
   * Report HTTP SERVER errors (status 500-599) of fetch/XHR exchanges as `error` reports, once per session per
   * (method, templated URL, status), severity High, domain `HttpError::Server`. 4xx, transport failures and
   * aborted requests are not reported (mobile parity). Default false.
   */
  detectHttpErrors?: boolean;
  /** Severity a crash report starts with. Default `blocker`. */
  reportDefaultCrashPriority?: SeverityLevel;
  /** Severity an error report starts with. Default `high`. */
  reportDefaultErrorPriority?: SeverityLevel;
  /** Severity a bug report (an `upload()`, a shake, ...) starts with when none is given. Default `high`. */
  reportDefaultBugPriority?: SeverityLevel;
  /** `notify()` batching window in ms (0 = send as soon as the tick ends). Default 0. */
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
  /** Capture a body even when its Content-Type is missing/blank. Default false. */
  captureNetworkBodyWithoutType?: boolean;
  /** Detect global `unhandledrejection` (floating-promise rejections). Default true. */
  detectCrashes?: boolean;
  /**
   * Record where a promise was rejected with a value that is NOT an Error (`Promise.reject('x')`, `reject('x')` in an executor), so the
   * report names the call site instead of just the string. Wraps the isolate's global `Promise` and restores it on `stop()`; stays out
   * when another library already replaced it. Side effect: `new Promise(f).constructor === Promise` is false while the hook is on (the global is a constructor proxy; async functions and `await` are untouched). Only boolean `false` opts out. Default true.
   */
  captureRejectionOrigins?: boolean;

  /** Rolling recording window in seconds. Default 60. */
  maxRecordingTime?: number;
  /** Max captured data kept in the rolling buffer, in megabytes. Default 10. */
  maxDataSize?: number;
  /** Internal-error sink (provider-start / operation failures). Default no-op. */
  onError?: (error: unknown) => void;

  // Edge platform identity — vercel-edge passes 'edge-light'; @bugsee/cloudflare passes 'workers'.
  /** environment.platform.type. Default 'edge-light'. */
  platformType?: RuntimeType;
  /** environment.platform.version. Default '' (edge exposes none). */
  runtimeVersion?: string;

  // Injectable seams (advanced / tests).
  /** HTTP primitive. Default the WinterCG fetch transport. */
  transport?: HttpTransport;
  /** Time source. Default the system clock. */
  clock?: Clock;
  /**
   * Scheduler for the capture-store tick. Default global timers (held until the first handler in workerd's global scope), plus a
   * `yield` that paces report assembly (#749). One you supply is used as given: it paces nothing unless it has a `yield` of its own.
   */
  scheduler?: Scheduler;
  /** Capture store override. Default in-memory. */
  captureStore?: CaptureStore;
  /** Diagnostic logger for the context-store "AsyncLocalStorage unavailable" warning. */
  logger?: EdgeContextStoreLogger;
  /** Global event target for `unhandledrejection` detection; injectable for tests. Default `globalThis`. */
  globalTarget?: EdgeGlobalEvents;
  /** Carrier host for the per-isolate singleton; injectable for tests. Default `globalThis`. */
  carrier?: object;
  /**
   * The application's lifecycle listener (Android `setLifecycleEventsListener`): Launching, Launched,
   * Stopping, Stopped, Blackout*, report events. Installed BEFORE the client launches, so Launching and
   * Launched are observable, and held on the isolate carrier, so a later client sees it too. Also set with
   * `client.setLifecycleEventsListener(...)`. `RelaunchedAfterCrash` is never emitted here: an edge isolate
   * keeps nothing durable, so there is no previous run to find evidence of.
   */
  lifecycleEventsListener?: LifecycleEventsListener;
}

/** The launched edge client — the public edge SDK surface. */
export type Bugsee = BugseeClient;

// Tag every SDK request with X-Bugsee-Internal so the network capture self-skips the SDK's own traffic.
const internalTagged = (transport: HttpTransport): HttpTransport =>
  withTransportHeaders(transport, { 'x-bugsee-internal': '1' });

/** Launch the edge SDK. A per-isolate singleton (a repeat call is ignored). Returns the started client.
 * A `launch()` made WHILE `relaunch()` is replacing the client (during its stop drain) is ignored and its options are dropped; the relaunch's options apply. This function is synchronous and cannot wait, so it returns the client being stopped, which will not record (`logException()` and `upload()` on it are dropped), and tells `onError` so. Use the client `relaunch()` resolves to. */
export function launchEdge(appToken: string, rawOptions: BugseeEdgeLaunchOptions = {}): Bugsee {
  // The application's onError, made safe ONCE: every part of the SDK it is handed to then calls a sink whose throw or rejection is
  // contained, never a raw one.
  // Read ONCE, guarded (review round 19, item 6): `null`, a revoked Proxy or a throwing getter is ignored (what cannot be read is told
  // to `onError`), never thrown out of launch.
  const options = withGuardedOnError(
    readCallerOptions<BugseeEdgeLaunchOptions>('launch', rawOptions),
  );
  // A missing / empty / non-string token must not crash the host at startup: report once, return a disabled client.
  const disabled = createDisabledClientForMissingToken(appToken, options);
  if (disabled !== undefined) {
    return disabled;
  }
  const sdkVersion = options.sdkVersion ?? SDK_VERSION;
  const baseUrl = options.endpoint ?? DEFAULT_ENDPOINT;
  const carrier = options.carrier;

  // A relaunch in progress owns the slot while the old client drains (#326): a synchronous launch cannot wait for it, so it gets
  // the client being replaced back (it records nothing) with its own message, and the relaunch's options apply (Android refuses
  // such a launch).
  const replaced = clientBeingRelaunched<Bugsee>(carrier);
  if (replaced !== undefined) {
    reportGuarded(options.onError, new Error(LAUNCH_DURING_RELAUNCH_MESSAGE));
    return replaced;
  }
  const alreadyLaunched = getCarrierClient<Bugsee>(carrier);
  if (alreadyLaunched !== undefined) {
    reportGuarded(
      options.onError,
      new Error(
        'Bugsee.launch() called more than once in this isolate; the repeat call is ignored',
      ),
    );
    // A repeat launch that ASKED for tenant partitioning gets the first client's store, which may not
    // partition — e.g. `launchEdge(token)` ran first (it is re-exported by @bugsee/cloudflare) and a
    // Durable Object's lazy launcher then reuses it. The generic message above does not name that
    // consequence, and silence here is how the cross-tenant leak comes back.
    if (resolveFailOnBoolean(options.partitionCaptureByTenant, false)) {
      // Guarded: this runs inside launch() against a client we did not create — it may lack the service,
      // be mid-teardown, or be a foreign object someone else placed on the carrier. A throw here would
      // break launch() itself, and the SDK crashing the host app at startup is far worse than the missing
      // warning it replaces.
      let existing: { owners?: () => string[] } | undefined;
      try {
        const store = (alreadyLaunched as unknown as { getService?: (t: unknown) => unknown })
          .getService;
        existing = store?.call(alreadyLaunched, CaptureStoreToken) as
          | { owners?: () => string[] }
          | undefined;
      } catch {
        existing = undefined; // unknown store kind → warn, which is the safe direction
      }
      if (existing?.owners === undefined) {
        reportGuarded(
          options.onError,
          new Error(
            'Bugsee: this launch requested per-tenant isolation but an earlier launch in this isolate ' +
              'created a NON-partitioned client, which is reused. On Cloudflare that means one Durable ' +
              "Object incident can upload another tenant's capture. Launch via @bugsee/cloudflare first, " +
              'or do not call launchEdge directly.',
          ),
        );
      }
    }
    return alreadyLaunched;
  }

  const resolved = resolveLaunchOptions(
    options as unknown as Record<string, unknown>,
    EDGE_OPTION_DEFINITIONS,
    options.onError,
  );

  const services = createServiceContainer();
  services.addService(
    defineService(TransportToken, () => internalTagged(options.transport ?? fetchTransport)),
  );
  const transport = services.getProvider(TransportToken).getImmediate();
  const api = createBugseeApi(transport, { baseUrl, appToken, sdkVersion });
  const uploader = createBundleUploader(transport);
  const uploadPipeline = createUploadPipeline({ api, uploader });

  const appIdentity = resolveAppIdentity(
    { version: options.appVersion, build: options.appBuild },
    [bundledAppIdentity, createEdgeAppIdentity(options.bindings)],
    warnToConsole,
    EDGE_APP_VERSION_HINT,
  );
  const getEnvironment = () =>
    buildEdgeEnvironment({
      sdkVersion,
      platformType: options.platformType ?? 'edge-light',
      ...(options.runtimeVersion !== undefined ? { runtimeVersion: options.runtimeVersion } : {}),
      options: resolved.canonical,
      ...(options.appId !== undefined ? { appId: options.appId } : {}),
      ...(appIdentity.version !== undefined ? { appVersion: appIdentity.version } : {}),
      ...(appIdentity.build !== undefined ? { appBuild: appIdentity.build } : {}),
    });

  const maxRecordingTime = resolved.options.get(BugseeOption.Duration, 60);
  const maxDataSize = resolved.options.get(BugseeOption.MaxDataSize, DEFAULT_MAX_DATA_SIZE_MB);
  // Timers are refused in workerd GLOBAL scope, where the Nuxt/SvelteKit/Astro adapters launch (issue #249):
  // the default scheduler is wrapped so a refused tick is held until the first capture write. A started tick that workerd cancelled with its request is re-armed by the first write after two tick periods without a tick (#302). Any other
  // timer failure goes to `onError` and the tick is dropped (#303). An injected
  // scheduler is the caller's and used as given.
  const deferred =
    options.scheduler === undefined
      ? createDeferredTimers({ ...defaultScheduler, yield: edgeYield }, undefined, options.onError)
      : undefined;
  const scheduler = deferred?.scheduler ?? options.scheduler;
  const memoryStoreOptions = {
    maxRecordingTimeMs: maxRecordingTime * 1000,
    maxDataSizeBytes: maxDataSize * 1024 * 1024,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  };
  // PROTECTS (cross-tenant isolation): only boolean `false`/absent is OFF; any other value (`'true'`, `1`, `null`)
  // fails ON and is reported.
  const partitionByTenant = resolveFailOnBoolean(options.partitionCaptureByTenant, false);
  if (
    options.partitionCaptureByTenant !== undefined &&
    typeof options.partitionCaptureByTenant !== 'boolean'
  ) {
    reportGuarded(
      options.onError,
      new Error(
        `Bugsee: partitionCaptureByTenant expected a boolean, got ${describeValue(options.partitionCaptureByTenant)}; tenant partitioning stays ON`,
      ),
    );
  }
  // The SAME coercion the store applies, so the divisor below and the store's bound can never disagree.
  const maxTenantPartitions = resolveMaxPartitions(options.maxTenantPartitions);
  // A caller-supplied store WINS over the partitioning switch — and that silently reinstates the
  // cross-tenant leak, so say so rather than failing open quietly.
  if (partitionByTenant && options.captureStore !== undefined) {
    reportGuarded(
      options.onError,
      new Error(
        'Bugsee: partitionCaptureByTenant was requested but an explicit captureStore was supplied, so ' +
          'per-tenant isolation is NOT active. On Cloudflare this means one Durable Object incident can ' +
          "upload another tenant's capture. Omit captureStore, or partition it yourself.",
      ),
    );
  }
  const baseCaptureStore =
    options.captureStore ??
    (partitionByTenant
      ? // One ring PER TENANT, with the byte budget DIVIDED across them (+1 for the unattributed default)
        // so total capture memory never exceeds maxDataSize. Partition count is LRU-bounded in the store.
        createPartitionedCaptureStore({
          createPartition: () =>
            createMemoryCaptureStore({
              ...memoryStoreOptions,
              maxDataSizeBytes: MathMax(
                1,
                MathFloor(memoryStoreOptions.maxDataSizeBytes / (maxTenantPartitions + 1)),
              ),
            }),
          maxPartitions: maxTenantPartitions,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : createMemoryCaptureStore(memoryStoreOptions));
  const captureStore =
    deferred === undefined ? baseCaptureStore : retryOnAdd(baseCaptureStore, deferred.retry);

  // The run()-only edge context store: registered under EdgeContextStoreToken (for the fetch wrapper) AND passed as
  // the core ContextProvider (so captures within a request get the contextId/trace stamps).
  const contextStore = createEdgeRequestContextStore({
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.asyncLocalStorage !== undefined ? { storage: options.asyncLocalStorage } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  services.addService(defineService(EdgeContextStoreToken, () => contextStore));

  // Rejection origins (same hook as the browser and node tiers): wrap the isolate's own `Promise` before application code runs.
  const rejectionOrigins = resolveFailOnBoolean(options.captureRejectionOrigins, true)
    ? installRejectionOrigins({
        global: options.globalTarget ?? globalThis,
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
    const client = createClient({
      // Isolate-level state (the lifecycle listener, the blackout flag) lives on the carrier, so the listener is
      // the same one every client of the isolate sees.
      carrier: carrier ?? globalThis,
      // stop releases the carrier slot, so a stopped client must not be restarted in place: a new one
      // comes from `launch(appToken)`.
      restartable: false,
      detectedReportLimit: options.limitDetectedReports,
      ...(options.lifecycleEventsListener !== undefined
        ? { lifecycleEventsListener: options.lifecycleEventsListener }
        : {}),
      isEnabled: resolved.isEnabled,
      launchOptions: resolved.options,
      launchOptionsView: { effective: resolved.canonical, host: resolved.host },
      ...(originReporting !== undefined ? { enrichFrames: originReporting.enrichFrames } : {}),
      services,
      uploadPipeline,
      appToken,
      getEnvironment,
      captureStore,
      contextProvider: contextStore,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      scheduler,
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });

    for (const manifest of getServiceManifests(carrier)) {
      manifest(client);
    }

    // Capture providers: console→log + network. The network umbrella's leaves (fetch/xhr/ws/sse/webtransport)
    // self-skip when their global is absent — on edge only `fetch` is present, so only it activates.
    const consoleInterceptor = getOrCreateInterceptor(
      'console',
      () => createConsoleInterceptor(),
      carrier,
    );
    client.addCaptureProvider(createLogCaptureProvider(consoleInterceptor));
    const captureBodies = resolved.options.get(BugseeOption.CaptureNetworkBodies, true);
    const maxBodyBytes = resolved.options.get(BugseeOption.CaptureNetworkBodySizeLimit, 20480);
    const network = installNetworkCapture({ carrier, captureBodies, maxBodyBytes });
    client.addCaptureProvider(network.provider);
    // HTTP server errors (5xx) → `error` reports (mechanism http-error). Off unless `detectHttpErrors`.
    client.addDetectionProvider(createHttpErrorDetectionProvider(network.interceptor));

    // Detection: the `unhandledrejection` safety net (gated by `detectCrashes` via its controllingOption). It
    // self-skips where the global target has no addEventListener (a non-edge runtime).
    // The recorder lives and dies with the client, even when detection itself is off (`detectCrashes: false`).
    if (rejectionOrigins !== undefined) {
      client.addDetectionProvider({
        name: 'rejection-origin-recorder',
        start: () => undefined,
        stop: () => rejectionOrigins.stop(),
      });
    }
    client.addDetectionProvider(
      createEdgeUnhandledRejectionProvider(
        options.globalTarget ?? (globalThis as EdgeGlobalEvents),
        originReporting,
      ),
    );

    client.launch();

    // The public client. stop() releases the per-isolate carrier slot, but only if it is still OURS: a late
    // stop() must not take the slot from a client that has since been relaunched (as browser/node already do).
    const stopCore = client.stop;
    const publicClient: Bugsee = {
      ...client,
      stop(timeout?: number): Promise<boolean> {
        const owned = getCarrierClient(carrier) === publicClient;
        if (owned) {
          setCarrierStatus(
            client.isLaunched() ? BugseeStatus.Stopping : BugseeStatus.Stopped,
            carrier,
          );
          clearCarrierClient(publicClient, carrier);
        }
        return stopCore(timeout).finally(() => {
          if (owned && getCarrierStatus(carrier) === BugseeStatus.Stopping) {
            setCarrierStatus(BugseeStatus.Stopped, carrier);
          }
        });
      },
    };
    setCarrierClient(publicClient, carrier);
    setCarrierLastLaunch(appToken, options, carrier);
    setCarrierStatus(BugseeStatus.Launched, carrier);
    return publicClient;
  } catch (error) {
    rejectionOrigins?.stop();
    throw error;
  }
}
