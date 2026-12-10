import process from 'node:process';
import type { SystemEvent } from '@bugsee/capture';
import {
  bounded,
  type Interceptor,
  InterceptorBase,
  MAX_TEXT_FIELD_LENGTH,
  messageText,
} from '@bugsee/core';
import { EventName } from '@bugsee/protocol';
import type { ProcessTracker } from '@bugsee/trackers/node';
import { MathRound, reportGuarded } from '@bugsee/util';
import type { ProcessEvents } from './detection-providers';
import { markOwnHandler, recordForeignListeners, releaseSignalToDefault } from './process-policy';

// Node system-event SOURCE for @bugsee/capture's systemEventsProvider (Android events.system parity,
// Node subset). A listenable InterceptorBase: while active it emits a 'process_started' marker, then
// forwards process lifecycle events via process.on — 'process_exiting' (the 'exit' event, with code),
// 'process_before_exit' (the 'beforeExit' clean-drain event, distinct from exit), 'process_warning'
// (deprecations/etc.), and 'process_signal' for termination signals (SIGTERM/SIGINT). On deactivate it
// removes the listeners. It also forwards the ProcessTracker's `gc` stage as a `gc` event (see below). Mobile-only system events (activity lifecycle, orientation, keyboard, clipboard)
// have no Node analog.
//
// SIGNAL SAFETY: registering a signal listener SUPPRESSES Node's default termination, so a naive observer
// would hang a process that has no other handler. We capture passively: emit the event, then hand the signal
// back via the shared `releaseSignalToDefault` rule — remove our handler, and re-raise only if NO listener
// remains. That rule is shared with launch's flush-on-signal hook because it has to hold when
// SEVERAL Bugsee listeners are installed, which the earlier `listenerCount === 1` gate did not: a second
// Bugsee listener made the count 2, both handlers read that as "the app owns shutdown", and the signal was
// never released — a SIGTERM left the process running forever.

// GC (`gc`, JS-specific, params {count, pauseMs, maxPauseMs}): one event per sampling interval that had at least one
// collection; a quiet interval writes NOTHING (omit, never zero). The tracker OWNS the single GC observer and arms
// it only while a `gc` listener exists, so this source subscribes LAZILY (first event subscriber) and releases on
// stop: with `captureSystemEvents:false` nothing is ever attached. Bun gates the tracker's gc source off
// (`measuresGc:false`: their observer is blind), so the stage never emits there.

const DEFAULT_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

export interface NodeSystemEventsOptions {
  /** Termination signals to capture passively. Default ['SIGTERM', 'SIGINT']. */
  signals?: readonly string[];
  /** The shared ProcessTracker whose `gc` stage feeds the `gc` event. Absent: no `gc` event. */
  processTracker?: Pick<ProcessTracker, 'on'>;
  /** Reports a failed tracker subscription (never throws into the provider). */
  onError?: (error: unknown) => void;
}

// Pause figures are float noise past the microsecond (21.458208084106445): three decimals.
const ms3 = (ms: number): number => MathRound(ms * 1000) / 1000;

// Round 22: read guarded and bounded. This is a listener on the application's process: a throwing getter or a revoked Proxy threw out
// of `emit('warning')` (the listeners after it never ran; through `process.emitWarning`, an uncaught exception), and a 50 MB message
// was copied whole. A name that cannot be read is left out; a message that cannot be, empty.
const warningParams = (warning: unknown): Record<string, unknown> => {
  let name: unknown;
  try {
    name = warning instanceof Error ? warning.name : undefined;
  } catch {
    // a throwing getter, a revoked Proxy: no name
  }
  return {
    ...(typeof name === 'string' ? { name: bounded(name, MAX_TEXT_FIELD_LENGTH) } : {}),
    message: messageText(warning, ''),
  };
};

class NodeSystemEventsSource extends InterceptorBase<{ event: SystemEvent }> {
  readonly name = 'node-system-events';
  readonly #proc: ProcessEvents;
  readonly #signalHandlers: Map<string, (...args: unknown[]) => void>;
  readonly #tracker: Pick<ProcessTracker, 'on'> | undefined;
  readonly #onError: ((error: unknown) => void) | undefined;
  #offGc: (() => void) | undefined;
  /** Releases of the per-signal emit records (round 23: the re-raise is decided from the listeners present BEFORE the emit). */
  #emitRecordReleases: Array<() => void> = [];

  readonly #onExit = (...args: unknown[]): void => {
    this.emit('event', {
      name: EventName.PROCESS_EXITING,
      params: { code: typeof args[0] === 'number' ? args[0] : 0 },
    });
  };
  readonly #onBeforeExit = (...args: unknown[]): void => {
    this.emit('event', {
      name: EventName.PROCESS_BEFORE_EXIT,
      params: { code: typeof args[0] === 'number' ? args[0] : 0 },
    });
  };
  readonly #onWarning = (...args: unknown[]): void => {
    this.emit('event', { name: EventName.PROCESS_WARNING, params: warningParams(args[0]) });
  };

  constructor(proc: ProcessEvents, options: NodeSystemEventsOptions = {}) {
    super(options.onError);
    this.#proc = proc;
    this.#tracker = options.processTracker;
    this.#onError = options.onError;
    const signals = options.signals ?? DEFAULT_SIGNALS;
    // Marked as Bugsee's own so `foreignListenerCount` (the crash/rejection policy) does not mistake this
    // observer for a host signal handler.
    this.#signalHandlers = new Map(
      signals.map((sig) => [sig, markOwnHandler(() => this.#onSignal(sig))]),
    );
  }

  #onSignal(signal: string): void {
    this.emit('event', { name: EventName.PROCESS_SIGNAL, params: { signal } });
    const handler = this.#signalHandlers.get(signal);
    if (handler !== undefined) {
      releaseSignalToDefault(this.#proc, signal, handler);
    }
  }

  protected onActivate(): void {
    this.emit('event', { name: EventName.PROCESS_STARTED });
    this.#proc.on('exit', this.#onExit);
    this.#proc.on('beforeExit', this.#onBeforeExit);
    this.#proc.on('warning', this.#onWarning);
    for (const [signal, handler] of this.#signalHandlers) {
      this.#proc.on(signal, handler);
      this.#emitRecordReleases.push(recordForeignListeners(this.#proc, signal));
    }
    if (this.#tracker !== undefined) {
      try {
        this.#offGc = this.#tracker.on('gc', (g) => {
          if (g.count > 0) {
            this.emit('event', {
              name: EventName.GC,
              params: { count: g.count, pauseMs: ms3(g.pauseMs), maxPauseMs: ms3(g.maxPauseMs) },
            });
          }
        });
      } catch (error) {
        reportGuarded(this.#onError, error); // a broken tracker must not cost the process events
      }
    }
  }

  protected override onDeactivate(): void {
    try {
      this.#offGc?.();
    } catch (error) {
      reportGuarded(this.#onError, error);
    }
    this.#proc.off('exit', this.#onExit);
    this.#proc.off('beforeExit', this.#onBeforeExit);
    this.#proc.off('warning', this.#onWarning);
    for (const [signal, handler] of this.#signalHandlers) {
      this.#proc.off(signal, handler);
    }
    for (const release of this.#emitRecordReleases.splice(0)) {
      release();
    }
  }
}

export function createNodeSystemEventsSource(
  proc: ProcessEvents = process,
  options: NodeSystemEventsOptions = {},
): Interceptor<{ event: SystemEvent }> {
  return new NodeSystemEventsSource(proc, options);
}
