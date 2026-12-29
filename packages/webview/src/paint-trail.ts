// What native masks with must still cover what is painted (#1021). An answer is read from layout, the screen shows the last frame: until
// two animation frames have followed a change, an answer carries what the change gave up as well.
//
// Areas are only ever added. What is given up is listed in one of two generations, "since the last frame" and "before it"; a frame drops
// the older one whole and starts a new one. Nothing is matched to an element, taken out of a list or left out of one, so what was once
// answered stays covered until two frames have run. A frame element's whole cover is an area like any other: what was painted under it
// may be a document nobody read.

import { MathMax, MathMin } from '@bugsee/util';
import { awaitTwoFrames, type FrameWait } from './frames';
import { FAIL_CLOSED_AREA, FAIL_CLOSED_FOCUSED_AREA } from './obscuring-source';
import type { SecureArea } from './protocol';

/** Areas a generation lists one by one; one more folds them all into one box. */
const MAX_LISTED = 32;
/** A request lost to a page that cancels every id is asked for again this often, while one is out. */
const RETRY_MS = 1000;
/** A narrower set is told this much later, unless another answer has carried it by then: it only gives area back. */
const NARROW_MS = 500;
/** An old place this close to a new one is not worth a message of its own. */
const SLACK_PX = 8;

const key = (a: SecureArea): string => `${a.top},${a.left},${a.bottom},${a.right}`;

const contains = (a: SecureArea, b: SecureArea): boolean =>
  a.top <= b.top && a.left <= b.left && a.bottom >= b.bottom && a.right >= b.right;

const overlaps = (a: SecureArea, b: SecureArea): boolean =>
  a.top < b.bottom && b.top < a.bottom && a.left < b.right && b.left < a.right;

const around = (a: SecureArea, b: SecureArea): SecureArea => ({
  type: a.type === 'text' || b.type === 'text' ? 'text' : 'hidden',
  top: MathMin(a.top, b.top),
  left: MathMin(a.left, b.left),
  bottom: MathMax(a.bottom, b.bottom),
  right: MathMax(a.right, b.right),
  ...(a.focused === true || b.focused === true ? { focused: true as const } : {}),
});

/** Does one of `areas` say all that `area` does: its place, and its keyboard claim? */
const said = (areas: readonly SecureArea[], area: SecureArea): boolean => {
  for (let i = 0; i < areas.length; i += 1) {
    const a = areas[i] as SecureArea;
    if (contains(a, area) && (area.focused !== true || a.focused === true)) {
      return true;
    }
  }
  return false;
};

/** Lists a given-up area: nothing to do inside a listed one, an overlapped one grows, and a full list becomes one box. */
const list = (boxes: SecureArea[], area: SecureArea): void => {
  if (said(boxes, area)) {
    return;
  }
  for (let i = 0; i < boxes.length; i += 1) {
    if (overlaps(boxes[i] as SecureArea, area)) {
      boxes[i] = around(boxes[i] as SecureArea, area);
      return;
    }
  }
  if (boxes.length < MAX_LISTED) {
    boxes[boxes.length] = area;
    return;
  }
  let box = area;
  for (let i = 0; i < boxes.length; i += 1) {
    box = around(box, boxes[i] as SecureArea);
  }
  boxes.length = 1;
  boxes[0] = box;
};

/** Does `after` lack anything of `before` that is worth a message? An area within SLACK_PX of one still sent is not. */
const gaveBack = (before: readonly SecureArea[], after: readonly SecureArea[]): boolean => {
  for (let i = 0; i < before.length; i += 1) {
    const { top, left, bottom, right, ...rest } = before[i] as SecureArea;
    const core = {
      ...rest,
      top: top + SLACK_PX,
      left: left + SLACK_PX,
      bottom: bottom - SLACK_PX,
      right: right - SLACK_PX,
    };
    if (!said(after, core)) {
      return true;
    }
  }
  return false;
};

/** A timer, or none where the page's throw. */
const later = (callback: () => void, ms: number): ReturnType<typeof setTimeout> | undefined => {
  try {
    return setTimeout(callback, ms);
  } catch {
    return undefined;
  }
};
const clear = (timer: ReturnType<typeof setTimeout> | undefined): void => {
  try {
    clearTimeout(timer);
  } catch {
    // a callback finds nothing to do, or one message more goes out
  }
};

export interface PaintTrail {
  /** `current`, with whatever may still be painted elsewhere. */
  cover(current: SecureArea[]): SecureArea[];
  stop(): void;
}

export function createPaintTrail(opts: {
  /** Two frames of the page; undefined where there are none to be had: nothing is kept then, since nothing could retire it. */
  wait(first: () => void, second: () => void): FrameWait | undefined;
  /** The answer became narrower, and nothing has said so. */
  changed(): void;
  /** The areas the host reads: an answer over that is one over the whole frame. */
  limit: number;
}): PaintTrail {
  /** The last set as it was read, and what the answer to it carried besides: what the host got of the past. */
  let last: SecureArea[] = [];
  let sent: SecureArea[] = [];
  /** Given up before the last frame, and since. */
  let before: SecureArea[] = [];
  let since: SecureArea[] = [];
  let due: ReturnType<typeof setTimeout> | undefined;
  let frames: FrameWait | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Names the wait in progress: a callback of an earlier one does nothing. */
  let round = 0;

  const answer = (): SecureArea[] => {
    const out: SecureArea[] = [];
    for (let i = 0; i < last.length; i += 1) {
      out[i] = last[i] as SecureArea;
    }
    let focused = false;
    const add = (boxes: readonly SecureArea[]): void => {
      for (let i = 0; i < boxes.length; i += 1) {
        const box = boxes[i] as SecureArea;
        if (!said(last, box)) {
          focused ||= box.focused === true;
          out[out.length] = box;
        }
      }
    };
    add(before);
    add(since);
    if (out.length > opts.limit && out.length > last.length) {
      for (let i = 0; i < last.length; i += 1) {
        focused ||= (last[i] as SecureArea).focused === true;
      }
      return [focused ? FAIL_CLOSED_FOCUSED_AREA : FAIL_CLOSED_AREA];
    }
    return out;
  };

  const unsaid = (): void => {
    clear(due);
    due = undefined;
  };
  // judged when the message is due, not when a generation is dropped: while the page scrolls, an answer goes out before that
  const say = (): void => {
    due = undefined;
    if (gaveBack(sent, answer())) {
      opts.changed();
    }
  };

  const end = (): void => {
    round += 1;
    frames = undefined;
    clear(timer);
  };

  // where this timer cannot be had, the next collection asks again
  const retry = (): void => {
    const mine = round;
    timer = later(() => {
      if (mine === round && frames !== undefined) {
        frames.again();
        retry();
      }
    }, RETRY_MS);
  };

  const frame = (): void => {
    before = since;
    since = [];
    if (sent.length !== 0) {
      due ??= later(say, NARROW_MS);
      if (due === undefined) {
        say();
      }
    }
  };

  const start = (): void => {
    const mine = ++round;
    frames = opts.wait(
      () => {
        if (mine === round) {
          frame();
        }
      },
      () => {
        if (mine !== round) {
          return;
        }
        end();
        frame();
        if (before.length !== 0) {
          start();
        }
      },
    );
    if (frames !== undefined) {
      retry();
    }
  };

  /** Lists what `current` no longer has of the last set. */
  const giveUp = (current: readonly SecureArea[]): void => {
    // a bare object and indexed loops: a page may replace what a Map or an array iterator does (#907)
    const kept = { __proto__: null } as unknown as Record<string, true | undefined>;
    for (let i = 0; i < current.length; i += 1) {
      kept[key(current[i] as SecureArea)] = true;
    }
    for (let i = 0; i < last.length; i += 1) {
      if (!kept[key(last[i] as SecureArea)]) {
        list(since, last[i] as SecureArea);
      }
    }
  };

  return {
    cover(current: SecureArea[]): SecureArea[] {
      giveUp(current);
      last = current;
      unsaid(); // this answer says it
      if (frames !== undefined) {
        frames.again();
      } else if (since.length !== 0) {
        start();
        if (frames === undefined) {
          since = []; // none to be had: nothing could retire what is kept
          before = [];
        }
      }
      const out = answer();
      // of a whole-frame answer all is the past's doing; else what follows the set as read
      const whole = out[0] === FAIL_CLOSED_AREA || out[0] === FAIL_CLOSED_FOCUSED_AREA;
      sent = [];
      for (let i = whole ? 0 : current.length; i < out.length; i += 1) {
        sent[sent.length] = out[i] as SecureArea;
      }
      return out;
    },
    stop(): void {
      frames?.cancel();
      unsaid();
      end();
      last = [];
      sent = [];
      before = []; // two lists, not one under both names
      since = [];
    },
  };
}

/** The trail of a top frame's answers, on its window's animation frames. */
export const paintTrailFor =
  (win: unknown, doc: unknown, limit: number) =>
  (changed: () => void): PaintTrail =>
    createPaintTrail({
      wait: (first, second) => awaitTwoFrames(win, doc, first, second),
      changed,
      limit,
    });
