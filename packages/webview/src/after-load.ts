// When the work that the page's load does not need runs: after `load`, in idle time.

import type { RunBudget } from '@bugsee/capture';

/** The window members used; a page may lack or have replaced any of them. */
export interface AfterLoadWindow {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: never): void;
  requestIdleCallback?(
    callback: (deadline?: RunBudget) => void,
    options: { timeout: number },
  ): unknown;
  cancelIdleCallback?(handle: never): void;
}

/** A page whose `load` never fires (a resource that never ends) gets the work after this long. */
const LOAD_FALLBACK_MS = 10_000;
/** A page with no idle time still gets it after this long. */
const IDLE_TIMEOUT_MS = 500;
/** And after a run that only the timeout brought, the next comes this soon: such a run writes one resource (#1044). */
const BUSY_TIMEOUT_MS = 50;

/**
 * A scheduler for one `run` at a time: it calls `run` in its own task once the document has loaded (or the fallback has passed), in
 * idle time where the engine has it; in a hidden document, at once. Returns a cancel, which never throws. Scheduling throws what
 * the window's own members throw; later, a member that throws makes the run happen at once: nothing is thrown into the page.
 */
export function createAfterLoadScheduler(
  window: AfterLoadWindow,
  document: { readonly readyState?: string; readonly visibilityState?: string } | undefined,
): (run: (budget?: RunBudget) => void) => () => void {
  let loaded = false;
  let timeout = IDLE_TIMEOUT_MS;
  return (run) => {
    if (document?.visibilityState === 'hidden') {
      run({ all: true }); // no load and no idle time may be left to it
      return () => {};
    }
    let cancel: (() => void) | undefined;
    const inIdleTime = (): void => {
      if (typeof window.requestIdleCallback === 'function') {
        const handle = window.requestIdleCallback(
          (deadline) => {
            timeout = IDLE_TIMEOUT_MS;
            try {
              if (deadline?.didTimeout === true) timeout = BUSY_TIMEOUT_MS;
            } catch {
              /* the page's own deadline: read again by the run */
            }
            run(deadline);
          },
          { timeout },
        ) as never;
        cancel = () => window.cancelIdleCallback?.(handle);
      } else {
        const handle = window.setTimeout(() => run(), 0) as never; // some engines pass a timer argument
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
        loaded = true;
        try {
          stopWaiting();
          inIdleTime();
        } catch {
          run();
        }
      };
      window.addEventListener('load', ready);
      try {
        timer = window.setTimeout(ready, LOAD_FALLBACK_MS);
      } catch (error) {
        window.removeEventListener('load', ready);
        throw error;
      }
      cancel = stopWaiting;
    }
    return () => {
      try {
        cancel?.();
      } catch {
        /* the page's own member: the run it leaves behind finds nothing to do */
      }
    };
  };
}
