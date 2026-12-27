import { describe, expect, it, vi } from 'vitest';
import { resetUiTracker, type UiEnv, UiTracker, uiTrackerFor } from './ui-tracker';

function mkTarget() {
  const listeners = new Map<string, Set<(e?: unknown) => void>>();
  const added = new Map<string, unknown>();
  const removedWith = new Map<string, unknown>();
  const set = (t: string) => {
    let s = listeners.get(t);
    if (s === undefined) {
      s = new Set();
      listeners.set(t, s);
    }
    return s;
  };
  return {
    addEventListener: (t: string, l: (e?: unknown) => void, options?: unknown) => {
      set(t).add(l);
      added.set(t, options);
    },
    options: (t: string) => added.get(t),
    removedOptions: (t: string) => removedWith.get(t),
    removeEventListener: (t: string, l: (e?: unknown) => void, options?: unknown) => {
      removedWith.set(t, options);
      listeners.get(t)?.delete(l);
    },
    fire: (t: string, e?: unknown) =>
      void [...(listeners.get(t) ?? [])].forEach((l) => {
        const plain =
          typeof e === 'object' && e !== null && Object.getPrototypeOf(e) === Object.prototype;
        l(plain ? { type: t, ...(e as object) } : e);
      }),
    count: (t: string) => listeners.get(t)?.size ?? 0,
    total: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

function mkWorld(init: { visible?: boolean } = {}) {
  const win = Object.assign(mkTarget(), { devicePixelRatio: 2, innerWidth: 800, innerHeight: 600 });
  const orientation = Object.assign(mkTarget(), { type: 'portrait-primary', angle: 0 });
  const screen = Object.assign(mkTarget(), { width: 1000, height: 2000, orientation });
  const doc = Object.assign(mkTarget(), {
    visibilityState: init.visible === false ? 'hidden' : 'visible',
  });
  const queries = new Map<string, ReturnType<typeof mkMql>>();
  const mkMql = () => Object.assign(mkTarget(), { matches: false });
  const matchMedia = vi.fn((q: string) => {
    let m = queries.get(q);
    if (m === undefined) {
      m = mkMql();
      queries.set(q, m);
    }
    return m;
  });
  let t = 0;
  const frames: Array<() => void> = [];
  const intervals: Array<() => void> = [];
  const cleared: unknown[] = [];
  const env = {
    window: win,
    screen,
    document: doc,
    matchMedia: matchMedia as unknown as NonNullable<UiEnv['matchMedia']>,
    requestAnimationFrame: vi.fn((cb: (t: number) => void) => frames.push(() => cb(0))),
    cancelAnimationFrame: vi.fn(),
    now: () => t,
    scheduler: {
      setInterval: vi.fn((cb: () => void) => intervals.push(cb)),
      clearInterval: vi.fn((h: unknown) => void cleared.push(h)),
    },
  } satisfies UiEnv;
  return {
    env,
    win,
    screen,
    orientation,
    doc,
    queries,
    advance: (ms: number) => {
      t += ms;
    },
    frame: () =>
      void frames.splice(0).forEach((f) => {
        f();
      }),
    pendingFrames: () => frames.length,
    time: () => t,
    tick: () =>
      void intervals.forEach((f) => {
        f();
      }),
    cleared,
  };
}

type World = ReturnType<typeof mkWorld>;

/** `ms` of a free main thread: a frame every `period` ms (50 fps by default), the 500 ms tick after it. */
function run(w: World, ms: number, period = 20, phase = 0) {
  for (let i = 0; i < ms; i++) {
    w.advance(1);
    if (w.time() % period === phase) w.frame();
    if (w.time() % 500 === 0) w.tick();
  }
}

/** `count` frames, one every `ms`, with no tick. */
function frames(w: World, count: number, ms = 20) {
  for (let i = 0; i < count; i++) {
    w.advance(ms);
    w.frame();
  }
}

function watch(w: World, env: UiEnv = w.env) {
  const t = new UiTracker(env);
  const got: number[] = [];
  const off = t.on('frameRate', (f) => got.push(f));
  return { t, got, off };
}

/** The media query list the tracker asked `matchMedia` for (a missing one is a test failure, not an undefined). */
function q(w: ReturnType<typeof mkWorld>, query: string) {
  const list = w.queries.get(query);
  if (list === undefined) throw new Error(`no query ${query}`);
  return list;
}

describe('UiTracker orientation', () => {
  it('reads live, emits on screen.orientation change and orientationchange, deduped', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    expect(t.current('orientation')).toEqual({ type: 'portrait-primary', angle: 0 });
    const got: unknown[] = [];
    const off = t.on('orientation', (s) => got.push(s));
    expect(w.orientation.count('change')).toBe(1);
    expect(w.win.count('orientationchange')).toBe(1);
    w.orientation.type = 'landscape-primary';
    w.orientation.angle = 90;
    w.orientation.fire('change');
    w.win.fire('orientationchange'); // double delivery collapses
    expect(got).toEqual([{ type: 'landscape-primary', angle: 90 }]);
    off();
    expect(w.orientation.total() + w.win.total()).toBe(0);
  });

  it('omits invalid fields; emits a bare {} only when nothing is readable', () => {
    const w = mkWorld();
    const t = new UiTracker({
      ...w.env,
      screen: { orientation: { type: 3, angle: Number.NaN } } as never,
    });
    expect(t.current('orientation')).toBeUndefined();
    const got: unknown[] = [];
    t.on('orientation', (s) => got.push(s));
    w.win.fire('orientationchange');
    w.win.fire('orientationchange');
    expect(got).toEqual([{}, {}]);
    const t2 = new UiTracker({ screen: { orientation: { type: 'x', angle: Infinity } } as never });
    expect(t2.current('orientation')).toEqual({ type: 'x' });
    const t3 = new UiTracker({ screen: { orientation: { type: 1, angle: 5 } } as never });
    expect(t3.current('orientation')).toEqual({ angle: 5 });
    expect(new UiTracker({ screen: {} }).current('orientation')).toBeUndefined();
  });

  it('re-reads the baseline on re-attach so a change made while idle is not swallowed', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const got: unknown[] = [];
    const off = t.on('orientation', (s) => got.push(s));
    w.orientation.angle = 90;
    w.win.fire('orientationchange');
    off();
    w.orientation.angle = 0; // changed while idle, back to the first value
    t.on('orientation', (s) => got.push(s));
    w.orientation.angle = 90;
    w.win.fire('orientationchange');
    expect(got).toEqual([
      { type: 'portrait-primary', angle: 90 },
      { type: 'portrait-primary', angle: 90 },
    ]);
  });
});

describe('UiTracker screenSize and viewport', () => {
  it('emits on resize, orientationchange and screen change; deduped; only subscribed stages', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const sizes: unknown[] = [];
    const views: unknown[] = [];
    const offSize = t.on('screenSize', (s) => sizes.push(s));
    expect(w.win.count('resize')).toBe(1);
    expect(w.screen.count('change')).toBe(1);
    w.win.fire('resize'); // nothing moved
    expect(sizes).toEqual([]);
    w.win.devicePixelRatio = 3;
    w.win.fire('resize');
    w.screen.width = 1200;
    w.screen.fire('change');
    w.screen.height = 1;
    w.win.fire('orientationchange');
    expect(sizes).toEqual([
      { width: 1000, height: 2000, dpr: 3 },
      { width: 1200, height: 2000, dpr: 3 },
      { width: 1200, height: 1, dpr: 3 },
    ]);
    expect(views).toEqual([]); // viewport had no listener: not computed
    const offView = t.on('viewport', (s) => views.push(s));
    w.win.innerWidth = 500;
    w.win.fire('resize');
    expect(views).toEqual([{ width: 500, height: 600 }]);
    offSize();
    expect(w.screen.count('change')).toBe(0);
    expect(w.win.count('resize')).toBe(1);
    offView();
    expect(w.win.total()).toBe(0);
  });

  it('omits an unusable reading, never zero', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    w.win.devicePixelRatio = 0;
    w.win.innerHeight = Number.NaN;
    expect(t.current('screenSize')).toBeUndefined();
    expect(t.current('viewport')).toBeUndefined();
    w.win.devicePixelRatio = 2;
    w.screen.width = Infinity;
    expect(t.current('screenSize')).toBeUndefined();
    expect(new UiTracker({}).current('screenSize')).toBeUndefined();
    expect(new UiTracker({}).current('viewport')).toBeUndefined();
    const got: unknown[] = [];
    t.on('screenSize', (s) => got.push(s));
    w.win.fire('resize');
    expect(got).toEqual([]);
  });
});

describe('UiTracker page zoom (screenSize.zoom / deviceScale)', () => {
  // Chrome, device scale 2: outerWidth is fixed, innerWidth = outer / zoom, devicePixelRatio = zoom x 2.
  const at = (outer: unknown, inner: unknown, dpr: number, extra: Record<string, unknown> = {}) => {
    const w = mkWorld();
    Object.assign(w.win, {
      outerWidth: outer,
      innerWidth: inner,
      devicePixelRatio: dpr,
      chrome: {},
    });
    Object.assign(w.win, extra);
    return { w, t: new UiTracker(w.env) };
  };
  const bare = { width: 1000, height: 2000, dpr: 2 };

  it('snaps the derived ratio to the nearest preset and recovers the device scale from it', () => {
    expect(at(1600, 1600, 2).t.current('screenSize')).toEqual({
      ...bare,
      zoom: 1,
      deviceScale: 2,
    });
    // every preset, with the integer-rounded innerWidth a real browser reports
    const presets: Array<[number, number]> = [
      [0.25, 0.25],
      [1 / 3, 0.33],
      [0.5, 0.5],
      [2 / 3, 0.67],
      [0.75, 0.75],
      [0.8, 0.8],
      [0.9, 0.9],
      [1.1, 1.1],
      [1.25, 1.25],
      [1.5, 1.5],
      [1.75, 1.75],
      [2, 2],
      [2.5, 2.5],
      [3, 3],
      [4, 4],
      [5, 5],
    ];
    for (const [preset, field] of presets) {
      const s = at(1920, Math.round(1920 / preset), 2 * preset).t.current('screenSize');
      expect(s?.zoom).toBe(field);
      expect(s?.deviceScale).toBeCloseTo(2, 5);
    }
  });

  it('the device scale is dpr / preset UNROUNDED (the spec formula); only the zoom field is rounded', () => {
    expect(at(1600, 1280, 2.5000001).t.current('screenSize')?.deviceScale).toBe(2.5000001 / 1.25);
  });

  it('500% (ratio 5.02 with an integer innerWidth) and 300% (3.01) are trusted and do not flap', () => {
    expect(at(1920, 382, 10).t.current('screenSize')).toMatchObject({ zoom: 5 }); // 1920/382 = 5.026
    expect(at(1920, 637, 6).t.current('screenSize')).toMatchObject({ zoom: 3 }); // 3.014
    expect(at(1920, 638, 6).t.current('screenSize')).toMatchObject({ zoom: 3 }); // 3.009
  });

  it('a resize sweep around one real zoom re-emits nothing (the snapped value is stable)', () => {
    const { w, t } = at(1920, 640, 6);
    const got: unknown[] = [];
    t.on('screenSize', (s) => got.push(s));
    for (const inner of [638, 639, 640, 641, 637]) {
      w.win.innerWidth = inner;
      w.win.fire('resize');
    }
    expect(got).toEqual([]);
  });

  it('docked DevTools / side panel (ratio matches no preset): zoom and deviceScale are omitted, never guessed', () => {
    // 1200 window at 100% zoom, DevTools docked: innerWidth 645 -> ratio 1.86
    expect(at(1200, 645, 2).t.current('screenSize')).toEqual(bare);
    // 200% zoom with a docked panel: ratio over 5
    expect(at(1200, 200, 4).t.current('screenSize')).toEqual({ ...bare, dpr: 4 });
  });

  it('frame borders and scrollbars: within 1.5% still snaps, beyond it is omitted', () => {
    expect(at(1936, 1920, 2).t.current('screenSize')).toMatchObject({ zoom: 1 }); // +0.83%
    expect(at(1950, 1920, 2).t.current('screenSize')).toEqual(bare); // +1.56%
    expect(at(1920, 1960, 2).t.current('screenSize')).toEqual(bare); // -2.0%
    expect(at(1920, 1900, 2).t.current('screenSize')).toMatchObject({ zoom: 1 }); // +1.05%
  });

  it('a custom (non-preset) zoom such as Chrome 1.2^n steps is omitted', () => {
    expect(at(1600, 1600 / 1.44, 2.88).t.current('screenSize')).toEqual({ ...bare, dpr: 2.88 });
  });

  it('omits zoom (keeping width/height/dpr) when the widths are not usable', () => {
    for (const [outer, inner] of [
      [undefined, 800],
      [1600, undefined],
      [0, 800],
      [1600, 0],
      [-1600, 800],
      [Number.NaN, 800],
      [1600, Infinity],
      ['1600', 800],
    ]) {
      expect(at(outer, inner, 2).t.current('screenSize')).toEqual(bare);
    }
  });

  it('is trusted ONLY on Chromium: Firefox / Safari-like windows keep dpr-only values and no zoom', () => {
    // Firefox at 150%: outerWidth scales with zoom too, so outer == inner and the ratio says 100%
    const firefox = mkWorld();
    Object.assign(firefox.win, { outerWidth: 853, innerWidth: 853, devicePixelRatio: 3 });
    expect(new UiTracker(firefox.env).current('screenSize')).toEqual({ ...bare, dpr: 3 });
    // Safari with a plausible ratio of exactly 1.25 and no Chromium tell
    const safari = mkWorld();
    Object.assign(safari.win, {
      outerWidth: 1600,
      innerWidth: 1280,
      devicePixelRatio: 2,
      navigator: { userAgentData: undefined },
    });
    expect(new UiTracker(safari.env).current('screenSize')).toEqual(bare);
    // a non-Chromium brand list is not trusted even with a stray window.chrome absent
    expect(
      at(1600, 1600, 2, {
        chrome: undefined,
        navigator: { userAgentData: { brands: [{ brand: 'Safari' }] } },
      }).t.current('screenSize'),
    ).toEqual(bare);
  });

  it('Chromium is recognised by its brands (Chromium, Google Chrome, Microsoft Edge) or by window.chrome', () => {
    for (const brand of ['Chromium', 'Google Chrome', 'Microsoft Edge']) {
      expect(
        at(1600, 1600, 2, {
          chrome: undefined,
          navigator: { userAgentData: { brands: [{ brand: 'Not A;Brand' }, { brand: brand }] } },
        }).t.current('screenSize'),
      ).toMatchObject({ zoom: 1 });
    }
    // brands present but not Chromium wins over a stray window.chrome
    expect(
      at(1600, 1600, 2, {
        chrome: {},
        navigator: { userAgentData: { brands: [{ brand: 'Safari' }, null, { brand: 7 }] } },
      }).t.current('screenSize'),
    ).toEqual(bare);
    // window.chrome alone (no userAgentData) is enough
    expect(at(1600, 1600, 2, { navigator: {} }).t.current('screenSize')).toMatchObject({ zoom: 1 });
    expect(at(1600, 1600, 2, { chrome: null }).t.current('screenSize')).toEqual(bare);
  });

  it('is not derived inside a frame (window.top is another window), but an absent or equal top is the top window', () => {
    expect(at(1200, 400, 2, { top: {} }).t.current('screenSize')).toEqual(bare);
    const w = mkWorld();
    Object.assign(w.win, { outerWidth: 1600, innerWidth: 1600, chrome: {}, top: w.win });
    expect(new UiTracker(w.env).current('screenSize')).toMatchObject({ zoom: 1 });
    expect(at(1600, 1600, 2).t.current('screenSize')).toMatchObject({ zoom: 1 });
  });

  it('omits zoom on a touch-first device (pinch zoom is not page zoom) but keeps it when the query is false or unanswered', () => {
    const { w, t } = at(1600, 1600, 2);
    t.current('screenSize'); // the fake creates a query list on first ask
    q(w, '(pointer: coarse)').matches = true;
    expect(t.current('screenSize')).toEqual(bare);
    q(w, '(pointer: coarse)').matches = false;
    expect(t.current('screenSize')).toMatchObject({ zoom: 1 });
    const noMm = mkWorld();
    Object.assign(noMm.win, { outerWidth: 1600, innerWidth: 1600, chrome: {} });
    const { matchMedia: _drop, ...env } = noMm.env;
    expect(new UiTracker(env).current('screenSize')).toMatchObject({ zoom: 1 });
  });

  it('re-evaluates when (pointer: coarse) changes (touch emulation toggled) without a resize', () => {
    const { w, t } = at(1600, 1600, 2);
    const got: unknown[] = [];
    const off = t.on('screenSize', (s) => got.push(s));
    const coarse = q(w, '(pointer: coarse)');
    expect(coarse.count('change')).toBe(1);
    coarse.matches = true;
    coarse.fire('change', {});
    coarse.matches = false;
    coarse.fire('change', {});
    expect(got).toEqual([bare, { ...bare, zoom: 1, deviceScale: 2 }]);
    off();
    expect(coarse.count('change')).toBe(0);
  });

  it('hostile outerWidth / innerWidth / top / navigator / chrome getters never fail the read and are reported', () => {
    const boom = (name: string) => ({
      get() {
        throw new Error(name);
      },
    });
    for (const prop of ['outerWidth', 'innerWidth', 'top', 'navigator', 'chrome']) {
      const w = mkWorld();
      const errors: unknown[] = [];
      Object.assign(w.win, { outerWidth: 1600, innerWidth: 1600 });
      if (prop !== 'chrome') Object.assign(w.win, { chrome: {} });
      Object.defineProperty(w.win, prop, { ...boom(prop), configurable: true });
      const t = new UiTracker(w.env, (e) => errors.push(e));
      // an unreadable width or `chrome` cannot be trusted; an unreadable `top`/`navigator` falls back to the other tells
      const trusted = prop === 'top' || prop === 'navigator';
      expect(t.current('screenSize')).toEqual(
        trusted ? { ...bare, zoom: 1, deviceScale: 2 } : bare,
      );
      expect(errors.length).toBeGreaterThan(0);
    }
  });

  it('re-emits on a resize that changes the zoom, and de-duplicates when nothing moved', () => {
    const { w, t } = at(1600, 1600, 2);
    const got: unknown[] = [];
    t.on('screenSize', (s) => got.push(s));
    w.win.fire('resize');
    expect(got).toEqual([]);
    Object.assign(w.win, { innerWidth: 1280, devicePixelRatio: 2.5 });
    w.win.fire('resize');
    expect(got).toEqual([{ ...bare, dpr: 2.5, zoom: 1.25, deviceScale: 2 }]);
  });

  it('watches the (resolution) query for the current ratio, re-arms it on the new ratio after a change, and releases it', () => {
    const { w, t } = at(1600, 1600, 2);
    const got: unknown[] = [];
    const off = t.on('screenSize', (s) => got.push(s));
    const first = q(w, '(resolution: 2dppx)');
    expect(first.count('change')).toBe(1);
    // zoom to 125% with NO resize event: only the resolution query fires
    Object.assign(w.win, { innerWidth: 1280, devicePixelRatio: 2.5 });
    first.fire('change', {});
    expect(got).toEqual([{ ...bare, dpr: 2.5, zoom: 1.25, deviceScale: 2 }]);
    expect(first.count('change')).toBe(0); // old query released
    const second = q(w, '(resolution: 2.5dppx)');
    expect(second.count('change')).toBe(1);
    off();
    expect(second.count('change')).toBe(0);
  });

  it('a change delivered after release neither re-arms nor publishes', () => {
    const { w, t } = at(1600, 1600, 2);
    const list = w.env.matchMedia('(resolution: 2dppx)') as unknown as ReturnType<typeof mkTarget>;
    let late: ((e?: unknown) => void) | undefined;
    const add = list.addEventListener;
    list.addEventListener = (type, l) => {
      late = l;
      add(type, l);
    };
    const got: unknown[] = [];
    const off = t.on('screenSize', (s) => got.push(s));
    off();
    Object.assign(w.win, { innerWidth: 1280, devicePixelRatio: 2.5 });
    late?.({});
    expect(got).toEqual([]);
    expect(w.queries.has('(resolution: 2.5dppx)')).toBe(false);
  });

  it('does not watch the resolution query when the ratio is unreadable, and a hostile matchMedia never throws', () => {
    const w = mkWorld();
    w.win.devicePixelRatio = 0;
    const t = new UiTracker(w.env);
    t.on('screenSize', () => {});
    expect([...w.queries.keys()].some((k) => k.startsWith('(resolution'))).toBe(false);
    const errors: unknown[] = [];
    const hostile = new UiTracker(
      {
        ...mkWorld().env,
        matchMedia: () => {
          throw new Error('mm boom');
        },
      },
      (e) => errors.push(e),
    );
    expect(() => hostile.on('screenSize', () => {})).not.toThrow();
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('UiTracker visualViewport stage', () => {
  const mkVv = () =>
    Object.assign(mkTarget(), {
      scale: 1,
      offsetLeft: 0,
      offsetTop: 0,
      width: 800,
      height: 600,
    });

  it('reads the pinch state live, emits on visualViewport resize and scroll, deduped', () => {
    const w = mkWorld();
    const vv = mkVv();
    const t = new UiTracker({ ...w.env, visualViewport: vv });
    expect(t.current('visualViewport')).toEqual({
      scale: 1,
      offsetLeft: 0,
      offsetTop: 0,
      width: 800,
      height: 600,
    });
    const got: unknown[] = [];
    const off = t.on('visualViewport', (s) => got.push(s));
    expect(vv.count('resize')).toBe(1);
    expect(vv.count('scroll')).toBe(1);
    vv.fire('resize'); // nothing moved
    expect(got).toEqual([]);
    vv.scale = 2;
    vv.fire('resize');
    vv.offsetLeft = 30;
    vv.fire('scroll');
    expect(got).toEqual([
      { scale: 2, offsetLeft: 0, offsetTop: 0, width: 800, height: 600 },
      { scale: 2, offsetLeft: 30, offsetTop: 0, width: 800, height: 600 },
    ]);
    off();
    expect(vv.total()).toBe(0);
  });

  it('does not touch the window or compute anything for other stages', () => {
    const w = mkWorld();
    const vv = mkVv();
    const t = new UiTracker({ ...w.env, visualViewport: vv });
    t.on('visualViewport', () => {});
    expect(w.win.total()).toBe(0);
    expect(w.screen.total()).toBe(0);
  });

  it('omits invalid fields, and is undefined when none is readable or there is no visualViewport', () => {
    const w = mkWorld();
    const t = new UiTracker({
      ...w.env,
      visualViewport: {
        scale: Number.NaN,
        offsetLeft: 5,
        offsetTop: 'x',
        width: 0,
        height: 9,
      } as never,
    });
    expect(t.current('visualViewport')).toEqual({ offsetLeft: 5, height: 9 });
    const t2 = new UiTracker({ visualViewport: { scale: 'x' } as never });
    expect(t2.current('visualViewport')).toBeUndefined();
    // an infinite offset is not a position
    expect(
      new UiTracker({ visualViewport: { offsetTop: Infinity } as never }).current('visualViewport'),
    ).toBeUndefined();
    expect(new UiTracker({}).current('visualViewport')).toBeUndefined();
    const got: unknown[] = [];
    t2.on('visualViewport', (s) => got.push(s));
    expect(got).toEqual([]);
  });

  it('a hostile visualViewport getter is reported, never thrown', () => {
    const errors: unknown[] = [];
    const t = new UiTracker(
      {
        get visualViewport(): never {
          throw new Error('blocked');
        },
      } as unknown as UiEnv,
      (e) => errors.push(e),
    );
    expect(errors).toHaveLength(1);
    expect(t.current('visualViewport')).toBeUndefined();
    expect(() => t.on('visualViewport', () => {})).not.toThrow();
  });

  it("defaults to the window's own visualViewport when the env supplies none (read live)", () => {
    const w = mkWorld();
    const vv = mkVv();
    const win = Object.assign(w.win, { visualViewport: vv });
    const t = new UiTracker({ window: win });
    expect(t.current('visualViewport')).toMatchObject({ scale: 1, width: 800 });
    const got: unknown[] = [];
    t.on('visualViewport', (s) => got.push(s));
    expect(vv.count('resize')).toBe(1);
    expect(vv.count('scroll')).toBe(1);
    vv.scale = 3;
    vv.fire('resize');
    expect(got).toHaveLength(1);
  });

  it("an injected visualViewport wins over the window's; a null one on the window is no viewport", () => {
    const w = mkWorld();
    const own = mkVv();
    const injected = mkVv();
    injected.scale = 4;
    const t = new UiTracker({
      window: Object.assign(w.win, { visualViewport: own }),
      visualViewport: injected,
    });
    expect(t.current('visualViewport')).toMatchObject({ scale: 4 });
    expect(
      new UiTracker({ window: { visualViewport: null } as never }).current('visualViewport'),
    ).toBeUndefined();
  });

  it('a hostile window.visualViewport getter is reported once per read, never thrown', () => {
    const errors: unknown[] = [];
    const win = {
      get visualViewport(): never {
        throw new Error('blocked');
      },
    };
    const t = new UiTracker({ window: win as never }, (e) => errors.push(e));
    expect(t.current('visualViewport')).toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it.each([
    'scale',
    'offsetLeft',
    'offsetTop',
    'width',
    'height',
  ] as const)('a throwing %s getter is reported and only that field is omitted', (field) => {
    const errors: unknown[] = [];
    const vv = {
      scale: 2,
      offsetLeft: 1,
      offsetTop: 2,
      width: 3,
      height: 4,
    } as Record<string, unknown>;
    Object.defineProperty(vv, field, {
      get(): never {
        throw new Error(`${field} blocked`);
      },
    });
    const t = new UiTracker({ visualViewport: vv as never }, (e) => errors.push(e));
    const expected: Record<string, number> = {
      scale: 2,
      offsetLeft: 1,
      offsetTop: 2,
      width: 3,
      height: 4,
    };
    delete expected[field];
    expect(t.current('visualViewport')).toEqual(expected);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe(`${field} blocked`);
  });

  it('a zero or negative scale / size is omitted, but a zero or negative offset is a position', () => {
    const t = new UiTracker({
      visualViewport: { scale: 0, offsetLeft: -5, offsetTop: 0, width: -1, height: 0 } as never,
    });
    expect(t.current('visualViewport')).toEqual({ offsetLeft: -5, offsetTop: 0 });
    expect(
      new UiTracker({ visualViewport: { scale: -2, width: 0 } as never }).current('visualViewport'),
    ).toBeUndefined();
  });

  it('a rebind to another visualViewport moves the listeners', () => {
    const vv1 = mkVv();
    const vv2 = mkVv();
    const t = new UiTracker({ visualViewport: vv1 });
    t.on('visualViewport', () => {});
    t.rebind({ visualViewport: vv2 });
    expect(vv1.total()).toBe(0);
    expect(vv2.count('resize')).toBe(1);
  });
});

describe('UiTracker media-query stages', () => {
  it('colorScheme and reducedMotion: live read, change events, listeners only while subscribed', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    expect(t.current('colorScheme')).toEqual({ dark: false });
    expect(t.current('reducedMotion')).toEqual({ reduce: false });
    const dark: unknown[] = [];
    const reduce: unknown[] = [];
    const offD = t.on('colorScheme', (s) => dark.push(s));
    const offR = t.on('reducedMotion', (s) => reduce.push(s));
    const d = q(w, '(prefers-color-scheme: dark)');
    const r = q(w, '(prefers-reduced-motion: reduce)');
    expect(d.count('change')).toBe(1);
    d.fire('change', { matches: true });
    d.fire('change', { matches: true });
    d.fire('change', { matches: 'x' }); // invalid: omitted
    r.fire('change', { matches: 7 }); // invalid: omitted
    r.fire('change', { matches: true });
    expect(dark).toEqual([{ dark: true }]);
    expect(reduce).toEqual([{ reduce: true }]);
    offD();
    offR();
    expect(d.count('change') + r.count('change')).toBe(0);
  });

  it('displayMode resolves the matching mode, else browser; undefined when nothing answers', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    expect(t.current('displayMode')).toEqual({ mode: 'browser' });
    q(w, '(display-mode: standalone)').matches = true;
    expect(t.current('displayMode')).toEqual({ mode: 'standalone' });
    const got: unknown[] = [];
    const off = t.on('displayMode', (s) => got.push(s));
    q(w, '(display-mode: fullscreen)').matches = true;
    q(w, '(display-mode: fullscreen)').fire('change', {});
    q(w, '(display-mode: fullscreen)').fire('change', {});
    expect(got).toEqual([{ mode: 'fullscreen' }]);
    off();
    expect(
      ['fullscreen', 'standalone', 'minimal-ui'].every(
        (m) => q(w, `(display-mode: ${m})`).count('change') === 0,
      ),
    ).toBe(true);
    expect(new UiTracker({}).current('displayMode')).toBeUndefined();
    const bad = new UiTracker({ matchMedia: () => ({ matches: 'no' }) });
    expect(bad.current('displayMode')).toBeUndefined();
    expect(bad.current('colorScheme')).toBeUndefined();
    expect(
      new UiTracker({ matchMedia: () => null as never }).current('colorScheme'),
    ).toBeUndefined();
  });

  it('a query list without addEventListener attaches nothing (and does not throw)', () => {
    const t = new UiTracker({ matchMedia: () => ({ matches: true }) });
    const off = t.on('colorScheme', () => {});
    expect(() => off()).not.toThrow();
    t.on('displayMode', () => {});
  });
});

describe('UiTracker frameRate', () => {
  it('idle: a 500 ms burst every 5 s, each point the measured rate, and no frame requested between them', () => {
    const w = mkWorld();
    const { got } = watch(w);
    expect(w.doc.count('visibilitychange')).toBe(1);
    expect(w.env.scheduler.setInterval).toHaveBeenCalledWith(expect.any(Function), 500);
    run(w, 499);
    expect(got).toEqual([]);
    run(w, 1);
    expect(got).toEqual([50]);
    w.frame(); // the request in flight when the burst closed
    const resting = w.env.requestAnimationFrame.mock.calls.length;
    run(w, 4499);
    expect(w.env.requestAnimationFrame.mock.calls.length).toBe(resting);
    run(w, 501); // t = 5500: the second burst has closed
    expect(got).toEqual([50, 50]);
    run(w, 10_000);
    expect(got).toEqual([50, 50, 50, 50]);
  });

  it('reports 0 once when frames stop after having flowed, and nothing before the first frame', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 20_000, 1_000_000); // rAF never fires
    expect(got).toEqual([]);
    run(w, 5_000);
    const seen = got.length;
    expect(seen).toBeGreaterThan(0);
    run(w, 20_000, 1_000_000);
    expect(got.slice(seen)).toEqual([0]);
  });

  it('rounds to one decimal and skips a zero-length window', () => {
    const w = mkWorld();
    const { got } = watch(w);
    w.tick(); // elapsed 0
    expect(got).toEqual([]);
    for (let i = 0; i < 4; i++) {
      w.advance(90);
      w.frame(); // 90, 180, 270, 360
    }
    w.advance(180);
    w.tick(); // 540: 3 intervals in 270 ms
    expect(got).toEqual([11.1]);
  });

  it('a hidden page drops the window without a point; visible again starts a fresh burst with no low value', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 200);
    w.doc.visibilityState = 'hidden';
    w.doc.fire('visibilitychange');
    expect(w.env.cancelAnimationFrame).toHaveBeenCalledTimes(1);
    expect(w.env.scheduler.clearInterval).toHaveBeenCalledTimes(1);
    w.frame();
    w.advance(60_000);
    w.doc.visibilityState = 'visible';
    w.doc.fire('visibilitychange');
    w.doc.fire('visibilitychange'); // already running: no second loop
    expect(w.env.scheduler.setInterval).toHaveBeenCalledTimes(2);
    expect(w.pendingFrames()).toBe(1);
    run(w, 800);
    expect(got).toEqual([50]);
  });

  const INPUTS = [
    'pointerdown',
    'pointermove',
    'pointerup',
    'touchstart',
    'touchmove',
    'touchend',
    'wheel',
    'keydown',
    'keyup',
    'change',
    'drop',
    'scroll',
  ];

  it.each(
    INPUTS,
  )('%s: continuous while it lasts and about 1 s after, one point per second', (type) => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 1_000); // one burst, then resting
    for (let i = 0; i < 40; i++) {
      w.win.fire(type, { timeStamp: w.time() });
      run(w, 100);
    }
    expect(got).toEqual([50, 50, 50, 50, 50]); // the burst, then t = 2000, 3000, 4000, 5000
    run(w, 1_500);
    expect(got).toEqual([50, 50, 50, 50, 50, 50]); // and t = 6000, 1.1 s after the last input, then rest
    w.frame();
    const resting = w.env.requestAnimationFrame.mock.calls.length;
    run(w, 3_000);
    expect(w.env.requestAnimationFrame.mock.calls.length).toBe(resting);
  });

  it('while active an input only raises a flag: no clock read, no frame request', () => {
    const w = mkWorld();
    const now = vi.fn(() => w.env.now());
    watch(w, { ...w.env, now });
    run(w, 1_000);
    w.win.fire('scroll', {});
    const reads = now.mock.calls.length;
    const armed = w.env.requestAnimationFrame.mock.calls.length;
    for (let i = 0; i < 50; i++) w.win.fire('scroll', {});
    expect(now.mock.calls.length).toBe(reads);
    expect(w.env.requestAnimationFrame.mock.calls.length).toBe(armed);
  });

  it('an input right after the continuous stretch has ended starts it again', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 1_000);
    w.win.fire('keydown', {});
    run(w, 1_500); // t = 2500: quiet, resting
    const seen = got.length;
    w.win.fire('keydown', {});
    run(w, 1_000);
    expect(got.slice(seen)).toEqual([50]);
  });

  it('a jank that straddles two continuous windows is counted in the second', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 500);
    w.win.fire('keydown', {});
    const key = () => w.win.fire('keydown', {});
    for (let i = 0; i < 10; i++) {
      run(w, 100);
      key();
    }
    expect(got).toEqual([50, 50]); // the window from 500 closed at 1500
    run(w, 80, 1_000_000); // no frame for 80 ms
    for (let i = 0; i < 10; i++) {
      run(w, 100);
      key();
    }
    expect(got).toEqual([50, 50, 46]);
  });

  it('continuous windows meet where the last frame was, so none reads high or low', () => {
    const w = mkWorld();
    const { got } = watch(w);
    for (let i = 0; i < 60; i++) {
      w.win.fire('wheel', {});
      run(w, 100, 30);
    }
    expect(new Set(got)).toEqual(new Set([33.3]));
    expect(got.length).toBeGreaterThan(4);
  });

  it('an input stamped before the page became visible reaches back only to then', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 500);
    w.doc.visibilityState = 'hidden';
    w.doc.fire('visibilitychange');
    w.advance(10_000);
    w.doc.visibilityState = 'visible';
    w.doc.fire('visibilitychange');
    w.advance(1_000); // blocked right after becoming visible
    w.win.fire('keydown', { isTrusted: true, timeStamp: 600 });
    run(w, 500);
    expect(got).toEqual([50, 16.7]); // 25 frames in the 1.5 s since visible
  });

  it('listens capture + passive on the window with one shared handler, and removes it', () => {
    const w = mkWorld();
    const { off } = watch(w);
    for (const type of INPUTS) {
      expect(w.win.count(type)).toBe(1);
      expect(w.win.options(type)).toEqual({ capture: true, passive: true });
    }
    off();
    expect(w.win.total()).toBe(0);
    // A real target keeps a capture listener whose removal does not say `capture`.
    for (const type of INPUTS) {
      expect(w.win.removedOptions(type)).toEqual({ capture: true, passive: true });
    }
  });

  it('listens on the document when the window cannot; an input while hidden starts nothing', () => {
    const w = mkWorld();
    const { got } = watch(w, { ...w.env, window: {} });
    expect(w.doc.count('keydown')).toBe(1);
    w.doc.visibilityState = 'hidden';
    w.doc.fire('visibilitychange');
    w.doc.fire('keydown', { timeStamp: w.time() });
    expect(w.pendingFrames()).toBe(1); // only the cancelled request of the first burst
    w.frame();
    expect(w.pendingFrames()).toBe(0);
    expect(got).toEqual([]);
  });

  it('input delivered after a stall shows the stall: the window starts at the input, not at its delivery', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 1_000);
    w.advance(2_000); // main thread blocked: no frame, no tick
    w.win.fire('pointerdown', { isTrusted: true, timeStamp: 1_000 });
    run(w, 500);
    expect(got).toEqual([50, 10]); // 25 frames in the 2.5 s since the input
    run(w, 1_000);
    expect(got).toEqual([50, 10, 50]);
  });

  it('the late tick opening the due burst before the input is delivered does not hide the stall', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 4_900);
    w.advance(2_100); // blocked across the burst due at 5000
    w.tick(); // the overdue tick runs first and opens it
    w.win.fire('keydown', { isTrusted: true, timeStamp: 4_900 });
    run(w, 500);
    expect(got).toEqual([50, 9.6]); // 25 frames in 2.6 s
  });

  it('a stall already covered by a point is not counted again', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 500); // point ending at 500
    w.advance(1_500);
    w.win.fire('keydown', { isTrusted: true, timeStamp: 100 });
    run(w, 500);
    expect(got).toEqual([50, 12.5]); // 25 frames in the 2 s since 500, not since 100
  });

  it.each([
    ['no event', undefined],
    ['no timeStamp', {}],
    ['an epoch timeStamp', { isTrusted: true, timeStamp: 1.7e12 }],
    ['a future timeStamp', { isTrusted: true, timeStamp: 9_000 }],
    ['an ancient timeStamp', { isTrusted: true, timeStamp: -100_000 }],
    ['a script-made event holding an old timeStamp', { isTrusted: false, timeStamp: 100 }],
    ['a timeStamp over a minute old', { isTrusted: true, timeStamp: -61_000 }],
  ])('input with %s starts the window now', (_name, event) => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 1_000);
    w.win.fire('wheel', event);
    run(w, 1_000);
    expect(got).toEqual([50, 50]);
  });

  it('reports a clock that throws when an input arrives, and throws nothing into the dispatch', () => {
    const w = mkWorld();
    const errors: unknown[] = [];
    let broken = false;
    const t = new UiTracker(
      {
        ...w.env,
        now: () => {
          if (broken) throw new Error('clock');
          return w.env.now();
        },
      },
      (e) => errors.push(e),
    );
    t.on('frameRate', () => {});
    run(w, 1_000);
    broken = true;
    expect(() => w.win.fire('keydown', {})).not.toThrow();
    expect(errors).toHaveLength(1);
  });

  it.each([
    ['the late tick first', true],
    ['the input first', false],
  ])('a stall before the first frame of a run shows when an input proves it (%s)', (_name, tickFirst) => {
    const w = mkWorld();
    const { t, got } = watch(w);
    w.advance(3_000); // blocked from the start: no frame has ever run
    const key = () => w.win.fire('keydown', { isTrusted: true, timeStamp: 1_000 });
    if (tickFirst) w.tick();
    key();
    if (!tickFirst) w.tick();
    expect(got).toEqual([]); // nothing to rate until a frame runs
    expect(t.sampleFrameRate()).toBeUndefined();
    run(w, 500);
    expect(got).toEqual([10]); // 25 frames in the 2.5 s since the input
  });

  it.each([
    350, 600, 2_500,
  ])('a first frame %s ms late, with no proof of a stall, does not make the first point read low', (late) => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, late, 1_000_000); // rendering has not started (a blocking stylesheet, a tab just shown)
    expect(got).toEqual([]);
    run(w, 1_000);
    expect(got).toEqual([50]);
  });

  it.each([
    [1, 1_000],
    [2, 500],
    [4, 250],
    [8, 125],
  ])('a page throttled to %s fps reads that in its bursts, never 0', (fps, period) => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 60_000, period);
    expect(got.length).toBeGreaterThan(8);
    expect(new Set(got)).toEqual(new Set([fps]));
  });

  it.each([
    [80, 50], // no frame for 80 ms before the burst closes: not a stall
    [400, 8.3], // no frame for 400 ms: a stall, counted
  ])('a gap of %s ms at the end of a burst reads %s', (gap, fps) => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 500);
    run(w, 4_500 + 500 - gap); // the burst due at 5000 is running
    run(w, gap, 1_000_000);
    expect(got).toEqual([50, fps]);
  });

  it('a tick that follows right after another (a timer catching up) does not close a young burst', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 100);
    w.tick();
    expect(got).toEqual([]);
    run(w, 400);
    expect(got).toEqual([50]);
  });

  it('frames that ran before a block stay in the window a late input lands in', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 40); // two frames, then the thread blocks
    w.advance(2_000);
    w.win.fire('keydown', { isTrusted: true, timeStamp: 1_000 });
    run(w, 500);
    expect(got).toEqual([9.7]); // 24 intervals from 20 to 2500
  });

  it('a late input after a reported 0 shows the stall, and leaves no trace on the windows after it', () => {
    const w = mkWorld();
    const { t, got } = watch(w);
    run(w, 500);
    run(w, 7_500, 1_000_000); // rendering stops: one 0, then a window waits
    expect(got).toEqual([50, 0]);
    expect(t.sampleFrameRate()).toBeUndefined(); // nothing to rate
    run(w, 1_000);
    const before = got.length;
    w.advance(2_000);
    w.win.fire('keydown', { isTrusted: true, timeStamp: w.time() - 2_000 });
    run(w, 500);
    expect(got.length).toBe(before + 1);
    expect(got.at(-1)).toBeLessThan(15);
    run(w, 3_000); // quiet again
    run(w, 20_000, 1_000_000); // 0, then waiting
    const stalled = got.length;
    run(w, 300, 1_000_000); // still no frame
    run(w, 6_000);
    expect(new Set(got.slice(stalled))).toEqual(new Set([50]));
  });

  it('a subscriber that resubscribes from inside a continuous point starts clean', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const got: number[] = [];
    const later: number[] = [];
    let off = () => {};
    off = t.on('frameRate', (f) => {
      got.push(f);
      if (got.length === 2) {
        off();
        t.on('frameRate', (v) => void later.push(v));
      }
    });
    run(w, 500);
    w.win.fire('keydown', {});
    run(w, 1_000);
    expect(got).toHaveLength(2);
    run(w, 300, 1_000_000); // the new run's first frame is late
    run(w, 1_000);
    expect(later).toEqual([50]);
  });

  it('frames that pause while the user keeps typing, then resume, give no point divided by the pause', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 500);
    const type = (ms: number, period: number) => {
      for (let i = 0; i < ms / 100; i++) {
        w.win.fire('keydown', {});
        run(w, 100, period);
      }
    };
    type(1_000, 20);
    type(60_000, 1_000_000); // an iframe scrolled out of view: no frames, still `visible`
    type(3_000, 20);
    expect(got.filter((f) => f !== 0 && f !== 50)).toEqual([]);
    expect(got.filter((f) => f === 0)).toHaveLength(1);
    expect(got.at(-1)).toBe(50);
  });

  it('frames that resume soon after a reported 0 do not read low', () => {
    const w = mkWorld();
    const { got } = watch(w);
    const type = (ms: number, period: number) => {
      for (let i = 0; i < ms / 100; i++) {
        w.win.fire('keydown', {});
        run(w, 100, period);
      }
    };
    run(w, 500);
    type(2_700, 1_000_000); // the 0 is out, and the window after it has just opened
    type(3_000, 20);
    expect(got.filter((f) => f !== 0 && f !== 50)).toEqual([]);
  });

  it('frames that resume within the window after a reported 0 are timed from the first of them', () => {
    const w = mkWorld();
    const { got } = watch(w);
    const key = () => w.win.fire('keydown', {});
    run(w, 500);
    for (let i = 0; i < 200 && !got.includes(0); i++) {
      key();
      run(w, 100, 1_000_000);
    }
    run(w, 300, 1_000_000); // still paused, before the next tick
    for (let i = 0; i < 30; i++) {
      key();
      run(w, 100);
    }
    expect(got.filter((f) => f !== 0 && f !== 50)).toEqual([]);
  });

  it('the grace for a proven window is per window: a second stall is shown as well', () => {
    const w = mkWorld();
    const { got } = watch(w);
    const stall = () => {
      w.advance(3_000);
      w.win.fire('keydown', { isTrusted: true, timeStamp: w.time() - 2_000 });
      w.tick(); // the overdue tick finds no frame yet
      run(w, 1_000);
    };
    stall();
    w.doc.visibilityState = 'hidden';
    w.doc.fire('visibilitychange');
    w.frame();
    w.doc.visibilityState = 'visible';
    w.doc.fire('visibilitychange');
    const first = got.length;
    stall();
    expect(got[0]).toBeLessThan(20);
    expect(got[first]).toBeLessThan(20);
  });

  it('a window proven by a late input stops waiting once ticks run with no frames', () => {
    const w = mkWorld();
    const { got } = watch(w);
    w.advance(3_000);
    w.win.fire('keydown', { isTrusted: true, timeStamp: 1_000 });
    run(w, 30_000, 1_000_000); // rendering never started
    run(w, 3_000);
    expect(got.length).toBeGreaterThan(0);
    expect(new Set(got)).toEqual(new Set([50]));
  });

  it.each([
    [1, 1_000],
    [2, 500],
  ])('%s fps with the user acting reads that, never 0 or a swing', (fps, period) => {
    const w = mkWorld();
    const { got } = watch(w);
    for (let i = 0; i < 200; i++) {
      if (i % 3 === 0) w.win.fire('pointermove', {});
      run(w, 100, period);
    }
    run(w, 10_000, period);
    for (let i = 0; i < 6; i++) {
      w.win.fire('keydown', {}); // one input, then quiet
      run(w, 7_000, period);
    }
    expect(got.length).toBeGreaterThan(8);
    expect(new Set(got)).toEqual(new Set([fps]));
  });

  it('under 1 fps with the user acting is never read as 0', () => {
    const w = mkWorld();
    const { got } = watch(w);
    for (let i = 0; i < 100; i++) {
      w.win.fire('pointermove', {});
      run(w, 300, 1_200);
    }
    expect(got.length).toBeGreaterThan(5);
    expect(got.every((f) => f > 0.4 && f < 1.5)).toBe(true);
  });

  it('2 fps frames out of step with the ticks read 2 while the user acts', () => {
    const w = mkWorld();
    const { got } = watch(w);
    for (let i = 0; i < 100; i++) {
      w.win.fire('pointermove', {});
      run(w, 300, 500, 240);
    }
    expect(got.length).toBeGreaterThan(8);
    expect(new Set(got)).toEqual(new Set([2]));
  });

  it('a clock that throws or answers NaN inside a frame costs that frame only', () => {
    for (const bad of ['throw', 'nan'] as const) {
      const w = mkWorld();
      let broken = false;
      const got: number[] = [];
      const t = new UiTracker({
        ...w.env,
        now: () => {
          if (!broken) return w.env.now();
          if (bad === 'throw') throw new Error('clock');
          return Number.NaN;
        },
      });
      t.on('frameRate', (f) => got.push(f));
      w.advance(20);
      broken = true;
      w.frame(); // the run's first frame
      broken = false;
      expect(w.pendingFrames()).toBe(1);
      run(w, 2_000);
      expect(got.length).toBeGreaterThan(0);
      expect(got.every((f) => f >= 48 && f <= 50)).toBe(true);
    }
  });

  it('one frame in a window that then has none is not rated 0', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 500);
    run(w, 4_500, 1_000_000); // the burst opens at 5000
    w.advance(100);
    w.frame();
    run(w, 1_900, 1_000_000);
    expect(got).toEqual([50, 0.5]);
  });

  it('a requestAnimationFrame that throws once, on an input or a burst, does not stop the sampling', () => {
    const w = mkWorld();
    const errors: unknown[] = [];
    let fails = 0;
    const got: number[] = [];
    const t = new UiTracker(
      {
        ...w.env,
        requestAnimationFrame: (cb: (t: number) => void) => {
          if (fails > 0) {
            fails -= 1;
            throw new Error('raf');
          }
          return w.env.requestAnimationFrame(cb);
        },
      },
      (e) => errors.push(e),
    );
    t.on('frameRate', (f) => got.push(f));
    run(w, 1_000);
    fails = 1;
    w.win.fire('pointermove', {});
    expect(errors).toHaveLength(1);
    w.win.fire('pointermove', {}); // the next input starts it
    run(w, 1_000);
    expect(got).toEqual([50, 50]);
    run(w, 3_000); // resting again
    fails = 1;
    run(w, 6_000); // the due burst fails to arm, the one after works
    expect(errors).toHaveLength(2);
    expect(got.at(-1)).toBe(50);
    expect(got).not.toContain(0);
  });

  it.each([
    ['NaN at start', Number.NaN],
    ['ahead at start, then stepping back', 600_000],
  ])('a clock that was %s does not silence the bursts', (_name, first) => {
    const w = mkWorld();
    let bad: number | undefined = first;
    const got: number[] = [];
    const t = new UiTracker({ ...w.env, now: () => bad ?? w.env.now() });
    t.on('frameRate', (f) => got.push(f));
    bad = undefined;
    run(w, 20_000);
    expect(got.at(-1)).toBe(50);
  });

  it('a subscriber that resubscribes from inside a point keeps the new burst', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const got: number[] = [];
    const second = (f: number) => void got.push(f);
    let off = () => {};
    off = t.on('frameRate', () => {
      off();
      t.on('frameRate', second);
    });
    run(w, 500);
    run(w, 500);
    expect(got).toEqual([50]);
  });

  it('an input dispatched from inside a point is not dropped', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const got: number[] = [];
    t.on('frameRate', (f) => {
      got.push(f);
      if (got.length === 1) w.win.fire('keydown', {});
    });
    run(w, 1_500);
    expect(got).toEqual([50, 50]);
  });

  it.each([
    ['pointerdown', 10],
    ['pointerup', 10],
    ['keydown', 10],
    ['keyup', 10],
    ['pointermove', 50],
    ['wheel', 50],
    ['touchmove', 50],
    ['touchstart', 50],
    ['scroll', 50],
  ])('before the first frame, a late %s gives a first point of %s: a move held for a frame is no proof', (type, fps) => {
    const w = mkWorld();
    const { got } = watch(w);
    w.advance(3_000); // no frame yet: rendering blocked by a stylesheet, or the thread by a script
    w.win.fire(type, { isTrusted: true, timeStamp: 1_000 });
    run(w, 1_000);
    expect(got[0]).toBe(fps);
  });

  it('resting after a reported 0, a late pointermove is no proof either', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 500);
    for (let i = 0; i < 200 && !got.includes(0); i++) run(w, 100, 1_000_000);
    w.advance(2_000);
    w.win.fire('pointermove', { isTrusted: true, timeStamp: w.time() - 2_000 });
    run(w, 1_000);
    expect(got.slice(got.indexOf(0) + 1)).toEqual([50]);
  });

  it('a move before the click does not hide the stall the click proves, before the first frame', () => {
    const w = mkWorld();
    const { got } = watch(w);
    w.advance(3_000);
    w.win.fire('pointermove', { isTrusted: true, timeStamp: 500 });
    w.win.fire('pointerdown', { isTrusted: true, timeStamp: 1_000 });
    run(w, 1_000);
    expect(got[0]).toBe(10);
  });

  it('a second late press before the first frame does not shorten the stall the first one proved', () => {
    const w = mkWorld();
    const { got } = watch(w);
    w.advance(3_000);
    w.win.fire('keydown', { isTrusted: true, timeStamp: 1_000 });
    w.win.fire('keyup', { isTrusted: true, timeStamp: 2_000 });
    run(w, 1_000);
    expect(got[0]).toBe(10);
  });

  it.each([
    ['before the first frame, a move or a scroll', 0, 'scroll'],
    ['once frames have run, a press', 1_000, 'keydown'],
  ])('while active, %s reads no clock', (_name, warmUp, type) => {
    const w = mkWorld();
    const now = vi.fn(() => w.env.now());
    watch(w, { ...w.env, now });
    run(w, warmUp);
    w.win.fire('pointermove', {});
    const reads = now.mock.calls.length;
    for (let i = 0; i < 20; i++) w.win.fire(type, {});
    expect(now.mock.calls.length).toBe(reads);
  });

  it('once frames have run, a late pointermove does show the stall', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 1_000);
    w.advance(2_000);
    w.win.fire('pointermove', { isTrusted: true, timeStamp: 1_000 });
    run(w, 500);
    expect(got).toEqual([50, 10]);
  });

  it('reports an event whose type cannot be read instead of throwing into the dispatch', () => {
    const w = mkWorld();
    const errors: unknown[] = [];
    const t = new UiTracker(w.env, (e) => errors.push(e));
    t.on('frameRate', () => {});
    w.win.fire('keydown', {}); // active, in a window with no frame yet
    const hostile = {
      get type(): never {
        throw new Error('type');
      },
    };
    const listener = () => w.win.fire('keydown', Object.create(hostile));
    expect(listener).not.toThrow();
    expect(errors).toHaveLength(1);
  });

  it('a stall inside a burst reads low; one before the first frame or after the last too', () => {
    const inside = mkWorld();
    const a = watch(inside);
    run(inside, 5_100);
    inside.advance(2_000);
    inside.frame();
    inside.tick();
    expect(a.got).toEqual([50, 2.4]); // 5 intervals from 5020 to 7100

    const after = mkWorld();
    const b = watch(after);
    run(after, 5_100);
    after.advance(2_000);
    after.tick(); // no frame since 5100
    expect(b.got).toEqual([50, 1.9]); // 4 intervals from 5020 to 7100

    const before = mkWorld();
    const c = watch(before);
    run(before, 5_000); // the burst opens at 5000
    before.advance(2_000);
    for (let i = 0; i < 5; i++) {
      before.frame();
      before.advance(20);
    }
    before.tick();
    expect(c.got).toEqual([50, 2.4]); // 5 frames from 5000 to 7100 (no frame for 20 ms is not a stall)
  });

  it('input during a burst keeps the burst window: no short or low point', () => {
    const w = mkWorld();
    const { got } = watch(w);
    run(w, 5_200);
    w.win.fire('touchstart', { isTrusted: true, timeStamp: 5_200 });
    run(w, 800);
    expect(got).toEqual([50, 50]); // one point for 5000..6000
  });

  it('a frame still in flight from a closed burst neither counts nor doubles the loop', () => {
    const w = mkWorld();
    const { got } = watch(w, { ...w.env, cancelAnimationFrame: undefined });
    run(w, 500); // closed; one request is still queued
    w.win.fire('keydown', { isTrusted: true, timeStamp: 500 });
    expect(w.pendingFrames()).toBe(2);
    w.frame();
    expect(w.pendingFrames()).toBe(1);
    run(w, 1_000);
    expect(got).toEqual([50, 50]);
  });

  it('sampleFrameRate: nothing while resting, the running window once it is 500 ms old', () => {
    const w = mkWorld();
    const { t } = watch(w);
    run(w, 1_000);
    expect(t.sampleFrameRate()).toBeUndefined();
    w.win.fire('keydown', { timeStamp: w.time() });
    run(w, 499);
    expect(t.sampleFrameRate()).toBeUndefined();
    run(w, 1);
    expect(t.sampleFrameRate()).toBe(50);
  });

  it('a frame in flight from a stopped loop neither counts nor re-arms', () => {
    const w = mkWorld();
    const t = new UiTracker({ ...w.env, cancelAnimationFrame: undefined });
    const off = t.on('frameRate', () => {});
    off(); // loop stopped, one frame callback still queued
    const before = w.env.requestAnimationFrame.mock.calls.length;
    w.frame();
    expect(w.env.requestAnimationFrame.mock.calls.length).toBe(before);
  });

  it('starts nothing while hidden, without rAF, or without a visibility source; releases on unsubscribe', () => {
    const hidden = mkWorld({ visible: false });
    new UiTracker(hidden.env).on('frameRate', () => {});
    expect(hidden.env.scheduler.setInterval).not.toHaveBeenCalled();
    expect(hidden.doc.count('visibilitychange')).toBe(1);
    const noRaf = mkWorld();
    new UiTracker({ ...noRaf.env, requestAnimationFrame: undefined }).on('frameRate', () => {});
    expect(noRaf.doc.total()).toBe(0);
    const noDoc = mkWorld();
    new UiTracker({ ...noDoc.env, document: {} }).on('frameRate', () => {});
    expect(noDoc.env.requestAnimationFrame).not.toHaveBeenCalled();
    const w = mkWorld();
    const off = new UiTracker(w.env).on('frameRate', () => {});
    off();
    expect(w.doc.total()).toBe(0);
    expect(w.env.cancelAnimationFrame).toHaveBeenCalled();
    expect(w.env.scheduler.clearInterval).toHaveBeenCalled();
  });

  it('rolls back a start whose clock throws, reports it, and can start again', () => {
    const w = mkWorld();
    const errors: unknown[] = [];
    let broken = true;
    const t = new UiTracker(
      {
        ...w.env,
        now: () => {
          if (broken) throw new Error('clock');
          return 0;
        },
      },
      (e) => errors.push(e),
    );
    t.on('frameRate', () => {});
    expect(errors).toHaveLength(1);
    broken = false;
    w.doc.fire('visibilitychange');
    expect(w.env.scheduler.setInterval).toHaveBeenCalledTimes(1);
  });

  it('reports a throwing clock at a tick and skips the window; a throwing rAF re-arm is reported', () => {
    const w = mkWorld();
    const errors: unknown[] = [];
    let broken = false;
    let armFails = false;
    const t = new UiTracker(
      {
        ...w.env,
        now: () => {
          if (broken) throw new Error('clock');
          return 0;
        },
        requestAnimationFrame: (cb: (t: number) => void) => {
          if (armFails) throw new Error('raf');
          return w.env.requestAnimationFrame(cb);
        },
      },
      (e) => errors.push(e),
    );
    t.on('frameRate', () => {});
    broken = true;
    w.tick();
    expect(errors).toHaveLength(1);
    armFails = true;
    w.frame();
    expect(errors).toHaveLength(2);
  });

  it('uses the default scheduler and clock when none are injected, and tolerates a failing clearInterval/cancel', () => {
    vi.useFakeTimers();
    try {
      const w = mkWorld();
      const t = new UiTracker({
        ...w.env,
        scheduler: undefined,
        now: undefined,
        intervalMs: 50,
        cancelAnimationFrame: () => {
          throw new Error('cancel');
        },
      });
      const got: number[] = [];
      const off = t.on('frameRate', (f) => got.push(f));
      for (let i = 0; i < 4; i++) {
        w.frame();
        vi.advanceTimersByTime(10);
      }
      vi.advanceTimersByTime(10);
      expect(got).toEqual([100]); // one frame interval of 10 ms
      expect(() => off()).not.toThrow();
      const t2 = new UiTracker({
        ...w.env,
        scheduler: {
          setInterval: () => 1,
          clearInterval: () => {
            throw new Error('clear');
          },
        },
      });
      const off2 = t2.on('frameRate', () => {});
      expect(() => off2()).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to Date.now when performance.now is absent', () => {
    vi.useFakeTimers();
    const perf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
    Object.defineProperty(globalThis, 'performance', { value: undefined, configurable: true });
    try {
      const w = mkWorld();
      const t = new UiTracker({ ...w.env, scheduler: undefined, now: undefined, intervalMs: 100 });
      const got: number[] = [];
      t.on('frameRate', (f) => got.push(f));
      for (let i = 0; i < 4; i++) {
        w.frame();
        vi.advanceTimersByTime(20);
      }
      vi.advanceTimersByTime(20);
      expect(got).toEqual([50]);
    } finally {
      if (perf !== undefined) Object.defineProperty(globalThis, 'performance', perf);
      vi.useRealTimers();
    }
  });
});

describe('UiTracker failure isolation', () => {
  it('guards every read: a hostile env is reported, nothing throws', () => {
    const errors: unknown[] = [];
    const boom = (): never => {
      throw new Error('hostile');
    };
    const hostile = {
      get window() {
        return boom();
      },
      get screen() {
        return boom();
      },
      get matchMedia() {
        return boom();
      },
    } as unknown as UiEnv;
    const t = new UiTracker(hostile, (e) => errors.push(e));
    for (const s of [
      'orientation',
      'screenSize',
      'viewport',
      'colorScheme',
      'displayMode',
    ] as const) {
      expect(t.current(s)).toBeUndefined();
    }
    expect(errors).toHaveLength(3); // the three hostile fields, reported once at the copy
    for (const s of [
      'orientation',
      'screenSize',
      'viewport',
      'colorScheme',
      'reducedMotion',
      'displayMode',
    ] as const) {
      expect(() => t.on(s, () => {})).not.toThrow();
    }
  });

  it('guards the inner reads (getters on the window/screen/orientation/query list) and a throwing matchMedia call', () => {
    const errors: unknown[] = [];
    const boom = (): never => {
      throw new Error('hostile');
    };
    const t = new UiTracker(
      {
        window: {
          get devicePixelRatio() {
            return boom();
          },
          get innerWidth() {
            return boom();
          },
          get innerHeight() {
            return boom();
          },
        },
        screen: {
          get width() {
            return boom();
          },
          get height() {
            return boom();
          },
          orientation: {
            get type() {
              return boom();
            },
            get angle() {
              return boom();
            },
          },
        },
        matchMedia: boom,
      },
      (e) => errors.push(e),
    );
    for (const s of ['orientation', 'screenSize', 'viewport', 'colorScheme'] as const) {
      expect(t.current(s)).toBeUndefined();
    }
    expect(errors.length).toBeGreaterThanOrEqual(7);
    const t2 = new UiTracker(
      {
        matchMedia: () => ({
          get matches() {
            return boom();
          },
        }),
      },
      (e) => errors.push(e),
    );
    expect(t2.current('colorScheme')).toBeUndefined();
  });

  it('a throwing onError never escapes (read, DOM listener, and attach paths)', () => {
    const w = mkWorld();
    const t = new UiTracker(
      {
        ...w.env,
        window: Object.assign(mkTarget(), {
          devicePixelRatio: 1,
          addEventListener: () => {
            throw new Error('attach');
          },
        }) as never,
      },
      () => {
        throw new Error('reporter');
      },
    );
    expect(() => t.on('screenSize', () => {})).not.toThrow();
    const w2 = mkWorld();
    const t2 = new UiTracker(w2.env, () => {
      throw new Error('reporter');
    });
    t2.on('orientation', () => {
      throw new Error('consumer');
    });
    w2.orientation.angle = 90;
    expect(() => w2.win.fire('orientationchange')).not.toThrow();
    // a throwing read inside a DOM listener is reported, not thrown
    t2.on('viewport', () => {});
    Object.defineProperty(w2.win, 'innerWidth', {
      get() {
        throw new Error('read');
      },
    });
    expect(() => w2.win.fire('resize')).not.toThrow();
    // a listener body that itself throws (screen getter in refresh) is caught by the wrapper
    const t3 = new UiTracker(w2.env, () => {});
    t3.on('screenSize', () => {});
    expect(() => w2.win.fire('resize')).not.toThrow();
  });

  it('the guarded wrapper reports a throw from inside the listener body', () => {
    const w = mkWorld();
    const errors: unknown[] = [];
    const t = new UiTracker(w.env, (e) => errors.push(e));
    t.on('colorScheme', () => {});
    const d = q(w, '(prefers-color-scheme: dark)');
    d.fire('change', null); // event.matches on null throws inside the guarded listener
    expect(errors).toHaveLength(1);
  });

  it('removal failures are swallowed and do not leak the other listeners', () => {
    const w = mkWorld();
    const removed: string[] = [];
    const win = {
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: (type: string) => {
        removed.push(type);
        throw new Error('remove');
      },
    };
    const t = new UiTracker({ ...w.env, window: win });
    const off = t.on('orientation', () => {});
    expect(() => off()).not.toThrow();
    expect(removed).toEqual(['orientationchange']);
  });
});

describe('UiTracker reset and listener hooks', () => {
  it('reset releases everything (listeners, timers) and forgets baselines', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    t.on('frameRate', () => {});
    t.on('orientation', () => {});
    t.reset();
    expect(w.doc.total() + w.win.total() + w.orientation.total()).toBe(0);
    expect(w.env.scheduler.clearInterval).toHaveBeenCalled();
  });

  it('onAny and once participate in per-stage activation', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const off = t.onAny(() => {});
    expect(w.win.count('resize')).toBe(1);
    expect(w.doc.count('visibilitychange')).toBe(1);
    off();
    expect(w.win.total()).toBe(0);
    const offOnce = t.once('viewport', () => {});
    expect(w.win.count('resize')).toBe(1);
    offOnce();
    expect(w.win.count('resize')).toBe(0);
  });
});

describe('uiTrackerFor registry + rebind', () => {
  it('is a singleton per window; latest onError wins; env merges not drops', () => {
    const w = mkWorld();
    const first: unknown[] = [];
    const second: unknown[] = [];
    const a = uiTrackerFor({ window: w.win }, (e) => first.push(e));
    const b = uiTrackerFor({ window: w.win, screen: w.screen }, (e) => second.push(e));
    expect(a).toBe(b);
    expect(b.current('screenSize')).toEqual({ width: 1000, height: 2000, dpr: 2 });
    const c = uiTrackerFor({ window: w.win }); // partial relaunch: keeps screen and the reporter
    expect(c.current('screenSize')).toBeDefined();
    resetUiTracker({ window: w.win });
    expect(uiTrackerFor({ window: w.win })).not.toBe(a);
  });

  it('rebind of an attached tracker re-attaches the changed source to the new object', () => {
    const w = mkWorld();
    const t = uiTrackerFor({ window: w.win, screen: w.screen });
    const got: unknown[] = [];
    t.on('screenSize', (s) => got.push(s));
    const screen2 = Object.assign(mkTarget(), { width: 4, height: 6 });
    uiTrackerFor({ window: w.win, screen: screen2 });
    expect(w.screen.count('change')).toBe(0);
    expect(screen2.count('change')).toBe(1);
    screen2.width = 5;
    screen2.fire('change');
    expect(got).toEqual([{ width: 5, height: 6, dpr: 2 }]);
    uiTrackerFor({ window: w.win, screen: screen2 }); // identical env: nothing re-attached
    expect(screen2.count('change')).toBe(1);
    resetUiTracker({ window: w.win });
    expect(screen2.count('change')).toBe(0);
  });

  it('keys on the screen without a window, and privately on a bare env', () => {
    const screen = Object.assign(mkTarget(), { width: 1, height: 1 });
    expect(uiTrackerFor({ screen })).toBe(uiTrackerFor({ screen }));
    resetUiTracker({ screen });
    const env = {};
    expect(uiTrackerFor(env)).toBe(uiTrackerFor(env));
    expect(uiTrackerFor({})).not.toBe(uiTrackerFor({}));
    resetUiTracker(env);
  });

  it('keying survives a throwing window/screen read (reported)', () => {
    const errors: unknown[] = [];
    const env = {
      get window(): never {
        throw new Error('w');
      },
      get screen(): never {
        throw new Error('s');
      },
    } as unknown as UiEnv;
    expect(uiTrackerFor(env, (e) => errors.push(e))).toBeInstanceOf(UiTracker);
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe('UiTracker review fixes', () => {
  const mkScheduler = () => {
    const cbs: Array<() => void> = [];
    const cleared: number[] = [];
    return {
      cbs,
      cleared,
      scheduler: {
        setInterval: (cb: () => void) => cbs.push(cb) - 1,
        clearInterval: (h: unknown) => void cleared.push(h as number),
      },
    };
  };

  it('a rebind that swaps the scheduler clears the OLD interval on the OLD scheduler and runs one interval', () => {
    const w = mkWorld();
    const a = mkScheduler();
    const b = mkScheduler();
    const t = uiTrackerFor({ ...w.env, scheduler: a.scheduler });
    const got: number[] = [];
    t.on('frameRate', (f) => got.push(f));
    expect(a.cbs).toHaveLength(1);
    uiTrackerFor({ window: w.win, scheduler: b.scheduler });
    expect(a.cleared).toEqual([0]); // cleared with the handle A handed out, on A
    expect(b.cleared).toEqual([]);
    expect(b.cbs).toHaveLength(1);
    frames(w, 25);
    a.cbs[0]?.(); // a stale tick from the old interval is ignored (loop guard)
    expect(got).toEqual([]);
    b.cbs[0]?.();
    expect(got).toEqual([50]);
    resetUiTracker({ window: w.win });
  });

  it('a stale interval whose clear failed never touches the live window', () => {
    const w = mkWorld();
    const cbs: Array<() => void> = [];
    const t = new UiTracker({
      ...w.env,
      scheduler: { setInterval: (cb) => cbs.push(cb), clearInterval: () => {} },
    });
    const got: number[] = [];
    const off = t.on('frameRate', (f) => got.push(f));
    off();
    t.on('frameRate', (f) => got.push(f));
    frames(w, 25);
    cbs[0]?.(); // old loop's tick: ignored
    expect(got).toEqual([]);
    cbs[1]?.();
    expect(got).toEqual([50]);
  });

  it('a tick from a loop stopped by a hidden page is ignored even when the clear is a no-op (running guard)', () => {
    const w = mkWorld();
    const cbs: Array<() => void> = [];
    const t = new UiTracker({
      ...w.env,
      scheduler: { setInterval: (cb) => cbs.push(cb), clearInterval: () => {} },
    });
    const got: number[] = [];
    t.on('frameRate', (f) => got.push(f)); // stays subscribed
    w.frame();
    w.doc.visibilityState = 'hidden';
    w.doc.fire('visibilitychange'); // the loop stops; the interval callback is still callable
    w.advance(1000);
    cbs[0]?.();
    expect(got).toEqual([]);
  });

  it('a stage whose re-read yields nothing forgets its baseline', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const got: unknown[] = [];
    const off = t.on('screenSize', (s) => got.push(s));
    off();
    w.screen.width = Number.NaN; // unreadable while nobody listens
    t.on('screenSize', (s) => got.push(s)); // baseline re-read: nothing -> forgotten
    w.screen.width = 1000; // back to the value the OLD baseline held
    w.win.fire('resize');
    expect(got).toEqual([{ width: 1000, height: 2000, dpr: 2 }]);
  });

  it('frameRate with a document that cannot deliver visibilitychange never starts a loop', () => {
    const w = mkWorld();
    new UiTracker({ ...w.env, document: { visibilityState: 'visible' } }).on('frameRate', () => {});
    expect(w.env.requestAnimationFrame).not.toHaveBeenCalled();
    expect(w.env.scheduler.setInterval).not.toHaveBeenCalled();
  });

  it('reset() forgets which stages were listened, so a later subscriber re-baselines', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const got: unknown[] = [];
    t.on('orientation', (s) => got.push(s)); // stays subscribed across the reset
    t.reset();
    t.on('viewport', () => {}); // any listener change re-syncs: orientation re-attaches
    w.win.fire('orientationchange'); // nothing moved
    expect(got).toEqual([]);
  });

  it('repeated uiTrackerFor calls with FRESH function closures do not reset a running fps window', () => {
    const w = mkWorld();
    const fresh = () => ({
      window: w.win,
      screen: w.screen,
      document: w.doc,
      scheduler: w.env.scheduler,
      matchMedia: (q: string) => w.env.matchMedia(q),
      requestAnimationFrame: (cb: (t: number) => void) => w.env.requestAnimationFrame(cb),
      cancelAnimationFrame: (h: number) => w.env.cancelAnimationFrame(h),
      now: () => w.env.now(),
    });
    const t = uiTrackerFor(fresh());
    const got: number[] = [];
    t.on('frameRate', (f) => got.push(f));
    frames(w, 10);
    uiTrackerFor(fresh());
    uiTrackerFor(fresh());
    expect(w.env.scheduler.setInterval).toHaveBeenCalledTimes(1);
    expect(w.env.scheduler.clearInterval).not.toHaveBeenCalled();
    frames(w, 15);
    w.tick();
    expect(got).toEqual([50]); // the window opened before the relaunches is the one that closed
    expect(w.doc.count('visibilitychange')).toBe(1);
    resetUiTracker({ window: w.win });
  });

  it('a rebind onto new sources re-baselines from them (no spurious announcement of the swap)', () => {
    const w = mkWorld();
    const t = uiTrackerFor({ window: w.win, screen: w.screen });
    const got: unknown[] = [];
    t.on('screenSize', (s) => got.push(s));
    const screen2 = Object.assign(mkTarget(), { width: 4, height: 6 });
    uiTrackerFor({ window: w.win, screen: screen2 });
    screen2.fire('change'); // nothing moved on the NEW screen
    expect(got).toEqual([]);
    resetUiTracker({ window: w.win });
  });

  it('a swapped function seam is used from then on (no re-attach)', () => {
    const w = mkWorld();
    const t = uiTrackerFor({ window: w.win, screen: w.screen });
    t.on('colorScheme', () => {});
    const swapped = vi.fn(() => ({ matches: true }));
    uiTrackerFor({ window: w.win, matchMedia: swapped });
    expect(t.current('colorScheme')).toEqual({ dark: true });
    resetUiTracker({ window: w.win });
  });

  it('a stage that gains its first listener re-baselines even when its source is attached for a sibling', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    t.on('orientation', () => {}); // the orientation source is attached; screenSize is NOT being computed
    w.screen.width = 1;
    w.win.fire('orientationchange');
    const sizes: unknown[] = [];
    t.on('screenSize', (s) => sizes.push(s)); // baseline is now width 1
    w.screen.width = 1000; // back to the value it had before the first listener
    w.win.fire('orientationchange');
    expect(sizes).toEqual([{ width: 1000, height: 2000, dpr: 2 }]);
  });

  it('screenSize/viewport siblings on the shared resize source re-baseline too', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    t.on('screenSize', () => {});
    w.win.innerWidth = 500;
    w.win.fire('resize'); // viewport has no listener: not computed
    const views: unknown[] = [];
    t.on('viewport', (v) => views.push(v));
    w.win.innerWidth = 800;
    w.win.fire('resize');
    expect(views).toEqual([{ width: 800, height: 600 }]);
  });

  it('a stage without listeners is not even read on an event of a sibling source', () => {
    const w = mkWorld();
    const reads = vi.fn(() => 600);
    Object.defineProperty(w.win, 'innerHeight', { get: reads });
    const t = new UiTracker(w.env);
    t.on('screenSize', () => {});
    const before = reads.mock.calls.length;
    w.win.devicePixelRatio = 3;
    w.win.fire('resize');
    expect(reads.mock.calls.length).toBe(before);
  });

  it('displayMode is omitted when a query failed and none of the answered ones matched', () => {
    const w = mkWorld();
    let failing = true;
    const t = new UiTracker({
      matchMedia: (q) => {
        if (failing && q.includes('standalone')) throw new Error('q');
        return w.env.matchMedia(q);
      },
    });
    expect(t.current('displayMode')).toBeUndefined();
    q(w, '(display-mode: fullscreen)').matches = true;
    expect(t.current('displayMode')).toEqual({ mode: 'fullscreen' });
    failing = false;
    q(w, '(display-mode: fullscreen)').matches = false;
    expect(t.current('displayMode')).toEqual({ mode: 'browser' });
  });

  it('only a visible document runs the frame loop (prerender / missing state do not)', () => {
    for (const state of ['prerender', 'hidden', undefined]) {
      const w = mkWorld();
      Object.assign(w.doc, { visibilityState: state });
      new UiTracker(w.env).on('frameRate', () => {});
      expect(w.env.scheduler.setInterval).not.toHaveBeenCalled();
      expect(w.doc.count('visibilitychange')).toBe(1); // still gated on later changes
    }
  });

  it('latest onError wins; a relaunch without one keeps it', () => {
    const w = mkWorld();
    const first: unknown[] = [];
    const second: unknown[] = [];
    const win = mkTarget();
    Object.defineProperty(win, 'devicePixelRatio', {
      get(): never {
        throw new Error('dpr');
      },
    });
    const t = uiTrackerFor({ window: win, screen: w.screen }, (e) => first.push(e));
    t.current('screenSize');
    expect(first).toHaveLength(1);
    uiTrackerFor({ window: win }, (e) => second.push(e));
    t.current('screenSize');
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    uiTrackerFor({ window: win }); // undefined onError keeps the second
    t.current('screenSize');
    expect(second).toHaveLength(2);
    resetUiTracker({ window: win });
  });
});

describe('UiTracker sampleFrameRate (issue #396)', () => {
  it('never answers NaN for a non-finite clock', () => {
    const w = mkWorld();
    let broken: number | undefined;
    const t = new UiTracker({ ...w.env, now: () => broken ?? w.env.now() });
    const got: number[] = [];
    t.on('frameRate', (f) => got.push(f));
    frames(w, 25);
    broken = Number.NaN;
    expect(t.sampleFrameRate()).toBeUndefined();
    w.tick();
    broken = Number.POSITIVE_INFINITY; // would otherwise rate as a measured 0
    expect(t.sampleFrameRate()).toBeUndefined();
    w.tick();
    expect(got).toEqual([]);
    broken = undefined;
    w.tick();
    expect(got).toEqual([50]); // the window survived the bad readings
  });

  it('rates the frames of the partial window so far, without consuming it', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    const got: number[] = [];
    t.on('frameRate', (f) => got.push(f));
    frames(w, 26);
    expect(t.sampleFrameRate()).toBe(50);
    expect(got).toEqual([]);
    frames(w, 12, 40);
    w.tick();
    expect(got).toEqual([37.8]); // the window is intact: 37 intervals from 20 to 1000
  });

  it('is undefined for a too-short window, before any frame, while hidden and with no loop', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    expect(t.sampleFrameRate()).toBeUndefined(); // no subscriber: no loop
    t.on('frameRate', () => {});
    w.advance(900);
    expect(t.sampleFrameRate()).toBeUndefined(); // no frame yet (stall or no rAF): nothing to rate
    w.advance(-900);
    frames(w, 24);
    w.advance(39); // 499 ms of frames: one millisecond short of the minimum
    expect(t.sampleFrameRate()).toBeUndefined();
    w.advance(1);
    expect(t.sampleFrameRate()).toBe(50);
    w.doc.visibilityState = 'hidden';
    w.doc.fire('visibilitychange');
    expect(t.sampleFrameRate()).toBeUndefined();
  });

  it('answers 0 for a window that had frames before and none since (a real stall), like the tick', () => {
    const w = mkWorld();
    const t = new UiTracker(w.env);
    t.on('frameRate', () => {});
    run(w, 1_000);
    w.win.fire('keydown', { timeStamp: w.time() });
    w.advance(500);
    expect(t.sampleFrameRate()).toBe(0);
  });

  it('skips an unreadable clock and a zero-length window', () => {
    const w = mkWorld();
    let boom = false;
    const onError = vi.fn();
    const t = new UiTracker(
      {
        ...w.env,
        now: () => {
          if (boom) throw new Error('clock');
          return 0;
        },
      },
      onError,
    );
    t.on('frameRate', () => {});
    w.frame();
    expect(t.sampleFrameRate()).toBeUndefined(); // elapsed 0
    boom = true;
    expect(t.sampleFrameRate()).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
