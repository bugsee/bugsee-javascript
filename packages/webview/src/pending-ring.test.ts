import { describe, expect, it, vi } from 'vitest';
import { createPendingRing, RING_MAX_AGE_MS } from './pending-ring';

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

  it('keeps a row it cannot classify (the page replaced RegExp.prototype.exec with a thrower) like a state message', () => {
    const ring = createPendingRing();
    const s1 = ring.beginSession('k');
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(() => {
      throw new Error('hostile');
    });
    try {
      ring.push(s1, hello, 0);
    } finally {
      spy.mockRestore();
    }
    expect(ring.take(60_000)).toEqual({ rows: [hello], dropped: 0 });
  });

  it('eviction takes ordinary rows and a bye first, never a hello or blackout', () => {
    const ring = createPendingRing(3);
    const s1 = ring.beginSession('k');
    ring.push(s1, hello, 0);
    ring.push(s1, '{"b":2,"k":"blackout","a":true}', 0);
    ring.push(s1, bye, 0);
    ring.push(s1, entry(1), 0);
    expect(ring.take(0)?.rows).toEqual([hello, '{"b":2,"k":"blackout","a":true}', entry(1)]);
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
});
