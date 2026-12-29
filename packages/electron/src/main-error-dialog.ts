// Electron shows "A JavaScript error occurred in the main process" from an `uncaughtException` listener of its own, and only
// while that is the sole listener. The SDK's listeners are therefore enough to silence it: the app carries on and nothing is
// said. This has Electron's own listener show its dialog after all (bugsee-javascript#1014).
import {
  createEventLoopWatchdog,
  type EventLoopWatchdog,
  type EventLoopWatchdogDeps,
} from '@bugsee/node';
import {
  ObjectGetOwnPropertyDescriptor,
  ObjectHasOwn,
  ObjectIsExtensible,
  ReflectApply,
  reportGuarded,
} from '@bugsee/util';

type ErrorListener = (error: unknown) => void;

interface ProcessLike {
  listeners?(event: string): unknown[];
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  prependListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  listenerCount?(event: string, ...rest: unknown[]): number;
}

const EVENT = 'uncaughtException';
/** `node:domain` adds a listener of this name next to any other, and leaves it there: nobody's handler. */
const DOMAINS_OWN = 'domainUncaughtExceptionClear';

/**
 * Electron's built-in listener, told by its source: the dialog's title, the call that shows it, and the listener count it decides
 * by. Anything that does not say all three is taken for the application's own, and then nothing changes.
 */
function isElectrons(listener: unknown): listener is ErrorListener {
  if (typeof listener !== 'function' || listener.length !== 1 || listener.name !== '') return false;
  const source = String(listener);
  return (
    source.includes('A JavaScript error occurred in the main process') &&
    source.includes('showErrorBox') &&
    source.includes('listenerCount')
  );
}

/** The `uncaughtException` listeners `proc` has now; none when it cannot say. Never throws. */
export function exceptionListeners(proc: object): unknown[] {
  try {
    return (proc as ProcessLike).listeners?.(EVENT) ?? [];
  } catch {
    return [];
  }
}

/** Electron's listener among `proc`'s, or undefined when there is none we are sure of. Never throws. */
export function findElectronErrorListener(proc: object): ErrorListener | undefined {
  return exceptionListeners(proc).find(isElectrons);
}

/**
 * Run Electron's `listener` as it would have run without ours: the one time it asks how many listeners there are, it is told
 * that it is alone. What it does next (the dialog) happens later, with the process as it was. A process that is frozen, or whose
 * `listenerCount` someone else has replaced, is left alone, and there is no dialog.
 */
function runAlone(
  proc: ProcessLike,
  listener: ErrorListener,
  error: unknown,
  showing: (() => void) | undefined,
): void {
  if (ObjectHasOwn(proc, 'listenerCount') || !ObjectIsExtensible(proc)) return;
  const count = proc.listenerCount as NonNullable<ProcessLike['listenerCount']>;
  function alone(this: unknown, event: string, ...rest: unknown[]): number {
    if (this !== proc || event !== EVENT || rest.length > 0) {
      return ReflectApply(count, this, [event, ...rest]) as number;
    }
    delete proc.listenerCount;
    return 1;
  }
  proc.listenerCount = alone;
  try {
    showing?.();
    ReflectApply(listener, proc, [error]);
  } finally {
    // it never asked
    if (ObjectGetOwnPropertyDescriptor(proc, 'listenerCount')?.value === alone) {
      delete proc.listenerCount;
    }
  }
}

export interface MainErrorDialogDeps {
  /** The main process (`process`). Must already carry the SDK's own `uncaughtException` listeners. */
  proc: object;
  /** What {@link findElectronErrorListener} found before the SDK added any. */
  listener: ErrorListener;
  /** The `uncaughtException` listeners the SDK added. */
  sdkListeners: readonly unknown[];
  /** Called just before Electron's listener runs to show the dialog. */
  showing?: () => void;
  onError?: (error: unknown) => void;
}

export interface DialogTime {
  /** A dialog is about to block the main process. */
  opens(): void;
  /** Whether a stall that began at `startedAt` and was measured at `measuredAt` (both `Date.now()`) is a dialog's. */
  covers(startedAt: number, measuredAt: number): boolean;
  /** Call `then` once a dialog has closed. One listener, the latest. */
  onClose(then: () => void): void;
}

/**
 * Electron's listener shows the dialog one or two promise steps after it is called. Well past that, and still before any timer:
 * microtasks all run first.
 */
const STEPS_PAST_THE_DIALOG = 10;
/** Closed dialogs remembered, for the hang reports delivered late. An application that keeps throwing adds one each time. */
const DIALOGS_KEPT = 16;

function afterSteps(steps: number, then: () => void): void {
  queueMicrotask(steps === 0 ? then : () => afterSteps(steps - 1, then));
}

/**
 * When Electron's dialog was open, marked by microtasks queued around Electron's own. Not by the exception and not by a timer:
 * after an exception node runs what timers are due before any microtask, and a hang of the application's there, or in a timer
 * that fell due while the dialog was up, is not the dialog's.
 */
export function createDialogTime(): DialogTime {
  const spans: { from: number; to: number }[] = [];
  let closed: (() => void) | undefined;
  return {
    opens(): void {
      const span = { from: Number.POSITIVE_INFINITY, to: Number.POSITIVE_INFINITY };
      spans.push(span);
      queueMicrotask(() => {
        span.from = Date.now();
        afterSteps(STEPS_PAST_THE_DIALOG, () => {
          span.to = Date.now();
          // they close in the order they opened, so the first is never one still open
          if (spans.length > DIALOGS_KEPT) spans.shift();
          closed?.();
        });
      });
    },
    covers: (startedAt, measuredAt) =>
      spans.some((span) => measuredAt > span.from && startedAt < span.to),
    onClose(then): void {
      closed = then;
    },
  };
}

/**
 * The `hangWatchdogFactory` that does not report the dialog as a hang. The watchdog runs on: the dialog is the only thing left
 * out, and a hang from before it, delivered once it closes, is still reported. The heartbeat is beaten as the dialog closes:
 * a stall that begins then would otherwise be measured from the last beat before the dialog, and left out with it.
 */
export function watchdogOutsideDialog(
  dialog: DialogTime,
  create: (deps: EventLoopWatchdogDeps) => EventLoopWatchdog = createEventLoopWatchdog,
): (deps: EventLoopWatchdogDeps) => EventLoopWatchdog {
  return (deps) => {
    const { scheduler } = deps;
    return create({
      ...deps,
      ...(scheduler !== undefined
        ? {
            scheduler: {
              setInterval: (beat: () => void, ms: number): unknown => {
                dialog.onClose(beat); // the watchdog's one interval is its heartbeat
                return scheduler.setInterval(beat, ms);
              },
              clearInterval: (handle: unknown): void => scheduler.clearInterval(handle),
            },
          }
        : {}),
      onHang: (level, durationMs, startedAt) => {
        if (!dialog.covers(startedAt, startedAt + durationMs)) {
          deps.onHang(level, durationMs, startedAt);
        }
      },
    });
  };
}

/**
 * Show Electron's error dialog for an exception only the SDK and Electron listen for. Returns the removal.
 *
 * The listener added here is put first, so it counts the listeners where Electron's does: what was added with `once` or
 * `prependOnceListener` has run, or not yet, for both alike. Electron's listener shows the dialog in a later microtask, so the
 * SDK's listeners have filed the report by then.
 */
export function installMainErrorDialog(deps: MainErrorDialogDeps): () => void {
  const proc = deps.proc as ProcessLike;
  let released = false;
  const onException = (error: unknown): void => {
    // An emit runs over a copy of the listeners, so this can run after its removal, or after Electron's was removed.
    const listeners = exceptionListeners(proc);
    if (released || !listeners.includes(deps.listener)) return;
    const ours = (l: unknown): boolean =>
      l === deps.listener ||
      l === onException ||
      deps.sdkListeners.includes(l) ||
      (l as { name?: unknown }).name === DOMAINS_OWN;
    if (!listeners.every(ours)) return; // the application's own: it handles the exception
    try {
      runAlone(proc, deps.listener, error, deps.showing);
    } catch (failure) {
      reportGuarded(deps.onError, failure); // a throw out of here would end the process
    }
  };
  const release = (): void => {
    released = true;
    proc.off?.(EVENT, onException);
    proc.off?.('removeListener', onRemoved);
  };
  // Without Electron's listener there is no dialog to show, and ours must not stand as a handler of the exception. Not at once:
  // `removeAllListeners` walks the live array, and taking ours out of it there makes it throw. It may also be added back.
  const onRemoved = (event: unknown, listener: unknown): void => {
    if (event !== EVENT || listener !== deps.listener) return;
    queueMicrotask(() => {
      if (exceptionListeners(proc).includes(deps.listener)) return;
      try {
        release();
      } catch (failure) {
        reportGuarded(deps.onError, failure);
      }
    });
  };
  proc.prependListener?.(EVENT, onException);
  proc.on?.('removeListener', onRemoved);
  return release;
}
