// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #911: a top frame's UNCHANGED set is re-posted at most once per 250 ms, delayed and never dropped; a changed one goes out at once. Holding it must
// never make a mask later: anything that can break the delay, or make the page's state newer than what was composed, publishes at once.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
let visibility: unknown = 'visible';
beforeEach(() => {
  vi.useFakeTimers({ now: 10_000 });
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => {
      if (visibility === 'throws') throw new Error('no');
      return visibility;
    },
  });
});
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  delete (document as unknown as { visibilityState?: unknown }).visibilityState;
});

/** A field whose viewport rect a test can move without any event (what a compositor-driven scroll or animation does). */
const field = () => {
  const el = document.body.appendChild(document.createElement('input'));
  el.type = 'password';
  const at = { top: 10 };
  el.getBoundingClientRect = () =>
    ({ top: at.top, left: 20, bottom: at.top + 30, right: 120, width: 100, height: 30 }) as DOMRect;
  return at;
};
const F = (top: number) => ({ type: 'text', top, left: 20, bottom: top + 30, right: 120 });
const A = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };
const PLACED = { type: 'text', top: 53, left: 44, bottom: 55, right: 46 };

/** A cross-origin child stand-in: each report of the same areas makes the top compose an unchanged set. */
const child = () => {
  const el = document.body.appendChild(document.createElement('iframe'));
  el.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
  const win = { parent: window };
  Object.defineProperty(el, 'contentDocument', { value: null });
  Object.defineProperty(el, 'contentWindow', { value: win });
  return (areas: unknown[] = [A]) => {
    const event = new MessageEvent('message', { data: { __bugsee_secure_bubble: 1, areas } });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
  };
};

const compose = (extra: Record<string, unknown> = {}) => {
  const pushed: unknown[][] = [];
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onCompose: (a) => void pushed.push(a),
    ...extra,
  });
  made.push(c);
  c.start();
  return { c, pushed };
};
/** A composer whose last push is the child's set, 1 ms old: the next unchanged one is a repeat. */
const settled = (extra: Record<string, unknown> = {}) => {
  const report = child();
  const r = compose(extra);
  report();
  vi.advanceTimersByTime(1);
  return { ...r, report, from: r.pushed.length };
};

describe('an unchanged set is re-posted later, not dropped (#911)', () => {
  it('one trailing re-post 250 ms after the last one, however many repeats', () => {
    const { pushed, report, from } = settled();
    report();
    report();
    report();
    expect(pushed.length).toBe(from);
    vi.advanceTimersByTime(248);
    expect(pushed.length).toBe(from);
    vi.advanceTimersByTime(1);
    expect(pushed.slice(from)).toEqual([[PLACED]]);
    vi.advanceTimersByTime(300);
    expect(pushed.length).toBe(from + 1);
  });

  it('a changed set goes out at once: moved, another kind, the focus flag, one area more', () => {
    const { pushed, report } = settled();
    for (const areas of [
      [{ ...A, top: 2 }],
      [{ ...A, left: 3 }],
      [{ ...A, bottom: 4 }],
      [{ ...A, right: 5 }],
      [{ ...A, type: 'hidden' }],
      [{ ...A, focused: true }],
      [A, A],
      [],
    ]) {
      report(); // the base again, so that each set below differs from it in one thing
      const before = pushed.length;
      report(areas);
      expect(pushed.length).toBe(before + 1);
    }
  });

  it('a repeat 250 ms or more after the last post goes out at once, even with its timer still pending', () => {
    const { pushed, report, from } = settled();
    report();
    vi.setSystemTime(Date.now() + 249); // the clock moves, the timer does not fire
    report();
    expect(pushed.length).toBe(from + 1);
  });

  it('a field that moved with no event is read afresh and posted at once', () => {
    const at = field();
    const { pushed, report, from } = settled();
    at.top = 60;
    report();
    expect(pushed.slice(from)).toEqual([[F(60), PLACED]]);
  });

  it('a second stale post for a frame already masked whole is not sent', () => {
    visibility = 'hidden'; // no holding: only the missing post itself can keep this quiet
    const el = document.body.appendChild(document.createElement('iframe'));
    let doc: Document | null = document.implementation.createHTMLDocument('x');
    let leave: ((e: unknown) => void) | undefined;
    const win = {
      parent: window,
      get document() {
        if (doc === null) throw new Error('cross-origin');
        return doc;
      },
      addEventListener: (t: string, l: (e: unknown) => void) => {
        if (t === 'pagehide') leave = l;
      },
      removeEventListener: () => {},
      getComputedStyle: window.getComputedStyle.bind(window),
    };
    Object.defineProperty(el, 'contentDocument', { get: () => doc });
    Object.defineProperty(el, 'contentWindow', { value: win });
    const { c, pushed } = compose();
    const before = pushed.length;
    leave?.({ type: 'pagehide' }); // the frame's document is leaving: stale, posted
    expect(pushed.length).toBe(before + 1);
    doc = null; // and another origin commits: stale again, nothing new to say
    c.snapshot();
    expect(pushed.length).toBe(before + 1);
  });
});

describe('it is never held where the delay cannot be trusted (#911)', () => {
  const atOnce = (arrange: () => void, extra: Record<string, unknown> = {}) => {
    const { pushed, report, from } = settled(extra);
    arrange();
    report();
    expect(pushed.length).toBe(from + 1);
  };

  for (const state of ['hidden', 'prerender', undefined, 'throws']) {
    it(`a document whose visibilityState is ${String(state)}`, () => {
      atOnce(() => {
        visibility = state;
      });
    });
  }

  const realSet = () => globalThis.setTimeout;
  it('a setTimeout that throws', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => {
      throw new Error('no');
    });
    atOnce(() => {});
  });
  it('a setTimeout that returns nothing', () => {
    expect(realSet()).toBeTypeOf('function');
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => undefined) as never);
    atOnce(() => {});
  });
  it('a timer that is accepted but never fires is caught by the next compose', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 7) as never);
    const { pushed, report, from } = settled();
    report();
    expect(pushed.length).toBe(from);
    vi.setSystemTime(Date.now() + 249);
    report();
    expect(pushed.length).toBe(from + 1);
  });
  it('a clock that stands still with a timer that never fires: the repeats held in a row are bounded', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 7) as never);
    const { pushed, report, from } = settled();
    for (let i = 0; i < 32; i += 1) report();
    expect(pushed.length).toBe(from);
    report();
    expect(pushed.length).toBe(from + 1);
  });
  for (const [name, now] of [
    ['jumps back', () => 1],
    ['is not a number', () => Number.NaN],
  ] as const) {
    it(`a clock that ${name}`, () => {
      atOnce(() => {
        vi.spyOn(Date, 'now').mockImplementation(now);
      });
    });
  }
  /** Broken for the composer only: the DOM's own events read the clock too. */
  const brokenClock = () => {
    const real = Date.now.bind(Date);
    return vi.spyOn(Date, 'now').mockImplementation(() => {
      if (/obscuring-composer\.ts:/.test(String(new Error().stack))) throw new Error('no');
      return real();
    });
  };
  it('a clock that throws at the post: no baseline', () => {
    const { pushed, report } = settled();
    const clock = brokenClock();
    report([{ ...A, top: 2 }]);
    clock.mockRestore();
    const before = pushed.length;
    report([{ ...A, top: 2 }]);
    expect(pushed.length).toBe(before + 1);
  });
  it('a clock that throws at a scroll: motion is unknown from then on, so nothing is held', () => {
    const { pushed, report } = settled();
    const clock = brokenClock();
    window.dispatchEvent(new Event('scroll'));
    clock.mockRestore();
    vi.advanceTimersByTime(300);
    report([]);
    const before = pushed.length;
    report([]);
    expect(pushed.length).toBe(before + 1);
  });
  it('a scroll position that stops being readable: the whole-frame answer goes out', () => {
    let broken = false;
    const win = {
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      getComputedStyle: window.getComputedStyle.bind(window),
      get scrollX() {
        if (broken) throw new Error('no');
        return 0;
      },
    };
    const { pushed, report } = settled({ window: win, onError: () => {} });
    broken = true;
    const before = pushed.length;
    report();
    expect(pushed.slice(before)).toEqual([[expect.objectContaining({ right: 10_000_000 })]]);
  });
  it('a top script whose probe went unheard', () => {
    const dispatch = window.dispatchEvent.bind(window);
    const deafWindow = {
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      getComputedStyle: window.getComputedStyle.bind(window),
      dispatchEvent: () => dispatch !== undefined,
    };
    atOnce(() => {}, { window: deafWindow });
  });
  it('a window that takes no listeners for the flush', () => {
    const add = window.addEventListener.bind(window);
    atOnce(() => {}, {
      window: {
        addEventListener: (t: string, l: never, o?: never) => {
          if (t === 'pagehide') throw new Error('no');
          add(t, l, o);
        },
        removeEventListener: window.removeEventListener.bind(window),
        getComputedStyle: window.getComputedStyle.bind(window),
      },
      onError: () => {},
    });
  });

  for (const type of ['scroll', 'resize']) {
    it(`while the page had a ${type} signal in the last 250 ms and something is masked`, () => {
      const { pushed, report, from } = settled();
      window.dispatchEvent(new Event(type));
      vi.advanceTimersByTime(100);
      const before = pushed.length;
      report();
      expect(pushed.length).toBe(before + 1);
      vi.advanceTimersByTime(250);
      report(); // the page is still again, but the last post is old: this one goes out
      vi.advanceTimersByTime(1);
      const still = pushed.length;
      report();
      expect(pushed.length).toBe(still);
      expect(from).toBeGreaterThan(0);
    });
  }
  it('a scroll inside a shadow tree, which never reaches the window, counts as motion too', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const scroller = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('div'));
    const { pushed, report } = settled();
    scroller.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(1);
    const before = pushed.length;
    report();
    expect(pushed.length).toBe(before + 1);
  });
  for (const name of ['setTimeout', 'clearTimeout'] as const) {
    it(`a page with no ${name} at all still starts, and masks`, () => {
      const real = globalThis[name];
      let pushed: unknown[][] = [];
      try {
        Object.defineProperty(globalThis, name, {
          configurable: true,
          get: () => {
            throw new Error('removed');
          },
        });
        const report = child();
        ({ pushed } = compose({ onError: () => {} }));
        report();
        report();
      } finally {
        Object.defineProperty(globalThis, name, {
          configurable: true,
          writable: true,
          value: real,
        });
      }
      expect(pushed.at(-1)).toEqual([PLACED]);
    });
  }
  it('while scrolling with nothing to mask, repeats are held', () => {
    const report = child();
    const { pushed } = compose();
    report([]);
    window.dispatchEvent(new Event('scroll'));
    const before = pushed.length;
    report([]);
    expect(pushed.length).toBe(before);
  });
});

describe('a waiting repeat is sent when the page goes away (#911)', () => {
  const waiting = () => {
    const r = settled();
    r.report();
    expect(r.pushed.length).toBe(r.from);
    return r;
  };
  it('at visibilitychange to hidden, not to visible', () => {
    const { pushed, from } = waiting();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(pushed.length).toBe(from);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(pushed.length).toBe(from + 1);
    vi.advanceTimersByTime(300);
    expect(pushed.length).toBe(from + 1);
  });
  it('at pagehide', () => {
    const { pushed, from } = waiting();
    window.dispatchEvent(new Event('pagehide'));
    expect(pushed.length).toBe(from + 1);
    vi.advanceTimersByTime(300);
    expect(pushed.length).toBe(from + 1);
  });
  it('with nothing waiting, neither posts', () => {
    const { pushed, from } = settled();
    window.dispatchEvent(new Event('pagehide'));
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(pushed.length).toBe(from);
  });
  it('a stop drops the waiting repeat and its listeners', () => {
    const { c, pushed, from } = waiting();
    c.stop();
    expect(vi.getTimerCount()).toBe(0);
    window.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(300);
    expect(pushed.length).toBe(from);
  });
});

describe('what native last got is the baseline (#911)', () => {
  it('(1) push A, pull returns B, compose gives A again: posts at once', () => {
    const at = field();
    const { c, pushed, report, from } = settled();
    at.top = 60;
    c.snapshot();
    at.top = 10;
    report();
    expect(pushed.slice(from)).toEqual([[F(10), PLACED]]);
  });
  it('(2) push A, pull returns A, compose A: waits', () => {
    const { c, pushed, report, from } = settled();
    c.snapshot();
    report();
    expect(pushed.length).toBe(from);
    vi.advanceTimersByTime(250);
    expect(pushed.length).toBe(from + 1);
  });
  it('(3) a pull whose answer is lost: the set it returned is re-signalled within 250 ms of the compose that gives it', () => {
    const at = field();
    const { c, pushed, report, from } = settled();
    at.top = 60;
    c.snapshot(); // native never receives this
    report();
    expect(pushed.length).toBe(from);
    vi.advanceTimersByTime(250);
    expect(pushed.slice(from)).toEqual([[F(60), PLACED]]);
  });
  it('a failed pull keeps the repeat that was waiting: the next pull gets the right set', () => {
    const { c, pushed, report, from } = settled({ onError: () => {} });
    report();
    const el = document.querySelector('iframe') as HTMLIFrameElement;
    const rect = el.getBoundingClientRect;
    el.getBoundingClientRect = () => {
      throw new Error('no');
    };
    c.snapshot();
    el.getBoundingClientRect = rect;
    vi.advanceTimersByTime(250);
    expect(pushed.slice(from)).toEqual([[PLACED]]);
  });
  it('a restore from the back-forward cache keeps a waiting repeat', () => {
    const { pushed, report, from } = settled();
    report();
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    vi.advanceTimersByTime(250);
    expect(pushed.length).toBe(from + 1);
  });
  it('a failed pull leaves no baseline', () => {
    const { c, pushed, report } = settled({ onError: () => {} });
    const spy = vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect');
    const el = document.querySelector('iframe') as HTMLIFrameElement;
    const rect = el.getBoundingClientRect;
    el.getBoundingClientRect = () => {
      throw new Error('no');
    };
    c.snapshot();
    el.getBoundingClientRect = rect;
    spy.mockRestore();
    const before = pushed.length;
    report();
    expect(pushed.length).toBe(before + 1);
  });
  it('a sink that throws leaves no baseline', () => {
    let broken = false;
    const got: unknown[] = [];
    const report = child();
    compose({
      onCompose: (a: unknown) => {
        if (broken) throw new Error('sink');
        got.push(a);
      },
      onError: () => {},
    });
    report();
    broken = true;
    report([{ ...A, top: 9 }]);
    broken = false;
    const before = got.length;
    report();
    expect(got.length).toBe(before + 1);
  });
  it('the trailing post goes out even when the clock has not moved', () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const { pushed, report, from } = settled();
    report();
    expect(pushed.length).toBe(from);
    vi.advanceTimersByTime(250);
    expect(pushed.length).toBe(from + 1);
  });
  it('a failing compose is never held: every whole-frame answer goes out', () => {
    const { pushed, report } = settled({ onError: () => {} });
    const el = document.querySelector('iframe') as HTMLIFrameElement;
    el.getBoundingClientRect = () => {
      throw new Error('no');
    };
    report();
    const before = pushed.length;
    report();
    report();
    expect(pushed.length).toBe(before + 2);
  });
  it('the snapshot command always publishes', () => {
    const { c, pushed, from } = settled();
    c.refresh();
    expect(pushed.length).toBe(from + 1);
  });
  it('a second start publishes at once', () => {
    const { c, pushed, from } = settled();
    c.start();
    expect(pushed.length).toBe(from + 1);
  });
  it('a restore from the back-forward cache drops the baseline; another pageshow does not', () => {
    const { pushed, report, from } = settled();
    window.dispatchEvent(new Event('pageshow'));
    report();
    expect(pushed.length).toBe(from);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    const before = pushed.length;
    report();
    expect(pushed.length).toBe(before + 1);
  });
});
