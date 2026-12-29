// Deferred writing of resource rows (#1044): a queue drained a few entries per planned run. It is its own module so that a script
// that writes as it observes (the WebView sub-frame script) does not carry it.

/** At most this many resources per run, whatever the clock says. */
const PER_RUN = 8;
/**
 * A run writes one resource, then goes on while it has used less than this and the idle period has more than
 * {@link IDLE_LEFT_MS} left (#1044): the first run in a page is cold, about 14 ms for 8 resources on a desktop at 6x.
 */
const RUN_MS = 5;
const IDLE_LEFT_MS = 3;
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

/** Builds the queue around a writer, which takes from `next` until it gives `undefined`: one call is one batch. */
export type Defer = <T>(write: (next: () => T | undefined) => void) => Deferral<T>;

/** What a host's scheduler says about one run; an `IdleDeadline` fits. */
export interface RunBudget {
  /** The idle period ran out before the callback did: write one resource only. */
  readonly didTimeout?: boolean;
  timeRemaining?(): number;
  /** There may be no later run (a hidden document): write everything now. */
  readonly all?: boolean;
}

const performanceNow = (): number =>
  (globalThis as unknown as { performance: { now(): number } }).performance.now();

/**
 * A {@link Defer} on a host's scheduler: `schedule` is called when items wait and no run is planned, calls `run` once, later, and
 * returns a cancel. A scheduler that throws is reported and the items are written at once.
 */
export function deferredWrites(
  schedule: (run: (budget?: RunBudget) => void) => () => void,
  onError?: (error: unknown) => void,
  now: () => number = performanceNow,
): Defer {
  return <T>(write: (next: () => T | undefined) => void): Deferral<T> => {
    let queue: T[] = [];
    /** The planned run; present while one is planned. */
    let planned: { cancel?: () => void } | undefined;
    const cancelRun = (): void => {
      const run = planned;
      planned = undefined;
      run?.cancel?.();
    };
    /** Writes what `more` allows, given how many this batch has taken. */
    const drain = (more: (taken: number) => boolean): void => {
      if (queue.length === 0) return;
      let taken = 0;
      write(() => {
        if (queue.length === 0 || !more(taken)) return undefined;
        taken += 1;
        return queue.shift();
      });
    };
    const everything = (): boolean => true;
    /** One run's share: always one resource, more while the run is short and the page stays idle. */
    const share = (budget: RunBudget | undefined): ((taken: number) => boolean) => {
      let start: number | undefined;
      let timedOut = false;
      try {
        if (budget?.all === true) return everything;
        timedOut = budget?.didTimeout === true;
        start = now();
      } catch {
        // no clock, or the page's own deadline: one resource per run
      }
      return (taken) => {
        if (taken === 0) return true;
        if (taken >= PER_RUN || start === undefined || timedOut) return false;
        try {
          if (budget?.timeRemaining !== undefined && !(budget.timeRemaining() > IDLE_LEFT_MS)) {
            return false;
          }
          return now() - start < RUN_MS;
        } catch {
          return false; // the page's own deadline or clock
        }
      };
    };
    const plan = (): void => {
      if (planned !== undefined || queue.length === 0) return;
      // set before the call: a scheduler may run at once, and then its cancel belongs to nothing
      const mine: { cancel?: () => void } = {};
      planned = mine;
      try {
        let atOnce = true;
        mine.cancel = schedule((budget) => {
          planned = undefined;
          // a scheduler that calls back inside its own call defers nothing: everything is written, rather than one run nested in another
          drain(atOnce ? everything : share(budget));
          plan();
        });
        atOnce = false;
      } catch (error) {
        planned = undefined;
        onError?.(error);
        drain(everything);
      }
    };
    return {
      add(items): void {
        for (const item of items) queue.push(item);
        if (queue.length > MAX_QUEUED) drain(everything);
        plan();
      },
      flush(): void {
        cancelRun();
        drain(everything);
      },
      clear(): void {
        queue = [];
        cancelRun();
      },
    };
  };
}
