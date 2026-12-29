// Two animation frames of a window: the second callback says the frame the first one belongs to was produced (#965, #1021).

import { ReflectApply } from '@bugsee/util';

/** A request that has not run for this long is asked for again: a page that cancels every id takes ours with its own. */
const REASK_MS = 1000;

// pinned at load, and applied to the window asked: a page's own must not end a wait sooner, nor a frozen clock stop the asking again
const realm = globalThis as {
  requestAnimationFrame?: (callback: () => void) => unknown;
  cancelAnimationFrame?: (handle: unknown) => void;
};
const rawFrame = realm.requestAnimationFrame;
const rawCancel = realm.cancelAnimationFrame;
const pinnedDateNow = Date.now;
const clock = (): number => ReflectApply(pinnedDateNow, Date, []) as number;

export interface FrameWait {
  /** Ask again for a request that has been out too long. */
  again(): void;
  /** No request is left behind: in WebKit one keeps an off-screen frame rendering (#937). */
  cancel(): void;
}

/** `first` in the next frame, `second` in the one after. Undefined where no frame can be asked for. */
export function awaitTwoFrames(
  win: unknown,
  doc: unknown,
  first: () => void,
  second: () => void,
): FrameWait | undefined {
  /** The request out, and the step it is for. */
  let request: unknown;
  let step: (() => void) | undefined;
  let askedAt = 0;
  /** A window outlives its documents, and each numbers its own requests: after another has come, ours went with `doc`, and the number
   *  names someone else's. */
  const here = (): boolean => (win as { document?: unknown }).document === doc;
  const drop = (): void => {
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
  const ask = (next: () => void): boolean => {
    step = next;
    try {
      if (!here()) {
        return false;
      }
      askedAt = clock();
      request = ReflectApply(rawFrame as (callback: () => void) => unknown, win, [
        () => {
          if (step === next) {
            request = undefined;
            next();
          }
        },
      ]);
      return true;
    } catch {
      return false;
    }
  };
  const one = (): void => {
    first();
    ask(two);
  };
  const two = (): void => {
    step = undefined;
    second();
  };
  if (!ask(one)) {
    return undefined;
  }
  return {
    again(): void {
      const age = clock() - askedAt;
      if (step !== undefined && !(age >= 0 && age < REASK_MS)) {
        drop();
        ask(step);
      }
    },
    cancel(): void {
      step = undefined;
      drop();
    },
  };
}
