import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import type { SecureArea } from './protocol';

// #784 (review): a bubble is admitted from a DIRECT child (`source.parent === window`, one property read), and, when that fails,
// from a window that is the `contentWindow` of a frame element, looked up in a CACHED set. A same-origin child may replace its
// own (replaceable) `window.parent` with a forwarding wrapper: rejecting it would leave its secure fields out of the mask
// (fail OPEN), so it must be admitted by identity. The cache is rebuilt only when dirty (start, a DOM mutation, a frame `load`),
// so a forged message costs a set lookup, never a scan.

const A: SecureArea = { type: 'text', top: 5, left: 6, bottom: 7, right: 8 };
const FRAME_TAGS = ['iframe', 'frame', 'object'];

interface Frame {
  contentWindow: unknown;
  getBoundingClientRect: () => { top: number; left: number; bottom: number; right: number };
}
const frameEl = (win: unknown, top: number, left: number): Frame => ({
  contentWindow: win,
  getBoundingClientRect: () => ({ top, left, bottom: top + 100, right: left + 100 }),
});
const placed = (top: number, left: number, a: SecureArea = A) => ({
  type: a.type,
  top: a.top + top,
  left: a.left + left,
  bottom: a.bottom + top,
  right: a.right + left,
});

function setup(opts: { noMutationObserver?: boolean } = {}) {
  const msgListeners = new Set<(e: unknown) => void>();
  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  const docCapture: unknown[] = [];
  const win: Record<string, unknown> = {
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') msgListeners.add(l);
    },
    removeEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') msgListeners.delete(l);
    },
  };
  win.parent = win;
  let frameQueries = 0;
  const frames: Frame[] = [];
  let mutate: () => void = () => undefined;
  class FakeMO {
    constructor(cb: () => void) {
      mutate = cb;
    }
    observe = () => undefined;
    disconnect = () => undefined;
  }
  const onCompose = vi.fn();
  const onError = vi.fn();
  const c = createObscuringComposer({
    document: {
      querySelectorAll: (sel: string) => {
        if (FRAME_TAGS.includes(sel)) {
          frameQueries++;
          return frames as never;
        }
        return [] as never;
      },
      addEventListener: (t: string, l: (e: unknown) => void, capture?: unknown) => {
        if (t === 'load') docCapture.push(capture);
        (docListeners.get(t) ?? docListeners.set(t, new Set()).get(t))?.add(l);
      },
      removeEventListener: (t: string, l: (e: unknown) => void) => docListeners.get(t)?.delete(l),
      body: {},
    } as never,
    window: win as never,
    isTopFrame: true,
    onCompose,
    onError,
    ...(opts.noMutationObserver ? {} : { mutationObserver: FakeMO as never }),
    shadow: {
      roots: () => [],
      all: () => [],
      subscribe: () => () => undefined,
      discover: () => undefined,
      ensure: () => undefined,
    } as never,
  });
  c.start();
  return {
    c,
    win,
    frames,
    onCompose,
    onError,
    send: (source: unknown, areas: SecureArea[] = [A]) => {
      for (const l of [...msgListeners]) {
        l({ data: { __bugsee_secure_bubble: 1, areas }, source });
      }
    },
    mutate: () => mutate(),
    fireDoc: (type: string) => {
      for (const l of [...(docListeners.get(type) ?? [])]) l({ type });
    },
    docCapture,
    docListenerCount: (type: string) => docListeners.get(type)?.size ?? 0,
    queries: () => frameQueries,
    resetQueries: () => {
      frameQueries = 0;
    },
    /** A same-origin child that replaced its `parent` with a forwarding wrapper (so `parent !== window`). */
    wrapperChild: () => ({ parent: { postMessage: () => undefined } }),
  };
}

describe('a child whose `parent` was replaced is still admitted, by frame identity', () => {
  it('is admitted, placed, and stays admitted across several bubbles', () => {
    const s = setup();
    const kid = s.wrapperChild();
    s.frames.push(frameEl(kid, 30, 40));
    s.send(kid);
    expect(s.c.snapshot()).toEqual([placed(30, 40)]);
    const second: SecureArea = { type: 'hidden', top: 1, left: 2, bottom: 3, right: 4 };
    s.send(kid, [second]);
    expect(s.c.snapshot()).toEqual([placed(30, 40, second)]);
    s.send(kid, [A, second]);
    expect(s.c.snapshot()).toEqual([placed(30, 40), placed(30, 40, second)]);
    expect(s.onError).not.toHaveBeenCalled();
  });

  it('a window that is NOT a frame element window is still rejected', () => {
    const s = setup();
    s.frames.push(frameEl(s.wrapperChild(), 30, 40));
    s.send(s.wrapperChild()); // a different wrapper-shaped window: not any frame's contentWindow
    s.send({});
    s.send(null);
    expect(s.c.snapshot()).toEqual([]);
  });
});

describe('forged bubbles cost at most one scan, then none, until the DOM changes', () => {
  it('the first forged message may scan once; the next hundred cost nothing', () => {
    const s = setup();
    s.frames.push(frameEl({ parent: s.win }, 0, 0));
    s.resetQueries();
    s.send({ parent: {} });
    expect(s.queries()).toBeLessThanOrEqual(FRAME_TAGS.length);
    s.resetQueries();
    for (let i = 0; i < 100; i++) {
      s.send({ parent: {} });
      s.send({});
      s.send(null);
    }
    expect(s.queries()).toBe(0);
  });

  it('a stored child does not change that (a scan on the message path would be paid every time)', () => {
    const s = setup();
    const kid = { parent: s.win };
    s.frames.push(frameEl(kid, 30, 40));
    s.send(kid);
    s.send({ parent: {} }); // warms the cache
    s.resetQueries();
    for (let i = 0; i < 50; i++) s.send({ parent: {} });
    expect(s.queries()).toBe(0);
  });

  it('a direct child never needs the cache: no scan beyond the compose that places it', () => {
    const s = setup();
    const kid = { parent: s.win };
    s.frames.push(frameEl(kid, 30, 40));
    s.send({ parent: {} }); // warm
    s.resetQueries();
    s.send(kid);
    expect(s.queries()).toBe(FRAME_TAGS.length); // the compose, once
  });
});

describe('the cache is invalidated exactly when frames can have changed', () => {
  it('a frame ADDED: a DOM mutation makes the next lookup see it', () => {
    const s = setup();
    s.send({ parent: {} }); // warm: no frames
    const late = s.wrapperChild();
    s.frames.push(frameEl(late, 10, 20));
    s.send(late); // no mutation reported yet: the cache is still exact for what it saw
    expect(s.c.snapshot()).toEqual([]);
    s.mutate();
    s.send(late);
    expect(s.c.snapshot()).toEqual([placed(10, 20)]);
  });

  it('a frame REMOVED: after a mutation its window is no longer admitted', () => {
    const s = setup();
    const kid = s.wrapperChild();
    const el = frameEl(kid, 10, 20);
    s.frames.push(el);
    s.send(kid); // admitted, cache warm with it
    s.frames.length = 0;
    s.mutate();
    s.send(kid, [A, A]);
    expect(s.c.snapshot()).toEqual([]); // dropped: no frame element, not a direct child
  });

  it('a NAVIGATION that swaps a frame contentWindow: a frame load makes the new window admitted', () => {
    const s = setup();
    const before = s.wrapperChild();
    const el = frameEl(before, 10, 20);
    s.frames.push(el);
    s.send(before); // warm
    const after = s.wrapperChild();
    el.contentWindow = after; // no mutation is reported for this
    s.send(after);
    expect(s.c.snapshot()).toEqual([]); // still the old cache
    s.fireDoc('load');
    s.send(after);
    expect(s.c.snapshot()).toEqual([placed(10, 20)]);
  });

  it('start() marks the cache dirty: a restart sees frames that appeared meanwhile', () => {
    const s = setup();
    s.send({ parent: {} }); // warm
    const late = s.wrapperChild();
    s.frames.push(frameEl(late, 10, 20));
    s.c.start();
    expect(s.docListenerCount('load')).toBe(1); // the restart did not stack a second listener
    s.send(late);
    expect(s.c.snapshot()).toEqual([placed(10, 20)]);
  });

  it('without a MutationObserver the cache is still invalidated by a frame load', () => {
    const s = setup({ noMutationObserver: true });
    s.send({ parent: {} });
    const late = s.wrapperChild();
    s.frames.push(frameEl(late, 10, 20));
    s.fireDoc('load');
    s.send(late);
    expect(s.c.snapshot()).toEqual([placed(10, 20)]);
  });

  it('the load listener is capturing (a frame load does not bubble) and is removed on stop()', () => {
    const s = setup();
    expect(s.docListenerCount('load')).toBe(1);
    expect(s.docCapture).toEqual([true]);
    s.c.stop();
    expect(s.docListenerCount('load')).toBe(0);
  });
});

describe('a scan that fails does not turn into a scan per message', () => {
  it('reports once, then costs nothing until the DOM changes again', () => {
    const s = setup();
    s.frames.push(
      new Proxy(frameEl({}, 0, 0), {
        get() {
          throw new Error('hostile frame');
        },
      }),
    );
    s.send({ parent: {} });
    expect(s.onError).toHaveBeenCalledTimes(1);
    s.resetQueries();
    for (let i = 0; i < 20; i++) s.send({ parent: {} });
    expect(s.queries()).toBe(0);
  });
});
