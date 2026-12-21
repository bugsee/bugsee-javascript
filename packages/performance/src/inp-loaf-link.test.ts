import { describe, expect, it } from 'vitest';
import { createInpLoafLink, MAX_RECENT_LOAFS } from './inp-loaf-link';

const S1 = [{ invoker: 'a' }];
const S2 = [{ invoker: 'b' }];
const f = (startTime: number, endTime: number, scripts: Record<string, unknown>[] = S1) => ({
  startTime,
  endTime,
  scripts,
});

function setup() {
  const calls: (readonly Record<string, unknown>[] | undefined)[] = [];
  const link = createInpLoafLink((s) => calls.push(s));
  return { link, calls };
}

describe('createInpLoafLink', () => {
  it('links a frame that arrived BEFORE the interaction was finalized', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 100));
    expect(calls).toEqual([]); // no interaction yet: nothing stamped
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([S1]);
  });

  it('links a frame that arrives AFTER the interaction was finalized', () => {
    const { link, calls } = setup();
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([undefined]);
    link.addFrame(f(0, 100));
    expect(calls).toEqual([undefined, S1]);
  });

  it('attaches nothing when two frames overlap the window (ambiguous), and clears once ambiguous', () => {
    const { link, calls } = setup();
    link.setInteraction({ start: 10, end: 70 });
    link.addFrame(f(0, 40, S1));
    link.addFrame(f(50, 100, S2));
    expect(calls).toEqual([undefined, S1, undefined]);
  });

  it('attaches nothing for a non-overlapping or merely touching frame', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 10));
    link.addFrame(f(70, 90));
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([undefined]);
  });

  it('matches a zero-length processing window strictly inside a frame', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 100));
    link.setInteraction({ start: 50, end: 50 });
    expect(calls).toEqual([S1]);
  });

  it('attaches nothing when the matched frame has no scripts', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 100, []));
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([undefined]);
  });

  it('a new interaction (or none) replaces/clears the previous link', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 100));
    link.setInteraction({ start: 10, end: 70 });
    link.setInteraction({ start: 500, end: 600 });
    link.setInteraction(undefined);
    expect(calls).toEqual([S1, undefined, undefined]);
  });

  it('does not re-stamp when later frames leave the link unchanged', () => {
    const { link, calls } = setup();
    link.setInteraction({ start: 10, end: 70 });
    link.addFrame(f(0, 100));
    link.addFrame(f(500, 600, S2));
    expect(calls).toEqual([undefined, S1]);
  });

  it('keeps a bounded ring: the oldest frame is evicted', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 100));
    for (let i = 1; i <= MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2));
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([undefined]); // the first frame fell out of the ring
  });

  it('keeps exactly MAX_RECENT_LOAFS frames', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 100));
    for (let i = 1; i < MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2));
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([S1]);
  });

  it('attaches nothing when an evicted frame could have overlapped the window (no wrongly-unique survivor)', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 40, S1)); // will be evicted
    link.addFrame(f(50, 100, S2)); // survives, overlaps too
    for (let i = 2; i <= MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2)); // evicts only the first
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([undefined]);
  });

  it('keeps an established link when its frame is later evicted', () => {
    const { link, calls } = setup();
    link.setInteraction({ start: 10, end: 70 });
    link.addFrame(f(0, 100));
    for (let i = 1; i <= MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2));
    expect(calls).toEqual([undefined, S1]); // never cleared
  });

  it('goes blind (not a wrong unique match) when an overlapping frame is evicted while unlinked', () => {
    const { link, calls } = setup();
    link.setInteraction({ start: 10, end: 70 });
    link.addFrame(f(0, 40, S1)); // links S1
    link.addFrame(f(50, 100, S2)); // ambiguous -> cleared
    for (let i = 2; i <= MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2)); // evicts the first
    expect(calls).toEqual([undefined, S1, undefined]); // survivor alone must NOT re-link
  });

  it('evictedUpTo tracks the LATEST evicted end, whatever the arrival order', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 100)); // evicted first, ends late
    link.addFrame(f(0, 5)); // evicted second, ends early
    link.addFrame(f(60, 90, S2)); // survives and overlaps the window
    for (let i = 3; i <= MAX_RECENT_LOAFS + 1; i++)
      link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2));
    link.setInteraction({ start: 50, end: 70 });
    expect(calls).toEqual([undefined]); // blind: the 0-100 frame may have overlapped too
  });

  it('a window starting exactly at the latest evicted end is NOT blind (touching is no overlap)', () => {
    const { link, calls } = setup();
    link.addFrame(f(0, 10)); // evicted
    link.addFrame(f(10, 100, S2));
    for (let i = 2; i <= MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S1));
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([S2]);
  });

  it('a full ring evicting an OLD frame does not blind a later, unrelated interaction', () => {
    const { link, calls } = setup();
    for (let i = 0; i < MAX_RECENT_LOAFS; i++) link.addFrame(f(i * 10, i * 10 + 5, S2));
    link.setInteraction({ start: 1000, end: 1050 });
    link.addFrame(f(990, 1100, S1)); // its own frame evicts an old one that ended long before
    expect(calls).toEqual([undefined, S1]);
  });

  it('a frame that only TOUCHES the window start, when evicted, does not blind it', () => {
    const { link, calls } = setup();
    link.setInteraction({ start: 10, end: 70 });
    link.addFrame(f(0, 10, S2)); // touches, no overlap; evicted below
    for (let i = 1; i < MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2));
    link.addFrame(f(20, 60, S1)); // evicts ONLY the touching frame; arrives late (out of order) and overlaps uniquely
    expect(calls).toEqual([undefined, S1]);
  });

  it('re-setting the SAME window keeps an established link even after its frame was evicted', () => {
    const { link, calls } = setup();
    link.setInteraction({ start: 10, end: 70 });
    link.addFrame(f(0, 100));
    for (let i = 1; i <= MAX_RECENT_LOAFS; i++) link.addFrame(f(1000 + i * 10, 1005 + i * 10, S2));
    link.setInteraction({ start: 10, end: 70 });
    expect(calls).toEqual([undefined, S1]);
    link.setInteraction({ start: 10, end: 71 }); // a different window is a new interaction
    expect(calls).toEqual([undefined, S1, undefined]);
    link.setInteraction({ start: 10, end: 71 }); // (same again: no-op)
    link.setInteraction({ start: 11, end: 71 }); // same end, different start: also new
    expect(calls).toEqual([undefined, S1, undefined, undefined]);
  });
});
