import type { CaptureStore, Scheduler } from '@bugsee/core';
import { ReflectGet, reportGuarded } from '@bugsee/util';

// workerd refuses timers (and random values, and I/O) in GLOBAL scope — "Disallowed operation called within
// global scope" — and the Nuxt / SvelteKit / Astro edge adapters launch the SDK at module scope. The
// capture-store tick is the one timer the launch starts, so it must be able to wait for the first handler
// invocation instead of throwing out of `launchEdge` (issue #249).
//
// The wrapper makes the scheduler tolerant: a `setInterval` refused with workerd's global-scope error is HELD, and re-attempted on the next
// capture WRITE (see `retryOnAdd`). A write is the trigger because captures only happen once the isolate runs
// request code, and every adapter funnels through the store — Nuxt/Nitro, for one, never opens a request
// context, so a per-request hook would miss it. Outside global scope this is a pass-through, except that a write
// which finds a started interval silent for two periods re-arms it and ticks once (#302, see `STALE_PERIODS`),
// and any OTHER setInterval failure is reported to `onError` and the interval dropped: nothing here throws.

export interface DeferredTimers {
  /** Hand to the client: a `setInterval` that never throws. */
  scheduler: Scheduler;
  /**
   * Re-attempt the held intervals (stopping at the first workerd refusal), and re-arm any started interval gone silent for two periods (a cheap
   * scan of the few running intervals otherwise).
   */
  retry(): void;
}

interface Held {
  callback: () => void;
  ms: number;
  /** The real timer once started; undefined while held. */
  real?: { handle: unknown };
  /** When the real timer was armed, or last fired (whichever is later): the liveness reference. */
  alive: number;
}

// workerd binds a timer to the request that created it: once that request ends the interval is cancelled
// SILENTLY (verified on workerd: ticks stop dead after the first request, issue #302). A write that finds a
// started interval silent for this many periods re-arms it inside the current request.
const STALE_PERIODS = 2;

/** workerd's refusal of a timer outside a handler: "Disallowed operation called within global scope." */
const isGlobalScopeRefusal = (error: unknown): boolean =>
  error instanceof Error && /global scope/i.test(error.message);

export function createDeferredTimers(
  base: Scheduler,
  now: () => number = () => Date.now(),
  onError?: (error: unknown) => void,
): DeferredTimers {
  const held: Held[] = [];
  const running = new Set<Held>();
  const entries = new WeakMap<object, Held>();

  // 'held' = workerd's global-scope refusal (try again later); 'failed' = any other error, already surfaced.
  const start = (entry: Held): 'started' | 'held' | 'failed' => {
    try {
      const timer: { handle: unknown } = { handle: undefined };
      timer.handle = base.setInterval(() => {
        // A timer replaced by a re-arm (even one that could not be cleared) must not tick any more.
        if (entry.real !== timer) return;
        entry.alive = now();
        entry.callback();
      }, entry.ms);
      entry.real = timer;
      entry.alive = now();
      running.add(entry);
      return 'started';
    } catch (error) {
      if (isGlobalScopeRefusal(error)) {
        return 'held'; // still global scope: stay held
      }
      // Anything else is a real failure, never silently held: hand it to the host's sink. It must not throw:
      // a throw from launch would leave a half-started client, and one from a write would lose its record.
      reportGuarded(onError, error);
      return 'failed';
    }
  };

  const retry = (): void => {
    // Timers are refused for everyone or no one, so stop at the first refusal.
    while (held.length > 0) {
      // Taken off the queue BEFORE starting: a failure is reported to onError, which may itself write a capture
      // (console.error) and re-enter retry(); the entry must not be attempted, or reported, twice.
      const entry = held.shift() as Held;
      if (start(entry) === 'held') {
        held.unshift(entry);
        break;
      }
    }
    for (const entry of [...running]) {
      // An earlier catch-up tick in this scan (#302), or a re-entrant retry from an onError that writes a capture
      // (#303), may already have replaced, dropped or cleared this one.
      if (running.has(entry) && now() - entry.alive >= STALE_PERIODS * entry.ms) {
        rearm(entry);
      }
    }
  };

  // A started interval that went silent was most likely cancelled with its creating request: replace it.
  const rearm = (entry: Held): void => {
    // This runs on the capture-write path: nothing here may throw and cost the write its record.
    try {
      base.clearInterval((entry.real as { handle: unknown }).handle);
    } catch {
      /* the dead timer could not be cleared: the replacement below is what matters */
    }
    running.delete(entry);
    entry.real = undefined;
    if (start(entry) === 'held') {
      held.push(entry);
    }
    // The new timer lives only as long as the current request, which may be shorter than one period (it would
    // then never fire): so tick once now. The callback is the store's idempotent, time-based tick.
    try {
      entry.callback();
    } catch {
      /* the tick callback guards itself (Client routes failures to onError); never break a write */
    }
  };

  return {
    scheduler: {
      // The assembler's turn between slices of a report read (#749): the wrapper used to drop it, which left an edge report one long
      // task. Only offered when the base has one (absent means no pacing), and read per call.
      ...(base.yield !== undefined ? { yield: () => (base.yield as () => Promise<void>)() } : {}),
      setInterval(callback, ms) {
        const entry: Held = { callback, ms, alive: now() };
        const token = {};
        entries.set(token, entry);
        if (start(entry) === 'held') {
          held.push(entry);
        }
        return token;
      },
      clearInterval(token) {
        const entry = entries.get(token as object);
        if (entry === undefined) return;
        const index = held.indexOf(entry);
        if (index >= 0) {
          held.splice(index, 1);
        }
        running.delete(entry);
        if (entry.real !== undefined) {
          base.clearInterval(entry.real.handle);
        }
      },
    },
    retry,
  };
}

/** Wrap a capture store so every `add` first runs `hook`; every other member is the store's own. */
export function retryOnAdd(store: CaptureStore, hook: () => void): CaptureStore {
  return new Proxy(store, {
    get(target, property) {
      const value: unknown = ReflectGet(target, property, target);
      if (property === 'add') {
        return (record: Parameters<CaptureStore['add']>[0]): void => {
          hook();
          target.add(record);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
