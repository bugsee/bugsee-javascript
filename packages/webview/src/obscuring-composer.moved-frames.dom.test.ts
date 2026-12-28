// @vitest-environment jsdom
import { forgetRecentReplacements } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { createSecureSignal } from './secure-signal';
import { getShadowTracker } from './shadow-roots';

// #913, step 2: a stylesheet edit that moves a FRAME element leaves no record and changes nothing inside its document.
getShadowTracker();

type Entry = { target: unknown; boundingClientRect: unknown };
class Fake {
  static made: Fake[] = [];
  observed = new Set<unknown>();
  constructor(
    readonly fire: (entries: Entry[]) => void,
    readonly options?: { rootMargin?: string },
  ) {
    Fake.made.push(this);
  }
  observe(target: unknown): void {
    this.observed.add(target);
  }
  unobserve(target: unknown): void {
    this.observed.delete(target);
  }
  disconnect(): void {
    this.observed.clear();
  }
}
const watched = (): unknown[] => [...new Set(Fake.made.flatMap((o) => [...o.observed]))];
const moveObserver = (el: unknown) =>
  Fake.made.filter((o) => o.options?.rootMargin !== undefined && o.observed.has(el)).at(-1);

const made: Array<{ stop(): void }> = [];
beforeEach(() => {
  forgetRecentReplacements();
  vi.useFakeTimers({ now: 10_000 });
  Fake.made = [];
});
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const AREA = { type: 'text', top: 1, left: 2, bottom: 11, right: 52 };

const frame = (attrs: Record<string, string> = {}, tag = 'iframe') => {
  const el = document.createElement(tag) as HTMLIFrameElement;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.style.border = '0'; // no inset: a report's area lands at the frame's own corner
  const at = { top: 50 };
  const rect = () => ({ top: at.top, left: 40, bottom: at.top + 300, right: 340 });
  el.getBoundingClientRect = () => rect() as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
  const win = {
    parent: window as unknown,
    get document(): unknown {
      throw new Error('cross-origin');
    },
  };
  Object.defineProperty(el, 'contentDocument', { get: () => null });
  Object.defineProperty(el, 'contentWindow', { get: () => win });
  const report = (areas: unknown) => {
    const event = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, areas, n: 'child' },
    });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
  };
  const add = () => void document.body.appendChild(el);
  return { el, at, rect, report, add };
};

const compose = (extra: Record<string, unknown> = {}) => {
  const pushed: Array<Array<{ top: number }>> = [];
  const composer = createObscuringComposer({
    document,
    window,
    isTopFrame: true,
    onCompose: (areas) => void pushed.push(areas),
    intersectionObserver: Fake as never,
    requestAnimationFrame: null,
    ...extra,
  });
  made.push(composer);
  composer.start();
  return { composer, pushed, last: () => pushed.at(-1)?.map((a) => a.top) };
};
const settle = () => vi.advanceTimersByTimeAsync(400);
/** Without it jsdom gets the 1 s poll, which posts a move by itself and hides the watch. */
class Quiet {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe('a frame element moved with no DOM record (#913)', () => {
  it('is not watched when it has nothing secure', async () => {
    const silent = frame();
    const empty = frame();
    silent.add();
    empty.add();
    compose();
    empty.report([]);
    await settle();
    expect(Fake.made).toHaveLength(0);
  });

  it('is posted again where it now is, when its document reported secure areas', async () => {
    const f = frame();
    f.add();
    const c = compose();
    f.report([AREA]);
    await settle();
    expect(c.last()).toEqual([51]);
    expect(watched()).toEqual([f.el]);
    const posts = c.pushed.length;
    f.at.top = 200;
    moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
    await settle();
    expect(c.pushed).toHaveLength(posts + 1);
    expect(c.last()).toEqual([201]);
  });

  it('is posted once more a sample later, for where it came to rest', async () => {
    const f = frame();
    f.add();
    const c = compose({ resizeObserver: Quiet });
    f.report([AREA]);
    await settle();
    f.at.top = 200;
    moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
    await vi.advanceTimersByTimeAsync(20);
    expect(c.last()).toEqual([201]);
    f.at.top = 260; // and no further callback
    await vi.advanceTimersByTimeAsync(100);
    expect(c.last()).toEqual([261]);
  });

  it('says nothing for a callback that finds it where it was posted', async () => {
    const f = frame();
    f.add();
    const c = compose();
    f.report([AREA]);
    await settle();
    const posts = c.pushed.length;
    moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
    await settle();
    expect(c.pushed).toHaveLength(posts);
  });

  it('is watched when its document reported too many areas to keep', async () => {
    const f = frame();
    f.add();
    compose();
    f.report(Array.from({ length: 2_000 }, () => AREA));
    await settle();
    expect(watched()).toEqual([f.el]);
  });

  it('is left alone again once its document reports nothing secure', async () => {
    const f = frame();
    f.add();
    compose();
    f.report([AREA]);
    await settle();
    f.report([]);
    await settle();
    expect(watched()).toEqual([]);
  });

  it('is watched when it is masked whole (sandboxed, no script)', async () => {
    const f = frame({ sandbox: '' });
    f.add();
    compose();
    await settle();
    expect(watched()).toEqual([f.el]);
  });

  it('is not watched while it is still loading, and is after its load', async () => {
    const loads: Array<(e: unknown) => void> = [];
    const add = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation(((t: string, fn: never, o: never) => {
      if (t === 'load') loads.push(fn);
      add(t, fn, o);
    }) as never);
    const c = compose();
    const f = frame({ src: 'https://other.test/a' });
    f.add();
    await settle();
    expect(c.last()).toEqual([50]); // masked whole
    expect(watched()).toEqual([]);
    for (const l of loads) l({ target: f.el, isTrusted: true }); // a page-made event ends nothing
    await settle();
    expect(c.last()).toEqual([50]); // cross-origin with no script: still whole
    expect(watched()).toEqual([f.el]);
  });

  it('watches an <embed> masked whole', async () => {
    const f = frame({ type: 'text/html' }, 'embed');
    f.add();
    compose({ maskSilentFrames: true });
    await settle();
    expect(watched()).toEqual([f.el]);
  });

  it('adds nothing to a sample that is already pending', async () => {
    const f = frame();
    f.add();
    const c = compose();
    f.report([AREA]);
    await settle();
    f.el.dispatchEvent(new Event('transitionrun', { bubbles: true }));
    const posts = c.pushed.length;
    f.at.top = 200;
    moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
    expect(c.pushed).toHaveLength(posts); // the sample posts it
    await vi.advanceTimersByTimeAsync(100);
    expect(c.last()).toEqual([201]);
  });

  it('lets go of every observer on stop, leaving no timer, and takes none for a later report', async () => {
    const f = frame();
    f.add();
    const c = compose();
    f.report([AREA]);
    await settle();
    c.composer.stop();
    expect(watched()).toEqual([]);
    f.report([AREA]);
    expect(vi.getTimerCount()).toBe(0);
    await settle();
    expect(watched()).toEqual([]);
  });

  // #953: the frame watch follows the fields' rule, so a scroll of this document holds it too.
  describe('while this document scrolls', () => {
    const scrolled = async () => {
      const f = frame();
      f.add();
      const c = compose();
      f.report([AREA]);
      await settle();
      window.dispatchEvent(new Event('scroll'));
      return { f, c };
    };

    it('observes nothing from the first event, and watches again 100 ms after the last', async () => {
      const { f } = await scrolled();
      expect(watched()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60);
      window.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(99);
      expect(watched()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(watched()).toEqual([f.el]);
    });

    it('posts once more at the end, where a rule moved the frame after the last event', async () => {
      const { f, c } = await scrolled();
      const posts = c.pushed.length;
      f.at.top = 200;
      await vi.advanceTimersByTimeAsync(99);
      expect(c.pushed).toHaveLength(posts);
      await vi.advanceTimersByTimeAsync(1);
      expect(c.last()).toEqual([201]);
      await vi.advanceTimersByTimeAsync(400);
      expect(c.pushed).toHaveLength(posts + 1);
    });

    it('posts it too where a pull had shown the moved frame and the rule was undone', async () => {
      const { f, c } = await scrolled();
      f.at.top = 200;
      expect(c.composer.snapshot().map((a) => a.top)).toEqual([201]);
      f.at.top = 50;
      const posts = c.pushed.length;
      await vi.advanceTimersByTimeAsync(100);
      expect(c.pushed).toHaveLength(posts + 1);
      expect(c.last()).toEqual([51]);
    });
  });

  describe('the end of a hold', () => {
    it('posts although a DOM record during the hold had posted the same set', async () => {
      const f = frame();
      f.add();
      const c = compose();
      f.report([AREA]);
      await settle();
      window.dispatchEvent(new Event('scroll'));
      document.body.appendChild(document.createElement('p')); // a record: the change gate posts and remembers this set
      await vi.advanceTimersByTimeAsync(20);
      f.at.top = 200;
      c.composer.snapshot(); // a pull shows the move to native only
      f.at.top = 50;
      const posts = c.pushed.length;
      await vi.advanceTimersByTimeAsync(80);
      expect(c.pushed).toHaveLength(posts + 1);
      expect(c.last()).toEqual([51]);
    });

    it('leaves no sample pending, so a field moved right after it is posted at once', async () => {
      const input = document.createElement('input');
      input.type = 'password';
      const at = { top: 70 };
      const rect = () => ({ top: at.top, left: 10, bottom: at.top + 20, right: 110 });
      input.getBoundingClientRect = () => rect() as DOMRect;
      document.body.appendChild(input);
      const f = frame();
      f.add();
      const c = compose();
      f.report([AREA]);
      window.dispatchEvent(new Event('resize')); // the first collection of the source that arms its watch
      await settle();
      window.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(110);
      at.top = 130;
      moveObserver(input)?.fire([{ target: input, boundingClientRect: rect() }]);
      await vi.advanceTimersByTimeAsync(20); // one animation frame, well under a sample
      expect(c.last()?.[0]).toBe(130);
    });

    it.each([
      'the sink',
      'the composition',
    ])('posts again where %s failed at the last scroll event, with no watched frame and nothing moved', async (what) => {
      const input = document.createElement('input');
      input.type = 'password';
      const state = { fail: false };
      input.getBoundingClientRect = () =>
        ({ top: 70, left: 10, bottom: 90, right: 110 }) as DOMRect;
      document.body.appendChild(input);
      const got: number[] = [];
      // a frame still loading is read by the composition and watched by nothing: its rect is what fails
      const bare = frame({ src: 'https://other.test/a' });
      const rect = bare.el.getBoundingClientRect;
      let throws = 0;
      bare.el.getBoundingClientRect = () => {
        if (state.fail && what === 'the composition') {
          state.fail = ++throws < 2; // the pinned read tries the live member too
          throw new Error('rect read');
        }
        return rect.call(bare.el);
      };
      compose({
        onCompose: (areas: Array<{ top: number }>) => {
          if (state.fail && what === 'the sink') {
            state.fail = false;
            throw new Error('sink');
          }
          got.push(areas[0]?.top ?? -1);
        },
      });
      bare.add();
      await settle();
      window.dispatchEvent(new Event('resize')); // the first collection of the source that arms its watch
      await settle();
      state.fail = true;
      window.dispatchEvent(new Event('scroll'));
      expect(got.at(-1)).not.toBe(70);
      await vi.advanceTimersByTimeAsync(100);
      expect(got.at(-1)).toBe(70);
    });
  });

  describe("before the page's own load", () => {
    const loading = (state = 'loading') =>
      vi.spyOn(document, 'readyState', 'get').mockReturnValue(state as DocumentReadyState);
    const sandboxed = () => {
      const f = frame({ sandbox: '' });
      f.add();
      return f;
    };

    it.each(['loading', 'interactive'])('creates no observer while %s', async (state) => {
      const ready = loading(state);
      const f = sandboxed();
      const c = compose();
      await settle();
      c.composer.refresh();
      expect(c.last()).toEqual([50]); // masked and posted all the same
      expect(Fake.made).toHaveLength(0);
      ready.mockReturnValue('complete');
      window.dispatchEvent(new Event('load'));
      await settle();
      expect(watched()).toEqual([f.el]);
    });

    // A pull places the frames afresh, and the pushed side may stay silent for a while (#962): the watch follows the pull too.
    it('watches a frame known only from a pull, and notices a rule that then moves it', async () => {
      const ready = loading();
      const f = sandboxed();
      const c = compose({ resizeObserver: Quiet });
      await settle();
      ready.mockReturnValue('complete'); // and no event that would recompute
      expect(watched()).toEqual([]);
      c.composer.snapshot();
      expect(watched()).toEqual([f.el]);
      await settle(); // armed
      f.at.top = 200;
      moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
      await settle();
      expect(c.last()).toEqual([200]);
    });

    it('posts a frame moved back to its posted place, after a pull had shown where it went', async () => {
      const f = sandboxed();
      const c = compose({ resizeObserver: Quiet });
      await settle();
      document.body.appendChild(document.createElement('p')); // a record: the change gate remembers 50
      await settle();
      f.at.top = 200;
      c.composer.snapshot(); // native holds 200, and the watch follows it
      await settle();
      const posts = c.pushed.length;
      f.at.top = 50; // the rule is undone
      moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
      await settle();
      expect(c.pushed).toHaveLength(posts + 1);
      expect(c.last()).toEqual([50]);
    });

    it('posts it also where a sample was pending when it moved back', async () => {
      const f = sandboxed();
      const c = compose({ resizeObserver: Quiet });
      await settle();
      document.body.appendChild(document.createElement('p'));
      await settle();
      f.at.top = 200;
      c.composer.snapshot();
      await settle();
      f.at.top = 50;
      f.el.dispatchEvent(new Event('transitionrun', { bubbles: true })); // the watch stays silent: the sample posts
      moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
      await vi.advanceTimersByTimeAsync(100);
      expect(c.last()).toEqual([50]);
    });

    // While a `secure` is out nothing more is pushed (#962): the pull is all that knows where a frame went in the meantime.
    it('answers a late pull with where the frame went under an unanswered signal, and notices its way back', async () => {
      const f = sandboxed();
      const signal = createSecureSignal(
        () => composer.refresh(true),
        () => Date.now(),
      );
      const pushed: number[][] = [];
      const c = compose({
        resizeObserver: Quiet,
        signal,
        onCompose: (areas: Array<{ top: number }>) => {
          pushed.push(areas.map((a) => a.top));
          signal.sent();
        },
      });
      const { composer } = c;
      const move = async (top: number): Promise<void> => {
        f.at.top = top;
        moveObserver(f.el)?.fire([{ target: f.el, boundingClientRect: f.rect() }]);
        await vi.advanceTimersByTimeAsync(150);
      };
      await settle();
      composer.snapshot(); // everything so far is answered
      await settle();
      const posts = pushed.length;
      await move(200);
      expect(pushed.slice(posts)).toEqual([[200]]); // out, and no pull
      await move(300);
      expect(pushed).toHaveLength(posts + 1);
      expect(composer.snapshot().map((a) => a.top)).toEqual([300]);
      await vi.advanceTimersByTimeAsync(150);
      await move(200); // the place of the last push, not of what native holds
      expect(pushed.slice(posts + 1)).toEqual([[200]]);
    });

    it('a pull that finds every frame where it was leaves the change gate alone', async () => {
      sandboxed();
      const c = compose({ resizeObserver: Quiet });
      await settle();
      document.body.appendChild(document.createElement('p'));
      await settle();
      const posts = c.pushed.length;
      c.composer.snapshot();
      document.body.appendChild(document.createElement('p'));
      await settle();
      expect(c.pushed).toHaveLength(posts);
    });

    it('a pull after stop() creates no observer', async () => {
      sandboxed();
      const c = compose();
      await settle();
      c.composer.stop();
      const made = Fake.made.length;
      c.composer.snapshot();
      expect(watched()).toEqual([]);
      expect(Fake.made).toHaveLength(made);
    });

    it('takes an unreadable readyState for a loaded page', async () => {
      vi.spyOn(document, 'readyState', 'get').mockImplementation(() => {
        throw new Error('gone');
      });
      const f = sandboxed();
      compose();
      await settle();
      expect(watched()).toEqual([f.el]);
    });
  });
});
