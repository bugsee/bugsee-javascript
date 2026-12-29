// launchMain — the Electron main-process entry (the session OWNER). Runs @bugsee/node's full launch (ring +
// bundler + upload pipeline + durable queue + the main's own node capture) and wires the ElectronMainReceiver
// to node's capture store, so every renderer's streamed capture merges into ONE session / one bundle. `electron`
// is taken as an arg (the app passes `require('electron').ipcMain`) so @bugsee/electron has no electron dep.
//
//   import { launchMain } from '@bugsee/electron/main';
//   import { ipcMain } from 'electron';
//   launchMain(appToken, { ipcMain });
import { CaptureStateProducer } from '@bugsee/capture';
import {
  type AppIdentity,
  asInternalClient,
  BlackoutToken,
  CaptureStoreToken,
  clientBeingRelaunched,
  createDisabledClientForMissingToken,
  createDiskPressure,
  createSystemClock,
  createVisualResetGate,
  getCarrierClient,
  resolveFailClosedBoolean,
} from '@bugsee/core';
import {
  type Bugsee,
  type BugseeLaunchOptions,
  createNodeSystemTraceProducers,
  launchCore,
  sanitizeHardwareGpu,
  V8_HEAP_PRODUCER_NAME,
} from '@bugsee/node';
import {
  type BrowserWindowSource,
  electronApplicationTrackerFor,
  electronDisplayTrackerFor,
  electronPowerTrackerFor,
  electronProcessTrackerFor,
  type GpuInfoType,
  type PowerMonitorSource,
  type ScreenSource,
} from '@bugsee/trackers/electron';
import {
  type CrashReporterLike,
  getCrashDumpsDirectory,
  installNativeCrashReporter,
} from './crash-reporter';
/** The subset of Electron's `app` that the SDK needs. */
export interface ElectronAppLike {
  /** `app.getPath('crashDumps')`: where the native crash dumps are read from when `crashReporter` has no `getCrashesDirectory` (Electron 45 has none). Optional. */
  getPath?(name: 'crashDumps'): string;
  /** The app's version (Electron's `app.getVersion()`): used as the reported app version when set. */
  getVersion?(): string;
  on(
    event: 'render-process-gone',
    listener: (
      event: unknown,
      contents: { id?: number },
      details: { reason: string; exitCode?: number },
    ) => void,
  ): unknown;
  /**
   * `child-process-gone` (a GPU/utility process died) is watched ONLY while system events are captured, through the
   * shared ElectronProcessTracker. When `removeListener`/`off` is missing the listener is never attached (it could not
   * be released on `client.stop()`).
   */
  on(event: 'child-process-gone', listener: (event: unknown, details: unknown) => void): unknown;
  /**
   * `browser-window-created` / `web-contents-created` are watched ONLY while system events are captured, through the
   * shared ElectronApplicationTracker (window focus/blur/show/hide and renderer hangs); same release rule as above.
   */
  on(
    event: 'browser-window-created' | 'web-contents-created',
    listener: (event: unknown, created: unknown) => void,
  ): unknown;
  /** Releases the `render-process-gone` handler on `client.stop()`. Optional: when absent the handler cannot be released (guarded, never throws). */
  removeListener?(
    event: 'render-process-gone',
    listener: (
      event: unknown,
      contents: { id?: number },
      details: { reason: string; exitCode?: number },
    ) => void,
  ): unknown;
  removeListener?(
    event: 'child-process-gone' | 'browser-window-created' | 'web-contents-created',
    listener: (event: unknown, details: unknown) => void,
  ): unknown;
  off?(
    event: 'render-process-gone',
    listener: (
      event: unknown,
      contents: { id?: number },
      details: { reason: string; exitCode?: number },
    ) => void,
  ): unknown;
  off?(
    event: 'child-process-gone' | 'browser-window-created' | 'web-contents-created',
    listener: (event: unknown, details: unknown) => void,
  ): unknown;
  /**
   * Electron's `app.getAppMetrics` — optional. When present and system traces are captured, per-process CPU/memory is
   * reported as the `app_metrics` trace (polled by the ElectronProcessTracker; absent fields are omitted, never zero).
   */
  getAppMetrics?(): unknown;
  /**
   * Electron's `app.getGPUInfo` — optional. When present, `getGPUInfo('basic')` is kicked once at launch and
   * the active device's strings (when Electron supplies them) are reported as `environment.hardware.gpu` on
   * every report assembled after it settles. A rejection, or an app without it, just omits the field.
   */
  getGPUInfo?(type: 'basic' | 'complete'): Promise<unknown>;
}

import type { CrashpadSessionMarker } from '@bugsee/core';
import { TraceName } from '@bugsee/protocol';
import { createReplayStreamEncoder } from '@bugsee/replay/stream-encoder';
import {
  NumberIsFinite,
  readCallerOptions,
  reportGuarded,
  reportOncePerMessage,
  withGuardedOnError,
} from '@bugsee/util';
import {
  type ControlSenderLike,
  createElectronMainControl,
  type IpcMainControlLike,
} from './main-control';
import {
  createDialogTime,
  exceptionListeners,
  findElectronErrorListener,
  installMainErrorDialog,
  watchdogOutsideDialog,
} from './main-error-dialog';
import { createElectronMainReceiver, type IpcMainLike } from './main-receiver';
import { createElectronNativeCrashSource, createNodeCrashDumpFs } from './native-crash-source';
import {
  createPixelVideoController,
  encodePixelVideo,
  type PixelVideoController,
} from './pixel-video-controller';
import { createRendererGoneHandler } from './renderer-gone';
import { type RendererGoneIncident, RendererIncidentProvider } from './renderer-incident-provider';
import { createElectronSystemEventsSource } from './system-events';
import { createElectronSystemTraceProducers } from './system-traces';
import { ELECTRON_MAIN_HEAP_TRACES } from './trace-tables';
import type { VideoCaptureSource } from './video-capture';

/** The node `launchCore` shape, injectable for tests. */
type NodeLaunch = typeof launchCore;

/** What launch hands a `video.source` factory. */
export interface VideoSourceEnv {
  /** The key window's bounds (a rectangle), or undefined when there is none. Never throws. */
  keyWindowBounds(): unknown;
}

/** Opt-in pixel-capture video. The app supplies a source built with its Electron/DOM specifics (e.g.
 *  `createCapturePageVideoSource` over `webContents.capturePage`, `createDisplayVideoSource` (one composed video per display),
 *  and/or a `MediaRecorder` source — they can
 *  be composed into one source). rrweb DOM-replay stays the DEFAULT and rides the renderer streaming path. */
export interface VideoLaunchOptions {
  /**
   * The pixel-video capture source, or a factory that builds it. A factory is called once, during launch, with the
   * launch tracker's key window (`keyWindowBounds`, the same source the `displays` trace uses): pass it on as
   * `electronDisplays(screen, BrowserWindow, env.keyWindowBounds)` so video display 0 and trace display 0 agree.
   */
  source: VideoCaptureSource | ((env: VideoSourceEnv) => VideoCaptureSource);
  /** macOS Screen-Recording (TCC) permission gate — resolves false → inert. Default granted. */
  hasPermission?: () => boolean | Promise<boolean>;
}

export interface LaunchMainOptions extends BugseeLaunchOptions {
  /** Electron's `ipcMain` (the app passes `require('electron').ipcMain`). Drives both the inbound capture
   *  receiver (renderer→main) and the outbound control channel (main→renderer). */
  ipcMain: IpcMainLike & IpcMainControlLike;
  /**
   * Electron's `app` — when provided, `render-process-gone` is watched so a renderer killed before it could
   * forward anything (OOM, native crash) still produces an incident on this session. Injected like
   * `ipcMain`, so @bugsee/electron keeps no electron dependency.
   */
  app?: ElectronAppLike;
  /**
   * The `app.getGPUInfo` argument used for `environment.hardware.gpu`. Default `'basic'`. `'complete'` is
   * expected to carry `auxAttributes.glRenderer`/`glVendor`/`glVersion` (more useful names) but is heavier.
   * VERIFIED on Electron 44.9.3 (macOS arm64): `'basic'` yields no vendor/renderer strings, so `hardware.gpu` is
   * absent (never guessed); `'complete'` yields `vendorString`/`deviceString`/`glVersion` and a ~3 KB
   * `glExtensions` string (under the 8192 cap). Pass `'complete'` for the GL strings (the default stays `'basic'`;
   * that choice is an open owner decision, docs/PROGRESS.md). A usable result is kept for the life of the `app` object; a later launch (after
   * `client.stop()`) asks again when the earlier read rejected or returned nothing usable, or when it asks for a
   * different type (a failed re-ask keeps the earlier usable value).
   */
  gpuInfoType?: GpuInfoType;
  /**
   * Electron's `powerMonitor` — optional. When present and system events are captured, `power_suspend`/`power_resume`/
   * `power_lock`/`power_unlock`/`power_ac`/`power_battery` are recorded on `events.system`, and (system traces on)
   * `thermal_state` (macOS) and `cpu_speed_limit` (macOS, Windows) are traced. Absent: that domain is off.
   */
  powerMonitor?: PowerMonitorSource;
  /**
   * Electron's `screen` — optional. When present, `display_added`/`display_removed`/`display_metrics_changed` are recorded
   * on `events.system` (system events on) and the `displays` list is traced (system traces on). Absent: off.
   * Pass it only after `app` is ready (Electron throws if `screen` is touched earlier).
   */
  screen?: ScreenSource;
  /**
   * Electron's `BrowserWindow` class — optional. With `app`, windows that exist when system events start are tracked
   * for `window_*`/`renderer_*` events too (windows created later are always tracked through `app`).
   */
  BrowserWindow?: BrowserWindowSource;
  /**
   * Record `window_*` / `renderer_*` events (default `true`). They are ON whenever `app` is passed (and system events are
   * captured), which adds two `app` listeners for windows (`browser-window-created` for focus and for show/hide) and one `web-contents-created`;
   * pass `false` to opt out of the EVENTS (any non-boolean value is OFF and reported). It does NOT opt out of key-window tracking: when `screen` is
   * passed, the `displays` trace needs the focused/moved window, so the application tracker still arms its `windowFocus` and `windowMoved`
   * stages, i.e. two `browser-window-created` listeners and focus/blur/moved/closed listeners on every window even with this option `false`
   * (with window events on AND `screen` passed, `app` carries three `browser-window-created` listeners).
   */
  captureWindowEvents?: boolean;
  /** Electron's `crashReporter` — when provided, native minidumps are captured, session-correlated. */
  crashReporter?: CrashReporterLike;
  /** Extra params attached to native crash minidumps (merged under the session correlation). */
  crashReporterExtra?: Record<string, string>;
  /** Opt-in pixel-capture video. Omit for the rrweb-replay default. */
  video?: VideoLaunchOptions;
  /** Test seam: the node launch fn (default @bugsee/node `launchCore`). */
  launch?: NodeLaunch;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

/** Merges identity sources field by field: the first source with a usable value for a field wins it. */
const chainAppIdentity =
  (first: (() => AppIdentity | undefined) | undefined, second: () => AppIdentity) =>
  (): AppIdentity => {
    let primary: AppIdentity | undefined;
    try {
      primary = first?.();
    } catch {
      primary = undefined;
    }
    let fallback: AppIdentity = {};
    try {
      fallback = second();
    } catch {
      // `app.getVersion()` can throw before the app is ready; the version is simply unknown then.
    }
    const version = text(primary?.version) ?? text(fallback.version);
    const build = text(primary?.build) ?? text(fallback.build);
    return {
      ...(version !== undefined ? { version } : {}),
      ...(build !== undefined ? { build } : {}),
    };
  };

/**
 * The id of the window that owns a renderer's webContents: Electron's `BrowserWindow.fromWebContents`, else the contents' own
 * `getOwnerBrowserWindow()` (a BrowserView / WebContentsView). Undefined resolver: this `BrowserWindow` cannot say, so the
 * key-window rule is off. A resolver answers undefined for a webContents with no owning window or no numeric id; the control
 * manager then treats that renderer as key (an unplaceable renderer is never silenced).
 */
function ownerResolver(
  BrowserWindow: BrowserWindowSource | undefined,
  onError: ((error: unknown) => void) | undefined,
): ((sender: ControlSenderLike) => number | undefined) | undefined {
  let resolve: ((contents: unknown) => unknown) | undefined;
  try {
    resolve = BrowserWindow?.fromWebContents?.bind(BrowserWindow);
  } catch (error) {
    reportGuarded(onError, error); // a host object that throws on the property read: the rule is simply off
    return undefined;
  }
  if (typeof resolve !== 'function') return undefined;
  const fromWebContents = resolve;
  const idOf = (win: unknown): number | undefined => {
    const id = (win as { id?: unknown } | null | undefined)?.id;
    return typeof id === 'number' && NumberIsFinite(id) ? id : undefined;
  };
  return (sender) =>
    idOf(fromWebContents(sender)) ??
    // a BrowserView / WebContentsView may not resolve through the static lookup: ask the contents for its owner window
    idOf((sender as { getOwnerBrowserWindow?: () => unknown }).getOwnerBrowserWindow?.());
}

/** An `ipcMain` that listens nowhere: what the receiver and the control manager get when the application's is unusable. */
const INERT_IPC_MAIN: IpcMainLike & IpcMainControlLike = {
  on: () => {},
  removeListener: () => {},
};

/** `ipcMain` when it can be listened on (`on` and `removeListener` are functions, read guarded), else undefined. */
function usableIpcMain(ipcMain: unknown): (IpcMainLike & IpcMainControlLike) | undefined {
  try {
    const candidate = ipcMain as Partial<IpcMainLike> | null | undefined;
    return typeof candidate?.on === 'function' && typeof candidate.removeListener === 'function'
      ? (ipcMain as IpcMainLike & IpcMainControlLike)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Launch Bugsee in the Electron main process: it owns the session and merges all renderers' capture. */
export function launchMain(appToken: string, rawOptions: LaunchMainOptions): Bugsee {
  // The application's onError, made safe ONCE: every part of the SDK it is handed to then calls a sink whose throw or rejection is
  // contained, never a raw one.
  // Read ONCE, guarded (review round 19, item 6): `null`, a revoked Proxy or a throwing getter is ignored (what cannot be read is told
  // to `onError`), never thrown out of launchMain.
  const options = withGuardedOnError(
    readCallerOptions<LaunchMainOptions>('launchMain', rawOptions) as LaunchMainOptions,
  );
  // A missing / empty / non-string token: report once and hand back a disabled client BEFORE any Electron wiring is built
  // (trackers, receiver, crash reporter), so nothing is armed for a session that cannot exist. With a client already
  // on the carrier this is a no-op and the repeat-launch path below handles it.
  const disabled = createDisabledClientForMissingToken(appToken, options);
  if (disabled !== undefined) {
    return disabled;
  }
  const {
    ipcMain,
    app,
    powerMonitor,
    screen,
    BrowserWindow,
    captureWindowEvents,
    gpuInfoType,
    crashReporter,
    crashReporterExtra,
    video,
    launch,
    ...nodeOptions
  } = options;

  // The Electron app knows its own version (package.json of the packaged app); offer it behind any source
  // the caller supplied, which is asked first.
  if (app?.getVersion !== undefined) {
    nodeOptions.appIdentitySource = chainAppIdentity(nodeOptions.appIdentitySource, () => ({
      version: app.getVersion?.(),
    }));
  }

  // The renderers' rrweb replay arrives here as records, one lane per window: building `replay.bin` needs the replay's stream
  // encoder, which also splits the type into one member per window lane (a type without an encoder is written merged). The
  // encoder alone is imported (no rrweb in main). A caller's own encoder wins.
  nodeOptions.streamEncoders = {
    replay: createReplayStreamEncoder(),
    ...nodeOptions.streamEncoders,
  };

  // Opt-in pixel video: build the permission-gated controller and forward its report-time snapshot +
  // the `video` binary encoder into the node launch (merged with any the caller passed directly).
  let videoController: PixelVideoController | undefined;
  if (video !== undefined) {
    // The controller needs the client's blackout state, which exists only after the node launch below, so it
    // is built there; until then a report snapshot simply carries no video (it cannot be reported on
    // before the launch returns anyway).
    nodeOptions.reportSnapshots = [
      ...(nodeOptions.reportSnapshots ?? []),
      async (now: number) => (await videoController?.snapshot(now)) ?? [],
    ];
    nodeOptions.fileEncoders = { ...nodeOptions.fileEncoders, video: encodePixelVideo };
  }

  // Native-crash harvesting (Electron/Crashpad): when a crashReporter is provided, wire its crash-dumps
  // directory into the node launch so it persists a crashpad-session marker at START and, on the NEXT
  // launch, harvests + session-stitches a dead run's `.dmp`s. The
  // reporter itself is started (uploadToServer:false) AFTER launch, below.
  // Hoisted so the render-process-gone handler can claim dumps through the SAME seam the next-launch
  // recovery uses — a claim here is what stops recovery re-reporting the crash.
  let nativeCrashSource: ReturnType<typeof createElectronNativeCrashSource> | undefined;
  let nativeDumpDir: string | undefined;
  if (crashReporter !== undefined) {
    const dumpDir = getCrashDumpsDirectory(crashReporter, app);
    if (dumpDir !== undefined) {
      nativeCrashSource = createElectronNativeCrashSource({ fs: createNodeCrashDumpFs() });
      nativeDumpDir = dumpDir;
      nodeOptions.nativeCrash = { source: nativeCrashSource, dumpDir };
    }
  }

  // The Electron PROCESS tracker (`@bugsee/trackers/electron`): the one per-`app` singleton that owns everything the
  // `app` object can say about the app's processes, and so feeds ALL of the following (this file is composition):
  //  - the `app_metrics` trace (a producer subscribed to its `appMetrics` stage);
  //  - the `child_process_gone` system event (the lazy mux subscribes to its `childProcessGone` stage);
  //  - `environment.hardware.gpu` (its once-only `getGPUInfo` read, below).
  // Without an `app` there is nothing to read, so there is no tracker and none of it is wired. The SAME is true of a
  // REPEAT call: `launchCore` returns the running client untouched, but building the tracker (or the node producers)
  // first would rebind the shared trackers' onError/scheduler and tear down the live launch's timer and listener. So a
  // repeat is detected up front (the carrier already holds a client, exactly `launchCore`'s own test) and touches
  // nothing.
  // A launch made while a relaunch is replacing the client (the stop freed the slot) is a repeat too: node hands it the stopping client back.
  const repeat =
    getCarrierClient(nodeOptions.carrier) !== undefined ||
    clientBeingRelaunched(nodeOptions.carrier) !== undefined;
  const tracker =
    app !== undefined && !repeat
      ? electronProcessTrackerFor(
          {
            app,
            ...(nodeOptions.scheduler !== undefined ? { scheduler: nodeOptions.scheduler } : {}),
          },
          nodeOptions.onError,
        )
      : undefined;
  // The DOMAIN trackers (power / display / application windows) follow the same rule: built THROUGH their registry
  // accessors, once per injected object, never on a repeat call, and absent when their Electron object was not injected.
  const power =
    powerMonitor !== undefined && !repeat
      ? electronPowerTrackerFor({ powerMonitor }, nodeOptions.onError)
      : undefined;
  // Default ON; fail closed like the other capture switches: anything but a boolean is OFF, and reported.
  const windowEvents = resolveFailClosedBoolean(captureWindowEvents, true);
  if (captureWindowEvents !== undefined && typeof captureWindowEvents !== 'boolean') {
    reportGuarded(
      nodeOptions.onError,
      new TypeError('captureWindowEvents must be a boolean: window events are OFF'),
    );
  }
  // ONE shared application tracker serves two jobs: the `window_*`/`renderer_*` EVENTS (gated by `captureWindowEvents`) and
  // the KEY window (focused, else most recently focused, else first created) that decides which display is `displays` id 0
  // and re-reads the list on focus/move. The key-window job needs the tracker whenever `screen` is injected, independent
  // of `captureWindowEvents` (which only governs the events below). The same key window decides which RENDERER writes the
  // per-window traces (below), which needs the tracker whenever `BrowserWindow` is injected.
  const appTracker =
    app !== undefined &&
    !repeat &&
    (windowEvents || screen !== undefined || BrowserWindow !== undefined)
      ? electronApplicationTrackerFor(
          { app, ...(BrowserWindow !== undefined ? { BrowserWindow } : {}) },
          nodeOptions.onError,
        )
      : undefined;
  const application = windowEvents ? appTracker : undefined;
  const display =
    screen !== undefined && !repeat
      ? electronDisplayTrackerFor(
          {
            screen,
            ...(appTracker !== undefined
              ? { keyWindowBounds: () => appTracker.keyWindowBounds() }
              : {}),
          },
          nodeOptions.onError,
        )
      : undefined;
  const hasElectronTrackers = [tracker, power, display, application].some((t) => t !== undefined);

  // The `capture` trace (C7): main writes it, and only while it HAS visual capture (opt-in pixel video: a renderer's
  // rrweb replay is the renderer's own and streams up, but the trace names the session's state, which main owns).
  // `active`/`blackout` are written once the controller is really running (below); the disk states follow the SAME
  // DiskPressure the node launch feeds from `statfs` of the data dir (its disk-protection feed; the STATES are the `captureDiskSpace` telemetry, so the pressure is shared only then). They describe main's own on-disk store (renderer replay/log/network); the pixel video is never persisted, so "video stops reaching disk" does not apply to it. Not on a repeat call
  // (it would never be started); under the legacy sampler (which replaces the producer list) it is simply never added.
  const diskPressure =
    nodeOptions.captureDiskSpace === true && nodeOptions.diskProtection !== false && !repeat
      ? createDiskPressure({
          ...(nodeOptions.onError !== undefined ? { onError: nodeOptions.onError } : {}),
        })
      : undefined;
  if (diskPressure !== undefined) {
    nodeOptions.diskPressure = diskPressure;
  }
  const captureState = video !== undefined && !repeat ? new CaptureStateProducer() : undefined;
  if (captureState !== undefined && diskPressure !== undefined) {
    captureState.bindPressure(diskPressure);
  }

  // The trace names main will actually WRITE, which the handshake tells every renderer not to write (one writer per name per
  // session): `displays` with a screen, `capture` with pixel video, and its own V8 heap unless the caller replaces the node
  // producer set. Nothing at all when the legacy sampler replaces the producers or system traces are off.
  // main writes its heap when the node set is in use (the default) or the caller's own set contains the `v8-heap` producer
  // (the pattern `createNodeSystemTraceProducers()` recommends); a set without it never writes `ram_js_heap_*`
  const writesHeap =
    nodeOptions.systemTraceProducers === undefined ||
    nodeOptions.systemTraceProducers.some((p) => p.name === V8_HEAP_PRODUCER_NAME);
  const writesTraces =
    nodeOptions.systemMetricsSampler === undefined &&
    resolveFailClosedBoolean(nodeOptions.captureSystemTraces, true);

  // Trace producers: `systemTraceProducers` REPLACES the node defaults when supplied, so pass the node set (the caller's,
  // else the default one wired to this launch's scheduler/onError) PLUS the Electron producers. The node producers keep
  // `process_memory_*`/`cpu_*`/`event_loop_*` for the process that owns the session; the Electron ones only add names the
  // node set never emits (`app_metrics`, `displays`, `thermal_state`, `cpu_speed_limit`). Not built when the legacy `systemMetricsSampler` replaces
  // the producer list (they would never start).
  if (
    (tracker !== undefined ||
      display !== undefined ||
      power !== undefined ||
      captureState !== undefined) &&
    nodeOptions.systemMetricsSampler === undefined
  ) {
    nodeOptions.systemTraceProducers = [
      ...(nodeOptions.systemTraceProducers ??
        createNodeSystemTraceProducers({
          ...(nodeOptions.scheduler !== undefined ? { scheduler: nodeOptions.scheduler } : {}),
          ...(nodeOptions.onError !== undefined ? { onError: nodeOptions.onError } : {}),
        })),
      ...createElectronSystemTraceProducers({
        ...(tracker !== undefined ? { process: tracker } : {}),
        ...(display !== undefined ? { display } : {}),
        ...(power !== undefined ? { power } : {}),
        ...(screen !== undefined && appTracker !== undefined ? { application: appTracker } : {}),
        ...(nodeOptions.scheduler !== undefined ? { scheduler: nodeOptions.scheduler } : {}),
      }),
      ...(captureState !== undefined ? [captureState] : []),
    ];
  }

  // System events: ONE `events.system` provider exists, so the node events source is wrapped by a LAZY mux that adds
  // `child_process_gone`, `power_*`, `display_*`, `window_*` and `renderer_(un)responsive`. The mux attaches (inner node
  // handlers + every Electron listener) only when the provider subscribes, i.e. only while `captureSystemEvents` is on,
  // and releases all of them on `client.stop()`. A caller-supplied wrapper is applied first (it sees the plain node
  // source), ours wraps its result.
  if (hasElectronTrackers) {
    const callerWrap = nodeOptions.wrapSystemEventsSource;
    nodeOptions.wrapSystemEventsSource = (inner) =>
      createElectronSystemEventsSource(
        callerWrap === undefined ? inner : callerWrap(inner),
        {
          ...(tracker !== undefined ? { process: tracker } : {}),
          ...(power !== undefined ? { power } : {}),
          ...(display !== undefined ? { display } : {}),
          ...(application !== undefined ? { application } : {}),
        },
        nodeOptions.onError,
      );
  }

  // GPU for environment.hardware.gpu: the tracker's settled GPU is read LIVE by the node environment builder on every
  // assemble (so a GPU that settles after launch lands on the next report); the read is only REQUESTED once this
  // launch is known to be the first (below). Precedence is FIELD-WISE: the tracker's fields, overridden by
  // whatever non-empty string fields a caller-supplied `hardwareExtras` gives (so a caller that supplies only
  // `gl_version` keeps the tracker's vendor/renderer). A caller gpu that cleans up to nothing, or a caller that
  // throws (reported), leaves the tracker's GPU untouched.
  // RELAUNCH: `@bugsee/node`/the umbrella do export `relaunch()`, and it is not Electron-aware. `hardwareExtras` is a KEPT
  // relaunch option, so a relaunch keeps THIS wrapper (closing over the tracker) and `hardware.gpu` keeps being served
  // (stop() does not clear it; a GPU that had not yet resolved is not re-requested). `systemTraceProducers` and
  // `wrapSystemEventsSource` are RESET options, so a relaunched client has the plain node producers and events source:
  // every Electron trace and event (`app_metrics`, `displays`, `thermal_state`, `cpu_speed_limit`, `child_process_gone`,
  // `power_*`, `display_*`, `window_*`, `renderer_*`) stops until `launchMain` is called again (the carrier client must be cleared by a stop for
  // that, as for any launch).
  const callerExtras = nodeOptions.hardwareExtras;
  const reportExtrasOnce = reportOncePerMessage(nodeOptions.onError);
  nodeOptions.hardwareExtras = () => {
    const gpu = tracker?.current('gpu');
    const cached = gpu === undefined ? undefined : { gpu };
    if (callerExtras === undefined) return cached;
    try {
      const own = sanitizeHardwareGpu(callerExtras()?.gpu);
      return own === undefined ? cached : { gpu: { ...cached?.gpu, ...own } };
    } catch (error) {
      reportExtrasOnce(error); // a throwing caller extra is polled on every report: tell the host once
      return cached;
    }
  };

  // Main's store is the one with the byte cap, and the renderers' recorders stream into it. When it sheds every replay base
  // the renderers are told to take a fresh full snapshot (control `checkout`); without that the stream has no base until a
  // renderer's next periodic checkout. Paced by the same backoff the browser applies to its own store, and released by stop.
  let checkoutRenderers: ((windowId?: number) => void) | undefined;
  let mainControl:
    | { readonly rendererCount: number; hasRenderer(windowId: number): boolean }
    | undefined;
  const callerReset = nodeOptions.onVisualReset;
  const resetClock = nodeOptions.clock ?? createSystemClock();
  const gateReset = createVisualResetGate({
    now: () => resetClock.monotonicNow(),
    // Nobody to tell (no renderer has said hello yet, or none is left): the reset must not spend the backoff budget.
    ready: () => (mainControl?.rendererCount ?? 0) > 0,
    restart: () => checkoutRenderers?.(),
  });
  // A window's lane (its webContents id as text) is paced on its own, so one window backing off never delays another.
  const windowGates = new Map<string, () => void>();
  const gateWindow = (lane: string): (() => void) => {
    let gate = windowGates.get(lane);
    if (gate === undefined) {
      const windowId = Number(lane);
      gate = createVisualResetGate({
        now: () => resetClock.monotonicNow(),
        ready: () => mainControl?.hasRenderer(windowId) === true,
        restart: () => checkoutRenderers?.(windowId),
      });
      windowGates.set(lane, gate);
    }
    return gate;
  };
  nodeOptions.onVisualReset = (lane?: string): void => {
    try {
      callerReset?.(...(lane === undefined ? [] : [lane])); // the caller's own callback keeps working, and cannot cost the restart
    } catch (error) {
      reportGuarded(nodeOptions.onError, error);
    }
    if (lane === undefined) {
      gateReset();
    } else {
      gateWindow(lane)();
    }
  };

  // Electron's own `uncaughtException` listener, found before the SDK adds any (see `installMainErrorDialog`). The main process
  // only: in any other Electron process there is no dialog to lose.
  const proc: object = nodeOptions.process ?? (globalThis as { process?: object }).process ?? {};
  const electronsListener =
    (proc as { type?: unknown }).type === 'browser' ? findElectronErrorListener(proc) : undefined;
  const listenersBefore = electronsListener === undefined ? [] : exceptionListeners(proc);
  // While the dialog is open the main process is blocked: hang detection must not report that.
  const dialogTime = electronsListener === undefined ? undefined : createDialogTime();
  if (dialogTime !== undefined) {
    nodeOptions.hangWatchdogFactory = watchdogOutsideDialog(
      dialogTime,
      nodeOptions.hangWatchdogFactory,
    );
  }

  const { client, internals } = (launch ?? launchCore)(appToken, nodeOptions);

  // `internals` is present only on the FIRST launch (the SDK is a per-process singleton); a repeat launch
  // returns the already-wired client untouched (nothing above bound the shared trackers for it, see `repeat`), so all
  // Electron wiring hangs off the first-launch internals.
  if (internals === undefined) {
    return client;
  }

  tracker?.requestGpuInfo(gpuInfoType);

  // The main client's blackout: the one state the whole session follows (renderers and pixel video).
  const blackout = client.getService(BlackoutToken);

  // Start pixel capture (async permission check; a report before it's active just carries no video). The
  // controller follows the blackout: frames stop, the ring is cleared, and snapshots are empty for the span.
  // A host factory runs HERE, after the client is registered: a throw must not abort the Electron wiring below (receiver,
  // control, crash reporter, wrapped stop), and a retry cannot repair it (a second launch sees a repeat). So it is reported
  // and the launch simply has no pixel video.
  let videoSource: VideoCaptureSource | undefined;
  if (video !== undefined) {
    try {
      videoSource =
        typeof video.source === 'function'
          ? video.source({ keyWindowBounds: () => appTracker?.keyWindowBounds() })
          : video.source;
    } catch (error) {
      reportGuarded(nodeOptions.onError, error);
    }
  }
  if (video !== undefined && videoSource !== undefined) {
    videoController = createPixelVideoController({
      source: videoSource,
      blackout,
      ...(video.hasPermission !== undefined ? { hasPermission: video.hasPermission } : {}),
      ...(nodeOptions.onError !== undefined ? { onError: nodeOptions.onError } : {}),
    });
    const controller = videoController;
    captureState?.bindBlackout(blackout);
    void controller.start().then(() => {
      captureState?.setVisualCapture(controller.isActive());
    });
  }

  // Merge every renderer's streamed capture into the main process's own store (resolved from the client's DI).
  const store = client.getService(CaptureStoreToken);

  // The main-side submit path for renderer incidents. Registering this is what makes the feature
  // LIVE: renderers no longer upload locally, so without a join here every renderer incident is silently
  // destroyed while the app is told it was delivered — strictly worse than the defect
  // it fixes.
  // What its per-window budget drops is told to the client's flood control, so it is noted on the next detected report sent.
  const incidents = new RendererIncidentProvider({
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    onDropped: (count, reason) => asInternalClient(client).noteDroppedUpstream(count, reason),
  });
  client.addDetectionProvider(incidents);

  // The renderers' channel. Without a usable `ipcMain` (absent, or one that cannot be read) the main process still runs its own capture,
  // and says so once: the receiver and the control manager are handed an inert one instead of throwing out of launchMain.
  const ipc = usableIpcMain(ipcMain);
  if (ipc === undefined) {
    reportGuarded(
      nodeOptions.onError,
      new TypeError(
        'launchMain: `ipcMain` is missing or unusable: renderer capture is not received',
      ),
    );
  }
  const channel = ipc ?? INERT_IPC_MAIN;

  const receiver = createElectronMainReceiver({
    ipcMain: channel,
    store,
    onReport: (report, windowId) => incidents.submitForwarded(report, windowId),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  receiver.start();

  let releaseGone: (() => void) | undefined;
  // A renderer killed before it could forward anything (OOM, native crash). Claims the Crashpad
  // minidump so the LIVE incident carries it; falls back to capture + reason when none arrives.
  if (app !== undefined) {
    const marker =
      nativeCrashSource !== undefined && nativeDumpDir !== undefined
        ? ({
            session: internals.api.sessionId,
            dumpDir: nativeDumpDir,
          } as unknown as CrashpadSessionMarker)
        : undefined;
    const goneHandler = createRendererGoneHandler({
      marker: () => marker,
      // Omitted when there is no crashReporter: no dump dir means nothing to claim, and the handler then
      // reports capture + reason. (A literal empty-source fallback here was dead code — `marker` is
      // undefined in exactly the same case, so it could never be consulted.)
      ...(nativeCrashSource !== undefined ? { source: nativeCrashSource } : {}),
      submit: (incident: RendererGoneIncident) => incidents.submitGone(incident),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    const onGone = (
      _event: unknown,
      contents: { id?: number },
      details: { reason: string; exitCode?: number },
    ): void => {
      // The process is dead but its webContents object is not destroyed: stop addressing it (a reload's new
      // frame says hello again and rejoins). Without this the main process kept sending into a disposed frame.
      // Read guarded, numbers only (round 22): this runs inside the APP's emit, so an unreadable `contents` must not
      // throw out of it, and a non-number id names no window.
      let id: number | undefined;
      try {
        const raw = contents?.id;
        id = typeof raw === 'number' ? raw : undefined;
      } catch {
        id = undefined;
      }
      if (id !== undefined) {
        control.rendererGone(id);
      }
      void goneHandler.handle(id ?? -1, details);
    };
    app.on('render-process-gone', onGone);
    // Released in the wrapped stop (idempotent). Verified on real Electron 44.9.3: without this the app's
    // listener count stayed raised after `client.stop()` and stacked on every relaunch.
    releaseGone = (): void => {
      releaseGone = undefined;
      const remover = (app.removeListener ?? app.off) as
        | ((event: 'render-process-gone', listener: typeof onGone) => unknown)
        | undefined;
      remover?.call(app, 'render-process-gone', onGone);
    };
  }

  // The KEY window (spec "Several windows in one session"): only its renderer writes the per-window traces (`url`, ...), so
  // every `session` reply states whether a renderer is the key one and `keyWindowChanged()` tells the renderers whose answer
  // moves. It needs the application tracker (the key rule) and `BrowserWindow.fromWebContents` (which window owns a renderer);
  // without either every renderer stays key, as before.
  const ownerOf =
    appTracker !== undefined ? ownerResolver(BrowserWindow, nodeOptions.onError) : undefined;
  let known: ReadonlySet<number> | null = null;
  const keyWindow =
    ownerOf === undefined
      ? undefined
      : {
          currentId: () => appTracker?.keyWindowId(),
          // The window list is read ONCE per evaluation (not once per renderer): `known` is that snapshot.
          beginEvaluation: () => {
            known = appTracker?.windowIds() ?? null;
          },
          // An owner the BrowserWindow list does not contain (a renderer hosted in a `BaseWindow`: `fromWebContents` and
          // `getOwnerBrowserWindow()` answer its id, `getAllWindows()` omits it and its creation fires no
          // `browser-window-created`) cannot be compared with the key window: unplaceable, so key.
          ownerId: (sender: ControlSenderLike) => {
            const id = ownerOf(sender);
            return id !== undefined && known?.has(id) ? id : undefined;
          },
        };
  const control = createElectronMainControl({
    ipcMain: channel,
    // A window that closed produces no more replay: its lane leaves the store once its data is out of the window.
    onRendererLeft: (id) => store.retireLane?.(String(id)),
    sessionId: internals.api.sessionId,
    ...(keyWindow !== undefined ? { keyWindow } : {}),
    ...(nodeOptions.onError !== undefined ? { onError: nodeOptions.onError } : {}),
    // A renderer that says hello mid-blackout is told in its session reply and starts dark.
    isBlackout: () => blackout.isActive(),
    // What main actually writes (see `writesTraces`): every renderer is told in its handshake reply and must not write it.
    hostOwnedTraces: !writesTraces
      ? []
      : [
          ...(display !== undefined ? [TraceName.DISPLAYS] : []),
          ...(captureState !== undefined ? [TraceName.CAPTURE] : []),
          // information for other hosts: an Electron renderer ignores the heap part (it never writes `ram_js_heap_*`)
          ...(writesHeap ? ELECTRON_MAIN_HEAP_TRACES : []),
        ],
  });
  control.start();
  mainControl = control;
  checkoutRenderers = (windowId?: number): void => control.checkout(windowId);
  // Arm the key-window stage and forward every change to the renderers whose answer moved (released in the wrapped stop).
  const offKeyWindow =
    keyWindow === undefined
      ? undefined
      : appTracker?.on('keyWindow', () => control.keyWindowChanged());
  // Forward the main client's blackout to EVERY renderer. Without this a blackout applied in main only
  // blacked out main's own capture while each renderer kept recording its DOM replay, input and
  // breadcrumbs into the same session.
  const offBlackout = blackout.onChange((active) => {
    if (active) {
      control.blackoutStart();
    } else {
      control.blackoutEnd();
    }
  });

  // Native crashes (all processes): start Electron's crashReporter in harvest mode (uploadToServer:false),
  // session-correlated. The dumps are harvested + bundled on the next launch.
  if (crashReporter !== undefined) {
    installNativeCrashReporter({
      crashReporter,
      appToken,
      sessionId: internals.api.sessionId,
      ...(crashReporterExtra !== undefined ? { extra: crashReporterExtra } : {}),
      ...(nodeOptions.onError !== undefined ? { onError: nodeOptions.onError } : {}),
    });
  }

  let releaseDialog: (() => void) | undefined;

  // Tie the renderer-facing lifecycle to the client: stopping the client stops the renderers + removes the
  // IPC listeners; flushing the client flushes the renderers too.
  const stop = client.stop.bind(client);
  (client as { stop: Bugsee['stop'] }).stop = ((timeout?: number): ReturnType<Bugsee['stop']> => {
    // Electron cleanup must NEVER block the real shutdown: guard it so `stop(timeout)` always runs.
    try {
      // The render-process-gone listener must not outlive the client. Its own guard: a hostile `app` whose remover
      // throws must not skip the rest of the cleanup below.
      releaseGone?.();
    } catch (error) {
      reportGuarded(nodeOptions.onError, error);
    }
    try {
      releaseDialog?.();
    } catch (error) {
      reportGuarded(nodeOptions.onError, error);
    }
    try {
      tracker?.cancelGpuInfo(); // a late getGPUInfo resolve must not write after stop (an already-resolved GPU is kept)
      offBlackout();
      offKeyWindow?.();
      checkoutRenderers = undefined; // a reset after stop has nobody to tell
      windowGates.clear();
      mainControl = undefined;
      control.stop(); // broadcast stop to renderers + remove the hello listener
      receiver.stop();
      videoController?.stop(); // stop pixel capture
      captureState?.setVisualCapture(false);
    } catch (error) {
      reportGuarded(nodeOptions.onError, error);
    }
    return stop(timeout);
  }) as Bugsee['stop'];

  const flush = client.flush.bind(client);
  (client as { flush: Bugsee['flush'] }).flush = ((
    timeout?: number,
  ): ReturnType<Bugsee['flush']> => {
    control.flush(); // ask renderers to flush too
    return flush(timeout);
  }) as Bugsee['flush'];

  // Only where the SDK itself now listens (it does not with crash detection off): its listeners are what silence the dialog.
  const sdkListeners =
    electronsListener === undefined
      ? []
      : exceptionListeners(proc).filter((l) => !listenersBefore.includes(l));
  if (electronsListener !== undefined && sdkListeners.length > 0) {
    releaseDialog = installMainErrorDialog({
      proc,
      listener: electronsListener,
      sdkListeners,
      ...(dialogTime !== undefined ? { showing: dialogTime.opens } : {}),
      ...(nodeOptions.onError !== undefined ? { onError: nodeOptions.onError } : {}),
    });
  }

  return client;
}
