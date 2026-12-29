import type {
  CaptureAggregator,
  CaptureDataEntry,
  CaptureProvider,
  DetectionProvider,
  OptionsContainer,
  SnapshotWindow,
} from '@bugsee/core';
import { type EventSubscribable, InterceptorBase, neverThrow } from '@bugsee/core';
import { ArrayIsArray, ObjectHasOwn } from '@bugsee/util';

// Runtime capture switches: native turns a source off and on AFTER the page has loaded, over `control.config.capture`.
//
// The effective state of a source is the AND of two values: the LAUNCH value (the option the bundle was started with, which
// the coordinators read once when they start a provider) and the CONTROL value held here (true until native says otherwise).
// A source launched OFF is never started, so no control message can turn it on; a source launched ON runs only while the
// control value is on. Masking is not among the switches and cannot be added to them: `secure` and `snapshot()` have no entry.
//
// "Off" STOPS a provider (its interceptor loses its last subscriber and restores the runtime hook it patched, unless a page library wrapped over it since: then its wrapper stays, inert) rather than filtering
// what it records; "on" starts it again with the options it was launched with. The application's own breadcrumbs are
// FILTERED instead (checked per call by the client's gate; the WebView's `ui.*` source is stopped), and so are system events (`gateSource` in drop mode: re-activating that source would announce
// `process_started` again).
//
// A switch notification is delivered synchronously, and a notification that arrives from INSIDE a provider's own start or stop is not
// supported: native's channel is asynchronous (`evaluateJavascript` / `postMessage`), so it cannot happen on this path.

/** The sources native can switch, named like the launch options they AND with. */
export const CAPTURE_SWITCHES = [
  'captureNetwork',
  'captureWebSocket',
  'captureLogs',
  'captureBreadcrumbs',
  'captureSystemTraces',
  'captureSystemEvents',
  'detectCrashes',
] as const;

export type CaptureSwitch = (typeof CAPTURE_SWITCHES)[number];

export interface CaptureSwitches {
  /**
   * Apply the `config.capture` map of an ADMITTED control message. Only the named switches change; an unknown key is ignored (a
   * newer native may send more); a malformed map (not a plain object) is ignored whole. A value that is not a boolean turns that
   * switch OFF (fail closed, like every capture option) and is reported once per switch.
   */
  apply(map: unknown): void;
  /** The control value of a switch: `true` until native sets it. */
  allows(name: CaptureSwitch): boolean;
  /** Call `listener` with the current value now, then with every CHANGE of it. A throwing listener is reported. */
  bind(name: CaptureSwitch, listener: (on: boolean) => void): void;
}

export function createCaptureSwitches(onError?: (error: unknown) => void): CaptureSwitches {
  const values = new Map<CaptureSwitch, boolean>();
  const listeners = new Map<CaptureSwitch, Array<(on: boolean) => void>>();
  const reported = new Set<CaptureSwitch>();
  const current = (name: CaptureSwitch): boolean => values.get(name) ?? true;
  const notify = (name: CaptureSwitch, on: boolean): void => {
    for (const listener of listeners.get(name) ?? []) {
      neverThrow(() => listener(on), onError);
    }
  };

  return {
    allows: current,
    bind(name, listener): void {
      const list = listeners.get(name) ?? [];
      list.push(listener);
      listeners.set(name, list);
      neverThrow(() => listener(current(name)), onError);
    },
    apply(map): void {
      if (typeof map !== 'object' || map === null || ArrayIsArray(map)) {
        return;
      }
      for (const name of CAPTURE_SWITCHES) {
        if (!ObjectHasOwn(map, name)) {
          continue;
        }
        const value = (map as Record<string, unknown>)[name];
        if (typeof value !== 'boolean' && !reported.has(name)) {
          reported.add(name);
          neverThrow(() => {
            onError?.(new Error(`${name} must be a boolean (got ${typeof value}); using false`));
          }, undefined);
        }
        const before = current(name);
        const on = value === true;
        values.set(name, on);
        if (on !== before) {
          notify(name, on);
        }
      }
    },
  };
}

interface Gate {
  /** The coordinator started the provider (it may be switched off, and then does not run). */
  open(): void;
  /** The coordinator stopped it: ends it for good, whatever native sends next. */
  close(): void;
  readonly running: boolean;
  /** Whether what the provider writes is still accepted: it runs, or its own stop() is in progress (it may flush there). */
  readonly accepting: boolean;
}

/** Told to `begin`: whether the start it belongs to is still the current one (not superseded) and the provider still runs (not stopped, not switched off). */
type IsCurrent = () => boolean;

// One lifecycle for both provider kinds: a provider runs while (its session is open) AND (native allows its source).
function createGate(
  switches: CaptureSwitches,
  name: CaptureSwitch,
  onError: ((error: unknown) => void) | undefined,
  begin: (isCurrent: IsCurrent) => void,
  end: () => void,
): Gate {
  let open = false;
  let running = false;
  // Which start is current: every begin() moves it on, so what an OLDER start handed to the provider (a report sink) goes dead once a
  // newer start runs. A sink also goes dead whenever the provider is not running (stopped, switched off, or never started).
  let generation = 0;
  // A stop() that threw left the provider half attached: it counts as stopped, but the release is retried (before the next start and
  // when the coordinator stops the provider) until it goes through.
  let cleanupPending = false;
  const startProvider = (): void => {
    const mine = ++generation;
    begin(() => mine === generation && running);
  };
  let releasing = false;
  const release = (): void => {
    cleanupPending = true;
    releasing = true;
    try {
      end();
    } finally {
      releasing = false;
    }
    cleanupPending = false;
  };
  const quietEnd = (): void => {
    neverThrow(release, onError); // a rollback that fails stays pending (retried like any failed stop) and is reported
  };
  const sync = (): void => {
    const wanted = open && switches.allows(name);
    if (wanted && !running) {
      if (cleanupPending) {
        try {
          release();
        } catch (error) {
          neverThrow(() => onError?.(error), undefined);
          return; // still attached: do not start a second copy on top of it
        }
      }
      running = true;
      try {
        startProvider();
      } catch (error) {
        running = false;
        quietEnd(); // it may be half started: release whatever it attached
        neverThrow(() => onError?.(error), undefined);
      }
    } else if (!wanted && running) {
      running = false;
      release(); // a throw is reported by the listener guard in `notify`; the provider already counts as stopped
    }
  };
  switches.bind(name, sync);
  return {
    get running() {
      return running;
    },
    get accepting() {
      return running || releasing;
    },
    open(): void {
      open = true;
      if (cleanupPending) {
        try {
          release();
        } catch (error) {
          neverThrow(() => onError?.(error), undefined);
          return; // still attached from before: do not start a second copy on top of it
        }
      }
      // The coordinator's own start: a throw propagates to it (it reports and releases through close()), so `running` is set BEFORE.
      if (switches.allows(name)) {
        running = true;
        startProvider();
      }
    },
    close(): void {
      open = false;
      if (running || cleanupPending) {
        running = false;
        release();
      }
    },
  };
}

/**
 * Wrap a capture provider so native can stop and resume it at runtime. The wrapper IS the provider the coordinator sees (same name,
 * same controlling option), so the launch value still decides whether it ever starts.
 */
export function gateCaptureProvider(
  provider: CaptureProvider,
  switches: CaptureSwitches,
  name: CaptureSwitch,
  onError?: (error: unknown) => void,
): CaptureProvider {
  let options: OptionsContainer | undefined;
  const gate = createGate(
    switches,
    name,
    onError,
    () => provider.start(options as OptionsContainer),
    () => provider.stop(),
  );
  // What the provider writes is accepted only while it counts as running (or inside its own stop()): a provider whose stop() threw before it detached (so it
  // may still be recording) cannot keep filing while native has the source off, or after the coordinator stopped it.
  const shut = (aggregator: CaptureAggregator): CaptureAggregator => ({
    addEntry: (entry) => {
      if (gate.accepting) aggregator.addEntry(entry);
    },
    addEntries: (entries) => {
      if (gate.accepting) aggregator.addEntries(entries);
    },
    clear: () => aggregator.clear(),
  });
  const prepare = provider.prepareSnapshot?.bind(provider);
  return {
    name: provider.name,
    ...(provider.controllingOption !== undefined
      ? { controllingOption: provider.controllingOption }
      : {}),
    init: (init) => provider.init({ ...init, captureAggregator: shut(init.captureAggregator) }),
    start(launchOptions): void {
      options = launchOptions;
      gate.open();
    },
    stop(): void {
      gate.close();
    },
    ...(prepare !== undefined
      ? {
          prepareSnapshot: (window: SnapshotWindow): void | readonly CaptureDataEntry[] =>
            gate.running ? prepare(window) : undefined,
        }
      : {}),
  };
}

/** The detection-provider twin of {@link gateCaptureProvider}. */
export function gateDetectionProvider(
  provider: DetectionProvider,
  switches: CaptureSwitches,
  name: CaptureSwitch,
  onError?: (error: unknown) => void,
): DetectionProvider {
  let args: Parameters<DetectionProvider['start']> | undefined;
  const gate = createGate(
    switches,
    name,
    onError,
    (isCurrent) => {
      const [client, report] = args as Parameters<DetectionProvider['start']>;
      // The sink is shut while native has the source off, the session is over, or a later start superseded this one, so a detector
      // whose stop() failed cannot still file (not even into the session of a previous launch).
      provider.start(client, (request) => (isCurrent() ? report(request) : undefined));
    },
    () => provider.stop(),
  );
  return {
    name: provider.name,
    ...(provider.controllingOption !== undefined
      ? { controllingOption: provider.controllingOption }
      : {}),
    start(client, report): void {
      args = [client, report];
      gate.open();
    },
    stop(): void {
      gate.close();
    },
  };
}

// A listener on the source: the relay below subscribes to the real source only while a listener exists AND native allows the source.
class SwitchedSource<M extends Record<string, unknown>> extends InterceptorBase<M> {
  readonly name = 'switched-source';
  #off: (() => void) | undefined;
  #live = false;
  readonly #source: EventSubscribable<M>;
  readonly #allowed: () => boolean;
  readonly #drop: boolean;

  constructor(source: EventSubscribable<M>, allowed: () => boolean, drop: boolean) {
    super();
    this.#source = source;
    this.#allowed = allowed;
    this.#drop = drop;
  }

  /** Reconcile the subscription with (listeners present AND allowed). */
  refresh(): void {
    const wanted = this.#live && (this.#drop || this.#allowed());
    if (wanted && this.#off === undefined) {
      this.#off = this.#source.onAny((name, payload) => {
        if (!this.#allowed()) {
          return; // only DROP mode gets here (a released source has no subscription): it stays subscribed, so it never re-announces itself on resume; only the relay is shut
        }
        this.emit(name, payload);
      });
    } else if (!wanted && this.#off !== undefined) {
      const off = this.#off;
      this.#off = undefined; // first: a release that throws must not leave a stale handle that blocks the next resubscription
      off();
    }
  }

  protected onActivate(): void {
    this.#live = true;
    this.refresh();
  }

  protected override onDeactivate(): void {
    this.#live = false;
    this.refresh();
  }
}

/**
 * A view of `source` for a LISTENER that is not itself a capture source (the crash detectors read the network feed to attribute a
 * failed request to an error). It listens to `source` only while it has listeners and native allows `name`, so such a listener never
 * keeps the source's runtime hook installed after native switched the source off.
 *
 * `mode: 'drop'` is for a source whose ACTIVATION has side effects that must not repeat (the system-events source announces
 * `process_started` every time it activates): it stays subscribed while there is a listener, and only what it emits is dropped while
 * native has the source off.
 */
export function gateSource<M extends Record<string, unknown>>(
  source: EventSubscribable<M>,
  switches: CaptureSwitches,
  name: CaptureSwitch,
  mode: 'release' | 'drop' = 'release',
): EventSubscribable<M> {
  const view = new SwitchedSource<M>(source, () => switches.allows(name), mode === 'drop');
  switches.bind(name, () => view.refresh());
  return view;
}
