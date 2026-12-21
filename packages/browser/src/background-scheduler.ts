import { defaultScheduler, type Scheduler } from '@bugsee/core';
import { type NextTaskGlobals, nextTask } from './next-task';

// The browser's `Scheduler` (#519): the core timers plus the two optional members that move DEFERRABLE SDK work off the page's
// interactions (a long task there delays the next input, i.e. worsens the application's INP).
//
//  * `postBackground(fn)`: `scheduler.postTask(fn, { priority: 'background' })` (Chromium 94+, Firefox 142+), else
//    `requestIdleCallback` (bounded by a timeout, so a busy page cannot starve it for good), else a 0 ms timer.
//  * `yield()`: `scheduler.yield()` (Chromium 129+, Firefox 142+; the continuation runs ahead of other queued work, but after
//    input), else the next task by a MessageChannel message (`nextTask`: not a clamped timer).
//
// A HIDDEN (or leaving: `pagehide` seen) page is never deferred: a page hide is the last moment anything runs, so work that may be the flush of a report or the
// store must not wait behind the idle queue (or a throttled timer). `postBackground` runs the callback at once and `yield` resolves
// at once. Crash handling does not use either member at all (see the client).

/** The globals this reads; the real ones by default. Every member is optional: a missing one is skipped, never thrown on. */
export interface BackgroundSchedulerGlobals extends NextTaskGlobals {
  scheduler?: {
    postTask?: (
      callback: () => void,
      options: { priority: 'background' } | { signal: unknown },
    ) => Promise<unknown>;
    yield?: () => Promise<void>;
  };
  TaskController?: new (init: { priority: 'background' }) => { signal: unknown; abort(): void };
  requestIdleCallback?: (callback: () => void, options: { timeout: number }) => unknown;
  clearTimeout?: (handle: unknown) => void;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  document?: { visibilityState?: string };
}

/** How long an idle callback may be postponed by a busy page before it is forced to run. */
const IDLE_TIMEOUT_MS = 2000;
/** How long a background task may be postponed before the callback runs anyway (same bound as the idle path). */
const TASK_DEADLINE_MS = IDLE_TIMEOUT_MS;

/** What the scheduler also tells the launch apart from its globals: the document the application injected (else the global one). */
export interface BackgroundSchedulerView {
  document?: { visibilityState?: string };
}

/** The browser scheduler: a `Scheduler` plus the page-hide signal the launch gives it. */
export interface BackgroundScheduler extends Scheduler {
  /**
   * The SDK's page-hide flush calls this FIRST: `pagehide` fires BEFORE the document's visibility becomes `hidden` on a navigation
   * away, so visibility alone would still read "visible" while the flush assembles a report. For a short while the page counts as
   * hidden (nothing is deferred); a page that was only frozen into the bfcache is deferred from again once that has passed. No
   * listeners are involved, so there is nothing to remove.
   */
  markLeaving(): void;
}

/** How long a page that has begun to hide stays "hidden" for the scheduler. */
const LEAVING_MS = 1000;

export function createBackgroundScheduler(
  globals: BackgroundSchedulerGlobals = globalThis as unknown as BackgroundSchedulerGlobals,
  view: BackgroundSchedulerView = {},
  now: () => number = () => Date.now(),
): BackgroundScheduler {
  let leavingUntil = Number.NEGATIVE_INFINITY;
  const hidden = (): boolean => {
    if (now() < leavingUntil) {
      return true;
    }
    try {
      return (view.document ?? globals.document)?.visibilityState === 'hidden';
    } catch {
      return false; // an unreadable document is a visible one: defer, as ever
    }
  };
  const byIdle = (callback: () => void): void => {
    try {
      if (typeof globals.requestIdleCallback === 'function') {
        globals.requestIdleCallback(callback, { timeout: IDLE_TIMEOUT_MS });
        return;
      }
      if (typeof globals.setTimeout === 'function') {
        globals.setTimeout(callback, 0);
        return;
      }
    } catch {
      // the host refused to defer
    }
    callback(); // no way to defer at all: run it, as without this scheduler
  };
  const waiting = new Set<() => void>();
  const timers =
    typeof globals.setInterval === 'function' && typeof globals.clearInterval === 'function'
      ? {
          setInterval: (callback: () => void, ms: number) =>
            (globals.setInterval as NonNullable<typeof globals.setInterval>)(callback, ms),
          clearInterval: (handle: unknown) =>
            (globals.clearInterval as NonNullable<typeof globals.clearInterval>)(handle),
        }
      : defaultScheduler;
  return {
    markLeaving() {
      leavingUntil = now() + LEAVING_MS;
      // A yield already waiting is released NOW: its continuation may never get a task on an unloading page.
      for (const release of [...waiting]) {
        release();
      }
    },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    postBackground(callback) {
      if (hidden()) {
        callback();
        return;
      }
      let started = false;
      let deadline: unknown;
      let controller: { abort(): void } | undefined;
      let signal: unknown;
      const once = (): void => {
        if (!started) {
          started = true;
          try {
            if (deadline !== undefined) {
              globals.clearTimeout?.(deadline);
            }
            // The deadline ran it first: the queued task is dead weight (a page that never goes quiet would stack one per tick).
            controller?.abort();
          } catch {
            // cleanup only: the callback below must run whatever the host does here
          }
          callback();
        }
      };
      const sched = globals.scheduler;
      if (typeof sched?.postTask === 'function') {
        // Background priority has no deadline of its own: a page that never goes quiet would hold the task for good. The callback
        // is not lost to that, it is bounded the way the idle path is (whichever comes first runs it, once).
        try {
          if (typeof globals.setTimeout === 'function') {
            deadline = globals.setTimeout(once, TASK_DEADLINE_MS);
          }
        } catch {
          // no deadline then: the task (or the idle path) still runs it
        }
        try {
          // Cancellable where the platform has TaskController (the same priority); otherwise the plain call.
          if (typeof globals.TaskController === 'function') {
            const own = new globals.TaskController({ priority: 'background' });
            controller = own;
            signal = own.signal;
          }
          sched
            .postTask(once, controller === undefined ? { priority: 'background' } : { signal })
            .catch(() => {
              // The task never ran (aborted, refused): the idle path takes over. A callback that ran and threw is its owner's to guard.
              if (!started) {
                byIdle(once);
              }
            });
          return;
        } catch {
          // postTask refused synchronously: the idle path
        }
      }
      byIdle(once);
    },
    yield() {
      if (hidden()) {
        return Promise.resolve();
      }
      const turn = ((): Promise<void> => {
        const sched = globals.scheduler;
        if (typeof sched?.yield === 'function') {
          try {
            return sched.yield().catch(() => nextTask(globals));
          } catch {
            // scheduler.yield refused synchronously: the next task
          }
        }
        return nextTask(globals);
      })();
      return new Promise<void>((resolve) => {
        const release = (): void => {
          waiting.delete(release);
          resolve();
        };
        waiting.add(release);
        turn.then(release, release);
      });
    },
  };
}
