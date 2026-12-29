// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { createObscuringSource } from './obscuring-source';
import { createPaintTrail } from './paint-trail';
import { createSecureSignal } from './secure-signal';
import { getShadowTracker } from './shadow-roots';

// #1061: a pull gives native what the page shows NOW. The change gate still held what was last POSTED, so a field that was back there before
// the next check was "unchanged", and native kept the place it had already left.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
beforeEach(() => {
  vi.useFakeTimers({ now: 10_000 });
});
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const box = (top: number) => ({ top, left: 2, bottom: top + 10, right: 40 }) as DOMRect;

/** A top composer over a document with one password field and one frame element; nothing watches them, a ResizeObserver fires a check. */
function page(
  over: {
    pullsEachPost?: boolean;
    onError?: (e: unknown) => void;
    signal?: unknown;
    signals?: boolean;
    trail?: boolean;
  } = {},
) {
  const doc = document.implementation.createHTMLDocument('x');
  const field = doc.createElement('input');
  field.type = 'password';
  let fieldTop = 10;
  field.getBoundingClientRect = () => box(fieldTop);
  const frame = doc.createElement('iframe');
  let frameTop = 100;
  frame.getBoundingClientRect = () => box(frameTop);
  doc.body.append(field, frame);
  let resized: () => void = () => {};
  class RO {
    constructor(cb: () => void) {
      resized = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const messages: Array<(e: unknown) => void> = [];
  const resizes: Array<(e: unknown) => void> = [];
  const win = {
    parent: {},
    scrollX: 0,
    scrollY: 0,
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') messages.push(l);
      if (t === 'resize') resizes.push(l);
    },
    removeEventListener: () => {},
  };
  Object.defineProperty(frame, 'contentWindow', { value: { parent: win } });
  const posts: Array<Array<{ top: number }>> = [];
  let pulls = 0;
  let c: ReturnType<typeof createObscuringComposer>;
  const signal = over.signals
    ? createSecureSignal(
        () => c.refresh(true),
        () => Date.now(),
      )
    : undefined;
  const trail = (changed: () => void) =>
    createPaintTrail({
      limit: 4096,
      changed,
      wait: (a, b) => {
        const x = setTimeout(a, 16);
        const y = setTimeout(b, 32);
        return {
          again() {},
          cancel() {
            clearTimeout(x);
            clearTimeout(y);
          },
        } as never;
      },
    });
  c = createObscuringComposer({
    document: doc as never,
    window: win as never,
    isTopFrame: true,
    resizeObserver: RO as never,
    ...(over.onError ? { onError: over.onError } : {}),
    ...(over.signal ? { signal: over.signal as never } : {}),
    ...(signal ? { signal } : {}),
    ...(over.trail ? { paintTrail: trail } : {}),
    onCompose: (areas) => {
      signal?.sent();
      posts.push(areas as Array<{ top: number }>);
      if (over.pullsEachPost) {
        setTimeout(() => {
          pulls += 1;
          c.snapshot();
        }, 0);
      }
    },
  });
  made.push(c);
  c.start();
  return {
    c,
    doc,
    posts,
    pulls: () => pulls,
    observe: () => resized(),
    resize: () => {
      for (const l of resizes) l({ type: 'resize' });
    },
    tick: (ms = 150) => vi.advanceTimersByTimeAsync(ms),
    check: async () => {
      resized();
      await vi.advanceTimersByTimeAsync(150);
    },
    field: (to: number) => {
      fieldTop = to;
    },
    frame: (to: number) => {
      frameTop = to;
    },
    report: (areas: unknown[] = [{ type: 'text', top: 1, left: 1, bottom: 5, right: 5 }]) => {
      for (const l of messages) {
        l({
          data: {
            __bugsee_secure_bubble: 1,
            areas,
            n: 'a',
            q: 1,
            h: 1,
          },
          source: frame.contentWindow,
        });
      }
    },
  };
}

const tops = (areas: Array<{ top: number }> | undefined) => areas?.map((a) => a.top);

describe('a pull that read something else than was last posted', () => {
  it('is followed by a post when the field is back before the next check', async () => {
    const p = page();
    await p.check();
    await p.check();
    const before = p.posts.length;
    p.field(50);
    expect(p.c.snapshot()).toMatchObject([{ top: 50 }]); // native now holds this
    p.field(10);
    await p.check();
    expect(p.posts.length).toBe(before + 1);
    expect(tops(p.posts.at(-1))).toEqual([10]);
  });

  it('brings its own check where nothing else would run one', async () => {
    const p = page();
    await p.check();
    await p.check();
    const before = p.posts.length;
    p.field(50);
    p.c.snapshot();
    p.field(10);
    await p.tick(); // no observer says anything
    expect(p.posts.length).toBe(before + 1);
    expect(tops(p.posts.at(-1))).toEqual([10]);
  });

  it('does so right after a post that left the gate open', async () => {
    const p = page(); // the start post: nothing to compare a check with
    p.field(50);
    p.c.snapshot();
    p.field(10);
    await p.tick();
    expect(p.posts).toHaveLength(2);
    expect(tops(p.posts.at(-1))).toEqual([10]);
  });

  it('does so for a frame element that moved and came back', async () => {
    const p = page();
    p.report();
    await p.check();
    await p.check();
    const before = p.posts.length;
    const here = tops(p.posts.at(-1));
    expect(here).toHaveLength(2); // the field and the frame's report
    p.frame(300);
    p.c.snapshot();
    p.frame(100);
    await p.tick();
    expect(p.posts.length).toBe(before + 1);
    expect(tops(p.posts.at(-1))).toEqual(here);
  });

  it.each([
    'a check',
    'the start',
  ])('runs no check of its own after a pull that read what %s posted', async (by) => {
    const p = page();
    if (by === 'the start') {
      const timers = vi.getTimerCount();
      p.c.snapshot();
      expect(vi.getTimerCount()).toBe(timers);
      return;
    }
    p.report();
    await p.check();
    await p.check();
    const before = p.posts.length;
    const timers = vi.getTimerCount();
    p.c.snapshot();
    expect(vi.getTimerCount()).toBe(timers); // no check of its own
    await p.tick(1000);
    expect(p.posts.length).toBe(before);
  });

  it('keeps answering a pull, and checks, on a page that breaks serialising', async () => {
    const p = page();
    Object.defineProperty(Array.prototype, 'toJSON', {
      configurable: true,
      value: () => {
        throw new Error('page');
      },
    });
    let answered: unknown;
    try {
      answered = p.c.snapshot();
    } finally {
      delete (Array.prototype as { toJSON?: unknown }).toJSON;
    }
    expect(answered).toMatchObject([{ top: 10 }]);
    await p.tick();
    expect(p.posts).toHaveLength(2);
  });

  it('goes by what native was given: a frame with nothing to hide that moves starts no round', async () => {
    const p = page({ pullsEachPost: true });
    p.report([]);
    await p.check();
    await p.tick(2000);
    const before = p.posts.length;
    let at = 100;
    for (let i = 0; i < 20; i += 1) {
      at += 1;
      p.frame(at);
      p.c.snapshot();
      await p.tick(100);
    }
    expect(p.posts.length).toBe(before);
  });

  it('stops after a few checks where every pull reads another set', async () => {
    const p = page();
    await p.check();
    await p.check();
    const before = p.posts.length;
    let at = 10;
    for (let i = 0; i < 40; i += 1) {
      at += 1;
      p.field(at); // moved since the last post, and nothing says so
      p.c.snapshot();
      await p.tick(150);
    }
    expect(p.posts.length - before).toBe(5);
    p.c.snapshot(); // the page rests: a check posts it, and the pull of that reads the same
    await p.check();
    p.c.snapshot();
    const rest = p.posts.length;
    p.field(at + 50);
    p.c.snapshot();
    p.field(at);
    await p.tick(); // and checks are run again
    expect(p.posts.length).toBe(rest + 1);
  });

  it('counts the checks it runs, not the pulls', async () => {
    const p = page();
    await p.check();
    await p.check();
    p.field(50);
    for (let i = 0; i < 9; i += 1) p.c.snapshot(); // one check covers them all
    await p.tick();
    const before = p.posts.length;
    p.field(70);
    p.c.snapshot();
    p.field(50);
    await p.tick();
    expect(p.posts.length).toBe(before + 1);
    expect(tops(p.posts.at(-1))).toEqual([50]);
  });

  it('still answers the pull where the page breaks its timers', async () => {
    const errors: unknown[] = [];
    const p = page({ onError: (e) => errors.push(e) });
    await p.check();
    await p.check();
    p.field(50);
    const real = globalThis.setTimeout;
    globalThis.setTimeout = (() => {
      throw new Error('page');
    }) as never;
    let answered: unknown;
    try {
      answered = p.c.snapshot();
    } finally {
      globalThis.setTimeout = real;
    }
    expect(answered).toMatchObject([{ top: 50 }]);
    expect(errors).toHaveLength(1);
  });

  it.each([
    'a check',
    'a resize',
  ])('runs nothing where the pull answers the change a withheld post of %s left unsaid', async (by) => {
    let out = false;
    const signal = { skip: () => out, sent: () => {}, pulled: () => {}, clear: () => {} };
    const p = page({ signal });
    await p.check();
    await p.check();
    out = true;
    p.field(50);
    if (by === 'a check') await p.check();
    else p.resize();
    await p.tick(1000);
    out = false;
    const before = p.posts.length;
    p.c.snapshot(); // native has it now
    p.c.snapshot(); // and again: still the same
    await p.tick(1000);
    expect(p.posts.length).toBe(before);
    p.field(70);
    p.c.snapshot();
    p.field(50);
    await p.tick(); // and from here the pull's set is the one compared with
    expect(tops(p.posts.at(-1))).toEqual([50]);
  });

  it.each([
    'a post',
    'a pull',
  ])('is done with a withheld post after %s: a frame with nothing to hide moving then starts nothing', async (by) => {
    let out = false;
    const signal = { skip: () => out, sent: () => {}, pulled: () => {}, clear: () => {} };
    const p = page({ signal });
    p.report([]);
    await p.check();
    await p.check();
    out = true;
    p.field(50);
    await p.check();
    out = false;
    if (by === 'a post') {
      p.field(60);
      await p.check();
    } else {
      p.c.snapshot();
      p.c.snapshot(); // the same set again
    }
    await p.tick(1000);
    const before = p.posts.length;
    p.frame(130); // moves, and hides nothing
    p.c.snapshot();
    await p.tick(1000);
    expect(p.posts.length).toBe(before);
  });

  it('counts a post the signal withheld from a resize too', async () => {
    let out = false;
    const signal = { skip: () => out, sent: () => {}, pulled: () => {}, clear: () => {} };
    const p = page({ signal });
    p.field(50);
    p.resize();
    out = true;
    p.field(10);
    p.resize(); // the gate takes 10, nothing is posted
    await p.tick(1000);
    out = false;
    p.field(50);
    p.c.snapshot(); // native holds 50
    p.field(10);
    await p.tick();
    expect(tops(p.posts.at(-1))).toEqual([10]);
  });

  it('counts a post the signal withheld: what was posted before is not what a check compares with', async () => {
    let out = false;
    const signal = { skip: () => out, sent: () => {}, pulled: () => {}, clear: () => {} };
    const p = page({ signal });
    p.field(50);
    await p.check(); // posted at 50
    out = true;
    p.field(10);
    await p.check(); // the gate takes 10, nothing is posted
    out = false;
    p.field(50);
    p.c.snapshot(); // native holds 50
    p.field(10);
    await p.tick();
    expect(tops(p.posts.at(-1))).toEqual([10]);
  });

  it('comes to rest where the host pulls on every post', async () => {
    const p = page({ pullsEachPost: true });
    await p.check();
    await p.tick(2000);
    p.field(50);
    await p.check();
    await p.tick(2000);
    const rest = [p.posts.length, p.pulls()];
    await p.tick(10_000);
    expect([p.posts.length, p.pulls()]).toEqual(rest);
  });
});

describe('a post the change gate did not make', () => {
  it('a signal sent again: the next pull asks the gate', async () => {
    const p = page({ signals: true });
    await p.tick(10);
    p.c.snapshot();
    await p.tick(1000);
    p.field(50);
    p.observe();
    await p.tick(101); // posted at 50, and not pulled
    p.field(70);
    p.observe();
    await p.tick(101); // the gate takes 70, the post is withheld
    p.field(50);
    await p.tick(420); // the signal is sent again, with 50
    p.observe(); // a check is waiting
    expect(p.c.snapshot()).toMatchObject([{ top: 50 }]);
    p.field(70);
    await p.tick(1000);
    expect(tops(p.posts.at(-1))).toContain(70);
  });

  it('the post that narrows the paint trail: the next pull asks the gate', async () => {
    const p = page({ trail: true });
    p.report();
    p.c.snapshot();
    await p.tick(1000);
    p.observe();
    await p.tick(1500);
    p.c.snapshot();
    p.frame(300);
    p.observe();
    await p.tick(101);
    p.c.snapshot();
    const n = p.posts.length;
    await p.tick(480);
    p.observe(); // a check is waiting
    p.frame(500);
    for (let i = 0; i < 95 && p.posts.length === n; i += 1) await p.tick(1);
    expect(p.posts.length).toBe(n + 1); // the narrowing post, made of the frame at 500
    await p.tick(40);
    p.c.snapshot();
    p.frame(300);
    await p.tick(3000);
    expect(p.posts.length).toBeGreaterThan(n + 1);
    expect(p.c.snapshot()).toEqual(p.posts.at(-1));
  });

  it('what the paint trail adds is not a change: a pull of the same page runs no check', async () => {
    const p = page({ trail: true });
    p.report();
    await p.tick(1000);
    p.c.snapshot();
    await p.tick(1500);
    p.field(50);
    p.observe();
    await p.tick(101); // just posted, with the place it left still covered
    expect(tops(p.posts.at(-1))).toContain(10);
    const n = p.posts.length;
    expect(tops(p.c.snapshot() as Array<{ top: number }>)).toContain(10);
    await p.tick(200);
    expect(p.posts.length).toBe(n); // no check was run for the pull
    await p.tick(2000);
    expect(p.posts.length).toBe(n + 1); // the narrowing post
  });

  it('a withheld post on a page with a reporting frame: the pull that answers it starts nothing', async () => {
    let out = false;
    const signal = { skip: () => out, sent: () => {}, pulled: () => {}, clear: () => {} };
    const p = page({ signal });
    p.report();
    await p.check();
    await p.check();
    out = true;
    p.field(50);
    await p.check();
    out = false;
    const n = p.posts.length;
    p.c.snapshot();
    await p.tick(1000);
    expect(p.posts.length).toBe(n);
  });
});

describe('the change gate, told of a pull (source)', () => {
  it('answers whether the host may hold another set than the gate', () => {
    const doc = document.implementation.createHTMLDocument('x');
    const field = doc.createElement('input');
    field.type = 'password';
    field.getBoundingClientRect = () => box(10);
    doc.body.appendChild(field);
    const source = createObscuringSource({ document: doc as never, onChange: () => {} });
    made.push(source);
    source.start(); // an unconditional post: only the own areas are known of it
    const read = source.snapshot();
    expect(source.pulled(read, true)).toBe(true);
    expect(source.pulled(read, false)).toBe(false);
    source.refresh(); // the gate has a value
    expect(source.pulled(source.snapshot(), undefined)).toBe(false);
    source.invalidate();
    source.pulled(source.snapshot(), undefined);
    expect(source.pulled(read, undefined)).toBe(false);
    source.pulled(source.snapshot(), true); // forgets
    expect(source.pulled(source.snapshot(), undefined)).toBe(true);
    source.refresh();
    Object.defineProperty(Array.prototype, 'toJSON', {
      configurable: true,
      value: () => {
        throw new Error('page');
      },
    });
    try {
      expect(source.pulled(read, undefined)).toBe(true);
    } finally {
      delete (Array.prototype as { toJSON?: unknown }).toJSON;
    }
  });

  it('runs no check once stopped, or before it started', () => {
    const source = createObscuringSource({
      document: document.implementation.createHTMLDocument('x') as never,
      onChange: () => {},
    });
    source.pulled([], true);
    expect(vi.getTimerCount()).toBe(0);
    source.start();
    source.stop();
    const timers = vi.getTimerCount();
    source.pulled([], true);
    expect(vi.getTimerCount()).toBe(timers);
  });
});
