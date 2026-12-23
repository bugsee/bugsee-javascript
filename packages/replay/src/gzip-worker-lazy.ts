import type { GzipWorkerOptions, ManagedGzipWorker } from './gzip-worker';

/**
 * A {@link ManagedGzipWorker} whose code (the client and the worker source) is a lazy chunk, fetched only when the option is on. Until the
 * chunk has loaded and the worker answered `ready`, `begin()` returns `undefined` and a report gzips on the main thread. A chunk that
 * cannot be loaded (offline, a CSP) tells `onError` once and leaves it that way. `stop()` before the chunk arrived cancels the start.
 */
export function createLazyGzipWorker(options: GzipWorkerOptions): ManagedGzipWorker {
  let real: ManagedGzipWorker | undefined;
  let wanted = false;
  let loadStarted = false;
  const load = (): void => {
    if (loadStarted) return;
    loadStarted = true;
    void import('./gzip-worker').then(
      (module) => {
        real = module.createGzipWorker(options);
        if (wanted) real.start();
      },
      (error: unknown) => {
        try {
          options.onError?.(error);
        } catch {
          // the host's sink threw: nothing left to tell
        }
      },
    );
  };
  return {
    start: () => {
      wanted = true;
      if (real === undefined) load();
      else real.start();
    },
    stop: () => {
      wanted = false;
      real?.stop();
    },
    begin: () => real?.begin(),
  };
}
