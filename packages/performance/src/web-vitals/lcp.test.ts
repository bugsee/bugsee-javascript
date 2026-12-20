import { describe, expect, it } from 'vitest';
import type { PerformanceEntryLike, WebVitalsEnv } from './env';
import type { LcpAttribution } from './lcp';
import { onLCP } from './lcp';
import type { Metric } from './metric';

const lcpEntry = (startTime: number): PerformanceEntryLike => ({
  name: '',
  entryType: 'largest-contentful-paint',
  startTime,
  duration: 0,
});

function fakeLcpObserver() {
  const instances: FakePO[] = [];
  class FakePO {
    static supportedEntryTypes = ['largest-contentful-paint'];
    readonly cb: (list: { getEntries(): PerformanceEntryLike[] }) => void;
    disconnected = false;
    pending: PerformanceEntryLike[] = [];
    constructor(cb: (list: { getEntries(): PerformanceEntryLike[] }) => void) {
      this.cb = cb;
      instances.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    takeRecords() {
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

function fakeTarget(extra: Record<string, unknown> = {}) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  return {
    addEventListener: (type: string, l: (event: unknown) => void) => {
      (listeners.get(type) ?? listeners.set(type, []).get(type))?.push(l);
    },
    emit: (type: string, event?: unknown) => {
      for (const l of listeners.get(type) ?? []) l(event);
    },
    types: () => [...listeners.keys()],
    ...extra,
  };
}

const makeEnv = (
  Ctor: never,
  win: ReturnType<typeof fakeTarget>,
  doc: ReturnType<typeof fakeTarget>,
  navEntry?: Record<string, unknown>,
): WebVitalsEnv => ({
  PerformanceObserver: Ctor,
  performance: {
    now: () => 0,
    getEntriesByType: (type) =>
      type === 'navigation' && navEntry
        ? [{ name: '', entryType: 'navigation', startTime: 0, duration: 0, ...navEntry }]
        : [],
  },
  queueMicrotask: (cb) => cb(),
  document: doc as never,
  window: win as never,
});

const setup = (navEntry?: Record<string, unknown>, visibility = 'visible') => {
  const { Ctor, instances } = fakeLcpObserver();
  const win = fakeTarget();
  const doc = fakeTarget({ visibilityState: visibility });
  const seen: Metric[] = [];
  onLCP(makeEnv(Ctor, win, doc, navEntry), (m) => seen.push(m));
  return { po: () => instances[0], win, doc, seen };
};

describe('onLCP', () => {
  it('takes the LAST candidate and finalizes on a trusted click (disconnect + report)', () => {
    const { po, win, seen } = setup();
    po()?.emit([lcpEntry(100), lcpEntry(300)]); // candidate = the last (300)
    expect(seen).toEqual([]); // streaming suppressed until finalize
    win.emit('click', { isTrusted: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'LCP', value: 300, rating: 'good' });
    expect(po()?.disconnected).toBe(true);
  });

  it('finalizes on a trusted keydown and drains takeRecords() first', () => {
    const { po, win, seen } = setup();
    po()?.emit([lcpEntry(100)]);
    const observer = po();
    if (observer) observer.pending = [lcpEntry(420)]; // an entry not yet delivered
    win.emit('keydown', { isTrusted: true });
    expect(seen[0]?.value).toBe(420); // the drained record won
  });

  it('finalizes when the page becomes hidden', () => {
    const { po, doc, seen } = setup(undefined, 'visible');
    po()?.emit([lcpEntry(250)]);
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    doc.emit('visibilitychange');
    expect(seen[0]?.value).toBe(250);
  });

  it('ignores an UNTRUSTED keydown/click (programmatic), and never listens for scroll', () => {
    const { po, win, seen } = setup();
    po()?.emit([lcpEntry(200)]);
    win.emit('keydown', { isTrusted: false });
    win.emit('click', {}); // isTrusted undefined
    expect(seen).toEqual([]);
    expect(win.types()).not.toContain('scroll'); // scroll is deliberately not a stop signal
  });

  it('finalizes exactly once across multiple triggers', () => {
    const { po, win, doc, seen } = setup();
    po()?.emit([lcpEntry(200)]);
    win.emit('keydown', { isTrusted: true });
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    doc.emit('visibilitychange');
    win.emit('click', { isTrusted: true });
    expect(seen).toHaveLength(1);
  });

  it('subtracts activationStart (prerender), and drops a candidate after the page was first hidden', () => {
    expect(setupAndFinalize({ activationStart: 100 }, 'visible', 250)).toBe(150);
    // hidden at creation → firstHiddenTime 0 → candidate (startTime 250) dropped → no value reported
    expect(setupAndFinalize(undefined, 'hidden', 250)).toBeUndefined();
  });

  it('with reportAllChanges, streams every candidate (not just the last)', () => {
    const { Ctor, instances } = fakeLcpObserver();
    const win = fakeTarget();
    const doc = fakeTarget({ visibilityState: 'visible' });
    const values: number[] = [];
    // capture value at report time — bindReporter passes the SAME (mutated) metric object each call
    onLCP(makeEnv(Ctor, win, doc), (m) => values.push(m.value), { reportAllChanges: true });
    instances[0]?.emit([lcpEntry(100), lcpEntry(300)]);
    expect(values).toEqual([100, 300]); // both processed + streamed
  });

  it('does nothing (no throw) without a PerformanceObserver', () => {
    const seen: Metric[] = [];
    expect(() => onLCP({ window: fakeTarget() as never }, (m) => seen.push(m))).not.toThrow();
    expect(seen).toEqual([]);
  });
});

function setupAndFinalize(
  navEntry: Record<string, unknown> | undefined,
  visibility: string,
  candidate: number,
): number | undefined {
  const { po, win, seen } = setup(navEntry, visibility);
  po()?.emit([lcpEntry(candidate)]);
  win.emit('click', { isTrusted: true });
  return seen[0]?.value;
}

describe('onLCP attribution', () => {
  const lcp = (startTime: number, extra: Record<string, unknown> = {}): PerformanceEntryLike =>
    ({ ...lcpEntry(startTime), ...extra }) as never;

  function run(opts: {
    entry: PerformanceEntryLike;
    describeNode?: (n: unknown) => string | undefined;
    isNodeMasked?: ((n: unknown) => boolean) | 'absent';
    nav?: Record<string, unknown>;
    resources?: Record<string, unknown>[];
  }) {
    const { Ctor, instances } = fakeLcpObserver();
    const win = fakeTarget();
    const doc = fakeTarget({ visibilityState: 'visible' });
    const env = makeEnv(Ctor, win, doc, opts.nav);
    const base = env.performance as { getEntriesByType(t: string): PerformanceEntryLike[] };
    env.performance = {
      now: () => 1e6,
      getEntriesByType: (t) =>
        t === 'resource'
          ? (opts.resources ?? []).map(
              (r) => ({ entryType: 'resource', duration: 0, ...r }) as never,
            )
          : base.getEntriesByType(t),
    };
    if (opts.describeNode !== undefined) env.describeNode = opts.describeNode;
    if (opts.isNodeMasked !== 'absent') env.isNodeMasked = opts.isNodeMasked ?? (() => false);
    const got: { metric: Metric; attribution: LcpAttribution | undefined }[] = [];
    onLCP(env, (metric, attribution) => got.push({ metric, attribution }));
    instances[0]?.emit([opts.entry]);
    win.emit('click', { isTrusted: true });
    return got;
  }

  it('describes the element through the injected masked describer, sanitizes the url, reports size', () => {
    const node = { tagName: 'IMG' };
    const seenNodes: unknown[] = [];
    const [r] = run({
      entry: lcp(1200, {
        element: node,
        url: 'https://cdn.example.com/hero.jpg?token=abc123secret',
        size: 4800,
      }),
      describeNode: (n) => (seenNodes.push(n), 'img#hero'),
    });
    expect(seenNodes).toEqual([node]);
    expect(r?.attribution?.element).toBe('img#hero');
    expect(r?.attribution?.size).toBe(4800);
    expect(r?.attribution?.url).toContain('https://cdn.example.com/hero.jpg');
    expect(r?.attribution?.url).not.toContain('abc123secret');
  });

  it('withholds the url of a MASKED element (fail closed), keeping size and the timing sub-parts', () => {
    const url = 'https://x/files/jane-doe/id-card.png';
    const [r] = run({
      entry: lcp(1000, { url, element: {}, size: 7 }),
      isNodeMasked: () => true,
      nav: { responseStart: 100 },
      resources: [{ name: url, startTime: 300, responseEnd: 600 }],
    });
    expect(r?.attribution).not.toHaveProperty('url');
    expect(JSON.stringify(r?.attribution)).not.toContain('jane-doe');
    expect(r?.attribution).toMatchObject({
      size: 7,
      resourceLoadDelay: 200,
      resourceLoadDuration: 300,
    });
  });

  it('withholds the url when masking cannot be determined: no checker injected, or it throws', () => {
    const entry = lcp(100, { url: 'https://x/a.png', element: {} });
    expect(run({ entry, isNodeMasked: 'absent' })[0]?.attribution).not.toHaveProperty('url');
    const boom = () => {
      throw new Error('x');
    };
    expect(run({ entry, isNodeMasked: boom })[0]?.attribution).not.toHaveProperty('url');
    expect(run({ entry: lcp(100, { url: 'https://x/a.png' }) })[0]?.attribution).not.toHaveProperty(
      'url',
    ); // no element
    const nonBoolean = (() => undefined) as unknown as (n: unknown) => boolean;
    expect(run({ entry, isNodeMasked: nonBoolean })[0]?.attribution).not.toHaveProperty('url');
    expect(run({ entry })[0]?.attribution?.url).toBe('https://x/a.png');
  });

  it('never describes (or reports) an element without an injected describer', () => {
    const [r] = run({ entry: lcp(500, { element: { tagName: 'H1' } }) });
    expect(r?.attribution).not.toHaveProperty('element');
  });

  it('omits element when the entry has none (null/absent), or the describer yields nothing / throws', () => {
    const calls: unknown[] = [];
    const d = (n: unknown) => (calls.push(n), 'x');
    expect(
      run({ entry: lcp(5, { element: null }), describeNode: d })[0]?.attribution,
    ).not.toHaveProperty('element');
    expect(calls).toEqual([]);
    expect(
      run({ entry: lcp(5, { element: {} }), describeNode: () => undefined })[0]?.attribution,
    ).not.toHaveProperty('element');
    expect(
      run({ entry: lcp(5, { element: {} }), describeNode: () => '' })[0]?.attribution,
    ).not.toHaveProperty('element');
    const thrower = () => {
      throw new Error('invalid selector');
    };
    const [r] = run({ entry: lcp(5, { element: {} }), describeNode: thrower });
    expect(r?.metric.value).toBe(5); // observation was not disrupted
    expect(r?.attribution).not.toHaveProperty('element');
  });

  it('caps a very long label and url', () => {
    const [r] = run({
      entry: lcp(5, { element: {}, url: `https://e.com/${'a'.repeat(2000)}` }),
      describeNode: () => 'b'.repeat(2000),
    });
    expect(r?.attribution?.element).toHaveLength(512);
    expect(r?.attribution?.url).toHaveLength(512);
  });

  it('omits url for a text LCP (empty / non-string) and size when not a number or negative', () => {
    for (const bad of [{ url: '' }, { url: 7 }, {}]) {
      expect(run({ entry: lcp(5, bad) })[0]?.attribution).not.toHaveProperty('url');
    }
    expect(run({ entry: lcp(5, { size: 'big' }) })[0]?.attribution).not.toHaveProperty('size');
    expect(run({ entry: lcp(5, { size: -1 }) })[0]?.attribution).not.toHaveProperty('size');
    expect(run({ entry: lcp(5, { size: 0 }) })[0]?.attribution?.size).toBe(0);
  });

  it('breaks the LCP into ttfb / load delay / load duration / render delay for an image', () => {
    const url = 'https://cdn.example.com/hero.jpg';
    const [r] = run({
      entry: lcp(1000, { url }),
      nav: { responseStart: 200 },
      resources: [
        { name: 'https://other/x.js', startTime: 10, responseEnd: 20 },
        { name: url, startTime: 350, responseEnd: 800 },
      ],
    });
    expect(r?.attribution).toMatchObject({
      timeToFirstByte: 200,
      resourceLoadDelay: 150,
      resourceLoadDuration: 450,
      elementRenderDelay: 200,
    });
    const a = r?.attribution;
    expect(
      (a?.timeToFirstByte ?? 0) +
        (a?.resourceLoadDelay ?? 0) +
        (a?.resourceLoadDuration ?? 0) +
        (a?.elementRenderDelay ?? 0),
    ).toBe(1000);
  });

  it('a text LCP has zero load parts: everything after ttfb is render delay', () => {
    const [r] = run({ entry: lcp(900), nav: { responseStart: 300 } });
    expect(r?.attribution).toMatchObject({
      timeToFirstByte: 300,
      resourceLoadDelay: 0,
      resourceLoadDuration: 0,
      elementRenderDelay: 600,
    });
  });

  it('an image with no matching resource entry (cross-origin / evicted) degrades to a text-like split', () => {
    const [r] = run({
      entry: lcp(900, { url: 'https://x/y.png' }),
      nav: { responseStart: 300 },
      resources: [],
    });
    expect(r?.attribution).toMatchObject({
      resourceLoadDelay: 0,
      resourceLoadDuration: 0,
      elementRenderDelay: 600,
    });
  });

  it('a resource entry without responseEnd contributes only its start', () => {
    const url = 'https://x/y.png';
    const [r] = run({
      entry: lcp(900, { url }),
      nav: { responseStart: 100 },
      resources: [{ name: url, startTime: 400 }],
    });
    expect(r?.attribution).toMatchObject({
      resourceLoadDelay: 300,
      resourceLoadDuration: 0,
      elementRenderDelay: 500,
    });
  });

  it('clamps each boundary (resource started before ttfb; render before response end)', () => {
    const url = 'https://x/y.png';
    const [r] = run({
      entry: lcp(500, { url }),
      nav: { responseStart: 300 },
      resources: [{ name: url, startTime: 100, responseEnd: 700 }],
    });
    expect(r?.attribution).toMatchObject({
      timeToFirstByte: 300,
      resourceLoadDelay: 0,
      resourceLoadDuration: 200, // capped at the LCP value: the download continued after the render
      elementRenderDelay: 0,
    });
    const a = r?.attribution;
    expect(
      (a?.timeToFirstByte ?? 0) +
        (a?.resourceLoadDelay ?? 0) +
        (a?.resourceLoadDuration ?? 0) +
        (a?.elementRenderDelay ?? 0),
    ).toBe(500); // the parts always add up to the LCP value
  });

  it('falls back to startTime when requestStart is 0 (cross-origin without Timing-Allow-Origin)', () => {
    const url = 'https://x/y.png';
    const [r] = run({
      entry: lcp(1000, { url }),
      nav: { responseStart: 100 },
      resources: [{ name: url, startTime: 350, requestStart: 0, responseEnd: 800 }],
    });
    expect(r?.attribution).toMatchObject({ resourceLoadDelay: 250, resourceLoadDuration: 450 });
  });

  it('a request that began exactly at the render time still counts', () => {
    const url = 'https://x/y.png';
    const [r] = run({
      entry: lcp(500, { url }),
      nav: { responseStart: 100 },
      resources: [{ name: url, startTime: 500, responseEnd: 900 }],
    });
    expect(r?.attribution).toMatchObject({ resourceLoadDelay: 400, resourceLoadDuration: 0 });
  });

  it('caps ttfb at the LCP value', () => {
    const [r] = run({ entry: lcp(100), nav: { responseStart: 300 } });
    expect(r?.attribution).toMatchObject({
      timeToFirstByte: 100,
      resourceLoadDelay: 0,
      resourceLoadDuration: 0,
      elementRenderDelay: 0,
    });
  });

  it('uses the LAST request of the url that began before the render, ignoring a later refetch', () => {
    const url = 'https://x/y.png';
    const [r] = run({
      entry: lcp(1000, { url }),
      nav: { responseStart: 100 },
      resources: [
        { name: url, startTime: 150, responseEnd: 300 }, // preload
        { name: url, startTime: 400, responseEnd: 700 }, // the request that fed the render
        { name: url, startTime: 1500, responseEnd: 1600 }, // refetch AFTER the render
      ],
    });
    expect(r?.attribution).toMatchObject({
      resourceLoadDelay: 300,
      resourceLoadDuration: 300,
      elementRenderDelay: 300,
    });
  });

  it('subtracts activationStart from every sub-part boundary (prerender)', () => {
    const url = 'https://x/y.png';
    const [r] = run({
      entry: lcp(1100, { url }),
      nav: { responseStart: 150, activationStart: 100 },
      resources: [{ name: url, startTime: 250, responseEnd: 600 }],
    });
    expect(r?.attribution).toMatchObject({
      timeToFirstByte: 50,
      resourceLoadDelay: 100,
      resourceLoadDuration: 350,
      elementRenderDelay: 500,
    });
  });

  it('measures load delay from requestStart (not startTime) when the resource has one', () => {
    const url = 'https://x/y.png';
    const [r] = run({
      entry: lcp(1000, { url }),
      nav: { responseStart: 200 },
      resources: [{ name: url, startTime: 250, requestStart: 400, responseEnd: 800 }],
    });
    expect(r?.attribution).toMatchObject({
      resourceLoadDelay: 200,
      resourceLoadDuration: 400,
      elementRenderDelay: 200,
    });
  });

  it('matches the resource entry by the RAW url (the sanitized one differs when a secret is present)', () => {
    const url = 'https://cdn.example.com/hero.jpg?token=abc123secret';
    const [r] = run({
      entry: lcp(1000, { url, element: {} }),
      nav: { responseStart: 200 },
      resources: [{ name: url, startTime: 350, responseEnd: 800 }],
    });
    expect(r?.attribution?.url).not.toContain('abc123secret');
    expect(r?.attribution).toMatchObject({ resourceLoadDelay: 150, resourceLoadDuration: 450 });
  });

  it('the LAST candidate wins: attribution (element, url, parts) follows the final entry', () => {
    const { Ctor, instances } = fakeLcpObserver();
    const win = fakeTarget();
    const env = makeEnv(Ctor, win, fakeTarget({ visibilityState: 'visible' }));
    env.describeNode = (n) => (n as { l: string }).l;
    const got: (LcpAttribution | undefined)[] = [];
    onLCP(env, (_m, a) => got.push(a));
    instances[0]?.emit([lcp(100, { element: { l: 'h1' }, size: 1 })]);
    instances[0]?.emit([lcp(300, { element: { l: 'img#big' }, size: 9 })]); // a LATER batch
    win.emit('click', { isTrusted: true });
    expect(got.at(-1)).toMatchObject({ element: 'img#big', size: 9 });
  });

  it('reports no sub-parts for an invalid responseStart (0, or not yet elapsed), like onTTFB', () => {
    expect(run({ entry: lcp(700), nav: { responseStart: 0 } })[0]?.attribution).toEqual({});
    expect(run({ entry: lcp(700), nav: { responseStart: 1e6 } })[0]?.attribution).toEqual({}); // == now
    expect(run({ entry: lcp(700), nav: { responseStart: 2e6 } })[0]?.attribution).toEqual({});
    expect(run({ entry: lcp(700), nav: {} })[0]?.attribution).toEqual({});
  });

  it('reports no sub-parts without navigation timing, and still reports the value', () => {
    const [r] = run({ entry: lcp(700, { size: 1 }) });
    expect(r?.metric.value).toBe(700);
    expect(r?.attribution).toEqual({ size: 1 });
  });

  it('does not retain the DOM node: metric.entries holds a node-free snapshot', () => {
    const node = { tagName: 'IMG' };
    const [r] = run({
      entry: lcp(5, { element: node, url: 'https://x/y.png' }),
      describeNode: () => 'img',
    });
    const kept = r?.metric.entries[0] as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({ entryType: 'largest-contentful-paint', startTime: 5 });
    expect(Object.values(kept)).not.toContain(node);
    expect(kept).not.toHaveProperty('element');
  });
});
