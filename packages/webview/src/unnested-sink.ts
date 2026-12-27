import { guardedSink, ReflectApply } from '@bugsee/util';

// An `onError` handler is never called from inside itself (#878). A handler that calls back into the SDK (`launch()` on every error, a
// method of the client it got) would otherwise be told of what that call does from inside its own report, and recurse until the stack
// ends. So whatever is reported TO A HANDLER WHILE IT RUNS is DROPPED: that is the cost. "Running" is kept per handler function, so the
// same function given to two launches is one, and one handler (a page's) never silences another (the application's). A new function for
// every launch is not recognised. Only the synchronous run is covered: a report made after an `await` is a new one, and is told.
//
// Pinned at load, and applied through `ReflectApply`: these hold the application's handlers, which a page that patched `WeakSet` or
// `WeakMap` could otherwise collect from them.
const PinnedWeakSet = WeakSet;
const weakHas = WeakSet.prototype.has;
const weakAdd = WeakSet.prototype.add;
const mapGet = WeakMap.prototype.get;
const mapSet = WeakMap.prototype.set;

// Each mark is cleared by a plain write, never by a call: a page can call into the SDK with the stack nearly full, and a call that
// overflowed there would leave the handler marked, and so never told again.
type Mark = { running: boolean };
/** The mark of each handler, shared by every sink made for it. */
const marks = new WeakMap<object, Mark>();
/** Each sink made here, and the mark of the handler it calls. */
const sinkMarks = new WeakMap<object, Mark>();

const markOf = (map: WeakMap<object, Mark>, key: unknown): Mark | undefined =>
  ReflectApply(mapGet, map, [key]) as Mark | undefined;

/**
 * Would a report handed to `sink` now be dropped? Asked before setting a "told once" flag, so that a dropped report does not use it up.
 */
export function droppedNow(sink: unknown): boolean {
  return markOf(sinkMarks, sink)?.running === true;
}

/**
 * The application's `onError` as this platform hands it to every part of itself: contained ({@link guardedSink}) and not re-entered.
 * A dropped report returns normally, so what follows it still runs.
 */
export function unnestedSink<E = unknown>(onError: (error: E) => unknown): (error: E) => void;
export function unnestedSink<E = unknown>(
  onError: ((error: E) => unknown) | undefined,
): ((error: E) => void) | undefined;
export function unnestedSink<E = unknown>(
  onError: ((error: E) => unknown) | undefined,
): ((error: E) => void) | undefined {
  if (onError === undefined) {
    return undefined;
  }
  // What is no function gets a mark of its own: it cannot be a key, and `guardedSink` contains the failure to call it.
  const keyed = typeof onError === 'function';
  const mark: Mark = (keyed ? markOf(marks, onError) : undefined) ?? { running: false };
  if (keyed) {
    ReflectApply(mapSet, marks, [onError, mark]);
  }
  const sink = guardedSink((error: E): unknown => {
    if (mark.running) {
      return undefined;
    }
    mark.running = true;
    try {
      return onError(error);
    } finally {
      mark.running = false;
    }
  });
  ReflectApply(mapSet, sinkMarks, [sink, mark]);
  return sink;
}

/** The most handlers one session is told of an ignored launch through: what ends a handler that makes a new one for every relaunch. */
export const MAX_TOLD_HANDLERS = 100;

/**
 * Which handlers have been told of an ignored `launch()`: each one once. A page can call `launch()` with a handler of its own, or with none,
 * so a single report per session would let it hide the application's own double launch; per handler it cannot, short of
 * {@link MAX_TOLD_HANDLERS} calls with as many handlers. `reset()` ends the session.
 */
export function createToldHandlers(): { tell(handler: unknown): boolean; reset(): void } {
  let told = new PinnedWeakSet<object>();
  let count = 0;
  return {
    tell(handler: unknown): boolean {
      // One made from inside this handler would be dropped there, so it does not use up a report.
      if (
        typeof handler !== 'function' ||
        markOf(marks, handler)?.running === true ||
        count >= MAX_TOLD_HANDLERS
      ) {
        return false;
      }
      if (ReflectApply(weakHas, told, [handler]) as boolean) {
        return false;
      }
      ReflectApply(weakAdd, told, [handler]);
      count += 1;
      return true;
    },
    reset(): void {
      told = new PinnedWeakSet<object>();
      count = 0;
    },
  };
}
