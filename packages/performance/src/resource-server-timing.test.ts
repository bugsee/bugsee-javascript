import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createResourceServerTiming,
  type ResourceEntryLike,
  type ResourceServerTiming,
} from './resource-server-timing';
import type { WebVitalsEnv } from './web-vitals/env';

const ORIGIN = 0; // entry.startTime and performance.now() share one clock; the wall clock is never compared
const TP = (span: string) => `00-0af7651916cd43dd8448eb211c80319c-${span}-01`;
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const A = 'b7ad6b7169203331';
const B = 'c1c1c1c1c1c1c1c1';

function fakeEnv(
  opts: { supported?: boolean; throwOnObserve?: boolean; throwOnTakeRecords?: boolean } = {},
) {
  const instances: FakePO[] = [];
  const clock = { t: 0 };
  const queued: ResourceEntryLike[] = [];
  class FakePO {
    static supportedEntryTypes = opts.supported === false ? [] : ['resource'];
    cb: (l: { getEntries(): ResourceEntryLike[] }) => void;
    observed: unknown;
    disconnected = false;
    constructor(cb: (l: { getEntries(): ResourceEntryLike[] }) => void) {
      this.cb = cb;
      instances.push(this);
    }
    observe(o: unknown) {
      if (opts.throwOnObserve) throw new Error('boom');
      this.observed = o;
    }
    disconnect() {
      this.disconnected = true;
    }
    takeRecords() {
      if (opts.throwOnTakeRecords) throw new Error('boom');
      return queued.splice(0);
    }
    emit(entries: ResourceEntryLike[]) {
      this.cb({ getEntries: () => entries });
    }
  }
  const env: WebVitalsEnv = {
    PerformanceObserver: FakePO as never,
    performance: { now: () => clock.t, timeOrigin: ORIGIN, getEntriesByType: () => [] },
    queueMicrotask: (cb) => cb(),
  };
  return {
    env,
    po: () => instances[0] as FakePO,
    instances,
    clock,
    queued,
  };
}

const entry = (
  url: string,
  wallStart: number,
  span: string | undefined,
  over: Partial<ResourceEntryLike> = {},
): ResourceEntryLike => ({
  name: url,
  entryType: 'resource',
  initiatorType: 'fetch',
  startTime: wallStart - ORIGIN,
  duration: 30,
  ...(span !== undefined
    ? { serverTiming: [{ name: 'traceparent', description: TP(span), duration: 0 }] }
    : { serverTiming: [] }),
  ...over,
});

const URL_ = 'https://api.example.com/items';
const req = (id: string, _start: number, over: Record<string, unknown> = {}) => ({
  id,
  mechanism: 'fetch' as const,
  ...over,
});

function setup(opts: Parameters<typeof fakeEnv>[0] = {}, baseUrl?: string) {
  const f = fakeEnv(opts);
  const inner = createResourceServerTiming(
    f.env,
    baseUrl !== undefined ? { baseUrl } : {},
  ) as ResourceServerTiming;
  // test helper: noteStart at a chosen point on the page's monotonic clock
  const r = {
    ...inner,
    noteStart: (id: string, url: string, t: number) => {
      f.clock.t = t;
      inner.noteStart(id, url);
    },
  };
  return { ...f, r };
}

afterEach(() => vi.unstubAllGlobals());

describe('createResourceServerTiming', () => {
  it('defaults the base to location.href (relative request URLs match absolute entries)', () => {
    vi.stubGlobal('location', { href: 'https://app.example.com/p' });
    const f = fakeEnv();
    const r = createResourceServerTiming(f.env, {}) as ResourceServerTiming;
    f.clock.t = 5000;
    r.noteStart('r1', '/api/x');
    f.po().emit([entry('https://app.example.com/api/x', 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('a traceparent metric with no description yields none; no URL global yields none', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    const e = entry(URL_, 5001, A);
    (e as { serverTiming: unknown }).serverTiming = [{ name: 'traceparent' }];
    po().emit([e]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
    vi.stubGlobal('URL', undefined);
    r.noteStart('r9', URL_, 5000); // no URL global: cannot be keyed, so it is simply not tracked
    expect(r.match(req('r9', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('prefers document.baseURI (a <base href> page) over location.href', () => {
    vi.stubGlobal('document', { baseURI: 'https://cdn.example.com/base/' });
    vi.stubGlobal('location', { href: 'https://app.example.com/p' });
    const f = fakeEnv();
    const r = createResourceServerTiming(f.env, {}) as ResourceServerTiming;
    f.clock.t = 5000;
    r.noteStart('r1', 'x');
    f.po().emit([entry('https://cdn.example.com/base/x', 5001, A)]);
    expect(r.match(req('r1', 0), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('survives a throwing location getter (relative URLs then simply do not match)', () => {
    vi.stubGlobal('location', {
      get href(): string {
        throw new Error('blocked frame');
      },
    });
    const f = fakeEnv();
    const r = createResourceServerTiming(f.env, {}) as ResourceServerTiming;
    expect(() => r.noteStart('r1', '/api/x')).not.toThrow();
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('observes `resource` entries buffered', () => {
    const { po } = setup();
    expect(po().observed).toEqual({ type: 'resource', buffered: true });
  });

  it('is inert (undefined) when PerformanceObserver does not support `resource` or observe throws', () => {
    expect(createResourceServerTiming(fakeEnv({ supported: false }).env, {})).toBeUndefined();
    expect(createResourceServerTiming(fakeEnv({ throwOnObserve: true }).env, {})).toBeUndefined();
    expect(createResourceServerTiming({}, {})).toBeUndefined();
  });

  it('finds the backend span id from the matching entry serverTiming', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5002, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('says `wait` until the entry shows up, notifies listeners, then finds it', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    const seen = vi.fn();
    r.onEntries(seen);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'wait' });
    po().emit([entry(URL_, 5001, A)]);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('onEntries returns an unsubscribe', () => {
    const { r, po } = setup();
    const seen = vi.fn();
    const off = r.onEntries(seen);
    off();
    po().emit([entry(URL_, 5001, A)]);
    expect(seen).not.toHaveBeenCalled();
  });

  it('attaches NOTHING when two requests hit the same URL at the same time (ambiguous)', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    r.noteStart('r2', URL_, 5003);
    po().emit([entry(URL_, 5001, A), entry(URL_, 5004, B)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
    expect(r.match(req('r2', 5003), TRACE)).toEqual({ status: 'none' });
  });

  it('a same-URL request that had no active transaction (noteStart only) still makes its neighbour ambiguous', () => {
    const { r, po } = setup();
    r.noteStart('other', URL_, 5030); // never recorded as a span, but it IS a competing request
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('a concurrent request to a DIFFERENT URL is not a competitor', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    r.noteStart('r2', 'https://api.example.com/other', 5001);
    po().emit([entry(URL_, 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('two candidate entries inside one request window is ambiguous even with a single request', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, A), entry(URL_, 5010, B)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('sequential same-URL requests far apart each match their OWN entry', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    r.noteStart('r2', URL_, 6000);
    po().emit([entry(URL_, 5001, A), entry(URL_, 6001, B)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
    expect(r.match(req('r2', 6000), TRACE)).toEqual({ status: 'found', spanId: B });
  });

  it('requests at the ambiguity radius boundary: 101ms apart attach, 100ms apart (windows touch) do not', () => {
    const edge = (gap: number) => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 5000);
      r.noteStart('r2', URL_, 5000 + gap);
      po().emit([entry(URL_, 5001, A), entry(URL_, 5001 + gap, B)]);
      return r.match(req('r1', 5000), TRACE);
    };
    expect(edge(101)).toEqual({ status: 'found', spanId: A });
    expect(edge(100)).toEqual({ status: 'none' });
  });

  it('entry window: matches at +-50ms of the request start, waits beyond', () => {
    const at = (offset: number) => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 5000);
      po().emit([entry(URL_, 5000 + offset, A)]);
      return r.match(req('r1', 5000), TRACE);
    };
    expect(at(50)).toEqual({ status: 'found', spanId: A });
    expect(at(-50)).toEqual({ status: 'found', spanId: A });
    expect(at(51)).toEqual({ status: 'wait' });
    expect(at(-51)).toEqual({ status: 'wait' });
  });

  it('`none` when the matching entry carries no traceparent (e.g. no Timing-Allow-Origin)', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, undefined)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('`none` when serverTiming is absent entirely (older engines)', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    const e = entry(URL_, 5001, A);
    delete (e as { serverTiming?: unknown }).serverTiming;
    po().emit([e]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('ignores a throwing serverTiming getter (hostile / revoked)', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    const e = entry(URL_, 5001, A);
    Object.defineProperty(e, 'serverTiming', {
      get() {
        throw new Error('nope');
      },
    });
    po().emit([e]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('validates the traceparent like the header path (malformed / zero ids / forbidden version rejected)', () => {
    const bad = [
      'not-valid',
      'ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      '00-00000000000000000000000000000000-b7ad6b7169203331-01',
      '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01',
    ];
    for (const desc of bad) {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 5000);
      const e = entry(URL_, 5001, A);
      (e as { serverTiming: unknown }).serverTiming = [{ name: 'traceparent', description: desc }];
      po().emit([e]);
      expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
    }
  });

  it('matches the traceparent metric name case-insensitively, ignoring other metrics', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    const e = entry(URL_, 5001, A);
    (e as { serverTiming: unknown }).serverTiming = [
      { name: 'db', description: 'x', duration: 3 },
      { name: 'TraceParent', description: TP(A) },
    ];
    po().emit([e]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('two different traceparent metrics on one response is ambiguous -> none', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    const e = entry(URL_, 5001, A);
    (e as { serverTiming: unknown }).serverTiming = [
      { name: 'traceparent', description: TP(A) },
      { name: 'traceparent', description: TP(B) },
    ];
    po().emit([e]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('an entry for a different URL is not a candidate', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([entry('https://api.example.com/other', 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'wait' });
  });

  it('pairs xhr with xmlhttprequest entries and fetch with fetch entries only', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, A, { initiatorType: 'xmlhttprequest' })]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'wait' }); // fetch vs xhr entry
    expect(r.match(req('r1', 5000, { mechanism: 'xhr' }), TRACE)).toEqual({
      status: 'found',
      spanId: A,
    });
  });

  it('non-http mechanisms (ws/sse/…) never match -> none', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, A)]);
    expect(r.match(req('r1', 5000, { mechanism: 'ws' }), TRACE)).toEqual({ status: 'none' });
  });

  it('does not retain non-fetch/xhr resource entries (img/script/…) and tolerates malformed entries', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([
      entry(URL_, 5001, A, { initiatorType: 'img' }),
      entry(URL_, 5001, A, { initiatorType: undefined as never }),
      {
        name: 5 as never,
        entryType: 'resource',
        initiatorType: 'fetch',
        startTime: 1,
        duration: 1,
      },
      entry(URL_, Number.NaN, A),
    ]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'wait' });
  });

  it('resolves a relative request URL against the page base and strips the fragment on both sides', () => {
    const { r, po } = setup({}, 'https://app.example.com/page');
    r.noteStart('r1', '/api/x#frag', 5000);
    po().emit([entry('https://app.example.com/api/x?q=1', 5001, A)]);
    // query is part of the resource name: a different query is a different URL
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'wait' });
    po().emit([entry('https://app.example.com/api/x', 5001, B)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({
      status: 'found',
      spanId: B,
    });
    // an entry name with a fragment (defensive) normalizes to the same key
    const second = setup({}, 'https://app.example.com/page');
    second.r.noteStart('r1', '/api/x', 5000);
    second.po().emit([entry('https://app.example.com/api/x#h', 5001, A)]);
    expect(second.r.match(req('r1', 5000), TRACE)).toEqual({
      status: 'found',
      spanId: A,
    });
  });

  it('keeps the query in the key (same path, different query are different requests)', () => {
    const { r, po } = setup();
    r.noteStart('r1', `${URL_}?a=1`, 5000);
    po().emit([entry(`${URL_}?a=2`, 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'wait' });
  });

  it('an unparsable / base-less relative URL never matches -> none (and never throws)', () => {
    const { r, po } = setup({}, '');
    r.noteStart('r1', '/rel', 5000);
    po().emit([entry('/rel', 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
    expect(() => r.noteStart('r2', '::::', 1)).not.toThrow();
  });

  it('an entry evicted from a full ring makes nearby requests `none` (it could have been a 2nd candidate)', () => {
    const { r, po } = setup();
    r.noteStart('first', URL_, 1000);
    const flood = Array.from({ length: 200 }, (_, i) => entry(`https://x/${i}`, 100 + i, A));
    po().emit([entry(URL_, 1001, A), ...flood]); // 201: the first entry is evicted
    expect(r.match(req('first', 1000), TRACE)).toEqual({ status: 'none' });
    // a request far from anything evicted is unaffected
    r.noteStart('later', URL_, 3000);
    po().emit([entry(URL_, 3001, B)]);
    expect(r.match(req('later', 3000), TRACE)).toEqual({ status: 'found', spanId: B });
  });

  it('keeps exactly 200 entries (the 200th is retained, the 201st evicts the oldest)', () => {
    const { r, po } = setup();
    r.noteStart('first', URL_, 1000);
    const flood = Array.from({ length: 199 }, (_, i) => entry(`https://x/${i}`, 9000 + i, A));
    po().emit([entry(URL_, 1001, A), ...flood]); // exactly 200
    expect(r.match(req('first', 1000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('keeps exactly 256 starts (the 256th is retained as a competitor)', () => {
    const { r, po } = setup();
    r.noteStart('nb', URL_, 5010);
    for (let i = 0; i < 254; i++) r.noteStart(`n${i}`, `https://y/${i}`, 100 + i);
    r.noteStart('r1', URL_, 5000); // 256 starts in total, nb still inside the ring
    po().emit([entry(URL_, 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('a nameless metric does not hide a valid sibling traceparent', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    const e = entry(URL_, 5001, A);
    (e as { serverTiming: unknown }).serverTiming = [
      { name: undefined },
      { name: 'traceparent', description: TP(A) },
    ];
    po().emit([e]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('an image-only batch does not wake waiting requests', () => {
    const { r, po } = setup();
    const seen = vi.fn();
    r.onEntries(seen);
    po().emit([entry(URL_, 1, A, { initiatorType: 'img' })]);
    expect(seen).not.toHaveBeenCalled();
  });

  it('a start evicted from a full ring makes nearby requests `none` (it could have been a competitor)', () => {
    const { r, po } = setup();
    r.noteStart('nb', URL_, 5010);
    for (let i = 0; i < 256; i++) r.noteStart(`n${i}`, `https://y/${i}`, 100 + i);
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
    // far from the evicted slot (>100ms later) the ring is no obstacle
    r.noteStart('r2', URL_, 9000);
    po().emit([entry(URL_, 9001, B)]);
    expect(r.match(req('r2', 9000), TRACE)).toEqual({ status: 'found', spanId: B });
  });

  it('reads the base URL per call (a SPA navigation moves path-relative resolution)', () => {
    const loc = { href: 'https://app.example.com/a/' };
    vi.stubGlobal('location', loc);
    const f = fakeEnv();
    const r = createResourceServerTiming(f.env, {}) as ResourceServerTiming;
    loc.href = 'https://app.example.com/b/'; // pushState after launch
    f.clock.t = 5000;
    r.noteStart('r1', 'x');
    f.po().emit([entry('https://app.example.com/b/x', 5001, A)]);
    expect(r.match(req('r1', 0), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('pulls entries the observer has queued but not yet delivered (takeRecords) and tells other waiters', () => {
    const f = setup();
    f.r.noteStart('r1', URL_, 5000);
    f.r.noteStart('r2', URL_, 7000);
    const seen = vi.fn();
    f.r.onEntries(seen);
    expect(f.r.match(req('r1', 5000), TRACE)).toEqual({ status: 'wait' });
    f.queued.push(entry(URL_, 5001, A), entry(URL_, 7001, B));
    expect(f.r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
    expect(seen).toHaveBeenCalledTimes(1); // r2 (waiting elsewhere) is told its entry arrived
    expect(f.r.match(req('r2', 7000), TRACE)).toEqual({ status: 'found', spanId: B });
    expect(seen).toHaveBeenCalledTimes(1); // nothing new drained -> no extra notification
  });

  it('a host whose takeRecords throws still matches callback-delivered entries', () => {
    const f = setup({ throwOnTakeRecords: true });
    f.r.noteStart('r1', URL_, 5000);
    f.po().emit([entry(URL_, 5001, A)]);
    expect(f.r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('an unknown request id (never noted, or evicted) is none', () => {
    const f = setup();
    f.po().emit([entry(URL_, 5001, A)]);
    expect(f.r.match(req('ghost', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('matches on the monotonic clock only: a wall clock far from timeOrigin changes nothing', () => {
    const f = setup();
    f.env.performance = { now: () => 5000, timeOrigin: 9e12, getEntriesByType: () => [] };
    const r = createResourceServerTiming(f.env, {}) as ResourceServerTiming;
    r.noteStart('r1', URL_);
    f.instances.at(-1)?.emit([entry(URL_, 5010, A)]);
    expect(r.match(req('r1', 0), TRACE)).toEqual({ status: 'found', spanId: A });
  });

  it('noteStart ignores a request when performance.now is unusable', () => {
    const f = setup();
    f.env.performance = undefined;
    const r = createResourceServerTiming(f.env, {}) as ResourceServerTiming;
    r.noteStart('r1', URL_);
    expect(r.match(req('r1', 0), TRACE)).toEqual({ status: 'none' });
    f.env.performance = { now: () => Number.NaN, getEntriesByType: () => [] };
    r.noteStart('r2', URL_);
    expect(r.match(req('r2', 0), TRACE)).toEqual({ status: 'none' });
  });

  it('evicted-entry guard is exactly the match window (50ms), and keeps the MAX over evictions', () => {
    const at = (offset: number) => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 5000);
      // 200 fillers + 1 entry at 5000+offset evicted: a LATER eviction with an earlier startTime follows
      const fill = (n: number, t: number) =>
        Array.from({ length: n }, (_, i) => entry(`https://x/${i}`, t, A));
      po().emit([entry('https://x/e1', 5000 - offset, A), ...fill(200, 1)]); // evicts e1
      po().emit([entry('https://x/e2', 100, A)]); // evicts a filler (startTime 1): max must stay at e1's
      po().emit([entry(URL_, 5001, B)]);
      return r.match(req('r1', 5000), TRACE);
    };
    expect(at(50)).toEqual({ status: 'none' }); // evicted entry 50ms before: within the window
    expect(at(51)).toEqual({ status: 'found', spanId: B }); // 51ms before: just outside
  });

  it('evicted-start guard is exactly the ambiguity gap (100ms) before the request', () => {
    const at = (gap: number) => {
      const { r, po } = setup();
      r.noteStart('old', URL_, 5000 - gap); // the competitor, noted FIRST (time order)
      for (let i = 0; i < 256; i++) r.noteStart(`n${i}`, `https://y/${i}`, 1);
      r.noteStart('r1', URL_, 5000);
      po().emit([entry(URL_, 5001, A)]);
      return r.match(req('r1', 5000), TRACE);
    };
    expect(at(100)).toEqual({ status: 'none' });
    expect(at(101)).toEqual({ status: 'found', spanId: A });
  });

  it('without queueMicrotask the drained-entries notification still fires (Promise fallback)', async () => {
    const f = setup();
    delete (f.env as { queueMicrotask?: unknown }).queueMicrotask;
    f.r.noteStart('r1', URL_, 5000);
    const seen = vi.fn();
    f.r.onEntries(seen);
    f.queued.push(entry(URL_, 5001, A));
    expect(f.r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
    expect(seen).not.toHaveBeenCalled(); // deferred, never re-entrant
    await Promise.resolve();
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('an evicted competitor stays remembered even when a LATER-starting entry was evicted too', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 1000);
    const fillers = Array.from({ length: 200 }, (_, i) => entry(`https://x/${i}`, 1, A));
    // the competitor (1010) and a much later entry (5000) both leave the ring: high-water mark is 5000
    po().emit([entry(URL_, 1010, B), entry('https://x/late', 5000, A), ...fillers]);
    po().emit([entry(URL_, 1001, A)]);
    expect(r.match(req('r1', 1000), TRACE)).toEqual({ status: 'none' });
  });

  it('a non-finite startTime is never stored (it would poison the eviction high-water mark with NaN)', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 1000);
    const fillers = Array.from({ length: 200 }, (_, i) => entry(`https://x/${i}`, 1, A));
    // the competitor (1010) is evicted from a full ring; a stored NaN entry would turn the guard off for good
    po().emit([entry(URL_, Number.NaN, A), entry(URL_, 1010, B), ...fillers]);
    po().emit([entry(URL_, 1001, A)]);
    expect(r.match(req('r1', 1000), TRACE)).toEqual({ status: 'none' });
  });

  it('an explicit empty baseUrl means "no base": absolute URLs still match, ignoring location', () => {
    vi.stubGlobal('location', { href: 'https://other.example.com/' });
    const { r, po } = setup({}, '');
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
    // and a relative URL is NOT silently resolved against location (an explicit '' wins over the default)
    r.noteStart('r2', '/rel', 7000);
    po().emit([entry('https://other.example.com/rel', 7001, B)]);
    expect(r.match(req('r2', 7000), TRACE)).toEqual({ status: 'none' });
  });

  it('a cache-served entry (transferSize 0) is never trusted, empty body or not: its serverTiming is a stored copy', () => {
    for (const decodedBodySize of [120, 0, undefined]) {
      const f = setup();
      f.r.noteStart('r1', URL_, 5000);
      f.po().emit([
        entry(URL_, 5001, A, {
          transferSize: 0,
          ...(decodedBodySize !== undefined ? { decodedBodySize } : {}),
        }),
      ]);
      expect(f.r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
    }
  });

  it('a network-served entry is trusted, and absent sizes are not mistaken for a cache hit', () => {
    const served = [
      { transferSize: 300 }, // over the wire
      { transferSize: 300, decodedBodySize: 0 }, // empty body, headers still travelled
      {}, // engine reports no sizes
    ];
    for (const sizes of served) {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 5000);
      po().emit([entry(URL_, 5001, A, sizes)]);
      expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
    }
  });

  it('dispose disconnects the observer and stops notifying', () => {
    const { r, po } = setup();
    const seen = vi.fn();
    r.onEntries(seen);
    r.dispose();
    expect(po().disconnected).toBe(true);
    po().emit([entry(URL_, 1, A)]);
    expect(seen).not.toHaveBeenCalled();
  });

  describe('matchResource (free Resource Timing fields, #496)', () => {
    const fields = (over: Partial<ResourceEntryLike>) => ({
      nextHopProtocol: 'h2',
      contentEncoding: 'br',
      ...over,
    });

    it("answers with the matched entry's fields as attributes", () => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 1000);
      po().emit([entry(URL_, 1001, undefined, fields({ deliveryType: 'cache' }))]);
      expect(r.matchResource(req('r1', 1000))).toEqual({
        status: 'found',
        attributes: {
          'network.protocol.name': 'http',
          'network.protocol.version': '2',
          'resource.content_encoding': 'br',
          'resource.delivery_type': 'cache',
        },
      });
    });

    it('omits render_blocking_status (fetch/xhr are never render-blocking)', () => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 1000);
      po().emit([entry(URL_, 1001, undefined, fields({ renderBlockingStatus: 'non-blocking' }))]);
      const m = r.matchResource(req('r1', 1000));
      expect(m.status === 'found' && m.attributes).not.toHaveProperty(
        'resource.render_blocking_status',
      );
      expect(m.status === 'found' && m.attributes['network.protocol.version']).toBe('2');
    });

    it('does not need a Server-Timing span id (a cache hit still reports its fields)', () => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 1000);
      po().emit([entry(URL_, 1001, A, fields({ transferSize: 0 }))]);
      expect(r.match(req('r1', 1000), TRACE)).toEqual({ status: 'none' });
      expect(r.matchResource(req('r1', 1000)).status).toBe('found');
    });

    it('waits while the entry is missing, then finds it', () => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 1000);
      expect(r.matchResource(req('r1', 1000))).toEqual({ status: 'wait' });
      po().emit([entry(URL_, 1001, undefined, fields({}))]);
      expect(r.matchResource(req('r1', 1000)).status).toBe('found');
    });

    it('never guesses: two candidate entries, or a competing same-URL request, give none', () => {
      const two = setup();
      two.r.noteStart('r1', URL_, 1000);
      two
        .po()
        .emit([entry(URL_, 1001, undefined, fields({})), entry(URL_, 1002, undefined, fields({}))]);
      expect(two.r.matchResource(req('r1', 1000))).toEqual({ status: 'none' });

      const rival = setup();
      rival.r.noteStart('r1', URL_, 1000);
      rival.r.noteStart('r2', URL_, 1010);
      rival.po().emit([entry(URL_, 1001, undefined, fields({}))]);
      expect(rival.r.matchResource(req('r1', 1000))).toEqual({ status: 'none' });
    });

    it('is none for an unknown request id or a non fetch/xhr mechanism', () => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 1000);
      po().emit([entry(URL_, 1001, undefined, fields({}))]);
      expect(r.matchResource(req('nope', 1000))).toEqual({ status: 'none' });
      expect(r.matchResource(req('r1', 1000, { mechanism: 'ws' }))).toEqual({ status: 'none' });
    });

    it('an entry with no usable fields matches with empty attributes', () => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 1000);
      po().emit([entry(URL_, 1001, undefined)]);
      expect(r.matchResource(req('r1', 1000))).toEqual({ status: 'found', attributes: {} });
    });

    it('an entry whose field getters throw still matches (empty fields) and keeps its span id', () => {
      const { r, po } = setup();
      r.noteStart('r1', URL_, 1000);
      const bad = entry(URL_, 1001, A);
      Object.defineProperty(bad, 'nextHopProtocol', {
        get() {
          throw new Error('boom');
        },
      });
      po().emit([bad]);
      expect(r.matchResource(req('r1', 1000))).toEqual({ status: 'found', attributes: {} });
      expect(r.match(req('r1', 1000), TRACE)).toEqual({ status: 'found', spanId: A });
    });
  });
});

describe('trace-id verification (#579)', () => {
  const OTHER = '1bf7651916cd43dd8448eb211c80319d';

  it('answers found only for the propagated trace id', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([entry(URL_, 5001, A)]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'found', spanId: A });
    expect(r.match(req('r1', 5000), OTHER)).toEqual({ status: 'none' });
  });
});

describe('matchNetwork: network-delivery evidence when no traceparent was propagated (#579)', () => {
  const net = (over: Partial<ResourceEntryLike> = {}, span: string | null = A) =>
    entry(URL_, 5001, span ?? undefined, { transferSize: 800, ...over });
  const ask = (e: ResourceEntryLike, e2?: ResourceEntryLike) => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit(e2 === undefined ? [e] : [e, e2]);
    return r.matchNetwork(req('r1', 5000));
  };

  it('is found with the entry span id when transferSize > 0 and no deliveryType is provided', () => {
    expect(ask(net())).toEqual({ status: 'found', spanId: A });
  });

  it('is found without a span id when the entry advertises none (the header may supply it)', () => {
    expect(ask(net({}, null))).toEqual({ status: 'found', spanId: undefined });
  });

  it('treats a cache delivery, a zero or missing transferSize, and an unreadable entry as no proof', () => {
    expect(ask(net({ deliveryType: 'cache' }))).toEqual({ status: 'none' });
    expect(ask(net({ transferSize: 0 }))).toEqual({ status: 'none' });
    const missing = net();
    delete (missing as { transferSize?: number }).transferSize;
    expect(ask(missing)).toEqual({ status: 'none' });
    expect(ask(net({ transferSize: Number.NaN }))).toEqual({ status: 'none' });
    expect(ask(net({ transferSize: '800' as never }))).toEqual({ status: 'none' });
    const throwing = net();
    Object.defineProperty(throwing, 'transferSize', {
      get() {
        throw new Error('boom');
      },
    });
    expect(ask(throwing)).toEqual({ status: 'none' });
    // ...and a throwing transferSize getter is treated as a cache hit: its span id is not trusted either
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    po().emit([throwing]);
    expect(r.match(req('r1', 5000), TRACE)).toEqual({ status: 'none' });
  });

  it('accepts other deliveryType values (Chromium reports "" for the network)', () => {
    expect(ask(net({ deliveryType: '' }))).toEqual({ status: 'found', spanId: A });
    expect(ask(net({ deliveryType: 'navigational-prefetch' }))).toEqual({
      status: 'found',
      spanId: A,
    });
  });

  it('waits for an entry that is not published yet, and refuses an ambiguous one', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    expect(r.matchNetwork(req('r1', 5000))).toEqual({ status: 'wait' });
    po().emit([net(), net()]); // two candidates in the window
    expect(r.matchNetwork(req('r1', 5000))).toEqual({ status: 'none' });
  });

  it('refuses when a same-URL request competes for the entry', () => {
    const { r, po } = setup();
    r.noteStart('r1', URL_, 5000);
    r.noteStart('r2', URL_, 5010);
    po().emit([net()]);
    expect(r.matchNetwork(req('r1', 5000))).toEqual({ status: 'none' });
  });
});
