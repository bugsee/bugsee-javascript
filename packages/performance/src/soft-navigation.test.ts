import { describe, expect, it, vi } from 'vitest';
import { createSoftNavigationTracker, SOFT_NAV_MISSED_ATTRIBUTE } from './soft-navigation';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';

type Entry = PerformanceEntryLike & Record<string, unknown>;

function entry(over: Partial<Entry> = {}): Entry {
  return {
    name: 'https://app.test/next',
    entryType: 'soft-navigation',
    startTime: 1000,
    duration: 100,
    navigationType: 'push',
    presentationTime: 1090,
    paintTime: 1080,
    ...over,
  };
}

function setup(opts: { supported?: boolean; now?: number } = {}) {
  let now = opts.now ?? 500;
  let callback: ((list: { getEntries(): PerformanceEntryLike[] }) => void) | undefined;
  const disconnect = vi.fn();
  class FakeObserver {
    static supportedEntryTypes = opts.supported === false ? ['paint'] : ['soft-navigation'];
    constructor(cb: (list: { getEntries(): PerformanceEntryLike[] }) => void) {
      callback = cb;
    }
    observe = vi.fn();
    disconnect = disconnect;
    takeRecords = () => [];
  }
  const env = {
    PerformanceObserver: FakeObserver,
    performance: { now: () => now, getEntriesByType: () => [] },
  } as unknown as WebVitalsEnv;
  const scheduled: Array<{ cb: () => void; ms: number; id: number }> = [];
  const timer = {
    setTimeout: vi.fn((cb: () => void, ms: number) => {
      const id = scheduled.length + 1;
      scheduled.push({ cb, ms, id });
      return id;
    }),
    clearTimeout: vi.fn((id: unknown) => {
      const i = scheduled.findIndex((s) => s.id === id);
      if (i >= 0) scheduled.splice(i, 1);
    }),
  };
  const onMissed = vi.fn();
  const tracker = createSoftNavigationTracker(env, { timer, onMissed });
  return {
    tracker,
    onMissed,
    timer,
    disconnect,
    setNow: (n: number) => {
      now = n;
    },
    deliver: (...entries: Entry[]) => callback?.({ getEntries: () => entries }),
    fireGrace: () => {
      now += 1000; // the grace period elapses on the page's clock too
      const s = scheduled.shift();
      s?.cb();
    },
    pendingTimers: () => scheduled.length,
  };
}

const txn = () => {
  const attrs: Record<string, unknown> = {};
  return {
    attrs,
    setAttribute: (k: string, v: unknown) => {
      attrs[k] = v;
    },
  };
};

describe('createSoftNavigationTracker', () => {
  it('self-skips where soft-navigation entries are not supported', () => {
    expect(setup({ supported: false }).tracker).toBeUndefined();
  });

  it('self-skips without a usable clock', () => {
    const env = { PerformanceObserver: class {} } as unknown as WebVitalsEnv;
    expect(createSoftNavigationTracker(env)).toBeUndefined();
  });

  it('enriches the matching navigation with the browser start, lead, paint and type', () => {
    const s = setup();
    const t = txn();
    s.setNow(1030);
    s.tracker?.noteNavigation(t, 'https://app.test/next#frag');
    s.deliver(entry());
    expect(t.attrs).toEqual({
      'nav.soft_start_ms': 1000,
      'nav.soft_lead_ms': 30,
      'nav.soft_paint_ms': 90,
      'nav.soft_type': 'push',
    });
    expect(s.onMissed).not.toHaveBeenCalled();
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('falls back to paintTime, and omits paint/type when absent or malformed', () => {
    const s = setup();
    const a = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(a, 'https://app.test/next');
    s.deliver(entry({ presentationTime: undefined, navigationType: 'PUSH<script>' }));
    expect(a.attrs['nav.soft_paint_ms']).toBe(80);
    expect('nav.soft_type' in a.attrs).toBe(false);
    const b = txn();
    s.setNow(5010);
    s.tracker?.noteNavigation(b, 'https://app.test/other');
    s.deliver(
      entry({
        name: 'https://app.test/other',
        startTime: 5000,
        presentationTime: 4000,
        paintTime: undefined,
        navigationType: undefined,
      }),
    );
    expect(Object.keys(b.attrs).sort()).toEqual(['nav.soft_lead_ms', 'nav.soft_start_ms']);
  });

  it('matches against the page address when the navigation carries no href', () => {
    vi.stubGlobal('location', { href: 'https://app.test/next' });
    try {
      const s = setup();
      const t = txn();
      s.setNow(1010);
      s.tracker?.noteNavigation(t, undefined);
      s.deliver(entry());
      expect(t.attrs['nav.soft_start_ms']).toBe(1000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores a navigation whose address cannot be read', () => {
    vi.stubGlobal('location', undefined);
    try {
      const s = setup();
      const t = txn();
      s.setNow(1010);
      s.tracker?.noteNavigation(t, undefined);
      s.tracker?.noteNavigation(t, 'not a url');
      s.deliver(entry());
      expect(t.attrs).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('attaches nothing when the URL differs or the time is outside the entry window', () => {
    const s = setup();
    const wrongUrl = txn();
    const tooEarly = txn();
    const tooLate = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(wrongUrl, 'https://app.test/other');
    s.setNow(900);
    s.tracker?.noteNavigation(tooEarly, 'https://app.test/next');
    s.setNow(1200);
    s.tracker?.noteNavigation(tooLate, 'https://app.test/next');
    s.setNow(1100); // delivered at the end of the entry's own window
    s.deliver(entry());
    expect(wrongUrl.attrs).toEqual({});
    expect(tooEarly.attrs).toEqual({});
    expect(tooLate.attrs).toEqual({});
  });

  it('attaches nothing to either of two candidates (ambiguous), and is not counted missed', () => {
    const s = setup();
    const a = txn();
    const b = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(a, 'https://app.test/next');
    s.setNow(1040);
    s.tracker?.noteNavigation(b, 'https://app.test/next');
    s.deliver(entry());
    expect(a.attrs).toEqual({});
    expect(b.attrs).toEqual({});
    expect(s.pendingTimers()).toBe(0);
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('claims a navigation once: a second entry cannot enrich it again', () => {
    const s = setup();
    const t = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(t, 'https://app.test/next');
    s.deliver(entry());
    s.deliver(entry({ presentationTime: 1099 }));
    expect(t.attrs['nav.soft_paint_ms']).toBe(90);
    s.fireGrace();
    expect(s.tracker?.missedTotal()).toBe(1);
  });

  it('counts an unmatched entry as missed only after the grace period', () => {
    const s = setup();
    s.deliver(entry());
    expect(s.tracker?.missedTotal()).toBe(0);
    expect(s.timer.setTimeout).toHaveBeenCalledWith(expect.any(Function), 1000);
    s.fireGrace();
    expect(s.tracker?.missedTotal()).toBe(1);
    expect(s.onMissed).toHaveBeenCalledWith(1);
  });

  it('a navigation announced inside the grace period still matches (not missed)', () => {
    const s = setup();
    s.deliver(entry());
    const t = txn();
    s.setNow(1020);
    s.tracker?.noteNavigation(t, 'https://app.test/next');
    expect(t.attrs['nav.soft_start_ms']).toBe(1000);
    s.fireGrace();
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('does not judge entries that finished before it started watching', () => {
    const s = setup({ now: 5000 });
    s.deliver(entry({ startTime: 100, duration: 50 }));
    expect(s.pendingTimers()).toBe(0);
    s.fireGrace();
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('skips entries with an unusable start time or address', () => {
    const s = setup();
    s.deliver(entry({ startTime: Number.NaN }), entry({ name: 'nope' }));
    expect(s.pendingTimers()).toBe(0);
  });

  it('treats a missing duration as zero', () => {
    const s = setup();
    const t = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(t, 'https://app.test/next');
    s.deliver(entry({ duration: undefined }));
    expect(t.attrs['nav.soft_start_ms']).toBe(1000);
  });

  it('bounds its memory: old pending entries and navigations are evicted', () => {
    const s = setup();
    for (let i = 0; i < 40; i += 1) {
      s.deliver(entry({ name: `https://app.test/p${i}`, startTime: 1000 + i * 1000 }));
    }
    expect(s.tracker?.missedTotal()).toBe(8); // the cap pushed 8 out unjudged
    s.fireGrace();
    expect(s.tracker?.missedTotal()).toBe(40); // 8 pushed out of the full pending list + 32 that waited out the grace
    const first = txn();
    s.setNow(1000);
    s.tracker?.noteNavigation(first, 'https://app.test/first');
    for (let i = 0; i < 32; i += 1) {
      s.tracker?.noteNavigation(txn(), `https://app.test/n${i}`);
    }
    s.deliver(entry({ name: 'https://app.test/first', startTime: 990 }));
    expect(first.attrs).toEqual({});
  });

  it('dispose disconnects, cancels the grace timer and ignores later input', () => {
    const s = setup();
    s.deliver(entry());
    s.tracker?.dispose();
    expect(s.disconnect).toHaveBeenCalled();
    expect(s.timer.clearTimeout).toHaveBeenCalled();
    const t = txn();
    s.tracker?.noteNavigation(t, 'https://app.test/next');
    s.deliver(entry());
    expect(s.pendingTimers()).toBe(0);
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('a grace timer firing after dispose is inert', () => {
    const s = setup();
    s.deliver(entry());
    const cb = s.timer.setTimeout.mock.calls[0]?.[0] as () => void;
    s.tracker?.dispose();
    cb();
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('uses the global timer for the grace period by default', () => {
    vi.useFakeTimers();
    try {
      let cb: ((l: { getEntries(): PerformanceEntryLike[] }) => void) | undefined;
      class Obs {
        static supportedEntryTypes = ['soft-navigation'];
        constructor(c: typeof cb) {
          cb = c;
        }
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      const env = {
        PerformanceObserver: Obs,
        performance: (globalThis as unknown as { performance: unknown }).performance,
      } as unknown as WebVitalsEnv;
      const onMissed = vi.fn();
      const tracker = createSoftNavigationTracker(env, { onMissed });
      cb?.({ getEntries: () => [entry()] });
      vi.advanceTimersByTime(1000);
      expect(onMissed).toHaveBeenCalledWith(1);
      cb?.({ getEntries: () => [entry({ name: 'https://app.test/again' })] });
      tracker?.dispose(); // clears the pending grace timer through the default clearTimeout
      vi.advanceTimersByTime(5000);
      expect(onMissed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads no page address when the location getter throws', () => {
    vi.stubGlobal('location', undefined);
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    try {
      const s = setup();
      const t = txn();
      s.setNow(1010);
      s.tracker?.noteNavigation(t, undefined);
      s.deliver(entry());
      expect(t.attrs).toEqual({});
    } finally {
      Reflect.deleteProperty(globalThis, 'location');
      vi.unstubAllGlobals();
    }
  });

  it('tolerates a small clock slack around the window and clamps a negative lead to zero', () => {
    const s = setup();
    const inside = txn();
    s.setNow(960); // 40 ms before the interaction start: inside the slack
    s.tracker?.noteNavigation(inside, 'https://app.test/next');
    s.deliver(entry());
    expect(inside.attrs['nav.soft_lead_ms']).toBe(0);
    const outsideEarly = txn();
    const outsideLate = txn();
    const s2 = setup();
    s2.setNow(940); // 60 ms before: outside
    s2.tracker?.noteNavigation(outsideEarly, 'https://app.test/next');
    s2.setNow(1160); // 60 ms after the paint: outside
    s2.tracker?.noteNavigation(outsideLate, 'https://app.test/next');
    s2.setNow(1100);
    s2.deliver(entry());
    expect(outsideEarly.attrs).toEqual({});
    expect(outsideLate.attrs).toEqual({});
  });

  it('a navigation announced after the paint (an adapter) still claims the waiting entry inside the grace period', () => {
    const s = setup();
    s.setNow(1100);
    s.deliver(entry());
    const late = txn();
    s.setNow(1600); // 500 ms after delivery, well past the entry's own window
    s.tracker?.noteNavigation(late, 'https://app.test/next');
    expect(late.attrs['nav.soft_start_ms']).toBe(1000);
    const tooLate = txn();
    const s2 = setup();
    s2.setNow(1100);
    s2.deliver(entry());
    s2.setNow(2300); // beyond delivery + grace
    s2.tracker?.noteNavigation(tooLate, 'https://app.test/next');
    expect(tooLate.attrs).toEqual({});
  });

  it('a finished transaction is never written to, and as a same-address rival it makes the entry ambiguous', () => {
    const s = setup();
    const done = { ...txn(), isFinished: () => true };
    const live = { ...txn(), isFinished: () => false };
    s.setNow(1010);
    s.tracker?.noteNavigation(done, 'https://app.test/next');
    s.setNow(1040);
    s.tracker?.noteNavigation(live, 'https://app.test/next');
    s.setNow(1100);
    s.deliver(entry());
    expect(live.attrs).toEqual({}); // a finished same-address rival: the owner is unknowable
    expect(done.attrs).toEqual({});
    const s2 = setup();
    const onlyDone = { ...txn(), isFinished: () => true };
    s2.setNow(1010);
    s2.tracker?.noteNavigation(onlyDone, 'https://app.test/next');
    s2.setNow(1100);
    s2.deliver(entry());
    s2.fireGrace();
    expect(onlyDone.attrs).toEqual({});
    expect(s2.tracker?.missedTotal()).toBe(0); // the detector saw it, so it is not a disagreement
  });

  it('each entry gets its own full grace period, and the timer re-arms for later entries', () => {
    const s = setup();
    s.setNow(1000);
    s.deliver(entry({ name: 'https://app.test/one', startTime: 900 }));
    s.setNow(1600);
    s.deliver(entry({ name: 'https://app.test/two', startTime: 1500 }));
    s.setNow(2000);
    s.timer.setTimeout.mock.calls[0]?.[0]();
    expect(s.tracker?.missedTotal()).toBe(1); // only the first was due
    expect(s.timer.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 600);
    s.setNow(2600);
    s.timer.setTimeout.mock.calls[1]?.[0]();
    expect(s.tracker?.missedTotal()).toBe(2);
    s.deliver(entry({ name: 'https://app.test/three', startTime: 2500 }));
    s.setNow(3700);
    s.timer.setTimeout.mock.calls[2]?.[0]();
    expect(s.tracker?.missedTotal()).toBe(3); // the timer re-armed after it fired
  });

  it('a finished navigation vouches for one entry only', () => {
    const s = setup();
    s.setNow(1010);
    s.tracker?.noteNavigation({ ...txn(), isFinished: () => true }, 'https://app.test/next');
    s.setNow(1100);
    s.deliver(entry());
    s.deliver(entry());
    s.fireGrace();
    expect(s.tracker?.missedTotal()).toBe(1);
  });

  it('only lets a plain lowercase navigation type through, and rounds fractional times', () => {
    for (const bad of ['push<x', 'x<push', 'a'.repeat(17), 'push https://x.test', '']) {
      const s = setup();
      const t = txn();
      s.setNow(1010);
      s.tracker?.noteNavigation(t, 'https://app.test/next');
      s.deliver(entry({ navigationType: bad }));
      expect('nav.soft_type' in t.attrs).toBe(false);
    }
    const s = setup();
    const t = txn();
    s.setNow(1010.6);
    s.tracker?.noteNavigation(t, 'https://app.test/next');
    s.deliver(entry({ startTime: 1000.4, presentationTime: 1090.7, navigationType: 'traverse' }));
    expect(t.attrs).toMatchObject({
      'nav.soft_start_ms': 1000,
      'nav.soft_lead_ms': 10,
      'nav.soft_paint_ms': 90,
      'nav.soft_type': 'traverse',
    });
  });

  it('does not judge an entry that was already in progress when it started watching', () => {
    const s = setup({ now: 1050 });
    s.deliver(entry({ startTime: 1000, duration: 500 }));
    expect(s.pendingTimers()).toBe(0);
  });

  it('matches a navigation reported between the entry end and its delivery', () => {
    const s = setup();
    const t = txn();
    s.setNow(1300);
    s.tracker?.noteNavigation(t, 'https://app.test/next');
    s.deliver(entry()); // ends at 1100, delivered at 1300
    expect(t.attrs['nav.soft_start_ms']).toBe(1000);
  });

  it('counts an entry whose grace timer fires a few ms early', () => {
    const s = setup();
    s.deliver(entry());
    s.setNow(500 + 1000 - 3);
    s.timer.setTimeout.mock.calls[0]?.[0]();
    expect(s.tracker?.missedTotal()).toBe(1);
  });

  it('exposes the attribute name for the missed total', () => {
    expect(SOFT_NAV_MISSED_ATTRIBUTE).toBe('nav.soft_missed_total');
  });
});
