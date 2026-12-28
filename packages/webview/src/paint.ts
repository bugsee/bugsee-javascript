// While a frame navigates the engine keeps the OLD document's pixels on screen until the new one has painted (#965): has it?

import { ReflectApply } from '@bugsee/util';

const POLL_MS = 100;
/** A loaded document that made no paint entry (none drawn yet, nothing to count, an engine without them) is taken as painted after these polls. */
const LOADED_POLLS = 5;

// pinned at load: a page's own method on `performance` must not lift a mask
const rawEntries = (globalThis as { Performance?: { prototype: { getEntriesByType?: unknown } } })
  .Performance?.prototype.getEntriesByType as ((type: string) => unknown[]) | undefined;

export interface PaintWait {
  /** True until the document has painted, as read at this moment. */
  pending(): boolean;
  stop(): void;
}

/** Calls `done` once `doc` has painted. Undefined where it has already, or where that cannot be told: nothing is held then. */
export function awaitPaint(win: unknown, doc: unknown, done: () => void): PaintWait | undefined {
  let waiting = true;
  let loadedPolls = 0;
  // the object too is taken now: `window.performance` is replaceable, and a stand-in would read as painted
  let timeline: unknown;
  try {
    timeline = (win as { performance: unknown }).performance;
  } catch {
    return undefined;
  }
  const painted = (): boolean => {
    try {
      return ReflectApply(rawEntries as (t: string) => unknown[], timeline, ['paint']).length > 0;
    } catch {
      return true;
    }
  };
  const lookAgain = (): boolean => {
    try {
      setTimeout(poll, POLL_MS);
      return true;
    } catch {
      return false; // no way to look again: nothing is held for good
    }
  };
  // never cleared: after `stop()` one more poll runs and does nothing
  const poll = (): void => {
    if (!waiting) {
      return;
    }
    let loaded = true;
    try {
      loaded = (doc as { readyState?: unknown }).readyState === 'complete';
    } catch {
      // unreadable: taken for loaded
    }
    if (painted() || (loaded && ++loadedPolls > LOADED_POLLS) || !lookAgain()) {
      waiting = false;
      done();
    }
  };
  if (painted() || !lookAgain()) {
    return undefined;
  }
  return {
    pending: () => {
      waiting = waiting && !painted();
      return waiting;
    },
    stop: () => {
      waiting = false;
    },
  };
}
