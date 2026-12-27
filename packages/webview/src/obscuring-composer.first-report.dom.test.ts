// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #926: a child frame's EMPTY first report made while its document is still being parsed lifted the parent's whole-frame cover, and its
// fields put it back a moment later. It is not sent; the first report leaves with a field, at DOMContentLoaded, at load, or after a bound.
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

type Post = { areas: unknown[]; h?: number };

function child(
  over: {
    state?: string | (() => string);
    win?: Record<string, unknown>;
    composer?: Record<string, unknown>;
    failPost?: boolean;
  } = {},
) {
  const posts: Post[] = [];
  const listeners: Record<string, Array<{ l: (e?: unknown) => void; capture: unknown }>> = {};
  const win = {
    parent: {
      postMessage: (m: Post) => {
        posts.push(m);
      },
    },
    addEventListener: (t: string, l: (e?: unknown) => void, capture?: unknown) => {
      listeners[t] = [...(listeners[t] ?? []), { l, capture }];
    },
    removeEventListener: (t: string, l: (e?: unknown) => void, capture?: unknown) => {
      listeners[t] = (listeners[t] ?? []).filter((x) => x.l !== l || x.capture !== capture);
    },
    ...over.win,
  };
  const doc = document.implementation.createHTMLDocument('x');
  let state = typeof over.state === 'string' ? over.state : 'loading';
  Object.defineProperty(doc, 'readyState', {
    get: typeof over.state === 'function' ? over.state : () => state,
  });
  const errors: unknown[] = [];
  const c = createObscuringComposer({
    document: doc as never,
    window: win as never,
    isTopFrame: false,
    onError: (e) => errors.push(e),
    ...over.composer,
  });
  made.push(c);
  c.start();
  const fire = (type: string, isTrusted = true) => {
    for (const { l } of [...(listeners[type] ?? [])]) l({ type, isTrusted });
  };
  return {
    c,
    win,
    doc,
    posts,
    listeners,
    fire,
    errors,
    set: (next: string) => {
      state = next;
    },
    addField: () => {
      const input = doc.createElement('input');
      input.type = 'password';
      input.getBoundingClientRect = () => ({ top: 1, left: 2, bottom: 3, right: 4 }) as DOMRect;
      doc.body.appendChild(input);
    },
  };
}

describe('a child frame holds its empty first report while its document is parsed (#926)', () => {
  it('sends nothing at launch while loading, and one empty report at DOMContentLoaded', () => {
    const t = child();
    expect(t.posts).toEqual([]);
    expect(t.listeners.DOMContentLoaded).toHaveLength(1);
    expect(t.listeners.DOMContentLoaded?.[0]?.capture).toBe(true);
    t.set('interactive');
    t.fire('DOMContentLoaded');
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
    // the wait is over: nothing more than a document that was parsed at launch ever sends
    const control = child({ state: 'interactive' });
    vi.advanceTimersByTime(60_000);
    expect(t.posts).toHaveLength(control.posts.length);
  });

  it('a field found while still loading is the first report', async () => {
    const t = child();
    t.addField();
    await vi.advanceTimersByTimeAsync(200);
    expect(t.posts.length).toBeGreaterThan(0);
    expect(t.posts[0]?.areas).toHaveLength(1);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
  });

  it('once it has reported, an empty set leaves as always, parsing or not', async () => {
    const t = child();
    t.addField();
    await vi.advanceTimersByTimeAsync(200);
    t.doc.body.innerHTML = '';
    await vi.advanceTimersByTimeAsync(200);
    expect(t.posts.at(-1)?.areas).toEqual([]);
  });

  it('a change that finds nothing while loading still sends nothing', async () => {
    const t = child();
    t.doc.body.appendChild(t.doc.createElement('p'));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.posts).toEqual([]);
  });

  it('load reports too (a page that stops DOMContentLoaded)', () => {
    const t = child();
    t.fire('load'); // even while `readyState` still says loading
    expect(t.posts.length).toBeGreaterThan(0);
    expect(t.posts.every((p) => p.areas.length === 0)).toBe(true);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
  });

  it('a document that stays loading (a stalled script, document.open without close) reports after 3 s, once', () => {
    const t = child();
    vi.advanceTimersByTime(2_999);
    expect(t.posts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
  });

  it('a restart while still loading keeps holding and listens once', () => {
    const t = child();
    t.c.start();
    expect(t.posts).toEqual([]);
    expect(t.listeners.DOMContentLoaded).toHaveLength(1);
    t.set('interactive');
    t.fire('DOMContentLoaded');
    expect(t.posts).toHaveLength(1);
  });

  it('stop() ends the wait: nothing leaves later', () => {
    const t = child();
    t.c.stop();
    expect(t.listeners.DOMContentLoaded).toEqual([]); // at once, not when the bound runs out
    expect(vi.getTimerCount()).toBe(0);
    expect(t.posts).toEqual([]);
  });

  it('a restart after the first report holds nothing: the empty set leaves at once', async () => {
    const t = child();
    t.addField();
    await vi.advanceTimersByTimeAsync(200);
    t.doc.body.innerHTML = '';
    const before = t.posts.length;
    t.c.start();
    expect(t.posts.length).toBeGreaterThan(before);
    expect(t.posts.at(-1)?.areas).toEqual([]);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
  });

  it('a push made once the document is parsed leaves, even where DOMContentLoaded never arrived', () => {
    const t = child();
    t.set('interactive');
    t.c.refresh();
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
  });

  it.each([['interactive'], ['complete']])('a %s document reports at launch', (state) => {
    const t = child({ state });
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
    expect(t.listeners.DOMContentLoaded).toBeUndefined();
  });

  it('an unreadable readyState reports at launch', () => {
    const t = child({
      state: () => {
        throw new Error('patched');
      },
    });
    expect(t.posts).toHaveLength(1);
  });

  it('a readyState that turns unreadable ends the hold at the next report', () => {
    let broken = false;
    const t = child({
      state: () => {
        if (broken) throw new Error('patched');
        return 'loading';
      },
    });
    broken = true;
    t.fire('DOMContentLoaded');
    expect(t.posts).toHaveLength(1);
  });

  it('holds nothing when the listener cannot be added', () => {
    const t = child({
      win: {
        addEventListener: (type: string) => {
          if (type === 'DOMContentLoaded') throw new Error('patched');
        },
      },
    });
    expect(t.posts).toHaveLength(1);
  });

  it('holds nothing when the page has no working timer', () => {
    vi.stubGlobal('setTimeout', () => {
      throw new Error('patched');
    });
    const t = child();
    vi.unstubAllGlobals();
    expect(t.posts).toHaveLength(1);
  });

  it('a script that receives no events says so at once (the parent must keep the frame whole)', () => {
    const t = child({ win: { dispatchEvent: () => true } }); // the probe is not heard
    expect(t.posts.length).toBeGreaterThan(0);
    expect(t.posts[0]?.h).toBe(0);
  });

  /** A page that cleared every timer: `setTimeout` answers, and nothing ever runs. */
  const deadTimers = () =>
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 7) as never);

  it.each([
    ['DOMContentLoaded'],
    ['load'],
  ])('the report at %s reads the document as it is then, before the change observer has run', (event) => {
    const t = child();
    t.addField(); // the observer's records are not delivered yet
    if (event !== 'load') t.set('interactive'); // `load` counts whatever `readyState` still says
    t.fire(event);
    expect(t.posts[0]?.areas).toHaveLength(1);
    expect(t.posts.every((p) => p.areas.length === 1)).toBe(true);
  });

  it.each([['DOMContentLoaded'], ['load']])("a page's own %s event ends nothing", (event) => {
    const t = child();
    t.fire(event, false);
    expect(t.posts).toEqual([]);
    expect(t.listeners.DOMContentLoaded).toHaveLength(1);
  });

  /** The paint clock: `frame()` runs what asked for the next paint. */
  const paints = () => {
    let asked: Array<() => void> = [];
    return {
      win: { requestAnimationFrame: (cb: () => void) => asked.push(cb) },
      asked: () => asked.length,
      frame: () => {
        const run = asked;
        asked = [];
        for (const cb of run) cb();
      },
    };
  };

  it('with no timer, the paint clock ends the wait at the bound, and stops asking', () => {
    deadTimers();
    const paint = paints();
    const t = child({ win: paint.win });
    vi.setSystemTime(12_999);
    paint.frame();
    expect(t.posts).toEqual([]);
    expect(paint.asked()).toBe(1);
    vi.setSystemTime(13_000);
    paint.frame();
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
    expect(paint.asked()).toBe(0);
  });

  it('the paint clock stops asking once the wait is over some other way', () => {
    const paint = paints();
    const t = child({ win: paint.win });
    t.set('interactive');
    t.fire('DOMContentLoaded');
    paint.frame();
    expect(paint.asked()).toBe(0);
    expect(t.posts).toHaveLength(1);
  });

  it('a setTimeout that throws: nothing is held, and nothing stays registered', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => {
      throw new Error('replaced');
    }) as never);
    const t = child();
    expect(t.posts).toHaveLength(1);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
    expect(t.errors.map(String)).toContain('Error: replaced');
  });

  it('a setTimeout that runs at once: the report leaves at once', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((done: () => void) => done()) as never);
    const t = child();
    expect(t.posts.length).toBeGreaterThan(0);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
  });

  it('past the bound, the next check of the page sends the report a dead timer did not', async () => {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((done: () => void, ms?: number) =>
      ms === 3_000 ? 7 : real(done, ms)) as never);
    const t = child({ win: { requestAnimationFrame: undefined } }); // no paint clock either
    await vi.advanceTimersByTimeAsync(2_900);
    expect(t.posts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
  });

  it('a restart does not start the bound again', () => {
    const t = child();
    vi.advanceTimersByTime(2_000);
    t.c.start();
    vi.advanceTimersByTime(999);
    expect(t.posts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
  });

  it('a paint clock that throws: nothing is held, and no timer is left', () => {
    const t = child({
      win: {
        requestAnimationFrame: () => {
          throw new Error('no paint');
        },
      },
    });
    expect(t.posts).toHaveLength(1);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
    expect(t.errors.map(String)).toContain('Error: no paint');
  });

  it.each([
    ['DOMContentLoaded'],
    ['load'],
  ])('a frame written just before %s is seen by that report: it never leaves empty', (event) => {
    const t = child();
    const nested = t.doc.createElement('iframe');
    nested.setAttribute('src', 'https://nested.test/a');
    nested.getBoundingClientRect = () => ({ top: 5, left: 5, bottom: 55, right: 55 }) as DOMRect;
    Object.defineProperty(nested, 'offsetWidth', { value: 50 });
    Object.defineProperty(nested, 'offsetHeight', { value: 50 });
    t.doc.body.appendChild(nested); // the observer's records are not delivered yet
    if (event !== 'load') t.set('interactive');
    t.fire(event);
    expect(t.posts.length).toBeGreaterThan(0);
    expect(t.posts.every((p) => p.areas.length === 1)).toBe(true);
  });

  it('a push that ends the wait before the change observer has read the fields reads them first', () => {
    const win: Record<string, unknown> = {};
    const t = child({ win });
    const nested = t.doc.createElement('iframe');
    nested.getBoundingClientRect = () => ({ top: 5, left: 5, bottom: 55, right: 55 }) as DOMRect;
    Object.defineProperty(nested, 'offsetWidth', { value: 50 });
    Object.defineProperty(nested, 'offsetHeight', { value: 50 });
    const nestedWin = { parent: t.win };
    Object.defineProperty(nested, 'contentWindow', { value: nestedWin });
    Object.defineProperty(nested, 'contentDocument', { value: null });
    t.doc.body.appendChild(nested);
    t.addField(); // the observer's records are not delivered yet
    t.set('interactive'); // parsed, and no DOMContentLoaded heard yet
    const event = {
      data: { __bugsee_secure_bubble: 1, areas: [], n: 'nested', q: 1 },
      source: nestedWin,
    };
    for (const { l } of t.listeners.message ?? []) (l as (e: unknown) => void)(event);
    expect(t.posts.map((p) => p.areas.length)).toEqual([1]);
    expect(t.listeners.DOMContentLoaded).toEqual([]);
  });

  it('asks for the time that is left, not for the whole bound again', () => {
    const delays = vi.spyOn(globalThis, 'setTimeout');
    const t = child();
    vi.advanceTimersByTime(2_000);
    delays.mockClear();
    t.c.start();
    expect(delays.mock.calls.map(([, ms]) => ms)).toContain(1_000);
    expect(delays.mock.calls.map(([, ms]) => ms)).not.toContain(3_000);
  });

  it('a timer that outlived its wait sends nothing', () => {
    const t = child();
    const clear = vi.spyOn(globalThis, 'clearTimeout').mockImplementationOnce(() => {
      throw new Error('patched clear');
    });
    t.set('interactive');
    t.fire('DOMContentLoaded');
    vi.advanceTimersByTime(3_000);
    clear.mockRestore();
    const control = child({ state: 'interactive' });
    vi.advanceTimersByTime(3_000);
    expect(t.posts).toHaveLength(control.posts.length);
  });

  it('a paint clock that starts throwing later is told, and the timer still ends the wait', () => {
    let asked = 0;
    let paint: (() => void) | undefined;
    const t = child({
      win: {
        requestAnimationFrame: (cb: () => void) => {
          if (asked++ > 0) throw new Error('replaced later');
          paint = cb;
          return 1;
        },
      },
    });
    expect(() => paint?.()).not.toThrow();
    expect(t.errors.map(String)).toContain('Error: replaced later');
    vi.advanceTimersByTime(3_000);
    expect(t.posts.map((p) => p.areas)).toEqual([[]]);
  });

  it('a clearTimeout that throws is told, and the report still leaves', () => {
    const t = child();
    vi.spyOn(globalThis, 'clearTimeout').mockImplementationOnce(() => {
      throw new Error('patched clear');
    });
    t.set('interactive');
    t.fire('DOMContentLoaded');
    expect(t.posts).toHaveLength(1);
    expect(t.errors.map(String)).toContain('Error: patched clear');
  });

  it('a listener that cannot be added leaves no timer behind, and is told', () => {
    const t = child({
      win: {
        addEventListener: (type: string) => {
          if (type === 'DOMContentLoaded') throw new Error('patched');
        },
      },
    });
    expect(t.posts).toHaveLength(1);
    expect(t.errors.map(String)).toContain('Error: patched');
    const left = vi.getTimerCount();
    t.c.stop();
    vi.clearAllTimers();
    child({ state: 'interactive' }); // a document that holds nothing has as many timers
    expect(left).toBe(vi.getTimerCount());
  });

  it('a listener that cannot be removed is told, and the report still leaves', () => {
    const t = child({
      win: {
        removeEventListener: (type: string) => {
          if (type === 'DOMContentLoaded') throw new Error('patched removal');
        },
      },
    });
    t.set('interactive');
    t.fire('DOMContentLoaded');
    expect(t.posts).toHaveLength(1);
    expect(t.errors.map(String)).toContain('Error: patched removal');
  });

  it('a top frame and a parent-side attachment are not held', () => {
    const attached = child({ composer: { selfWindow: {} } });
    expect(attached.posts).toHaveLength(1);
    const pushed: unknown[] = [];
    const top = child({
      composer: { isTopFrame: true, onCompose: (a: unknown) => pushed.push(a) },
    });
    expect(pushed).toHaveLength(1);
    expect(top.listeners.DOMContentLoaded ?? []).toEqual([]);
  });
});
