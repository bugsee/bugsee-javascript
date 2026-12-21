import { describe, expect, it } from 'vitest';
import { type ClsAttribution, MAX_CLS_SOURCES, onCLS } from './cls';
import type { PerformanceEntryLike, WebVitalsEnv } from './env';
import type { Metric } from './metric';

const shift = (startTime: number, value: number, hadRecentInput = false): PerformanceEntryLike =>
  ({ name: '', entryType: 'layout-shift', startTime, duration: 0, value, hadRecentInput }) as never;

function fakeShiftObserver() {
  const instances: FakePO[] = [];
  class FakePO {
    static supportedEntryTypes = ['layout-shift'];
    readonly cb: (list: { getEntries(): PerformanceEntryLike[] }) => void;
    constructor(cb: (list: { getEntries(): PerformanceEntryLike[] }) => void) {
      this.cb = cb;
      instances.push(this);
    }
    pending: PerformanceEntryLike[] = [];
    observe() {}
    disconnect() {}
    takeRecords(): PerformanceEntryLike[] {
      const p = this.pending;
      this.pending = [];
      return p;
    }
    emit(entries: PerformanceEntryLike[]) {
      this.cb({ getEntries: () => entries });
    }
  }
  return { Ctor: FakePO as never, instances };
}

function fakeWindow() {
  const listeners = new Map<string, (() => void)[]>();
  return {
    addEventListener: (type: string, l: () => void) => {
      (listeners.get(type) ?? listeners.set(type, []).get(type))?.push(l);
    },
    emit: (type: string) => {
      for (const l of listeners.get(type) ?? []) l();
    },
  };
}

// Emit the shifts, then finalize via pagehide; return the single reported CLS value.
function clsOf(shifts: PerformanceEntryLike[]): number | undefined {
  const { Ctor, instances } = fakeShiftObserver();
  const win = fakeWindow();
  const env: WebVitalsEnv = {
    PerformanceObserver: Ctor,
    performance: { now: () => 0, getEntriesByType: () => [] },
    queueMicrotask: (cb) => cb(),
    window: win as never,
  };
  const seen: Metric[] = [];
  onCLS(env, (m) => seen.push(m));
  if (shifts.length > 0) instances[0]?.emit(shifts);
  win.emit('pagehide');
  return seen.at(-1)?.value;
}

describe('onCLS', () => {
  it('sums shifts within one session window (≤1s gap, ≤5s total)', () => {
    // gaps 500 + 400 (<1s), window 900 (<5s) → one session of 0.3
    expect(clsOf([shift(0, 0.1), shift(500, 0.1), shift(900, 0.1)])).toBeCloseTo(0.3);
  });

  it('drops shifts that followed recent input (hadRecentInput)', () => {
    expect(clsOf([shift(0, 0.1), shift(100, 0.5, true), shift(200, 0.1)])).toBeCloseTo(0.2);
  });

  it('starts a NEW window when the gap is >= 1s, taking the LARGEST window (not the sum)', () => {
    // session A = 0.1+0.1 = 0.2; then a 2s gap → session B = 0.1. CLS = max(0.2, 0.1) = 0.2 (total 0.4).
    expect(clsOf([shift(0, 0.1), shift(500, 0.1), shift(2500, 0.1)])).toBeCloseTo(0.2);
  });

  it('splits at a gap of EXACTLY 1s (the gap boundary is strict <1000)', () => {
    // gap 0→1000 is exactly 1000ms → NOT < 1000 → a new window → CLS = max(0.1, 0.1) = 0.1, not 0.2.
    expect(clsOf([shift(0, 0.1), shift(1000, 0.1)])).toBeCloseTo(0.1);
  });

  it('splits at a window age of EXACTLY 5s (the window boundary is strict <5000)', () => {
    // shifts every 900ms (gaps <1s); at t=5000 the window-from-first is exactly 5000 → NOT < 5000 → new
    // window. window 1 = t0..t4500 (6 shifts → 0.6); t5000 opens a new window (0.1) → CLS = 0.6, not 0.7.
    const shifts = [0, 900, 1800, 2700, 3600, 4500, 5000].map((t) => shift(t, 0.1));
    expect(clsOf(shifts)).toBeCloseTo(0.6);
  });

  /**
   * A ZERO-valued shift does not open a session window.
   *
   * `sessionValue` doubles as the "is a window open?" flag, and the two questions only come apart when an
   * open window sums to exactly 0 — which a `value: 0` layout-shift entry produces. The distinction is
   * invisible in the reported value (0 + v == v either way); it shows up in WHERE THE 5s CLOCK STARTS,
   * because a window that never really opened must not age from the zero shift. web-vitals guards this
   * the same way, so this is also the parity check with the reference implementation.
   */
  it('does not open a session window on a zero-valued shift', () => {
    // t=0 value 0 (opens nothing) → the real window starts at t=500 and is 4500ms old at t=5000, so every
    // shift joins: 6 x 0.1 = 0.6. Aging from t=0 instead would hit exactly 5000 at the last shift, split
    // the window, and report 0.5.
    const shifts = [shift(0, 0), ...[500, 1400, 2300, 3200, 4100, 5000].map((t) => shift(t, 0.1))];
    expect(clsOf(shifts)).toBeCloseTo(0.6);
  });

  it('keeps the largest window when a later window is bigger', () => {
    // A = 0.2 ; gap ; B = 0.5  → CLS = 0.5
    expect(clsOf([shift(0, 0.1), shift(500, 0.1), shift(3000, 0.3), shift(3500, 0.2)])).toBeCloseTo(
      0.5,
    );
  });

  it('does not double-report when the page hides twice (bindReporter delta-dedup)', () => {
    const { Ctor, instances } = fakeShiftObserver();
    const win = fakeWindow();
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: { now: () => 0, getEntriesByType: () => [] },
      queueMicrotask: (cb) => cb(),
      window: win as never,
    };
    const seen: Metric[] = [];
    onCLS(env, (m) => seen.push(m));
    instances[0]?.emit([shift(0, 0.1)]);
    win.emit('pagehide'); // first finalize → exactly one report
    win.emit('pagehide'); // second hidden: value unchanged → delta 0 → callback suppressed
    expect(seen).toHaveLength(1);
    expect(seen[0]?.value).toBeCloseTo(0.1);
  });

  it('reports a CLS of 0 for a shift-free page (CLS initializes to 0)', () => {
    expect(clsOf([])).toBe(0);
  });

  it('drains pending shifts via takeRecords() on finalize', () => {
    const { Ctor, instances } = fakeShiftObserver();
    const win = fakeWindow();
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: { now: () => 0, getEntriesByType: () => [] },
      queueMicrotask: (cb) => cb(),
      window: win as never,
    };
    const seen: Metric[] = [];
    onCLS(env, (m) => seen.push(m));
    instances[0]?.emit([shift(0, 0.1)]);
    if (instances[0]) instances[0].pending = [shift(200, 0.2)]; // delivered only via takeRecords()
    win.emit('pagehide');
    expect(seen.at(-1)?.value).toBeCloseTo(0.3); // 0.1 + the drained 0.2 (same window)
  });

  it('does nothing (no throw) without a PerformanceObserver', () => {
    const seen: Metric[] = [];
    expect(() => onCLS({ window: fakeWindow() as never }, (m) => seen.push(m))).not.toThrow();
    expect(seen).toEqual([]);
  });
});

describe('onCLS attribution', () => {
  const rect = (w: number, h: number) => ({ width: w, height: h });
  const src = (node: unknown, prev = rect(1, 1), cur = rect(1, 1)) => ({
    node,
    previousRect: prev,
    currentRect: cur,
  });
  const shiftWith = (
    startTime: number,
    value: number,
    sources?: unknown[],
    hadRecentInput = false,
  ) =>
    ({
      ...shift(startTime, value, hadRecentInput),
      ...(sources !== undefined ? { sources } : {}),
    }) as never as PerformanceEntryLike;

  function run(
    shifts: PerformanceEntryLike[],
    describeNode?: (n: unknown) => string | undefined,
    batches?: PerformanceEntryLike[][],
  ) {
    const { Ctor, instances } = fakeShiftObserver();
    const win = fakeWindow();
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: { now: () => 0, getEntriesByType: () => [] },
      queueMicrotask: (cb) => cb(),
      window: win as never,
      ...(describeNode !== undefined ? { describeNode } : {}),
    };
    const got: { metric: Metric; attribution: ClsAttribution | undefined }[] = [];
    onCLS(env, (metric, attribution) => got.push({ metric, attribution }));
    for (const b of batches ?? [shifts]) instances[0]?.emit(b);
    win.emit('pagehide');
    return got.at(-1);
  }
  const label = (n: unknown) => (n as { l: string }).l;

  it('attributes the LARGEST shift of the WORST window, naming the nodes largest-area first', () => {
    const small = { l: 'div.small' };
    const big = { l: 'img#banner' };
    const mid = { l: 'p.mid' };
    const r = run(
      [
        shiftWith(0, 0.05, [src({ l: 'span.early' })]),
        shiftWith(100, 0.2, [
          src(small, rect(2, 2), rect(2, 2)),
          src(big, rect(10, 10), rect(20, 20)),
          src(mid, rect(5, 5), rect(5, 5)),
        ]),
        shiftWith(200, 0.1, [src({ l: 'x' })]),
      ],
      label,
    );
    expect(r?.metric.value).toBeCloseTo(0.35);
    expect(r?.attribution).toEqual({
      largestShiftValue: 0.2,
      largestShiftTime: 100,
      largestShiftSources: ['img#banner', 'p.mid', 'div.small'],
    });
  });

  it('ignores a larger shift in a SMALLER window and resets the largest shift on a new window', () => {
    const r = run(
      [
        shiftWith(0, 0.1, [src({ l: 'a' })]),
        shiftWith(100, 0.1, [src({ l: 'b' })]), // window 1 = 0.2, largest tie → first (a)
        shiftWith(5000, 0.15, [src({ l: 'c' })]), // window 2 = 0.15: bigger single shift, smaller window
      ],
      label,
    );
    expect(r?.metric.value).toBeCloseTo(0.2);
    expect(r?.attribution?.largestShiftSources).toEqual(['a']);
    expect(r?.attribution?.largestShiftValue).toBe(0.1);
  });

  it('a later window takes over attribution only when it beats the best, using ITS largest shift', () => {
    const r = run(
      [
        shiftWith(0, 0.1, [src({ l: 'old' })]),
        shiftWith(3000, 0.05, [src({ l: 'n1' })]),
        shiftWith(3100, 0.2, [src({ l: 'n2' })]),
      ],
      label,
    );
    expect(r?.metric.value).toBeCloseTo(0.25);
    expect(r?.attribution).toMatchObject({
      largestShiftValue: 0.2,
      largestShiftTime: 3100,
      largestShiftSources: ['n2'],
    });
  });

  it("a new window forgets the previous window's largest shift, even when that was larger", () => {
    const r = run(
      [
        shiftWith(0, 0.1, [src({ l: 'old-big' })]),
        shiftWith(3000, 0.04, [src({ l: 'n0' })]),
        shiftWith(3100, 0.04, [src({ l: 'n1' })]),
        shiftWith(3200, 0.04, [src({ l: 'n2' })]),
      ],
      label,
    );
    expect(r?.metric.value).toBeCloseTo(0.12); // window 2 beats window 1 (0.1)
    expect(r?.attribution).toMatchObject({ largestShiftValue: 0.04, largestShiftSources: ['n0'] });
  });

  it('a shifts split across observer batches attributes identically', () => {
    const r = run([], label, [
      [shiftWith(0, 0.05, [src({ l: 'a' })])],
      [shiftWith(100, 0.3, [src({ l: 'b' })])],
    ]);
    expect(r?.attribution?.largestShiftSources).toEqual(['b']);
  });

  it('caps the sources at MAX_CLS_SOURCES', () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      src({ l: `n${i}` }, rect(1, 1), rect(i + 1, 1)),
    );
    const r = run([shiftWith(0, 0.2, many)], label);
    expect(r?.attribution?.largestShiftSources).toEqual(['n8', 'n7', 'n6', 'n5', 'n4']);
    expect(MAX_CLS_SOURCES).toBe(5);
  });

  it('skips detached (null node) sources and labels that are empty or throw', () => {
    const r = run(
      [
        shiftWith(0, 0.2, [
          src(null),
          src(undefined),
          src({ l: '' }),
          src({ l: 'boom' }),
          src({ l: 'ok' }),
        ]),
      ],
      (n) => {
        const l = (n as { l: string }).l;
        if (l === 'boom') throw new Error('invalid selector');
        return l === '' ? undefined : l;
      },
    );
    expect(r?.attribution?.largestShiftSources).toEqual(['ok']);
    expect(r?.metric.value).toBeCloseTo(0.2);
  });

  it('a source that cannot be labelled does not use up one of the capped slots', () => {
    const unlabellable = Array.from({ length: 5 }, (_, i) =>
      src({ l: '' }, rect(1, 1), rect(100 + i, 1)),
    ); // largest areas, but no label (e.g. a Text node)
    const real = Array.from({ length: 5 }, (_, i) =>
      src({ l: `n${i}` }, rect(1, 1), rect(i + 1, 1)),
    );
    const r = run([shiftWith(0, 0.2, [...unlabellable, ...real])], label);
    expect(r?.attribution?.largestShiftSources).toEqual(['n4', 'n3', 'n2', 'n1', 'n0']);
  });

  it('never hands a detached (null / undefined) node to the describer', () => {
    const seen: unknown[] = [];
    run([shiftWith(0, 0.2, [src(null), src(undefined), src({ l: 'a' })])], (n) => {
      seen.push(n);
      return 'label';
    });
    expect(seen).toEqual([{ l: 'a' }]);
  });

  it('caps a very long label', () => {
    const r = run([shiftWith(0, 0.2, [src({})])], () => 'z'.repeat(2000));
    expect(r?.attribution?.largestShiftSources?.[0]).toHaveLength(512);
  });

  it('treats missing / non-numeric rect sizes as 0 and still names the node', () => {
    const r = run(
      [
        shiftWith(0, 0.2, [
          { node: { l: 'a' } },
          { node: { l: 'b' }, currentRect: { width: 'x' as never, height: 3 } },
          { node: { l: 'c' }, previousRect: rect(2, 2) },
        ]),
      ],
      label,
    );
    expect(r?.attribution?.largestShiftSources).toEqual(['c', 'a', 'b']);
  });

  it('is value-only where LayoutShiftAttribution is unsupported (no sources) or no describer is injected', () => {
    const noSources = run([shiftWith(7, 0.2)], label);
    expect(noSources?.attribution).toEqual({
      largestShiftValue: 0.2,
      largestShiftTime: 7,
      largestShiftSources: [],
    });
    const notArray = run([shiftWith(7, 0.2, 'nope' as never)], label);
    expect(notArray?.attribution?.largestShiftSources).toEqual([]);
    const noDescriber = run([shiftWith(7, 0.2, [src({ l: 'a' })])]);
    expect(noDescriber?.attribution?.largestShiftSources).toEqual([]);
  });

  it('does not attribute shifts that followed recent input', () => {
    const r = run(
      [
        shiftWith(0, 0.5, [src({ l: 'input-driven' })], true),
        shiftWith(10, 0.1, [src({ l: 'real' })]),
      ],
      label,
    );
    expect(r?.attribution?.largestShiftSources).toEqual(['real']);
  });

  it('does not retain DOM nodes: metric.entries hold node-free snapshots with the score data', () => {
    const node = { l: 'n' };
    const r = run([shiftWith(0, 0.2, [src(node)]), shiftWith(10, 0.1, [src(node)])], label);
    const entries = r?.metric.entries as unknown as Record<string, unknown>[];
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      entryType: 'layout-shift',
      startTime: 0,
      value: 0.2,
      hadRecentInput: false,
    });
    for (const e of entries) {
      expect(e).not.toHaveProperty('sources');
      expect(Object.values(e)).not.toContain(node);
    }
  });
});
