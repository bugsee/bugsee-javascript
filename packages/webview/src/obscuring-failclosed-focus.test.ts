import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import {
  FAIL_CLOSED_AREA,
  FAIL_CLOSED_FOCUSED_AREA,
  SECURE_INPUT_SELECTOR,
} from './obscuring-source';
import type { SecureArea } from './protocol';

// #775: a whole-frame fail-closed answer must NEVER lose the soft-keyboard signal. The page stays masked either
// way, but a `hidden` rect tells native "no keyboard", and a password is being typed. Focus comes from what is
// STORED (own areas, every child's areas, a collapsed child that was never read); when the read itself failed
// it is unknown, and unknown is answered with focused (over-mask, never under-mask).

describe('the whole-frame constants', () => {
  it('FAIL_CLOSED_FOCUSED_AREA covers exactly the same rect as FAIL_CLOSED_AREA, as a focused text area', () => {
    expect(FAIL_CLOSED_FOCUSED_AREA).toEqual({ ...FAIL_CLOSED_AREA, type: 'text', focused: true });
    expect(Object.isFrozen(FAIL_CLOSED_FOCUSED_AREA)).toBe(true);
  });
});

const FOCUSED_CHILD: SecureArea = {
  type: 'text',
  top: 1,
  left: 1,
  bottom: 2,
  right: 2,
  focused: true,
};
const PLAIN_CHILD: SecureArea = { type: 'text', top: 1, left: 1, bottom: 2, right: 2 };

/** A composer whose compose() can be made to throw LATER (a child's iframe rect read fails). */
function setup(
  opts: {
    ownFocused?: boolean;
    isTopFrame?: boolean;
    ownCount?: number;
    onErrorThrows?: boolean;
    onErrorStops?: boolean;
    scanThrows?: boolean;
    sinkThrows?: boolean;
  } = {},
) {
  const listeners = new Set<(e: unknown) => void>();
  const postMessage = vi.fn();
  let scrollBroken = false;
  let collectorBroken = false;
  let iframeTop = 10;
  let rectCalls = 0;
  let throwOnRectCall = -1;
  let holder: { stop(): void } | undefined;
  let mutate: () => void = () => undefined;
  class FakeMO {
    constructor(cb: () => void) {
      mutate = cb;
    }
    observe = () => undefined;
    disconnect = () => undefined;
  }
  const win = {
    get scrollX(): number {
      if (scrollBroken) throw new Error('scroll read failed');
      return 0;
    },
    get scrollY(): number {
      if (scrollBroken) throw new Error('scroll read failed');
      return 0;
    },
    parent: { postMessage },
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') listeners.add(l);
    },
    removeEventListener: () => undefined,
  };
  const childWin = { parent: win as unknown };
  let broken = false;
  const iframe = {
    contentWindow: childWin,
    getBoundingClientRect: () => {
      rectCalls += 1;
      if (rectCalls === throwOnRectCall) throw new Error('one-off rect read failed');
      if (broken) throw new Error('iframe detached mid-compose');
      return { top: iframeTop, left: 10, bottom: iframeTop + 100, right: 110 };
    },
  };
  const own = {
    getBoundingClientRect: () => ({ top: 50, left: 50, bottom: 60, right: 60 }),
  };
  const manyOwn = Array.from({ length: opts.ownCount ?? 0 }, (_, i) => ({
    getBoundingClientRect: () => ({ top: i, left: 0, bottom: i + 1, right: 1 }),
  }));
  const doc = {
    querySelectorAll: (sel: string) => {
      if (sel === 'iframe') return [iframe] as never;
      if (collectorBroken && sel === SECURE_INPUT_SELECTOR) throw new Error('collector failed');
      return (sel === SECURE_INPUT_SELECTOR ? [own, ...manyOwn] : []) as never;
    },
    activeElement: opts.ownFocused ? own : null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    body: {},
  };
  let sinkBroken = opts.sinkThrows ?? false;
  const onCompose = vi.fn(() => {
    if (sinkBroken) throw new Error('sink failed');
  });
  const onError = vi.fn((_e?: unknown) => {
    if (opts.onErrorThrows) throw new Error('raw onError throws');
    if (opts.onErrorStops) holder?.stop();
  });
  const c = createObscuringComposer({
    document: doc as never,
    window: win as never,
    isTopFrame: opts.isTopFrame ?? true,
    onCompose,
    onError,
    mutationObserver: FakeMO as never,
    ...(opts.scanThrows
      ? {
          shadow: {
            roots: () => [
              {
                querySelectorAll: (sel: string) => {
                  if (['iframe', 'frame', 'object'].includes(sel)) throw new Error('scan failed');
                  return [];
                },
              },
            ],
            all: () => [],
            subscribe: () => () => undefined,
            discover: () => undefined,
            ensure: () => undefined,
          } as never,
        }
      : {}),
  });
  holder = c;
  c.start();
  const bubbleFrom = (source: unknown, areas: SecureArea[]) => {
    for (const l of listeners) l({ data: { __bugsee_secure_bubble: 1, areas }, source });
  };
  const bubble = (areas: SecureArea[]) => {
    for (const l of listeners) l({ data: { __bugsee_secure_bubble: 1, areas }, source: childWin });
  };
  return {
    c,
    bubble,
    onCompose,
    onError,
    postMessage,
    breakCompose: () => {
      broken = true;
    },
    fixCompose: () => {
      broken = false;
    },
    mutate: () => mutate(),
    bubbleFrom,
    failRectOnCallFromNow: (n: number) => {
      throwOnRectCall = rectCalls + n;
    },
    fixSink: () => {
      sinkBroken = false;
    },
    breakSink: () => {
      sinkBroken = true;
    },
    moveIframe: () => {
      iframeTop += 1;
    },
    breakCollector: () => {
      collectorBroken = true;
    },
    breakScroll: () => {
      scrollBroken = true;
    },
    fixScroll: () => {
      scrollBroken = false;
    },
  };
}

const lastPush = (m: ReturnType<typeof vi.fn>) => m.mock.calls.at(-1)?.[0];

describe('compose() throws: the push, the pull and the sub-frame bubble keep the keyboard signal', () => {
  it('push (refresh): a stored focused child area -> focused whole-frame rect', () => {
    const s = setup();
    s.bubble([FOCUSED_CHILD]);
    s.breakCompose();
    s.c.refresh();
    expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it('pull (snapshot): a stored focused child area -> focused whole-frame rect', () => {
    const s = setup();
    s.bubble([FOCUSED_CHILD]);
    s.breakCompose();
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it('a stored child with NO focused area stays plain hidden', () => {
    const s = setup();
    s.bubble([PLAIN_CHILD]);
    s.breakCompose();
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    s.c.refresh();
    expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_AREA]);
  });

  it('a collapsed (over-cap, never read) child claims focus', () => {
    const s = setup();
    s.bubble(Array.from({ length: 1025 }, () => PLAIN_CHILD));
    s.breakCompose();
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it('the frame own focused field counts too', () => {
    const s = setup({ ownFocused: true });
    s.bubble([PLAIN_CHILD]);
    s.breakCompose();
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it('a SUB-frame bubbles the focused whole-frame rect to its parent', () => {
    const s = setup({ isTopFrame: false });
    s.bubble([FOCUSED_CHILD]);
    s.breakCompose();
    s.c.refresh();
    expect(lastPush(s.postMessage)).toEqual({
      __bugsee_secure_bubble: 1,
      n: expect.any(String),
      q: expect.any(Number),
      areas: [FAIL_CLOSED_FOCUSED_AREA],
    });
  });
});

describe('failClosed() (the refresh/start catches) keeps the signal too', () => {
  const throwingScroll = (broken: () => boolean) =>
    ({
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      get scrollX(): number {
        if (broken()) throw new Error('scroll read failed');
        return 0;
      },
      get scrollY(): number {
        if (broken()) throw new Error('scroll read failed');
        return 0;
      },
    }) as never;
  const docWith = (focused: boolean) => {
    const el = { getBoundingClientRect: () => ({ top: 1, left: 1, bottom: 2, right: 2 }) };
    return {
      querySelectorAll: (sel: string) => (sel === SECURE_INPUT_SELECTOR ? [el] : []) as never,
      activeElement: focused ? el : null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      body: {},
    } as never;
  };

  it('refresh() failing while the own field is focused pushes the focused rect', () => {
    let broken = false;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: docWith(true),
      window: throwingScroll(() => broken),
      isTopFrame: true,
      onCompose,
      onError: () => undefined,
    });
    c.start();
    broken = true;
    c.refresh();
    expect(lastPush(onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it('refresh() failing with nothing focused pushes the plain rect', () => {
    let broken = false;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: docWith(false),
      window: throwingScroll(() => broken),
      isTopFrame: true,
      onCompose,
      onError: () => undefined,
    });
    c.start();
    broken = true;
    c.refresh();
    expect(lastPush(onCompose)).toEqual([FAIL_CLOSED_AREA]);
  });

  it('start() failing while the own field is focused pushes the focused rect', () => {
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: docWith(true),
      window: {
        addEventListener: () => {
          throw new Error('hostile page replaced addEventListener');
        },
        removeEventListener: () => undefined,
        scrollX: 0,
        scrollY: 0,
      } as never,
      isTopFrame: true,
      onCompose,
      onError: () => undefined,
    });
    c.start();
    expect(lastPush(onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it('a sub-frame whose start() fails bubbles the focused rect when its own field is focused', () => {
    const postMessage = vi.fn();
    const c = createObscuringComposer({
      document: docWith(true),
      window: {
        addEventListener: () => {
          throw new Error('hostile page');
        },
        removeEventListener: () => undefined,
        parent: { postMessage },
      } as never,
      isTopFrame: false,
      onError: () => undefined,
    });
    c.start();
    expect(lastPush(postMessage)).toEqual({
      __bugsee_secure_bubble: 1,
      n: expect.any(String),
      q: expect.any(Number),
      areas: [FAIL_CLOSED_FOCUSED_AREA],
    });
  });
});

describe('onError is reported once per failure episode (not on every freshness check)', () => {
  it('a compose that keeps throwing reports once; it reports again after it recovered and failed anew', () => {
    const s = setup();
    s.bubble([PLAIN_CHILD]);
    s.onError.mockClear();
    s.breakCompose();
    s.c.refresh();
    s.c.refresh();
    s.c.refresh();
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    expect(s.onError).toHaveBeenCalledTimes(1);
    s.fixCompose();
    s.c.refresh(); // composes fine again: the episode is over
    s.breakCompose();
    s.c.refresh();
    expect(s.onError).toHaveBeenCalledTimes(2);
  });

  it('the freshness-check path (mutation -> layout signature) is rate limited too, not just compose', () => {
    const s = setup();
    s.bubble([FOCUSED_CHILD]);
    s.onError.mockClear();
    s.breakCompose();
    s.onCompose.mockClear();
    for (let i = 0; i < 3; i++) {
      s.moveIframe();
      s.mutate();
    }
    expect(s.onError).toHaveBeenCalledTimes(1);
    expect(s.onCompose).toHaveBeenCalledTimes(3); // an unreadable signature is never "unchanged": every check re-posts
    expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]); // and the answer keeps the signal
  });

  it('a compose that recovers through the over-cap path still ends the episode', () => {
    const s = setup({ ownCount: 4096 }); // own areas alone are over the cap: compose returns early, whole-frame
    s.bubble([PLAIN_CHILD]);
    s.onError.mockClear();
    s.breakCompose();
    s.c.refresh();
    expect(s.onError).toHaveBeenCalledTimes(1);
    s.fixCompose();
    s.c.refresh(); // composes (through the over-cap return): the episode is over
    s.breakCompose();
    s.c.refresh();
    expect(s.onError).toHaveBeenCalledTimes(2);
  });

  it('a scroll read that keeps throwing is reported once across pulls, and a good pull ends the episode', () => {
    const s = setup();
    s.onError.mockClear();
    s.breakScroll();
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    expect(s.onError).toHaveBeenCalledTimes(1);
    s.fixScroll();
    s.c.snapshot(); // a whole pull succeeded: the episode is over
    s.breakScroll();
    s.c.snapshot();
    expect(s.onError).toHaveBeenCalledTimes(2);
  });

  it('push and pull in turn (each push triggers a pull) report a failing scroll read once, not twice per check', () => {
    const s = setup();
    s.onError.mockClear();
    s.breakScroll();
    for (let i = 0; i < 3; i++) {
      s.c.refresh();
      s.c.snapshot();
    }
    expect(s.onError).toHaveBeenCalledTimes(1);
  });

  it('a collector failure is NOT hidden by an active compose episode (they are different failures)', () => {
    const s = setup();
    s.bubble([PLAIN_CHILD]);
    s.onError.mockClear();
    s.breakCompose();
    s.c.refresh(); // the compose failure: reported, the episode is open
    expect(s.onError).toHaveBeenCalledTimes(1);
    s.breakCollector();
    s.c.refresh(); // the collector failure is a new, distinct report
    expect(s.onError.mock.calls.map((c) => (c[0] as Error).message)).toEqual([
      'iframe detached mid-compose',
      'collector failed',
    ]);
  });

  it('a scroll read that throws on the freshness path still pushes the whole-frame rect (never a stale list), reported once', () => {
    const s = setup();
    s.bubble([FOCUSED_CHILD]);
    s.onError.mockClear();
    s.onCompose.mockClear();
    s.breakScroll();
    for (let i = 0; i < 3; i++) {
      s.moveIframe();
      s.mutate();
    }
    expect(s.onCompose).toHaveBeenCalledTimes(3);
    expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    expect(s.onError).toHaveBeenCalledTimes(1);
  });

  it('a scroll read that throws while a child bubble is handled does not escape the listener and fails closed', () => {
    const s = setup();
    s.onError.mockClear();
    s.onCompose.mockClear();
    s.breakScroll();
    expect(() => s.bubble([FOCUSED_CHILD])).not.toThrow();
    expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    expect(() => s.bubble([FOCUSED_CHILD])).not.toThrow();
    expect(s.onError).toHaveBeenCalledTimes(1);
  });

  // The host's onError is guarded ONCE at construction: whatever it throws, no path throws out and every failure still
  // pushes the whole-frame rect.
  describe('a raw onError that throws never escapes and never stops the whole-frame push', () => {
    it('refresh path (scroll read fails)', () => {
      const s = setup({ onErrorThrows: true });
      s.onCompose.mockClear();
      s.breakScroll();
      expect(() => s.c.refresh()).not.toThrow();
      expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_AREA]);
    });

    it('refresh path (compose fails)', () => {
      const s = setup({ onErrorThrows: true });
      s.bubble([FOCUSED_CHILD]);
      s.onCompose.mockClear();
      s.breakCompose();
      expect(() => s.c.refresh()).not.toThrow();
      expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    });

    it('bubble path (scroll read fails)', () => {
      const s = setup({ onErrorThrows: true });
      s.onCompose.mockClear();
      s.breakScroll();
      expect(() => s.bubble([FOCUSED_CHILD])).not.toThrow();
      expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    });

    it('bubble path (the frame scan fails for a direct child)', () => {
      const s = setup({ onErrorThrows: true, scanThrows: true });
      s.onError.mockClear();
      s.onCompose.mockClear();
      expect(() => s.bubble([FOCUSED_CHILD])).not.toThrow(); // a direct child: compose scans, the scan throws
      expect(s.onError).toHaveBeenCalledTimes(1); // the scan error reached the (throwing) host onError
      expect((s.onError.mock.calls[0]?.[0] as Error).message).toBe('scan failed');
      expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]); // and the whole frame was masked
    });

    it('bubble path (a foreign window is rejected after at most one cached lookup scan: nothing escapes, nothing is published)', () => {
      const s = setup({ onErrorThrows: true, scanThrows: true });
      expect(() => s.bubbleFrom({ parent: {} }, [FOCUSED_CHILD])).not.toThrow(); // the one lookup scan may fail: reported, never thrown
      s.onError.mockClear();
      s.onCompose.mockClear();
      expect(() => s.bubbleFrom({ parent: {} }, [FOCUSED_CHILD])).not.toThrow();
      expect(s.onError).not.toHaveBeenCalled();
      expect(s.onCompose).not.toHaveBeenCalled();
    });

    it('freshness path (compose fails, then the layout signature)', () => {
      const s = setup({ onErrorThrows: true });
      s.bubble([FOCUSED_CHILD]);
      s.onCompose.mockClear();
      s.breakCompose();
      s.moveIframe();
      expect(() => s.mutate()).not.toThrow();
      expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    });

    it('freshness path (scroll read fails)', () => {
      const s = setup({ onErrorThrows: true });
      s.bubble([FOCUSED_CHILD]);
      s.onCompose.mockClear();
      s.breakScroll();
      s.moveIframe();
      expect(() => s.mutate()).not.toThrow();
      expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    });

    it('pull path (snapshot) and a sink that throws', () => {
      const s = setup({ onErrorThrows: true, sinkThrows: true });
      s.bubble([FOCUSED_CHILD]);
      s.breakCompose();
      expect(() => s.c.snapshot()).not.toThrow();
      expect(() => s.c.refresh()).not.toThrow();
    });
  });

  it('the original error is reported first when the scroll read AND the sink both fail', () => {
    const s = setup();
    s.onError.mockClear();
    s.breakScroll();
    s.breakSink();
    s.c.refresh();
    expect((s.onError.mock.calls[0]?.[0] as Error).message).toBe('scroll read failed');
  });

  it('a stop() from inside onError leaves nothing published afterwards (#789)', () => {
    const s = setup({ onErrorStops: true });
    s.bubble([FOCUSED_CHILD]);
    s.onCompose.mockClear();
    s.breakScroll();
    s.bubble([FOCUSED_CHILD]); // emit -> the scroll read fails -> onError stops the composer -> failClosed must not push
    expect(s.onCompose).not.toHaveBeenCalled();
  });

  it('a stop() from inside onError while COMPOSE fails publishes nothing either (the push after the catch)', () => {
    const s = setup({ onErrorStops: true });
    s.bubble([FOCUSED_CHILD]);
    s.onCompose.mockClear();
    s.breakCompose();
    s.c.refresh(); // compose throws -> onError stops the composer -> emit must not publish the fail-closed answer
    expect(s.onCompose).not.toHaveBeenCalled();
  });

  it('the same for a sub-frame: no areas are posted into the parent after stop(), only the farewell', () => {
    const s = setup({ onErrorStops: true, isTopFrame: false });
    s.bubble([FOCUSED_CHILD]);
    s.postMessage.mockClear();
    s.breakCompose();
    s.c.refresh();
    // the farewell has the parent take the frame over, or mask it whole (#1000)
    expect(s.postMessage.mock.calls.map(([data]) => data)).toEqual([
      { __bugsee_secure_bubble_bye: 1, n: expect.any(String) },
    ]);
  });

  it('after a ONE-OFF compose failure the real areas are re-pushed on the next unchanged check (#789)', () => {
    const s = setup();
    s.bubble([PLAIN_CHILD]);
    s.moveIframe();
    s.failRectOnCallFromNow(2); // the layout signature's read (1st) works, the compose's read (2nd) throws once
    s.onCompose.mockClear();
    s.mutate();
    expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_AREA]);
    s.onCompose.mockClear();
    s.mutate(); // nothing changed since, but the real set was never delivered
    expect(s.onCompose).toHaveBeenCalledTimes(1);
    expect(lastPush(s.onCompose)).toHaveLength(2); // own area + the child's
  });

  it('after a scroll-only failure the real areas are re-pushed once it recovers (the gate was invalidated)', () => {
    const s = setup();
    s.bubble([PLAIN_CHILD]);
    s.breakScroll();
    s.moveIframe();
    s.mutate(); // the push fails: the whole-frame rect goes out
    expect(lastPush(s.onCompose)).toEqual([FAIL_CLOSED_AREA]);
    s.fixScroll();
    s.onCompose.mockClear();
    s.mutate(); // nothing changed since, but the real set was never delivered
    expect(s.onCompose).toHaveBeenCalledTimes(1);
    expect(lastPush(s.onCompose)).not.toEqual([FAIL_CLOSED_AREA]);
    expect(lastPush(s.onCompose)).toHaveLength(2); // own area + the child's
  });

  it('a push whose sink keeps throwing is reported once per episode, and again after a good push', () => {
    const s = setup({ sinkThrows: true }); // start()'s own push already failed: that opened the episode
    for (let i = 0; i < 3; i++) s.c.refresh();
    expect(s.onError).toHaveBeenCalledTimes(1);
    s.fixSink();
    s.c.refresh(); // the whole push worked: the episode is over
    s.breakSink();
    s.c.refresh();
    expect(s.onError).toHaveBeenCalledTimes(2);
  });
});
