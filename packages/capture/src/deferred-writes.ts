// Deferred writing of resource rows (#1044): a queue drained a few entries per planned run. It is its own module so that a script
// that writes as it observes (the WebView sub-frame script) does not carry it.

/** At most this many resources per run (about 14 ms of a slow phone's main thread). */
const PER_RUN = 8;
/** A scheduler that never calls back (a page that swallows its timers) holds no more than this: past it, everything is written. */
const MAX_QUEUED = 500;

export interface Deferral<T> {
  /** Queue one delivery and plan a run. */
  add(items: readonly T[]): void;
  /** Write everything queued, now. */
  flush(): void;
  /** Drop the queue and the planned run. */
  clear(): void;
}

/** Builds the queue around the writer of one batch. */
export type Defer = <T>(write: (batch: readonly T[]) => void) => Deferral<T>;

/**
 * A {@link Defer} on a host's scheduler: `schedule` is called when items wait and no run is planned, calls `run` once, later, and
 * returns a cancel. A scheduler that throws is reported and the items are written at once.
 */
export function deferredWrites(
  schedule: (run: () => void) => () => void,
  onError?: (error: unknown) => void,
): Defer {
  return <T>(write: (batch: readonly T[]) => void): Deferral<T> => {
    let queue: T[] = [];
    /** The planned run; present while one is planned. */
    let planned: { cancel?: () => void } | undefined;
    const cancelRun = (): void => {
      const run = planned;
      planned = undefined;
      run?.cancel?.();
    };
    const drain = (count: number): void => {
      if (queue.length > 0) write(queue.splice(0, count));
    };
    const plan = (): void => {
      if (planned !== undefined || queue.length === 0) return;
      // set before the call: a scheduler may run at once, and then its cancel belongs to nothing
      const mine: { cancel?: () => void } = {};
      planned = mine;
      try {
        mine.cancel = schedule(() => {
          planned = undefined;
          drain(PER_RUN);
          plan();
        });
      } catch (error) {
        planned = undefined;
        onError?.(error);
        drain(queue.length);
      }
    };
    return {
      add(items): void {
        for (const item of items) queue.push(item);
        if (queue.length > MAX_QUEUED) drain(queue.length);
        plan();
      },
      flush(): void {
        cancelRun();
        drain(queue.length);
      },
      clear(): void {
        queue = [];
        cancelRun();
      },
    };
  };
}
