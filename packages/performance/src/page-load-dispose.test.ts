import type { Clock } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { createPerformanceController } from './controller';
import { collectPageLoadVitals } from './page-load';
import { serializeTransaction } from './span';
import { createTransactionStore } from './transaction-store';
import { onCLS } from './web-vitals/cls';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';
import { onFCP } from './web-vitals/fcp';
import { onINP } from './web-vitals/inp';
import { onLCP } from './web-vitals/lcp';
import { onTTFB } from './web-vitals/ttfb';

const TYPES = [
  'paint',
  'largest-contentful-paint',
  'layout-shift',
  'event',
  'first-input',
  'longtask',
  'long-animation-frame',
  'mark',
  'measure',
];

// Observers that record connect/disconnect, and targets that actually remove listeners.
function harness(extra: Partial<WebVitalsEnv> = {}) {
  const instances: FakePO[] = [];
  class FakePO {
    static supportedEntryTypes = TYPES;
    type = '';
    disconnected = false;
    constructor(readonly cb: (l: { getEntries(): PerformanceEntryLike[] }) => void) {
      instances.push(this);
    }
    observe(o: { type: string }) {
      this.type = o.type;
    }
    disconnect() {
      this.disconnected = true;
    }
    takeRecords(): PerformanceEntryLike[] {
      return [];
    }
  }
  const target = (extraProps: Record<string, unknown> = {}) => {
    const listeners = new Map<string, Set<(e: never) => void>>();
    return {
      listeners,
      count: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
      addEventListener: (t: string, l: (e: never) => void, o?: { capture?: boolean }) => {
        const key = `${t}:${o?.capture === true}`;
        (listeners.get(key) ?? listeners.set(key, new Set()).get(key))?.add(l);
      },
      removeEventListener: (t: string, l: (e: never) => void, o?: { capture?: boolean }) => {
        listeners.get(`${t}:${o?.capture === true}`)?.delete(l);
      },
      emit: (t: string, e: unknown = {}) => {
        for (const l of [...(listeners.get(`${t}:true`) ?? [])]) l(e as never);
      },
      ...extraProps,
    };
  };
  const win = target();
  const doc = target({ visibilityState: 'visible' });
  const env: WebVitalsEnv = {
    PerformanceObserver: FakePO as never,
    performance: {
      now: () => 100_000,
      getEntriesByType: (t: string) =>
        t === 'navigation'
          ? [{ name: '', entryType: 'navigation', startTime: 0, duration: 0, responseStart: 300 }]
          : [],
    } as never,
    queueMicrotask: (cb) => cb(),
    document: doc as never,
    window: win as never,
    ...extra,
  };
  return { env, instances, win, doc };
}

const clock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };

describe('collectPageLoadVitals dispose (#535)', () => {
  it('disconnects every observer and removes every hide listener', () => {
    const { env, instances, win, doc } = harness();
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    const dispose = collectPageLoadVitals(env, api, { name: '/p', userTiming: {} });
    expect(instances.map((i) => i.type).sort()).toEqual(
      [
        'paint',
        'largest-contentful-paint',
        'layout-shift',
        'event',
        'event',
        'first-input',
        'longtask',
        'long-animation-frame',
        'mark',
        'measure',
      ].sort(),
    );
    expect(instances.every((i) => !i.disconnected)).toBe(true);
    expect(win.count() + doc.count()).toBeGreaterThan(0);
    dispose();
    expect(instances.every((i) => i.disconnected)).toBe(true);
    expect(win.count()).toBe(0);
    expect(doc.count()).toBe(0);
  });

  it('a hide after dispose does not finish the pageload transaction', () => {
    const { env, doc, win } = harness();
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    const dispose = collectPageLoadVitals(env, api, { name: '/p' });
    const txn = api.getActiveSpan() as { finish: () => void } & Parameters<
      typeof serializeTransaction
    >[0];
    dispose();
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    doc.emit('visibilitychange');
    win.emit('pagehide');
    expect(serializeTransaction(txn).endTimestampMs).toBeUndefined();
  });

  it('a hide before dispose still finishes it (control)', () => {
    const { env, doc } = harness();
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    collectPageLoadVitals(env, api, { name: '/p' });
    const txn = api.getActiveSpan() as Parameters<typeof serializeTransaction>[0];
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    doc.emit('visibilitychange');
    expect(serializeTransaction(txn).endTimestampMs).toBeDefined();
  });

  it('dispose after a hide and a second dispose are both safe', () => {
    const { env, doc, instances } = harness();
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    const dispose = collectPageLoadVitals(env, api, { name: '/p', userTiming: {} });
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    doc.emit('visibilitychange');
    expect(() => {
      dispose();
      dispose();
    }).not.toThrow();
    expect(instances.every((i) => i.disconnected)).toBe(true);
  });

  it('works when nothing is observable (no observers, no DOM)', () => {
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    expect(() => collectPageLoadVitals({}, api, { name: '/p' })()).not.toThrow();
  });
});

describe('web-vital dispose', () => {
  it('onFCP disconnects its observer', () => {
    const { env, instances } = harness();
    onFCP(env, () => {})();
    expect(instances.map((i) => [i.type, i.disconnected])).toEqual([['paint', true]]);
  });

  it('onLCP disconnects and removes the input + hidden listeners', () => {
    const { env, instances, win, doc } = harness();
    const off = onLCP(env, () => {});
    expect(win.count()).toBe(4); // keydown, click, pagehide x2 (watcher + finalize)
    expect(doc.count()).toBe(2);
    off();
    expect(instances[0]?.disconnected).toBe(true);
    expect(win.count()).toBe(0);
    expect(doc.count()).toBe(0);
  });

  it('onCLS disconnects and removes the hidden listeners', () => {
    const { env, instances, win, doc } = harness();
    const off = onCLS(env, () => {});
    off();
    expect(instances[0]?.disconnected).toBe(true);
    expect(win.count() + doc.count()).toBe(0);
  });

  it('onINP disconnects all observers (incl. the polyfill) and removes the listeners', () => {
    const { env, instances, win, doc } = harness();
    const off = onINP(env, () => {});
    expect(instances).toHaveLength(3);
    off();
    expect(instances.every((i) => i.disconnected)).toBe(true);
    expect(win.count() + doc.count()).toBe(0);
  });

  it('LCP/FCP release the visibility watcher even when their observer is unsupported', () => {
    const { env, win, doc } = harness({ PerformanceObserver: undefined });
    const offs = [onLCP(env, () => {}), onFCP(env, () => {})];
    expect(win.count() + doc.count()).toBe(4); // two watchers x (pagehide + visibilitychange)
    for (const off of offs) off();
    expect(win.count() + doc.count()).toBe(0);
  });

  it('unsupported types / invalid TTFB return a harmless dispose', () => {
    const { env } = harness({ PerformanceObserver: undefined });
    for (const off of [
      onFCP(env, () => {}),
      onLCP(env, () => {}),
      onCLS(env, () => {}),
      onINP(env, () => {}),
      onTTFB({ ...env, performance: undefined }, () => {}),
    ]) {
      expect(off).toBeTypeOf('function');
      expect(() => off()).not.toThrow();
    }
  });

  it('onTTFB returns a dispose after a valid report', () => {
    const { env } = harness();
    const seen: number[] = [];
    const off = onTTFB(env, (m) => seen.push(m.value));
    expect(seen).toEqual([300]);
    expect(() => off()).not.toThrow();
  });
});

describe('collectPageLoadVitals finalizeForStop (#577)', () => {
  it('finalizes once with terminated_early/termination_reason, then is a no-op; a later hide adds nothing', () => {
    const { env, doc } = harness();
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    const handle = collectPageLoadVitals(env, api, { name: '/p' });
    const txn = api.getActiveSpan() as Parameters<typeof serializeTransaction>[0];
    expect(handle.isInFlight()).toBe(true);
    expect(handle.finalizeForStop()).toBe(true);
    expect(handle.isInFlight()).toBe(false);
    expect(handle.finalizeForStop()).toBe(false);
    const wire = serializeTransaction(txn);
    expect(wire.endTimestampMs).toBeDefined();
    expect(JSON.stringify(wire)).toContain('"terminated_early":true');
    expect(JSON.stringify(wire)).toContain('"termination_reason":"shutdown"');
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    doc.emit('visibilitychange');
    expect(serializeTransaction(txn).endTimestampMs).toBe(wire.endTimestampMs);
  });

  it('after a hide there is nothing in flight and finalizeForStop does nothing', () => {
    const { env, doc } = harness();
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    const handle = collectPageLoadVitals(env, api, { name: '/p' });
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    doc.emit('visibilitychange');
    expect(handle.isInFlight()).toBe(false);
    expect(handle.finalizeForStop()).toBe(false);
  });
});

describe('finalizeForStop with a host API that throws early (#577)', () => {
  it('still marks the transaction terminated_early and finishes it', () => {
    const { env, instances } = harness();
    const api = createPerformanceController({ clock, store: createTransactionStore() });
    const handle = collectPageLoadVitals(env, api, { name: '/p' });
    const txn = api.getActiveSpan() as Parameters<typeof serializeTransaction>[0];
    for (const i of instances) {
      i.takeRecords = () => {
        throw new Error('takeRecords broke');
      };
    }
    expect(() => handle.finalizeForStop()).toThrow('takeRecords broke');
    const wire = serializeTransaction(txn);
    expect(wire.endTimestampMs).toBeDefined(); // not lost
    expect(JSON.stringify(wire)).toContain('"terminated_early":true');
    expect(handle.isInFlight()).toBe(false);
  });
});
