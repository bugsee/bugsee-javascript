import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FrameCaptureConfig, parseFrameCapture, startFrameCapture } from './frame-capture';

const g = globalThis as unknown as { fetch?: unknown; __BUGSEE__?: unknown };
let realFetch: unknown;
beforeEach(() => {
  realFetch = g.fetch;
});
afterEach(() => {
  g.fetch = realFetch;
  delete g.__BUGSEE__;
  vi.restoreAllMocks();
});

const settle = () => new Promise((r) => setTimeout(r, 0));
const respond = (status: number) =>
  vi.fn(async () => ({
    status,
    ok: status < 400,
    url: 'https://api.test/x',
    statusText: 'S',
    headers: new Headers({ 'content-type': 'application/json' }),
    clone() {
      return this;
    },
    async text() {
      return '{"a":1}';
    },
    body: null,
  }));
const config = (over: Partial<FrameCaptureConfig> = {}): FrameCaptureConfig => ({
  transport: 'android',
  captureWebSocket: true,
  captureBodies: true,
  maxBodyBytes: 20480,
  bodyWithoutType: false,
  sanitize: true,
  captureResourceTiming: false,
  ...over,
});
const start = (over: Partial<FrameCaptureConfig> = {}) => {
  const rows: string[] = [];
  const global = {
    BugseeFrame: { postMessage: (raw: string) => rows.push(raw) },
    performance: { now: () => 12.5, timeOrigin: 1_700_000_000_000 },
  };
  const capture = startFrameCapture(config(over), undefined, {
    global,
    frameId: '9f3c1a0b7d2e44a1',
    timeOrigin: 1_700_000_000_000,
  });
  return { rows, capture };
};

describe('without `frameBatchMs` the messages are what they were', () => {
  it('one `frame` message per row, byte for byte', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_500);
    g.fetch = respond(200);
    const { rows, capture } = start();
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await settle();
    capture.stop();
    expect(rows).toMatchInlineSnapshot(`
      [
        "{"b":2,"k":"frame","f":"9f3c1a0b7d2e44a1","t":"network","s":0,"ts":1700000000500,"mono":12.5,"o":1700000000000,"red":true,"p":{"timestamp":1700000000500,"data":{"timestamp":1700000000500,"id":"f1","sequence":"f1","mechanism":"fetch","url":"https://api.test/x","method":"GET","type":"before","custom":{"headers":{}}}}}",
        "{"b":2,"k":"frame","f":"9f3c1a0b7d2e44a1","t":"network","s":1,"ts":1700000000500,"mono":12.5,"o":1700000000000,"red":true,"p":{"timestamp":1700000000500,"data":{"timestamp":1700000000500,"id":"f1","sequence":"f1","mechanism":"fetch","url":"https://api.test/x","method":"GET","type":"complete","status":200,"statusText":"S","custom":{"headers":{"content-type":"application/json"},"timings":{"duration":0}}}}}",
      ]
    `);
  });
});

const resources = () => {
  const cbs: Array<(l: { getEntries(): unknown[] }) => void> = [];
  class FakePO {
    static supportedEntryTypes = ['resource'];
    constructor(cb: (l: { getEntries(): unknown[] }) => void) {
      cbs.push(cb);
    }
    observe(): void {}
    disconnect(): void {}
  }
  const entry = (i: number, over: Record<string, unknown> = {}) => ({
    name: `https://cdn.test/a${i}.js`,
    initiatorType: 'script',
    startTime: 4000 + i,
    duration: 50,
    responseEnd: 4050 + i,
    responseStatus: 200,
    ...over,
  });
  return {
    entry,
    deliver: (...entries: unknown[]) => {
      for (const cb of cbs) cb({ getEntries: () => entries });
    },
    env: {
      PerformanceObserver: FakePO as never,
      performance: { now: () => 5000, timeOrigin: 1_700_000_000_000 },
      timeOrigin: 1_700_000_000_000,
      now: () => 1_700_000_005_000,
      setTimer: () => 0,
      clearTimer: () => undefined,
    },
  };
};

describe('without `frameBatchMs` a resource pair is what it was', () => {
  it('two `frame` messages, byte for byte', () => {
    const r = resources();
    const rows: string[] = [];
    const capture = startFrameCapture(config({ captureResourceTiming: true }), undefined, {
      global: {
        BugseeFrame: { postMessage: (raw: string) => rows.push(raw) },
        performance: { now: () => 12.5, timeOrigin: 1_700_000_000_000 },
      },
      frameId: '9f3c1a0b7d2e44a1',
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: r.env as never,
    });
    r.deliver(r.entry(1));
    capture.stop();
    expect(rows).toMatchInlineSnapshot(`
      [
        "{"b":2,"k":"frame","f":"9f3c1a0b7d2e44a1","t":"network","s":0,"ts":1700000004001,"mono":12.5,"o":1700000000000,"red":true,"p":{"timestamp":1700000004001,"data":{"id":"p1","sequence":"p1","mechanism":"resource","url":"https://cdn.test/a1.js","method":"GET","initiator":"script","timestamp":1700000004001,"finish":1700000004051,"type":"before","custom":{"urlKey":"6bf9b1cf2a22148c"}}}}",
        "{"b":2,"k":"frame","f":"9f3c1a0b7d2e44a1","t":"network","s":1,"ts":1700000004051,"mono":12.5,"o":1700000000000,"red":true,"p":{"timestamp":1700000004051,"data":{"id":"p1","sequence":"p1","mechanism":"resource","url":"https://cdn.test/a1.js","method":"GET","initiator":"script","timestamp":1700000004051,"type":"complete","status":200,"custom":{"timings":{"startTime":4001,"duration":50,"responseEnd":4051},"urlKey":"6bf9b1cf2a22148c"}}}}",
      ]
    `);
  });
});

describe('parseFrameCapture: `frameBatchMs`', () => {
  const parse = (frameBatchMs: unknown) => {
    const errors: unknown[] = [];
    const parsed = parseFrameCapture({ transport: 'android', frameBatchMs }, (e) => errors.push(e));
    return { value: parsed?.batchMs ?? 0, errors: errors.map((e) => (e as Error).message) };
  };

  it.each([1, 50, 250])('takes %s', (ms) => {
    expect(parse(ms)).toEqual({ value: ms, errors: [] });
  });

  it.each([undefined, 0])('is off, silently, for %s', (ms) => {
    expect(parse(ms)).toEqual({ value: 0, errors: [] });
  });

  it.each([
    -1,
    0.5,
    251,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '50',
    true,
    null,
  ])('is off and reported for %s', (ms) => {
    expect(parse(ms)).toEqual({
      value: 0,
      errors: ['capture.frameBatchMs: 1 to 250'],
    });
  });
});

describe('startFrameCapture with `frameBatchMs`', () => {
  const batching = (over: Partial<FrameCaptureConfig> = {}) => {
    const sent: string[] = [];
    const listeners = new Map<string, Array<() => void>>();
    const timers: Array<() => void> = [];
    const r = resources();
    const capture = startFrameCapture(config({ batchMs: 50, ...over }), undefined, {
      global: {
        BugseeFrame: { postMessage: (raw: string) => sent.push(raw) },
        performance: { now: () => 12.5, timeOrigin: 1_700_000_000_000 },
        setTimeout: (fn: () => void) => timers.push(fn),
        addEventListener: (type: string, fn: () => void) => {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        removeEventListener: () => undefined,
      },
      frameId: '9f3c1a0b7d2e44a1',
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: r.env as never,
    });
    const parsed = () =>
      sent.map(
        (raw) =>
          JSON.parse(raw) as {
            k: string;
            end?: boolean;
            s?: number;
            e?: Array<{ s: number; p: { data: { id: string; type: string; status?: number } } }>;
          },
      );
    const emit = (type: string) => {
      for (const fn of listeners.get(type) ?? []) fn();
    };
    return { sent, parsed, timers, capture, emit, r };
  };
  const call = async () => {
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await settle();
  };

  it("a request's rows leave together when the window ends, with `end`", async () => {
    g.fetch = respond(200);
    const h = batching();
    await call();
    expect(h.sent).toEqual([]);
    h.timers[0]?.();
    const [m] = h.parsed();
    expect(m?.k).toBe('frames');
    expect(m?.end).toBe(true);
    expect(m?.e?.map((e) => [e.s, e.p.data.type])).toEqual(
      [
        [0, 'before'],
        [1, 'complete'],
        [2, 'complete'],
      ].slice(0, m?.e?.length),
    );
    expect(m?.e?.length).toBeGreaterThanOrEqual(2);
    h.capture.stop();
  });

  it('a list of starts has no `end`', () => {
    g.fetch = vi.fn(() => new Promise(() => undefined));
    const h = batching();
    void (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    h.capture.stop();
    expect(h.parsed()).toHaveLength(1);
    expect(h.parsed()[0]?.end).toBeUndefined();
  });

  it.each([
    [399, 0],
    [400, 1],
    [500, 1],
  ])('a response with status %s sends the list at once (%s message)', async (status, count) => {
    g.fetch = respond(status);
    const h = batching({ captureBodies: false });
    await call();
    expect(h.sent).toHaveLength(count);
    if (count === 1) {
      expect(h.parsed()[0]?.e?.map((e) => e.p.data.type)).toEqual(['before', 'complete']);
    }
    h.capture.stop();
  });

  it('a failed request sends the list at once, with its error row', async () => {
    g.fetch = vi.fn(async () => {
      throw new TypeError('offline');
    });
    const h = batching();
    await call().catch(() => undefined);
    await settle();
    expect(h.parsed()[0]?.e?.map((e) => e.p.data.type)).toEqual(['before', 'error']);
    expect(h.parsed()[0]?.end).toBe(true);
    h.capture.stop();
  });

  it('a resource pair is one unit of the list, and a failed load sends it at once', () => {
    const h = batching({ captureResourceTiming: true });
    h.r.deliver(h.r.entry(1));
    expect(h.sent).toEqual([]);
    h.r.deliver(h.r.entry(2, { initiatorType: 'css', responseStatus: 404 }));
    const [m] = h.parsed();
    expect(m?.end).toBe(true);
    expect(m?.e?.map((e) => [e.s, e.p.data.type])).toEqual([
      [0, 'before'],
      [1, 'complete'],
      [2, 'before'],
      [3, 'complete'],
    ]);
    // each pair is adjacent: a `before`, then ITS `complete`
    const ids = m?.e?.map((e) => e.p.data.id);
    expect(ids?.[0]).toBe(ids?.[1]);
    expect(ids?.[2]).toBe(ids?.[3]);
    expect(ids?.[0]).not.toBe(ids?.[2]);
    h.capture.stop();
  });

  it('a `Date.now` the page breaks while rows are held: the list still leaves, nothing thrown', async () => {
    g.fetch = respond(200);
    const h = batching({ captureBodies: false });
    await call();
    vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('page date');
    });
    expect(() => h.timers[0]?.()).not.toThrow();
    expect(h.parsed().map((m) => [m.k, m.e?.length])).toEqual([['frames', 2]]);
    h.capture.stop();
  });

  it('`s` rises across `frames` and `frame` together, in the order they are posted', async () => {
    g.fetch = respond(200);
    const h = batching({ captureBodies: false });
    await call();
    h.emit('pagehide'); // the list leaves; what follows is not held
    await call();
    h.emit('pageshow');
    await call();
    h.capture.stop();
    expect(h.parsed().map((m) => m.k)).toEqual(['frames', 'frame', 'frame', 'frames']);
    expect(h.parsed().flatMap((m) => m.e?.map((e) => e.s) ?? [m.s])).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('stop sends what is held', async () => {
    g.fetch = respond(200);
    const h = batching();
    await call();
    h.capture.stop();
    expect(h.parsed().map((m) => m.k)).toEqual(['frames']);
  });

  it('pagehide sends what is held', async () => {
    g.fetch = respond(200);
    const h = batching();
    await call();
    h.emit('pagehide');
    expect(h.parsed()[0]?.k).toBe('frames');
    h.capture.stop();
  });
});
