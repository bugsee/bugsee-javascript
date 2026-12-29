// When the work that the page's load does not need runs: after `load`, in idle time.

/** The window members used; a page may lack or have replaced any of them. */
export interface AfterLoadWindow {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: never): void;
  requestIdleCallback?(callback: () => void, options: { timeout: number }): unknown;
  cancelIdleCallback?(handle: never): void;
}

/** A page whose `load` never fires (a resource that never ends) gets the work after this long. */
const LOAD_FALLBACK_MS = 10_000;
/** A page with no idle time still gets it after this long. */
const IDLE_TIMEOUT_MS = 500;

/**
 * A scheduler for one `run` at a time: it calls `run` in its own task once the document has loaded (or the fallback has passed), in
 * idle time where the engine has it. Returns a cancel. Throws what the window's own members throw.
 */
export function createAfterLoadScheduler(
  window: AfterLoadWindow,
  document: { readonly readyState?: string } | undefined,
): (run: () => void) => () => void {
  let loaded = false;
  return (run) => {
    let cancel: (() => void) | undefined;
    const inIdleTime = (): void => {
      if (window.requestIdleCallback !== undefined) {
        const handle = window.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS }) as never;
        cancel = () => window.cancelIdleCallback?.(handle);
      } else {
        const handle = window.setTimeout(run, 0) as never;
        cancel = () => window.clearTimeout(handle);
      }
    };
    if (loaded || document?.readyState === 'complete') {
      inIdleTime();
    } else {
      let timer: unknown;
      const stopWaiting = (): void => {
        window.removeEventListener('load', ready);
        window.clearTimeout(timer as never);
      };
      const ready = (): void => {
        stopWaiting();
        loaded = true;
        inIdleTime();
      };
      window.addEventListener('load', ready);
      timer = window.setTimeout(ready, LOAD_FALLBACK_MS);
      cancel = stopWaiting;
    }
    return () => cancel?.();
  };
}
