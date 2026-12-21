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
    postTask?: (callback: () => void, options: { priority: 'background' }) => Promise<unknown>;
    yield?: () => Promise<void>;
  };
  requestIdleCallback?: (callback: () => void, options: { timeout: number }) => unknown;
  clearTimeout?: (handle: unknown) => void;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  document?: { visibilityState?: string };
  addEventListener?: (type: string, listener: () => void) => void;
}

/** How long an idle callback may be postponed by a busy page before it is forced to run. */
const IDLE_TIMEOUT_MS = 2000;
/** How long a background task may be postponed before the callback runs anyway (same bound as the idle path). */
const TASK_DEADLINE_MS = IDLE_TIMEOUT_MS;

export function createBackgroundScheduler(
  globals: BackgroundSchedulerGlobals = globalThis as unknown as BackgroundSchedulerGlobals,
): Scheduler {
  // `pagehide` fires BEFORE the document's visibility becomes `hidden` on a navigation away, and the SDK's page-hide flush runs on it:
  // a page that is leaving counts as hidden from that event on (until a `pageshow`, the bfcache restore). Registered here, at launch,
  // so this runs ahead of the flush's own listener.
  let leaving = false;
  try {
    globals.addEventListener?.('pagehide', () => {
      leaving = true;
    });
    globals.addEventListener?.('pageshow', () => {
      leaving = false;
    });
  } catch {
    // a host that refuses listeners: visibility alone decides
  }
  const hidden = (): boolean => {
    if (leaving) {
      return true;
    }
    try {
      return globals.document?.visibilityState === 'hidden';
    } catch {
      return false; // an unreadable document is a visible one: defer, as ever
    }
  };
  const byIdle = (callback: () => void): void => {
    if (typeof globals.requestIdleCallback === 'function') {
      globals.requestIdleCallback(callback, { timeout: IDLE_TIMEOUT_MS });
    } else if (typeof globals.setTimeout === 'function') {
      globals.setTimeout(callback, 0);
    } else {
      callback(); // no way to defer at all: run it, as without this scheduler
    }
  };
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
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    postBackground(callback) {
      if (hidden()) {
        callback();
        return;
      }
      let started = false;
      let deadline: unknown;
      const once = (): void => {
        if (!started) {
          started = true;
          if (deadline !== undefined) {
            globals.clearTimeout?.(deadline);
          }
          callback();
        }
      };
      const sched = globals.scheduler;
      if (typeof sched?.postTask === 'function') {
        // Background priority has no deadline of its own: a page that never goes quiet would hold the task for good. The callback
        // is not lost to that, it is bounded the way the idle path is (whichever comes first runs it, once).
        if (typeof globals.setTimeout === 'function') {
          deadline = globals.setTimeout(once, TASK_DEADLINE_MS);
        }
        try {
          sched.postTask(once, { priority: 'background' }).catch(() => {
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
      const sched = globals.scheduler;
      if (typeof sched?.yield === 'function') {
        try {
          return sched.yield().catch(() => nextTask(globals));
        } catch {
          // scheduler.yield refused synchronously: the next task
        }
      }
      return nextTask(globals);
    },
  };
}
