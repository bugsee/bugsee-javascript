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
