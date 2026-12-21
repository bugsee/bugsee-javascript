import type { BreadcrumbInput } from '@bugsee/core';
import { MathMax } from '@bugsee/util';

// A rejection nobody handled by the end of the task is reported as `unhandledrejection`; the page may attach a handler later and the
// browser then fires `rejectionhandled` with the SAME promise. By then the report is already in the pipeline (a detector submits
// synchronously: the capture is frozen and the recovery marker written at submit), so it can no longer be withdrawn without a wire change.
// What this keeps is the fact: the registry remembers the reported promise, and the late handling becomes a breadcrumb that every LATER
// report (a bug report, the next crash) shows, so a reader of those is told a rejection flagged earlier was in fact caught by the page.
// The breadcrumb names no report (the client's report id is not known to a detector) and the sink cannot tell a sent report from one the
// application's filters dropped, so the wording stays true for both: "a rejection that had been flagged unhandled was handled late".
//
// The registry holds the promise WEAKLY (a WeakMap key, a WeakRef in the eviction queue) and only a timestamp besides: never the promise
// or its reason, so it keeps nothing alive. Bounded in time (`ttlMs`, checked when the handler arrives) and in
// size (`maxEntries`, oldest evicted first). An engine without `WeakRef` (older than Chrome 84 / Firefox 79 / Safari 14.1) keeps the WeakMap
// alone: still nothing strong, still bounded in time, only the count bound needs the queue. The breadcrumb carries no text of the error: the
// report's own text went through the application's filters, and a copy here would bypass them.

/** How long after the report was built a late handler still counts (a rejection replayed from the early buffer counts from its replay). */
export const LATE_REJECTION_TTL_MS = 60_000;
/** The most reported rejections remembered at once. */
export const LATE_REJECTION_MAX_ENTRIES = 50;

interface Registered {
  readonly at: number;
}

interface QueueItem {
  readonly ref: WeakRef<object>;
}

export interface LateRejectionRegistry {
  /** Remember a rejection that was just reported. */
  register(promise: unknown): void;
  /** The breadcrumb for a promise that was reported and is now handled, once; `undefined` when unknown, expired or already told. */
  handled(promise: unknown): BreadcrumbInput | undefined;
  /** Forget everything. */
  clear(): void;
}

const isObject = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

export function createLateRejectionRegistry(
  now: () => number,
  ttlMs: number = LATE_REJECTION_TTL_MS,
  maxEntries: number = LATE_REJECTION_MAX_ENTRIES,
): LateRejectionRegistry {
  const hasWeakRef = typeof (globalThis as { WeakRef?: unknown }).WeakRef === 'function';
  let entries = new WeakMap<object, Registered>();
  let queue: QueueItem[] = [];

  const prune = (): void => {
    // Time is enforced in `handled()` (an expired entry is never told); this only bounds the memory. Only what is still waiting for a handler counts toward the bound: a promise already told (removed from the map) or collected is
    // dropped from the queue here, so a stream of handled rejections cannot push a live one out. Registration order is kept.
    queue = queue.filter((item) => {
      const key = item.ref.deref();
      return key !== undefined && entries.has(key);
    });
    while (queue.length > maxEntries) {
      entries.delete((queue.shift() as QueueItem).ref.deref() as object); // the oldest live one (just checked)
    }
  };

  return {
    register(promise) {
      // The first registration of a promise stands (a repeat would queue a second item whose eviction drops the live entry).
      if (!isObject(promise) || entries.has(promise)) {
        return;
      }
      const at = now();
      entries.set(promise, { at });
      if (hasWeakRef) {
        queue.push({ ref: new WeakRef(promise) });
        prune(); // after the push: the oldest goes when this one is over the bound
      }
    },
    handled(promise) {
      if (!isObject(promise)) {
        return undefined;
      }
      const found = entries.get(promise);
      if (found === undefined) {
        return undefined;
      }
      entries.delete(promise);
      const delayMs = MathMax(0, now() - found.at);
      if (delayMs > ttlMs) {
        return undefined;
      }
      return {
        type: 'error',
        category: 'unhandledrejection.handled',
        message: 'A rejection that had been flagged unhandled was handled late',
        level: 'info',
        data: { delayMs },
      };
    },
    clear() {
      entries = new WeakMap();
      queue = [];
    },
  };
}
