import { describe, expect, it } from 'vitest';
import { createPendingRing, RING_MAX_AGE_MS } from './pending-ring';

const hello = '{"b":2,"k":"hello","sdk":"x"}';
const bye = '{"b":2,"k":"bye"}';
const entry = (n: number): string => `{"b":2,"k":"entry","s":${n}}`;

describe('createPendingRing', () => {
  it('returns held rows oldest first and then nothing', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(entry(1), 0);
    ring.push(entry(2), 0);
    expect(ring.size).toBe(2);
    expect(ring.take(0)).toEqual({ rows: [entry(1), entry(2)], dropped: 0 });
    expect(ring.size).toBe(0);
    expect(ring.take(0)).toBeUndefined();
  });

  it('keeps a row exactly at the age limit and drops one a millisecond older, counting the drops', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(entry(1), 0);
    ring.push(entry(2), 1);
    expect(ring.take(RING_MAX_AGE_MS + 1)).toEqual({ rows: [entry(2)], dropped: 1 });
    ring.push(entry(3), 0);
    expect(ring.take(RING_MAX_AGE_MS)).toEqual({ rows: [entry(3)], dropped: 0 });
  });

  it('never ages out hello or bye', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(hello, 0);
    ring.push(entry(1), 0);
    ring.push(bye, 0);
    expect(ring.take(60_000)).toEqual({ rows: [hello, bye], dropped: 1 });
  });

  it('reports the drops when every row was stale', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(entry(1), 0);
    expect(ring.take(60_000)).toEqual({ rows: [], dropped: 1 });
    expect(ring.take(60_000)).toBeUndefined();
  });

  it('is bounded: evicts the oldest non-hello row, keeping hello', () => {
    const ring = createPendingRing(3);
    ring.beginSession();
    ring.push(hello, 0);
    ring.push(entry(1), 0);
    ring.push(entry(2), 0);
    ring.push(entry(3), 0);
    expect(ring.size).toBe(3);
    expect(ring.take(0)?.rows).toEqual([hello, entry(2), entry(3)]);
  });

  it('evicts the oldest row when nothing but hellos is held', () => {
    const ring = createPendingRing(1);
    ring.beginSession();
    ring.push(hello, 0);
    ring.push(`${hello.slice(0, -1)},"n":1}`, 0);
    expect(ring.size).toBe(1);
    expect(ring.take(0)?.rows).toEqual([`${hello.slice(0, -1)},"n":1}`]);
  });

  it('endSession drops the current session rows except hello and bye', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(hello, 0);
    ring.push(entry(1), 0);
    ring.push(bye, 0);
    ring.endSession();
    expect(ring.take(0)?.rows).toEqual([hello, bye]);
  });

  it('endSession leaves an earlier session alone', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(entry(1), 0);
    ring.beginSession();
    ring.push(entry(2), 0);
    ring.endSession();
    expect(ring.take(0)?.rows).toEqual([entry(1)]);
  });

  it('a take never mixes sessions: leftovers first, then the new session starting with its hello', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(hello, 0);
    ring.push(bye, 0);
    ring.beginSession();
    ring.push(hello, 0);
    ring.push(entry(1), 0);
    expect(ring.take(0)).toEqual({ rows: [hello, bye], dropped: 0 });
    expect(ring.take(0)).toEqual({ rows: [hello, entry(1)], dropped: 0 });
  });

  it('moves on to the next session when a whole session was stale', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(entry(1), 0);
    ring.beginSession();
    ring.push(entry(2), 59_000);
    expect(ring.take(60_000)).toEqual({ rows: [entry(2)], dropped: 1 });
  });

  it('treats a non-JSON or foreign string as an ordinary row', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push('a', 0);
    expect(ring.take(60_000)).toEqual({ rows: [], dropped: 1 });
  });
});

describe('createPendingRing — session boundaries', () => {
  it('a one-row session is its own take', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push(entry(1), 0);
    ring.beginSession();
    ring.push(entry(2), 0);
    expect(ring.take(0)).toEqual({ rows: [entry(1)], dropped: 0 });
    expect(ring.take(0)).toEqual({ rows: [entry(2)], dropped: 0 });
  });
});

describe('createPendingRing — stamped rows', () => {
  it('recognises hello and bye behind a nonce member, including an escaped quote in the nonce', () => {
    const ring = createPendingRing();
    ring.beginSession();
    ring.push('{"n":"a\\"b","b":2,"k":"hello"}', 0);
    ring.push('{"n":"a","b":2,"k":"bye"}', 0);
    ring.push('{"n":"a","b":2,"k":"entry"}', 0);
    expect(ring.take(60_000)).toEqual({
      rows: ['{"n":"a\\"b","b":2,"k":"hello"}', '{"n":"a","b":2,"k":"bye"}'],
      dropped: 1,
    });
  });
});
