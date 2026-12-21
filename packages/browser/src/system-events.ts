import type { SystemEvent } from '@bugsee/capture';
import { type Interceptor, InterceptorBase } from '@bugsee/core';
import { EventName } from '@bugsee/protocol';
import {
  type ApplicationTracker,
  applicationTrackerFor,
  type ConnectivityTracker,
  connectivityTrackerFor,
  type EnvironmentEvents,
  type EnvironmentTracker,
  environmentTrackerFor,
  type UiTracker,
  uiTrackerFor,
} from '@bugsee/trackers/browser';
import { ObjectEntries, ObjectFromEntries } from '@bugsee/util';
import type { WindowEvents } from './detection-providers';
import { hostGlobal, hostRead } from './host-global';
import { sanitizeNotRestoredReasons } from './not-restored-reasons';
import { orientationToWire } from './system-trace-values';

// Browser system-event SOURCE for @bugsee/capture's systemEventsProvider (the node lifecycle-source
// analog). A listenable InterceptorBase: on activate it emits a 'process_started' marker and subscribes
// to the browser lifecycle/context signals, mapping each to an events.system entry; on deactivate it
// removes the listeners. Captured (Android events.system parity, web-native):
//   pagehide               → process_exiting (the best "about to unload — flush now" signal + bfcache flag)
//   pageshow               → page_restored ({persisted, notRestoredReasons?}): persisted=true is a bfcache restore; a
//                            persisted=false pageshow (or the launch itself) reports ONLY a back/forward navigation the cache
//                            refused, carrying the sanitized Chromium `notRestoredReasons` tree (no addresses/ids/names), once per activation
//   document.wasDiscarded  → page_discarded (no params), read ONCE per activation (Chromium; the tab was discarded and reloaded)
//   visibilitychange       → UIApplicationDidBecomeActiveNotification / UIApplicationDidEnterBackgroundNotification (Android names; app fg/bg, from document.visibilityState; only when the
//                            de-duplicated ApplicationTracker `state` changes, so a duplicate/synthetic event emits nothing)
//   online / offline       → online / offline (one event per DOM event; the ConnectivityTracker `transition` stage, its kind the
//                            event's own type — never a navigator.onLine read; attaching is not an event)
//   languagechange         → language_changed ({language?, languages?, previousLanguage?}) — from the EnvironmentTracker
//   time zone / UTC offset → timezone_changed ({timezone?, utcOffsetMinutes?, previousTimezone?, previousUtcOffsetMinutes?})
//   private-mode HEURISTIC → private_mode_detected ({method}) ONLY for a `yes` answer (a small storage quota; constrained
//                            storage can false-positive, so it is a hint, never a certainty), once per answer, ON by default (the
//                            launch opts out with `captureEnvironmentHints: false`); `no`/`unknown` never produce an event (never claim certainty)
//   orientation (UiTracker: screen.orientation change + orientationchange) → OrientationChanged ({current, prev?, type, angle}; `current`/`prev` are the Android `orientation` ints)
//   colorScheme (UiTracker) → DarkModeChanged ({dark} from prefers-color-scheme)
//   displayMode (UiTracker) → display_mode_changed ({mode: fullscreen|standalone|minimal-ui|browser, previousMode?} from display-mode)
// Each signal degrades gracefully where its global is absent (e.g. no document/screen in a worker).

/** The document surface the source needs: visibilitychange + the current visibility state. */
interface DocumentLike extends WindowEvents {
  readonly visibilityState: DocumentVisibilityState;
  /** Chromium: the tab was discarded by the browser and reloaded. */
  readonly wasDiscarded?: boolean;
}
/** The screen surface: the current orientation (absent on some browsers). */
interface ScreenLike {
  readonly orientation?: { readonly type: OrientationType; readonly angle: number };
}

/** The window's `performance`, from which the back/forward `navigation` entry is read (Chromium adds `notRestoredReasons`). */
interface PerformanceLike {
  getEntriesByType?(type: string): ArrayLike<unknown>;
}

type UiEnvWindow = NonNullable<Parameters<typeof uiTrackerFor>[0]['window']>;

/** The slice of a `MediaQueryList` the dark-mode event needs. */
interface MediaQueryLike {
  readonly matches: boolean;
  addEventListener?(type: 'change', listener: (event: { readonly matches: boolean }) => void): void;
  removeEventListener?(
    type: 'change',
    listener: (event: { readonly matches: boolean }) => void,
  ): void;
}

/** The slice of a scheduler the environment tracker's slow tick needs. */
type EnvironmentTimersLike = NonNullable<Parameters<typeof environmentTrackerFor>[0]['scheduler']>;

/** Drops the keys whose value is undefined (an unknown value is omitted from event params, never sent as null). */
function defined(params: Record<string, unknown>): Record<string, unknown> {
  return ObjectFromEntries(ObjectEntries(params).filter(([, value]) => value !== undefined));
}

/** What the source needs from the environment tracker; `current` lets it re-deliver a retained private-mode answer. */
type EnvironmentSource = Pick<EnvironmentTracker, 'onAny'> &
  Partial<Pick<EnvironmentTracker, 'current'>>;

/** Injected globals (each defaults to the real global; an absent one is skipped). */
export interface BrowserSystemEventsEnv {
  window?: WindowEvents;
  document?: DocumentLike;
  screen?: ScreenLike;
  /**
   * `window.matchMedia` of the window the SDK is bound to (pass it bound; never defaulted to the host global).
   * Absent = no `DarkModeChanged`.
   */
  matchMedia?: (query: string) => MediaQueryLike;
  /** The shared lifecycle tracker; when absent one is created over `window` + `document`. */
  lifecycle?: Pick<ApplicationTracker, 'on'>;
  /**
   * The shared connectivity tracker (owner of `online`/`offline`); when absent the window's singleton is used.
   * Never created without a window.
   */
  connectivity?: Pick<ConnectivityTracker, 'on'>;
  /** The window's `navigator` for the connectivity tracker; default read (guarded) from the injected window. */
  navigator?: object;
  /** The shared UI tracker; when absent the window's singleton is used. */
  ui?: Pick<UiTracker, 'on' | 'current'>;
  /** The shared environment tracker; when absent the window's singleton is used (created over `window`/`document`). */
  environment?: EnvironmentSource;
  /** Run the private-mode heuristic (default TRUE, opt-out; see `captureEnvironmentHints`). A `false` is also enforced at the event sink: `private_mode_detected` is never forwarded, even from a shared tracker another consumer enabled. */
  detectPrivateMode?: boolean;
  /** Drives the time-zone re-read tick; default the global timers. Ignored when `environment` is supplied. */
  scheduler?: EnvironmentTimersLike;
  onError?: (error: unknown) => void;
}

class BrowserSystemEventsSource extends InterceptorBase<{ event: SystemEvent }> {
  readonly name = 'browser-system-events';
  readonly #lifecycle: Pick<ApplicationTracker, 'on'>;
  readonly #ui: Pick<UiTracker, 'on' | 'current'>;
  readonly #connectivity: Pick<ConnectivityTracker, 'on'> | undefined;
  readonly #environment: EnvironmentSource;
  readonly #report: (error: unknown) => void;
  /** Resolves the document lazily (a host global read only when the source activates). */
  readonly #document: () => DocumentLike | undefined;
  readonly #window: WindowEvents | undefined;
  /** A failed restore is reported once per activation (the launch read and a later persisted=false pageshow share it). */
  #failedRestoreReported = false;
  /** This source's own opt-out, enforced at the sink: the shared tracker may run the probe for another consumer. */
  readonly #privateMode: boolean;
  #unsubscribe: Array<() => void> = [];

  constructor(
    lifecycle: Pick<ApplicationTracker, 'on'>,
    ui: Pick<UiTracker, 'on' | 'current'>,
    connectivity: Pick<ConnectivityTracker, 'on'> | undefined,
    environment: EnvironmentSource,
    onError: ((error: unknown) => void) | undefined,
    detectPrivateMode: boolean,
    document: () => DocumentLike | undefined,
    window: WindowEvents | undefined,
  ) {
    // A throwing reporter must not escape into the browser's event dispatch or abort activation.
    const report = (error: unknown): void => {
      try {
        onError?.(error);
      } catch {
        /* the reporter itself failed */
      }
    };
    super(report);
    this.#report = report;
    this.#lifecycle = lifecycle;
    this.#ui = ui;
    this.#connectivity = connectivity;
    this.#environment = environment;
    this.#privateMode = detectPrivateMode;
    this.#document = document;
    this.#window = window;
  }

  /** The sanitized `notRestoredReasons` of a back/forward navigation the bfcache refused; undefined otherwise (never guessed). */
  #failedRestoreReasons(): ReturnType<typeof sanitizeNotRestoredReasons> {
    // One guarded read: a hostile `performance` / entry getter costs only this event.
    return hostRead(() => {
      const perf = (this.#window as { performance?: PerformanceLike } | undefined)?.performance;
      const entry = perf?.getEntriesByType?.('navigation')?.[0] as
        | { type?: unknown; notRestoredReasons?: unknown }
        | undefined;
      return entry?.type === 'back_forward'
        ? sanitizeNotRestoredReasons(entry.notRestoredReasons)
        : undefined;
    }, this.#report);
  }

  #reportFailedRestore(): void {
    if (this.#failedRestoreReported) return;
    const notRestoredReasons = this.#failedRestoreReasons();
    if (notRestoredReasons === undefined) return;
    this.#failedRestoreReported = true;
    this.emit('event', {
      name: EventName.PAGE_RESTORED,
      params: { persisted: false, notRestoredReasons },
    });
  }

  protected onActivate(): void {
    const l = this.#lifecycle;
    this.emit('event', { name: EventName.PROCESS_STARTED });
    this.#failedRestoreReported = false;
    // Read ONCE per activation: a discarded tab is reloaded, so the flag is fixed for this document's life.
    if (hostRead(() => this.#document()?.wasDiscarded, this.#report) === true) {
      this.emit('event', { name: EventName.PAGE_DISCARDED });
    }
    // The SDK usually starts after the page's own pageshow, so a refused back/forward restore is also read now.
    this.#reportFailedRestore();
    // The orientation this source last knew (the `prev` of the next OrientationChanged): read at subscription, then tracked.
    const known = this.#ui.current('orientation');
    let previousOrientation =
      known?.type !== undefined && known.angle !== undefined
        ? orientationToWire(known.type)
        : undefined;
    this.#unsubscribe = [
      l.on('pagehide', ({ persisted }) =>
        this.emit('event', { name: EventName.PROCESS_EXITING, params: { persisted } }),
      ),
      l.on('pageshow', ({ persisted }) => {
        if (persisted) this.emit('event', { name: EventName.PAGE_RESTORED, params: { persisted } });
        else this.#reportFailedRestore();
      }),
      // The de-duplicated `state` stage, NOT the raw `visibility` one: a visibilitychange that leaves the page where it
      // already was (a synthetic/duplicate event) is not a foreground/background transition.
      l.on('state', ({ state }) =>
        this.emit('event', {
          name:
            state === 'foreground'
              ? EventName.APPLICATION_DID_BECOME_ACTIVE
              : EventName.APPLICATION_DID_ENTER_BACKGROUND,
        }),
      ),
      l.on('freeze', () => this.emit('event', { name: EventName.FREEZE })),
      l.on('resume', () => this.emit('event', { name: EventName.RESUME })),
      // The UiTracker de-duplicates the double delivery (screen.orientation change + window orientationchange); an
      // engine without a readable orientation still announces the bare event.
      this.#ui.on('orientation', ({ type, angle }) => {
        // `current` is the Android `orientation` trace value; without both type and angle there is nothing honest to
        // report, so the bare event is announced with no params (and the previous value is left untouched).
        if (type === undefined || angle === undefined) {
          this.emit('event', { name: EventName.ORIENTATION_CHANGED });
          return;
        }
        const current = orientationToWire(type);
        const before = previousOrientation;
        previousOrientation = current;
        // Android/iOS announce only a REAL change: the tracker de-duplicates on the raw {type, angle}, but after a bare
        // (unreadable) event the same orientation can arrive again, and a 180-degree flip stays distinct (own ints).
        if (current === before) return;
        this.emit('event', {
          name: EventName.ORIENTATION_CHANGED,
          params: { current, ...(before !== undefined ? { prev: before } : {}), type, angle },
        });
      }),
      this.#ui.on('colorScheme', ({ dark }) =>
        this.emit('event', { name: EventName.DARK_MODE_CHANGED, params: { dark } }),
      ),
    ];
    this.#subscribeDisplayMode();
    this.#subscribeConnectivity();
    // ONE subscription for every environment stage: the first subscriber activates the tracker, whose activation read
    // may emit (a change made while we were stopped) straight away, so a stage subscribed later would miss it.
    // private_mode_detected is a PER-SESSION event but the tracker outlives sessions and never re-probes a retained
    // yes/no: so a retained `yes` is re-delivered once on subscribe (unless the activation already delivered it).
    let privateDelivered = false;
    const deliverPrivate = (method: string | undefined): void => {
      privateDelivered = true;
      this.emit('event', { name: EventName.PRIVATE_MODE_DETECTED, params: defined({ method }) });
    };
    this.#unsubscribe.push(
      this.#environment.onAny((name, payload) => {
        if (name === 'language') {
          const { language, languages, previous } = payload as EnvironmentEvents['language'];
          this.emit('event', {
            name: EventName.LANGUAGE_CHANGED,
            params: defined({ language, languages, previousLanguage: previous.language }),
          });
        } else if (name === 'timezone') {
          const { timeZone, utcOffsetMinutes, previous } = payload as EnvironmentEvents['timezone'];
          this.emit('event', {
            name: EventName.TIMEZONE_CHANGED,
            params: defined({
              timezone: timeZone,
              utcOffsetMinutes,
              previousTimezone: previous.timeZone,
              previousUtcOffsetMinutes: previous.utcOffsetMinutes,
            }),
          });
        } else if (name === 'privateMode') {
          const { private: answer, method } = payload as EnvironmentEvents['privateMode'];
          if (answer === 'yes' && this.#privateMode) deliverPrivate(method);
        }
      }),
    );
    const retained = this.#privateMode ? this.#environment.current?.().privateMode : undefined;
    if (retained?.private === 'yes' && !privateDelivered) deliverPrivate(retained.method);
  }

  /**
   * display_mode_changed from the UiTracker's `displayMode` stage. The tracker de-duplicates and announces only a change
   * (its baseline is silent), so `previousMode` is the mode this source last knew: read at subscription, then tracked.
   * Omitted when the mode before could not be read (never guessed).
   */
  #subscribeDisplayMode(): void {
    let previous: string | undefined;
    this.#unsubscribe.push(
      this.#ui.on('displayMode', ({ mode }) => {
        const before = previous;
        if (mode === before) return; // not a change (a re-baselined tracker re-announcing what we already know)
        previous = mode;
        this.emit('event', {
          name: EventName.DISPLAY_MODE_CHANGED,
          params: { mode, ...(before !== undefined ? { previousMode: before } : {}) },
        });
      }),
    );
    previous = this.#ui.current('displayMode')?.mode;
  }

  /**
   * online / offline: one event per DOM event, from the ConnectivityTracker's `transition` stage (the kind is the event's
   * own type, never a `navigator.onLine` read; nothing is announced for attaching).
   */
  #subscribeConnectivity(): void {
    const connectivity = this.#connectivity;
    if (connectivity === undefined) return;
    this.#unsubscribe.push(
      connectivity.on('transition', ({ online }) =>
        this.emit('event', { name: online ? EventName.ONLINE : EventName.OFFLINE }),
      ),
    );
  }

  protected override onDeactivate(): void {
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = [];
    for (const off of unsubscribe) off();
  }
}

export function createBrowserSystemEventsSource(
  env: BrowserSystemEventsEnv = {},
): Interceptor<{ event: SystemEvent }> {
  // Host globals (window, document) only when NEITHER window nor document was injected: an injected env never
  // borrows the host's window or document. ONE read of the window serves the lifecycle tracker and the UI tracker.
  const injected = env.window !== undefined || env.document !== undefined;
  const win = injected ? env.window : hostGlobal<WindowEvents>('window', env.onError);
  // The document is read lazily, once, and only when a tracker built here needs it (a supplied one already owns it), and by the launch-time wasDiscarded read.
  let docRead: { doc: DocumentLike | undefined } | undefined;
  const hostDoc = (): DocumentLike | undefined => {
    docRead ??= { doc: injected ? env.document : hostGlobal('document', env.onError) };
    return docRead.doc;
  };
  const lifecycle =
    env.lifecycle ??
    ((): ApplicationTracker => {
      const doc = hostDoc();
      return applicationTrackerFor(
        {
          ...(win !== undefined ? { window: win } : {}),
          ...(doc !== undefined ? { document: doc } : {}),
        },
        env.onError,
      );
    })();
  // An injected WINDOW brings ITS screen (read guarded), so a window whose `screen` is blocked never borrows the
  // host's into the shared per-window UI tracker. Without an injected window — including an env that injected only a
  // document, as before — the host's screen global applies.
  const screen =
    env.screen ??
    (env.window !== undefined
      ? hostRead(() => (env.window as { screen?: ScreenLike }).screen, env.onError)
      : hostGlobal('screen', env.onError));
  // The SAME per-window tracker the traces use (keyed on the window; a relaunch's seams merge into it). Without an
  // injected window it gets the host's, exactly as the lifecycle tracker does above.
  const ui =
    env.ui ??
    uiTrackerFor(
      {
        ...(win !== undefined ? { window: win as UiEnvWindow } : {}),
        ...(screen !== undefined ? { screen } : {}),
        ...(env.matchMedia !== undefined ? { matchMedia: env.matchMedia } : {}),
      },
      env.onError,
    );
  // The connectivity tracker owns `online`/`offline` (and `navigator.onLine`); there is nothing to listen to without a
  // window. The navigator comes from the injected window, exactly like the environment tracker's.
  const nav =
    env.navigator ??
    (win === undefined
      ? undefined
      : hostRead(() => (win as { navigator?: object }).navigator, env.onError));
  const connectivity =
    env.connectivity ??
    (win === undefined
      ? undefined
      : connectivityTrackerFor(
          { window: win, ...(nav !== undefined ? { navigator: nav } : {}) },
          env.onError,
        ));
  const environment =
    env.environment ??
    ((): EnvironmentSource => {
      const doc = hostDoc();
      return environmentTrackerFor(
        {
          ...(win !== undefined ? { window: win } : {}),
          ...(doc !== undefined ? { document: doc } : {}),
          ...(nav !== undefined ? { navigator: nav } : {}),
          ...(env.scheduler !== undefined ? { scheduler: env.scheduler } : {}),
          // Always explicit: an omitted field would be RETAINED by the window's shared tracker (an earlier source
          // may have changed it). Private-mode detection is on unless
          // `detectPrivateMode: false`. Hints and permission states have no consumer here, so they are never read.
          detectPrivateMode: env.detectPrivateMode ?? true,
          observeHints: false,
          queryPermissions: false,
        },
        env.onError,
      );
    })();
  return new BrowserSystemEventsSource(
    lifecycle,
    ui,
    connectivity,
    environment,
    env.onError,
    env.detectPrivateMode ?? true,
    hostDoc,
    win,
  );
}
