import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPaintTrail, paintTrailFor } from './paint-trail';
import type { SecureArea } from './protocol';

const at = (top: number, left = 0, more: Partial<SecureArea> = {}): SecureArea => ({
  type: 'text',
  top,
  left,
  bottom: top + 30,
  right: left + 100,
  ...more,
});
const tops = (areas: readonly SecureArea[]): number[] => areas.map((a) => a.top);

function rig(available = true, limit = 4096) {
  let first: (() => void) | undefined;
  let second: (() => void) | undefined;
  const asked = { again: 0, waits: 0, cancelled: 0 };
  const changed = vi.fn();
  const trail = createPaintTrail({
    limit,
    wait: (a, b) => {
      if (!available) return undefined;
      asked.waits += 1;
      first = a;
      second = b;
      return {
        again: () => {
          asked.again += 1;
        },
        cancel: () => {
          asked.cancelled += 1;
        },
      };
    },
    changed,
  });
  return {
    trail,
    /** The first set: what the next one gives up is held. */
    base: (areas: SecureArea[]) => {
      trail.cover(areas);
    },
    changed,
    asked,
    frame1: () => first?.(),
    frame2: () => second?.(),
    frames: () => {
      first?.();
      second?.();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const column = (count: number, left = 0, more: Partial<SecureArea> = {}): SecureArea[] =>
  Array.from({ length: count }, (_, i) => at(i * 100, left, more));
const covered = (areas: readonly SecureArea[], old: SecureArea): boolean =>
  areas.some(
    (a) => a.top <= old.top && a.left <= old.left && a.bottom >= old.bottom && a.right >= old.right,
  );
const wait = (): void => {
  vi.advanceTimersByTime(500);
};

describe('createPaintTrail', () => {
  it('answers the first set as it is, and asks for no frame where nothing was given up', () => {
    const r = rig();
    expect(tops(r.trail.cover([at(20)]))).toEqual([20]);
    expect(tops(r.trail.cover([at(20)]))).toEqual([20]);
    expect(r.asked.waits).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  // a page that cancels every frame request from its start still has its old places held
  it('holds from the first answer on, before any frame has run', () => {
    const r = rig();
    r.trail.cover([at(20)]);
    expect(tops(r.trail.cover([at(120)]))).toEqual([120, 20]);
    vi.advanceTimersByTime(60_000);
    expect(tops(r.trail.cover([at(120)]))).toEqual([120, 20]);
    r.frames();
    expect(tops(r.trail.cover([at(120)]))).toEqual([120]);
  });

  it('sets no message timer where the answer carried nothing of the past', () => {
    const r = rig();
    r.base([at(20)]);
    expect(r.trail.cover([{ ...at(20), bottom: 80 }])).toHaveLength(1); // grown: the set itself says as much
    r.frames();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers the old place until two frames, and says once that it is given up', () => {
    const r = rig();
    r.base([at(20)]);
    expect(tops(r.trail.cover([at(120)]))).toEqual([120, 20]);
    r.frame1();
    expect(tops(r.trail.cover([at(120)]))).toEqual([120, 20]);
    r.frame2();
    wait();
    expect(r.changed).toHaveBeenCalledTimes(1);
    expect(tops(r.trail.cover([at(120)]))).toEqual([120]);
    expect(r.asked.waits).toBe(1);
  });

  // round one, 1: a set is on screen from the frame it was painted in until a later one is produced
  describe('a field that keeps moving', () => {
    it('keeps what the second frame painted, moved right after it', () => {
      const r = rig();
      r.base([at(0)]);
      r.trail.cover([at(100)]);
      r.frame1();
      r.trail.cover([at(200)]);
      r.frame2(); // this frame paints 200
      expect(tops(r.trail.cover([at(300)]))).toEqual([300, 100, 200]);
    });

    it('keeps every place given up between the two frames, past the second', () => {
      const r = rig();
      r.base([at(0)]);
      r.trail.cover([at(100)]);
      r.frame1();
      r.trail.cover([at(200)]);
      r.trail.cover([at(300)]);
      r.frame2();
      expect(tops(r.trail.cover([at(300)]))).toEqual([300, 100, 200]);
      r.frames();
      expect(tops(r.trail.cover([at(300)]))).toEqual([300]);
    });

    it('goes on by itself until the latest set has had its frames, with one message', () => {
      const r = rig();
      r.base([at(0)]);
      r.trail.cover([at(100)]);
      r.frame1();
      r.trail.cover([at(200)]);
      r.frame2();
      r.frames();
      wait();
      expect(r.changed).toHaveBeenCalledTimes(1);
      expect(tops(r.trail.cover([at(200)]))).toEqual([200]);
    });
  });

  describe('the list of what is given up', () => {
    const after = (from: SecureArea[], to: SecureArea[] = []) => {
      const r = rig();
      r.base(from);
      return r.trail.cover(to);
    };

    it('keeps up to 32 places one by one', () => {
      expect(after(column(32))).toEqual(column(32));
    });

    it('makes one box of 33, around them all', () => {
      expect(after(column(33))).toEqual([
        { type: 'text', top: 0, left: 0, bottom: 3230, right: 100 },
      ]);
    });

    it('lists beside that box again', () => {
      const r = rig();
      r.base(column(33));
      r.trail.cover([at(5000)]);
      expect(tops(r.trail.cover([]))).toEqual([0, 5000]);
    });

    it('lists nothing inside a listed box, also what has no size', () => {
      const out = after([at(20), at(20, 0, { bottom: 20 })]); // on the box's edge
      expect(out).toEqual([at(20)]);
    });

    it('grows an overlapped box, and lists nothing inside one', () => {
      const r = rig();
      r.base([at(20)]);
      r.trail.cover([at(30)]);
      r.trail.cover([at(500)]); // 30 overlaps 20
      expect(r.trail.cover([at(500)])).toEqual([at(500), { ...at(20), bottom: 60 }]);
    });

    it('gives a box the keyboard claim of any in it, and the hidden kind only where all are', () => {
      const hidden = column(33, 0, { type: 'hidden' });
      expect(after(hidden)[0]?.type).toBe('hidden');
      const one = column(33, 0, { type: 'hidden' });
      one[3] = at(300, 0, { type: 'text', focused: true });
      expect(after(one)[0]).toMatchObject({ type: 'text', focused: true });
    });

    it('keeps the claim of a place inside a box that has none', () => {
      const out = after([at(0, 0, { bottom: 100 }), at(10, 0, { focused: true })]);
      expect(out).toEqual([{ ...at(0), bottom: 100, focused: true }]);
    });

    it('leaves a box out of the answer while the set itself says as much, and no longer', () => {
      const r = rig();
      r.base([at(20)]);
      const wide = { ...at(0), bottom: 200 };
      expect(r.trail.cover([wide])).toEqual([wide]);
      expect(tops(r.trail.cover([at(500)]))).toEqual([500, 0]);
    });

    it('answers a removed focused field with its claim, though the set holds its place', () => {
      const r = rig();
      r.base([{ ...at(0), bottom: 200 }, at(20, 0, { focused: true })]);
      const out = r.trail.cover([{ ...at(0), bottom: 200 }]);
      expect(out.some((a) => a.focused === true)).toBe(true);
    });

    // (b) no frame, no end: the lists stay small
    it('does not grow while no frame runs', () => {
      const r = rig();
      r.base([at(0)]);
      for (let i = 1; i < 1000; i += 1) r.trail.cover([at(i * 100)]);
      const out = r.trail.cover([at(0, 500)]);
      expect(out.length).toBeLessThanOrEqual(33);
      expect(covered(out, at(100))).toBe(true);
      expect(covered(out, at(99_900))).toBe(true);
    });
  });

  // round one, 3
  describe('at the area limit', () => {
    it.each([
      ['one under it', 3, 3],
      ['over it', 4, 1],
    ])('answers within it: %s', (_, count, length) => {
      const r = rig(true, 4);
      r.base([...column(count), at(5000)]);
      const out = r.trail.cover(column(count));
      expect(out).toHaveLength(count === 3 ? 4 : length);
      expect(covered(out, at(5000))).toBe(true);
    });

    it.each([
      ['held', at(5000, 0, { focused: true }), at(0)],
      ['read', at(5000), at(0, 0, { focused: true })],
    ])('keeps the keyboard claim of a %s area in the whole-frame answer', (_, gone, stays) => {
      const r = rig(true, 1);
      r.base([stays, gone]);
      expect(r.trail.cover([stays])).toEqual([
        { type: 'text', top: 0, left: 0, bottom: 1e7, right: 1e7, focused: true },
      ]);
    });

    it('says when the whole frame is given back', () => {
      const r = rig(true, 1);
      r.base([at(0), at(5000)]);
      expect(r.trail.cover([at(0)])[0]?.type).toBe('hidden');
      r.frames();
      wait();
      expect(r.changed).toHaveBeenCalledTimes(1);
    });

    it('leaves a set over the limit with nothing held as it is', () => {
      const r = rig(true, 1);
      r.base([at(0), at(100)]);
      expect(r.trail.cover([at(0), at(100)])).toHaveLength(2);
    });
  });

  describe('the message for a narrower set', () => {
    const moved = () => {
      const r = rig();
      r.base([at(20)]);
      r.trail.cover([at(120)]);
      r.frames();
      return r;
    };

    it('waits 500 ms', () => {
      const r = moved();
      vi.advanceTimersByTime(499);
      expect(r.changed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(r.changed).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('waits 500 ms from the last answer on, not from an earlier one', () => {
      const r = moved();
      vi.advanceTimersByTime(400);
      r.trail.cover([at(220)]);
      r.frames();
      vi.advanceTimersByTime(499);
      expect(r.changed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(r.changed).toHaveBeenCalledTimes(1);
    });

    it('is not sent where another answer goes out first', () => {
      const r = moved();
      r.trail.cover([at(120)]);
      vi.advanceTimersByTime(5000);
      expect(r.changed).not.toHaveBeenCalled();
    });

    it.each([
      ['within 8 px of the new place', 28, 0],
      ['further than that', 29, 1],
    ])('is sent for an old place %s: %s', (_, to, sent) => {
      const r = rig();
      r.base([at(20)]);
      r.trail.cover([at(to)]);
      r.frames();
      wait();
      expect(r.changed).toHaveBeenCalledTimes(sent);
    });

    it.each([
      ['up', at(12), 0],
      ['left', at(20, -8), 0],
      ['right', at(20, 8), 0],
      ['further left', at(20, 9), 1],
      ['further right', at(20, -9), 1],
      ['further up', at(29), 1],
      ['further down', at(11), 1],
    ])('measures that on every side: moved %s', (_, to, sent) => {
      const r = rig();
      r.base([at(20)]);
      r.trail.cover([to]);
      r.frames();
      wait();
      expect(r.changed).toHaveBeenCalledTimes(sent);
    });

    // what stays with the host after the last step is never more than 8 px larger than the field as it is now, on any side
    describe.each([1, 2, 3, 4, 5, 6, 7, 8])('after twelve steps of %s px and a stop', (step) => {
      it.each([
        ['one after another with no frame between', false],
        ['each followed by its frames', true],
      ])('keeps the host within 8 px of the field: %s', (_, framed) => {
        const r = rig();
        r.base([at(20)]);
        let held: SecureArea[] = [];
        for (let i = 1; i <= 12; i += 1) {
          held = r.trail.cover([at(20 + i * step)]);
          if (framed) r.frames();
        }
        r.frames();
        r.frames();
        wait();
        const field = at(20 + 12 * step);
        const within = held.every(
          (a) =>
            a.top >= field.top - 8 &&
            a.left >= field.left - 8 &&
            a.bottom <= field.bottom + 8 &&
            a.right <= field.right + 8,
        );
        expect(r.changed).toHaveBeenCalledTimes(within ? 0 : 1);
      });
    });

    // (a) judged by what the host got: one box for many places each within the slack of its new one
    it('is sent for a box the host got, though every place in it is within the slack', () => {
      const r = rig();
      r.base(column(65));
      r.trail.cover(column(65, 5));
      r.frames();
      wait();
      expect(r.changed).toHaveBeenCalledTimes(1);
    });

    // round one, 4
    it.each([
      ['the area keeps it', true, 0],
      ['it is gone', false, 1],
    ])('is sent for a keyboard claim given up within the slack unless %s', (_, kept, sent) => {
      const r = rig();
      r.base([at(20, 0, { focused: true })]);
      r.trail.cover([at(25, 0, kept ? { focused: true } : {})]);
      r.frames();
      wait();
      expect(r.changed).toHaveBeenCalledTimes(sent);
    });

    it('is not sent after stop', () => {
      const r = moved();
      r.trail.stop();
      vi.advanceTimersByTime(5000);
      expect(r.changed).not.toHaveBeenCalled();
    });

    it('is sent at once where the page timers throw', () => {
      const r = rig();
      r.base([at(20)]);
      vi.stubGlobal('setTimeout', () => {
        throw new Error('no timers');
      });
      r.trail.cover([at(120)]);
      r.frames();
      expect(r.changed).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });
  });

  it('asks nothing on a retry timer that could not be cleared', () => {
    const r = rig();
    r.base([at(20)]);
    r.trail.cover([at(120)]);
    vi.stubGlobal('clearTimeout', () => {
      throw new Error('no clearing');
    });
    r.frames();
    vi.advanceTimersByTime(5000);
    expect(r.asked.again).toBe(0);
    vi.unstubAllGlobals();
  });

  // a page whose clearTimeout does nothing: the timer of an ended wait must not go on beside the next one
  it('keeps one retry going where a timer cannot be cleared', () => {
    const r = rig();
    r.base([at(20)]);
    vi.stubGlobal('clearTimeout', () => {});
    r.trail.cover([at(120)]);
    r.frame1();
    r.trail.cover([at(220)]);
    r.frame2(); // something is left: another wait begins
    expect(r.asked.waits).toBe(2);
    r.asked.again = 0;
    vi.advanceTimersByTime(1000);
    expect(r.asked.again).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(r.asked.again).toBe(2);
    vi.unstubAllGlobals();
  });

  it('asks again on every collection while something is pending, and once a second', () => {
    const r = rig();
    r.base([at(20)]);
    r.trail.cover([at(120)]);
    r.trail.cover([at(120)]);
    expect(r.asked.again).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(r.asked.again).toBe(2);
    vi.advanceTimersByTime(1000);
    expect(r.asked.again).toBe(3);
    r.frames();
    vi.advanceTimersByTime(500); // the message
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never narrows without two frames', () => {
    const r = rig();
    r.base([at(20)]);
    r.trail.cover([at(120)]);
    vi.advanceTimersByTime(60_000);
    expect(tops(r.trail.cover([at(120)]))).toEqual([120, 20]);
  });

  it('holds nothing where no frame can be asked for', () => {
    const r = rig(false);
    r.trail.cover([at(20)]);
    expect(tops(r.trail.cover([at(120)]))).toEqual([120]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('forgets everything on stop', () => {
    const r = rig();
    r.base([at(20)]);
    r.trail.cover([at(120)]);
    r.trail.stop();
    expect(r.asked.cancelled).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    r.frames(); // one that could not be cancelled
    expect(r.changed).not.toHaveBeenCalled();
    expect(tops(r.trail.cover([at(220)]))).toEqual([220]);
    expect(tops(r.trail.cover([at(320)]))).toEqual([320, 220]); // and nothing of before the stop
  });

  it('still asks for frames where the page timers throw', () => {
    const r = rig();
    vi.stubGlobal('setTimeout', () => {
      throw new Error('no timers');
    });
    r.base([at(20)]);
    expect(tops(r.trail.cover([at(120)]))).toEqual([120, 20]);
    r.frames();
    expect(tops(r.trail.cover([at(120)]))).toEqual([120]);
    vi.unstubAllGlobals();
  });
});

describe('paintTrailFor', () => {
  it('waits on the frames of the window it was given', () => {
    const changed = vi.fn();
    const doc = {};
    const trail = paintTrailFor({ document: {} }, doc, 4096)(changed);
    // another document: no frame can be asked for, so nothing is held
    trail.cover([at(20)]);
    expect(tops(trail.cover([at(120)]))).toEqual([120]);
    expect(changed).not.toHaveBeenCalled();
  });
});
