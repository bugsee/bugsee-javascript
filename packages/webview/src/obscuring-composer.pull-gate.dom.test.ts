// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { createObscuringSource } from './obscuring-source';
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
function page(over: { pullsEachPost?: boolean } = {}) {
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
  const win = {
    parent: {},
    scrollX: 0,
    scrollY: 0,
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') messages.push(l);
    },
    removeEventListener: () => {},
  };
  Object.defineProperty(frame, 'contentWindow', { value: { parent: win } });
  const posts: Array<Array<{ top: number }>> = [];
  let pulls = 0;
  const c = createObscuringComposer({
    document: doc as never,
    window: win as never,
    isTopFrame: true,
    resizeObserver: RO as never,
    onCompose: (areas) => {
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
    report: () => {
      for (const l of messages) {
        l({
          data: {
            __bugsee_secure_bubble: 1,
            areas: [{ type: 'text', top: 1, left: 1, bottom: 5, right: 5 }],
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

describe('the change gate, told of a pull (source)', () => {
  async function source(signature?: () => string) {
    const doc = document.implementation.createHTMLDocument('x');
    const field = doc.createElement('input');
    field.type = 'password';
    let top = 10;
    field.getBoundingClientRect = () => box(top);
    doc.body.appendChild(field);
    const posts: unknown[] = [];
    const s = createObscuringSource({
      document: doc as never,
      onChange: (areas) => posts.push(areas),
      ...(signature ? { signature } : {}),
    });
    made.push(s);
    s.start();
    await vi.advanceTimersByTimeAsync(1000); // whatever its start had pending has run
    s.refresh(); // the gate now holds this set
    return {
      s,
      posts,
      move: (to: number) => {
        top = to;
      },
    };
  }
  const posted = (t: Awaited<ReturnType<typeof source>>) => t.posts.length;

  it('posts at the next check after a pull that read another set, also without a signature', async () => {
    const t = await source();
    t.move(50);
    const read = t.s.snapshot();
    t.move(10);
    const before = posted(t);
    t.s.pulled(read, false);
    await vi.advanceTimersByTimeAsync(150);
    expect(posted(t)).toBe(before + 1);
  });

  it('goes by its own comparison value, not by what the caller says, while it has one', async () => {
    const t = await source();
    const before = posted(t);
    t.s.pulled(t.s.snapshot(), true);
    await vi.advanceTimersByTimeAsync(150);
    expect(posted(t)).toBe(before);
  });

  it('runs no check of its own on a layout that cannot be read, so nothing repeats', async () => {
    let n = 0;
    const t = await source(() => `!${n++}`);
    const before = posted(t);
    const timers = vi.getTimerCount();
    t.s.pulled(t.s.snapshot(), false);
    expect(vi.getTimerCount()).toBe(timers); // no check of its own
    t.s.refresh();
    expect(posted(t)).toBe(before + 1);
  });

  it('forgets the comparison value, and does not throw, where reading the layout throws', async () => {
    let broken = false;
    const t = await source(() => {
      if (broken) throw new Error('page');
      return '';
    });
    const before = posted(t);
    broken = true;
    const timers = vi.getTimerCount();
    expect(() => t.s.pulled(t.s.snapshot(), false)).not.toThrow();
    expect(vi.getTimerCount()).toBe(timers); // no check of its own
    broken = false;
    t.s.refresh();
    expect(posted(t)).toBe(before + 1);
  });

  it('runs no check once stopped', async () => {
    const t = await source();
    t.s.stop();
    t.move(50);
    const timers = vi.getTimerCount();
    t.s.pulled(t.s.snapshot(), true);
    expect(vi.getTimerCount()).toBe(timers);
  });
});
