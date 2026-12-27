import { MultiKeyEmitterBase } from '../emitter';
import { createTrackerRegistry } from '../tracker-registry';
import { hostRead } from './host-read';

// Browser UI / DISPLAY tracker (domain tracker; Android reference: BugseeTrackerUI/Display). ONE class
// owns every window-side display signal and exposes them as notification kinds ("stages"):
//
//   orientation    {type?, angle?}   screen.orientation `change` + window `orientationchange` (engines differ in which fire)
//   screenSize     {width,height,dpr} CSS px of screen.* and devicePixelRatio; window `resize`/`orientationchange`, screen `change`
//   viewport       {width,height}    window.innerWidth/innerHeight; window `resize`/`orientationchange`
//   colorScheme    {dark}            matchMedia (prefers-color-scheme: dark)
//   reducedMotion  {reduce}          matchMedia (prefers-reduced-motion: reduce)
//   visualViewport {scale?,offsetLeft?,offsetTop?,width?,height?} the VISUAL viewport (pinch zoom / pan); its `resize`/`scroll`
//   displayMode    {mode}            matchMedia (display-mode: fullscreen | standalone | minimal-ui), else 'browser'
//   frameRate      number            requestAnimationFrame callbacks per second, only while the page is visible: in 500 ms
//                                    bursts every 5 s, and continuously (one value a second) while the user is acting
//
// It does NOT use the page-lifecycle tracker: the frame-rate gate listens for `visibilitychange` itself.
//
// PER-STAGE ACTIVATION. A listener/timer exists only while some subscriber wants a stage it feeds (window `resize`
// while screenSize or viewport has a listener, rAF + interval + visibilitychange + input listeners only while frameRate does,
// ...). Subscribing attaches, the last unsubscribe detaches, through the emitter's `onListenersChanged` hook.
//
// RETENTION. Nothing survives the last unsubscribe except (a) the env seams and (b) the per-stage DE-DUPLICATION
// baseline (the last emitted value, so a repeated reading is not re-announced). The baseline is RE-READ silently
// whenever a stage goes from no listener to one (and when a rebind swaps the sources under running stages), so a
// change that happened while nobody listened to THAT stage — even if its source stayed attached for a sibling
// stage — is never mistaken for "unchanged" later. A stage with no listener is not computed at all. `current(stage)` always reads live (never a stale value) and is `undefined` when the reading is
// unavailable or invalid. Invalid values (non-finite / non-positive sizes, a non-boolean query) are OMITTED, never
// zeroed. Only the frame-rate window state (frames counted, timer) is dropped on stop: a later window starts fresh.
//
// Failure isolation: every host read goes through `hostRead` and is reported via `onError`; a throwing `onError` never
// escapes; every DOM listener and timer/rAF callback is wrapped so nothing throws into the host's event dispatch.

export interface OrientationState {
  /** The engine's `screen.orientation.type`. Omitted when it is not a string. */
  type?: string;
  /** `screen.orientation.angle`. Omitted when it is not a finite number. */
  angle?: number;
}
export interface ScreenSizeState {
  width: number;
  height: number;
  dpr: number;
  /**
   * The PAGE zoom (`1` = 100%), TRUSTED only: `outerWidth / innerWidth` must land within 1.5% of a real browser zoom preset
   * (25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500 %) and is SNAPPED to it (so the integer
   * `innerWidth` cannot make it flap), on a CHROMIUM engine (Firefox scales `outerWidth` with zoom; older Safari's
   * `devicePixelRatio` excludes it), in the TOP-level window, on a pointer-fine device. Otherwise omitted: a docked
   * DevTools / side panel, a frame border or custom zoom (Chrome's 1.2^n steps) is not a preset, and the consumer falls back
   * to `devicePixelRatio` alone. Rounded to 2 decimals.
   */
  zoom?: number;
  /** `devicePixelRatio / zoom` (UNROUNDED, the snapped preset): the zoom-independent device scale. Present exactly when `zoom` is. */
  deviceScale?: number;
}
export interface ViewportState {
  width: number;
  height: number;
}
export interface ColorSchemeState {
  dark: boolean;
}
export interface ReducedMotionState {
  reduce: boolean;
}
export interface VisualViewportState {
  scale?: number;
  offsetLeft?: number;
  offsetTop?: number;
  width?: number;
  height?: number;
}
export type DisplayModeName = 'fullscreen' | 'standalone' | 'minimal-ui' | 'browser';
export interface DisplayModeState {
  mode: DisplayModeName;
}

/** Notification kinds -> payloads. */
export interface UiStages {
  orientation: OrientationState;
  screenSize: ScreenSizeState;
  viewport: ViewportState;
  visualViewport: VisualViewportState;
  colorScheme: ColorSchemeState;
  reducedMotion: ReducedMotionState;
  displayMode: DisplayModeState;
  frameRate: number;
}
export type UiStage = keyof UiStages;
/** The stages that have a readable current state (everything but the polled frame rate). */
export type UiStateStage = Exclude<UiStage, 'frameRate'>;

interface ListenOptions {
  capture: boolean;
  passive: boolean;
}
interface TargetLike {
  addEventListener(
    type: string,
    listener: (event?: unknown) => void,
    options?: ListenOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: (event?: unknown) => void,
    options?: ListenOptions,
  ): void;
}
export interface MediaQueryListLike {
  readonly matches?: unknown;
  addEventListener?(
    type: 'change',
    listener: (event: { readonly matches?: unknown }) => void,
  ): void;
  removeEventListener?(
    type: 'change',
    listener: (event: { readonly matches?: unknown }) => void,
  ): void;
}
export interface UiSchedulerLike {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** The seams a launch hands the tracker. Every field is optional: an absent surface just omits its stages. */
export interface UiEnv {
  /** The window the SDK is bound to: `resize`/`orientationchange`, the LIVE `devicePixelRatio`, inner size. */
  window?: Partial<TargetLike> & {
    readonly devicePixelRatio?: unknown;
    readonly innerWidth?: unknown;
    readonly innerHeight?: unknown;
    readonly outerWidth?: unknown;
    /** Engine tells for the zoom derivation: `chrome` (Chromium), `navigator.userAgentData.brands`, and `top` (the frame check). */
    readonly chrome?: unknown;
    readonly navigator?: unknown;
    readonly top?: unknown;
    /** Where `visualViewport` defaults from when the env supplies none. */
    readonly visualViewport?: UiEnv['visualViewport'] | null;
  };
  screen?: Partial<TargetLike> & {
    readonly width?: unknown;
    readonly height?: unknown;
    readonly orientation?: Partial<TargetLike> & {
      readonly type?: unknown;
      readonly angle?: unknown;
    };
  };
  /**
   * `window.visualViewport` (pinch zoom and the visible region); absent in older engines. Defaults to the window's own
   * (read guarded, live), so a consumer need not pass it — and passing it from one consumer only would look like a
   * source change to the others' running stages.
   */
  visualViewport?: Partial<TargetLike> & {
    readonly scale?: unknown;
    readonly offsetLeft?: unknown;
    readonly offsetTop?: unknown;
    readonly width?: unknown;
    readonly height?: unknown;
  };
  /** `window.matchMedia` BOUND to that window (never the host's). */
  matchMedia?: (query: string) => MediaQueryListLike;
  /** Visibility source and `visibilitychange` target of the frame-rate gate. */
  document?: Partial<TargetLike> & { readonly visibilityState?: unknown };
  requestAnimationFrame?: (callback: (timestamp: number) => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
  /** Monotonic ms. Default `performance.now()`, else `Date.now()`. */
  now?: () => number;
  scheduler?: UiSchedulerLike;
  /**
   * Frame-rate window length while the user is acting. Default 1000. A burst lasts half of it, one starts every five
   * of them, and the timer ticks every half.
   */
  intervalMs?: number;
}

// This package has no DOM/Node lib: the global timers are reached through a cast.
const timers = globalThis as unknown as {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};
const defaultScheduler: UiSchedulerLike = {
  setInterval: (cb, ms) => timers.setInterval(cb, ms),
  clearInterval: (h) => timers.clearInterval(h),
};
const defaultNow = (): number => {
  const p = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof p?.now === 'function' ? p.now() : Date.now();
};

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** What counts as the user acting. `scroll` does not bubble from elements: the capture phase sees it. */
const INPUT_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'touchstart',
  'touchmove',
  'touchend',
  'wheel',
  'keydown',
  'keyup',
  'change',
  'drop',
  'scroll',
] as const;
const INPUT_OPTIONS = { capture: true, passive: true };
/**
 * Events delivered as soon as the main thread is free. The rest may be held for the next frame (Chromium does so with
 * `pointermove` and `wheel`), so before a run's first frame their lateness does not prove a block.
 */
const DISCRETE_EVENTS: ReadonlySet<unknown> = new Set([
  'pointerdown',
  'pointerup',
  'keydown',
  'keyup',
]);
const typeOf = (event: unknown): unknown => (event as { type?: unknown } | undefined)?.type;
/** A gap without a frame longer than this is a stall, not the spacing of frames: it belongs to the measured time. */
const STALL_MS = 100;
/** An input `timeStamp` further back than this is not on our clock. */
const MAX_INPUT_DELAY_MS = 60_000;
/** A window waits for this many frames (a throttled page), for no longer than this many burst lengths. */
const MIN_FRAMES = 4;
const MAX_BURST_LENGTHS = 4;
/** A timer may fire a little early: a span this close to its target has been reached. */
const TIMER_SLACK = 0.9;

const UI_STAGES: readonly UiStage[] = [
  'orientation',
  'screenSize',
  'viewport',
  'visualViewport',
  'colorScheme',
  'reducedMotion',
  'displayMode',
  'frameRate',
];
/** Chrome's zoom presets as factors (33% and 67% are really 1/3 and 2/3). */
const ZOOM_PRESETS: readonly number[] = [
  0.25,
  1 / 3,
  0.5,
  2 / 3,
  0.75,
  0.8,
  0.9,
  1,
  1.1,
  1.25,
  1.5,
  1.75,
  2,
  2.5,
  3,
  4,
  5,
];
/** A derived ratio is trusted only within this relative distance of a preset (the integer `innerWidth` rounding is < 0.3% at 500%). */
const ZOOM_TOLERANCE = 0.015;
const CHROMIUM_BRANDS: ReadonlySet<string> = new Set([
  'Chromium',
  'Google Chrome',
  'Microsoft Edge',
]);
const COARSE_POINTER = '(pointer: coarse)';
const DARK = '(prefers-color-scheme: dark)';
const REDUCED = '(prefers-reduced-motion: reduce)';
const DISPLAY_MODES = ['fullscreen', 'standalone', 'minimal-ui'] as const;

const FUNCTION_SEAMS: ReadonlySet<string> = new Set([
  'matchMedia',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'now',
]);

const ENV_KEYS = [
  'window',
  'screen',
  'visualViewport',
  'matchMedia',
  'document',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'now',
  'scheduler',
  'intervalMs',
] as const;

interface Binding {
  readonly id: string;
  readonly kinds: readonly UiStage[];
  /** Attach the source(s); push each undo onto `offs` BEFORE doing anything that may throw. */
  attach(offs: Array<() => void>): void;
}

export class UiTracker extends MultiKeyEmitterBase<UiStages> {
  readonly name = 'browser-ui';
  readonly #env: UiEnv;
  // Mutable indirection: the SHARED tracker outlives launches, so the reporter is always the latest launch's.
  readonly #reporter: { fn: ((error: unknown) => void) | undefined };
  readonly #report: (error: unknown) => void;
  /** De-duplication baselines (serialized last emitted value) per stage. */
  readonly #last = new Map<UiStage, string>();
  /** The stages that had a listener at the last sync (a stage entering it re-baselines). */
  readonly #wanted = new Set<UiStage>();
  readonly #attached = new Map<string, Array<() => void>>();
  readonly #bindings: readonly Binding[];
  // frame-rate machinery (alive only inside the frameRate binding)
  #timer: unknown = null;
  #raf: number | undefined;
  #running = false;
  #seenFrame = false;
  #loop = 0;
  // the open window (`undefined` = resting: no frame is requested)
  #open: number | undefined;
  #frames = 0;
  #firstFrame = 0;
  #lastFrame = 0;
  /** The window opened where the previous one ended, so every frame in it closes an interval. */
  #continued = false;
  /** No frame had flowed in this run when the window opened: a late first one does not prove a stall. */
  #cold = false;
  /** A late-delivered input proves the main thread was blocked from the window's start. */
  #proven = false;
  /** A tick has already found the open window with nothing to rate. */
  #waited = false;
  /** The generation of the rAF chain: a callback of an older one does nothing. */
  #chain = 0;
  /** Where the last point's time ended: a later window never reaches back past it. */
  #covered = 0;
  #burstAt = 0;
  #active = false;
  #input = false;
  #inputAt = 0;

  constructor(env: UiEnv, onError?: (error: unknown) => void) {
    const reporter = { fn: onError };
    // A throwing reporter must not escape into the host's event dispatch, a timer, or `on()`.
    const report = (error: unknown): void => {
      try {
        reporter.fn?.(error);
      } catch {
        /* the reporter itself failed; nothing left to tell */
      }
    };
    super(report);
    this.#reporter = reporter;
    this.#report = report;
    // Copied field by field through `hostRead`: an env with a hostile getter costs only that field (reported).
    this.#env = {};
    Object.assign(this.#env, this.#pending(env));
    this.#bindings = this.#makeBindings();
  }

  /**
   * Hand the latest launch's seams to this shared tracker (latest launch wins, MERGE not drop). A defined `onError`
   * replaces the reporter; a defined env field replaces ours; an undefined one never clobbers it. If a replaced
   * field changes a source that is currently attached, those sources are re-attached to the new objects.
   */
  rebind(env: UiEnv, onError?: (error: unknown) => void): void {
    if (onError !== undefined) this.#reporter.fn = onError;
    const pending = this.#pending(env);
    // Only a change of a SOURCE (window/screen/document/scheduler/interval) re-attaches. The function seams
    // (matchMedia, rAF, cancelAnimationFrame, now) are rebuilt as fresh closures by every launch for the same
    // window, so they are swapped in place and a running frame-rate window is left alone.
    const resource = Object.keys(pending).some((key) => !FUNCTION_SEAMS.has(key));
    // Detach with the OLD seams (the old scheduler clears its own interval) BEFORE the new ones are applied: the
    // interval is cleared on `#env.scheduler`, so this ORDER is what keeps it on the scheduler that armed it.
    if (resource) {
      this.#detachAll();
      // The sources moved: every stage that STILL has listeners re-baselines silently from the new sources (a swap
      // is not announced as a change; a real change made while the old sources were detached is not announced
      // either, the new subscriber-visible value simply becomes the reference).
      this.#wanted.clear();
    }
    Object.assign(this.#env, pending);
    if (resource) this.#sync();
  }

  /** The env's defined fields that differ from ours (a hostile getter is reported and skipped). */
  #pending(env: UiEnv): Record<string, unknown> {
    const pending: Record<string, unknown> = {};
    const current = this.#env as Record<string, unknown>;
    for (const key of ENV_KEYS) {
      const next = hostRead(() => (env as Record<string, unknown>)[key], this.#report);
      if (next !== undefined && next !== current[key]) pending[key] = next;
    }
    return pending;
  }

  /** The LIVE reading of a stage (guarded, reported); undefined when unavailable or invalid. */
  current<K extends UiStateStage>(stage: K): UiStages[K] | undefined {
    return this.#read(stage) as UiStages[K] | undefined;
  }

  /** Test/teardown: release every listener, timer and baseline. */
  reset(): void {
    this.#detachAll();
    this.#last.clear();
    this.#wanted.clear();
  }

  protected override onListenersChanged(): void {
    this.#sync();
  }

  #sync(): void {
    // A stage that just gained its first listener re-reads its baseline silently — even when its source is already
    // attached for a sibling stage, which may have moved the value while this one was not being computed.
    for (const stage of UI_STAGES) {
      const listened = this.listenerCount(stage) > 0;
      if (!listened) this.#wanted.delete(stage);
      else if (!this.#wanted.has(stage)) {
        this.#wanted.add(stage);
        if (stage !== 'frameRate') this.#remember(stage, this.#read(stage));
      }
    }
    for (const binding of this.#bindings) {
      const want = binding.kinds.some((kind) => this.listenerCount(kind) > 0);
      const has = this.#attached.has(binding.id);
      if (want && !has) this.#attach(binding);
      else if (!want && has) this.#detach(binding.id);
    }
  }

  #attach(binding: Binding): void {
    const offs: Array<() => void> = [];
    this.#attached.set(binding.id, offs); // recorded first: a throw below still leaves something to undo
    try {
      binding.attach(offs);
    } catch (error) {
      this.#report(error);
    }
  }

  #detach(id: string): void {
    const offs = this.#attached.get(id) ?? [];
    this.#attached.delete(id);
    for (const off of offs) {
      try {
        off();
      } catch {
        /* best-effort: one failed removal must not leak the others */
      }
    }
  }

  #detachAll(): void {
    for (const id of [...this.#attached.keys()]) this.#detach(id);
  }

  // ---- readers (each value validated; undefined = omit) -------------------------------------------------------

  #read(stage: UiStateStage): UiStages[UiStateStage] | undefined {
    const report = this.#report;
    switch (stage) {
      case 'orientation': {
        const o = hostRead(() => this.#env.screen?.orientation, report);
        if (o === undefined) return undefined;
        const type = hostRead(() => o.type, report);
        const angle = hostRead(() => o.angle, report);
        const state: OrientationState = {
          ...(typeof type === 'string' ? { type } : {}),
          ...(typeof angle === 'number' && Number.isFinite(angle) ? { angle } : {}),
        };
        return Object.keys(state).length === 0 ? undefined : state;
      }
      case 'screenSize': {
        const screen = hostRead(() => this.#env.screen, report);
        if (screen === undefined) return undefined;
        const width = hostRead(() => screen.width, report);
        const height = hostRead(() => screen.height, report);
        const dpr = hostRead(() => this.#env.window?.devicePixelRatio, report);
        if (!(positive(width) && positive(height) && positive(dpr))) return undefined;
        return { width, height, dpr, ...this.#zoomOf(dpr) };
      }
      case 'viewport': {
        const win = hostRead(() => this.#env.window, report);
        if (win === undefined) return undefined;
        const width = hostRead(() => win.innerWidth, report);
        const height = hostRead(() => win.innerHeight, report);
        return positive(width) && positive(height) ? { width, height } : undefined;
      }
      case 'visualViewport': {
        const vv = this.#visualViewport();
        if (vv === undefined) return undefined;
        const state: VisualViewportState = {};
        const scale = hostRead(() => vv.scale, report);
        const offsetLeft = hostRead(() => vv.offsetLeft, report);
        const offsetTop = hostRead(() => vv.offsetTop, report);
        const width = hostRead(() => vv.width, report);
        const height = hostRead(() => vv.height, report);
        if (positive(scale)) state.scale = scale;
        if (finite(offsetLeft)) state.offsetLeft = offsetLeft;
        if (finite(offsetTop)) state.offsetTop = offsetTop;
        if (positive(width)) state.width = width;
        if (positive(height)) state.height = height;
        return Object.keys(state).length === 0 ? undefined : state;
      }
      case 'colorScheme': {
        const dark = this.#matches(DARK);
        return dark === undefined ? undefined : { dark };
      }
      case 'reducedMotion': {
        const reduce = this.#matches(REDUCED);
        return reduce === undefined ? undefined : { reduce };
      }
      case 'displayMode':
        return this.#displayMode(
          DISPLAY_MODES.map((mode) => this.#matches(`(display-mode: ${mode})`)),
        );
    }
  }

  /** The injected visual viewport, else the window's own; guarded and reported; undefined when there is none. */
  #visualViewport(): UiEnv['visualViewport'] | undefined {
    const injected = hostRead(() => this.#env.visualViewport, this.#report);
    if (injected !== undefined && injected !== null) return injected;
    const fromWindow = hostRead(() => this.#env.window?.visualViewport, this.#report);
    return fromWindow ?? undefined;
  }

  /** Chromium (its brands, else `window.chrome`) AND the top-level window: the only place the derivation is trusted. */
  #zoomTrusted(): boolean {
    const report = this.#report;
    const win = hostRead(() => this.#env.window, report);
    // a frame sees the TOP window's `outerWidth` but its own `innerWidth`: the ratio is a layout ratio, not a zoom
    const top = hostRead(() => win?.top, report);
    if (top !== undefined && top !== win) return false;
    const brands = hostRead(
      () =>
        (win?.navigator as { userAgentData?: { brands?: unknown } } | null | undefined)
          ?.userAgentData?.brands,
      report,
    );
    if (Array.isArray(brands)) {
      return brands.some(
        (b: unknown) =>
          typeof (b as { brand?: unknown } | null)?.brand === 'string' &&
          CHROMIUM_BRANDS.has((b as { brand: string }).brand),
      );
    }
    const chrome = hostRead(() => win?.chrome, report);
    return typeof chrome === 'object' && chrome !== null;
  }

  /**
   * The page zoom and the device scale it implies (see {@link ScreenSizeState.zoom}); `{}` unless the derivation is
   * trusted. The measured ratio is snapped to the nearest zoom preset within {@link ZOOM_TOLERANCE}.
   */
  #zoomOf(dpr: number): { zoom?: number; deviceScale?: number } {
    const report = this.#report;
    if (!this.#zoomTrusted()) return {};
    const outer = hostRead(() => this.#env.window?.outerWidth, report);
    const inner = hostRead(() => this.#env.window?.innerWidth, report);
    if (!(positive(outer) && positive(inner))) return {};
    const ratio = outer / inner;
    let preset: number | undefined;
    let best = ZOOM_TOLERANCE;
    for (const p of ZOOM_PRESETS) {
      const off = Math.abs(ratio / p - 1);
      if (off <= best) {
        best = off;
        preset = p;
      }
    }
    if (preset === undefined) return {};
    // pinch zoom (`visualViewport.scale`) is not page zoom: a touch-first device does not derive one
    if (this.#matches(COARSE_POINTER) === true) return {};
    return { zoom: Math.round(preset * 100) / 100, deviceScale: dpr / preset };
  }

  #matches(query: string): boolean | undefined {
    const report = this.#report;
    const mm = hostRead(() => this.#env.matchMedia, report);
    if (typeof mm !== 'function') return undefined;
    const list = hostRead(() => mm(query), report);
    if (list === undefined || list === null) return undefined;
    const matches = hostRead(() => list.matches, report);
    return typeof matches === 'boolean' ? matches : undefined;
  }

  /** The first matching mode; 'browser' when all queries answered and none matched; undefined when any failed and none matched. */
  #displayMode(matches: ReadonlyArray<boolean | undefined>): DisplayModeState | undefined {
    const hit = DISPLAY_MODES[matches.indexOf(true)]; // undefined when none matched (index -1)
    if (hit !== undefined) return { mode: hit };
    // 'browser' is a CLAIM that none of the modes apply: only made when every query answered.
    return matches.includes(undefined) ? undefined : { mode: 'browser' };
  }

  // ---- emission -------------------------------------------------------------------------------------------------

  #remember(stage: UiStage, value: unknown): void {
    if (value === undefined) this.#last.delete(stage);
    else this.#last.set(stage, JSON.stringify(value));
  }

  /** Emit `value` unless it equals the last emitted one. An undefined value (nothing valid to say) is never emitted. */
  #publish<K extends UiStage>(stage: K, value: UiStages[K] | undefined): void {
    if (value === undefined) return;
    const serialized = JSON.stringify(value);
    if (this.#last.get(stage) === serialized) return;
    this.#last.set(stage, serialized);
    this.emit(stage, value);
  }

  /** Re-read and publish the stages that have listeners. */
  #refresh(stages: readonly UiStateStage[]): void {
    for (const stage of stages) {
      if (this.listenerCount(stage) > 0) this.#publish(stage, this.#read(stage) as never);
    }
  }

  /** A DOM listener: nothing it does may throw into the host's event dispatch. */
  #guarded<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      try {
        fn(...args);
      } catch (error) {
        this.#report(error);
      }
    };
  }

  #listen(
    offs: Array<() => void>,
    target: Partial<TargetLike> | undefined,
    type: string,
    listener: (event?: unknown) => void,
    options?: ListenOptions,
  ): void {
    if (typeof target?.addEventListener !== 'function') return;
    offs.push(() => target.removeEventListener?.(type, listener, options));
    target.addEventListener(type, listener, options);
  }

  #watchQuery(
    offs: Array<() => void>,
    query: string,
    listener: (event: { readonly matches?: unknown }) => void,
  ): void {
    const mm = hostRead(() => this.#env.matchMedia, this.#report);
    if (typeof mm !== 'function') return;
    const list = hostRead(() => mm(query), this.#report);
    if (list === undefined || list === null || typeof list.addEventListener !== 'function') return;
    offs.push(() => list.removeEventListener?.('change', listener));
    list.addEventListener('change', listener);
  }

  // ---- sources --------------------------------------------------------------------------------------------------

  #makeBindings(): readonly Binding[] {
    const env = (): UiEnv => this.#env;
    const geometry: readonly UiStateStage[] = ['screenSize', 'viewport'];
    return [
      {
        id: 'resize',
        kinds: geometry,
        attach: (offs) =>
          this.#listen(
            offs,
            env().window,
            'resize',
            this.#guarded(() => this.#refresh(geometry)),
          ),
      },
      {
        id: 'orientation',
        kinds: ['orientation', ...geometry],
        attach: (offs) => {
          // Engines differ in which of the two fires; the de-duplication collapses a double delivery.
          const onChange = this.#guarded(() => this.#onOrientation());
          this.#listen(
            offs,
            hostRead(() => env().screen?.orientation, this.#report),
            'change',
            onChange,
          );
          this.#listen(offs, env().window, 'orientationchange', onChange);
        },
      },
      {
        id: 'screen',
        kinds: ['screenSize'],
        attach: (offs) =>
          this.#listen(
            offs,
            env().screen,
            'change',
            this.#guarded(() => this.#refresh(['screenSize'])),
          ),
      },
      {
        // touch emulation / a pointer-type change flips whether the zoom may be derived at all
        id: 'pointer',
        kinds: ['screenSize'],
        attach: (offs) =>
          this.#watchQuery(
            offs,
            COARSE_POINTER,
            this.#guarded(() => this.#refresh(['screenSize'])),
          ),
      },
      {
        // A change of the pixel ratio (page zoom, another monitor) fires no `resize` on every engine, but it does flip
        // the `(resolution: Ndppx)` query for the CURRENT ratio; re-arm it on the new ratio after every change.
        id: 'dpr',
        kinds: ['screenSize'],
        attach: (offs) => {
          let live = true;
          let release: Array<() => void> = [];
          const disarm = (): void => {
            for (const off of release) off();
            release = [];
          };
          offs.push(() => {
            live = false;
            disarm();
          });
          const arm = (): void => {
            disarm();
            const dpr = hostRead(() => env().window?.devicePixelRatio, this.#report);
            if (!live || !positive(dpr)) return;
            this.#watchQuery(
              release,
              `(resolution: ${dpr}dppx)`,
              this.#guarded(() => {
                this.#refresh(['screenSize']);
                arm();
              }),
            );
          };
          arm();
        },
      },
      {
        id: 'visualViewport',
        kinds: ['visualViewport'],
        attach: (offs) => {
          const onChange = this.#guarded(() => this.#refresh(['visualViewport']));
          const vv = this.#visualViewport();
          this.#listen(offs, vv, 'resize', onChange);
          this.#listen(offs, vv, 'scroll', onChange);
        },
      },
      {
        id: 'colorScheme',
        kinds: ['colorScheme'],
        attach: (offs) =>
          this.#watchQuery(
            offs,
            DARK,
            this.#guarded((event) => {
              if (typeof event.matches === 'boolean')
                this.#publish('colorScheme', { dark: event.matches });
            }),
          ),
      },
      {
        id: 'reducedMotion',
        kinds: ['reducedMotion'],
        attach: (offs) =>
          this.#watchQuery(
            offs,
            REDUCED,
            this.#guarded((event) => {
              if (typeof event.matches === 'boolean')
                this.#publish('reducedMotion', { reduce: event.matches });
            }),
          ),
      },
      {
        id: 'displayMode',
        kinds: ['displayMode'],
        attach: (offs) => {
          const onChange = this.#guarded(() => this.#refresh(['displayMode']));
          for (const mode of DISPLAY_MODES)
            this.#watchQuery(offs, `(display-mode: ${mode})`, onChange);
        },
      },
      { id: 'frameRate', kinds: ['frameRate'], attach: (offs) => this.#attachFrameRate(offs) },
    ];
  }

  /** An orientation event: the orientation itself (an empty `{}` when the engine cannot read one) plus the geometry. */
  #onOrientation(): void {
    if (this.listenerCount('orientation') > 0) {
      const state = this.#read('orientation') as OrientationState | undefined;
      // Without a readable orientation there is nothing to compare: announce the bare event, undeduplicated.
      if (state === undefined) this.emit('orientation', {});
      else this.#publish('orientation', state);
    }
    this.#refresh(['screenSize', 'viewport']);
  }

  // ---- frame rate (rAF counter; only while the page is visible) -------------------------------------------------
  // Hidden, unmeasurable, or without rAF/visibility events it emits NOTHING: omit, never zero. Once frames have
  // flowed, the first window without any is reported as 0 (the main thread stopped painting) and a continuing stall
  // then goes quiet; before the first frame nothing is reported (rAF can be paused while the page says `visible`).

  #attachFrameRate(offs: Array<() => void>): void {
    const env = this.#env;
    // No frames to count, or no visibility events to gate on (a hidden tab must never keep a frame loop): omit.
    if (typeof env.requestAnimationFrame !== 'function') return;
    const doc = env.document;
    if (typeof doc?.addEventListener !== 'function') return;
    offs.push(() => this.#stopLoop());
    const onVisibility = this.#guarded(() => {
      if (this.#isVisible()) this.#startLoop();
      else this.#stopLoop();
    });
    this.#listen(offs, doc, 'visibilitychange', onVisibility);
    // One handler for every input event, allocating nothing: once active it only raises a flag the tick reads.
    const onInput = (event?: unknown): void => {
      if (!this.#running) return;
      this.#input = true;
      try {
        // A cold window not yet proven blocked still looks at a press or a key: a move before it proved nothing.
        if (this.#active && !(this.#cold && !this.#proven && DISCRETE_EVENTS.has(typeOf(event))))
          return;
        this.#wake(event);
      } catch (error) {
        this.#report(error);
      }
    };
    const win = hostRead(() => env.window, this.#report);
    const target = typeof win?.addEventListener === 'function' ? (win as TargetLike) : doc;
    for (const type of INPUT_EVENTS) this.#listen(offs, target, type, onInput, INPUT_OPTIONS);
    if (this.#isVisible()) this.#startLoop();
  }

  #isVisible(): boolean {
    return hostRead(() => this.#env.document?.visibilityState, this.#report) === 'visible';
  }

  #now(): number {
    return (this.#env.now ?? defaultNow)();
  }

  #windowMs(): number {
    return this.#env.intervalMs ?? 1000;
  }

  #startLoop(): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop += 1;
    this.#seenFrame = false;
    try {
      // The clock read is inside the guarded setup: a throwing clock must roll the run back like any other setup
      // failure, or `#running` would stay true with no loop and block every later start.
      const now = this.#now();
      this.#covered = now;
      this.#openBurst(now);
      const scheduler = this.#env.scheduler ?? defaultScheduler;
      const loop = this.#loop;
      this.#timer = scheduler.setInterval(
        // A tick from a loop that is no longer current (its clear failed) must never touch the live window.
        this.#guarded(() => {
          if (this.#running && loop === this.#loop) this.#tick();
        }),
        this.#windowMs() / 2,
      );
    } catch (error) {
      this.#report(error);
      this.#stopLoop(); // never leave a half-started loop behind
    }
  }

  #stopLoop(): void {
    this.#running = false;
    if (this.#timer !== null) {
      try {
        (this.#env.scheduler ?? defaultScheduler).clearInterval(this.#timer);
      } catch {
        /* best-effort */
      }
    }
    this.#timer = null;
    this.#rest();
  }

  /** Close the window without a point and stop requesting frames. */
  #rest(): void {
    this.#open = undefined;
    this.#active = false;
    this.#chain += 1;
    const raf = this.#raf;
    this.#raf = undefined;
    if (raf !== undefined) {
      try {
        this.#env.cancelAnimationFrame?.(raf);
      } catch {
        /* best-effort */
      }
    }
  }

  #openBurst(now: number): void {
    this.#burstAt = now;
    this.#openWindow(now);
    this.#arm(this.#chain);
  }

  #openWindow(at: number): void {
    this.#open = at;
    this.#frames = 0;
    this.#continued = false;
    this.#cold = !this.#seenFrame;
    this.#proven = false;
    this.#waited = false;
  }

  /**
   * An input while not yet active. The window a burst has open carries on; otherwise one opens. An input delivered
   * late (the main thread was blocked) opens the window when it HAPPENED, so the point shows the stall. Only a
   * trusted event is believed: a script can dispatch one that holds any `timeStamp`.
   */
  #wake(event: unknown): void {
    const now = this.#now();
    const { type, isTrusted, timeStamp } = (event ?? {}) as {
      type?: unknown;
      isTrusted?: unknown;
      timeStamp?: unknown;
    };
    const open = this.#open;
    const cold = open === undefined ? !this.#seenFrame : this.#cold;
    const proof = isTrusted === true && (!cold || DISCRETE_EVENTS.has(type));
    const delay = proof && typeof timeStamp === 'number' ? now - timeStamp : 0;
    const late = delay > STALL_MS && delay < MAX_INPUT_DELAY_MS;
    const at = late ? Math.max(this.#covered, now - delay) : now;
    this.#active = true;
    if (open === undefined) {
      this.#openWindow(at);
      this.#proven = late;
      this.#arm(this.#chain);
    } else if (
      late &&
      (at < open || (this.#cold && !(this.#frames > 0 && this.#firstFrame < at)))
    ) {
      this.#open = at;
      this.#proven = true;
    }
  }

  #arm(chain: number): void {
    const callback = (): void => {
      // A frame already in flight when its chain ended (cancelAnimationFrame missing or failed) must not count or
      // re-arm, or two chains would run and fps would read double.
      if (chain !== this.#chain) return;
      try {
        this.#arm(chain); // first: a failing clock then costs one frame, not the chain
        const now = this.#now();
        if (!Number.isFinite(now)) return;
        if (this.#frames === 0) this.#firstFrame = now;
        this.#lastFrame = now;
        this.#frames += 1;
        this.#seenFrame = true;
      } catch (error) {
        this.#report(error);
      }
    };
    try {
      this.#raf = this.#env.requestAnimationFrame?.(callback);
    } catch (error) {
      this.#rest(); // no chain: rest, so the next input or burst starts one
      throw error;
    }
  }

  /**
   * The rate of the open window at `now`, over its real elapsed time. Frames are timed from the first to the last,
   * so a window that opened or closed between two frames does not read low. A gap at either end longer than
   * {@link STALL_MS}, and than three of the window's own frame intervals (a throttled page), is a stall and stays in
   * the measured time. `undefined` when no time can be measured.
   */
  #rate(open: number, now: number): { fps: number; end: number } | undefined {
    if (!Number.isFinite(now - open)) return undefined;
    const frames = this.#frames;
    if (frames === 0) return now > open ? { fps: 0, end: now } : undefined;
    const first = this.#firstFrame;
    const last = this.#lastFrame;
    const gap = Math.max(STALL_MS, frames > 1 ? (3 * (last - first)) / (frames - 1) : 0);
    const aligned = !this.#proven && (this.#cold || (!this.#continued && first - open <= gap));
    let start = aligned ? first : open;
    let end = now - last > gap ? now : last;
    let intervals = aligned ? frames - 1 : frames;
    // One frame and no interval: it did run, so it is not 0.
    if (intervals === 0) [start, end, intervals] = [open, now, frames];
    return { fps: Math.round(((intervals * 1000) / (end - start)) * 10) / 10, end };
  }

  /** How old the window is: from its first frame when a late one proves nothing, else from its opening. */
  #age(open: number, now: number): number {
    if (!this.#cold || this.#proven) return now - open;
    return this.#frames > 0 ? now - this.#firstFrame : 0;
  }

  /** Too few frames for a steady rate (a throttled page), and the window may still wait for more. */
  #waitsForFrames(age: number, half: number): boolean {
    return this.#frames < MIN_FRAMES && age < MAX_BURST_LENGTHS * half;
  }

  /** Account for the open window's point: where its time ended, and the value to emit (if any). */
  #finish(open: number, now: number): { end: number; fps: number | undefined } {
    const rate = this.#rate(open, now);
    const end = rate?.end ?? now;
    this.#covered = end;
    // The first window without a frame after frames flowed is 0; a continuing stall then waits for one.
    const fps = rate?.fps;
    if (fps !== undefined && this.#frames === 0) this.#seenFrame = false;
    return { end, fps };
  }

  /** Emitted LAST by a tick: a subscriber may unsubscribe, resubscribe or dispatch input from inside. */
  #publishRate(fps: number | undefined): void {
    if (fps !== undefined) this.emit('frameRate', fps); // the emitter isolates and reports a throwing consumer
  }

  /**
   * The rate of the frames counted in the CURRENT (partial) window, for a consumer that must close a recording before the
   * next tick does. It is a probe: it emits nothing and consumes nothing, so the tick still rates the whole window.
   * Undefined while resting or hidden, before any frame, when the clock is unreadable, and for a window younger than
   * {@link MIN_PARTIAL_WINDOW_MS} (a handful of milliseconds holds one frame or none, which would read as a wild rate).
   */
  sampleFrameRate(): number | undefined {
    const open = this.#open;
    if (!this.#running || !this.#seenFrame || open === undefined) return undefined;
    let now: number;
    try {
      now = this.#now();
    } catch (error) {
      this.#report(error);
      return undefined;
    }
    if (!(this.#age(open, now) >= MIN_PARTIAL_WINDOW_MS)) return undefined;
    return this.#rate(open, now)?.fps;
  }

  #tick(): void {
    let now: number;
    try {
      now = this.#now();
    } catch (error) {
      this.#report(error); // an unreadable clock skips this tick
      return;
    }
    if (!Number.isFinite(now)) return;
    const length = this.#windowMs();
    if (this.#input) {
      this.#input = false;
      this.#inputAt = now;
    }
    const open = this.#open;
    if (open === undefined) {
      // A NaN or future burst time (an unreadable or stepped-back clock) must not silence the bursts.
      const since = now - this.#burstAt;
      if (!(since >= 0 && since < 5 * length - (1 - TIMER_SLACK) * length)) this.#openBurst(now);
      return;
    }
    if (this.#frames === 0 && !this.#seenFrame) {
      // Nothing to rate: wait for a frame. The window follows the clock, so a pause in rendering is never part of the
      // next point. A window a late input proved blocked gets one tick for its first frame to arrive.
      if (this.#proven && !this.#waited) this.#waited = true;
      else this.#openWindow(now);
      return;
    }
    const age = this.#age(open, now);
    const half = (length / 2) * TIMER_SLACK;
    const quiet = this.#active && now - this.#inputAt >= length * TIMER_SLACK;
    if (this.#active && !quiet) {
      if (age < length * TIMER_SLACK || this.#waitsForFrames(age, half)) return;
      // Carry on: the next window starts where this one's time ended, with the frame chain untouched.
      const { end, fps } = this.#finish(open, now);
      this.#openWindow(end);
      this.#continued = true;
      this.#publishRate(fps);
      return;
    }
    if (age < half) return; // too young for a rate
    if (this.#waitsForFrames(age, half)) return;
    const { fps } = this.#finish(open, now);
    if (quiet) this.#burstAt = now; // just measured: the next burst is a full pause away
    this.#rest();
    this.#publishRate(fps);
  }
}

/** The shortest partial window {@link UiTracker.sampleFrameRate} will rate. */
const MIN_PARTIAL_WINDOW_MS = 500;

const registry = createTrackerRegistry<UiTracker>();

// The key is the window the SDK is bound to; failing that the screen; failing that the env object itself (an
// ad-hoc env then gets a private tracker). Host reads are guarded AND reported.
function keyOf(env: UiEnv, onError?: (error: unknown) => void): object {
  const win = hostRead(() => env.window, onError);
  if (typeof win === 'object' && win !== null) return win;
  const screen = hostRead(() => env.screen, onError);
  if (typeof screen === 'object' && screen !== null) return screen;
  return env;
}

/**
 * The singleton UiTracker for the env's window. Every call (a relaunch included) hands the shared tracker the latest
 * launch's `onError` and the env fields it defines (see {@link UiTracker.rebind}: merge, never drop).
 */
export function uiTrackerFor(env: UiEnv, onError?: (error: unknown) => void): UiTracker {
  return registry.for(
    keyOf(env, onError),
    () => new UiTracker(env, onError),
    (tracker) => tracker.rebind(env, onError),
  );
}

/** Test/teardown: drop the env's tracker (resetting it, so its listeners and timers are released). */
export function resetUiTracker(env: UiEnv): void {
  registry.reset(keyOf(env));
}
