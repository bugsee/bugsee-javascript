// Electron shows "A JavaScript error occurred in the main process" from an `uncaughtException` listener of its own, and only
// while that is the sole listener. The SDK's listeners are therefore enough to silence it: the app carries on and nothing is
// said. This has Electron's own listener show its dialog after all (bugsee-javascript#1014).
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
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  listenerCount?(event: string, ...rest: unknown[]): number;
}

const EVENT = 'uncaughtException';
/** Emitted for an exception Node raises, before any listener of it has run. */
const MONITOR = 'uncaughtExceptionMonitor';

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
function runAlone(proc: ProcessLike, listener: ErrorListener, error: unknown): void {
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
  onError?: (error: unknown) => void;
}

/**
 * Show Electron's error dialog for an exception only the SDK and Electron listen for. Returns the removal.
 *
 * The listener added here runs after the SDK's, so the report has been filed (its marker is on disk, and it is delivered on the
 * next start if the application is ended from the dialog). Electron's dialog then comes when it would have.
 */
export function installMainErrorDialog(deps: MainErrorDialogDeps): () => void {
  const proc = deps.proc as ProcessLike;
  // Who listened when the exception was raised: an application's `once` listener is gone by the time ours runs.
  let raised: { readonly error: unknown; readonly listeners: unknown[] } | undefined;
  const onMonitor = (error: unknown): void => {
    raised = { error, listeners: exceptionListeners(proc) };
  };
  const onException = (error: unknown): void => {
    // Without a monitor event (an `emit` of the exception by hand, as Electron does when the app's entry fails to load) the
    // listeners are read now.
    const listeners =
      raised !== undefined && raised.error === error ? raised.listeners : exceptionListeners(proc);
    raised = undefined;
    const ours = (l: unknown): boolean =>
      l === deps.listener || l === onException || deps.sdkListeners.includes(l);
    if (!listeners.every(ours)) return; // the application's own: it handles the exception
    try {
      runAlone(proc, deps.listener, error);
    } catch (failure) {
      reportGuarded(deps.onError, failure); // a throw out of here would end the process
    }
  };
  const release = (): void => {
    proc.off?.(MONITOR, onMonitor);
    proc.off?.(EVENT, onException);
    proc.off?.('removeListener', onRemoved);
  };
  // Without Electron's listener there is no dialog to show, and ours must not stand as a handler of the exception.
  const onRemoved = (event: unknown, listener: unknown): void => {
    if (event === EVENT && listener === deps.listener) release();
  };
  proc.on?.(MONITOR, onMonitor);
  proc.on?.(EVENT, onException);
  proc.on?.('removeListener', onRemoved);
  return release;
}
