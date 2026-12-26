import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import type { SecureArea } from './protocol';

// #784 (review): a bubble is admitted from a DIRECT child (`source.parent === window`, one property read), and, when that fails,
// from a window that is the `contentWindow` of a frame element, looked up in a CACHED set. A same-origin child may replace its
// own (replaceable) `window.parent` with a forwarding wrapper: rejecting it would leave its secure fields out of the mask
// (fail OPEN), so it must be admitted by identity. The cache is rebuilt only when dirty (start, a DOM mutation or backstop poll, any `load` heard at the document),
// so a forged message costs a set lookup and at most one scan after each such change.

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
  const docRemoveCapture: unknown[] = [];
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
      removeEventListener: (t: string, l: (e: unknown) => void, capture?: unknown) => {
        if (t === 'load') docRemoveCapture.push(capture);
        docListeners.get(t)?.delete(l);
      },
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
    docRemoveCapture,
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
    s.onCompose.mockClear();
    s.send(kid, [A, A]);
    expect(s.onCompose).not.toHaveBeenCalled(); // rejected outright: a stale cache would admit it and publish
    expect(s.c.snapshot()).toEqual([]);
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
    expect(s.docRemoveCapture).toEqual([true]); // removed with the same capture flag, or a browser keeps the listener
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

describe('a compose scan also warms the cache (no second scan for the first forged message)', () => {
  it('after a direct child stored a bubble, the first forged message costs nothing', () => {
    const s = setup();
    const kid = { parent: s.win };
    s.frames.push(frameEl(kid, 30, 40));
    s.send(kid); // its compose scans every frame and refills the cache
    s.resetQueries();
    s.send({ parent: {} });
    expect(s.queries()).toBe(0);
  });
});

describe('an <object> that gets its window later, with no mutation and no load we can hear', () => {
  it('is admitted by a cheap re-read of the window-less frames, never by a scan', () => {
    const s = setup();
    const late = s.wrapperChild();
    const obj: Frame = {
      contentWindow: null,
      getBoundingClientRect: () => ({ top: 10, left: 20, bottom: 110, right: 120 }),
    };
    s.frames.push(obj);
    s.send({ parent: {} }); // warms the cache: the object has no window yet
    s.send(late);
    expect(s.c.snapshot()).toEqual([]); // still no window: nothing to admit
    obj.contentWindow = late; // the nested browsing context appears: no mutation, no load at the document
    s.resetQueries();
    s.send(late);
    expect(s.queries()).toBe(FRAME_TAGS.length); // only the compose that places it
    expect(s.c.snapshot()).toEqual([placed(10, 20)]);
  });

  it('forged messages while an object stays window-less cost no scan', () => {
    const s = setup();
    s.frames.push({
      contentWindow: null,
      getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 1, right: 1 }),
    });
    s.send({ parent: {} });
    s.resetQueries();
    for (let i = 0; i < 30; i++) s.send({ parent: {} });
    expect(s.queries()).toBe(0);
  });

  it('a window-less frame that cannot be read is reported once and dropped from the re-read', () => {
    const s = setup();
    let reads = 0;
    const hostile: Frame = {
      get contentWindow(): unknown {
        reads++;
        if (reads > FRAME_TAGS.length) throw new Error('hostile read'); // the fake lists it once per tag: the scan reads it 3 times
        return null; // the scan sees it window-less; the re-read throws
      },
      getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 1, right: 1 }),
    };
    s.frames.push(hostile);
    s.send({ parent: {} });
    expect(s.onError).toHaveBeenCalledTimes(1);
    const before = reads;
    for (let i = 0; i < 10; i++) s.send({ parent: {} });
    expect(reads).toBe(before); // not re-read per message
  });
});

describe('the load listener is only a freshness hint for the cache', () => {
  const failing = (which: 'add' | 'remove') => {
    const msg = new Set<(e: unknown) => void>();
    const onError = vi.fn();
    const onCompose = vi.fn();
    const win: Record<string, unknown> = {
      addEventListener: (t: string, l: (e: unknown) => void) => {
        if (t === 'message') msg.add(l);
      },
      removeEventListener: () => undefined,
    };
    win.parent = win;
    const kid = { parent: win };
    const c = createObscuringComposer({
      document: {
        querySelectorAll: (sel: string) =>
          (FRAME_TAGS.includes(sel) ? [frameEl(kid, 30, 40)] : []) as never,
        addEventListener: (t: string) => {
          if (t === 'load' && which === 'add') throw new Error('page patched addEventListener');
        },
        removeEventListener: (t: string) => {
          if (t === 'load' && which === 'remove')
            throw new Error('page patched removeEventListener');
        },
        body: {},
      } as never,
      window: win as never,
      isTopFrame: true,
      onCompose,
      onError,
      mutationObserver: undefined,
      shadow: {
        roots: () => [],
        all: () => [],
        subscribe: () => () => undefined,
        discover: () => undefined,
        ensure: () => undefined,
      } as never,
    });
    const send = () => {
      for (const l of [...msg]) l({ data: { __bugsee_secure_bubble: 1, areas: [A] }, source: kid });
    };
    return { c, send, onError, onCompose };
  };

  it('a load listener that cannot be attached is reported, and does NOT mask the whole frame', () => {
    const s = failing('add');
    s.c.start();
    expect(s.onError).toHaveBeenCalledTimes(1);
    s.send(); // the composer works: the child is placed, not the whole-frame rect
    expect(s.c.snapshot()).toEqual([placed(30, 40)]);
  });

  it('a load listener that cannot be removed does not stop stop() from clearing the children', () => {
    const s = failing('remove');
    s.c.start();
    s.send();
    expect(s.c.snapshot()).toEqual([placed(30, 40)]);
    expect(() => s.c.stop()).not.toThrow();
    expect(s.onError).toHaveBeenCalledTimes(1);
    expect(s.c.snapshot()).toEqual([]); // childAreas was cleared after the failed removal
  });
});
