import { InterceptorBase } from '../interceptor-base';
import { createTrackerRegistry } from '../tracker-registry';
import { hostRead } from './host-read';

// Browser COMPUTE PRESSURE tracker (domain tracker; Android reference: the thermal tracker). It wraps the Compute
// Pressure API: `new PressureObserver(callback).observe('cpu', { sampleInterval })`, which reports the user agent's
// summary of CPU load AND thermal throttling as `nominal` / `fair` / `serious` / `critical`.
//
// Support: Chromium 125+ on DESKTOP only (not Android, not Firefox, not Safari). Where `PressureObserver` is absent the
// tracker never activates anything and emits nothing (an insecure page has no `PressureObserver`: the interface is
// secure-context only).
//
// NO PERMISSION PROMPT: the API has no permission and shows no UI. It is gated by the `compute-pressure` Permissions
// Policy (default `self`), so `observe()` may REJECT (NotAllowedError in a cross-origin frame without the policy,
// NotSupportedError for a source the device lacks). A rejection is
// the normal "this page may not know" answer: it is swallowed silently, never reported, and costs only this trace.
// The user agent delivers records only to a frame that HAS FOCUS (the W3C rule is "implicit focus", which also admits a frame
// that is capturing media or in Picture-in-Picture), so a background tab normally gets none and is simply silent. The last
// state may therefore be old; `currentLive()` re-states it only while the page is visible and focused, and only if no blur
// or visibility change happened since the last record (nothing guarantees a fresh record when focus returns).
//
// SINGLETON per key object (see `pressureTrackerFor`). The observer lives only while somebody subscribes: the last
// unsubscribe disconnects it. The last state is retained (`current()`), though it can be old: nothing is delivered while
// the frame is hidden or unfocused, so a consumer must treat it as "last known", not "now".

export type PressureState = 'nominal' | 'fair' | 'serious' | 'critical';
export interface PressureRecordLike {
  source?: unknown;
  state?: unknown;
  time?: unknown;
}
export interface PressureObserverLike {
  observe(source: 'cpu', options?: { sampleInterval?: number }): Promise<void>;
  disconnect(): void;
}
export type PressureObserverCtor = new (
  callback: (records: readonly PressureRecordLike[]) => void,
) => PressureObserverLike;

/** All the tracker needs from a launch. `PressureObserver` is absent where the API is unsupported. */
export interface PressureEnv {
  PressureObserver?: PressureObserverCtor;
  /** The singleton key (see `pressureTrackerFor`); its `blur` marks the retained state as possibly outdated. */
  window?: object & EventTargetLike;
  /** Read by `currentLive()` (visible and focused); its `visibilitychange` marks the retained state as possibly outdated. */
  document?: EventTargetLike & { readonly visibilityState?: string; hasFocus?(): boolean };
}
export interface EventTargetLike {
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}
export interface PressureEvents {
  state: { state: PressureState };
}

/** The `observe()` sampling period: the API clamps it to what the user agent supports; 1 s is the finest worth asking for. */
export const PRESSURE_SAMPLE_INTERVAL_MS = 1000;

function isPressureState(value: unknown): value is PressureState {
  return value === 'nominal' || value === 'fair' || value === 'serious' || value === 'critical';
}

export class PressureTracker extends InterceptorBase<PressureEvents> {
  readonly name = 'browser-pressure';
  #ctor: PressureObserverCtor | undefined;
  #document: PressureEnv['document'];
  #window: PressureEnv['window'];
  #generation = 0;
  #observer: PressureObserverLike | undefined;
  #state: PressureState | undefined;
  /** True once the CURRENT observer has delivered a record: a state retained from before a stop is not the one in force. */
  #fresh = false;
  /** Present only while the blur / visibilitychange listeners are attached. */
  #listening: { off: () => void } | undefined;
  readonly #report: { fn: ((error: unknown) => void) | undefined };

  constructor(env: PressureEnv, onError?: (error: unknown) => void) {
    const report = { fn: onError };
    super((error) => report.fn?.(error));
    this.#report = report;
    this.#ctor = env.PressureObserver;
    this.#document = env.document;
    this.#window = env.window;
  }

  /** Hand the latest launch's seams to this shared tracker (a defined value replaces ours; undefined never clobbers). */
  rebind(env: PressureEnv, onError?: (error: unknown) => void): void {
    if (onError !== undefined) this.#report.fn = onError;
    if (env.PressureObserver !== undefined) this.#ctor = env.PressureObserver;
    const moved =
      (env.document !== undefined && env.document !== this.#document) ||
      (env.window !== undefined && env.window !== this.#window);
    if (env.document !== undefined) this.#document = env.document;
    if (env.window !== undefined) this.#window = env.window;
    if (moved && this.#listening !== undefined) {
      this.#unlisten(); // a running tracker follows its new targets
      this.#listen();
    }
  }

  /** Last known state; undefined until the first record. Retained after the last unsubscribe. */
  current(): PressureState | undefined {
    return this.#state;
  }

  /**
   * The last state, but ONLY while the frame is visible AND focused, once the CURRENT observer has delivered a record, and
   * with no blur / visibility change since that record (a state may then have moved with nothing delivered, and the API
   * guarantees no fresh record on return). The API reports state changes (a steady state may be delivered only once);
   * this is what lets a report re-state it. Undefined when hidden, unfocused, outdated, or when either cannot be read
   * (omit, never guess).
   */
  currentLive(): PressureState | undefined {
    const report = (error: unknown): void => this.#report.fn?.(error);
    const doc = this.#document;
    const visible = hostRead(() => doc?.visibilityState, report) === 'visible';
    const focused = hostRead(() => doc?.hasFocus?.(), report) === true;
    return this.#fresh && visible && focused ? this.#state : undefined;
  }

  /** Test/teardown: disconnect and forget the state. */
  reset(): void {
    this.#generation += 1;
    this.#unlisten();
    this.#disconnect();
    this.#state = undefined;
    this.#fresh = false;
  }

  protected onActivate(): void {
    const Ctor = this.#ctor;
    if (Ctor === undefined) return;
    const mine = ++this.#generation;
    this.#fresh = false; // wait for this observer's first record before re-stating anything
    let observer: PressureObserverLike;
    try {
      observer = new Ctor((records) => this.#onRecords(mine, records));
    } catch (error) {
      this.#report.fn?.(error); // a constructor that throws is a bug in the host, not a policy answer
      return;
    }
    this.#observer = observer;
    this.#listen();
    try {
      observer.observe('cpu', { sampleInterval: PRESSURE_SAMPLE_INTERVAL_MS }).then(
        () => {},
        () => {}, // permissions policy / unsupported source: quietly no trace
      );
    } catch {
      /* a synchronous throw is the same answer */
    }
  }

  protected override onDeactivate(): void {
    this.#generation += 1; // a callback still queued is ignored
    this.#unlisten();
    this.#disconnect();
  }

  // Blur / hide means records stop and the state may move unseen: it stops being re-statable until a new record arrives.
  #listen(): void {
    const report = (error: unknown): void => this.#report.fn?.(error);
    const win = this.#window;
    const doc = this.#document;
    const outdated = (): void => {
      this.#fresh = false;
    };
    hostRead(() => win?.addEventListener?.('blur', outdated), report);
    hostRead(() => doc?.addEventListener?.('visibilitychange', outdated), report);
    this.#listening = {
      off: () => {
        hostRead(() => win?.removeEventListener?.('blur', outdated), report);
        hostRead(() => doc?.removeEventListener?.('visibilitychange', outdated), report);
      },
    };
  }

  #unlisten(): void {
    const listening = this.#listening;
    this.#listening = undefined;
    listening?.off();
  }

  #disconnect(): void {
    const observer = this.#observer;
    this.#observer = undefined;
    if (observer === undefined) return;
    try {
      observer.disconnect();
    } catch {
      /* best-effort */
    }
  }

  // The callback runs from the browser's task queue: nothing may throw out of it.
  #onRecords(mine: number, records: readonly PressureRecordLike[]): void {
    if (this.#generation !== mine) return;
    const report = (error: unknown): void => this.#report.fn?.(error);
    // Batches are in time order: the last cpu record is the state in force.
    let latest: PressureState | undefined;
    for (const record of records) {
      const source = hostRead(() => record.source, report);
      const state = hostRead(() => record.state, report);
      if (source === 'cpu' && isPressureState(state)) latest = state;
    }
    if (latest === undefined) return;
    this.#state = latest;
    this.#fresh = true;
    this.emit('state', { state: latest });
  }
}

const registry = createTrackerRegistry<PressureTracker>();

function keyOf(env: PressureEnv): object {
  return typeof env.window === 'object' && env.window !== null ? env.window : env;
}

/** The singleton PressureTracker for the env's window; every call hands it the latest launch's seams. */
export function pressureTrackerFor(
  env: PressureEnv,
  onError?: (error: unknown) => void,
): PressureTracker {
  const seams: PressureEnv = {
    ...(env.PressureObserver !== undefined ? { PressureObserver: env.PressureObserver } : {}),
    ...(env.document !== undefined ? { document: env.document } : {}),
    ...(env.window !== undefined ? { window: env.window } : {}),
  };
  return registry.for(
    keyOf(env),
    () => new PressureTracker(seams, onError),
    (tracker) => tracker.rebind(seams, onError),
  );
}

/** Test/teardown: drop the env's tracker (disconnecting its observer). */
export function resetPressureTracker(env: PressureEnv): void {
  registry.reset(keyOf(env));
}
