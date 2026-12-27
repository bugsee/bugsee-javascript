// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #911: a top frame's repeat of an EMPTY set is re-posted at most once per 250 ms, delayed and never dropped. An empty set has nothing that can move,
// so no extra native pull, after the same reading, can correct anything. Every other set is posted as it comes.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
beforeEach(() => {
  vi.useFakeTimers({ now: 10_000 });
});
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const A = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };

/** A cross-origin child stand-in: each report makes the top compose again. */
const child = () => {
  const el = document.body.appendChild(document.createElement('iframe'));
  el.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
  const win = { parent: window };
  Object.defineProperty(el, 'contentDocument', { value: null });
  Object.defineProperty(el, 'contentWindow', { value: win });
  const report = (areas: unknown[] = []) => {
    const event = new MessageEvent('message', { data: { __bugsee_secure_bubble: 1, areas } });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
  };
  return Object.assign(report, { el });
};

/** With none, jsdom gets a 250 ms poll in the source, which posts by itself. */
class Sizes {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
const compose = (extra: Record<string, unknown> = {}) => {
  const pushed: unknown[][] = [];
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    resizeObserver: Sizes as never,
    onCompose: (a) => void pushed.push(a),
    ...extra,
  });
  made.push(c);
  c.start();
  return { c, pushed };
};
/** Native has the empty set, 1 ms old: the next empty compose is a repeat. */
const settled = (extra: Record<string, unknown> = {}) => {
  const report = child();
  const r = compose(extra);
  report();
  vi.advanceTimersByTime(1);
  return { ...r, report, from: r.pushed.length };
};
const field = () => {
  const el = document.body.appendChild(document.createElement('input'));
  el.type = 'password';
  el.getBoundingClientRect = () =>
    ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
  return el;
};
/** Broken for the composer only: the DOM's own events read the clock too. */
const clockFor = (value: () => number) => {
  const real = Date.now.bind(Date);
  return vi
    .spyOn(Date, 'now')
    .mockImplementation(() =>
      /obscuring-composer\.ts:/.test(String(new Error().stack)) ? value() : real(),
    );
};

describe('a repeat of an empty set is posted later, not dropped (#911)', () => {
  it('one delayed post 250 ms after the last one, however many repeats', () => {
    const { pushed, report, from } = settled();
    report();
    report();
    report();
    vi.advanceTimersByTime(248);
    expect(pushed.length).toBe(from);
    vi.advanceTimersByTime(1);
    expect(pushed.slice(from)).toEqual([[]]);
    vi.advanceTimersByTime(100);
    expect(pushed.length).toBe(from + 1);
  });

  it('the wait is what is left of the 250 ms since the last post, not a new 250', () => {
    const report = child();
    const { pushed } = compose();
    vi.advanceTimersByTime(200);
    report();
    vi.advanceTimersByTime(49);
    expect(pushed).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(pushed).toHaveLength(2);
  });

  it('the delayed post goes out even when the clock has not moved', () => {
    clockFor(() => 10_000);
    const { pushed, report, from } = settled();
    report();
    vi.advanceTimersByTime(250);
    expect(pushed.length).toBe(from + 1);
  });

  it('a waiting timer the page cancelled: a compose after 250 ms posts, and repeats are delayed again', () => {
    const set = vi.spyOn(globalThis, 'setTimeout');
    const { pushed, report, from } = settled();
    report();
    // the "clear every timer" snippet
    for (const armed of set.mock.results) clearTimeout(armed.value as number);
    vi.advanceTimersByTime(250);
    report();
    expect(pushed.length).toBe(from + 1);
    report();
    vi.advanceTimersByTime(250);
    expect(pushed.length).toBe(from + 2);
  });

  it('repeats and pulls that keep coming do not put the delayed post off', () => {
    const { c, pushed, report, from } = settled();
    for (let i = 0; i < 3; i += 1) {
      report();
      vi.advanceTimersByTime(100);
      c.snapshot();
    }
    expect(pushed.length).toBe(from + 1);
  });

  it('a set that is posted meanwhile drops the waiting post: no extra message after it', () => {
    const { pushed, report, from } = settled();
    report();
    report([A]);
    vi.advanceTimersByTime(300);
    expect(pushed.slice(from).map((a) => a.length)).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a clock that stands still while repeats keep coming does not put the delayed post off', () => {
    clockFor(() => 10_000);
    const { pushed, report, from } = settled();
    for (let i = 0; i < 5; i += 1) {
      report();
      vi.advanceTimersByTime(100);
    }
    expect(pushed.slice(from, from + 1)).toEqual([[]]);
  });

  it('a repeat in the same millisecond as a waiting post that was dropped gets its own', () => {
    const { pushed, report, from } = settled();
    report(); // waits
    report([A]); // drops it
    report(); // posted at once
    report(); // waits, the clock not having moved
    expect(pushed.length).toBe(from + 2);
    vi.advanceTimersByTime(250);
    expect(pushed.slice(from).map((a) => a.length)).toEqual([1, 0, 0]);
  });

  it('a child field clipped out of its frame leaves the set empty, and it is not held: the frame may be opening', () => {
    const { pushed, report, from } = settled();
    const clipped = { type: 'text', top: 900, left: 10, bottom: 930, right: 100 };
    report([clipped]);
    report([clipped]);
    expect(pushed.slice(from)).toEqual([[], []]);
  });

  it('empty to non-empty and back go out at once', () => {
    const { pushed, report, from } = settled();
    report([A]);
    report();
    expect(pushed.slice(from).map((a) => a.length)).toEqual([1, 0]);
  });

  it('any non-empty set is posted as it comes, repeats and all', () => {
    const { pushed, report } = settled();
    report([A]);
    const before = pushed.length;
    report([A]);
    report([A]);
    expect(pushed.length).toBe(before + 2);
  });

  it('an own field that appeared with no event is read afresh and posted at once', () => {
    const { pushed, report, from } = settled();
    field();
    report();
    expect(pushed.slice(from)).toEqual([
      [{ type: 'text', top: 10, left: 20, bottom: 40, right: 120 }],
    ]);
  });

  it('a clock behind at the first look: not held on a second look, without a fresh read of the fields', () => {
    const { pushed, report, from } = settled();
    let looks = 0;
    clockFor(() => (looks++ === 0 ? 1 : 10_002));
    report();
    expect(pushed.length).toBe(from + 1);
  });

  it('a same-origin child whose document was replaced with no `load` is attached to before an empty repeat is held', () => {
    const { c, pushed, report } = settled();
    let inner = document.implementation.createHTMLDocument('');
    const el = document.body.appendChild(document.createElement('div'));
    const frameEl = document.createElement('iframe');
    el.appendChild(frameEl);
    frameEl.getBoundingClientRect = () =>
      ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
    Object.defineProperty(frameEl, 'offsetWidth', { value: 300 });
    Object.defineProperty(frameEl, 'offsetHeight', { value: 300 });
    const win = {
      parent: window,
      get document() {
        return inner;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: window.getComputedStyle.bind(window),
    };
    Object.defineProperty(frameEl, 'contentDocument', { get: () => inner });
    Object.defineProperty(frameEl, 'contentWindow', { value: win });
    c.snapshot(); // attached to the first document, which holds nothing
    vi.advanceTimersByTime(1);
    inner = document.implementation.createHTMLDocument('');
    inner.body.innerHTML = '<input type="password">';
    (inner.querySelector('input') as HTMLInputElement).getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    const before = pushed.length;
    report();
    expect(pushed.length).toBeGreaterThan(before);
    expect(pushed.at(-1)).not.toEqual([]);
  });

  it('the timer gets the wait that was checked, not one from a later clock read', () => {
    const { report } = settled();
    vi.advanceTimersByTime(250); // the wait armed there is over: native has the empty set again
    const delays = vi.spyOn(globalThis, 'setTimeout');
    let reads = 0;
    const now = Date.now() + 1;
    clockFor(() => (reads++ < 3 ? now : 1));
    report();
    const ours = delays.mock.calls.map(([, ms]) => ms as number).filter((ms) => ms > 100);
    expect(ours).toEqual([248]); // 250 less the age of the last post, not 250 less a clock that reads 1
  });

  it('a failing compose is never held', () => {
    const { pushed, report, from } = settled({ onError: () => {} });
    report.el.getBoundingClientRect = () => {
      throw new Error('no');
    };
    report([A]);
    report([A]);
    expect(pushed.length).toBe(from + 2);
  });
});

describe('it is posted at once where the delay cannot be trusted (#911)', () => {
  const atOnce = (arrange: () => void) => {
    const { pushed, report, from } = settled();
    arrange();
    report();
    expect(pushed.length).toBe(from + 1);
  };

  it('a setTimeout that throws', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => {
      throw new Error('no');
    });
    atOnce(() => {});
  });
  it('a setTimeout that returns nothing', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => undefined) as never);
    atOnce(() => {});
  });
  it('a setTimeout that schedules but returns nothing: one post, not a second one later', () => {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void, ms: number) => {
      real(f, ms);
    }) as never);
    const { pushed, report, from } = settled();
    report();
    vi.advanceTimersByTime(300);
    expect(pushed.length).toBe(from + 1);
  });
  it('a clearTimeout that does nothing: a delivered set is not followed by the old wait', () => {
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});
    const { pushed, report, from } = settled();
    report();
    report([A]);
    vi.advanceTimersByTime(300);
    expect(pushed.slice(from).map((a) => a.length)).toEqual([1]);
  });
  it('a setTimeout that calls back at once: posted once', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void) => {
      f();
      return 7;
    }) as never);
    const { pushed, report, from } = settled();
    report();
    expect(pushed.length).toBe(from + 1);
  });
  it('a timer that is accepted and never fires: the next compose after 250 ms posts', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 7) as never);
    const { pushed, report, from } = settled();
    report();
    expect(pushed.length).toBe(from);
    vi.setSystemTime(Date.now() + 249);
    report();
    expect(pushed.length).toBe(from + 1);
  });
  for (const [name, value] of [
    ['jumped back', () => 1],
    ['jumped forward', () => 20_000],
    ['is not a number', () => Number.NaN],
  ] as const) {
    it(`a clock that ${name}`, () => {
      atOnce(() => {
        clockFor(value);
      });
    });
  }
  it('a clock that throws at a compose', () => {
    atOnce(() => {
      clockFor(() => {
        throw new Error('no');
      });
    });
  });
  it('a clock that throws at a post: nothing is held after it', () => {
    const { pushed, report } = settled();
    report([A]);
    const clock = clockFor(() => {
      throw new Error('no');
    });
    report();
    clock.mockRestore();
    const before = pushed.length;
    report();
    expect(pushed.length).toBe(before + 1);
  });
  it('a page where reading setTimeout throws still starts and masks', () => {
    const real = globalThis.setTimeout;
    let pushed: unknown[][] = [];
    try {
      Object.defineProperty(globalThis, 'setTimeout', {
        configurable: true,
        get: () => {
          throw new Error('removed');
        },
      });
      const report = child();
      pushed = compose({ onError: () => {} }).pushed;
      report();
      report([A]);
    } finally {
      Object.defineProperty(globalThis, 'setTimeout', {
        configurable: true,
        writable: true,
        value: real,
      });
    }
    expect(pushed.map((a) => a.length)).toEqual([0, 0, 1]);
  });
  it('a stop drops the waiting post', () => {
    const { c, pushed, report, from } = settled();
    report();
    c.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(300);
    expect(pushed.length).toBe(from);
  });
});

describe('what native last got (#911)', () => {
  it('a pull that returned the empty set: an empty repeat waits', () => {
    const { c, pushed, report, from } = settled();
    c.snapshot();
    report();
    expect(pushed.length).toBe(from);
    vi.advanceTimersByTime(250);
    expect(pushed.length).toBe(from + 1);
  });
  it('a pull that returned fields: the empty set after it goes out at once', async () => {
    const { c, pushed, from } = settled();
    const el = field();
    c.snapshot();
    el.remove();
    await vi.advanceTimersByTimeAsync(20);
    expect(pushed.slice(from)).toContainEqual([]);
  });
  /** A window whose scroll position can be made unreadable, which fails a pull. */
  const fragile = () => {
    const state = { broken: false };
    const win = {
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      getComputedStyle: window.getComputedStyle.bind(window),
      get scrollX() {
        if (state.broken) throw new Error('no');
        return 0;
      },
    };
    return { state, win };
  };
  it('a failed pull: the next compose posts at once', () => {
    const { state, win } = fragile();
    const { c, pushed, report } = settled({ window: win, onError: () => {} });
    state.broken = true;
    c.snapshot();
    state.broken = false;
    const before = pushed.length;
    report();
    expect(pushed.length).toBe(before + 1);
  });
  it('a failed pull keeps the post that was waiting: native pulls again', () => {
    const { state, win } = fragile();
    const { c, pushed, report, from } = settled({ window: win, onError: () => {} });
    report();
    state.broken = true;
    c.snapshot();
    state.broken = false;
    vi.advanceTimersByTime(250);
    expect(pushed.slice(from)).toEqual([[]]);
  });
  it('a sink that throws: what follows is posted at once', () => {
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
    report([A]);
    broken = false;
    const before = got.length;
    report();
    expect(got.length).toBe(before + 1);
  });
  it('a post that fails altogether leaves the waiting one to try again', () => {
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
    report([A]); // neither the set nor the whole-frame answer gets through
    broken = false;
    const before = got.length;
    vi.advanceTimersByTime(250);
    expect(got.length).toBeGreaterThan(before);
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
});
