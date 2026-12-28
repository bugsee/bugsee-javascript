import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampToDateRange,
  createRowAdmission,
  FRAME_BUDGET,
  frameRowCeiling,
  INFLIGHT_TTL_MS,
  MAX_DATE_MS,
  parseFrameCapture,
  reducedRow,
  STREAM_TTL_MS,
  startFrameCapture,
  withoutBody,
} from './frame-capture';
import { FRAME_ID_PATTERN } from './frame-id';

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

const sinkGlobal = (rows: string[]) => ({
  BugseeFrame: {
    postMessage(raw: string) {
      rows.push(raw);
    },
  },
  performance: { now: () => 12.5, timeOrigin: 1_700_000_000_000 },
});

describe('parseFrameCapture', () => {
  const errors = () => {
    const seen: string[] = [];
    return { seen, onError: (e: unknown) => seen.push((e as Error).message) };
  };

  it('is silent and off when nothing was passed', () => {
    const { seen, onError } = errors();
    expect(parseFrameCapture(undefined, onError)).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it('ignores unknown keys inside `capture` silently: no report, capture on, resource timing off (absent = off)', () => {
    const { seen, onError } = errors();
    expect(
      parseFrameCapture({ transport: 'webkit', somethingNew: { a: 1 }, 7: 'x' }, onError),
    ).toEqual({
      transport: 'webkit',
      captureWebSocket: true,
      captureBodies: true,
      maxBodyBytes: 20480,
      bodyWithoutType: false,
      sanitize: true,
      captureResourceTiming: false,
    });
    expect(seen).toEqual([]);
  });

  it('captureResourceTiming: a boolean is taken as given; absent is OFF; a non-boolean fails closed and is reported once', () => {
    const on = errors();
    expect(
      parseFrameCapture({ transport: 'webkit', captureResourceTiming: true }, on.onError)
        ?.captureResourceTiming,
    ).toBe(true);
    expect(on.seen).toEqual([]);
    const off = errors();
    expect(
      parseFrameCapture({ transport: 'webkit', captureResourceTiming: false }, off.onError)
        ?.captureResourceTiming,
    ).toBe(false);
    expect(off.seen).toEqual([]);
    const bad = errors();
    expect(
      parseFrameCapture({ transport: 'webkit', captureResourceTiming: 'yes' }, bad.onError)
        ?.captureResourceTiming,
    ).toBe(false);
    expect(bad.seen).toHaveLength(1);
    expect(String(bad.seen[0])).toContain('captureResourceTiming must be a boolean');
  });

  it('is off and reported for a non-object or a missing/unknown transport', () => {
    const { seen, onError } = errors();
    expect(parseFrameCapture(null, onError)).toBeUndefined();
    expect(parseFrameCapture('yes', onError)).toBeUndefined();
    expect(parseFrameCapture({}, onError)).toBeUndefined();
    expect(parseFrameCapture({ transport: 'probe' }, onError)).toBeUndefined();
    expect(seen).toHaveLength(4);
    expect(seen[0]).toMatch(/must be an object/);
    expect(seen[2]).toMatch(/transport/);
  });

  it('resolves the defaults: everything on, redaction on, 20 KiB bodies, no body without a type', () => {
    expect(parseFrameCapture({ transport: 'webkit' })).toEqual({
      transport: 'webkit',
      captureWebSocket: true,
      captureBodies: true,
      maxBodyBytes: 20480,
      bodyWithoutType: false,
      sanitize: true,
      captureResourceTiming: false,
    });
  });

  it('honours every baked value', () => {
    expect(
      parseFrameCapture({
        transport: 'android',
        captureWebSocket: false,
        captureNetworkBodies: false,
        maxNetworkBodySize: 163840.9,
        captureNetworkBodyWithoutType: true,
        captureNetworkDefaultSanitizer: false,
      }),
    ).toEqual({
      transport: 'android',
      captureWebSocket: false,
      captureBodies: false,
      maxBodyBytes: 163840,
      bodyWithoutType: true,
      sanitize: false,
      captureResourceTiming: false,
    });
  });

  it('captureNetwork false (or any non-boolean) leaves capture off; a non-boolean is reported', () => {
    const { seen, onError } = errors();
    expect(
      parseFrameCapture({ transport: 'webkit', captureNetwork: false }, onError),
    ).toBeUndefined();
    expect(seen).toEqual([]);
    expect(
      parseFrameCapture({ transport: 'webkit', captureNetwork: 'yes' }, onError),
    ).toBeUndefined();
    expect(seen).toEqual(['capture.captureNetwork must be a boolean (got string); using false']);
  });

  it('a non-boolean leaf turns that leaf off, and is reported; it never turns redaction off', () => {
    const { seen, onError } = errors();
    const config = parseFrameCapture(
      {
        transport: 'webkit',
        captureWebSocket: 1,
        captureNetworkBodies: 'no',
        captureNetworkBodyWithoutType: 'true',
        captureNetworkDefaultSanitizer: 0,
      },
      onError,
    );
    expect(config).toMatchObject({
      captureWebSocket: false,
      captureBodies: false,
      bodyWithoutType: false, // only a real `true` enables it
      sanitize: true, // only an exact `false` turns redaction off
      captureResourceTiming: false,
    });
    expect(seen).toHaveLength(2);
  });

  it('an unusable body cap falls back to the default and is reported', () => {
    for (const bad of [-1, 1_048_577, Number.NaN, Number.POSITIVE_INFINITY, '20', null]) {
      const { seen, onError } = errors();
      expect(
        parseFrameCapture({ transport: 'webkit', maxNetworkBodySize: bad }, onError),
      ).toMatchObject({
        maxBodyBytes: 20480,
      });
      expect(seen).toHaveLength(1);
    }
    expect(parseFrameCapture({ transport: 'webkit', maxNetworkBodySize: 0 })).toMatchObject({
      maxBodyBytes: 0,
    });
    expect(parseFrameCapture({ transport: 'webkit', maxNetworkBodySize: 1_048_576 })).toMatchObject(
      {
        maxBodyBytes: 1_048_576,
      },
    );
  });

  it('a hostile getter or revoked Proxy never throws out; it reads as unset and is reported', () => {
    const { seen, onError } = errors();
    const hostile = {
      get transport(): never {
        throw new Error('boom');
      },
    };
    expect(parseFrameCapture(hostile, onError)).toBeUndefined();
    expect(seen.length).toBeGreaterThan(0);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => parseFrameCapture(proxy, onError)).not.toThrow();
    expect(parseFrameCapture(proxy, onError)).toBeUndefined();
  });

  it('a throwing onError is contained', () => {
    expect(() =>
      parseFrameCapture(null, () => {
        throw new Error('sink');
      }),
    ).not.toThrow();
  });
});

describe('frameRowCeiling', () => {
  it('is max(1 MiB, cap x 6 + 64 KiB)', () => {
    expect(frameRowCeiling(0)).toBe(1_048_576);
    expect(frameRowCeiling(20480)).toBe(1_048_576);
    expect(frameRowCeiling(163840)).toBe(163840 * 6 + 65_536);
    expect(frameRowCeiling(1_048_576)).toBe(1_048_576 * 6 + 65_536);
  });
});

describe('createRowAdmission (request-atomic)', () => {
  it('admits a request and keeps every later stage even when the budget ran out', () => {
    const t = 0;
    const a = createRowAdmission(() => t);
    expect(a.admit('r1', 'before', 10)).toBe(true);
    for (let i = 0; i < FRAME_BUDGET.burst + 50; i++) {
      a.admit(`x${i}`, 'before', 10); // drain the bucket
    }
    expect(a.admit('late', 'before', 10)).toBe(false);
    expect(a.admit('r1', 'complete', 10)).toBe(true); // admitted: it completes
    expect(a.admit('r1', 'timing', 10)).toBe(true);
  });

  it('refuses a refused request wholesale: later stages are dropped even if the budget came back', () => {
    let t = 0;
    const a = createRowAdmission(() => t);
    for (let i = 0; i < FRAME_BUDGET.burst; i++) {
      expect(a.admit(`x${i}`, 'before', 1)).toBe(true);
    }
    expect(a.admit('dropped', 'before', 1)).toBe(false);
    t += 10_000; // the bucket refills
    expect(a.admit('dropped', 'complete', 1)).toBe(false);
    expect(a.admit('fresh', 'before', 1)).toBe(true);
  });

  it('refills at the sustained rate and never above the burst', () => {
    let t = 0;
    const a = createRowAdmission(() => t);
    for (let i = 0; i < FRAME_BUDGET.burst; i++) {
      a.admit(`x${i}`, 'before', 1);
    }
    expect(a.admit('n0', 'before', 1)).toBe(false);
    t += 1000; // one second: rowsPerSecond tokens
    let admitted = 0;
    for (let i = 0; i < FRAME_BUDGET.rowsPerSecond + 20; i++) {
      if (a.admit(`y${i}`, 'before', 1)) {
        admitted++;
      }
    }
    expect(admitted).toBe(FRAME_BUDGET.rowsPerSecond);
    t += 60_000;
    admitted = 0;
    for (let i = 0; i < FRAME_BUDGET.burst + 20; i++) {
      if (a.admit(`z${i}`, 'before', 1)) {
        admitted++;
      }
    }
    expect(admitted).toBe(FRAME_BUDGET.burst);
  });

  it('a chatty stream cannot starve new requests (their own budgets), nor the reverse', () => {
    const a = createRowAdmission(() => 0);
    expect(a.admit('ws', 'open', 1)).toBe(true);
    for (let i = 0; i < 500; i++) {
      a.admit('ws', 'message', 1);
    }
    expect(a.admit('fresh', 'before', 1)).toBe(true);
    for (let i = 0; i < FRAME_BUDGET.burst + 10; i++) {
      a.admit(`q${i}`, 'before', 1); // drain the request bucket
    }
    expect(a.admit('late', 'before', 1)).toBe(false);
    const b = createRowAdmission(() => 0);
    b.admit('ws2', 'open', 1);
    for (let i = 0; i < FRAME_BUDGET.burst + 10; i++) {
      b.admit(`q${i}`, 'before', 1);
    }
    expect(b.admit('ws2', 'message', 1)).toBe(true); // requests exhausted, streamed rows still have their own budget
  });

  it('a real stream starts with `before` (mechanism ws/sse/webtransport): its verdict survives HTTP churn and releases only at close', () => {
    let t = 0;
    const a = createRowAdmission(() => t);
    expect(a.admit('ws', 'before', 1, true)).toBe(true);
    expect(a.admit('ws', 'open', 1, true)).toBe(true);
    for (let i = 0; i < FRAME_BUDGET.maxVerdicts + 10; i++) {
      t += 1000;
      a.admit(`h${i}`, 'before', 1);
    }
    for (let i = 0; i < FRAME_BUDGET.burst * 2; i++) {
      a.admit(`drain${i}`, 'before', 1);
    }
    expect(a.admit('ws', 'close', 1, true)).toBe(true);
    expect(a.admit('ws', 'close', 1, true)).toBe(false);
  });

  it('streams: an error is not the end (the close and an SSE reopen still pass); only close releases; HTTP churn and refusals never evict a live stream', () => {
    let t = 0;
    const a = createRowAdmission(() => t);
    expect(a.admit('ws', 'open', 1)).toBe(true);
    expect(a.admit('sse', 'open', 1)).toBe(true);
    for (let i = 0; i < FRAME_BUDGET.maxVerdicts + 10; i++) {
      t += 1000;
      a.admit(`h${i}`, 'before', 1); // HTTP churn past the table bound
      a.refuse(`r${i}`);
    }
    for (let i = 0; i < FRAME_BUDGET.burst * 2; i++) {
      a.admit(`drain${i}`, 'before', 1); // budget now empty
    }
    expect(a.admit('ws', 'error', 1)).toBe(true);
    expect(a.admit('ws', 'close', 1)).toBe(true);
    expect(a.admit('sse', 'error', 1)).toBe(true);
    expect(a.admit('sse', 'open', 1)).toBe(true); // reconnect
    expect(a.admit('sse', 'abort', 1)).toBe(true);
    expect(a.admit('sse', 'close', 1)).toBe(true);
    expect(a.admit('ws', 'close', 1)).toBe(false); // released at close: a stray late row is a new request
  });

  it('later stages of an admitted request count toward the lifetime byte budget; its end releases the verdict', () => {
    const a = createRowAdmission(() => 0);
    expect(a.admit('r', 'before', 1)).toBe(true);
    expect(a.admit('r', 'complete', FRAME_BUDGET.maxBytes)).toBe(true);
    expect(a.admit('next', 'before', 1)).toBe(false);
    const b = createRowAdmission(() => 0);
    b.admit('w', 'open', 1);
    expect(b.admit('w', 'close', 1)).toBe(true);
    for (let i = 0; i < FRAME_BUDGET.burst; i++) {
      b.admit(`d${i}`, 'before', 1);
    }
    expect(b.admit('w', 'close', 1)).toBe(false); // the ended request's verdict is gone: a stray late row is just a new request
  });

  it('the lifetime byte budget refuses new requests, and a refused row is not counted', () => {
    const a = createRowAdmission(() => 0);
    expect(a.admit('big', 'before', FRAME_BUDGET.maxBytes)).toBe(true);
    expect(a.admit('next', 'before', 1)).toBe(false);
  });

  it('streamed message rows of an admitted connection spend the budget one by one; a refused connection drops them', () => {
    let t = 0;
    const a = createRowAdmission(() => t);
    expect(a.admit('ws', 'open', 1)).toBe(true);
    let sent = 0;
    for (let i = 0; i < FRAME_BUDGET.burst * 2; i++) {
      if (a.admit('ws', 'message', 1)) {
        sent++;
      }
    }
    expect(sent).toBe(FRAME_BUDGET.burst); // streamed rows have their own budget; the open row spent none of it
    expect(a.admit('ws', 'close', 1)).toBe(true); // the end of an admitted connection is never refused
    t += 10_000;
    for (let i = 0; i < FRAME_BUDGET.burst; i++) {
      a.admit(`o${i}`, 'before', 1);
    }
    expect(a.admit('refused', 'open', 1)).toBe(false);
    t += 10_000;
    expect(a.admit('refused', 'message', 1)).toBe(false);
    expect(a.admit('unseen', 'message', 1)).toBe(true); // no verdict yet: a message row stands on the budget alone
  });

  it('forgets the oldest verdicts beyond its bound (memory stays bounded)', () => {
    let t = 0;
    const a = createRowAdmission(() => t);
    for (let i = 0; i <= FRAME_BUDGET.maxVerdicts; i++) {
      t += 1000;
      a.admit(`id${i}`, 'before', 1);
    }
    t += 1000;
    // id0 (still in flight) was evicted, so it is judged again as a new request; with the bucket drained that is a refusal, which only
    // an eviction can produce (without one it stays admitted)
    for (let i = 0; i < FRAME_BUDGET.burst * 2; i++) {
      a.admit(`drain${i}`, 'before', 1);
    }
    expect(a.admit('id0', 'complete', 1)).toBe(false);
    expect(a.admit(`id${FRAME_BUDGET.maxVerdicts}`, 'complete', 1)).toBe(true); // a recent one is kept
  });
});

describe('createRowAdmission: a started request is never stranded to make room', () => {
  it('a full table of in-flight requests refuses NEW starts (and their later stages); started ones keep every stage', () => {
    const a = createRowAdmission(() => 0, 2);
    expect(a.admit('r1', 'before', 1)).toBe(true);
    expect(a.admit('r2', 'before', 1)).toBe(true);
    expect(a.admit('r3', 'before', 1)).toBe(false); // fail closed for the new start
    expect(a.admit('r3', 'complete', 1)).toBe(false); // and never a half request
    expect(a.admit('r1', 'complete', 1)).toBe(true);
    expect(a.admit('r2', 'complete', 1)).toBe(true);
  });

  it('a finished request is forgotten first to make room, never an in-flight one', () => {
    const a = createRowAdmission(() => 0, 2);
    a.admit('slow', 'before', 1); // stays in flight
    a.admit('fast', 'before', 1);
    a.admit('fast', 'complete', 1); // done: evictable
    expect(a.admit('next', 'before', 1)).toBe(true); // took the slot of `fast`
    expect(a.admit('fast', 'complete', 1)).toBe(false); // forgotten: judged as new, and the table is full of live entries
    expect(a.admit('slow', 'complete', 1)).toBe(true); // the in-flight one was not evicted
  });

  it('error and abort finish a request like complete; a second complete (an amendment) keeps its verdict until it is evicted', () => {
    for (const end of ['error', 'abort'] as const) {
      const a = createRowAdmission(() => 0, 1);
      a.admit('x', 'before', 1);
      expect(a.admit('x', end, 1)).toBe(true);
      expect(a.admit('y', 'before', 1)).toBe(true); // x was done: evicted for y
    }
    const a = createRowAdmission(() => 0, 5);
    a.admit('x', 'before', 1);
    a.admit('x', 'complete', 1);
    expect(a.admit('x', 'complete', 1)).toBe(true);
  });

  it('an in-flight request silent for longer than the documented timeout can be forgotten; activity keeps it alive', () => {
    let t = 0;
    const a = createRowAdmission(() => t, 2);
    a.admit('quiet', 'before', 1);
    a.admit('chatty', 'before', 1);
    t += INFLIGHT_TTL_MS;
    a.admit('chatty', 'timing', 1); // activity refreshes it
    expect(a.admit('n1', 'before', 1)).toBe(false); // exactly at the timeout: not yet expired
    t += 1;
    expect(a.admit('n2', 'before', 1)).toBe(true); // quiet expired and made room
    expect(a.admit('quiet', 'complete', 1)).toBe(false); // it was forgotten (the table is full of live entries)
    expect(a.admit('chatty', 'complete', 1)).toBe(true);
  });

  it('streams are never expired or evicted by HTTP; a table full of live streams refuses a new connection; close releases the slot', () => {
    let t = 0;
    const a = createRowAdmission(() => t, 2);
    expect(a.admit('w1', 'before', 1, true)).toBe(true);
    expect(a.admit('w2', 'before', 1, true)).toBe(true);
    t += INFLIGHT_TTL_MS * 10;
    expect(a.admit('w3', 'before', 1, true)).toBe(false);
    expect(a.admit('h', 'before', 1)).toBe(true); // HTTP has its own table
    expect(a.admit('w1', 'close', 1, true)).toBe(true);
    expect(a.admit('w4', 'before', 1, true)).toBe(true);
    expect(a.admit('w2', 'message', 1)).toBe(true);
  });

  it('the refusal table is bounded and forgets its oldest refusals', () => {
    const a = createRowAdmission(() => 0, 2);
    a.refuse('a');
    a.refuse('b');
    a.refuse('c'); // a is forgotten
    expect(a.admit('b', 'complete', 1)).toBe(false);
    expect(a.admit('a', 'before', 1)).toBe(true);
  });
});

describe('createRowAdmission: rows that end something already forgotten hold no slot', () => {
  it('a repeated close() of an SSE (a first-seen close) is admitted but never recorded: it cannot leak a stream slot', () => {
    const a = createRowAdmission(() => 0, 1);
    for (let i = 0; i < 20; i++) {
      expect(a.admit(`gone${i}`, 'close', 1, true)).toBe(true); // 20 closes of connections nobody remembers
    }
    expect(a.admit('live', 'before', 1, true)).toBe(true); // the one-slot table is still free
  });

  it('a first-seen close needs no room (a full table of live streams does not refuse it), but still passes the budget', () => {
    const t = 0;
    const a = createRowAdmission(() => t, 1);
    a.admit('w', 'before', 1, true);
    expect(a.admit('late', 'close', 1, true)).toBe(true);
    expect(a.admit('later', 'close', FRAME_BUDGET.maxBytes + 1, true)).toBe(false); // over the byte budget
  });

  it('a first-seen completion (an amendment whose entry was forgotten) is recorded as FINISHED: the next start evicts it', () => {
    const a = createRowAdmission(() => 0, 1);
    expect(a.admit('late', 'complete', 1)).toBe(true);
    expect(a.admit('next', 'before', 1)).toBe(true); // it made room: not held in flight
    const b = createRowAdmission(() => 0, 1);
    b.admit('x', 'error', 1);
    expect(b.admit('y', 'before', 1)).toBe(true);
    const c = createRowAdmission(() => 0, 1);
    c.admit('x', 'abort', 1);
    expect(c.admit('y', 'before', 1)).toBe(true);
    const d = createRowAdmission(() => 0, 1);
    d.admit('x', 'timing', 1); // a first-seen non-ending row stays in flight
    expect(d.admit('y', 'before', 1)).toBe(false);
  });

  it('a connection silent for longer than STREAM_TTL_MS (an SSE that failed for good) can be forgotten; activity keeps it alive', () => {
    let t = 0;
    const a = createRowAdmission(() => t, 2);
    a.admit('dead', 'before', 1, true);
    a.admit('chatty', 'before', 1, true);
    t += STREAM_TTL_MS;
    a.admit('chatty', 'message', 1);
    expect(a.admit('n1', 'before', 1, true)).toBe(false);
    t += 1;
    expect(a.admit('n2', 'before', 1, true)).toBe(true);
    expect(a.admit('chatty', 'message', 1)).toBe(true);
  });
});

describe('startFrameCapture (the real network providers, a fake sink)', () => {
  const makeFetch = (status = 200) =>
    vi.fn(async () => ({
      status,
      ok: true,
      url: 'https://api.test/x',
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      clone() {
        return this;
      },
      async text() {
        return '{"a":1}';
      },
      body: null,
    }));

  const config = (over: Partial<Parameters<typeof startFrameCapture>[0]> = {}) => ({
    transport: 'android' as const,
    captureWebSocket: true,
    captureBodies: true,
    maxBodyBytes: 20480,
    bodyWithoutType: false,
    sanitize: true,
    captureResourceTiming: false,
    ...over,
  });

  it('turns a fetch in this frame into `frame` messages on the sink: the frame id, per-frame seq, no nonce, the network schema', async () => {
    const rows: string[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config(), undefined, {
      global: sinkGlobal(rows),
      frameId: '9f3c1a0b7d2e44a1',
      timeOrigin: 1_700_000_000_000,
    });
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x?token=secret');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    expect(capture.frameId).toBe('9f3c1a0b7d2e44a1');
    expect(rows.length).toBeGreaterThanOrEqual(2); // before + complete
    const parsed = rows.map(
      (r) => JSON.parse(r) as Record<string, unknown> & { p: { data: Record<string, unknown> } },
    );
    parsed.forEach((m, i) => {
      expect(m).toMatchObject({
        b: 2,
        k: 'frame',
        f: '9f3c1a0b7d2e44a1',
        t: 'network',
        s: i,
        o: 1_700_000_000_000,
        mono: 12.5,
        red: true,
      });
      expect('n' in m).toBe(false);
      expect(typeof m.ts).toBe('number');
    });
    const stages = parsed.map((m) => m.p.data.type);
    expect(stages).toContain('before');
    expect(stages).toContain('complete');
    // the default sanitizer ran: the secret query value is not on the wire
    expect(rows.join('')).not.toContain('secret');
  });

  it('mints a real frame id when none is injected', () => {
    g.fetch = makeFetch();
    const capture = startFrameCapture(config(), undefined, { global: sinkGlobal([]) });
    expect(capture.frameId).toMatch(FRAME_ID_PATTERN);
    capture.stop();
  });

  it('redaction provenance follows the sanitizer: `red` is false when the sanitizer is off', async () => {
    const rows: string[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config({ sanitize: false }), undefined, {
      global: sinkGlobal(rows),
    });
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    expect(JSON.parse(rows[0] as string).red).toBe(false);
  });

  it('rows survive a sink that attaches after launch (the ring), in order', async () => {
    const rows: string[] = [];
    const global: Record<string, unknown> = { performance: { now: () => 1, timeOrigin: 1 } };
    g.fetch = makeFetch();
    const capture = startFrameCapture(config(), undefined, { global });
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await new Promise((r) => setTimeout(r, 0));
    expect(rows).toEqual([]);
    Object.assign(global, sinkGlobal(rows));
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/y');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    const seqs = rows.map((r) => JSON.parse(r).s as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(seqs[0]).toBe(0);
    expect(rows.length).toBeGreaterThanOrEqual(4);
  });

  it('a stopped capture records nothing more', async () => {
    const rows: string[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config(), undefined, { global: sinkGlobal(rows) });
    capture.stop();
    capture.stop();
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await new Promise((r) => setTimeout(r, 0));
    expect(rows).toEqual([]);
  });

  it('a sink that throws never reaches the page request; it is reported', async () => {
    const errors: unknown[] = [];
    g.fetch = makeFetch();
    const global = {
      BugseeFrame: {
        postMessage() {
          throw new Error('native refused');
        },
      },
      performance: { now: () => 1, timeOrigin: 1 },
    };
    const capture = startFrameCapture(config(), (e) => errors.push(e), { global });
    const response = await (g.fetch as (u: string) => Promise<{ status: number }>)(
      'https://api.test/x',
    );
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    expect(response.status).toBe(200);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('with the sink attached only after a delay, silence is never an error', async () => {
    const errors: unknown[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config(), (e) => errors.push(e), {
      global: { performance: { now: () => 1, timeOrigin: 1 } },
    });
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    expect(errors).toEqual([]);
  });

  it('a flood of requests is admitted request-atomically: refused requests post nothing, admitted ones post every stage', async () => {
    const rows: string[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config(), undefined, {
      global: sinkGlobal(rows),
      now: () => 0, // the bucket never refills
    });
    const total = FRAME_BUDGET.burst + 50;
    for (let i = 0; i < total; i++) {
      await (g.fetch as (u: string) => Promise<unknown>)(`https://api.test/${i}`);
    }
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    const byId = new Map<string, string[]>();
    for (const raw of rows) {
      const m = JSON.parse(raw) as { p: { data: { id: string; type: string } } };
      byId.set(m.p.data.id, [...(byId.get(m.p.data.id) ?? []), m.p.data.type]);
    }
    expect(byId.size).toBe(FRAME_BUDGET.burst); // the first `burst` requests were admitted, the rest refused whole
    for (const stages of byId.values()) {
      expect(stages).toContain('before');
      expect(stages).toContain('complete'); // an admitted request is never left looking stuck
    }
  });

  it('a first stage over the ceiling refuses the request whole, at no cost to the budget; admitted requests are not evicted by a flood of refusals', () => {
    const a = createRowAdmission(() => 0);
    a.refuse('big');
    expect(a.admit('big', 'complete', 10)).toBe(false);
    expect(a.admit('ok', 'before', FRAME_BUDGET.maxBytes - 1)).toBe(true); // the refusal spent nothing
    for (let i = 0; i < FRAME_BUDGET.maxVerdicts + 10; i++) {
      a.refuse(`r${i}`);
    }
    expect(a.admit('ok', 'complete', 1)).toBe(true); // still admitted, never judged as new
    a.refuse('ok'); // an admitted request is never turned into a refused one
    expect(a.admit('ok', 'timing', 1)).toBe(true);
  });

  it('drops a row above its size ceiling (and the whole request), reporting once', async () => {
    const rows: string[] = [];
    const errors: unknown[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config({ maxBodyBytes: 0 }), (e) => errors.push(e), {
      global: sinkGlobal(rows),
    });
    const huge = `https://api.test/${'a'.repeat(1_100_000)}`;
    await (g.fetch as (u: string) => Promise<unknown>)(huge);
    await (g.fetch as (u: string) => Promise<unknown>)(huge);
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('oversized requests never spend the lifetime byte budget: a normal request still posts after many', async () => {
    const rows: string[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config({ maxBodyBytes: 0 }), undefined, {
      global: sinkGlobal(rows),
      now: () => 0,
      // two ceilings of budget, so three refused rows would exhaust it were they charged (24 rows against the real 32 MiB took 22 s
      // on the CI runner)
      budgetBytes: frameRowCeiling(0) * 2,
    });
    const huge = `https://api.test/${'a'.repeat(frameRowCeiling(0) + 100)}`;
    for (let i = 0; i < 3; i++) {
      await (g.fetch as (u: string) => Promise<unknown>)(huge);
    }
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/small');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    expect(rows.some((r) => r.includes('api.test/small'))).toBe(true);
  });

  it('the ceiling bounds the whole message, not just the payload', async () => {
    const rows: string[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config({ maxBodyBytes: 0 }), undefined, {
      global: sinkGlobal(rows),
    });
    const first = async (n: number): Promise<string | undefined> => {
      rows.length = 0;
      await (g.fetch as (u: string) => Promise<unknown>)(`https://api.test/${'a'.repeat(n)}`);
      await new Promise((r) => setTimeout(r, 0));
      return rows.find((r) => r.includes('"before"'));
    };
    const overhead = ((await first(0)) as string).length; // the message length at url length 0 (the url is in this row)
    const ceiling = frameRowCeiling(0);
    // exactly at the ceiling: sent; one character more: refused, although its PAYLOAD is well under the ceiling
    expect(((await first(ceiling - overhead)) as string).length).toBe(ceiling);
    expect(await first(ceiling - overhead + 1)).toBeUndefined();
    capture.stop();
  });

  it('an oversize row spends nothing: a normal request still posts after several that would exhaust the budget', async () => {
    const rows: string[] = [];
    g.fetch = makeFetch();
    const ceiling = frameRowCeiling(1);
    const capture = startFrameCapture(config({ maxBodyBytes: 1 }), undefined, {
      global: sinkGlobal(rows),
      now: () => 0,
      budgetBytes: ceiling * 2, // three oversize rows would spend more than this, were they charged
    });
    const huge = `https://api.test/${'a'.repeat(ceiling + 100)}`;
    for (let i = 0; i < 3; i++) {
      await (g.fetch as (u: string) => Promise<unknown>)(huge);
    }
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/small');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    expect(rows.some((r) => r.includes('api.test/small'))).toBe(true);
  });

  it('every emitted `ts` and `o` is finite and inside the JS date range, even when the page makes the clock hostile', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    for (const hostileOrigin of [1e20, Number.NaN, Number.POSITIVE_INFINITY, -1e20]) {
      const rows: string[] = [];
      g.fetch = makeFetch();
      const global = {
        ...sinkGlobal(rows),
        performance: { now: () => 12.5, timeOrigin: hostileOrigin },
      };
      const capture = startFrameCapture(config(), undefined, { global });
      await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
      await new Promise((r) => setTimeout(r, 0));
      capture.stop();
      expect(rows.length).toBeGreaterThan(0);
      for (const raw of rows) {
        const m = JSON.parse(raw) as { ts: number; o: number };
        expect(Number.isFinite(m.ts) && Math.abs(m.ts) <= MAX_DATE_MS).toBe(true);
        expect(Number.isFinite(m.o) && Math.abs(m.o) <= MAX_DATE_MS).toBe(true);
        expect(m.o).toBe(1_700_000_000_000 - 12.5); // wall clock at launch minus the page age: the SAME base as `mono`
      }
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('a real origin and a real timestamp pass through untouched', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const rows: string[] = [];
    g.fetch = makeFetch();
    const capture = startFrameCapture(config(), undefined, {
      global: sinkGlobal(rows),
      timeOrigin: 1_700_000_000_000,
    });
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    const m = JSON.parse(rows[0] as string) as { o: number; ts: number };
    expect(m.o).toBe(1_700_000_000_000);
    expect(m.ts).toBe(1_700_000_000_000);
  });

  it('an oversize COMPLETION is re-sent without its body (the top frame marker), so an admitted request is never left stuck', async () => {
    const rows: string[] = [];
    const big = 'x'.repeat(20000);
    g.fetch = vi.fn(async () => ({
      status: 200,
      ok: true,
      url: 'https://api.test/x',
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      clone() {
        return this;
      },
      get body() {
        return new Response(JSON.stringify({ big })).body;
      },
    }));
    const ceiling = frameRowCeiling(20480);
    const capture = startFrameCapture(config(), undefined, { global: sinkGlobal(rows) });
    const run = async (n: number): Promise<void> => {
      rows.length = 0;
      await (g.fetch as (u: string) => Promise<unknown>)(`https://api.test/${'a'.repeat(n)}`);
      await new Promise((r) => setTimeout(r, 0));
    };
    await run(0);
    const before0 = rows.find((r) => r.includes('"before"')) as string;
    const complete0 = rows.filter((r) => r.includes('"complete"')).at(-1) as string; // the body amendment is the LAST complete
    expect(complete0).toContain(big.slice(0, 50)); // the body is normally captured
    const extra = complete0.length - before0.length; // what the completion adds on top of the start row
    expect(extra).toBeGreaterThan(19000);
    // a url that keeps the START row under the ceiling but pushes the completion (with body) over it
    await run(ceiling - before0.length - 500);
    const stages = rows.map((r) => JSON.parse(r).p.data.type as string);
    expect(stages).toContain('before');
    expect(stages).toContain('complete');
    const complete = JSON.parse(rows.filter((r) => r.includes('"complete"')).at(-1) as string);
    expect(complete.p.data.custom.body).toBeNull();
    expect(complete.p.data.custom.no_body_reason).toBe('size_too_large');
    for (const r of rows) {
      expect(r.length).toBeLessThanOrEqual(ceiling);
    }
    capture.stop();
  });
});

describe('startFrameCapture: a completion over the ceiling because of its headers is REDUCED, not dropped', () => {
  it('the request still completes: status and size-too-large marker, no headers', async () => {
    const rows: string[] = [];
    (globalThis as { fetch?: unknown }).fetch = vi.fn(async () => ({
      status: 204,
      ok: true,
      url: 'u',
      statusText: 'No Content',
      headers: new Headers({ 'content-type': 'text/plain', 'x-big': 'h'.repeat(5000) }),
      clone() {
        return this;
      },
      body: null,
    }));
    const capture = startFrameCapture(
      {
        transport: 'android',
        captureWebSocket: true,
        captureBodies: false,
        maxBodyBytes: 0,
        bodyWithoutType: false,
        sanitize: true,
        captureResourceTiming: false,
      },
      undefined,
      { global: sinkGlobal(rows) },
    );
    const ceiling = frameRowCeiling(0);
    const run = async (n: number): Promise<void> => {
      rows.length = 0;
      await (globalThis.fetch as (u: string) => Promise<unknown>)(
        `https://api.test/${'a'.repeat(n)}`,
      );
      await new Promise((r) => setTimeout(r, 0));
    };
    await run(0);
    const before0 = (rows.find((r) => r.includes('"before"')) as string).length;
    await run(ceiling - before0 - 1000); // the start row fits; the completion with ~5 KB of headers does not
    capture.stop();
    const complete = rows.filter((r) => r.includes('"complete"')).map((r) => JSON.parse(r));
    expect(rows.some((r) => r.includes('"before"'))).toBe(true);
    expect(complete).toHaveLength(1);
    expect(complete[0].p.data.status).toBe(204);
    expect(complete[0].p.data.custom.headers).toBeUndefined();
    expect(complete[0].p.data.custom.no_body_reason).toBe('size_too_large');
    for (const r of rows) {
      expect(r.length).toBeLessThanOrEqual(ceiling);
    }
  });
});

describe('reducedRow', () => {
  it('keeps the scalar fields and the timings, drops headers, body and error, and marks the body size_too_large', () => {
    const out = reducedRow(
      JSON.stringify({
        timestamp: 5,
        data: {
          id: 'a',
          type: 'complete',
          url: 'https://x/y',
          status: 200,
          statusText: 'OK',
          custom: {
            headers: { h: 'x'.repeat(10) },
            body: 'b',
            error: 'e',
            timings: { duration: 7 },
          },
        },
      }),
    );
    expect(JSON.parse(out as string)).toEqual({
      timestamp: 5,
      data: {
        id: 'a',
        type: 'complete',
        url: 'https://x/y',
        status: 200,
        statusText: 'OK',
        custom: { timings: { duration: 7 }, body: null, no_body_reason: 'size_too_large' },
      },
    });
  });

  it('works without timings, and is undefined for something that is not an entry', () => {
    expect(
      JSON.parse(reducedRow('{"timestamp":1,"data":{"id":"a"}}') as string).data.custom,
    ).toEqual({
      body: null,
      no_body_reason: 'size_too_large',
    });
    expect(reducedRow('{"timestamp":1}')).toBeUndefined();
    expect(reducedRow('{"timestamp":1,"data":null}')).toBeUndefined();
    expect(reducedRow('{"timestamp":1,"data":3}')).toBeUndefined();
    expect(reducedRow('nope')).toBeUndefined();
  });
});

describe('withoutBody', () => {
  it('replaces a string body with the over-cap marker and leaves everything else', () => {
    const out = withoutBody(
      JSON.stringify({
        timestamp: 5,
        data: { id: 'a', custom: { body: 'xx', headers: { h: '1' } } },
      }),
    );
    expect(JSON.parse(out as string)).toEqual({
      timestamp: 5,
      data: {
        id: 'a',
        custom: { body: null, headers: { h: '1' }, no_body_reason: 'size_too_large' },
      },
    });
  });

  it('is undefined when there is no body to strip, or the payload is not an entry', () => {
    expect(withoutBody('{"timestamp":1,"data":{"id":"a"}}')).toBeUndefined();
    expect(withoutBody('{"timestamp":1,"data":{"custom":{"body":null}}}')).toBeUndefined();
    expect(withoutBody('{"timestamp":1,"data":{"custom":null}}')).toBeUndefined();
    expect(withoutBody('not json')).toBeUndefined();
  });
});

describe('startFrameCapture: an entry timestamp the page made unusable', () => {
  it('is replaced by the wall clock in `ts` (the row is still sent)', async () => {
    const rows: string[] = [];
    (globalThis as { fetch?: unknown }).fetch = vi.fn(async () => ({
      status: 200,
      ok: true,
      url: 'u',
      statusText: 'OK',
      headers: new Headers(),
      clone() {
        return this;
      },
      body: null,
    }));
    const capture = startFrameCapture(
      {
        transport: 'android',
        captureWebSocket: true,
        captureBodies: false,
        maxBodyBytes: 0,
        bodyWithoutType: false,
        sanitize: true,
        captureResourceTiming: false,
      },
      undefined,
      { global: sinkGlobal(rows), timeOrigin: 1_700_000_000_000 },
    );
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (calls++ === 0 ? 1e20 : 1_700_000_000_000));
    await (globalThis.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await new Promise((r) => setTimeout(r, 0));
    capture.stop();
    const first = JSON.parse(rows[0] as string) as { ts: number; p: { timestamp: number } };
    expect(first.p.timestamp).toBe(1e20); // the entry itself is untouched
    expect(first.ts).toBe(1_700_000_000_000); // the envelope never carries what native drops
  });
});

describe('clampToDateRange', () => {
  it('keeps a usable date and replaces anything Date would refuse', () => {
    expect(clampToDateRange(5, 9)).toBe(5);
    expect(clampToDateRange(-8.64e15, 9)).toBe(-8.64e15);
    expect(clampToDateRange(8.64e15, 9)).toBe(8.64e15);
    for (const bad of [8.64e15 + 2, -8.64e15 - 2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(clampToDateRange(bad, 9)).toBe(9);
    }
  });
});

describe('startFrameCapture: a real WebSocket wrapper classifies connections as streams', () => {
  it('sequential connections each release their slot at close, so a tiny table never refuses the next one', async () => {
    const rows: string[] = [];
    const listeners: Array<Record<string, Array<(e?: unknown) => void>>> = [];
    class FakeWs {
      constructor(_url: string) {
        listeners.push({});
      }
      addEventListener(type: string, cb: (e?: unknown) => void): void {
        const l = listeners[listeners.length - 1] as Record<string, Array<(e?: unknown) => void>>;
        l[type] = [...(l[type] ?? []), cb];
      }
      send(): void {}
    }
    const g2 = globalThis as unknown as { WebSocket?: unknown; __BUGSEE__?: unknown };
    const realWs = g2.WebSocket;
    g2.WebSocket = FakeWs;
    try {
      const capture = startFrameCapture(
        {
          transport: 'android',
          captureWebSocket: true,
          captureBodies: false,
          maxBodyBytes: 0,
          bodyWithoutType: false,
          sanitize: true,
          captureResourceTiming: false,
        },
        undefined,
        { global: sinkGlobal(rows), tableCapacity: 2 },
      );
      const Ws = g2.WebSocket as new (u: string) => unknown;
      for (let i = 0; i < 4; i++) {
        new Ws(`ws://x/${i}`);
        for (const cb of listeners[i]?.close ?? []) cb({ code: 1000 });
      }
      capture.stop();
      const befores = rows.filter((r) => r.includes('"before"'));
      expect(befores).toHaveLength(4); // every connection was admitted: the stream table is released at each close
      expect(rows.filter((r) => r.includes('"close"'))).toHaveLength(4);
    } finally {
      g2.WebSocket = realWs;
      delete g2.__BUGSEE__;
    }
  });
});

describe('createRowAdmission: resource pairs are the lowest priority', () => {
  it('admits a pair only while the shared bucket keeps its reserve (100 tokens) and half of the bytes are free', () => {
    const t = 0;
    const a = createRowAdmission(() => t, undefined, 1000);
    // the bucket starts at 200 tokens, the reserve is 100: exactly 100 pairs, then the rest is for other rows
    let admitted = 0;
    for (let i = 0; i < 150; i++) if (a.admitResource(1)) admitted++;
    expect(admitted).toBe(100);
    // the reserve is still there for ordinary requests
    for (let i = 0; i < 100; i++) expect(a.admit(`n${i}`, 'before', 1)).toBe(true);
  });

  it('never spends the bytes reserve (half of the budget) and a refusal spends nothing', () => {
    const t = 0;
    const a = createRowAdmission(() => t, undefined, 1000);
    expect(a.admitResource(400)).toBe(true);
    expect(a.admitResource(101)).toBe(false); // 400 + 101 + 500 reserve > 1000
    expect(a.admitResource(100)).toBe(true); // 500 + 500 = 1000: exactly the reserve left
    expect(a.admit('other', 'before', 500)).toBe(true); // ordinary rows still get the reserved half
  });
});

describe('startFrameCapture: sub-resource rows (#831 R5)', () => {
  type Entry = Record<string, unknown>;
  const fakeEnv = () => {
    const cbs: Array<(l: { getEntries(): Entry[] }) => void> = [];
    let perfNow = 5000;
    class FakePO {
      static supportedEntryTypes = ['resource'];
      constructor(cb: (l: { getEntries(): Entry[] }) => void) {
        cbs.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
    }
    return {
      cbs,
      tick: (ms: number) => {
        perfNow += ms;
      },
      deliver: (...entries: Entry[]) => {
        for (const cb of cbs) cb({ getEntries: () => entries });
      },
      env: {
        PerformanceObserver: FakePO as never,
        performance: { now: () => perfNow, timeOrigin: 1_700_000_000_000 },
        timeOrigin: 1_700_000_000_000,
        now: () => 1_700_000_005_000,
        setTimer: () => 0,
        clearTimer: () => undefined,
      },
    };
  };
  const base = {
    transport: 'android' as const,
    captureWebSocket: true,
    captureBodies: true,
    maxBodyBytes: 20480,
    bodyWithoutType: false,
    sanitize: true,
    captureResourceTiming: true,
  };
  const entry = (i: number, over: Entry = {}): Entry => ({
    name: `https://cdn.test/a${i}.js`,
    initiatorType: 'script',
    startTime: 4000 + i,
    duration: 50,
    responseEnd: 4050 + i,
    responseStatus: 200,
    ...over,
  });
  let monoTick = 100;
  const start = (cfg = base) => {
    const rows: string[] = [];
    const f = fakeEnv();
    const capture = startFrameCapture(cfg, undefined, {
      // a clock that moves on every read, so a `mono` read twice would differ
      global: {
        ...sinkGlobal(rows),
        performance: { now: () => (monoTick += 1), timeOrigin: 1_700_000_000_000 },
      },
      frameId: '9f3c1a0b7d2e44a1',
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: f.env as never,
    });
    const parsed = () =>
      rows.map(
        (r) =>
          JSON.parse(r) as {
            s: number;
            ts: number;
            mono: number;
            o: number;
            f: string;
            p: { data: Record<string, unknown> } | string;
          },
      );
    return { rows, f, capture, parsed };
  };
  const data = (m: { p: unknown }) =>
    (typeof m.p === 'string' ? JSON.parse(m.p) : m.p) as {
      timestamp: number;
      data: Record<string, unknown>;
    };

  it('is OFF unless captureResourceTiming is true: no observer, no rows', () => {
    const rows: string[] = [];
    const f = fakeEnv();
    startFrameCapture({ ...base, captureResourceTiming: false }, undefined, {
      global: sinkGlobal(rows),
      resourceTimingEnv: f.env as never,
    });
    expect(f.cbs).toHaveLength(0);
  });

  it('sends each resource as a before then its complete, back to back: same o, id, mono; finish on the before; s in send order', () => {
    const t = start();
    t.f.deliver(entry(1), entry(2), entry(3));
    const msgs = t.parsed();
    expect(msgs).toHaveLength(6);
    msgs.forEach((m, i) => {
      expect(m.s).toBe(i); // strictly increasing in SEND order
      expect(m.f).toBe('9f3c1a0b7d2e44a1');
      expect(m.o).toBe(1_700_000_000_000);
    });
    for (let i = 0; i < 6; i += 2) {
      const b = data(msgs[i] as never);
      const c = data(msgs[i + 1] as never);
      expect(b.data.type).toBe('before');
      expect(c.data.type).toBe('complete');
      expect(b.data.mechanism).toBe('resource');
      expect(c.data.id).toBe(b.data.id);
      expect(msgs[i]?.mono).toBe(msgs[i + 1]?.mono); // read once for the pair
      expect(b.data.initiator).toBe('script');
      expect(c.data.initiator).toBe('script');
      expect(msgs[i]?.ts).toBe(1_700_000_000_000 + 4000 + (3 - i / 2)); // the before is stamped at the entry's start (newest first)
      expect(b.data.finish).toBe(msgs[i + 1]?.ts);
      expect(c.data).not.toHaveProperty('finish');
      expect(msgs[i + 1]?.ts).toBeGreaterThanOrEqual(msgs[i]?.ts as number);
    }
    // back-dated ts (the entries' own times, before `now`) never reorders `s`
    expect(Math.max(...msgs.map((m) => m.ts))).toBeLessThan(1_700_000_005_000);
    // the first (buffered) batch is sent newest-finish first, so the back-dated `ts` DEcreases while `s` still increases
    const starts = msgs.filter((_, i) => i % 2 === 0).map((m) => m.ts);
    expect(starts).toEqual([...starts].sort((x, y) => y - x));
    t.capture.stop();
  });

  it('a pair is atomic: refused as a unit when the budget has no room, never a lone before or complete', () => {
    const rows: string[] = [];
    const f = fakeEnv();
    const capture = startFrameCapture(base, undefined, {
      global: sinkGlobal(rows),
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: f.env as never,
      budgetBytes: 6000, // the byte reserve (half) leaves room for only a few pairs
    });
    f.deliver(...Array.from({ length: 20 }, (_, i) => entry(i)));
    expect(rows.length % 2).toBe(0);
    const types = rows.map((r) => data(JSON.parse(r) as { p: unknown }).data.type);
    expect(types).toEqual(types.map((_, i) => (i % 2 === 0 ? 'before' : 'complete')));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(40); // the byte reserve refused the rest, whole pairs only
    capture.stop();
  });

  it('never interleaves two pairs of one frame: a before is always followed by its own complete', () => {
    const t = start();
    t.f.deliver(entry(1));
    t.f.deliver(entry(2));
    const ids = t.parsed().map((m) => data(m as never).data);
    for (let i = 0; i < ids.length; i += 2) {
      expect(ids[i]?.type).toBe('before');
      expect(ids[i + 1]?.type).toBe('complete');
      expect(ids[i + 1]?.id).toBe(ids[i]?.id);
    }
  });

  it('a fetch row and resource rows share the frame sequence `s` without gaps', async () => {
    const rows: string[] = [];
    const f = fakeEnv();
    g.fetch = async () =>
      new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    const capture = startFrameCapture(base, undefined, {
      global: sinkGlobal(rows),
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: f.env as never,
    });
    f.deliver(entry(1));
    await (g.fetch as (u: string) => Promise<unknown>)('https://api.test/x');
    await new Promise((r) => setTimeout(r, 0));
    f.deliver(entry(2));
    capture.stop();
    const seqs = rows.map((r) => (JSON.parse(r) as { s: number }).s);
    expect(seqs).toEqual(seqs.map((_, i) => i));
    expect(rows.length).toBeGreaterThanOrEqual(6);
  });

  it('truncates a long initiator to 64 characters on both rows', () => {
    const t = start();
    t.f.deliver(entry(1, { initiatorType: 'x'.repeat(100) }));
    const [b, c] = t.parsed().map((m) => data(m as never).data);
    expect(String(b?.initiator)).toHaveLength(64);
    expect(String(c?.initiator)).toHaveLength(64);
    t.capture.stop();
  });

  it('caps the first burst of a frame document at 100 resources (200 rows)', () => {
    const t = start();
    t.f.deliver(...Array.from({ length: 150 }, (_, i) => entry(i)));
    expect(t.rows).toHaveLength(200); // the burst of 100 resources
    t.capture.stop();
  });

  it('drops a pair whose row exceeds the message ceiling (never a lone before)', () => {
    const t = start();
    t.f.deliver(entry(1, { name: `https://cdn.test/${'a'.repeat(1_200_000)}.js` }), entry(2));
    const ids = t.parsed().map((m) => String(data(m as never).data.url));
    expect(ids.some((u) => u.length > 1_000_000)).toBe(false);
    expect(t.rows).toHaveLength(2); // only the small pair
    t.capture.stop();
  });

  it('stops at 1,000 rows (500 pairs) for the frame document, whatever the refill', () => {
    const t = start();
    for (let round = 0; round < 8; round++) {
      t.f.deliver(...Array.from({ length: 100 }, (_, i) => entry(round * 100 + i)));
      t.f.tick(10_000);
      monoTick += 10_000; // the frame budget refills on its own clock
    }
    expect(t.rows).toHaveLength(1000);
    t.capture.stop();
  });

  it('refills at 10 resources per second: a drained burst admits exactly 10 more after one second', () => {
    const t = start();
    t.f.deliver(...Array.from({ length: 100 }, (_, i) => entry(i)));
    expect(t.rows).toHaveLength(200);
    t.f.deliver(...Array.from({ length: 20 }, (_, i) => entry(200 + i)));
    expect(t.rows).toHaveLength(200); // no time has passed: nothing admitted
    t.f.tick(1000);
    monoTick += 1000;
    t.f.deliver(...Array.from({ length: 20 }, (_, i) => entry(300 + i)));
    expect(t.rows).toHaveLength(220); // 10 more pairs
    t.capture.stop();
  });

  it('drops a pair whose BEFORE time the frame would have to clamp (an entry start far outside the date range), never sending finish before ts', () => {
    const t = start();
    t.f.deliver(entry(1, { startTime: -9e15, duration: 9e15 + 50, responseEnd: 4050 }));
    expect(t.rows).toEqual([]);
    t.capture.stop();
  });

  it('stamps rows on the frame own origin `o` (the envelope value), not on the source reading of performance', () => {
    const rows: string[] = [];
    const f = fakeEnv();
    const capture = startFrameCapture(base, undefined, {
      global: sinkGlobal(rows),
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: { ...f.env, timeOrigin: 5 } as never,
    });
    f.deliver(entry(1));
    const first = JSON.parse(rows[0] as string) as { ts: number; o: number };
    expect(first.o).toBe(1_700_000_000_000);
    expect(first.ts).toBe(1_700_000_000_000 + 4001);
    capture.stop();
  });

  it('a pair is not sent (nor parked in the pre-attach ring) until the native sink exists; later pairs are sent whole', () => {
    const rows: string[] = [];
    const g: Record<string, unknown> = {
      performance: { now: () => 12.5, timeOrigin: 1_700_000_000_000 },
    };
    const f = fakeEnv();
    const capture = startFrameCapture(base, undefined, {
      global: g,
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: f.env as never,
    });
    f.deliver(entry(1)); // no BugseeFrame yet: dropped, never buffered
    g.BugseeFrame = { postMessage: (raw: string) => rows.push(raw) };
    expect(rows).toEqual([]); // nothing was parked to be flushed on attach
    f.deliver(entry(2));
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0] as string).s).toBe(0); // the dropped pair took no sequence number
    capture.stop();
  });

  it('drops a pair whose COMPLETE time the frame would have to clamp (responseEnd far outside the date range)', () => {
    const t = start();
    t.f.deliver(entry(1, { startTime: 4000, duration: 9e15, responseEnd: 9e15 }));
    expect(t.rows).toEqual([]);
    t.capture.stop();
  });

  it('reports the first over-ceiling pair once through onError', () => {
    const seen: unknown[] = [];
    const rows: string[] = [];
    const f = fakeEnv();
    const capture = startFrameCapture(base, (e) => seen.push(e), {
      global: sinkGlobal(rows),
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: f.env as never,
    });
    const big = (i: number) =>
      entry(i, { name: `https://cdn.test/${'a'.repeat(1_200_000)}${i}.js` });
    f.deliver(big(1), big(2));
    expect(seen).toHaveLength(1);
    capture.stop();
  });

  it('stop() sends the entries still waiting out the failed-load hold, and so does pagehide (the handler is removed at stop)', () => {
    const listeners: Array<() => void> = [];
    const rows: string[] = [];
    const f = fakeEnv();
    const g = {
      ...sinkGlobal(rows),
      addEventListener: (type: string, h: () => void) => {
        if (type === 'pagehide') listeners.push(h);
      },
      removeEventListener: (type: string, h: () => void) => {
        if (type === 'pagehide') listeners.splice(listeners.indexOf(h), 1);
      },
    };
    const capture = startFrameCapture(base, undefined, {
      global: g,
      timeOrigin: 1_700_000_000_000,
      resourceTimingEnv: f.env as never,
    });
    expect(listeners).toHaveLength(1);
    // a failed load is held (the timer never fires in this fake): pagehide writes it
    f.deliver(entry(1, { responseStatus: 404 }));
    expect(rows).toHaveLength(0);
    listeners[0]?.();
    expect(rows).toHaveLength(2);
    // and stop() writes whatever is held then
    f.deliver(entry(2, { responseStatus: 0 }));
    expect(rows).toHaveLength(2);
    capture.stop();
    expect(rows).toHaveLength(4);
    expect(listeners).toHaveLength(0);
  });

  it('stop(): later entries are not sent', () => {
    const t = start();
    t.capture.stop();
    const before = t.rows.length;
    t.f.deliver(entry(9));
    expect(t.rows.length).toBe(before);
  });
});
