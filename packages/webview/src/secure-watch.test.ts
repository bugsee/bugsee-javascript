import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSecureWatch, MAX_WATCHED } from './secure-watch';

type Rect = { top: number; left: number; right: number; bottom: number };
type Entry = { target: unknown; boundingClientRect?: Rect };

class FakeObserver {
  static made: FakeObserver[] = [];
  observed = new Set<unknown>();
  disconnected = false;
  constructor(
    readonly fire: (entries: Entry[]) => void,
    readonly options?: { root?: unknown; rootMargin?: string; threshold?: number[] },
  ) {
    FakeObserver.made.push(this);
  }
  observe(target: unknown): void {
    this.observed.add(target);
  }
  unobserve(target: unknown): void {
    this.observed.delete(target);
  }
  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }
}

const rect = (top: number, left = 10, width = 100, height = 30): Rect => ({
  top,
  left,
  right: left + width,
  bottom: top + height,
});
const element = (box: Rect) => {
  const el = { box, reads: 0, getBoundingClientRect: () => (el.reads++, el.box) };
  return el;
};
const document = { scrollingElement: { clientWidth: 400, clientHeight: 600 } };

const make = (extra: Record<string, unknown> = {}) => {
  const moved = vi.fn();
  const state = { busy: false };
  const watch = createSecureWatch({
    document,
    busy: () => state.busy,
    moved,
    intersectionObserver: FakeObserver as never,
    ...extra,
  });
  return { watch, moved, state };
};
/** The move observers: the ones shrunk onto a field. */
const own = () => FakeObserver.made.filter((o) => o.options?.rootMargin !== undefined);
const live = () => own().filter((o) => !o.disconnected);
/** The plain observer, the latest one. */
const view = () =>
  FakeObserver.made
    .filter((o) => o.options?.rootMargin === undefined)
    .filter((o) => o.options?.threshold?.length !== 2)
    .at(-1);
/** The extra observers of partly clipped fields. */
const extra = () =>
  FakeObserver.made.filter(
    (o) => o.options?.rootMargin === undefined && o.options?.threshold?.length === 2,
  );
/** A report from the plain observer, with the rect the element has now. */
const report = (...targets: Array<{ box: Rect }>) =>
  view()?.fire(targets.map((target) => ({ target, boundingClientRect: target.box })));

beforeEach(() => {
  vi.useFakeTimers();
  FakeObserver.made = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createSecureWatch (#913)', () => {
  it('creates no observer and no timer while the page has no secure field', () => {
    const { watch } = make();
    watch.sync(new Map());
    watch.sync(new Map());
    expect(FakeObserver.made).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    watch.stop();
  });

  it('watches a field for visibility at once, and shrinks a root onto its rect a tick later', () => {
    const { watch } = make();
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    expect(view()?.observed).toEqual(new Set([el]));
    expect(view()?.options?.threshold).toEqual([0, 0.5, 1]);
    expect(own()).toHaveLength(0);
    vi.advanceTimersByTime(100);
    expect(own()).toHaveLength(1);
    expect(own()[0]?.options).toEqual({
      root: document,
      rootMargin: '-20px -290px -550px -10px',
      threshold: [0, 0.5, 0.9, 0.99, 1],
    });
    expect(own()[0]?.observed).toEqual(new Set([el]));
    expect(vi.getTimerCount()).toBe(0); // one-shot: nothing runs while nothing moves
    expect(el.reads).toBe(0); // the rect is the collector's: arming reads none
  });

  it('rounds the insets outwards, past the viewport too', () => {
    const { watch } = make();
    const el = element({ top: -5.5, left: 450.5, right: 500, bottom: 700.5 });
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    expect(own()[0]?.options?.rootMargin).toBe('6px 100px 101px -450px');
  });

  it('rebuilds a move observer at most once a tick, only for a rect that changed', () => {
    const { watch } = make();
    const a = element(rect(20));
    const b = element(rect(80));
    watch.sync(
      new Map([
        [a, a.box],
        [b, b.box],
      ]),
    );
    vi.advanceTimersByTime(100);
    for (let top = 21; top <= 25; top += 1) {
      watch.sync(
        new Map([
          [a, rect(top)],
          [b, rect(80)],
        ]),
      );
    }
    expect(own()).toHaveLength(2);
    vi.advanceTimersByTime(100);
    expect(own()).toHaveLength(3);
    expect(own()[0]?.disconnected).toBe(true);
    expect(live()).toHaveLength(2);
    expect(own()[2]?.options?.rootMargin).toBe('-25px -290px -545px -10px');
    watch.sync(
      new Map([
        [a, rect(25)],
        [b, rect(80)],
      ]),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('has one arm pending however many syncs come before it', () => {
    const { watch } = make();
    const el = element(rect(20));
    for (const top of [20, 30, 40]) {
      watch.sync(new Map([[el, rect(top)]]));
    }
    expect(vi.getTimerCount()).toBe(1);
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads nothing of the page while it has no secure field', () => {
    let reads = 0;
    const { watch } = make({
      document: {
        get scrollingElement() {
          reads += 1;
          return { clientWidth: 400, clientHeight: 600 };
        },
      },
    });
    watch.sync(new Map());
    expect(reads).toBe(0);
  });

  it.each([
    ['top', rect(21)],
    ['left', rect(20, 11)],
    ['width', rect(20, 10, 101)],
    ['height', rect(20, 10, 100, 31)],
  ])('reports a change of %s, from the entry without a layout read', (_name, now) => {
    const { watch, moved } = make();
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    own()[0]?.fire([{ target: el, boundingClientRect: rect(20) }]);
    expect(moved).not.toHaveBeenCalled();
    own()[0]?.fire([{ target: el, boundingClientRect: now }]);
    expect(moved).toHaveBeenCalledTimes(1);
    expect(el.reads).toBe(0);
  });

  it('reports once for a batch', () => {
    const { watch, moved } = make();
    const a = element(rect(20));
    const b = element(rect(80));
    watch.sync(
      new Map([
        [a, a.box],
        [b, b.box],
      ]),
    );
    a.box = rect(200);
    b.box = rect(300);
    report(a, b);
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('does nothing, not even a read, while a recompute is already pending', () => {
    const { watch, moved, state } = make();
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    el.box = rect(200);
    state.busy = true;
    report(el);
    expect(moved).not.toHaveBeenCalled();
    expect(el.reads).toBe(0);
  });

  it('gives a field with no box no move observer, and keeps watching it for a reveal', () => {
    const { watch, moved } = make();
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    for (const gone of [rect(0, 0, 0, 30), rect(0, 0, 100, 0)]) {
      el.box = gone;
      watch.sync(new Map([[el, gone]]));
      vi.advanceTimersByTime(100);
      expect(live().filter((o) => o.options?.root)).toHaveLength(0);
    }
    expect(view()?.observed).toEqual(new Set([el]));
    el.box = rect(20);
    report(el);
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('lets go of a field that left: nothing keeps observing it', () => {
    const { watch, moved } = make();
    const a = element(rect(20));
    const b = element(rect(80));
    watch.sync(
      new Map([
        [a, a.box],
        [b, b.box],
      ]),
    );
    vi.advanceTimersByTime(100);
    watch.sync(new Map([[b, b.box]]));
    expect(own()[0]?.disconnected).toBe(true);
    expect(view()?.observed).toEqual(new Set([b]));
    report(a); // a late entry for it is nothing
    expect(moved).not.toHaveBeenCalled();
  });

  it(`watches the first ${MAX_WATCHED} fields only, and takes the next when one leaves`, () => {
    const { watch } = make();
    const all = Array.from({ length: MAX_WATCHED + 2 }, (_, i) => element(rect(i * 40)));
    watch.sync(new Map(all.map((el) => [el, el.box])));
    vi.advanceTimersByTime(100);
    expect(live()).toHaveLength(MAX_WATCHED);
    expect(view()?.observed.size).toBe(MAX_WATCHED);
    expect(view()?.observed.has(all[MAX_WATCHED])).toBe(false);
    const rest = all.slice(1);
    watch.sync(new Map(rest.map((el) => [el, el.box])));
    vi.advanceTimersByTime(100);
    expect(view()?.observed.size).toBe(MAX_WATCHED);
    expect(view()?.observed.has(all[MAX_WATCHED])).toBe(true);
  });

  it('stop() disconnects everything and drops the pending arm; a later sync starts again', () => {
    const { watch } = make();
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    watch.sync(new Map([[el, rect(30)]]));
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(FakeObserver.made.every((o) => o.disconnected || o.observed.size === 0)).toBe(true);
    FakeObserver.made = [];
    watch.sync(new Map([[el, rect(30)]]));
    expect(view()?.observed).toEqual(new Set([el]));
    watch.stop();
  });

  const broken = [
    ['missing', undefined],
    [
      'throwing',
      () => {
        throw new Error('page');
      },
    ],
  ] as const;

  it.each(
    broken,
  )('stop() lets go of everything with clearTimeout %s, and does not throw', (_n, value) => {
    const { watch } = make();
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    watch.sync(new Map([[el, rect(30)]])); // an arm is pending
    const held = globalThis.clearTimeout;
    vi.stubGlobal('clearTimeout', value);
    expect(() => watch.stop()).not.toThrow();
    vi.stubGlobal('clearTimeout', held);
    expect(FakeObserver.made.every((o) => o.observed.size === 0)).toBe(true);
    vi.advanceTimersByTime(100); // the arm that could not be cleared finds nothing to watch
    expect(own()).toHaveLength(1);
  });

  it.each(broken)('with setTimeout %s, still watches visibility and never throws', (_n, value) => {
    const { watch, moved } = make();
    const el = element(rect(20));
    const held = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', value);
    expect(() => watch.sync(new Map([[el, el.box]]))).not.toThrow();
    vi.stubGlobal('setTimeout', held);
    el.box = rect(90);
    report(el);
    expect(moved).toHaveBeenCalledTimes(1);
    expect(() => watch.stop()).not.toThrow();
  });

  it('gives the places to the fields with a box first, so hidden ones ahead cannot take them all', () => {
    const { watch } = make();
    const hidden = Array.from({ length: MAX_WATCHED }, () => element(rect(0, 0, 0, 0)));
    const shown = element(rect(20));
    watch.sync(new Map([...hidden, shown].map((el) => [el, el.box])));
    vi.advanceTimersByTime(100);
    expect(view()?.observed.has(shown)).toBe(true);
    expect(view()?.observed.size).toBe(MAX_WATCHED);
    expect(view()?.observed.has(hidden.at(-1))).toBe(false); // the rest of the places, in order
    expect(live()).toHaveLength(1);
    watch.stop();
  });

  it('does nothing without an IntersectionObserver', () => {
    const { watch } = make({ intersectionObserver: null });
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    expect(FakeObserver.made).toHaveLength(0);
    watch.stop();
  });

  it('keeps the plain observer where a document is no root, and never throws', () => {
    class NoRoot extends FakeObserver {
      constructor(fire: (e: Entry[]) => void, options?: { root?: unknown }) {
        if (options?.root !== undefined) throw new TypeError('root must be an Element');
        super(fire, options as never);
      }
    }
    const { watch, moved } = make({ intersectionObserver: NoRoot });
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    el.box = rect(90);
    report(el);
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('never throws from a constructor, a callback or a disconnect the page broke', () => {
    class Broken extends FakeObserver {
      override observe(): void {
        throw new Error('broken');
      }
    }
    const broken = make({ intersectionObserver: Broken });
    const el = element(rect(20));
    expect(() => broken.watch.sync(new Map([[el, el.box]]))).not.toThrow();
    const { watch, moved } = make();
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    moved.mockImplementation(() => {
      throw new Error('downstream');
    });
    expect(() => view()?.fire([null as never])).not.toThrow();
    expect(() =>
      own()
        .at(-1)
        ?.fire([{ target: el, boundingClientRect: rect(99) }]),
    ).not.toThrow();
    for (const o of FakeObserver.made) {
      o.disconnect = () => {
        throw new Error('broken');
      };
    }
    expect(() => watch.stop()).not.toThrow();
  });

  it('uses the observers of the realm as they were when the module was loaded', async () => {
    vi.resetModules();
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const fresh = await import('./secure-watch');
    const planted = vi.fn();
    vi.stubGlobal('IntersectionObserver', planted);
    const el = element(rect(20));
    const watch = fresh.createSecureWatch({ document, busy: () => false, moved: () => {} });
    watch.sync(new Map([[el, el.box]]));
    expect(view()?.observed).toEqual(new Set([el]));
    expect(planted).not.toHaveBeenCalled();
    watch.stop();
    vi.unstubAllGlobals();
  });
});

describe('a signal waits one frame, so that a collection already on its way wins (#913)', () => {
  const framed = () => {
    const frames: Array<() => void> = [];
    const made = make({ requestAnimationFrame: (run: () => void) => void frames.push(run) });
    const el = element(rect(20));
    made.watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    const signal = () =>
      own()
        .at(-1)
        ?.fire([{ target: el, boundingClientRect: rect(200) }]);
    return { ...made, el, frames, signal };
  };

  it('acts on the next frame, once for many signals, and leaves no timer', () => {
    const { moved, frames, signal } = framed();
    signal();
    signal();
    expect(moved).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    frames[0]?.();
    expect(moved).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    signal();
    frames[1]?.();
    expect(moved).toHaveBeenCalledTimes(2);
  });

  it('adds nothing when the fields were collected meanwhile', () => {
    const { watch, moved, el, frames, signal } = framed();
    signal();
    watch.sync(new Map([[el, rect(200)]]));
    frames[0]?.();
    expect(moved).not.toHaveBeenCalled();
  });

  it('adds nothing when a sample became pending meanwhile', () => {
    const { moved, state, frames, signal } = framed();
    signal();
    state.busy = true;
    frames[0]?.();
    expect(moved).not.toHaveBeenCalled();
  });

  it('acts through a timer when the frame never comes, and not twice if it comes late', () => {
    const { moved, frames, signal } = framed();
    signal();
    vi.advanceTimersByTime(100);
    expect(moved).toHaveBeenCalledTimes(1);
    frames[0]?.();
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('stop() drops a waiting signal and its timer', () => {
    const { watch, moved, frames, signal } = framed();
    signal();
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
    frames[0]?.();
    expect(moved).not.toHaveBeenCalled();
  });

  // #937: a request left pending keeps an off-screen frame rendering in WebKit
  const counted = () => {
    const pending = new Map<number, () => void>();
    let next = 0;
    const made = make({
      requestAnimationFrame: (run: () => void) => {
        next += 1;
        pending.set(next, run);
        return next;
      },
      cancelAnimationFrame: (handle: unknown) => void pending.delete(handle as number),
    });
    const el = element(rect(20));
    made.watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    const signal = () =>
      own()
        .at(-1)
        ?.fire([{ target: el, boundingClientRect: rect(200) }]);
    return { ...made, pending, signal };
  };

  it('leaves no frame requested when the timer wins', () => {
    const { moved, pending, signal } = counted();
    signal();
    expect(pending.size).toBe(1);
    vi.advanceTimersByTime(100);
    expect(moved).toHaveBeenCalledTimes(1);
    expect(pending.size).toBe(0);
  });

  it('leaves no frame requested after stop()', () => {
    const { watch, pending, signal } = counted();
    signal();
    watch.stop();
    expect(pending.size).toBe(0);
  });

  it('cancels nothing once the frame has come', () => {
    const cancel = vi.fn();
    const frames: Array<() => void> = [];
    const { watch, moved } = make({
      requestAnimationFrame: (run: () => void) => frames.push(run),
      cancelAnimationFrame: cancel,
    });
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    own()
      .at(-1)
      ?.fire([{ target: el, boundingClientRect: rect(200) }]);
    frames[0]?.();
    watch.stop();
    expect(moved).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('a cancel that throws costs nothing', () => {
    const { watch, moved } = make({
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {
        throw new Error('page');
      },
    });
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    own()
      .at(-1)
      ?.fire([{ target: el, boundingClientRect: rect(200) }]);
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('cancels with the callback of the realm as it was when the module was loaded', async () => {
    vi.resetModules();
    const cancelled: unknown[] = [];
    vi.stubGlobal('requestAnimationFrame', () => 7);
    vi.stubGlobal('cancelAnimationFrame', (handle: unknown) => void cancelled.push(handle));
    const fresh = await import('./secure-watch');
    const planted = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', planted);
    const el = element(rect(20));
    const watch = fresh.createSecureWatch({
      document,
      busy: () => false,
      moved: () => {},
      intersectionObserver: FakeObserver as never,
    });
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    own()
      .at(-1)
      ?.fire([{ target: el, boundingClientRect: rect(200) }]);
    vi.advanceTimersByTime(100);
    expect(cancelled).toEqual([7]);
    expect(planted).not.toHaveBeenCalled();
    watch.stop();
    vi.unstubAllGlobals();
  });

  const unusable = [
    ['missing', null],
    [
      'throwing',
      () => {
        throw new Error('page');
      },
    ],
  ] as const;
  it.each(unusable)('acts at once with requestAnimationFrame %s', (_n, value) => {
    const { watch, moved } = make({ requestAnimationFrame: value });
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    el.box = rect(200);
    report(el);
    expect(moved).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('acts at once with setTimeout gone too', () => {
    const { watch, moved } = make({ requestAnimationFrame: () => {} });
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    const held = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', undefined);
    el.box = rect(200);
    report(el);
    vi.stubGlobal('setTimeout', held);
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('uses the frame callback of the realm as it was when the module was loaded', async () => {
    vi.resetModules();
    const frames: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => void frames.push(run));
    const fresh = await import('./secure-watch');
    const planted = vi.fn();
    vi.stubGlobal('requestAnimationFrame', planted);
    const el = element(rect(20));
    const moved = vi.fn();
    const watch = fresh.createSecureWatch({
      document,
      busy: () => false,
      moved,
      intersectionObserver: FakeObserver as never,
    });
    watch.sync(new Map([[el, el.box]]));
    el.box = rect(200);
    report(el);
    frames[0]?.();
    expect(moved).toHaveBeenCalledTimes(1);
    expect(planted).not.toHaveBeenCalled();
    watch.stop();
    vi.unstubAllGlobals();
  });
});

describe('what the observers report about the root and the field (#913)', () => {
  const armed = () => {
    const made = make();
    const el = element(rect(20));
    made.watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    const entry = (extra: Record<string, unknown>) => [
      { target: el, boundingClientRect: el.box, ...extra } as never,
    ];
    const root = (width: number, height: number, left = 0, top = 0) => {
      view()?.fire(entry({ rootBounds: { top, left, right: left + width, bottom: top + height } }));
      vi.advanceTimersByTime(100);
    };
    const share = (intersectionRatio: number) => {
      own().at(-1)?.fire(entry({ intersectionRatio }));
      vi.advanceTimersByTime(100);
    };
    return { ...made, el, root, share, entry };
  };

  it('roots the plain observer at the document, to learn the size of its root', () => {
    armed();
    expect(view()?.options).toEqual({ root: document, threshold: [0, 0.5, 1] });
  });

  it('leaves alone observers built for the size the root has, or when nothing says it', () => {
    const { root, entry } = armed();
    root(400, 600);
    root(400.5, 600.5);
    root(0, 600);
    root(400, 0);
    view()?.fire(entry({ rootBounds: null }));
    view()?.fire(entry({}));
    vi.advanceTimersByTime(100);
    expect(own()).toHaveLength(1);
  });

  it.each([
    ['wider', 600, 600, '-20px -490px -550px -10px'],
    ['taller', 400, 900, '-20px -290px -850px -10px'],
  ])('rebuilds for a root %s than the client size, once', (_n, width, height, margin) => {
    const { root } = armed();
    root(width, height);
    expect(own()).toHaveLength(2);
    expect(own()[1]?.options?.rootMargin).toBe(margin);
    expect(own()[0]?.disconnected).toBe(true);
    root(width, height);
    expect(own()).toHaveLength(2);
  });

  it('takes the size of the root, wherever it starts', () => {
    const { root } = armed();
    root(600, 900, -5, -7);
    expect(own().at(-1)?.options?.rootMargin).toBe('-20px -490px -850px -10px');
  });

  it('gives a clipped field its visible share as a threshold, shrunk and not', () => {
    const { share, el, moved, entry } = armed();
    share(1);
    share(0);
    expect(own()).toHaveLength(1);
    expect(extra()).toHaveLength(0);
    share(0.4);
    expect(own()).toHaveLength(2);
    expect(own()[1]?.options?.threshold).toEqual([0, 0.4, 0.4 + 0.01, 1]);
    // the second one sees the field slide further into view, which the shrunk root cannot
    expect(extra()).toHaveLength(1);
    expect(extra()[0]?.options).toEqual({ root: document, threshold: [0.4, 0.4 + 0.01] });
    expect(extra()[0]?.observed).toEqual(new Set([el]));
    el.box = rect(10);
    extra()[0]?.fire(entry({}));
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('follows a share that changes under a field that did not move, at most 4 times a rect', () => {
    const { share } = armed();
    share(0.4);
    share(0.4005); // the same share
    expect(own()).toHaveLength(2);
    share(0.7);
    expect(own()).toHaveLength(3);
    expect(own()[2]?.options?.threshold).toEqual([0, 0.7, 0.7 + 0.01, 1]);
    expect(extra()[0]?.disconnected).toBe(true);
    for (const ratio of [0.4, 0.7, 0.4, 0.7, 0.4]) {
      share(ratio);
    }
    expect(own()).toHaveLength(5); // the first and four corrections
  });

  it('counts the corrections afresh for a new rect', () => {
    const { share, watch, el } = armed();
    for (const ratio of [0.4, 0.7, 0.4, 0.7, 0.4]) {
      share(ratio);
    }
    el.box = rect(30);
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    const before = own().length;
    share(0.4);
    expect(own()).toHaveLength(before + 1);
  });

  // The two report shares that differ by rounding on a transformed field; tuning from both would rebuild back and forth.
  it('takes the share from the shrunk observer only', () => {
    const { share, entry } = armed();
    share(0.4);
    extra()[0]?.fire(entry({ intersectionRatio: 0.6 }));
    vi.advanceTimersByTime(100);
    expect(own()).toHaveLength(2);
  });

  it('takes a field visible but for a rounding as not clipped', () => {
    const { share } = armed();
    share(0.99);
    share(0.9991);
    expect(own()).toHaveLength(1);
    share(0.98);
    expect(own()).toHaveLength(2);
  });

  it('takes a difference under a pixel between a report and the collected rect as no move', () => {
    const { el, moved, entry } = armed();
    const report = (now: Rect) => own()[0]?.fire(entry({ boundingClientRect: now }));
    for (const near of [rect(20.9), rect(19.1), rect(20, 10.9), rect(20, 10, 100.9, 30.9)]) {
      report(near);
    }
    expect(moved).not.toHaveBeenCalled();
    report(rect(21));
    expect(moved).toHaveBeenCalledTimes(1);
    expect(el.reads).toBe(0);
  });

  it.each(['leaves', 'stops'])('disconnects the extra observer when the field %s', (how) => {
    const { share, watch } = armed();
    share(0.4);
    if (how === 'stops') {
      watch.stop();
    } else {
      watch.sync(new Map());
    }
    expect(extra()[0]?.disconnected).toBe(true);
  });

  it('reads the newest record of a delivery', () => {
    const { entry } = armed();
    const size = (width: number, height: number) =>
      entry({ rootBounds: { top: 0, left: 0, right: width, bottom: height } })[0];
    view()?.fire([size(400, 600), size(600, 900)] as never);
    vi.advanceTimersByTime(100);
    expect(own().at(-1)?.options?.rootMargin).toBe('-20px -490px -850px -10px');
    own()
      .at(-1)
      ?.fire([entry({ intersectionRatio: 0.4 })[0], entry({ intersectionRatio: 1 })[0]] as never);
    vi.advanceTimersByTime(100);
    expect(extra()).toHaveLength(0);
  });

  it('still sees a move when the root size cannot be read', () => {
    const { el, moved, entry } = armed();
    el.box = rect(200);
    const unreadable = entry({})[0] as unknown as object;
    Object.defineProperty(unreadable, 'rootBounds', {
      get: () => {
        throw new Error('page');
      },
    });
    view()?.fire([unreadable as never]);
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('arms again after a stop() that came with an arm pending', () => {
    const { watch, el } = armed();
    watch.sync(new Map([[el, rect(30)]]));
    watch.stop();
    FakeObserver.made = [];
    watch.sync(new Map([[el, rect(30)]]));
    vi.advanceTimersByTime(100);
    expect(own()).toHaveLength(1);
  });

  it('keeps the plain observer, without a root, where the engine takes no document as one', () => {
    class NoRoot extends FakeObserver {
      constructor(fire: (e: Entry[]) => void, options?: { root?: unknown }) {
        if (options?.root !== undefined) throw new TypeError('root must be an Element');
        super(fire, options as never);
      }
    }
    const { watch, moved } = make({ intersectionObserver: NoRoot });
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    expect(view()?.observed).toEqual(new Set([el]));
    view()?.fire([{ target: el, boundingClientRect: rect(99) }]);
    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('starts again for a new rect, and for a new root size', () => {
    const { watch, el, share, root } = armed();
    share(0.4);
    el.box = rect(30);
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    expect(own().at(-1)?.options?.threshold).toEqual([0, 0.5, 0.9, 0.99, 1]);
    share(0.4);
    expect(own().at(-1)?.options?.threshold).toEqual([0, 0.4, 0.4 + 0.01, 1]);
    root(600, 900);
    expect(own().at(-1)?.options?.threshold).toEqual([0, 0.5, 0.9, 0.99, 1]);
  });

  it('ignores an observer already due for a rebuild', () => {
    const { watch, el, share } = armed();
    watch.sync(new Map([[el, rect(30)]]));
    share(0.4);
    expect(own().at(-1)?.options?.threshold).toEqual([0, 0.5, 0.9, 0.99, 1]);
  });
});

describe('a change of viewport size (#913)', () => {
  const page = () => {
    const size = { clientWidth: 400, clientHeight: 600 };
    const made = make({ document: { scrollingElement: size } });
    const el = element(rect(20));
    const sync = () => {
      made.watch.sync(new Map([[el, el.box]]));
      vi.advanceTimersByTime(100);
    };
    sync();
    return { size, sync, el };
  };

  it.each([
    ['clientWidth', 500, '-20px -390px -550px -10px'],
    ['clientHeight', 300, '-20px -290px -250px -10px'],
  ] as const)('rebuilds a field that did not move when the %s changes', (key, value, margin) => {
    const { size, sync } = page();
    size[key] = value;
    sync();
    expect(own().at(-1)?.options?.rootMargin).toBe(margin);
    expect(live()).toHaveLength(1);
  });

  it.each([
    'innerWidth',
    'innerHeight',
  ])('rebuilds it when %s changes, and not otherwise', (key) => {
    const { sync, el } = page();
    const first = view();
    sync();
    expect(own()).toHaveLength(1);
    expect(view()).toBe(first);
    vi.stubGlobal(key, 1234);
    sync();
    vi.unstubAllGlobals();
    expect(own()).toHaveLength(2);
    // the root is measured again: a new plain observer, which reports at once
    expect(first?.disconnected).toBe(true);
    expect(view()).not.toBe(first);
    expect(view()?.observed).toEqual(new Set([el]));
  });

  it.each([
    ['the scrolling element before the document element', { clientWidth: 400, clientHeight: 600 }],
    ['the document element where there is no scrolling element', null],
  ])('takes the size of %s', (_n, scrollingElement) => {
    const other = { clientWidth: 400, clientHeight: 600 };
    const { watch } = make({
      document: {
        scrollingElement,
        documentElement: scrollingElement ? { clientWidth: 1, clientHeight: 1 } : other,
      },
    });
    watch.sync(new Map([[element(rect(20)), rect(20)]]));
    vi.advanceTimersByTime(100);
    expect(own()[0]?.options?.rootMargin).toBe('-20px -290px -550px -10px');
  });
});

describe('a page that broke Map iteration (#913)', () => {
  it('gets nothing thrown from an arm or from stop(), and the shared observers are let go', () => {
    const { watch } = make();
    const el = element(rect(20));
    watch.sync(new Map([[el, el.box]]));
    const held = Map.prototype[Symbol.iterator];
    const keys = Map.prototype.keys;
    const broken = (): never => {
      throw new Error('page');
    };
    try {
      Map.prototype[Symbol.iterator] = broken;
      Map.prototype.keys = broken;
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(() => watch.stop()).not.toThrow();
    } finally {
      Map.prototype[Symbol.iterator] = held;
      Map.prototype.keys = keys;
    }
    expect(view()?.disconnected).toBe(true);
  });
});

// #953: the observers delay a field's mask while its document scrolls, and every scroll event collects anyway.
describe('sync() answers whether anything moved', () => {
  it('for a new element and a changed rect, not for the same one', () => {
    const { watch } = make();
    const el = element(rect(20));
    expect(watch.sync(new Map([[el, el.box]]))).toBe(true);
    expect(watch.sync(new Map([[el, el.box]]))).toBe(false);
    el.box = rect(40);
    expect(watch.sync(new Map([[el, el.box]]))).toBe(true);
    expect(watch.sync(new Map())).toBe(false);
    expect(watch.sync(new Map())).toBe(false);
    watch.stop();
  });
});

describe('hold(): a scroll of the document itself', () => {
  const setup = (extra: Record<string, unknown> = {}) => {
    const settled = vi.fn();
    const all = make({ settled, ...extra });
    const el = element(rect(20));
    all.watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    return { ...all, settled, el };
  };
  const connected = () => FakeObserver.made.filter((o) => !o.disconnected && o.observed.size > 0);

  it('disconnects every observer at the first call, both kinds', () => {
    const { watch } = setup();
    expect(connected()).toHaveLength(2);
    watch.hold();
    expect(connected()).toHaveLength(0);
    watch.stop();
  });

  it('arms nothing for the collections made while it holds, whatever they moved', () => {
    const { watch, el } = setup();
    watch.hold();
    const made = FakeObserver.made.length;
    for (const top of [40, 60, 80]) {
      el.box = rect(top);
      watch.sync(new Map([[el, el.box]]));
      vi.advanceTimersByTime(20);
      watch.hold();
    }
    expect(FakeObserver.made).toHaveLength(made);
    expect(connected()).toHaveLength(0);
    watch.stop();
  });

  it('arms nothing from an arm that was already pending', () => {
    const { watch, el } = setup();
    el.box = rect(60);
    watch.sync(new Map([[el, el.box]])); // schedules an arm, due in 100 ms
    vi.advanceTimersByTime(50);
    watch.hold();
    const made = FakeObserver.made.length;
    vi.advanceTimersByTime(60); // the arm is due, the hold is not over
    expect(FakeObserver.made).toHaveLength(made);
    watch.stop();
  });

  it('ends 100 ms after the LAST call: one fresh collection, then both kinds armed at once', () => {
    const { watch, settled, el } = setup();
    watch.hold();
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(99);
      watch.hold();
    }
    vi.advanceTimersByTime(99);
    expect(settled).not.toHaveBeenCalled();
    expect(connected()).toHaveLength(0);
    settled.mockImplementation(() => {
      expect(connected()).toHaveLength(0); // the collection comes first
      el.box = rect(200);
      watch.sync(new Map([[el, el.box]]));
    });
    vi.advanceTimersByTime(1);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(connected()).toHaveLength(2);
    expect(live()[0]?.options?.rootMargin).toBe('-200px -290px -370px -10px'); // on the rect just collected
    expect(vi.getTimerCount()).toBe(0); // nothing runs on
  });

  it('re-arms a field that did not move, and reports its next move', () => {
    const { watch, moved, el } = setup();
    watch.hold();
    vi.advanceTimersByTime(100);
    expect(connected()).toHaveLength(2);
    el.box = rect(300);
    report(el);
    vi.advanceTimersByTime(100);
    expect(moved).toHaveBeenCalledTimes(1);
    watch.stop();
  });

  it('re-arms though the fresh collection throws', () => {
    const { watch, settled } = setup();
    settled.mockImplementation(() => {
      throw new Error('page');
    });
    watch.hold();
    vi.advanceTimersByTime(100);
    expect(connected()).toHaveLength(2);
    watch.stop();
  });

  it('cancels a frame it had asked for, and drops the signal that waited on it', () => {
    let next = 0;
    const cancelled: unknown[] = [];
    const { watch, moved, el } = setup({
      requestAnimationFrame: () => (next += 1),
      cancelAnimationFrame: (handle: unknown) => void cancelled.push(handle),
    });
    el.box = rect(300);
    report(el);
    expect(next).toBe(1);
    watch.hold();
    expect(cancelled).toEqual([1]);
    vi.advanceTimersByTime(500);
    expect(moved).not.toHaveBeenCalled();
    watch.stop();
  });

  it('watches again at the next collection after a page cleared its timer', () => {
    const { watch, el } = setup();
    vi.spyOn(globalThis, 'setTimeout').mockReturnValueOnce(0 as never); // a timer that never fires
    watch.hold();
    vi.restoreAllMocks();
    vi.advanceTimersByTime(199);
    watch.sync(new Map([[el, el.box]]));
    expect(connected()).toHaveLength(0); // still within the hold
    vi.advanceTimersByTime(1);
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    expect(connected()).toHaveLength(2);
    watch.stop();
  });

  it('arms again after a page cleared the hold timer and a pending arm with it', () => {
    const { watch, el } = setup();
    watch.sync(new Map([[el, { ...el.box, top: el.box.top + 30 }]])); // moved: an arm is pending
    vi.spyOn(globalThis, 'setTimeout').mockReturnValueOnce(0 as never);
    watch.hold();
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.advanceTimersByTime(400); // (clearAllTimers also rewinds the fake clock)
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(300);
    expect(connected()).toHaveLength(2);
    watch.stop();
  });

  /** The clock past a hold's deadline with its timer still queued, as under a blocked page. */
  const overdue = () => vi.setSystemTime(Date.now() + 250);
  const scrollOn = (watch: { hold(): void }) => {
    for (let i = 0; i < 20; i++) {
      watch.hold();
      vi.advanceTimersByTime(20);
      expect(connected()).toHaveLength(0);
    }
  };

  it('a hold that was overdue at a collection leaves no timer to cut the next one short', () => {
    const { watch, settled, el } = setup();
    watch.hold();
    overdue();
    watch.sync(new Map([[el, el.box]]));
    expect(connected().length).toBeGreaterThan(0); // the deadline re-armed
    scrollOn(watch);
    expect(settled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(80);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    watch.stop();
  });

  it.each([
    ['does nothing', () => {}],
    [
      'throws',
      () => {
        throw new Error('page');
      },
    ],
  ])("no earlier timer ends a later hold where the page's clearTimeout %s", (_name, broken) => {
    const { watch, settled, el } = setup();
    watch.hold();
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(broken);
    overdue();
    watch.sync(new Map([[el, el.box]]));
    expect(connected().length).toBeGreaterThan(0);
    scrollOn(watch);
    expect(settled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(80);
    expect(settled).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    watch.stop();
  });

  it('leaves no timer after stop(), a hold overdue at a collection included', () => {
    const { watch, el } = setup();
    watch.hold();
    overdue();
    watch.sync(new Map([[el, el.box]]));
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never throws, whatever a page made of Map.prototype.size', () => {
    const { watch } = setup();
    const size = Object.getOwnPropertyDescriptor(Map.prototype, 'size') as PropertyDescriptor;
    Object.defineProperty(Map.prototype, 'size', {
      configurable: true,
      get: () => {
        throw new Error('page');
      },
    });
    try {
      expect(() => watch.hold()).not.toThrow();
    } finally {
      Object.defineProperty(Map.prototype, 'size', size);
    }
    watch.stop();
  });

  it('is nothing with no field: no timer, no collection', () => {
    const settled = vi.fn();
    const { watch } = make({ settled });
    watch.hold();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(500);
    expect(settled).not.toHaveBeenCalled();
  });

  it('is nothing without an IntersectionObserver', () => {
    const settled = vi.fn();
    const { watch } = make({ settled, intersectionObserver: null });
    watch.sync(new Map([[element(rect(20)), rect(20)]]));
    watch.hold();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() ends it: no timer, no collection, and the next launch of it watches', () => {
    const { watch, settled, el } = setup();
    watch.hold();
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(500);
    expect(settled).not.toHaveBeenCalled();
    watch.sync(new Map([[el, el.box]]));
    vi.advanceTimersByTime(100);
    expect(connected()).toHaveLength(2);
    watch.stop();
  });

  it('a timer the page would not let be cleared does nothing after stop()', () => {
    const { watch, settled } = setup();
    watch.hold();
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});
    watch.stop();
    vi.advanceTimersByTime(500);
    expect(settled).not.toHaveBeenCalled();
    expect(connected()).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it.each([
    'throwing',
    'missing',
  ])('keeps watching where setTimeout is %s: no hold without an end', (how) => {
    const { watch } = setup();
    vi.stubGlobal(
      'setTimeout',
      how === 'missing'
        ? undefined
        : () => {
            throw new Error('page');
          },
    );
    expect(() => watch.hold()).not.toThrow();
    expect(connected()).toHaveLength(2);
    vi.unstubAllGlobals();
    watch.stop();
  });
});
