// Electron shows "A JavaScript error occurred in the main process" from an `uncaughtException` listener of its own, and only
// while that is the sole listener. The SDK's listeners are therefore enough to silence it: the app carries on and nothing is
// said. This has Electron's own listener show its dialog again, after the report is filed (bugsee-javascript#1014).
import { reportGuarded } from '@bugsee/util';

type ErrorListener = (error: unknown) => void;

interface ProcessLike {
  listeners?(event: string): unknown[];
  on?(event: string, listener: ErrorListener): unknown;
  off?(event: string, listener: ErrorListener): unknown;
  listenerCount?(event: string, ...rest: unknown[]): number;
}

const EVENT = 'uncaughtException';
/** Emitted for an exception before its listeners run; listening to it changes nothing about what becomes of the exception. */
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

/** Run Electron's `listener` as it would have run without ours: for that one synchronous call it counts itself alone. */
function runAlone(proc: ProcessLike, listener: ErrorListener, error: unknown): void {
  const own = Object.getOwnPropertyDescriptor(proc, 'listenerCount');
  const count = proc.listenerCount as NonNullable<ProcessLike['listenerCount']>;
  proc.listenerCount = (event, ...rest) => (event === EVENT ? 1 : count.call(proc, event, ...rest));
  try {
    listener.call(proc, error);
  } finally {
    if (own === undefined) delete proc.listenerCount;
    else Object.defineProperty(proc, 'listenerCount', own);
  }
}

export interface MainErrorDialogDeps {
  /** The main process (`process`). */
  proc: object;
  /** What {@link findElectronErrorListener} found before the SDK added any. */
  listener: ErrorListener;
  /** The `uncaughtException` listeners the SDK added. */
  sdkListeners: readonly unknown[];
  client: { flush(timeout?: number): Promise<unknown> };
  /** How long the report may take before the dialog is shown regardless. */
  timeoutMs: number;
  onError?: (error: unknown) => void;
}

/** Show Electron's error dialog for an exception only the SDK and Electron listen for. Returns the removal. */
export function installMainErrorDialog(deps: MainErrorDialogDeps): () => void {
  const proc = deps.proc as ProcessLike;
  const onException = (error: unknown): void => {
    // Read before any listener has run, so an application's `once` listener is still there: with it, or anyone else, this is
    // handled or was never going to get a dialog.
    const listeners = exceptionListeners(proc);
    if (!listeners.includes(deps.listener)) return;
    if (listeners.some((l) => l !== deps.listener && !deps.sdkListeners.includes(l))) return;
    const show = (): void => {
      try {
        runAlone(proc, deps.listener, error);
      } catch (failure) {
        reportGuarded(deps.onError, failure);
      }
    };
    // The dialog holds the main process until it is dismissed, so the report goes first. It is filed by the listeners that run
    // after this one: flush once they have.
    queueMicrotask(() => {
      void deps.client.flush(deps.timeoutMs).then(show, show);
    });
  };
  proc.on?.(MONITOR, onException);
  return () => {
    proc.off?.(MONITOR, onException);
  };
}
