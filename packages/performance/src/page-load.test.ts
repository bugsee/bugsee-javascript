import type { Clock } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPerformanceController } from './controller';
import {
  collectLongTasks,
  collectNavigationTiming,
  collectPageLoadVitals,
  collectResourceTiming,
  stampClsAttribution,
  stampLcpAttribution,
} from './page-load';
import type { RecordChildSpanOptions } from './span';
import { createTransactionStore } from './transaction-store';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';

const entry = (
  over: Partial<PerformanceEntryLike> & Record<string, unknown>,
): PerformanceEntryLike =>
  ({ name: '', entryType: 'x', startTime: 0, duration: 0, ...over }) as never;

// A multi-type PerformanceObserver fake: instances tracked by entry type + durationThreshold.
function fakeObservers() {
  const instances: FakePO[] = [];
  class FakePO {
    static supportedEntryTypes = [
      'paint',
      'largest-contentful-paint',
      'layout-shift',
      'event',
      'first-input',
      'long-animation-frame',
    ];
    readonly cb: (list: { getEntries(): PerformanceEntryLike[] }) => void;
    observed: { type: string; durationThreshold?: number } | undefined;
    constructor(cb: (list: { getEntries(): PerformanceEntryLike[] }) => void) {
      this.cb = cb;
      instances.push(this);
    }
    observe(o: { type: string; durationThreshold?: number }) {
      this.observed = o;
    }
    disconnected = false;
    disconnect() {
      this.disconnected = true;
    }
    pending: PerformanceEntryLike[] = [];
    takeRecords(): PerformanceEntryLike[] {
      return this.pending.splice(0);
    }
    emit(entries: PerformanceEntryLike[]) {
      this.cb({ getEntries: () => entries });
    }
  }
  const emit = (type: string, entries: PerformanceEntryLike[], threshold?: number) =>
    instances
      .find(
        (i) =>
          i.observed?.type === type &&
          (threshold === undefined || i.observed?.durationThreshold === threshold),
      )
      ?.emit(entries);
  const queue = (type: string, entries: PerformanceEntryLike[]) =>
    instances.find((i) => i.observed?.type === type)?.pending.push(...entries);
  return { Ctor: FakePO as never, emit, instances, queue };
}

function fakeTarget(extra: Record<string, unknown> = {}) {
  const listeners = new Map<string, (() => void)[]>();
  return {
    addEventListener: (type: string, l: () => void) => {
      (listeners.get(type) ?? listeners.set(type, []).get(type))?.push(l);
    },
    emit: (type: string) => {
      for (const l of listeners.get(type) ?? []) l();
    },
    ...extra,
  };
}

const clock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };

describe('collectPageLoadVitals', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('collects all five vitals into a finished pageload transaction', () => {
    const { Ctor, emit } = fakeObservers();
    const win = fakeTarget();
    const doc = fakeTarget({ visibilityState: 'visible' });
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: {
        now: () => 100_000, // well past responseStart so TTFB validates (responseStart < now)
        interactionCount: 1, // native counter → no INP polyfill observer
        getEntriesByType: (type: string) =>
          type === 'navigation'
            ? [
                entry({
                  entryType: 'navigation',
                  type: 'navigate',
                  domainLookupStart: 10,
                  domainLookupEnd: 30,
                  connectStart: 30,
                  secureConnectionStart: 50,
                  connectEnd: 80,
                  requestStart: 80,
                  responseStart: 300,
                  responseEnd: 400,
                  domInteractive: 500,
                  loadEventEnd: 800,
                }),
              ]
            : [],
      } as never,
      queueMicrotask: (cb) => cb(),
      document: doc as never,
      window: win as never,
    };
    const store = createTransactionStore();
    const api = createPerformanceController({ clock, store, appVersion: '1.0' });

    collectPageLoadVitals(env, api, { name: '/checkout' });

    // TTFB is read immediately; the paint metric reports at paint; LCP/CLS/INP stream then finalize.
    emit('paint', [entry({ entryType: 'paint', name: 'first-contentful-paint', startTime: 800 })]);
    emit('largest-contentful-paint', [
      entry({ entryType: 'largest-contentful-paint', startTime: 1500 }),
    ]);
    emit('layout-shift', [
      entry({ entryType: 'layout-shift', startTime: 0, value: 0.05, hadRecentInput: false }),
    ]);
    emit(
      'event',
      [
        entry({
          entryType: 'event',
          startTime: 0,
          duration: 90,
          interactionId: 1,
          processingStart: 10,
          processingEnd: 70,
        }),
      ],
      40,
    );
    emit('long-animation-frame', [
      entry({
        entryType: 'long-animation-frame',
        startTime: 5,
        duration: 90,
        scripts: [{ invoker: 'window.onload', sourceURL: 'https://a.test/app.js?x=1' }],
      }),
    ]);
    expect(store.size()).toBe(0); // nothing buffered until the page is hidden

    win.emit('pagehide'); // LCP/CLS/INP finalize, then the transaction finishes

    const [txn] = store.drain();
    expect(txn).toMatchObject({ name: '/checkout', operation: 'pageload', appVersion: '1.0' });
    expect(txn?.spans).toEqual([
      expect.objectContaining({
        operation: 'ui.long-animation-frame',
        attributes: {
          'loaf.script_count': 1,
          'loaf.scripts': [{ invoker: 'window.onload', source_url: 'https://a.test/app.js' }],
        },
      }),
    ]);
    expect(txn?.attributes).toMatchObject({
      'web_vital.ttfb.value': 300,
      'web_vital.ttfb.rating': 'good',
      'web_vital.fcp.value': 800,
      'web_vital.lcp.value': 1500,
      'web_vital.lcp.rating': 'good',
      'web_vital.cls.value': 0.05,
      'web_vital.inp.value': 90,
      'web_vital.inp.rating': 'good',
      'web_vital.inp.input_delay': 10,
      'web_vital.inp.processing_duration': 60,
      'web_vital.inp.presentation_delay': 20,
      // navigation-timing breakdown collected at finalize
      'nav.dns_ms': 20,
      'nav.connect_ms': 50,
      'nav.tls_ms': 30,
      'nav.request_ms': 220,
      'nav.response_ms': 100,
      'nav.dom_interactive_ms': 500,
      'nav.load_ms': 800,
    });
  });

  describe('LCP / CLS attribution attributes', () => {
    const pageload = (
      lcp: Record<string, unknown> | undefined,
      shiftEntry: Record<string, unknown> | undefined,
      resources: PerformanceEntryLike[] = [],
    ) => {
      const { Ctor, emit } = fakeObservers();
      const win = fakeTarget();
      const env: WebVitalsEnv = {
        PerformanceObserver: Ctor,
        performance: {
          now: () => 100_000,
          interactionCount: 1,
          getEntriesByType: (type: string) =>
            type === 'navigation'
              ? [entry({ entryType: 'navigation', responseStart: 200.4 })]
              : type === 'resource'
                ? resources
                : [],
        } as never,
        queueMicrotask: (cb) => cb(),
        document: fakeTarget({ visibilityState: 'visible' }) as never,
        window: win as never,
        describeNode: (n) => (n as { l: string }).l,
        isNodeMasked: () => false,
      };
      const store = createTransactionStore();
      collectPageLoadVitals(env, createPerformanceController({ clock, store }), { name: '/' });
      if (lcp)
        emit('largest-contentful-paint', [
          entry({ entryType: 'largest-contentful-paint', ...lcp }),
        ]);
      if (shiftEntry)
        emit('layout-shift', [
          entry({ entryType: 'layout-shift', hadRecentInput: false, ...shiftEntry }),
        ]);
      win.emit('pagehide');
      return store.drain()[0]?.attributes;
    };

    it('stamps the LCP element, sanitized url, size and the four rounded sub-parts', () => {
      const attrs = pageload(
        {
          startTime: 1000.6,
          element: { l: 'img#hero' },
          url: 'https://c.example/hero.jpg',
          size: 5000,
        },
        undefined,
        [entry({ name: 'https://c.example/hero.jpg', startTime: 350.2, responseEnd: 800.2 })],
      );
      expect(attrs).toMatchObject({
        'web_vital.lcp.element': 'img#hero',
        'web_vital.lcp.url': 'https://c.example/hero.jpg',
        'web_vital.lcp.size': 5000,
        'web_vital.lcp.ttfb_ms': 200,
        'web_vital.lcp.resource_load_delay_ms': 150,
        'web_vital.lcp.resource_load_time_ms': 450,
        'web_vital.lcp.render_delay_ms': 200,
      });
    });

    it('a text LCP stamps only what exists (no element/url/size), but still the sub-parts', () => {
      const attrs = pageload({ startTime: 900 }, undefined);
      expect(
        (attrs as Record<string, unknown> | undefined)?.['web_vital.lcp.element'],
      ).toBeUndefined();
      expect((attrs as Record<string, unknown> | undefined)?.['web_vital.lcp.url']).toBeUndefined();
      expect(
        (attrs as Record<string, unknown> | undefined)?.['web_vital.lcp.size'],
      ).toBeUndefined();
      expect(attrs).toMatchObject({
        'web_vital.lcp.ttfb_ms': 200,
        'web_vital.lcp.resource_load_delay_ms': 0,
        'web_vital.lcp.resource_load_time_ms': 0,
        'web_vital.lcp.render_delay_ms': 700,
      });
    });

    it('stamps the largest CLS shift (value, rounded time, shifted nodes) and omits empty sources', () => {
      const withNodes = pageload(undefined, {
        startTime: 12.6,
        value: 0.3,
        sources: [{ node: { l: 'div.ad' } }],
      });
      expect(withNodes).toMatchObject({
        'web_vital.cls.largest_shift_value': 0.3,
        'web_vital.cls.largest_shift_time_ms': 13,
        'web_vital.cls.largest_shift_sources': ['div.ad'],
      });
      const noSources = pageload(undefined, { startTime: 1, value: 0.3 });
      expect(noSources).toMatchObject({ 'web_vital.cls.largest_shift_value': 0.3 });
      expect(
        (noSources as Record<string, unknown> | undefined)?.['web_vital.cls.largest_shift_sources'],
      ).toBeUndefined();
    });

    it('a later report clears what an earlier candidate stamped (LCP and CLS)', () => {
      const attrs: Record<string, unknown> = {};
      const span = {
        setAttribute: (k: string, v: unknown) => {
          attrs[k] = v;
          return span;
        },
      };
      stampLcpAttribution(span as never, {
        element: 'img#hero',
        url: 'https://x/hero.jpg',
        size: 9,
        timeToFirstByte: 1.4,
        resourceLoadDelay: 2,
        resourceLoadDuration: 3,
        elementRenderDelay: 4,
      });
      expect(attrs['web_vital.lcp.url']).toBe('https://x/hero.jpg');
      stampLcpAttribution(span as never, { size: 5 }); // a text candidate
      expect(attrs['web_vital.lcp.size']).toBe(5);
      for (const k of [
        'element',
        'url',
        'ttfb_ms',
        'resource_load_delay_ms',
        'resource_load_time_ms',
        'render_delay_ms',
      ]) {
        expect(attrs[`web_vital.lcp.${k}`], k).toBeUndefined();
      }
      stampClsAttribution(span as never, {
        largestShiftValue: 0.3,
        largestShiftTime: 1,
        largestShiftSources: ['div.ad'],
      });
      expect(attrs['web_vital.cls.largest_shift_sources']).toEqual(['div.ad']);
      stampClsAttribution(span as never, {
        largestShiftValue: 0.4,
        largestShiftTime: 2,
        largestShiftSources: [],
      });
      expect(attrs['web_vital.cls.largest_shift_value']).toBe(0.4);
      expect(attrs['web_vital.cls.largest_shift_sources']).toBeUndefined();
    });

    it('stamps no CLS attribution on a shift-free page', () => {
      expect(pageload(undefined, undefined)).not.toHaveProperty(
        'web_vital.cls.largest_shift_value',
      );
    });
  });

  it('records the app User Timing as pageload spans only when userTiming is set, and stops at finalize', () => {
    const run = (userTiming?: { includeDetail?: boolean } | false) => {
      const { Ctor, emit, instances } = fakeObservers();
      (Ctor as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes.push(
        'mark',
        'measure',
      );
      const win = fakeTarget();
      const env: WebVitalsEnv = {
        PerformanceObserver: Ctor,
        performance: {
          now: () => 100_000,
          timeOrigin: 5000,
          interactionCount: 1,
          getEntriesByType: () => [],
        } as never,
        queueMicrotask: (cb) => cb(),
        document: fakeTarget({ visibilityState: 'visible' }) as never,
        window: win as never,
      };
      const store = createTransactionStore();
      const api = createPerformanceController({ clock, store });
      collectPageLoadVitals(env, api, {
        name: '/p',
        ...(userTiming !== undefined ? { userTiming } : {}),
      });
      emit('mark', [entry({ name: 'app-ready', entryType: 'mark', startTime: 10, detail: 'd' })]);
      win.emit('pagehide');
      const po = instances.filter((i) => i.observed?.type === 'mark');
      if (userTiming) expect(po.every((i) => i.disconnected)).toBe(true); // stopped at finalize
      return store.drain()[0]?.spans ?? [];
    };
    const on = run({ includeDetail: true });
    expect(on.map((x) => [x.operation, x.description, x.attributes])).toEqual([
      ['user_timing.mark', 'app-ready', { 'user_timing.detail': 'd' }],
    ]);
    expect(run()).toEqual([]);
    expect(run(false)).toEqual([]);
  });

  it('omits the INP sub-part attributes when the entry has no processing timestamps', () => {
    const { Ctor, emit } = fakeObservers();
    const win = fakeTarget();
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: { now: () => 100_000, interactionCount: 1, getEntriesByType: () => [] } as never,
      queueMicrotask: (cb) => cb(),
      document: fakeTarget({ visibilityState: 'visible' }) as never,
      window: win as never,
    };
    const store = createTransactionStore();
    const api = createPerformanceController({ clock, store, appVersion: '1.0' });
    collectPageLoadVitals(env, api, { name: '/p' });
    emit(
      'event',
      [entry({ entryType: 'event', startTime: 0, duration: 90, interactionId: 1 })],
      40,
    );
    win.emit('pagehide');
    const attrs = store.drain()[0]?.attributes ?? {};
    expect(attrs['web_vital.inp.value']).toBe(90);
    for (const part of ['input_delay', 'processing_duration', 'presentation_delay']) {
      expect(attrs[`web_vital.inp.${part}`]).toBeUndefined();
    }
  });

  it('INP sub-parts aggregate ALL entries of the winning interaction (pointerdown + click)', () => {
    const { Ctor, emit } = fakeObservers();
    const win = fakeTarget();
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: { now: () => 100_000, interactionCount: 1, getEntriesByType: () => [] } as never,
      queueMicrotask: (cb) => cb(),
      document: fakeTarget({ visibilityState: 'visible' }) as never,
      window: win as never,
    };
    const store = createTransactionStore();
    const api = createPerformanceController({ clock, store, appVersion: '1.0' });
    collectPageLoadVitals(env, api, { name: '/p' });
    emit(
      'event',
      [
        entry({
          entryType: 'event',
          startTime: 100,
          duration: 150,
          interactionId: 1,
          processingStart: 110,
          processingEnd: 120,
        }),
        entry({
          entryType: 'event',
          startTime: 140,
          duration: 110,
          interactionId: 1,
          processingStart: 150,
          processingEnd: 230,
        }),
      ],
      40,
    );
    win.emit('pagehide');
    const attrs = store.drain()[0]?.attributes ?? {};
    expect(attrs['web_vital.inp.input_delay']).toBe(10);
    expect(attrs['web_vital.inp.processing_duration']).toBe(120);
    expect(attrs['web_vital.inp.presentation_delay']).toBe(20);
  });

  it('a later INP report without processing timestamps clears the earlier split (no stale attributes)', () => {
    const { Ctor, emit } = fakeObservers();
    const win = fakeTarget();
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: { now: () => 100_000, interactionCount: 1, getEntriesByType: () => [] } as never,
      queueMicrotask: (cb) => cb(),
      document: fakeTarget({ visibilityState: 'visible' }) as never,
      window: win as never,
    };
    const store = createTransactionStore();
    const api = createPerformanceController({ clock, store, appVersion: '1.0' });
    let txn: { getAttributes(): Record<string, unknown> } | undefined;
    const start = api.startTransaction.bind(api);
    api.startTransaction = ((o: never) => {
      const t = start(o);
      txn = t;
      return t;
    }) as never;
    collectPageLoadVitals(env, api, { name: '/p' });
    emit(
      'event',
      [
        entry({
          entryType: 'event',
          startTime: 0,
          duration: 90,
          interactionId: 1,
          processingStart: 10,
          processingEnd: 70,
        }),
      ],
      40,
    );
    win.emit('pagehide'); // first report: INP 90 with its split
    expect(txn?.getAttributes()['web_vital.inp.input_delay']).toBe(10);
    emit(
      'event',
      [entry({ entryType: 'event', startTime: 500, duration: 300, interactionId: 2 })],
      40,
    );
    win.emit('pagehide'); // second report: a worse interaction with NO timestamps
    const attrs = txn?.getAttributes() ?? {};
    expect(attrs['web_vital.inp.value']).toBe(300);
    expect(attrs['web_vital.inp.input_delay']).toBeUndefined();
    expect(attrs['web_vital.inp.processing_duration']).toBeUndefined();
    expect(attrs['web_vital.inp.presentation_delay']).toBeUndefined();
  });

  it('navigation timing: emits nav.<phase>_ms durations + milestones, skipping zero/missing phases', () => {
    const attrsFor = (nav?: Record<string, unknown>) => {
      const attrs: Record<string, unknown> = {};
      const span = {
        setAttribute: (k: string, v: unknown) => {
          attrs[k] = v;
          return span;
        },
      };
      const env: WebVitalsEnv = {
        performance: {
          now: () => 0,
          getEntriesByType: (type: string) =>
            type === 'navigation' && nav ? [entry({ entryType: 'navigation', ...nav })] : [],
        } as never,
      };
      collectNavigationTiming(env, span as never);
      return attrs;
    };

    expect(
      attrsFor({
        domainLookupStart: 10,
        domainLookupEnd: 30,
        connectStart: 30,
        secureConnectionStart: 50,
        connectEnd: 80,
        requestStart: 80,
        responseStart: 300,
        responseEnd: 400,
        domInteractive: 500,
        domContentLoadedEventEnd: 600,
        loadEventEnd: 800,
      }),
    ).toEqual({
      'nav.dns_ms': 20,
      'nav.connect_ms': 50,
      'nav.tls_ms': 30,
      'nav.request_ms': 220,
      'nav.response_ms': 100,
      'nav.dom_interactive_ms': 500,
      'nav.dom_content_loaded_ms': 600,
      'nav.load_ms': 800,
    });

    // cache hit (dns 0), no TLS (secureConnectionStart 0), HTML still streaming (responseEnd 0) → skipped
    expect(
      attrsFor({
        domainLookupStart: 0,
        domainLookupEnd: 0,
        connectStart: 30,
        connectEnd: 80,
        secureConnectionStart: 0,
        requestStart: 80,
        responseStart: 300,
        responseEnd: 0,
      }),
    ).toEqual({ 'nav.connect_ms': 50, 'nav.request_ms': 220 });

    // a phase whose end precedes its start (clock anomaly) → skipped, never a negative duration
    expect(attrsFor({ requestStart: 500, responseStart: 100 })).toEqual({});

    expect(attrsFor()).toEqual({}); // no navigation entry → nothing
  });

  it('navigation timing confidence: tags nav.confidence + trigger rate only when well-formed', () => {
    const attrsFor = (confidence: unknown, hostile = false) => {
      const attrs: Record<string, unknown> = {};
      const span = {
        setAttribute: (k: string, v: unknown) => {
          attrs[k] = v;
          return span;
        },
      };
      const nav = entry({ entryType: 'navigation' }) as unknown as Record<string, unknown>;
      if (hostile) {
        Object.defineProperty(nav, 'confidence', {
          get() {
            throw new Error('boom');
          },
        });
      } else {
        nav.confidence = confidence;
      }
      const env: WebVitalsEnv = {
        performance: {
          now: () => 0,
          getEntriesByType: (type: string) => (type === 'navigation' ? [nav] : []),
        } as never,
      };
      collectNavigationTiming(env, span as never);
      return attrs;
    };
    const expected = (value: string, rate: number) => ({
      'nav.confidence': value,
      'nav.confidence_randomized_trigger_rate': rate,
    });
    expect(attrsFor({ value: 'high', randomizedTriggerRate: 0.1 })).toEqual(expected('high', 0.1));
    expect(attrsFor({ value: 'low', randomizedTriggerRate: 0 })).toEqual(expected('low', 0));
    // absent / null (spec: null when domInteractive is 0) → nothing
    expect(attrsFor(undefined)).toEqual({});
    expect(attrsFor(null)).toEqual({});
    // malformed → nothing (both omitted)
    expect(attrsFor('high')).toEqual({});
    expect(attrsFor({ value: 'medium', randomizedTriggerRate: 0.1 })).toEqual({});
    expect(attrsFor({ value: 1, randomizedTriggerRate: 0.1 })).toEqual({});
    expect(attrsFor({ value: 'high' })).toEqual({});
    expect(attrsFor({ value: 'high', randomizedTriggerRate: '0.1' })).toEqual({});
    expect(attrsFor({ value: 'high', randomizedTriggerRate: Number.NaN })).toEqual({});
    expect(attrsFor({ value: 'high', randomizedTriggerRate: 1 })).toEqual({});
    expect(attrsFor({ value: 'high', randomizedTriggerRate: -0.1 })).toEqual({});
    // hostile getter never throws
    expect(attrsFor(undefined, true)).toEqual({});
    // hostile nested getter
    const nested = {
      get value(): string {
        throw new Error('boom');
      },
      randomizedTriggerRate: 0.1,
    };
    expect(attrsFor(nested)).toEqual({});
  });

  it('resource timing: records resource.<initiatorType> spans with normalized url + size/status attrs', () => {
    const recordOn = (resources: Record<string, unknown>[], timeOrigin = 1000) => {
      const calls: { op: string; opts: RecordChildSpanOptions }[] = [];
      const span = {
        recordChildSpan: (op: string, opts: RecordChildSpanOptions) => {
          calls.push({ op, opts });
        },
      };
      const env: WebVitalsEnv = {
        performance: {
          now: () => 0,
          timeOrigin,
          getEntriesByType: (type: string) =>
            type === 'resource' ? resources.map((r) => entry({ entryType: 'resource', ...r })) : [],
        } as never,
      };
      collectResourceTiming(env, span as never);
      return calls;
    };

    // a normal asset → resource.<type> span with times (timeOrigin + start .. +duration), cleaned url, attrs
    expect(
      recordOn([
        {
          name: 'https://x.test/app.js?v=2#h',
          startTime: 10,
          duration: 40,
          initiatorType: 'script',
          responseStatus: 200,
          transferSize: 5000,
          encodedBodySize: 4000,
          decodedBodySize: 9000,
        },
      ]),
    ).toEqual([
      {
        op: 'resource.script',
        opts: {
          startTimestampMs: 1010,
          endTimestampMs: 1050,
          description: 'https://x.test/app.js', // query + fragment stripped
          attributes: {
            'http.status_code': 200,
            'http.transfer_size': 5000,
            'http.encoded_body_size': 4000,
            'http.decoded_body_size': 9000,
          },
        },
      },
    ]);

    // #496: the free diagnostic fields ride along; absent / wrong-typed ones are omitted
    expect(
      recordOn([
        {
          name: 'https://x.test/a.css',
          startTime: 10,
          duration: 5,
          initiatorType: 'link',
          nextHopProtocol: 'h3',
          deliveryType: 'cache',
          renderBlockingStatus: 'blocking',
          firstInterimResponseStart: 12,
          finalResponseHeadersStart: 14,
          contentEncoding: 'br',
          responseStatus: 200,
        },
        {
          name: 'https://x.test/b.css',
          startTime: 10,
          duration: 5,
          nextHopProtocol: 7,
          contentEncoding: '',
        },
      ]).map((c) => c.opts.attributes),
    ).toEqual([
      {
        'network.protocol.name': 'http',
        'network.protocol.version': '3',
        'resource.delivery_type': 'cache',
        'resource.render_blocking_status': 'blocking',
        'resource.first_interim_response_ms': 2,
        'resource.final_response_headers_ms': 4,
        'resource.content_encoding': 'br',
        'http.status_code': 200,
      },
      {},
    ]);

    // responseStatus: only a positive number is a status (wrong types and 0 omitted)
    expect(
      recordOn(
        ['200', 'abc', {}, 0, -1, Number.NaN, 404].map((responseStatus) => ({
          name: 'https://x.test/s.js',
          startTime: 0,
          duration: 1,
          responseStatus,
        })),
      ).map((c) => c.opts.attributes),
    ).toEqual([{}, {}, {}, {}, {}, {}, { 'http.status_code': 404 }]);

    // fetch/xhr are skipped (deduped by the http instrumentation); a no-initiatorType resource → other.
    expect(
      recordOn([
        { name: 'a', startTime: 0, duration: 1, initiatorType: 'fetch' },
        { name: 'b', startTime: 0, duration: 1, initiatorType: 'xmlhttprequest' },
        { name: 'https://x/p', startTime: 0, duration: 1 },
      ]).map((c) => c.op),
    ).toEqual(['resource.other']);

    // data:/blob: collapsed; a 0 status / 0 sizes (cross-origin opaque) yield no attributes.
    const collapsed = recordOn([
      { name: 'data:image/png;base64,AAAA', startTime: 0, duration: 1, initiatorType: 'img' },
      {
        name: 'x.js',
        startTime: 0,
        duration: 1,
        initiatorType: 'script',
        responseStatus: 0,
        transferSize: 0,
      },
    ]);
    expect(collapsed[0]?.opts.description).toBe('data:…');
    // a session id in the PATH survives the query strip, so it is redacted (the query is gone either way)
    expect(
      recordOn([
        {
          name: 'https://x.test/a;jsessionid=SECRET0/app.js?v=1',
          startTime: 0,
          duration: 1,
          initiatorType: 'script',
        },
      ])[0]?.opts.description,
    ).toBe('https://x.test/a;jsessionid=%3Credacted%3E/app.js');
    // `;key=` / `;code=` matrix parameters in a resource path are redacted too (the query is stripped either way)
    expect(
      recordOn([
        {
          name: 'https://x.test/a;key=S1;code=S2/app.js?key=S3&code=S4#code=S5',
          startTime: 0,
          duration: 1,
          initiatorType: 'script',
        },
      ])[0]?.opts.description,
    ).toBe('https://x.test/a;key=%3Credacted%3E;code=%3Credacted%3E/app.js');
    expect(collapsed[1]?.opts.attributes).toEqual({});

    // capped so a resource-heavy page can't bloat the bundle.
    expect(
      recordOn(
        Array.from({ length: 150 }, (_, i) => ({
          name: `r${i}.js`,
          startTime: 0,
          duration: 1,
          initiatorType: 'script',
        })),
      ),
    ).toHaveLength(100);
  });

  it('long tasks: records a ui.long-task span per observed long task (capped, attribution as description)', () => {
    const instances: { emit: (e: PerformanceEntryLike[]) => void }[] = [];
    class FakePO {
      static supportedEntryTypes = ['longtask'];
      cb: (list: { getEntries(): PerformanceEntryLike[] }) => void;
      constructor(cb: (list: { getEntries(): PerformanceEntryLike[] }) => void) {
        this.cb = cb;
        instances.push({ emit: (e) => this.cb({ getEntries: () => e }) });
      }
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    const calls: { op: string; opts: RecordChildSpanOptions }[] = [];
    const span = {
      recordChildSpan: (op: string, opts: RecordChildSpanOptions) => {
        calls.push({ op, opts });
      },
    };
    const env: WebVitalsEnv = {
      PerformanceObserver: FakePO as never,
      performance: { now: () => 0, timeOrigin: 1000, getEntriesByType: () => [] } as never,
      queueMicrotask: (cb) => cb(),
    };
    collectLongTasks(env, span as never);

    instances[0]?.emit([
      entry({ name: 'self', entryType: 'longtask', startTime: 200, duration: 80 }),
    ]);
    expect(calls[0]).toEqual({
      op: 'ui.long-task',
      opts: { startTimestampMs: 1200, endTimestampMs: 1280, description: 'self' },
    });
    // a nameless long task → no description
    instances[0]?.emit([entry({ name: '', entryType: 'longtask', startTime: 0, duration: 60 })]);
    expect(calls[1]?.opts).toEqual({ startTimestampMs: 1000, endTimestampMs: 1060 });
    // cap: emit far more than the limit
    instances[0]?.emit(
      Array.from({ length: 60 }, (_, i) =>
        entry({ name: 'self', entryType: 'longtask', startTime: i, duration: 50 }),
      ),
    );
    expect(calls).toHaveLength(50); // 2 already + 48 more before hitting the cap of 50

    // no longtask support → no-op, no throw
    const noop: { op: string; opts: RecordChildSpanOptions }[] = [];
    collectLongTasks(
      {} as never,
      {
        recordChildSpan: (op: string, opts: RecordChildSpanOptions) => noop.push({ op, opts }),
      } as never,
    );
    expect(noop).toEqual([]);
  });

  it('still finishes the pageload transaction even where the vitals APIs are absent, finalizing once', () => {
    const store = createTransactionStore();
    const api = createPerformanceController({ clock, store });
    const win = fakeTarget();
    collectPageLoadVitals({ window: win as never }, api, { name: '/' });
    expect(store.size()).toBe(0);
    win.emit('pagehide');
    win.emit('pagehide'); // a second hidden is a no-op (the finalized guard)
    const drained = store.drain();
    expect(drained).toHaveLength(1); // finished exactly once
    expect(drained[0]).toMatchObject({ name: '/', operation: 'pageload' });
    expect(drained[0]?.attributes).toBeUndefined(); // no vitals collected → no attributes
  });

  // These spans nest as children of `transaction`, whose own startTimestampMs is a real epoch value — an
  // unusable `timeOrigin` (NaN, or a literal 0) must not silently mis-anchor a child ~1970 (or NaN) inside
  // it. `?? 0` (the pre-fix code) only screens `null`/`undefined`, so a NaN/0 sailed straight through.
  describe('resolveTimeOrigin usage (collectResourceTiming / collectLongTasks)', () => {
    const resourceEnv = (performance: Partial<WebVitalsEnv['performance']>): WebVitalsEnv => ({
      performance: {
        now: () => 0,
        getEntriesByType: (type: string) =>
          type === 'resource'
            ? [
                entry({
                  entryType: 'resource',
                  startTime: 10,
                  duration: 5,
                  initiatorType: 'script',
                }),
              ]
            : [],
        ...performance,
      } as never,
    });

    it('collectResourceTiming falls back when timeOrigin is NaN (typeof NaN === "number")', () => {
      const calls: RecordChildSpanOptions[] = [];
      const span = {
        recordChildSpan: (_op: string, opts: RecordChildSpanOptions) => calls.push(opts),
      };
      vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      collectResourceTiming(resourceEnv({ timeOrigin: NaN }), span as never);
      expect(calls[0]?.startTimestampMs).toBe(1_000_010); // 1_000_000 (origin, now()=0) + startTime(10)
      expect(Number.isNaN(calls[0]?.startTimestampMs)).toBe(false);
    });

    it('collectResourceTiming falls back when timeOrigin is a non-number arriving through an unchecked cast', () => {
      const calls: RecordChildSpanOptions[] = [];
      const span = {
        recordChildSpan: (_op: string, opts: RecordChildSpanOptions) => calls.push(opts),
      };
      vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      collectResourceTiming(
        resourceEnv({ timeOrigin: 'nope' as unknown as number }),
        span as never,
      );
      expect(calls[0]?.startTimestampMs).toBe(1_000_010);
    });

    it('collectResourceTiming falls back when timeOrigin is a literal 0 (not a real epoch anchor)', () => {
      const calls: RecordChildSpanOptions[] = [];
      const span = {
        recordChildSpan: (_op: string, opts: RecordChildSpanOptions) => calls.push(opts),
      };
      vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      collectResourceTiming(resourceEnv({ timeOrigin: 0 }), span as never);
      expect(calls[0]?.startTimestampMs).toBe(1_000_010); // NOT 0 + 10
    });

    it('collectLongTasks falls back when timeOrigin is NaN/0/an unchecked non-number cast', () => {
      class FakePO {
        static supportedEntryTypes = ['longtask'];
        cb: (list: { getEntries(): PerformanceEntryLike[] }) => void;
        constructor(cb: (list: { getEntries(): PerformanceEntryLike[] }) => void) {
          this.cb = cb;
        }
        observe() {
          this.cb({ getEntries: () => [] }); // unused here — this suite drives collectResourceTiming
        }
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      for (const timeOrigin of [NaN, 0, 'nope' as unknown as number]) {
        const instances: { emit: (e: PerformanceEntryLike[]) => void }[] = [];
        class ObservingPO extends FakePO {
          constructor(cb: (list: { getEntries(): PerformanceEntryLike[] }) => void) {
            super(cb);
            instances.push({ emit: (e) => cb({ getEntries: () => e }) });
          }
        }
        const calls: RecordChildSpanOptions[] = [];
        const span = {
          recordChildSpan: (_op: string, opts: RecordChildSpanOptions) => calls.push(opts),
        };
        const env: WebVitalsEnv = {
          PerformanceObserver: ObservingPO as never,
          performance: { now: () => 0, timeOrigin, getEntriesByType: () => [] } as never,
          queueMicrotask: (cb) => cb(),
        };
        vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
        collectLongTasks(env, span as never);
        instances[0]?.emit([
          entry({ name: 'x', entryType: 'longtask', startTime: 50, duration: 10 }),
        ]);
        expect(calls[0]?.startTimestampMs).toBe(2_000_050); // 2_000_000 (origin) + startTime(50)
        expect(calls[0]?.endTimestampMs).toBe(2_000_060);
        vi.restoreAllMocks();
      }
    });
  });

  describe('INP <-> LoAF linkage (#555)', () => {
    const run = (frames: [number, number][], before: boolean) => {
      const { Ctor, emit } = fakeObservers();
      const win = fakeTarget();
      const env: WebVitalsEnv = {
        PerformanceObserver: Ctor,
        performance: {
          now: () => 100_000,
          interactionCount: 1,
          getEntriesByType: () => [],
        } as never,
        queueMicrotask: (cb) => cb(),
        document: fakeTarget({ visibilityState: 'visible' }) as never,
        window: win as never,
      };
      const store = createTransactionStore();
      const api = createPerformanceController({ clock, store, appVersion: '1.0' });
      const realStart = api.startTransaction.bind(api);
      let liveScripts: unknown;
      collectPageLoadVitals(
        env,
        {
          ...api,
          startTransaction: (o: Parameters<typeof api.startTransaction>[0]) => {
            const t = realStart(o);
            const set = t.setAttribute.bind(t);
            t.setAttribute = ((k: string, v: unknown) => {
              if (k === 'web_vital.inp.loaf_scripts') liveScripts = v;
              return set(k, v);
            }) as typeof t.setAttribute;
            return t;
          },
        } as typeof api,
        { name: '/p' },
      );
      const sendFrames = () =>
        emit(
          'long-animation-frame',
          frames.map(([startTime, end], i) =>
            entry({
              entryType: 'long-animation-frame',
              startTime,
              duration: end - startTime,
              scripts: [{ invoker: `h${i}`, sourceURL: 'https://a.test/app.js?secret=1' }],
            }),
          ),
        );
      const sendInp = () =>
        emit(
          'event',
          [
            entry({
              entryType: 'event',
              startTime: 0,
              duration: 90,
              interactionId: 1,
              processingStart: 10,
              processingEnd: 70,
            }),
          ],
          40,
        );
      if (before) {
        sendFrames();
        sendInp();
      } else {
        sendInp();
        sendFrames();
      }
      // Linked LIVE (not only at hide): proves INP reports as it changes, so a late frame still links.
      const live = liveScripts;
      win.emit('pagehide');
      const attrs = store.drain()[0]?.attributes ?? {};
      expect(live).toEqual(attrs['web_vital.inp.loaf_scripts']);
      return attrs;
    };

    for (const before of [true, false]) {
      it(`one overlapping frame links its sanitized scripts (frame ${before ? 'before' : 'after'} INP)`, () => {
        expect(run([[5, 95]], before)['web_vital.inp.loaf_scripts']).toEqual([
          { invoker: 'h0', source_url: 'https://a.test/app.js' },
        ]);
      });
      it(`two overlapping frames attach nothing (frame ${before ? 'before' : 'after'} INP)`, () => {
        expect(
          run(
            [
              [5, 40],
              [50, 95],
            ],
            before,
          )['web_vital.inp.loaf_scripts'],
        ).toBeUndefined();
      });
      it(`no overlapping frame attaches nothing (frame ${before ? 'before' : 'after'} INP)`, () => {
        expect(run([[200, 300]], before)['web_vital.inp.loaf_scripts']).toBeUndefined();
      });
    }
  });

  describe('derived INP attributes track the entries at finalize (#555 review)', () => {
    it('re-derives sub-parts from a late same-interaction entry that did not change the value', () => {
      const { Ctor, emit } = fakeObservers();
      const win = fakeTarget();
      const env: WebVitalsEnv = {
        PerformanceObserver: Ctor,
        performance: {
          now: () => 100_000,
          interactionCount: 1,
          getEntriesByType: () => [],
        } as never,
        queueMicrotask: (cb) => cb(),
        document: fakeTarget({ visibilityState: 'visible' }) as never,
        window: win as never,
      };
      const store = createTransactionStore();
      const api = createPerformanceController({ clock, store, appVersion: '1.0' });
      collectPageLoadVitals(env, api, { name: '/p' });
      const ev = (duration: number, processingStart: number, processingEnd: number) =>
        entry({
          entryType: 'event',
          startTime: 0,
          duration,
          interactionId: 1,
          processingStart,
          processingEnd,
        });
      emit('event', [ev(90, 10, 70)], 40);
      emit('event', [ev(88, 5, 75)], 40); // lower latency: the value (90) does not change, the entries grow
      emit('long-animation-frame', [
        entry({
          entryType: 'long-animation-frame',
          startTime: 72,
          duration: 10,
          scripts: [{ invoker: 'late' }],
        }),
      ]);
      win.emit('pagehide');
      const attrs = store.drain()[0]?.attributes ?? {};
      expect(attrs['web_vital.inp.processing_duration']).toBe(70); // 5..75, not the stale 10..70 = 60
      // the frame 72..82 only overlaps the REFRESHED window (..75), not the stale one (..70)
      expect(attrs['web_vital.inp.loaf_scripts']).toEqual([{ invoker: 'late' }]);
    });

    it('drains frames still queued in the LoAF observer at hidden, so a last-moment INP still links', () => {
      const { Ctor, emit, queue } = fakeObservers();
      const win = fakeTarget();
      const env: WebVitalsEnv = {
        PerformanceObserver: Ctor,
        performance: {
          now: () => 100_000,
          interactionCount: 1,
          getEntriesByType: () => [],
        } as never,
        queueMicrotask: (cb) => cb(),
        document: fakeTarget({ visibilityState: 'visible' }) as never,
        window: win as never,
      };
      const store = createTransactionStore();
      const api = createPerformanceController({ clock, store, appVersion: '1.0' });
      collectPageLoadVitals(env, api, { name: '/p' });
      emit(
        'event',
        [
          entry({
            entryType: 'event',
            startTime: 0,
            duration: 90,
            interactionId: 1,
            processingStart: 10,
            processingEnd: 70,
          }),
        ],
        40,
      );
      queue('long-animation-frame', [
        entry({
          entryType: 'long-animation-frame',
          startTime: 5,
          duration: 90,
          scripts: [{ invoker: 'queued' }],
        }),
      ]);
      win.emit('pagehide');
      const attrs = store.drain()[0]?.attributes ?? {};
      expect(attrs['web_vital.inp.loaf_scripts']).toEqual([{ invoker: 'queued' }]);
    });

    it('frames arriving after the page was hidden are ignored (the collector stops)', () => {
      const { Ctor, emit } = fakeObservers();
      const win = fakeTarget();
      const env: WebVitalsEnv = {
        PerformanceObserver: Ctor,
        performance: {
          now: () => 100_000,
          interactionCount: 1,
          getEntriesByType: () => [],
        } as never,
        queueMicrotask: (cb) => cb(),
        document: fakeTarget({ visibilityState: 'visible' }) as never,
        window: win as never,
      };
      const store = createTransactionStore();
      const api = createPerformanceController({ clock, store, appVersion: '1.0' });
      const sets: string[] = [];
      const realStart = api.startTransaction.bind(api);
      collectPageLoadVitals(
        env,
        {
          ...api,
          startTransaction: (o: Parameters<typeof api.startTransaction>[0]) => {
            const t = realStart(o);
            const set = t.setAttribute.bind(t);
            t.setAttribute = ((k: string, v: unknown) => {
              sets.push(k);
              return set(k, v);
            }) as typeof t.setAttribute;
            const rec = t.recordChildSpan.bind(t);
            t.recordChildSpan = ((op: string, ro: RecordChildSpanOptions) => {
              sets.push(`span:${op}`);
              return rec(op, ro);
            }) as typeof t.recordChildSpan;
            return t;
          },
        } as typeof api,
        { name: '/p' },
      );
      emit(
        'event',
        [
          entry({
            entryType: 'event',
            startTime: 0,
            duration: 90,
            interactionId: 1,
            processingStart: 10,
            processingEnd: 70,
          }),
        ],
        40,
      );
      win.emit('pagehide');
      const before = sets.length;
      emit('long-animation-frame', [
        entry({
          entryType: 'long-animation-frame',
          startTime: 5,
          duration: 90,
          scripts: [{ invoker: 'x' }],
        }),
      ]);
      expect(sets.length).toBe(before); // no attribute written and no span recorded on the finished transaction
    });

    it('keeps an established link at finalize after 32+ later long frames pushed its frame out of the ring', () => {
      const { Ctor, emit } = fakeObservers();
      const win = fakeTarget();
      const env: WebVitalsEnv = {
        PerformanceObserver: Ctor,
        performance: {
          now: () => 100_000,
          interactionCount: 1,
          getEntriesByType: () => [],
        } as never,
        queueMicrotask: (cb) => cb(),
        document: fakeTarget({ visibilityState: 'visible' }) as never,
        window: win as never,
      };
      const store = createTransactionStore();
      const api = createPerformanceController({ clock, store, appVersion: '1.0' });
      collectPageLoadVitals(env, api, { name: '/p' });
      emit(
        'event',
        [
          entry({
            entryType: 'event',
            startTime: 0,
            duration: 90,
            interactionId: 1,
            processingStart: 10,
            processingEnd: 70,
          }),
        ],
        40,
      );
      emit('long-animation-frame', [
        entry({
          entryType: 'long-animation-frame',
          startTime: 5,
          duration: 90,
          scripts: [{ invoker: 'culprit' }],
        }),
      ]);
      emit(
        'long-animation-frame',
        Array.from({ length: 40 }, (_, i) =>
          entry({ entryType: 'long-animation-frame', startTime: 1000 + i * 10, duration: 5 }),
        ),
      );
      win.emit('pagehide');
      expect(store.drain()[0]?.attributes?.['web_vital.inp.loaf_scripts']).toEqual([
        { invoker: 'culprit' },
      ]);
    });
  });
});

describe('collectPageLoadVitals finalizeForStop forces the vitals final (#577)', () => {
  it('reports the LCP and CLS seen so far (they otherwise only report on a stop event or hide)', () => {
    const { Ctor, emit, queue } = fakeObservers();
    const win = fakeTarget();
    const doc = fakeTarget({ visibilityState: 'visible' });
    const env: WebVitalsEnv = {
      PerformanceObserver: Ctor,
      performance: { now: () => 100_000, interactionCount: 1, getEntriesByType: () => [] } as never,
      queueMicrotask: (cb) => cb(),
      document: doc as never,
      window: win as never,
    };
    const store = createTransactionStore();
    const api = createPerformanceController({ clock, store });
    const handle = collectPageLoadVitals(env, api, { name: '/p' });
    emit('largest-contentful-paint', [
      entry({ entryType: 'largest-contentful-paint', startTime: 1500 }),
    ]);
    emit('layout-shift', [
      entry({ entryType: 'layout-shift', startTime: 0, value: 0.05, hadRecentInput: false }),
    ]);
    // a shift still queued in the observer (not yet delivered) is drained into the final value
    queue('layout-shift', [
      entry({ entryType: 'layout-shift', startTime: 10, value: 0.2, hadRecentInput: false }),
    ]);
    expect(handle.finalizeForStop()).toBe(true); // no hide, no stop event
    const [txn] = store.drain();
    expect(txn?.attributes).toMatchObject({
      'web_vital.lcp.value': 1500,
      'web_vital.cls.value': 0.25,
      terminated_early: true,
    });
  });
});
