import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { FAIL_CLOSED_AREA } from './obscuring-source';
import type { SecureArea } from './protocol';

// #784: onMessage tests the cheap `isDirectChild(source)` first, and only then a cached lookup of the frame elements' windows (see
// obscuring-composer.admission-cache.test.ts for a child that replaced its own `parent`). A forged bubble must be rejected WITHOUT
// paying for a (3 x (1 + shadow roots)) frame scan, and these tests pin the admission outcomes of the common cases.

const A: SecureArea = { type: 'text', top: 5, left: 6, bottom: 7, right: 8 };
const FRAME_TAGS = ['iframe', 'frame', 'object'];

function setup() {
  const listeners = new Set<(e: unknown) => void>();
  const win: Record<string, unknown> = {
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') listeners.add(l);
    },
    removeEventListener: () => undefined,
  };
  win.parent = win; // top frame: its own parent
  let frameQueries = 0;
  let rootReads = 0;
  const frames: unknown[] = [];
  const onCompose = vi.fn();
  const c = createObscuringComposer({
    document: {
      querySelectorAll: (sel: string) => {
        if (FRAME_TAGS.includes(sel)) {
          frameQueries++;
          return frames as never;
        }
        return [] as never;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      body: {},
    } as never,
    window: win as never,
    isTopFrame: true,
    onCompose,
    shadow: {
      roots: () => {
        rootReads++;
        return [];
      },
      all: () => [],
      subscribe: () => () => undefined,
      discover: () => undefined,
      ensure: () => undefined,
    } as never,
  });
  c.start();
  const child = (): { parent: unknown; closed?: boolean } => ({ parent: win });
  return {
    c,
    win,
    frames,
    onCompose,
    child,
    send: (source: unknown, data: unknown = { __bugsee_secure_bubble: 1, areas: [A] }) => {
      for (const l of [...listeners]) l({ data, source });
    },
    cost: () => ({ frameQueries, rootReads }),
    reset: () => {
      frameQueries = 0;
      rootReads = 0;
    },
  };
}
const frameEl = (win: unknown, top: number, left: number) => ({
  contentWindow: win,
  getBoundingClientRect: () => ({ top, left, bottom: top + 100, right: left + 100 }),
});

describe('a forged bubble costs no frame scan (#784)', () => {
  it('rejects non-child sources without a single frame query or shadow-root read', () => {
    const s = setup();
    // a child is already stored: the scan is no longer short-circuited by an empty child map, so any scan on the message path is paid for
    const kid = s.child();
    s.frames.push(frameEl(kid, 30, 40));
    s.send(kid);
    s.reset();
    for (let i = 0; i < 50; i++) {
      s.send({ parent: {} }); // a sibling / opener: its parent is not this window
      s.send({}); // no parent at all
      s.send(null);
      s.send(undefined);
      s.send(s.win); // this window itself (the top frame is its own parent)
    }
    expect(s.cost()).toEqual({ frameQueries: 0, rootReads: 0 });
    expect(s.c.snapshot()).toEqual([{ type: 'text', top: 35, left: 46, bottom: 37, right: 48 }]); // only the real child is placed
  });

  it('a rejected source stores nothing and publishes nothing', () => {
    const s = setup();
    s.onCompose.mockClear();
    s.send({ parent: {} });
    expect(s.onCompose).not.toHaveBeenCalled();
  });

  it('an accepted bubble pays for ONE scan (the compose that places it), not two', () => {
    const s = setup();
    const kid = s.child();
    s.frames.push(frameEl(kid, 30, 40));
    s.reset();
    s.send(kid);
    expect(s.cost().frameQueries).toBe(FRAME_TAGS.length);
    s.reset();
    s.send(kid); // the child map is no longer empty: a scan on the message path would now double this
    expect(s.cost().frameQueries).toBe(FRAME_TAGS.length);
  });
});

describe('admission outcomes of the common cases (#784)', () => {
  it('placed direct child: admitted and placed at its frame offset', () => {
    const s = setup();
    const kid = s.child();
    s.frames.push(frameEl(kid, 30, 40));
    s.send(kid);
    expect(s.c.snapshot()).toEqual([{ type: 'text', top: 35, left: 46, bottom: 37, right: 48 }]);
  });

  it('unplaced open direct child: admitted and the frame masks whole', () => {
    const s = setup();
    s.send(s.child());
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it('unplaced CLOSED direct child: admitted, then dropped by the next compose', () => {
    vi.useFakeTimers(); // an empty set native already has is posted a moment later (#911)
    onTestFinished(() => void vi.useRealTimers());
    const s = setup();
    const kid = { ...s.child(), closed: true };
    s.onCompose.mockClear();
    s.send(kid);
    vi.advanceTimersByTime(250);
    expect(s.onCompose).toHaveBeenCalledTimes(1); // admitted (a push), not rejected silently
    expect(s.onCompose).toHaveBeenLastCalledWith([]);
    expect(s.c.snapshot()).toEqual([]);
  });

  it('forged source (a foreign parent) is rejected even while a real frame exists', () => {
    const s = setup();
    const real = s.child();
    s.frames.push(frameEl(real, 0, 0));
    s.send({ parent: {} });
    expect(s.c.snapshot()).toEqual([]);
  });

  it('a malformed or wrong-version bubble from a direct child is still ignored', () => {
    const s = setup();
    const kid = s.child();
    s.send(kid, { __bugsee_secure_bubble: 2, areas: [A] });
    s.send(kid, { __bugsee_secure_bubble: 1, areas: 'x' });
    s.send(kid, null);
    expect(s.c.snapshot()).toEqual([]);
  });
});
