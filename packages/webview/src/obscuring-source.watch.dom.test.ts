// @vitest-environment jsdom
import { forgetRecentReplacements, isSensitiveInput } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource } from './obscuring-source';

// #913: the source follows the rects it posts, so that a move with no DOM record and no resize is still posted.
type Entry = { target: Element; boundingClientRect?: unknown };
class Fake {
  static made: Fake[] = [];
  observed = new Set<unknown>();
  constructor(
    readonly fire: (entries: Entry[]) => void,
    readonly options?: { root?: unknown; rootMargin?: string },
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
class FakeSize extends Fake {}

let top = 10;
let reads = 0;
const rectOf = () => ({ top, left: 10, right: 110, bottom: top + 30 });
const field = (): Element => {
  document.body.innerHTML = '<input type="password">';
  const el = document.querySelector('input') as Element;
  el.getBoundingClientRect = () => {
    reads += 1;
    return rectOf() as DOMRect;
  };
  return el;
};
const moveObserver = () =>
  Fake.made.filter((o) => o.options?.rootMargin !== undefined && o.observed.size > 0).at(-1);
const scrolls: Array<() => void> = [];
const win = {
  addEventListener: (type: string, fn: () => void) => void (type === 'scroll' && scrolls.push(fn)),
  removeEventListener: () => {},
};

const make = () => {
  const posts: number[] = [];
  const source = createObscuringSource({
    document,
    window: win,
    onChange: (areas) => void posts.push(areas[0]?.top ?? -1),
    intersectionObserver: Fake as never,
    resizeObserver: FakeSize as never,
  });
  source.start();
  const resize = Fake.made.find((o) => o instanceof FakeSize && o.observed.has(document.body));
  /** What the initial ResizeObserver delivery does in a browser: the first sampled post, which arms the watch. */
  const settle = (): void => {
    resize?.fire([]);
    vi.advanceTimersByTime(300);
  };
  return { source, posts, settle };
};

beforeEach(() => {
  forgetRecentReplacements();
  vi.useFakeTimers();
  Fake.made = [];
  scrolls.length = 0;
  top = 10;
  reads = 0;
  document.body.innerHTML = '';
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a secure field moved with no DOM record (#913)', () => {
  it('is posted on the next frame when its observer says it left its rect, and only once', () => {
    const el = field();
    const { source, posts, settle } = make();
    settle();
    expect(posts).toEqual([10]);
    top = 200;
    moveObserver()?.fire([{ target: el, boundingClientRect: rectOf() }]);
    vi.advanceTimersByTime(16);
    expect(posts).toEqual([10, 200]);
    vi.advanceTimersByTime(500);
    expect(posts).toEqual([10, 200]);
    expect(vi.getTimerCount()).toBe(0);
    source.stop();
  });

  it('goes on following a field under a replaced Map.prototype.has (#907)', () => {
    const el = field();
    const { source, posts, settle } = make();
    settle();
    const has = Map.prototype.has;
    try {
      Map.prototype.has = () => false;
      top = 50;
      scrolls[0]?.(); // collects, and follows what it found
      vi.advanceTimersByTime(100); // the scroll's hold ends
      expect(moveObserver()?.observed.has(el)).toBe(true);
    } finally {
      Map.prototype.has = has;
    }
    expect(posts).toEqual([10, 50]);
    source.stop();
  });

  it('samples once more after a move, for where the field came to rest', () => {
    const el = field();
    const { source, posts, settle } = make();
    settle();
    top = 120;
    moveObserver()?.fire([{ target: el, boundingClientRect: rectOf() }]);
    vi.advanceTimersByTime(16);
    top = 200; // still moving; no further signal
    vi.advanceTimersByTime(100);
    expect(posts).toEqual([10, 120, 200]);
    source.stop();
  });

  it('a signal while a sample is pending adds no read and no post', () => {
    const el = field();
    const { source, posts, settle } = make();
    settle();
    document.dispatchEvent(new Event('transitionrun')); // a motion window: the sampler is running
    top = 200;
    const before = reads;
    moveObserver()?.fire([{ target: el, boundingClientRect: rectOf() }]);
    expect(reads).toBe(before);
    expect(posts).toEqual([10]);
    vi.advanceTimersByTime(100);
    expect(posts).toEqual([10, 200]);
    source.stop();
  });

  it('follows the rects a scroll posted, so its observer adds no second post', () => {
    const el = field();
    const { source, posts, settle } = make();
    settle();
    top = 50;
    scrolls[0]?.();
    expect(posts).toEqual([10, 50]);
    moveObserver()?.fire([{ target: el, boundingClientRect: rectOf() }]);
    vi.advanceTimersByTime(300);
    expect(posts).toEqual([10, 50]);
    source.stop();
  });

  it('a pull does not take the move away from the push', () => {
    const el = field();
    const { source, posts, settle } = make();
    settle();
    top = 200;
    expect(source.snapshot()[0]?.top).toBe(200);
    moveObserver()?.fire([{ target: el, boundingClientRect: rectOf() }]);
    vi.advanceTimersByTime(16);
    expect(posts).toEqual([10, 200]);
    source.stop();
  });

  it('a page with no secure field gets no observer of the watch', () => {
    document.body.innerHTML = '<input type="text">';
    const { source, settle } = make();
    settle();
    expect(Fake.made).toHaveLength(1); // the source's own ResizeObserver
    source.stop();
  });

  it('lets go of a removed field, and of everything on stop()', async () => {
    const el = field();
    const { source, settle } = make();
    settle();
    el.remove();
    await vi.advanceTimersByTimeAsync(300);
    expect(Fake.made.some((o) => o.observed.has(el))).toBe(false);
    field();
    await vi.advanceTimersByTimeAsync(300);
    source.stop();
    expect(Fake.made.every((o) => o.observed.size === 0)).toBe(true);
  });

  it('stop() during a post leaves nothing armed', () => {
    field();
    const posts: unknown[] = [];
    const source = createObscuringSource({
      document,
      onChange: (areas) => {
        posts.push(areas);
        source.stop();
      },
      intersectionObserver: Fake as never,
      resizeObserver: FakeSize as never,
    });
    source.start();
    Fake.made.find((o) => o instanceof FakeSize)?.fire([]);
    vi.advanceTimersByTime(300);
    expect(posts).toHaveLength(1);
    expect(Fake.made.every((o) => o.observed.size === 0)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['missing', undefined],
    [
      'throwing',
      () => {
        throw new Error('page');
      },
    ],
  ])('stop() lets go of the watch with clearTimeout %s, and does not throw', (_n, value) => {
    field();
    const { source, posts, settle } = make();
    settle();
    document.dispatchEvent(new Event('transitionrun')); // a sample is pending
    const held = globalThis.clearTimeout;
    vi.stubGlobal('clearTimeout', value);
    expect(() => source.stop()).not.toThrow();
    vi.stubGlobal('clearTimeout', held);
    expect(Fake.made.every((o) => o.observed.size === 0)).toBe(true);
    top = 200;
    vi.advanceTimersByTime(6000);
    expect(posts).toEqual([10]);
  });

  it('a signal that arrives after stop() reads nothing', () => {
    const el = field();
    const { source, settle } = make();
    settle();
    const observer = moveObserver();
    source.stop();
    top = 200;
    const before = reads;
    observer?.fire([{ target: el, boundingClientRect: rectOf() }]);
    vi.advanceTimersByTime(300);
    expect(reads).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() from the post of a move leaves no timer, and nothing watched', () => {
    const el = field();
    const posts: unknown[] = [];
    const source = createObscuringSource({
      document,
      onChange: (areas) => {
        posts.push(areas);
        if (posts.length === 2) source.stop();
      },
      intersectionObserver: Fake as never,
      resizeObserver: FakeSize as never,
    });
    source.start();
    Fake.made.find((o) => o instanceof FakeSize)?.fire([]);
    vi.advanceTimersByTime(300);
    top = 200;
    moveObserver()?.fire([{ target: el, boundingClientRect: rectOf() }]);
    vi.advanceTimersByTime(16);
    expect(posts).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(Fake.made.every((o) => o.observed.size === 0)).toBe(true);
  });

  it('stays silent after a stop() that could not let go of the fields (a page broke Map)', () => {
    const el = field();
    const { source, posts, settle } = make();
    settle();
    const observer = moveObserver();
    const held = Map.prototype.keys;
    Map.prototype.keys = () => {
      throw new Error('page');
    };
    try {
      source.stop();
    } finally {
      Map.prototype.keys = held;
    }
    expect(observer?.observed.size).toBe(1); // still connected
    top = 200;
    const before = reads;
    observer?.fire([{ target: el, boundingClientRect: rectOf() }]);
    vi.advanceTimersByTime(300);
    expect(reads).toBe(before);
    expect(posts).toEqual([10]);
  });
});

describe("the document's own scroll (#953)", () => {
  const connected = () => Fake.made.filter((o) => !(o instanceof FakeSize) && o.observed.size > 0);
  const scroll = () => {
    for (const fn of scrolls) fn();
  };

  it('holds the watch before it collects: nothing connected, and nothing armed by its collection', () => {
    field();
    const { source, posts, settle } = make();
    settle();
    const made = Fake.made.length;
    const atRead: number[] = [];
    const el = document.querySelector('input') as Element;
    el.getBoundingClientRect = () => {
      atRead.push(connected().length);
      return rectOf() as DOMRect;
    };
    top = 40;
    scroll();
    expect(atRead).toEqual([0]); // held by the time the fields are read
    expect(posts.at(-1)).toBe(40);
    vi.advanceTimersByTime(50);
    expect(connected()).toHaveLength(0);
    expect(Fake.made).toHaveLength(made);
    source.stop();
  });

  it('collects once more 100 ms after the last scroll event, posts what moved, and watches again', () => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    top = 90; // a style rule, after the last event
    vi.advanceTimersByTime(99);
    expect(posts.at(-1)).toBe(40);
    vi.advanceTimersByTime(1);
    expect(posts.at(-1)).toBe(90);
    expect(connected()).toHaveLength(2);
    source.stop();
  });

  it('posts again at the end when a pull during the hold handed native another set', () => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    top = 90; // a style rule
    expect(source.snapshot()[0]?.top).toBe(90); // native now masks there
    top = 40; // and the rule is undone before the hold ends
    vi.advanceTimersByTime(100);
    expect(posts.at(-1)).toBe(40);
    expect(posts.filter((p) => p === 40)).toHaveLength(2);
    source.stop();
  });

  it('a pull of the set already posted costs no post at the end of the hold', () => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    const count = posts.length;
    source.snapshot();
    vi.advanceTimersByTime(100);
    expect(posts).toHaveLength(count);
    source.stop();
  });

  it('a pull that cannot be compared still answers, and the hold posts again', () => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    const count = posts.length;
    Object.defineProperty(Object.prototype, 'toJSON', {
      configurable: true,
      value: () => {
        throw new Error('page');
      },
    });
    try {
      expect(source.snapshot()[0]?.top).toBe(40);
    } finally {
      delete (Object.prototype as { toJSON?: unknown }).toJSON;
    }
    vi.advanceTimersByTime(100);
    expect(posts).toHaveLength(count + 1);
    source.stop();
  });

  it.each([
    ['a set posted past it (a child bubble) costs no post', false, 0],
    ['an undelivered set is posted again', true, 1],
  ])('at the end of a hold, %s', (_name, undelivered, more) => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    const count = posts.length;
    source.invalidate(undelivered);
    vi.advanceTimersByTime(100);
    expect(posts).toHaveLength(count + more);
    source.stop();
  });

  it('posts nothing at the end when nothing moved since the last event', () => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    const count = posts.length;
    vi.advanceTimersByTime(500);
    expect(posts).toHaveLength(count);
    source.stop();
  });

  /** A DOM mutation: the source's own path that posts during a hold. */
  const mutate = async (): Promise<void> => {
    document.body.appendChild(document.createElement('div'));
    await vi.advanceTimersByTimeAsync(0);
  };

  it('does not repeat at the end what was posted during the hold', async () => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    top = 90;
    await mutate();
    expect(posts.at(-1)).toBe(90);
    const count = posts.length;
    vi.advanceTimersByTime(200);
    expect(posts).toHaveLength(count);
    source.stop();
  });

  it('a set posted at the end is the new baseline: going back to an earlier one is posted', async () => {
    field();
    const { source, posts, settle } = make();
    settle();
    top = 40;
    scroll();
    top = 90;
    await mutate(); // the change gate now holds 90
    top = 120;
    vi.advanceTimersByTime(100); // the end of the hold posts 120
    expect(posts.at(-1)).toBe(120);
    top = 90;
    await mutate();
    expect(posts.at(-1)).toBe(90);
    source.stop();
  });

  const failing = () => {
    const posts: number[] = [];
    const state = { fail: false };
    const onError = vi.fn();
    const source = createObscuringSource({
      document,
      window: win,
      onError,
      onChange: (areas) => {
        if (state.fail) {
          state.fail = false;
          throw new Error('sink');
        }
        posts.push(areas[0]?.top ?? -1);
      },
      intersectionObserver: Fake as never,
      resizeObserver: FakeSize as never,
    });
    source.start();
    Fake.made.find((o) => o instanceof FakeSize && o.observed.has(document.body))?.fire([]);
    vi.advanceTimersByTime(300);
    return { source, posts, state, onError };
  };

  it('a post that fails at the end of a hold masks the whole frame', () => {
    field();
    const { source, posts, state, onError } = failing();
    top = 40;
    scroll();
    top = 90;
    state.fail = true;
    vi.advanceTimersByTime(100);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(posts.at(-1)).toBe(0); // the whole frame
    source.stop();
  });

  it('lifts the whole frame at the end where the last scroll post failed, though nothing moved since', () => {
    field();
    const { source, posts, state } = failing();
    top = 40;
    scroll();
    state.fail = true;
    scroll(); // the sink throws: the whole frame stands
    expect(posts.at(-1)).toBe(0);
    vi.advanceTimersByTime(100);
    expect(posts.at(-1)).toBe(40);
    source.stop();
  });

  it('a good post at the end lifts an earlier whole-frame one, so a later failure posts it again', async () => {
    field();
    const { source, posts, state } = failing();
    top = 40;
    scroll();
    top = 60;
    state.fail = true;
    await mutate();
    expect(posts.at(-1)).toBe(0);
    top = 90;
    vi.advanceTimersByTime(100);
    expect(posts.at(-1)).toBe(90);
    top = 110;
    state.fail = true;
    await mutate();
    expect(posts.at(-1)).toBe(0);
    source.stop();
  });

  it('holds for a scroller inside a shadow root, whose scroll the window never hears', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<div><input type="password"></div>';
    const input = root.querySelector('input') as HTMLInputElement;
    input.getBoundingClientRect = () => rectOf() as DOMRect;
    const { source, posts, settle } = make();
    settle();
    expect(connected()).toHaveLength(2);
    top = 40;
    root.querySelector('div')?.dispatchEvent(new Event('scroll'));
    expect(posts.at(-1)).toBe(40);
    expect(connected()).toHaveLength(0);
    source.stop();
  });

  it('keeps posting through a scroll that never ends, with no observer and no timer of its own piling up', () => {
    field();
    const { source, posts, settle } = make();
    settle();
    const made = Fake.made.length;
    for (let i = 1; i <= 200; i += 1) {
      top = 10 + i;
      scroll();
      vi.advanceTimersByTime(20);
    }
    expect(posts.at(-1)).toBe(210);
    expect(Fake.made).toHaveLength(made);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(2);
    source.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// The platform's, taken before any source wraps it: a root attached with it is found only by the callback.
const attach = Element.prototype.attachShadow;

// A page may replace how a list iterates (#907): the callback walks the records and their node lists by index.
describe('the mutation callback reads lists by index', () => {
  const uniterable = <T>(...items: T[]): T[] =>
    Object.assign([...items], {
      [Symbol.iterator]: () => [][Symbol.iterator]() as ArrayIterator<T>,
    });
  const record = (target: unknown, added: unknown[], removed: unknown[] = []) => ({
    type: 'childList',
    target,
    addedNodes: uniterable(...added),
    removedNodes: uniterable(...removed),
  });
  const watched = () => {
    const made: Array<(records: unknown) => void> = [];
    class Records {
      constructor(fire: (records: unknown) => void) {
        made.push(fire);
      }
      observe(): void {}
      disconnect(): void {}
    }
    const posts: Array<readonly { top: number }[]> = [];
    const source = createObscuringSource({
      document,
      window: win,
      onChange: (areas) => void posts.push(areas),
      intersectionObserver: Fake as never,
      resizeObserver: FakeSize as never,
      mutationObserver: Records as never,
    });
    source.start();
    return { source, posts, deliver: (...records: unknown[]) => made[0]?.(uniterable(...records)) };
  };
  const password = (): HTMLInputElement => {
    const el = document.createElement('input');
    el.type = 'password';
    el.getBoundingClientRect = () => rectOf() as DOMRect;
    return el;
  };

  it('hands the latch of a removed password field to the field that replaced it', () => {
    const old = password();
    document.body.append(old);
    const { source, deliver } = watched();
    const next = document.createElement('input');
    old.replaceWith(next);
    deliver(record(document.body, [next], [old]));
    expect(isSensitiveInput(next)).toBe(true);
    source.stop();
  });

  it('latches a flip', () => {
    const el = document.createElement('input');
    document.body.append(el);
    const { source, deliver } = watched();
    deliver({ type: 'attributes', attributeName: 'type', oldValue: 'password', target: el });
    expect(isSensitiveInput(el)).toBe(true);
    source.stop();
  });

  it('posts a field added to <head> at once, not as a head-only batch', () => {
    const { source, posts, deliver } = watched();
    const el = password();
    document.head.append(el);
    const before = posts.length;
    deliver(record(document.head, [el]));
    expect(posts.length).toBe(before + 1);
    el.remove();
    source.stop();
  });

  it('finds the shadow root of an added host', () => {
    const { source, posts, deliver } = watched();
    const host = document.createElement('div');
    host.attachShadow({ mode: 'open' }).append(password());
    document.body.append(host);
    deliver(record(document.body, [host]));
    expect(posts.at(-1)).toHaveLength(1);
    source.stop();
  });

  // A platform list: its `length` is a getter on the prototype, which a page can replace as well.
  const listed = (node: Node): NodeList => {
    const holder = document.createDocumentFragment();
    holder.append(node);
    return holder.querySelectorAll('*'); // static: it stays as it is when the node moves on
  };
  const withNoLength = (run: () => void): void => {
    const own = Object.getOwnPropertyDescriptor(NodeList.prototype, 'length') as PropertyDescriptor;
    try {
      Object.defineProperty(NodeList.prototype, 'length', { ...own, get: () => 0 });
      run();
    } finally {
      Object.defineProperty(NodeList.prototype, 'length', own);
    }
  };
  const real = (target: unknown, added: NodeList, removed?: NodeList) => ({
    type: 'childList',
    target,
    addedNodes: added,
    removedNodes: removed ?? document.createDocumentFragment().childNodes,
  });

  it('hands the latch on though NodeList.prototype.length now answers 0', () => {
    const old = password();
    const next = document.createElement('input');
    const wrapper = document.createElement('div');
    wrapper.append(next);
    const gone = listed(old);
    const came = listed(wrapper);
    const { source, deliver } = watched();
    document.body.append(wrapper);
    withNoLength(() => deliver(real(document.body, came, gone)));
    expect(isSensitiveInput(next)).toBe(true);
    source.stop();
  });

  it('sees a head field and a shadow host though NodeList.prototype.length now answers 0', () => {
    const { source, posts, deliver } = watched();
    const el = password();
    const inHead = listed(el);
    document.head.append(el);
    const before = posts.length;
    withNoLength(() => deliver(real(document.head, inHead)));
    expect(posts.length).toBe(before + 1);
    el.remove();
    const host = document.createElement('div');
    attach.call(host, { mode: 'open' }).append(password());
    const added = listed(host);
    document.body.append(host);
    top = 70; // a set that differs from the head field's, so that it is posted
    withNoLength(() => deliver(real(document.body, added)));
    expect(posts.at(-1)?.map((area) => area.top)).toEqual([70]);
    source.stop();
  });
});
