// While a frame navigates the engine keeps the OLD document's pixels on screen until the new one has painted (#965): has it?

import { ReflectApply } from '@bugsee/util';

const POLL_MS = 100;
/** A loaded document that made no paint entry (none drawn yet, nothing to count, an engine without them) is taken as painted after these polls. */
const LOADED_POLLS = 5;
/** A loaded document in which two animation frames ran is taken as painted this many polls after: WKWebView makes no paint entry for many a
 *  page that paints. 200 ms is nearly twice the longest the old picture was seen after a navigation on a phone (62-110 ms on Android, 14-84 ms in iOS
 *  simulators). */
const MARGIN_POLLS = 2;
/** A document that does not finish loading (a hanging image, a long poll, a stream) is taken as painted this many polls after two animation
 *  frames ran in it: none runs while rendering is blocked or the frame is not rendered. 2 s is four times the loaded document's wait, and some
 *  eighteen times the longest old picture seen on a phone after a navigation (110 ms). */
const DRAWN_POLLS = 20;

// pinned at load: a page's own method on `performance` must not lift a mask
const rawEntries = (globalThis as { Performance?: { prototype: { getEntriesByType?: unknown } } })
  .Performance?.prototype.getEntriesByType as ((type: string) => unknown[]) | undefined;

// pinned at load, and applied to the frame's window: a page's own must not end a wait sooner
const realm = globalThis as {
  requestAnimationFrame?: (callback: () => void) => unknown;
  cancelAnimationFrame?: (handle: unknown) => void;
};
const rawFrame = realm.requestAnimationFrame;
const rawCancel = realm.cancelAnimationFrame;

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
  /** The animation frame still asked for. None is left behind: in WebKit it keeps an off-screen frame rendering (#937). */
  let request: unknown;
  let asked = false;
  let drawn = false;
  let drawnPolls = 0;
  let marginPolls = 0;
  /** A window outlives its documents, and each numbers its own requests: after another has come, ours went with `doc`, and the number
   *  names someone else's. */
  const here = (): boolean => (win as { document?: unknown }).document === doc;
  const ask = (next: () => void): void => {
    try {
      if (here()) {
        request = ReflectApply(rawFrame as (callback: () => void) => unknown, win, [next]);
      }
    } catch {
      // no frames here: the wait ends at a paint entry, or after `load`
    }
  };
  /** Two of them, once there is something to draw: the second says the first was drawn. */
  const askForFrames = (): void => {
    const { body, readyState } = doc as {
      body?: { firstChild?: unknown } | null;
      readyState?: unknown;
    };
    if (!asked && body != null && (readyState !== 'loading' || body.firstChild != null)) {
      asked = true;
      ask(() => {
        ask(() => {
          request = undefined;
          drawn = true;
        });
      });
    }
  };
  const finish = (): void => {
    waiting = false;
    if (request !== undefined) {
      try {
        if (here()) {
          ReflectApply(rawCancel as (handle: unknown) => void, win, [request]);
        }
      } catch {
        // it runs once more, and changes nothing
      }
      request = undefined;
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
  const look = (): void => {
    try {
      if (waiting) {
        askForFrames();
      }
    } catch {
      // unreadable: nothing to ask for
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
    look();
    const waitedOut = loaded
      ? ++loadedPolls > LOADED_POLLS || (drawn && ++marginPolls > MARGIN_POLLS)
      : drawn && ++drawnPolls > DRAWN_POLLS;
    if (painted() || waitedOut || !lookAgain()) {
      finish();
      done();
    }
  };
  if (painted() || !lookAgain()) {
    return undefined;
  }
  look();
  try {
    // the frames are asked for when the document is parsed, without waiting for a look (the page's own method only loses that)
    (doc as Document).addEventListener('DOMContentLoaded', look);
  } catch {
    // not to be heard from: the next look asks
  }
  return {
    pending: () => {
      if (waiting && painted()) {
        finish();
      }
      return waiting;
    },
    stop: finish,
  };
}
