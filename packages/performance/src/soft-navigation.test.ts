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
  const onMissed = vi.fn();
  const tracker = createSoftNavigationTracker(env, { onMissed });
  return {
    tracker,
    onMissed,
    disconnect,
    setNow: (n: number) => {
      now = n;
    },
    deliver: (...entries: Entry[]) => callback?.({ getEntries: () => entries }),
  };
}

const txn = (finished = false) => {
  const attrs: Record<string, unknown> = {};
  return {
    attrs,
    isFinished: () => finished,
    setAttribute: (k: string, v: unknown) => {
      attrs[k] = v;
    },
  };
};

const NEXT = 'https://app.test/next';

describe('createSoftNavigationTracker', () => {
  it('self-skips where soft-navigation entries are not supported', () => {
    expect(setup({ supported: false }).tracker).toBeUndefined();
  });

  it('self-skips without a usable clock (missing, NaN or throwing), with a supporting observer', () => {
    class Obs {
      static supportedEntryTypes = ['soft-navigation'];
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    for (const performance of [
      undefined,
      { now: () => Number.NaN },
      {
        now: () => {
          throw new Error('swapped');
        },
      },
    ]) {
      const env = { PerformanceObserver: Obs, performance } as unknown as WebVitalsEnv;
      expect(createSoftNavigationTracker(env)).toBeUndefined();
    }
  });

  it('a clock that starts throwing later does not break noteNavigation or matching', () => {
    let broken = false;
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
      performance: {
        now: () => {
          if (broken) throw new Error('swapped');
          return 0;
        },
      },
    } as unknown as WebVitalsEnv;
    const tracker = createSoftNavigationTracker(env);
    broken = true;
    const t = txn();
    expect(() => tracker?.noteNavigation(t, NEXT)).not.toThrow();
    cb?.({ getEntries: () => [entry()] });
    expect(t.attrs).toEqual({});
  });

  it('a non-numeric presentationTime falls back to a numeric paintTime', () => {
    const s = setup();
    const t = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(t, NEXT);
    s.deliver(entry({ presentationTime: '1090', paintTime: 1080 }));
    expect(t.attrs['nav.soft_paint_ms']).toBe(80);
  });

  it('ignores non-numeric paint times', () => {
    for (const bad of ['1090', Number.POSITIVE_INFINITY, null]) {
      const s = setup();
      const t = txn();
      s.setNow(1010);
      s.tracker?.noteNavigation(t, NEXT);
      s.deliver(entry({ presentationTime: bad, paintTime: bad }));
      expect('nav.soft_paint_ms' in t.attrs).toBe(false);
    }
  });

  it('does not let unreadable addresses take up navigation slots', () => {
    const s = setup();
    const first = txn();
    s.setNow(1000);
    s.tracker?.noteNavigation(first, NEXT);
    for (let i = 0; i < 40; i += 1) s.tracker?.noteNavigation(txn(), 'not a url');
    s.deliver(entry({ startTime: 990 }));
    expect(first.attrs['nav.soft_start_ms']).toBe(990);
  });

  it('enriches the matching navigation with the browser start, lead, paint and type', () => {
    const s = setup();
    const t = txn();
    s.setNow(1030);
    s.tracker?.noteNavigation(t, 'https://app.test/next#frag');
    s.setNow(1100);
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

  it('falls back to paintTime, and omits paint when absent or before the start', () => {
    const s = setup();
    const a = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(a, NEXT);
    s.deliver(entry({ presentationTime: undefined }));
    expect(a.attrs['nav.soft_paint_ms']).toBe(80);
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
    const c = txn();
    s.setNow(6010);
    s.tracker?.noteNavigation(c, 'https://app.test/zero');
    s.deliver(entry({ name: 'https://app.test/zero', startTime: 6000, presentationTime: 6000 }));
    expect(c.attrs['nav.soft_paint_ms']).toBe(0);
  });

  it('accepts the hyphen and underscore a navigation type token may carry', () => {
    const s = setup();
    const t = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(t, NEXT);
    s.deliver(entry({ navigationType: 'back_forward-x' }));
    expect(t.attrs['nav.soft_type']).toBe('back_forward-x');
  });

  it('only lets a plain lowercase navigation type through, and rounds fractional times', () => {
    for (const bad of ['push<x', 'x<push', 'a'.repeat(17), 'push https://x.test', '', 'PUSH']) {
      const s = setup();
      const t = txn();
      s.setNow(1010);
      s.tracker?.noteNavigation(t, NEXT);
      s.deliver(entry({ navigationType: bad }));
      expect('nav.soft_type' in t.attrs).toBe(false);
    }
    const s = setup();
    const t = txn();
    s.setNow(1011.2);
    s.tracker?.noteNavigation(t, NEXT);
    s.deliver(entry({ startTime: 1000.6, presentationTime: 1091.4, navigationType: 'traverse' }));
    expect(t.attrs).toMatchObject({
      'nav.soft_start_ms': 1001,
      'nav.soft_lead_ms': 11,
      'nav.soft_paint_ms': 91,
      'nav.soft_type': 'traverse',
    });
  });

  it('matches against the page address when the navigation carries no href', () => {
    vi.stubGlobal('location', { href: NEXT });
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

  it('reads no page address when the location is absent or its getter throws', () => {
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
    }
  });

  it('attaches nothing when the URL differs or the navigation predates the interaction', () => {
    const s = setup();
    const wrongUrl = txn();
    const tooEarly = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(wrongUrl, 'https://app.test/other');
    s.setNow(940); // 60 ms before the interaction: outside the slack
    s.tracker?.noteNavigation(tooEarly, NEXT);
    s.setNow(1100);
    s.deliver(entry());
    expect(wrongUrl.attrs).toEqual({});
    expect(tooEarly.attrs).toEqual({});
  });

  it('tolerates a small clock slack before the start and clamps a negative lead to zero', () => {
    const s = setup();
    const inside = txn();
    s.setNow(950); // exactly on the slack boundary
    s.tracker?.noteNavigation(inside, NEXT);
    s.deliver(entry());
    expect(inside.attrs['nav.soft_lead_ms']).toBe(0);
  });

  it('attaches nothing to either of two candidates (ambiguous), and is not counted missed', () => {
    const s = setup();
    const a = txn();
    const b = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(a, NEXT);
    s.setNow(1040);
    s.tracker?.noteNavigation(b, NEXT);
    s.deliver(entry());
    expect(a.attrs).toEqual({});
    expect(b.attrs).toEqual({});
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('claims a navigation once: a second entry cannot enrich it again, and is a disagreement', () => {
    const s = setup();
    const t = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(t, NEXT);
    s.deliver(entry());
    s.deliver(entry({ presentationTime: 1099 }));
    expect(t.attrs['nav.soft_paint_ms']).toBe(90);
    expect(s.tracker?.missedTotal()).toBe(1);
  });

  it('counts an entry no navigation matches as missed, notifying with the running total', () => {
    const s = setup();
    s.deliver(entry());
    expect(s.tracker?.missedTotal()).toBe(1);
    expect(s.onMissed).toHaveBeenCalledWith(1);
    s.deliver(entry({ name: 'https://app.test/again' }));
    expect(s.onMissed).toHaveBeenLastCalledWith(2);
  });

  it('works without an onMissed listener', () => {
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
    const tracker = createSoftNavigationTracker({
      PerformanceObserver: Obs,
      performance: { now: () => 0, getEntriesByType: () => [] },
    } as unknown as WebVitalsEnv);
    cb?.({ getEntries: () => [entry()] });
    expect(tracker?.missedTotal()).toBe(1);
  });

  it('a finished navigation vouches for the entry without being written to, and for one entry only', () => {
    const s = setup();
    const done = txn(true);
    s.setNow(1010);
    s.tracker?.noteNavigation(done, NEXT);
    s.setNow(1100);
    s.deliver(entry());
    expect(done.attrs).toEqual({});
    expect(s.tracker?.missedTotal()).toBe(0);
    s.deliver(entry());
    expect(s.tracker?.missedTotal()).toBe(1);
  });

  it('every finished candidate is claimed by the one entry they vouched for', () => {
    const s = setup();
    s.setNow(1010);
    s.tracker?.noteNavigation(txn(true), NEXT);
    s.setNow(1040);
    s.tracker?.noteNavigation(txn(true), NEXT);
    s.setNow(1100);
    s.deliver(entry());
    expect(s.tracker?.missedTotal()).toBe(0);
    s.deliver(entry({ startTime: 1005 }));
    expect(s.tracker?.missedTotal()).toBe(1); // neither finished navigation can vouch twice
  });

  it('a finished same-address rival makes the entry ambiguous', () => {
    const s = setup();
    const done = txn(true);
    const live = txn();
    s.setNow(1010);
    s.tracker?.noteNavigation(done, NEXT);
    s.setNow(1040);
    s.tracker?.noteNavigation(live, NEXT);
    s.setNow(1100);
    s.deliver(entry());
    expect(live.attrs).toEqual({});
    expect(done.attrs).toEqual({});
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('a transaction without isFinished counts as live', () => {
    const s = setup();
    const attrs: Record<string, unknown> = {};
    s.setNow(1010);
    s.tracker?.noteNavigation(
      {
        setAttribute: (k, v) => {
          attrs[k] = v;
        },
      },
      NEXT,
    );
    s.deliver(entry());
    expect(attrs['nav.soft_start_ms']).toBe(1000);
  });

  it('does not judge entries that started before it started watching', () => {
    const s = setup({ now: 5000 });
    s.deliver(entry({ startTime: 100, duration: 50 }));
    s.deliver(entry({ startTime: 4999, duration: 500 })); // in flight at launch
    expect(s.tracker?.missedTotal()).toBe(0);
    s.deliver(entry({ startTime: 5000 })); // starting exactly when it began is judged
    expect(s.tracker?.missedTotal()).toBe(1);
  });

  it('skips entries with an unusable start time or address', () => {
    const s = setup();
    s.deliver(
      entry({ startTime: Number.NaN }),
      entry({ startTime: Number.POSITIVE_INFINITY }),
      entry({ name: 'nope' }),
    );
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('keeps the 32 most recent navigations and evicts older ones', () => {
    const s = setup();
    const first = txn();
    s.setNow(1000);
    s.tracker?.noteNavigation(first, 'https://app.test/first');
    for (let i = 0; i < 31; i += 1) s.tracker?.noteNavigation(txn(), `https://app.test/n${i}`);
    s.deliver(entry({ name: 'https://app.test/first', startTime: 990 }));
    expect(first.attrs['nav.soft_start_ms']).toBe(990); // still the 32nd most recent
    const second = txn();
    s.tracker?.noteNavigation(second, 'https://app.test/second');
    for (let i = 0; i < 32; i += 1) s.tracker?.noteNavigation(txn(), `https://app.test/m${i}`);
    s.deliver(entry({ name: 'https://app.test/second', startTime: 990 }));
    expect(second.attrs).toEqual({}); // evicted: a disagreement, never a wrong match
    expect(s.tracker?.missedTotal()).toBe(1);
    const newest = txn();
    s.tracker?.noteNavigation(newest, 'https://app.test/newest');
    s.deliver(entry({ name: 'https://app.test/newest', startTime: 990 }));
    expect(newest.attrs['nav.soft_start_ms']).toBe(990); // the newest is never the one evicted
  });

  it('dispose disconnects and ignores later input', () => {
    const s = setup();
    s.tracker?.dispose();
    expect(s.disconnect).toHaveBeenCalled();
    s.deliver(entry());
    expect(s.tracker?.missedTotal()).toBe(0);
  });

  it('exposes the attribute name for the missed total', () => {
    expect(SOFT_NAV_MISSED_ATTRIBUTE).toBe('nav.soft_missed_total');
  });
});
