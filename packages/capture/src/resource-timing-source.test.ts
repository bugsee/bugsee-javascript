import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import { deferredWrites } from './deferred-writes';
import {
  createResourceTimingSource,
  defaultResourceTimingEnv,
  isResourceTimingSupported,
  type ResourceTimingEnv,
  resourceRowsPerSecond,
} from './resource-timing-source';

type Row = [NetworkStage, NetworkEvent];
type Entry = Record<string, unknown>;

// A fake PerformanceObserver that records its options and lets a test push entries.
function fakeEnv(over: Partial<ResourceTimingEnv> = {}) {
  const state = {
    observers: [] as Array<{
      cb: (l: { getEntries(): Entry[] }) => void;
      opts?: unknown;
      disconnected: boolean;
    }>,
    timers: [] as Array<{ cb: () => void; ms: number; cleared: boolean }>,
    clock: 10_000, // Date.now
    perfNow: 5_000, // performance.now
  };
  class FakePO {
    static supportedEntryTypes = ['resource', 'mark'];
    rec: (typeof state.observers)[number];
    constructor(cb: (l: { getEntries(): Entry[] }) => void) {
      this.rec = { cb, disconnected: false };
      state.observers.push(this.rec);
    }
    observe(opts: unknown): void {
      this.rec.opts = opts;
    }
    disconnect(): void {
      this.rec.disconnected = true;
    }
  }
  const env: ResourceTimingEnv = {
    PerformanceObserver: FakePO as unknown as ResourceTimingEnv['PerformanceObserver'],
    performance: { now: () => state.perfNow },
    now: () => state.clock,
    setTimer: (cb, ms) => {
      const t = { cb, ms, cleared: false };
      state.timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
    ...over,
  };
  const push = (...entries: Entry[]): void => {
    for (const o of state.observers) if (!o.disconnected) o.cb({ getEntries: () => entries });
  };
  // Runs the armed timers once, as a real clock would: time moves on by the timer's delay, and a fired timer is spent.
  const fire = (): void => {
    for (const t of state.timers.filter((x) => !x.cleared)) {
      t.cleared = true;
      state.clock += t.ms;
      state.perfNow += t.ms;
      t.cb();
    }
  };
  return { env, state, push, fire };
}

const entry = (over: Entry = {}): Entry => ({
  name: 'https://cdn.example.com/a.png?v=1',
  initiatorType: 'img',
  startTime: 4_900, // 100 ms before perfNow
  duration: 50,
  responseEnd: 4_950,
  responseStatus: 200,
  encodedBodySize: 70_000,
  transferSize: 70_300,
  nextHopProtocol: 'h2',
  ...over,
});

function setup(
  over: Partial<ResourceTimingEnv> = {},
  opts: Parameters<typeof createResourceTimingSource>[1] = {},
) {
  const f = fakeEnv(over);
  const source = createResourceTimingSource(f.env, opts);
  const rows: Row[] = [];
  const off = source.onAny((stage, event) => rows.push([stage, event]));
  return { ...f, source, rows, off };
}

describe('group (#915)', () => {
  // records what each `group` call produced, in order
  function grouped(over: Parameters<typeof createResourceTimingSource>[1] = {}) {
    const calls: string[][] = [];
    let open: string[] | undefined;
    const outside: string[] = [];
    const f = fakeEnv();
    const source = createResourceTimingSource(f.env, {
      ...over,
      group: (run) => {
        open = [];
        calls.push(open);
        run();
        open = undefined;
      },
    });
    source.onAny((stage, event) =>
      (open ?? outside).push(`${stage} ${event.url.split('/').pop()}`),
    );
    return { ...f, source, calls, outside };
  }
  const named = (name: string, over: Entry = {}) =>
    entry({ name: `https://cdn.example.com/${name}`, ...over });

  it('wraps ALL rows of one observer callback in one call', () => {
    const t = grouped();
    t.push(named('a.png'), named('b.png'));
    t.push(named('c.png'));
    expect(t.calls).toEqual([
      ['before a.png', 'complete a.png', 'before b.png', 'complete b.png'],
      ['before c.png', 'complete c.png'],
    ]);
    expect(t.outside).toEqual([]);
  });

  it('wraps the held entries a timer writes, and the ones flushHeld writes, each in one call', () => {
    const t = grouped();
    const failed = { responseStatus: 404 };
    t.push(named('a.png', failed), named('b.png', failed));
    t.fire();
    expect(t.calls.at(-1)).toEqual([
      'before a.png',
      'complete a.png',
      'before b.png',
      'complete b.png',
    ]);
    t.push(named('c.png', failed), named('d.png', failed));
    t.source.flushHeld();
    expect(t.calls.at(-1)).toEqual([
      'before c.png',
      'complete c.png',
      'before d.png',
      'complete d.png',
    ]);
    expect(t.outside).toEqual([]);
  });
});

describe('isResourceTimingSupported', () => {
  it('is true only with a PerformanceObserver that lists the resource type', () => {
    expect(isResourceTimingSupported(fakeEnv().env)).toBe(true);
    expect(isResourceTimingSupported({ ...fakeEnv().env, PerformanceObserver: undefined })).toBe(
      false,
    );
    expect(isResourceTimingSupported({ ...fakeEnv().env, performance: {} as never })).toBe(false);
    expect(isResourceTimingSupported({ ...fakeEnv().env, performance: undefined })).toBe(false);
    class NoList {}
    expect(
      isResourceTimingSupported({ ...fakeEnv().env, PerformanceObserver: NoList as never }),
    ).toBe(false);
    const Other = Object.assign(class {}, { supportedEntryTypes: ['mark'] });
    expect(
      isResourceTimingSupported({ ...fakeEnv().env, PerformanceObserver: Other as never }),
    ).toBe(false);
  });
});

describe('resourceRowsPerSecond', () => {
  it('is 10 per second at the default browser budget and scales down with a small maxDataSize', () => {
    expect(resourceRowsPerSecond(20 * 1024 * 1024, 60)).toBe(10);
    expect(resourceRowsPerSecond(undefined, 60)).toBe(10);
    // 3 % of 1 MiB over 60 s at 0.8 KB per resource ~ 0.64/s, floored at 1
    expect(resourceRowsPerSecond(1024 * 1024, 60)).toBe(1);
    // 3 % of 5 MiB over 60 s at 0.8 KB = 3.2/s
    expect(resourceRowsPerSecond(5 * 1024 * 1024, 60)).toBeCloseTo(3.2, 0);
  });
});

describe('createResourceTimingSource: observation', () => {
  it('observes type resource with buffered:true only while subscribed and disconnects on the last unsubscribe', () => {
    const t = setup();
    expect(t.state.observers).toHaveLength(1);
    expect(t.state.observers[0]?.opts).toEqual({ type: 'resource', buffered: true });
    t.off();
    expect(t.state.observers[0]?.disconnected).toBe(true);
    const again = t.source.onAny(() => {});
    expect(t.state.observers).toHaveLength(2);
    again();
  });

  it('does nothing and throws nothing when the engine has no observer or observe() throws', () => {
    const none = setup({ PerformanceObserver: undefined });
    expect(none.state.observers).toHaveLength(0);
    class Boom {
      static supportedEntryTypes = ['resource'];
      observe(): void {
        throw new Error('nope');
      }
      disconnect(): void {}
    }
    const errors: unknown[] = [];
    const boom = setup({ PerformanceObserver: Boom as never }, { onError: (e) => errors.push(e) });
    expect(boom.rows).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});

describe('createResourceTimingSource: rows', () => {
  it('emits a before and a complete sharing one p-prefixed id', () => {
    const { push, rows } = setup();
    push(entry());
    expect(rows.map(([s]) => s)).toEqual(['before', 'complete']);
    const [b, c] = [rows[0]?.[1] as NetworkEvent, rows[1]?.[1] as NetworkEvent];
    expect(b.id).toMatch(/^p\d+$/);
    expect(c.id).toBe(b.id);
    expect(c.sequence).toBe(b.id);
    expect(b).toMatchObject({
      mechanism: 'resource',
      method: 'GET',
      type: 'before',
      url: 'https://cdn.example.com/a.png?v=1',
      initiator: 'img',
    });
    expect(c).toMatchObject({
      mechanism: 'resource',
      method: 'GET',
      type: 'complete',
      initiator: 'img',
      status: 200,
    });
  });

  it('ids are unique per resource', () => {
    const { push, rows } = setup();
    push(entry(), entry({ name: 'https://x/b.png' }));
    expect(new Set(rows.map(([, e]) => e.id)).size).toBe(2);
  });

  it('stamps both rows on the wall clock: now() minus the monotonic age of the entry time', () => {
    const { push, rows } = setup();
    push(entry());
    // wall(t) = 10000 - (5000 - t): startTime 4900 -> 9900, responseEnd 4950 -> 9950
    expect(rows[0]?.[1].timestamp).toBe(9900);
    expect(rows[1]?.[1].timestamp).toBe(9950);
  });

  it('falls back to startTime + duration when responseEnd is 0', () => {
    const { push, rows } = setup();
    push(entry({ responseEnd: 0 }));
    expect(rows[1]?.[1].timestamp).toBe(9950);
  });

  it('omits status when responseStatus is 0, missing, or not a number, and never sets statusText', () => {
    for (const status of [0, undefined, null, 'x', Number.NaN]) {
      const t = setup();
      t.push(entry({ responseStatus: status }));
      t.fire();
      const complete = t.rows.find(([s]) => s === 'complete')?.[1] as NetworkEvent;
      expect('status' in complete).toBe(false);
      expect('statusText' in complete).toBe(false);
    }
  });

  it('carries the status whenever it is above 0, including 404', () => {
    const t = setup();
    t.push(entry({ responseStatus: 404 }));
    t.fire();
    expect(t.rows.find(([s]) => s === 'complete')?.[1].status).toBe(404);
  });

  it('size is encodedBodySize, else transferSize, else absent (never 0)', () => {
    const a = setup();
    a.push(entry());
    expect(a.rows[1]?.[1].size).toBe(70_000);
    const b = setup();
    b.push(entry({ encodedBodySize: 0 }));
    expect(b.rows[1]?.[1].size).toBe(70_300);
    const c = setup();
    c.push(entry({ encodedBodySize: 0, transferSize: 0 }));
    expect('size' in (c.rows[1]?.[1] as NetworkEvent)).toBe(false);
  });

  it('timings carry only finite numbers of the known keys, and optional extras only when present', () => {
    const { push, rows } = setup();
    push(
      entry({
        connectStart: 1,
        connectEnd: Number.NaN,
        workerStart: 0,
        junk: 5,
        renderBlockingStatus: 'blocking',
        deliveryType: 'cache',
      }),
    );
    const custom = rows[1]?.[1].custom as NonNullable<NetworkEvent['custom']>;
    expect(custom.timings).toMatchObject({
      startTime: 4_900,
      duration: 50,
      connectStart: 1,
      workerStart: 0,
      transferSize: 70_300,
    });
    expect(custom.timings).not.toHaveProperty('connectEnd');
    expect(custom.timings).not.toHaveProperty('junk');
    expect(custom.timings).not.toHaveProperty('timeOrigin');
    expect(custom).toMatchObject({ protocol: 'h2', renderBlocking: 'blocking', delivery: 'cache' });
  });

  it('leaves out protocol/renderBlocking/delivery unless meaningful (empty, non-blocking, non-cache)', () => {
    const { push, rows } = setup();
    push(entry({ nextHopProtocol: '', renderBlockingStatus: 'non-blocking', deliveryType: '' }));
    const custom = rows[1]?.[1].custom as NonNullable<NetworkEvent['custom']>;
    expect(custom).not.toHaveProperty('protocol');
    expect(custom).not.toHaveProperty('renderBlocking');
    expect(custom).not.toHaveProperty('delivery');
  });

  it('the before row has no custom, status or size (a start, not a result)', () => {
    const { push, rows } = setup();
    push(entry());
    const b = rows[0]?.[1] as NetworkEvent;
    expect(b.custom).toBeUndefined();
    expect('status' in b).toBe(false);
    expect('size' in b).toBe(false);
  });

  it('drops an entry with no usable name or a non-object entry without throwing', () => {
    const { push, rows } = setup();
    push(entry({ name: '' }), entry({ name: 5 }), null as never, entry({ initiatorType: 5 }));
    expect(rows).toEqual([]);
  });

  it('skips entries older than the recording window', () => {
    const { push, rows } = setup({}, { recordingWindowMs: 60_000 });
    push(entry({ startTime: 100, responseEnd: 150, duration: 50 })); // 4850 ms old: inside
    expect(rows).toHaveLength(2);
    const old = setup({}, { recordingWindowMs: 1_000 });
    old.push(entry({ startTime: 100, responseEnd: 150, duration: 50 }));
    expect(old.rows).toEqual([]);
  });

  it('never emits urlKey unless asked, and then hashes the raw name without its fragment', () => {
    const off = setup();
    off.push(entry());
    expect((off.rows[1]?.[1].custom as { urlKey?: string }).urlKey).toBeUndefined();
    expect((off.rows[0]?.[1].custom as unknown) ?? {}).not.toHaveProperty('urlKey');
    const on = setup({}, { urlKey: true });
    on.push(entry({ name: 'https://example.com/a.js?v=1&x=%20y#frag' }));
    expect((on.rows[1]?.[1].custom as { urlKey?: string }).urlKey).toBe('c93409be893f8e66');
    expect(on.rows[0]?.[1].custom).toEqual({ urlKey: 'c93409be893f8e66' });
  });
});

describe('createResourceTimingSource: dedupe', () => {
  it.each(['fetch', 'xmlhttprequest', 'beacon'])('skips %s entries outright', (initiatorType) => {
    const { push, rows } = setup();
    push(entry({ initiatorType }));
    expect(rows).toEqual([]);
  });

  it.each([
    'script',
    'img',
    'link',
    'css',
    'iframe',
    'other',
    'audio',
    'video',
  ])('emits %s entries', (initiatorType) => {
    const { push, rows } = setup();
    push(entry({ initiatorType }));
    expect(rows).toHaveLength(2);
  });

  function claimSource() {
    const handlers: Array<(stage: NetworkStage, e: NetworkEvent) => void> = [];
    const src = {
      onAny: (h: (stage: NetworkStage, e: NetworkEvent) => void) => {
        handlers.push(h);
        return () => {
          handlers.splice(handlers.indexOf(h), 1);
        };
      },
    };
    const ev = (over: Partial<NetworkEvent>): NetworkEvent => ({
      timestamp: 1,
      id: 'x',
      sequence: 'x',
      mechanism: 'sse',
      url: 'https://api.example.com/stream',
      method: 'GET',
      type: 'open',
      ...over,
    });
    return {
      src: src as never,
      emit: (stage: NetworkStage, e: Partial<NetworkEvent>) =>
        handlers.forEach((h) => {
          h(stage, ev(e));
        }),
      handlers,
    };
  }

  it('skips an other entry whose URL an SSE/beacon leaf already reported (fragment and relative form normalised)', () => {
    const c = claimSource();
    const t = setup({}, { claims: [c.src] });
    c.emit('open', { url: 'https://api.example.com/stream#x' });
    t.push(
      entry({
        name: 'https://api.example.com/stream',
        initiatorType: 'other',
        startTime: 4_990,
        responseEnd: 4_995,
        duration: 5,
      }),
    );
    expect(t.rows).toEqual([]);
  });

  it('does not skip an other entry whose URL was never claimed, or that started long before the claim', () => {
    const c = claimSource();
    const t = setup({}, { claims: [c.src] });
    c.emit('open', {});
    t.push(entry({ name: 'https://elsewhere.example.com/w.js', initiatorType: 'other' }));
    expect(t.rows).toHaveLength(2);
    const t2 = setup({}, { claims: [c.src] });
    c.emit('open', { url: 'https://cdn.example.com/w2.js' });
    t2.push(
      entry({ name: 'https://cdn.example.com/w2.js', initiatorType: 'other', startTime: 100 }),
    ); // started 4.9 s before the claim
    expect(t2.rows).toHaveLength(2);
  });

  it('ignores umbrella rows of intercepted mechanisms (a fetch of the same URL claims nothing)', () => {
    const c = claimSource();
    const t = setup({}, { claims: [c.src] });
    for (const mechanism of ['fetch', 'xhr', 'http', 'resource'] as const) {
      c.emit('open', { mechanism, url: 'https://cdn.example.com/o.js' });
    }
    t.push(
      entry({
        name: 'https://cdn.example.com/o.js',
        initiatorType: 'other',
        startTime: 5_000,
        responseEnd: 5_000,
        duration: 0,
      }),
    );
    expect(t.rows).toHaveLength(2);
  });

  it('does not let a claim skip a non-other initiator (an img of the same URL is its own row)', () => {
    const c = claimSource();
    const t = setup({}, { claims: [c.src] });
    c.emit('open', { url: 'https://cdn.example.com/a.png?v=1' });
    t.push(entry({ initiatorType: 'img' }));
    expect(t.rows).toHaveLength(2);
  });

  it('forgets the oldest claim past 256 URLs', () => {
    const c = claimSource();
    const t = setup({}, { claims: [c.src] });
    for (let i = 0; i < 257; i++) c.emit('open', { url: `https://h/${i}` });
    t.push(
      entry({
        name: 'https://h/0',
        initiatorType: 'other',
        startTime: 5_000,
        responseEnd: 5_000,
        duration: 0,
      }),
    );
    expect(t.rows).toHaveLength(2);
    t.push(
      entry({
        name: 'https://h/256',
        initiatorType: 'other',
        startTime: 5_000,
        responseEnd: 5_000,
        duration: 0,
      }),
    );
    expect(t.rows).toHaveLength(2);
  });

  it('addClaimSource subscribes later and its unsubscribe stops the claims; claims are released on stop', () => {
    const c = claimSource();
    const t = setup();
    const off = t.source.addClaimSource(c.src);
    expect(c.handlers).toHaveLength(1);
    off();
    expect(c.handlers).toHaveLength(0);
    const t2 = setup();
    t2.source.addClaimSource(c.src);
    t2.off();
    expect(c.handlers).toHaveLength(0);
  });
});

describe('createResourceTimingSource: failures held for the resource-error source', () => {
  function errSource() {
    const handlers: Array<(stage: NetworkStage, e: NetworkEvent) => void> = [];
    return {
      src: {
        onAny: (h: (stage: NetworkStage, e: NetworkEvent) => void) => {
          handlers.push(h);
          return () => undefined;
        },
      } as never,
      fail: (url: string) =>
        handlers.forEach((h) => {
          h('error', {
            timestamp: 1,
            id: 'r1',
            sequence: 'r1',
            mechanism: 'fetch',
            url,
            method: 'GET',
            type: 'error',
            customError: 'img load failed',
          });
        }),
    };
  }

  it('emits a 2xx/3xx entry at once without holding it', () => {
    const t = setup();
    t.push(entry({ responseStatus: 200 }), entry({ name: 'https://x/r', responseStatus: 304 }));
    expect(t.rows).toHaveLength(4);
    expect(t.state.timers).toHaveLength(0);
  });

  it('holds a failing or status-hidden entry for 100 ms, then emits it as a complete when nobody else reported it', () => {
    const t = setup();
    t.push(entry({ responseStatus: 404 }), entry({ name: 'https://x/h', responseStatus: 0 }));
    expect(t.rows).toEqual([]);
    expect(t.state.timers).toHaveLength(1);
    expect(t.state.timers[0]?.ms).toBe(100);
    t.fire();
    expect(t.rows.map(([s]) => s)).toEqual(['before', 'complete', 'before', 'complete']);
  });

  it('drops an entry the resource-error source reported failing, whether its report came before or after the entry', () => {
    const e = errSource();
    const t = setup({}, { failureSources: [e.src] });
    t.push(entry({ responseStatus: 404 }));
    e.fail('https://cdn.example.com/a.png?v=1'); // the element error arrives AFTER the observer callback
    t.fire();
    expect(t.rows).toEqual([]);
    const e2 = errSource();
    const t2 = setup({}, { failureSources: [e2.src] });
    e2.fail('https://cdn.example.com/a.png?v=1'); // BEFORE
    t2.push(entry({ responseStatus: 500 }));
    t2.fire();
    expect(t2.rows).toEqual([]);
  });

  it('a failure report only counts for an entry it can belong to (not before it started, not long after it ended)', () => {
    const early = errSource();
    const a = setup({}, { failureSources: [early.src] });
    early.fail('https://cdn.example.com/a.png?v=1'); // at perfNow 5000
    a.push(entry({ startTime: 5_200, responseEnd: 5_250, duration: 50, responseStatus: 404 })); // started 200 ms AFTER the report
    a.state.perfNow = 5_300;
    a.fire();
    expect(a.rows.map(([s]) => s)).toEqual(['before', 'complete']); // not claimed: this source still reports it
    const late = errSource();
    const b = setup({}, { failureSources: [late.src] });
    late.fail('https://cdn.example.com/a.png?v=1');
    b.push(entry({ startTime: 100, responseEnd: 150, duration: 50, responseStatus: 404 })); // ended 4.85 s before the report
    b.fire();
    expect(b.rows.map(([s]) => s)).toEqual(['before', 'complete']);
  });

  it('also drops a status-hidden (0 or missing) entry the resource-error source reported failing: that failure is already a row', () => {
    for (const status of [0, undefined]) {
      const e = errSource();
      const t = setup({}, { failureSources: [e.src] });
      t.push(entry({ responseStatus: status }));
      e.fail('https://cdn.example.com/a.png?v=1');
      t.fire();
      expect(t.rows).toEqual([]);
    }
  });

  it('a hidden-status entry nobody saw failing is a plain complete with no status (unknown, never an error)', () => {
    const t = setup();
    t.push(entry({ responseStatus: 0 }));
    t.fire();
    expect(t.rows.map(([s]) => s)).toEqual(['before', 'complete']);
  });

  it('batches many held entries under one timer and drops them if the source stops first', () => {
    const t = setup();
    t.push(entry({ responseStatus: 0 }));
    t.push(entry({ name: 'https://x/2', responseStatus: 0 }));
    expect(t.state.timers).toHaveLength(1);
    t.off();
    expect(t.state.timers[0]?.cleared).toBe(true);
    t.fire();
    expect(t.rows).toEqual([]);
  });
});

describe('createResourceTimingSource: budgets', () => {
  it('admits a burst of 100 resources then refuses until the bucket refills at the given rate', () => {
    const t = setup({}, { ratePerSecond: 10 });
    const many = Array.from({ length: 150 }, (_, i) => entry({ name: `https://x/${i}` }));
    t.push(...many);
    expect(t.rows).toHaveLength(200); // 100 resources x 2 rows
    t.state.perfNow += 1_000; // +10 tokens
    t.state.clock += 1_000;
    t.push(
      ...Array.from({ length: 20 }, (_, i) =>
        entry({ name: `https://y/${i}`, startTime: 5_900, responseEnd: 5_950 }),
      ),
    );
    expect(t.rows).toHaveLength(220);
  });

  it('never splits a resource: rows come in before/complete pairs', () => {
    const t = setup({}, { ratePerSecond: 1 });
    t.push(...Array.from({ length: 130 }, (_, i) => entry({ name: `https://x/${i}` })));
    expect(t.rows.length % 2).toBe(0);
    for (let i = 0; i < t.rows.length; i += 2) {
      expect(t.rows[i]?.[0]).toBe('before');
      expect(t.rows[i + 1]?.[0]).toBe('complete');
      expect(t.rows[i + 1]?.[1].id).toBe(t.rows[i]?.[1].id);
    }
  });

  it('stops at the per-session cap and reports it once', () => {
    const logged: string[] = [];
    const t = setup(
      {},
      {
        ratePerSecond: 1_000_000,
        burst: 1_000_000,
        maxPerSession: 10,
        onLimit: (m) => logged.push(m),
      },
    );
    t.push(...Array.from({ length: 9 }, (_, i) => entry({ name: `https://x/${i}` })));
    t.push(entry({ name: 'https://x/again' }));
    expect(t.rows).toHaveLength(10);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('10 rows');
  });

  it('the per-session count survives a stop and a restart of the source (a session, not an activation)', () => {
    const f = fakeEnv();
    const source = createResourceTimingSource(f.env, {
      ratePerSecond: 1_000_000,
      burst: 1_000_000,
      maxPerSession: 4,
    });
    const rows: Row[] = [];
    let off = source.onAny((s, e) => rows.push([s, e]));
    f.push(entry({ name: 'https://x/1' }), entry({ name: 'https://x/2' }));
    off();
    off = source.onAny((s, e) => rows.push([s, e]));
    f.push(entry({ name: 'https://x/3' }));
    expect(rows).toHaveLength(4);
    off();
  });
});

describe('createResourceTimingSource: failure isolation', () => {
  it('a throwing entry is reported and does not stop the rest of the batch', () => {
    const errors: unknown[] = [];
    const t = setup({}, { onError: (e) => errors.push(e) });
    const bad = entry();
    Object.defineProperty(bad, 'name', {
      get() {
        throw new Error('hostile');
      },
    });
    t.push(bad, entry({ name: 'https://x/ok' }));
    expect(errors).toHaveLength(1);
    expect(t.rows).toHaveLength(2);
  });

  it('a held entry that throws when the hold ends is reported and does not stop the rest', () => {
    const errors: unknown[] = [];
    const t = setup({}, { onError: (e) => errors.push(e) });
    let armed = false;
    const bad = entry({ responseStatus: 404 });
    Object.defineProperty(bad, 'name', {
      get() {
        if (armed) throw new Error('hostile later');
        return 'https://cdn.example.com/held.png';
      },
    });
    t.push(bad, entry({ name: 'https://x/ok2', responseStatus: 404 }));
    armed = true; // the entry read fine on arrival; it throws when the hold ends
    t.fire();
    expect(errors).toHaveLength(1);
    expect(t.rows).toHaveLength(2);
  });
});

describe('addFailureSource and defaultResourceTimingEnv', () => {
  it('addFailureSource registers a failure source after creation, and its disposer unregisters it', () => {
    const t = setup();
    const handlers: Array<(stage: NetworkStage, e: NetworkEvent) => void> = [];
    const off = t.source.addFailureSource({
      onAny: (h: (stage: NetworkStage, e: NetworkEvent) => void) => {
        handlers.push(h);
        return () => handlers.splice(0);
      },
    } as never);
    expect(handlers).toHaveLength(1);
    t.push(entry({ responseStatus: 404 }));
    handlers[0]?.('error', {
      timestamp: 1,
      id: 'r1',
      sequence: 'r1',
      mechanism: 'fetch',
      url: 'https://cdn.example.com/a.png?v=1',
      method: 'GET',
      type: 'error',
    });
    t.fire();
    expect(t.rows).toEqual([]);
    off();
    expect(handlers).toHaveLength(0);
  });

  it('defaultResourceTimingEnv reads the ambient globals and times through setTimeout', async () => {
    const env = defaultResourceTimingEnv();
    expect(env.performance).toBeDefined();
    expect(env.now()).toBeGreaterThan(1_600_000_000_000);
    expect(defaultResourceTimingEnv(() => 7).now()).toBe(7);
    const fired = await new Promise<boolean>((resolve) => {
      env.setTimer(() => resolve(true), 1);
    });
    expect(fired).toBe(true);
    const handle = env.setTimer(() => {
      throw new Error('cleared timers never run');
    }, 5);
    env.clearTimer(handle);
    await new Promise<void>((resolve) => {
      env.setTimer(resolve, 15);
    });
  });

  it('an entry without startTime or duration is treated as starting at 0 with no duration, held or not', () => {
    for (const responseStatus of [200, 404]) {
      const t = setup();
      t.push({ name: 'https://x/nostart', initiatorType: 'img', responseStatus });
      t.fire();
      expect(t.rows).toHaveLength(2);
    }
  });

  it('ignores a claim event without a string url', () => {
    const t = setup();
    const handlers: Array<(stage: NetworkStage, e: unknown) => void> = [];
    t.source.addClaimSource({
      onAny: (h: (stage: NetworkStage, e: unknown) => void) => {
        handlers.push(h);
        return () => undefined;
      },
    } as never);
    handlers[0]?.('complete', { mechanism: 'sse', url: undefined });
    t.push(entry({ initiatorType: 'other' }));
    expect(t.rows).toHaveLength(2); // nothing was claimed, so the `other` entry is still written
  });

  function source(mechanism: string) {
    const handlers: Array<(stage: NetworkStage, e: NetworkEvent) => void> = [];
    const src = {
      onAny: (h: (stage: NetworkStage, e: NetworkEvent) => void) => {
        handlers.push(h);
        return () => {
          handlers.splice(handlers.indexOf(h), 1);
        };
      },
    } as never;
    const emit = (stage: NetworkStage, e: Partial<NetworkEvent>): void => {
      for (const h of [...handlers]) {
        h(stage, {
          timestamp: 1,
          id: 'x',
          sequence: 'x',
          mechanism,
          url: '',
          method: 'GET',
          type: stage,
          ...e,
        } as NetworkEvent);
      }
    };
    return { src, handlers, emit };
  }

  it('a long-lived stream stays claimed: a later message or close must not move the claim past the entry that started earlier', () => {
    const c = source('sse');
    const t = setup({}, { claims: [c.src] });
    c.emit('before', { url: 'https://api.example.com/sse' }); // perf 5000
    t.state.perfNow += 5_000;
    c.emit('message', { url: 'https://api.example.com/sse' });
    t.state.perfNow += 5_000;
    c.emit('close', { url: 'https://api.example.com/sse' });
    t.push(
      entry({
        name: 'https://api.example.com/sse',
        initiatorType: 'other',
        startTime: 5_001,
        duration: 10_000,
        responseEnd: 15_001,
      }),
    );
    expect(t.rows).toEqual([]);
  });

  it('a NEW request to the same URL (a fresh before) is not claimed by the old one', () => {
    const c = source('sse');
    const t = setup({}, { claims: [c.src] });
    c.emit('before', { url: 'https://api.example.com/sse' });
    t.state.perfNow += 5_000;
    c.emit('before', { url: 'https://api.example.com/sse' });
    t.push(
      entry({
        name: 'https://api.example.com/sse',
        initiatorType: 'other',
        startTime: 5_001,
        duration: 100,
      }),
    );
    expect(t.rows).toHaveLength(2);
  });

  it('a failure stays recorded when another row for the same URL follows it', () => {
    const e = source('fetch');
    const t = setup({}, { failureSources: [e.src] });
    t.push(entry({ responseStatus: 404 }));
    e.emit('error', { url: 'https://cdn.example.com/a.png?v=1' });
    e.emit('complete', { url: 'https://cdn.example.com/a.png?v=1' });
    t.fire();
    expect(t.rows).toEqual([]);
  });

  it('each held entry gets the FULL 100 ms: a later one is not flushed with the remainder of an earlier batch', () => {
    const t = setup();
    t.push(entry({ name: 'https://x/one', responseStatus: 404 }));
    t.state.perfNow += 95;
    t.push(entry({ name: 'https://x/two', responseStatus: 404 }));
    const first = t.state.timers[0] as { cb: () => void; cleared: boolean };
    t.state.perfNow = 5_100; // exactly 100 ms after the first entry, 5 ms after the second
    first.cleared = true;
    first.cb();
    expect(t.rows.map(([, r]) => r.url)).toEqual(['https://x/one', 'https://x/one']);
    expect(t.state.timers.filter((x) => !x.cleared)).toHaveLength(1);
    expect(t.state.timers.at(-1)?.ms).toBe(95);
    t.fire();
    expect(t.rows.map(([, r]) => r.url)).toContain('https://x/two');
    expect(t.rows).toHaveLength(4);
  });

  it('a re-activation does not re-send what the buffered replay hands over again, but does take what ended after it', () => {
    const f = fakeEnv();
    const source = createResourceTimingSource(f.env, {});
    const rows: Row[] = [];
    let off = source.onAny((s, e) => rows.push([s, e]));
    f.push(entry({ name: 'https://x/old' }));
    expect(rows).toHaveLength(2);
    off();
    f.state.perfNow += 1_000;
    off = source.onAny((s, e) => rows.push([s, e]));
    f.push(entry({ name: 'https://x/old' })); // the replay of the same, already-seen entry
    expect(rows).toHaveLength(2);
    f.push(entry({ name: 'https://x/new', startTime: 6_100, duration: 10, responseEnd: 6_110 }));
    expect(rows).toHaveLength(4);
    off();
  });

  it('adding a source twice follows it once, and removing it twice leaves the other sources registered across a restart', () => {
    const a = source('sse');
    const b = source('sse');
    const f = fakeEnv();
    const src = createResourceTimingSource(f.env, { claims: [a.src] });
    const rows: Row[] = [];
    let off = src.onAny((s, e) => rows.push([s, e]));
    const offB = src.addClaimSource(b.src);
    const again = src.addClaimSource(b.src);
    expect(b.handlers).toHaveLength(1);
    offB();
    offB(); // idempotent: the second call must not unregister `a`
    again();
    expect(b.handlers).toHaveLength(0);
    off();
    off = src.onAny((s, e) => rows.push([s, e])); // a restart re-follows the registered sources
    expect(a.handlers).toHaveLength(1);
    expect(b.handlers).toHaveLength(0);
    a.emit('open', { url: 'https://api.example.com/s' });
    f.push(entry({ name: 'https://api.example.com/s', initiatorType: 'other', startTime: 4_990 }));
    expect(rows).toEqual([]);
    off();
  });

  it('the FIRST (buffered) delivery is handled newest-finish first; later deliveries keep arrival order', () => {
    const t = setup();
    const at = (name: string, end: number, over: Entry = {}) =>
      entry({ name, startTime: end - 50, duration: 50, responseEnd: end, ...over });
    t.push(
      at('https://x/old', 4_100),
      at('https://x/new', 4_900),
      // responseEnd 0: the finish is start + duration (4,500)
      at('https://x/mid', 0, { startTime: 4_450, duration: 50, responseEnd: 0 }),
      null as unknown as Entry, // an unreadable entry sorts last and is skipped
      at('https://x/tie1', 4_500),
      at('https://x/tie2', 4_500),
    );
    const urls = (): string[] =>
      t.rows.filter(([s]) => s === 'before').map(([, r]) => r.url as string);
    expect(urls()).toEqual([
      'https://x/new',
      'https://x/mid',
      'https://x/tie1', // equal finishes keep their arrival order
      'https://x/tie2',
      'https://x/old',
    ]);
    t.rows.length = 0;
    t.push(at('https://x/b1', 4_200), at('https://x/b2', 4_800));
    expect(urls()).toEqual(['https://x/b1', 'https://x/b2']);
  });

  it('the buffered pre-launch pair keeps its own times (no session-start rule in the source)', () => {
    const t = setup();
    t.push(entry({ name: 'https://x/old', startTime: 4_000, duration: 100, responseEnd: 4_100 }));
    expect(t.rows.map(([, r]) => r.timestamp)).toEqual([9_000, 9_100]);
  });

  it('truncates the initiator to 64 characters on both rows', () => {
    const t = setup();
    t.push(entry({ initiatorType: 'y'.repeat(80) }));
    expect(t.rows.map(([, r]) => (r as { initiator?: string }).initiator)).toEqual([
      'y'.repeat(64),
      'y'.repeat(64),
    ]);
  });

  it('timing model: before.ts = timeOrigin + startTime, complete.ts = before.finish = timeOrigin + responseEnd, on ONE clock (a wall-clock jump changes nothing)', () => {
    const t = setup({ timeOrigin: 1_000_000 }, { urlKey: true }); // bridge rows carry `finish`
    t.state.clock += 3_600_000; // the page's wall clock is corrected by an hour: rows must not move
    t.push(entry({ startTime: 4_900, duration: 50, responseEnd: 4_950 }));
    const [before, complete] = t.rows.map(([, r]) => r);
    expect(before?.timestamp).toBe(1_004_900);
    expect(complete?.timestamp).toBe(1_004_950);
    expect(before?.finish).toBe(complete?.timestamp);
    expect(complete).not.toHaveProperty('finish');
  });

  it('finish is BRIDGE-ONLY: a stored (browser/Electron/worker) pair never carries it, and its complete is never before its before', () => {
    const t = setup();
    t.push(
      entry({ startTime: 4_900, duration: -50, responseEnd: 4_800 }),
      entry({ name: 'https://x/b' }),
    );
    expect(t.rows).toHaveLength(4);
    for (let i = 0; i < t.rows.length; i += 2) {
      const before = t.rows[i]?.[1] as NetworkEvent;
      const complete = t.rows[i + 1]?.[1] as NetworkEvent;
      expect(before).not.toHaveProperty('finish');
      expect(complete).not.toHaveProperty('finish');
      expect(complete.timestamp).toBeGreaterThanOrEqual(before.timestamp);
    }
  });

  it('never emits an invalid pair: finish is finite and never before the start, even for an entry whose end precedes its start', () => {
    const t = setup({}, { urlKey: true });
    t.push(
      entry({ name: 'https://x/a', startTime: 4_900, duration: -50, responseEnd: 4_800 }),
      entry({
        name: 'https://x/b',
        startTime: Number.NaN,
        duration: Number.NaN,
        responseEnd: Number.NaN,
      }),
    );
    expect(t.rows).toHaveLength(4);
    for (let i = 0; i < t.rows.length; i += 2) {
      const before = t.rows[i]?.[1] as NetworkEvent;
      const complete = t.rows[i + 1]?.[1] as NetworkEvent;
      expect(before.type).toBe('before');
      expect(complete.type).toBe('complete');
      expect(complete.id).toBe(before.id);
      expect(Number.isFinite(before.timestamp) && Number.isFinite(before.finish as number)).toBe(
        true,
      );
      expect(before.finish as number).toBeGreaterThanOrEqual(before.timestamp);
      expect(complete.timestamp).toBe(before.finish);
    }
  });

  it('under budget pressure only whole pairs go out (no lone before or complete), back to back', () => {
    const t = setup({}, { burst: 3, ratePerSecond: 0.0001, maxPerSession: 8 });
    t.push(...Array.from({ length: 20 }, (_, i) => entry({ name: `https://x/${i}` })));
    const types = t.rows.map(([, r]) => r.type);
    expect(types.length % 2).toBe(0);
    expect(types).toEqual(types.map((_, i) => (i % 2 === 0 ? 'before' : 'complete')));
    for (let i = 0; i < t.rows.length; i += 2) {
      expect((t.rows[i]?.[1] as NetworkEvent).id).toBe((t.rows[i + 1]?.[1] as NetworkEvent).id);
    }
  });

  it('a URL the failed-resource source reported does not make a later successful `other` load of it look claimed', () => {
    const f = source('fetch');
    const t = setup({}, { failureSources: [f.src] });
    f.emit('before', { url: 'https://api.example.com/s' });
    f.emit('error', { url: 'https://api.example.com/s' });
    t.push(
      entry({
        name: 'https://api.example.com/s',
        initiatorType: 'other',
        startTime: 4_990,
        responseStatus: 200,
      }),
    );
    expect(t.rows).toHaveLength(2);
  });

  it('matches a claim written in a non-canonical form (host case, default port) against the browser canonical entry name', () => {
    const c = source('sse');
    const t = setup({}, { claims: [c.src] });
    c.emit('before', { url: 'https://API.example.com:443/s' });
    t.push(entry({ name: 'https://api.example.com/s', initiatorType: 'other', startTime: 4_990 }));
    expect(t.rows).toEqual([]);
  });

  it('a failure replayed long after it happened (the early buffer) is claimed by its OWN time, not the observation time', () => {
    const f = source('fetch');
    const t = setup({}, { failureSources: [f.src] }); // timeOrigin 5000 (10000 - 5000)
    t.push(
      entry({
        name: 'https://cdn.example.com/early.png',
        startTime: 1_000,
        duration: 50,
        responseEnd: 1_050,
        responseStatus: 404,
      }),
    );
    t.state.perfNow += 30_000; // the failure is reported 30 s later (on both clocks)
    t.state.clock += 30_000;
    f.emit('error', { url: 'https://cdn.example.com/early.png', timestamp: 5_000 + 1_060 });
    t.fire();
    expect(t.rows).toEqual([]);
  });

  it('a failure stamp from the future or before the origin falls back to the observation time', () => {
    const f = source('fetch');
    const t = setup({}, { failureSources: [f.src] });
    t.push(entry({ responseStatus: 404 }));
    f.emit('error', { url: 'https://cdn.example.com/a.png?v=1', timestamp: 5_000 + 9_000_000 }); // far future
    t.fire();
    expect(t.rows).toEqual([]);
  });

  it('a stamp before the origin falls outside the window, but the observation time still claims the live failure', () => {
    const f = source('fetch');
    const t = setup({}, { failureSources: [f.src] }); // timeOrigin 5000
    t.push(entry({ responseStatus: 404 })); // start 4900 end 4950
    // an own stamp BEFORE the origin (negative on the performance clock) and a stamp stepped far back both fall outside the window,
    // but the observation time still claims the live failure
    f.emit('error', { url: 'https://cdn.example.com/a.png?v=1', timestamp: 1 });
    t.fire();
    expect(t.rows).toEqual([]);
  });
  it('a failure stamp from the future is not trusted: it cannot claim an entry the observation time does not', () => {
    const f = source('fetch');
    const t = setup({}, { failureSources: [f.src] }); // timeOrigin 5000, now 5000
    // a held (404) entry that starts after the failure was observed
    t.push(entry({ responseStatus: 404, startTime: 5_100, responseEnd: 5_150, duration: 50 }));
    // its own stamp lies in that entry's window, but is later than now (a clock stepped forward): not trusted
    f.emit('error', { url: 'https://cdn.example.com/a.png?v=1', timestamp: 5_000 + 5_100 });
    t.fire();
    expect(t.rows.map(([stage]) => stage)).toEqual(['before', 'complete']);
  });
  describe('time anchoring (stored rows vs the bridge)', () => {
    // timeOrigin + performance.now() = 5 000 while the wall clock reads 10 000: a 5 s drift (sleep, or a clock adjustment)
    const drifted = { timeOrigin: 0 };

    it('stored rows are anchored on the wall clock at write time, from ONE reading per pair', () => {
      const t = setup(drifted);
      t.push(entry({ startTime: 4_900, responseEnd: 4_950, duration: 50, responseStatus: 200 }));
      const [before, complete] = t.rows.map(([, e]) => e);
      expect(before?.timestamp).toBe(10_000 - (5_000 - 4_900));
      expect(complete?.timestamp).toBe(10_000 - (5_000 - 4_950));
      expect((complete?.timestamp as number) - (before?.timestamp as number)).toBe(50);
      expect(before).not.toHaveProperty('finish');
    });

    it('a held entry is anchored when it is WRITTEN, on the wall clock then', () => {
      const t = setup(drifted);
      t.push(entry({ responseStatus: 404 }));
      t.fire(); // +100 ms on both clocks
      const [before] = t.rows.map(([, e]) => e);
      expect(before?.timestamp).toBe(10_100 - (5_100 - 4_900));
    });

    it('bridge rows keep the one monotonic clock: origin + entry time (native anchors them)', () => {
      const t = setup(drifted, { urlKey: true });
      t.push(entry({ startTime: 4_900, responseEnd: 4_950, duration: 50, responseStatus: 200 }));
      const [before, complete] = t.rows.map(([, e]) => e);
      expect(before?.timestamp).toBe(4_900);
      expect(before?.finish).toBe(4_950);
      expect(complete?.timestamp).toBe(4_950);
    });
  });

  describe('the detector hold is bounded', () => {
    it('holds only entries an element error could report (img, script, link, media); others are written at once', () => {
      const t = setup({}, {});
      for (const initiatorType of ['css', 'frame', 'font', 'other', 'image', 'object']) {
        t.push(
          entry({
            name: `https://cdn.example.com/${initiatorType}`,
            initiatorType,
            responseStatus: 0,
          }),
        );
      }
      expect(t.rows.filter(([stage]) => stage === 'before')).toHaveLength(6);
      expect(t.state.timers.filter((x) => !x.cleared)).toHaveLength(0);
      for (const initiatorType of ['img', 'script', 'link', 'video', 'audio', 'source', 'iframe']) {
        t.push(
          entry({
            name: `https://cdn.example.com/h-${initiatorType}`,
            initiatorType,
            responseStatus: 0,
          }),
        );
      }
      expect(t.rows.filter(([stage]) => stage === 'before')).toHaveLength(6); // held, not written yet
    });

    it('past the cap the OLDEST held entry is released at once (written, never dropped)', () => {
      const t = setup({}, { burst: 10_000, ratePerSecond: 10_000, maxPerSession: 100_000 });
      for (let i = 0; i < 256; i++) {
        t.push(entry({ name: `https://cdn.example.com/${i}.png`, responseStatus: 0 }));
      }
      expect(t.rows).toEqual([]); // exactly at the cap: all still held
      t.push(entry({ name: 'https://cdn.example.com/256.png', responseStatus: 0 }));
      expect(t.rows.map(([, e]) => e.url)).toEqual([
        'https://cdn.example.com/0.png',
        'https://cdn.example.com/0.png',
      ]);
      t.fire();
      const urls = t.rows.filter(([stage]) => stage === 'before').map(([, e]) => e.url);
      expect(urls).toHaveLength(257); // nothing lost
      expect(new Set(urls).size).toBe(257);
    });

    it('flushHeld writes every held entry at once, without waiting out the hold, and disarms the timer', () => {
      const t = setup({}, {});
      t.push(entry({ name: 'https://cdn.example.com/a.png', responseStatus: 0 }));
      t.push(
        entry({
          name: 'https://cdn.example.com/b.js',
          initiatorType: 'script',
          responseStatus: 404,
        }),
      );
      expect(t.rows).toEqual([]);
      t.source.flushHeld();
      expect(t.rows.filter(([stage]) => stage === 'before').map(([, e]) => e.url)).toEqual([
        'https://cdn.example.com/a.png',
        'https://cdn.example.com/b.js',
      ]);
      expect(t.state.timers.filter((x) => !x.cleared)).toHaveLength(0);
      const count = t.rows.length;
      t.fire();
      expect(t.rows).toHaveLength(count); // nothing written twice
      t.source.flushHeld(); // nothing held: a no-op
      expect(t.rows).toHaveLength(count);
    });

    it('flushHeld still skips a URL the detector has already reported, ', () => {
      const f = source('fetch');
      const t = setup({}, { failureSources: [f.src] });
      t.push(entry({ name: 'https://cdn.example.com/a.png', responseStatus: 0 }));
      f.emit('error', { url: 'https://cdn.example.com/a.png', timestamp: 10_000 });
      t.source.flushHeld();
      expect(t.rows).toEqual([]);
    });

    it('a released-by-overflow entry still honours a failure the detector already reported', () => {
      const f = source('fetch');
      const t = setup({}, { failureSources: [f.src], burst: 10_000, ratePerSecond: 10_000 });
      t.push(entry({ name: 'https://cdn.example.com/0.png', responseStatus: 0 }));
      f.emit('error', { url: 'https://cdn.example.com/0.png', timestamp: 10_000 });
      for (let i = 1; i <= 256; i++) {
        t.push(entry({ name: `https://cdn.example.com/${i}.png`, responseStatus: 0 }));
      }
      expect(t.rows).toEqual([]); // the failure was reported: no row for it, whatever released it
    });
  });
  it('a replayed failure is placed by its age on the wall clock, whatever the origin drift', () => {
    const f = source('fetch');
    const t = setup({ timeOrigin: 0 }, { failureSources: [f.src] }); // origin + now is 5 s off the wall clock
    t.push(entry({ responseStatus: 404, startTime: 4_900, responseEnd: 4_950, duration: 50 }));
    t.state.perfNow += 30_000;
    t.state.clock += 30_000;
    // the failure happened at the entry's end: 50 ms before "then" on the wall clock (10 000 - 50)
    f.emit('error', { url: 'https://cdn.example.com/a.png?v=1', timestamp: 9_950 });
    t.fire();
    expect(t.rows).toEqual([]);
  });

  it('a font file a stylesheet loads (initiator css) is held too: the failure source reports a failed font with its URL', () => {
    const f = source('fetch');
    const t = setup({}, { failureSources: [f.src] });
    t.push(
      entry({
        name: 'https://cdn.example.com/f/inter.woff2?v=3',
        initiatorType: 'css',
        responseStatus: 404,
      }),
    );
    expect(t.rows).toEqual([]);
    f.emit('error', { url: 'https://cdn.example.com/f/inter.woff2?v=3', timestamp: 10_000 });
    t.fire();
    expect(t.rows).toEqual([]); // claimed: one row for the failure, not two
    // a css image or a non-font css entry is not held
    t.push(
      entry({ name: 'https://cdn.example.com/bg.png', initiatorType: 'css', responseStatus: 404 }),
    );
    expect(t.rows.map(([stage]) => stage)).toEqual(['before', 'complete']);
  });

  it('a failed iframe is claimed by the failure source (Firefox fires an element error for it)', () => {
    const f = source('fetch');
    const t = setup({}, { failureSources: [f.src] });
    t.push(
      entry({
        name: 'https://cdn.example.com/frame.html',
        initiatorType: 'iframe',
        responseStatus: 0,
      }),
    );
    f.emit('error', { url: 'https://cdn.example.com/frame.html', timestamp: 10_000 });
    t.fire();
    expect(t.rows).toEqual([]);
  });
  it('ids continue across a relaunch on the same carrier (a stop and a launch in one document never repeat p1)', () => {
    const carrier = {};
    const idsOf = (): string[] => {
      const t = setup({}, { carrier });
      t.push(entry({ responseStatus: 200 }));
      t.off();
      return t.rows.map(([, e]) => e.id);
    };
    expect(idsOf()).toEqual(['p1', 'p1']);
    expect(idsOf()).toEqual(['p2', 'p2']);
    const other = setup({}, { carrier: {} });
    other.push(entry({ responseStatus: 200 }));
    expect(other.rows[0]?.[1].id).toBe('p1');
  });
});

describe('deferred writing (`defer`)', () => {
  // A scheduler the test drives: it holds the one planned run.
  function deferred(opts: Parameters<typeof createResourceTimingSource>[1] = {}) {
    const planned: Array<{ run: () => void; cancelled: boolean }> = [];
    const groups: number[] = [];
    let rowsInGroup = 0;
    const t = setup(
      {},
      {
        ...opts,
        defer: deferredWrites(
          (run) => {
            const job = { run, cancelled: false };
            planned.push(job);
            return () => {
              job.cancelled = true;
            };
          },
          undefined,
          () => 0,
        ), // a frozen clock: how much a run writes is deferred-writes.test.ts
        group: (run) => {
          rowsInGroup = t.rows.length;
          run();
          if (t.rows.length > rowsInGroup) groups.push(t.rows.length - rowsInGroup);
        },
      },
    );
    const pending = () => planned.filter((j) => !j.cancelled);
    /** Runs the planned job, `ms` later. */
    const step = (ms = 0): void => {
      const job = planned.shift();
      t.state.clock += ms;
      t.state.perfNow += ms;
      if (job !== undefined && !job.cancelled) job.run();
    };
    const drain = (ms = 0): void => {
      while (planned.length > 0) step(ms);
    };
    const urls = () =>
      t.rows.filter(([stage]) => stage === 'before').map(([, event]) => event.url.split('/').pop());
    return { ...t, planned, pending, step, drain, urls, groups };
  }
  const many = (n: number, over: Entry = {}) =>
    Array.from({ length: n }, (_, i) =>
      entry({
        name: `https://cdn.example.com/${i}.png`,
        startTime: 4_000 + i,
        responseEnd: 4_500 + i,
        ...over,
      }),
    );

  it('writes nothing until the host runs it, and plans one run for any number of deliveries', () => {
    const t = deferred();
    t.push(entry());
    t.push(entry({ name: 'https://cdn.example.com/b.png' }));
    expect(t.rows).toEqual([]);
    expect(t.planned).toHaveLength(1);
    t.step();
    expect(t.urls()).toEqual(['a.png?v=1', 'b.png']);
    expect(t.planned).toHaveLength(0);
  });

  it('writes 8 resources per run, each run as one group, in the order an immediate source writes them', () => {
    const immediate = setup();
    immediate.push(...many(20));
    immediate.push(entry({ name: 'https://cdn.example.com/late.png' }));
    const t = deferred();
    t.push(...many(20));
    t.push(entry({ name: 'https://cdn.example.com/late.png' }));
    t.step();
    expect(t.rows).toHaveLength(16);
    t.drain();
    expect(t.groups).toEqual([16, 16, 10]);
    expect(t.urls()).toEqual(
      immediate.rows.filter(([s]) => s === 'before').map(([, e]) => e.url.split('/').pop()),
    );
  });

  it('gives every row the timestamps of the resource, not of the time it is written', () => {
    const immediate = setup({}, { urlKey: true });
    immediate.push(entry());
    const t = deferred({ urlKey: true });
    t.push(entry());
    t.step(30_000);
    const stamps = (rows: Row[]) =>
      rows.map(([, e]) => [e.timestamp, (e as { finish?: number }).finish]);
    expect(stamps(t.rows)).toEqual(stamps(immediate.rows));
  });

  it('admits against the budget and the window as of the time each entry arrived', () => {
    // burst 2, 1 per second: an immediate source admits both first entries, then one more per elapsed second
    const t = deferred({ burst: 2, ratePerSecond: 1, recordingWindowMs: 60_000 });
    t.push(...many(2));
    t.state.perfNow += 1_000;
    t.push(entry({ name: 'https://cdn.example.com/third.png' }));
    t.push(entry({ name: 'https://cdn.example.com/fourth.png' })); // no token at its arrival
    t.drain(120_000); // long after the window: still judged as they arrived
    expect(t.urls()).toEqual(['1.png', '0.png', 'third.png']); // the first delivery goes newest first
  });

  it('decides an `other` entry against the claims of the time it arrived', () => {
    const handlers: Array<(stage: NetworkStage, e: NetworkEvent) => void> = [];
    const beacon = {
      onAny: (h: (stage: NetworkStage, e: NetworkEvent) => void) => {
        handlers.push(h);
        return () => {};
      },
    };
    const report = (url: string) =>
      handlers[0]?.('before', { url, mechanism: 'beacon' } as NetworkEvent);
    const t = deferred({ claims: [beacon as never] });
    const url = 'https://example.com/b';
    report(url);
    t.push(entry({ name: url, initiatorType: 'other', startTime: t.state.perfNow }));
    t.state.perfNow += 5_000;
    report(url); // a later request of the same URL moves the claim
    t.drain();
    expect(t.rows).toEqual([]);
  });

  it('flushHeld writes everything that waits at once, the held failures too, and cancels the planned run', () => {
    const t = deferred();
    t.push(...many(20), entry({ name: 'https://cdn.example.com/bad.png', responseStatus: 404 }));
    t.source.flushHeld();
    expect(t.urls()).toHaveLength(21);
    expect(t.pending()).toHaveLength(0);
    t.push(entry());
    expect(t.pending()).toHaveLength(1); // it plans again afterwards
  });

  it('a failed load found by a deferred run is still held for the resource-error source', () => {
    const t = deferred();
    t.push(entry({ responseStatus: 404 }));
    t.step();
    expect(t.rows).toEqual([]);
    t.fire();
    expect(t.rows).toHaveLength(2);
  });

  it('judges a held failure as of its arrival too, however late it settles', () => {
    const t = deferred({ recordingWindowMs: 60_000 });
    t.push(entry({ responseStatus: 404 }));
    t.drain(120_000); // its hold is long over: written by the run itself, no timer
    expect(t.rows).toHaveLength(2);
  });

  it('writes a failure whose hold is over in its own place, and admits as an immediate source does', () => {
    const t = deferred({ burst: 2, ratePerSecond: 1 });
    t.push(entry({ name: 'https://cdn.example.com/held.png', responseStatus: 404 }));
    t.state.perfNow += 10_000;
    t.state.clock += 10_000;
    t.push(entry({ name: 'https://cdn.example.com/ok.png' }));
    t.push(entry({ name: 'https://cdn.example.com/over.png' }));
    t.source.flushHeld();
    expect(t.urls()).toEqual(['held.png', 'ok.png', 'over.png']);
  });

  it('loses no token to a held entry that settles between two runs of an older batch', () => {
    const t = deferred({ burst: 10, ratePerSecond: 100 }); // the hold alone refills past the burst
    const bad = entry({
      name: 'https://cdn.example.com/held.png',
      responseStatus: 404,
      startTime: 4_990,
      responseEnd: 4_999,
    });
    t.push(...many(9), bad); // one delivery, newest first: the held one is in the first run
    t.step();
    t.fire(); // its hold ends and it is admitted at the time it is now, later than the rest of the batch arrived
    t.drain();
    expect(t.urls()).toHaveLength(10);
  });

  it('gains no token either: the refill is not measured again from the older batch’s time', () => {
    const t = deferred({ burst: 10, ratePerSecond: 10 });
    const bad = entry({
      name: 'https://cdn.example.com/held.png',
      responseStatus: 404,
      startTime: 4_990,
      responseEnd: 4_999,
    });
    t.push(...many(9), bad);
    t.step();
    t.fire(); // 100 ms later
    t.drain(); // one token is left
    t.state.perfNow += 100; // one more refills
    t.push(...many(3, { name: 'https://cdn.example.com/next.png' }));
    t.drain();
    expect(t.urls()).toHaveLength(12);
  });

  it('holds a failure that has waited less than the hold for the rest of it, counted from its arrival', () => {
    const t = deferred();
    t.push(entry({ responseStatus: 404 }));
    t.step(60);
    expect(t.rows).toEqual([]);
    expect(t.state.timers.at(-1)?.ms).toBe(40);
  });

  it('what was queued when the source stopped is not written when it starts again', () => {
    const t = deferred();
    t.push(entry());
    t.off();
    t.source.onAny((stage, event) => t.rows.push([stage, event]));
    t.push(
      entry({ name: 'https://cdn.example.com/next.png', startTime: 6_000, responseEnd: 6_050 }),
    );
    t.drain();
    expect(t.urls()).toEqual(['next.png']);
  });

  it('reports an entry that cannot be written and writes the ones after it', () => {
    const errors: unknown[] = [];
    const t = deferred({ onError: (e) => errors.push(e) });
    t.push(
      {
        name: 'https://cdn.example.com/bad.png',
        initiatorType: 'img',
        get responseStatus(): number {
          throw new Error('hostile');
        },
      },
      entry(),
    );
    t.drain();
    expect([t.urls(), errors.length]).toEqual([['a.png?v=1'], 1]);
  });

  it('stopping the source cancels the run and drops the queue', () => {
    const t = deferred();
    t.push(entry());
    t.off();
    expect(t.pending()).toHaveLength(0);
    t.source.flushHeld();
    expect(t.rows).toEqual([]);
  });

  it('writes everything once more than 500 wait for a run that does not come', () => {
    const t = deferred({ burst: 1_000 });
    t.push(...many(500));
    expect(t.rows).toEqual([]);
    t.push(entry());
    expect(t.rows).toHaveLength(1_002);
  });

  it('writes at once when the scheduler itself throws, and reports it', () => {
    const errors: unknown[] = [];
    const t = setup(
      {},
      {
        defer: deferredWrites(
          () => {
            throw new Error('no timers');
          },
          (e) => errors.push(e),
        ),
      },
    );
    t.push(entry());
    expect(t.rows).toHaveLength(2);
    expect(errors).toHaveLength(1);
  });

  it('runs again after a scheduler that calls back at once', () => {
    const t = setup({}, { defer: deferredWrites((run) => (run(), () => {})) });
    t.push(...many(20));
    t.push(entry());
    expect(t.rows).toHaveLength(42);
  });
});
