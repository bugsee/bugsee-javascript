import { describe, expect, it, vi } from 'vitest';
import { createPendingRing, RING_INPUT_MAX_AGE_MS, RING_MAX_AGE_MS } from './pending-ring';
import { encode, entryMessage } from './protocol';

const hello = '{"b":2,"k":"hello","sdk":"x"}';
const bye = '{"b":2,"k":"bye"}';
const entry = (n: number): string => `{"b":2,"k":"entry","s":${n}}`;

describe('createPendingRing', () => {
  it('returns held rows oldest first and then nothing', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 0);
    expect(ring.size).toBe(2);
    expect(ring.take(0)).toEqual({ rows: [entry(1), entry(2)], dropped: 0 });
    expect(ring.size).toBe(0);
    expect(ring.take(0)).toBeUndefined();
  });

  it('keeps a row exactly at the age limit and drops one a millisecond older, counting the drops', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 1);
    expect(ring.take(RING_MAX_AGE_MS + 1)).toEqual({ rows: [entry(2)], dropped: 1 });
    ring.push(s1, entry(3), 0);
    expect(ring.take(RING_MAX_AGE_MS)).toEqual({ rows: [entry(3)], dropped: 0 });
  });

  it('never ages out hello or bye', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, entry(1), 0);
    ring.push(s1, bye, 0);
    expect(ring.take(60_000)).toEqual({ rows: [hello, bye], dropped: 1 });
  });

  it('reports the drops when every row was stale', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    expect(ring.take(60_000)).toEqual({ rows: [], dropped: 1 });
    expect(ring.take(60_000)).toBeUndefined();
  });

  it('is bounded: evicts the oldest non-hello row, keeping hello', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 0);
    ring.push(s1, entry(3), 0);
    expect(ring.size).toBe(3);
    expect(ring.take(0)?.rows).toEqual([hello, entry(2), entry(3)]);
  });

  it('evicts the oldest row when nothing but hellos is held', () => {
    const ring = createPendingRing(1);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, `${hello.slice(0, -1)},"n":1}`, 0);
    expect(ring.size).toBe(1);
    expect(ring.take(0)?.rows).toEqual([`${hello.slice(0, -1)},"n":1}`]);
  });

  it('endSession drops the current session rows except hello and bye', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, entry(1), 0);
    ring.push(s1, bye, 0);
    ring.endSession(s1);
    expect(ring.take(0)?.rows).toEqual([hello, bye]);
  });

  it('endSession leaves an earlier session alone', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, entry(2), 0);
    ring.endSession(s2);
    expect(ring.take(0)?.rows).toEqual([entry(1)]);
  });

  it('a take never mixes sessions: leftovers first, then the new session starting with its hello', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, bye, 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, hello, 0);
    ring.push(s2, entry(1), 0);
    expect(ring.take(0)).toEqual({ rows: [hello, bye], dropped: 0 });
    expect(ring.take(0)).toEqual({ rows: [hello, entry(1)], dropped: 0 });
  });

  it('moves on to the next session when a whole session was stale', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, entry(2), 59_000);
    expect(ring.take(60_000)).toEqual({ rows: [entry(2)], dropped: 1 });
  });

  it('treats a non-JSON or foreign string as an ordinary row', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, 'a', 0);
    expect(ring.take(60_000)).toEqual({ rows: [], dropped: 1 });
  });
});

describe('createPendingRing — session boundaries', () => {
  it('a one-row session is its own take', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, entry(2), 0);
    expect(ring.take(0)).toEqual({ rows: [entry(1)], dropped: 0 });
    expect(ring.take(0)).toEqual({ rows: [entry(2)], dropped: 0 });
  });
});

describe('createPendingRing — stamped rows', () => {
  it('recognises hello and bye behind a nonce member, including an escaped quote in the nonce', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, '{"n":"a\\"b","b":2,"k":"hello"}', 0);
    ring.push(s1, '{"n":"a","b":2,"k":"bye"}', 0);
    ring.push(s1, '{"n":"a","b":2,"k":"entry"}', 0);
    expect(ring.take(60_000)).toEqual({
      rows: ['{"n":"a\\"b","b":2,"k":"hello"}', '{"n":"a","b":2,"k":"bye"}'],
      dropped: 1,
    });
  });
});

describe('createPendingRing — ownership', () => {
  it('endSession(older) leaves a newer session alone, and endSession is idempotent', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const s2 = ring.beginSession('k');
    ring.push(s2, entry(2), 0);
    ring.endSession(s1);
    ring.endSession(s1);
    expect(ring.take(0)?.rows).toEqual([entry(2)]);
  });

  it('a new session of another transport key drops the earlier rows; the same key keeps them', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('android');
    ring.push(s1, hello, 0);
    ring.beginSession('android');
    expect(ring.size).toBe(1);
    ring.beginSession('probe');
    expect(ring.size).toBe(0);
  });

  it('a hello or bye nested in an entry payload does not pass for a lifecycle row', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, '{"b":2,"k":"entry","p":{"b":2,"k":"hello"}}', 0);
    ring.push(s1, '{"b":2,"k":"entry","p":"\\"b\\":2,\\"k\\":\\"bye\\""}', 0);
    expect(ring.take(60_000)).toEqual({ rows: [], dropped: 2 });
  });

  it('never ages out a blackout', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, '{"b":2,"k":"blackout","a":true}', 0);
    expect(ring.take(60_000)?.rows).toHaveLength(1);
  });

  it('a page that replaces RegExp.prototype.exec (a thrower, or one that forges a kind) cannot change how rows are classified', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(() => {
      throw new Error('hostile');
    });
    try {
      ring.push(s1, hello, 0);
      ring.push(s1, entry(1), 0);
      spy.mockImplementation(() => ['x', 'secure'] as unknown as RegExpExecArray);
      ring.push(s1, entry(2), 0); // a forged 'secure' must not coalesce away the hello or the earlier row
    } finally {
      spy.mockRestore();
    }
    expect(ring.take(60_000)).toEqual({ rows: [hello], dropped: 2 });
  });

  it('eviction takes ordinary rows first, never a hello, blackout or bye', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, '{"b":2,"k":"blackout","a":true}', 0);
    ring.push(s1, bye, 0);
    expect(ring.push(s1, entry(1), 0)).toBe(false); // the only capture row is the one pushed: it goes, nothing protected is lost
    expect(ring.take(0)?.rows).toEqual([hello, '{"b":2,"k":"blackout","a":true}', bye]);
    ring.push(s1, hello, 0);
    ring.push(s1, '{"b":2,"k":"blackout","a":true}', 0);
    ring.push(s1, entry(2), 0);
    ring.push(s1, entry(3), 0);
    expect(ring.take(0)?.rows).toEqual([hello, '{"b":2,"k":"blackout","a":true}', entry(3)]);
  });

  it('counts every dropped row, not just one', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 0);
    ring.push(s1, entry(3), 0);
    expect(ring.take(60_000)).toEqual({ rows: [], dropped: 3 });
  });
});

const report = (n: number): string => `{"b":2,"k":"report","t":"crash","s":${n}}`;
const secure = (n: number): string => `{"b":2,"k":"secure","s":${n},"p":"[]"}`;
const blackout = '{"b":2,"k":"blackout","a":true}';
const blackoutOn = blackout;
const blackoutOff = '{"b":2,"k":"blackout","a":false}';

describe('createPendingRing — kinds that must outlive a late attach', () => {
  it('never ages out a report or a secure, while a capture row of the same age is dropped', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, report(1), 0);
    ring.push(s1, secure(2), 0);
    ring.push(s1, entry(3), 0);
    expect(ring.take(60_000)).toEqual({ rows: [report(1), secure(2)], dropped: 1 });
  });

  it('recognises report and secure behind a nonce member, and not nested in an entry payload', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const stamped = `{"n":"a\\"b","b":2,"k":"report","t":"crash"}`;
    const stampedSecure = `{"n":"a\\"b","b":2,"k":"secure","s":1,"p":"[]"}`;
    ring.push(s1, stamped, 0);
    ring.push(s1, stampedSecure, 0);
    ring.push(s1, `{"n":"n","b":2,"k":"entry","p":"{\\"k\\":\\"report\\"}"}`, 0);
    expect(ring.take(60_000)?.rows).toEqual([stamped, stampedSecure]);
  });

  it('coalesces secure to the latest per session, in the position of the latest', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, secure(1), 0);
    ring.push(s1, entry(2), 0);
    ring.push(s1, secure(3), 0);
    expect(ring.size).toBe(2);
    expect(ring.take(0)?.rows).toEqual([entry(2), secure(3)]);
  });

  it('keeps each session its own latest secure', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, secure(1), 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, secure(2), 0);
    expect(ring.take(0)?.rows).toEqual([secure(1)]);
    expect(ring.take(0)?.rows).toEqual([secure(2)]);
  });

  it('a flood of secures never fills the ring: one is held', () => {
    const ring = createPendingRing(4);
    const s1 = ring.beginSession('k');
    for (let n = 0; n < 50; n += 1) {
      expect(ring.push(s1, secure(n), 0)).toBe(false);
    }
    expect(ring.size).toBe(1);
    expect(ring.take(0)?.rows).toEqual([secure(49)]);
  });

  it('eviction takes the oldest capture row before a report or a secure', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    ring.push(s1, report(2), 0);
    ring.push(s1, secure(3), 0);
    expect(ring.push(s1, entry(4), 0)).toBe(false);
    expect(ring.take(0)?.rows).toEqual([report(2), secure(3), entry(4)]);
  });

  it('a superseded (older) blackout is coalesced away before anything else protected; the newest blackout is kept; no overflow is reported', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, blackoutOn, 0);
    ring.push(s1, report(1), 0);
    expect(ring.push(s1, blackoutOff, 0)).toBe(false);
    expect(ring.take(0)?.rows).toEqual([hello, report(1), blackoutOff]);
  });

  it('a flood of blackouts keeps the hello, the report and only the newest blackout', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, report(1), 0);
    for (let n = 0; n < 40; n += 1) {
      expect(ring.push(s1, n % 2 === 0 ? blackoutOn : blackoutOff, 0)).toBe(false);
    }
    expect(ring.take(0)?.rows).toEqual([hello, report(1), blackoutOff]);
  });

  it('under overflow a held blackout is never taken before ordinary rows', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, blackoutOn, 0);
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 0);
    ring.push(s1, entry(3), 0);
    expect(ring.take(0)?.rows).toEqual([blackoutOn, entry(2), entry(3)]);
  });

  it('a report at index 0 is the victim when it is the only report and nothing but hello, secure and report remain', () => {
    const ring = createPendingRing(2);
    const s1 = ring.beginSession('k');
    ring.push(s1, report(1), 0);
    ring.push(s1, secure(2), 0);
    expect(ring.push(s1, hello, 0)).toBe(true);
    expect(ring.take(0)?.rows).toEqual([secure(2), hello]);
  });

  it('with nothing but protected rows left, the NEWEST report goes (the oldest are kept) and the overflow is reported', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, report(1), 0);
    ring.push(s1, report(2), 0);
    expect(ring.push(s1, report(3), 0)).toBe(true); // the incoming one is the newest
    expect(ring.take(0)?.rows).toEqual([hello, report(1), report(2)]);
  });

  it('with no capture row, no superseded blackout and no report left, a bye goes before a hello, a secure or the newest blackout', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, blackoutOn, 0);
    ring.push(s1, secure(1), 0);
    expect(ring.push(s1, bye, 0)).toBe(true);
    expect(ring.take(0)?.rows).toEqual([hello, blackoutOn, secure(1)]);
    ring.push(s1, hello, 0);
    ring.push(s1, bye, 0);
    ring.push(s1, secure(2), 0);
    expect(ring.push(s1, hello, 0)).toBe(true);
    expect(ring.take(0)?.rows).toEqual([hello, secure(2), hello]);
  });

  it('as a last resort the victim is neither a hello nor the newest blackout', () => {
    const ring = createPendingRing(2);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, blackoutOn, 0);
    expect(ring.push(s1, secure(1), 0)).toBe(true);
    expect(ring.take(0)?.rows).toEqual([hello, blackoutOn]);
  });

  it('endSession keeps a stopped session report, with its hello and bye, and drops its secure and capture rows', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, report(1), 0);
    ring.push(s1, secure(2), 0);
    ring.push(s1, entry(3), 0);
    ring.endSession(s1);
    expect(ring.take(60_000)?.rows).toEqual([hello, report(1)]);
  });

  it('a row stamped with an unknown time is never aged out, and nothing is aged when the reading is unknown', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), undefined);
    ring.push(s1, entry(2), 0);
    expect(ring.take(60_000)).toEqual({ rows: [entry(1)], dropped: 1 });
    ring.push(s1, entry(3), 0);
    expect(ring.take(undefined)).toEqual({ rows: [entry(3)], dropped: 0 });
  });
});

describe('createPendingRing — input rows keep the short bound', () => {
  const input = (n: number): string => `{"b":2,"k":"entry","t":"input","s":${n},"p":"x"}`;
  const stamped = (n: number): string =>
    `{"n":"a\\"b","b":2,"k":"entry","t":"input","s":${n},"p":"x"}`;

  it('drops an input row older than 1 s while a network or log row of the same age is kept up to 4 s, and counts both', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, input(1), 0);
    ring.push(s1, entry(2), 0);
    expect(RING_INPUT_MAX_AGE_MS).toBe(1000);
    expect(ring.take(RING_INPUT_MAX_AGE_MS)).toEqual({ rows: [input(1), entry(2)], dropped: 0 });
    ring.push(s1, input(3), 0);
    ring.push(s1, entry(4), 0);
    expect(ring.take(RING_INPUT_MAX_AGE_MS + 1)).toEqual({ rows: [entry(4)], dropped: 1 });
    ring.push(s1, input(5), 0);
    ring.push(s1, entry(6), 0);
    expect(ring.take(RING_MAX_AGE_MS + 1)).toEqual({ rows: [], dropped: 2 });
  });

  it('recognises an input row behind a nonce member, and not one nested in another row payload', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, stamped(1), 0);
    const nested = '{"b":2,"k":"entry","t":"log","p":"{\\"k\\":\\"entry\\",\\"t\\":\\"input\\"}"}';
    ring.push(s1, nested, 0);
    expect(ring.take(2000)).toEqual({ rows: [nested], dropped: 1 });
  });

  it('an input row of unknown age is never aged, and is evicted like a capture row before protected ones', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, input(1), undefined);
    ring.push(s1, bye, 0);
    expect(ring.push(s1, entry(2), 0)).toBe(false);
    expect(ring.take(10)).toEqual({ rows: [hello, bye, entry(2)], dropped: 0 });
    ring.push(s1, input(3), undefined);
    expect(ring.take(60_000)).toEqual({ rows: [input(3)], dropped: 0 });
  });

  it('endSession drops a stopped session input rows like other capture rows', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, input(1), 0);
    ring.endSession(s1);
    expect(ring.take(0)).toEqual({ rows: [hello], dropped: 0 });
  });
});

describe('createPendingRing — drain (#840)', () => {
  it('returns oldest first within the budget, removes what it returns, and says more', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const rows = [entry(1), entry(2), entry(3)];
    for (const r of rows) ring.push(s1, r, 0);
    const budget = (entry(1).length + 1) * 2;
    expect(ring.drain(0, budget)).toEqual({
      rows: [entry(1), entry(2)],
      dropped: 0,
      oversize: 0,
      more: true,
    });
    expect(ring.size).toBe(1);
    expect(ring.drain(0, budget)).toEqual({
      rows: [entry(3)],
      dropped: 0,
      oversize: 0,
      more: false,
    });
    expect(ring.drain(0, budget)).toEqual({ rows: [], dropped: 0, oversize: 0, more: false });
  });

  it('a row that is exactly the budget fits, one char over is dropped and counted, and the rest follows', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    ring.push(s1, `${entry(2)} `, 0); // one longer than the budget
    ring.push(s1, entry(3), 0);
    const r = ring.drain(0, entry(1).length);
    expect(r).toEqual({ rows: [entry(1)], dropped: 0, oversize: 1, more: true });
    const r2 = ring.drain(0, entry(1).length);
    expect(r2).toEqual({ rows: [entry(3)], dropped: 0, oversize: 0, more: false });
  });

  it('applies the hold-time age drop, exempting hello/bye/blackout', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, entry(1), 0);
    ring.push(s1, '{"b":2,"k":"blackout","a":true}', 0);
    ring.push(s1, entry(2), 59_000);
    expect(ring.drain(60_000, 10_000)).toEqual({
      rows: [hello, '{"b":2,"k":"blackout","a":true}', entry(2)],
      dropped: 1,
      oversize: 0,
      more: false,
    });
  });

  it('never mixes sessions: leftovers first (more true), then the new session starting with its hello', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, bye, 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, hello, 0);
    ring.push(s2, entry(1), 0);
    expect(ring.drain(0, 10_000)).toEqual({
      rows: [hello, bye],
      dropped: 0,
      oversize: 0,
      more: true,
    });
    expect(ring.drain(0, 10_000)).toEqual({
      rows: [hello, entry(1)],
      dropped: 0,
      oversize: 0,
      more: false,
    });
  });

  it('moves on to the next session when a whole session was stale, and stops at a row that does not fit yet', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, entry(2), 59_000);
    expect(ring.drain(60_000, 10_000)).toEqual({
      rows: [entry(2)],
      dropped: 1,
      oversize: 0,
      more: false,
    });
  });

  it('a single row that only just fits is still returned when it is first', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    expect(ring.drain(0, entry(1).length).rows).toEqual([entry(1)]);
  });

  it('the budget counts one separator per row: a budget one short of two rows (with separators) returns one', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 0);
    const L = entry(1).length;
    expect(ring.drain(0, 2 * L + 1).rows).toEqual([entry(1)]); // two rows cost 2L + 2 with their separators
    expect(ring.drain(0, 2 * L + 1).rows).toEqual([entry(2)]);
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 0);
    expect(ring.drain(0, 2 * L + 2).rows).toEqual([entry(1), entry(2)]);
  });

  it('drain ages by hold time at exactly 4000 ms (kept) and 4001 ms (dropped), also for a bye row kept regardless', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    expect(ring.drain(4000, 1000).rows).toEqual([entry(1)]);
    ring.push(s1, entry(2), 0);
    ring.push(s1, bye, 0);
    expect(ring.drain(4001, 1000)).toEqual({ rows: [bye], dropped: 1, oversize: 0, more: false });
  });

  it('a drain never ages out a report or a secure (nor hello, bye, blackout), only capture rows', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, report(1), 0);
    ring.push(s1, secure(2), 0);
    ring.push(s1, blackout, 0);
    ring.push(s1, entry(3), 0);
    expect(ring.drain(60_000, 1000)).toEqual({
      rows: [report(1), secure(2), blackout],
      dropped: 1,
      oversize: 0,
      more: false,
    });
  });

  it('drain costs a row by its ENCODED length and hands out the encoded text', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    ring.push(s1, entry(2), 0);
    const quote = (raw: string): string => JSON.stringify(raw);
    const one = quote(entry(1)).length;
    // the raw row would fit, its quoted form does not
    expect(ring.drain(0, entry(1).length, quote)).toEqual({
      rows: [],
      dropped: 0,
      oversize: 2,
      more: false,
    });
    const r2 = createPendingRing();
    const t1 = r2.beginSession('k');
    r2.push(t1, entry(1), 0);
    r2.push(t1, entry(2), 0);
    expect(r2.drain(0, one, quote).rows).toEqual([quote(entry(1))]);
    expect(r2.drain(0, one, quote).rows).toEqual([quote(entry(2))]);
  });

  it('a drain ages only known rows against a known clock: unknown stamp and unknown reading both keep the row', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), undefined);
    ring.push(s1, entry(2), 0);
    expect(ring.drain(60_000, 1000).rows).toEqual([entry(1)]);
    ring.push(s1, entry(3), 0);
    expect(ring.drain(undefined, 1000).rows).toEqual([entry(3)]);
  });

  it('peek removes nothing until commit; a failure while building the answer keeps every row', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    for (const r of [entry(1), entry(2)]) ring.push(s1, r, 0);
    expect(() =>
      ring.peek(0, 1000, () => {
        throw new Error('encoder failed');
      }),
    ).toThrow('encoder failed');
    const peeked = ring.peek(0, 1000);
    expect(peeked.rows).toEqual([entry(1), entry(2)]);
    const again = ring.peek(0, 1000);
    expect(again.rows).toEqual([entry(1), entry(2)]); // still held: nothing was committed
    peeked.commit();
    expect(ring.peek(0, 1000)).toMatchObject({ rows: [], more: false });
  });

  it('commit removes exactly the rows the answer accounted for, leaving the over-budget rest', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    for (const r of [entry(1), entry(2), entry(3)]) ring.push(s1, r, 0);
    const budget = (entry(1).length + 1) * 2;
    const peeked = ring.peek(0, budget);
    expect(peeked).toMatchObject({ rows: [entry(1), entry(2)], more: true });
    peeked.commit();
    expect(ring.peek(0, 1000).rows).toEqual([entry(3)]);
  });

  it('aged and oversize rows count as accounted for and are removed by commit', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    const peeked = ring.peek(RING_MAX_AGE_MS + 1, 1000);
    expect(peeked).toMatchObject({ rows: [], dropped: 1, more: false });
    peeked.commit();
    expect(ring.peek(0, 1000)).toMatchObject({ rows: [], dropped: 0, more: false });
  });

  it('an oversize row counts as accounted for: commit removes it too', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, entry(1), 0);
    const peeked = ring.peek(0, 5); // far below one row's length
    expect(peeked).toMatchObject({ rows: [], oversize: 1, more: false });
    peeked.commit();
    expect(ring.peek(0, 1000)).toMatchObject({ rows: [], oversize: 0, more: false });
  });
});

describe('createPendingRing - sub-resource rows are never aged (a pair cannot be split)', () => {
  const payload = (data: unknown): string => JSON.stringify({ timestamp: 1, data });
  // The REAL wire shape: `encode(entryMessage(...))` splices the payload JSON in as an inline object.
  const networkRow = (n: number, data: unknown, bare = false): string =>
    encode(
      entryMessage({
        type: 'network' as never,
        seq: n,
        timestamp: 1,
        mono: 1,
        timeOrigin: 1,
        payload: bare ? JSON.stringify(data) : payload(data),
        redacted: false,
      }),
    );
  const resource = (n: number, type: 'before' | 'complete'): string =>
    networkRow(n, { mechanism: 'resource', type, id: 'p1' });

  it('a before/complete pair held at different stamps is delivered whole, however long it waited', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, resource(1, 'before'), 0);
    ring.push(s1, resource(2, 'complete'), 1);
    expect(ring.take(RING_MAX_AGE_MS + 10_000)).toEqual({
      rows: [resource(1, 'before'), resource(2, 'complete')],
      dropped: 0,
    });
  });

  it('a bare (unwrapped) payload row is read too', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const row = networkRow(1, { mechanism: 'resource', type: 'before' }, true);
    ring.push(s1, row, 0);
    expect(ring.take(RING_MAX_AGE_MS + 1)).toEqual({ rows: [row], dropped: 0 });
  });

  it('a network row that is not a resource row ages like any capture row, also when its body merely CONTAINS the text', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const fetchRow = networkRow(1, {
      mechanism: 'fetch',
      body: '{"mechanism":"resource"}',
      headers: { x: 'resource' },
    });
    ring.push(s1, fetchRow, 0);
    expect(ring.take(RING_MAX_AGE_MS + 1)).toEqual({ rows: [], dropped: 1 });
  });

  it('only an `entry` network envelope counts: other types, a string payload and unparseable text are not resource rows', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const record = payload({ mechanism: 'resource' });
    const wrongType = `{"n":"x","b":2,"k":"entry","t":"log","s":1,"meta":{"t":"network"},"p":${record}}`; // carries the text of a network type elsewhere
    const stringPayload = `{"n":"x","b":2,"k":"entry","t":"network","s":3,"p":${JSON.stringify(record)}}`;
    const notJson = '{"b":2,"k":"entry","t":"network","s":4,"p":{"mechanism":"resource"} nope';
    const nullPayload = `{"n":"x","b":2,"k":"entry","t":"network","s":5,"p":null,"x":"resource"}`;
    const nullRow = networkRow(6, null);
    const noMechanism = networkRow(7, { type: 'before', note: 'resource' });
    for (const raw of [wrongType, stringPayload, notJson, nullPayload, nullRow, noMechanism]) {
      ring.push(s1, raw, 0);
    }
    expect(ring.take(RING_MAX_AGE_MS + 1)).toEqual({ rows: [], dropped: 6 });
  });

  it('a page that replaces String.prototype.includes cannot make a push throw', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const original = String.prototype.includes;
    String.prototype.includes = () => {
      throw new Error('hostile includes');
    };
    try {
      expect(() => ring.push(s1, entry(1), 0)).not.toThrow();
    } finally {
      String.prototype.includes = original;
    }
  });

  it('a page that replaces String.prototype.includes after load never sees a held row, and classification is unchanged (#843)', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const seen: unknown[] = [];
    const original = String.prototype.includes;
    String.prototype.includes = function (this: string) {
      seen.push(this);
      return false; // would make a resource row look ordinary
    };
    try {
      ring.push(s1, resource(1, 'before'), 0);
      ring.push(s1, entry(2), 0);
    } finally {
      String.prototype.includes = original;
    }
    expect(seen).toEqual([]);
    expect(ring.take(RING_MAX_AGE_MS + 1)).toEqual({ rows: [resource(1, 'before')], dropped: 1 });
  });

  it('a resource row is still a capture row for eviction: it goes first when the ring is full', () => {
    const ring = createPendingRing(2);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, resource(1, 'before'), 0);
    expect(ring.push(s1, resource(2, 'complete'), 0)).toBe(false); // an ordinary row was evicted, no overflow
    expect(ring.size).toBe(2);
    expect(ring.take(0)?.rows).toEqual([hello, resource(2, 'complete')]);
  });
});

describe('createPendingRing - take is limited to the caller sessions', () => {
  it('take(now, limit) leaves a newer session rows held, and countUpTo counts only the sessions up to the limit', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    const s2 = ring.beginSession('k');
    ring.push(s2, hello, 0);
    ring.push(s2, entry(2), 0);
    expect(ring.countUpTo(s1.id)).toBe(1);
    expect(ring.countUpTo(s2.id)).toBe(3);
    expect(ring.take(0, s1.id)).toEqual({ rows: [hello], dropped: 0 });
    expect(ring.take(0, s1.id)).toBeUndefined(); // only the newer session's rows are left
    expect(ring.size).toBe(2);
    expect(ring.take(0, s2.id)).toEqual({ rows: [hello, entry(2)], dropped: 0 });
    expect(ring.countUpTo(s2.id)).toBe(0);
  });
});
