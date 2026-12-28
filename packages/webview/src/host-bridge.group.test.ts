import { describe, expect, it, vi } from 'vitest';
import { createHostBridge, MAX_BATCH_ENTRIES, MAX_BATCH_UNITS } from './host-bridge';
import { createPendingRing } from './pending-ring';
import { encode, entryMessage } from './protocol';

// #915: rows posted inside `group` leave as ONE `batch` message at the end of that synchronous call.

const row = (seq: number, payload = `{"n":${seq}}`): string =>
  encode(
    entryMessage({
      type: 'network',
      seq,
      timestamp: 100 + seq,
      mono: seq,
      timeOrigin: 0,
      payload,
      redacted: false,
    }),
  );
const stamped = (raw: string, nonce = 'xn'): string => `{"n":"${nonce}",${raw.slice(1)}`;

function make(over: Parameters<typeof createHostBridge>[0] = {}) {
  const posted: string[] = [];
  const errors: unknown[] = [];
  let sink = (raw: string): void => {
    posted[posted.length] = raw; // not `push`: a test below replaces it
  };
  const global = { BugseeBridge: { post: (raw: string) => sink(raw) } };
  const bridge = createHostBridge({
    global,
    nonce: 'xn',
    transport: 'android',
    onError: (e) => errors.push(e),
    ...over,
  });
  return {
    bridge,
    posted,
    errors,
    global,
    setSink: (next: (raw: string) => void) => {
      sink = next;
    },
  };
}
const parsed = (raw: string) => JSON.parse(raw) as { n?: string; k: string; e?: unknown[] };

describe('createHostBridge group (#915)', () => {
  it('sends the rows of one group as one batch, nonce first and only on the batch, elements byte for byte', () => {
    const { bridge, posted } = make();
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
      expect(posted).toEqual([]); // nothing leaves before the group ends
    });
    expect(posted).toEqual([
      `{"n":"xn","b":2,"k":"batch","t":"network","e":[${row(1)},${row(2)}]}`,
    ]);
    expect(parsed(posted[0] as string).e).toEqual([JSON.parse(row(1)), JSON.parse(row(2))]);
    expect((posted[0] as string).split('"n":"xn"')).toHaveLength(2);
  });

  it('without a nonce the batch carries none', () => {
    const posted: string[] = [];
    const bridge = createHostBridge({
      global: { BugseeBridge: { post: (r: string) => posted.push(r) } },
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
    });
    expect(posted).toEqual([`{"b":2,"k":"batch","t":"network","e":[${row(1)},${row(2)}]}`]);
  });

  it('a group of one row sends a plain entry, a group of none sends nothing', () => {
    const { bridge, posted } = make();
    bridge.group(() => bridge.postEntry(row(1)));
    bridge.group(() => {});
    expect(posted).toEqual([stamped(row(1))]);
  });

  it('postEntry outside a group is a plain post', () => {
    const { bridge, posted } = make();
    bridge.postEntry(row(1));
    expect(posted).toEqual([stamped(row(1))]);
  });

  it('a nested group flushes only when the outermost ends', () => {
    const { bridge, posted } = make();
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.group(() => bridge.postEntry(row(2)));
      expect(posted).toEqual([]);
      bridge.postEntry(row(3));
    });
    expect(posted).toEqual([
      `{"n":"xn","b":2,"k":"batch","t":"network","e":[${row(1)},${row(2)},${row(3)}]}`,
    ]);
  });

  it('a throw out of the group still sends what was collected, and the group is closed', () => {
    const { bridge, posted } = make();
    expect(() =>
      bridge.group(() => {
        bridge.postEntry(row(1));
        bridge.postEntry(row(2));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(posted).toHaveLength(1);
    bridge.postEntry(row(3));
    expect(posted[1]).toBe(stamped(row(3)));
  });

  it.each([
    'secure',
    'report',
    'bye',
    'blackout',
    'hello',
  ])('any other post (%s) sends the collected rows first, then itself at once', (kind) => {
    const { bridge, posted } = make();
    const other = `{"b":2,"k":"${kind}"}`;
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
      bridge.post(other);
      expect(posted.map((m) => parsed(m).k)).toEqual(['batch', kind]);
      bridge.postEntry(row(3));
    });
    expect(posted.map((m) => parsed(m).k)).toEqual(['batch', kind, 'entry']);
    expect(posted[1]).toBe(stamped(other));
  });

  it('end() inside a group sends the collected rows first; later rows go straight out', () => {
    const { bridge, posted } = make();
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
      bridge.end();
      expect(posted).toHaveLength(1);
      bridge.postEntry(row(3));
      expect(posted[1]).toBe(stamped(row(3)));
    });
    expect(posted).toHaveLength(2);
  });

  it('closes a batch at MAX_BATCH_ENTRIES rows', () => {
    const { bridge, posted } = make();
    bridge.group(() => {
      for (let i = 0; i < MAX_BATCH_ENTRIES + 1; i++) bridge.postEntry(row(i));
    });
    expect(posted).toHaveLength(2);
    expect(parsed(posted[0] as string).e).toHaveLength(MAX_BATCH_ENTRIES);
    expect(posted[1]).toBe(stamped(row(MAX_BATCH_ENTRIES)));
    expect(MAX_BATCH_ENTRIES).toBe(500);
    // iOS takes at most 1000 rows of one batch and silently drops the rest: the limit must never pass that.
    expect(MAX_BATCH_ENTRIES).toBeLessThanOrEqual(1000);
  });

  it('never makes a batch longer than MAX_BATCH_UNITS UTF-16 units, counting multi-unit characters, to the unit', () => {
    expect(MAX_BATCH_UNITS).toBe(200_000);
    const overhead = '{"n":"xn","b":2,"k":"batch","t":"network","e":[,]}'.length;
    const base = row(1, '""').length;
    // two rows that together fill the limit exactly: astral characters are two units each
    const fill = MAX_BATCH_UNITS - overhead - 2 * base;
    const first = `"${'\u{1F600}'.repeat(1000)}${'a'.repeat(fill - 2000 - 100)}"`;
    const second = `"${'b'.repeat(100)}"`;
    const exact = make();
    exact.bridge.group(() => {
      exact.bridge.postEntry(row(1, first));
      exact.bridge.postEntry(row(1, second));
    });
    expect(exact.posted).toHaveLength(1);
    expect((exact.posted[0] as string).length).toBe(MAX_BATCH_UNITS);
    const over = make();
    over.bridge.group(() => {
      over.bridge.postEntry(row(1, first));
      over.bridge.postEntry(row(1, `"${'b'.repeat(101)}"`));
    });
    expect(over.posted.map((m) => parsed(m).k)).toEqual(['entry', 'entry']);
  });

  it('a row larger than the limit goes alone, in its place', () => {
    const { bridge, posted } = make();
    const huge = row(2, `"${'x'.repeat(MAX_BATCH_UNITS)}"`);
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(huge);
      expect(posted).toEqual([stamped(row(1)), stamped(huge)]);
      bridge.postEntry(row(3));
      bridge.postEntry(row(4));
    });
    expect(posted[2]).toBe(`{"n":"xn","b":2,"k":"batch","t":"network","e":[${row(3)},${row(4)}]}`);
  });

  it('a sink that throws on the batch only: reported once, then the rows one by one, in order', () => {
    const { bridge, posted, errors, setSink } = make();
    const failure = new Error('no batch');
    setSink((raw) => {
      if (parsed(raw).k === 'batch') throw failure;
      posted.push(raw);
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
      bridge.postEntry(row(3));
    });
    expect(posted).toEqual([stamped(row(1)), stamped(row(2)), stamped(row(3))]);
    expect(errors).toEqual([failure]);
  });

  it('a sink that always throws: each row is tried once and reported as a single row is today', () => {
    const { bridge, errors, setSink } = make();
    const tried: string[] = [];
    setSink((raw) => {
      tried.push(raw);
      throw new Error(`fail ${tried.length}`);
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
    });
    expect(tried.map((m) => parsed(m).k)).toEqual(['batch', 'entry', 'entry']);
    expect(errors).toHaveLength(3);
    bridge.postEntry(row(3));
    expect(tried).toHaveLength(4); // nothing was held or queued again
  });

  it('a row posted from inside the send of a full batch queues behind the row that closed it', () => {
    let bridge!: ReturnType<typeof make>['bridge'];
    const t = make();
    bridge = t.bridge;
    let posted = false;
    t.setSink((raw) => {
      t.posted.push(raw);
      if (!posted) {
        posted = true;
        bridge.postEntry(row(9999)); // the sink, or what it calls, logs
      }
    });
    bridge.group(() => {
      for (let i = 0; i < MAX_BATCH_ENTRIES + 1; i++) bridge.postEntry(row(i));
    });
    const after = (parsed(t.posted[1] as string).e as { s: number }[]).map((e) => e.s);
    expect(after).toEqual([MAX_BATCH_ENTRIES, 9999]);
  });

  it('counts the comma after the row that closed a full batch', () => {
    const t = make();
    const big = (seq: number, units: number): string => row(seq, `"${'x'.repeat(units)}"`);
    const overhead = big(1, 0).length;
    const half = 100_000 - overhead;
    // the envelope of a marked batch with its nonce, measured
    t.bridge.group(() => {
      t.bridge.postEntry(row(1));
      t.bridge.postEntry(row(2));
    });
    const envelope = (t.posted[0] as string).length - row(1).length - row(2).length - 1;
    t.posted.length = 0;
    t.bridge.group(() => {
      t.bridge.postEntry(big(1, 150_000));
      t.bridge.postEntry(big(2, half)); // closes the first, starts the next
      t.bridge.postEntry(big(3, MAX_BATCH_UNITS - envelope - half - 2 * overhead)); // one unit too many, with the comma
    });
    for (const message of t.posted) expect(message.length).toBeLessThanOrEqual(MAX_BATCH_UNITS);
  });

  it('counts the row that closed a full batch toward the size of the next one', () => {
    const t = make();
    const big = (seq: number, units: number): string => row(seq, `"${'x'.repeat(units)}"`);
    t.bridge.group(() => {
      t.bridge.postEntry(big(1, 150_000));
      t.bridge.postEntry(big(2, 150_000)); // closes the first, starts the second
      t.bridge.postEntry(big(3, 60_000)); // does not fit beside it
    });
    expect(t.posted).toHaveLength(3);
    for (const message of t.posted) expect(message.length).toBeLessThanOrEqual(MAX_BATCH_UNITS);
  });

  // A full batch fails in the MIDDLE of a group, and each row the sink then gets makes it post again: nothing may be lost or overtaken.
  it.each([
    'post',
    'postEntry',
  ] as const)('rows posted from inside the resend of a batch closed mid-group keep their place (second one by %s)', (second) => {
    let bridge!: ReturnType<typeof make>['bridge'];
    const t = make();
    bridge = t.bridge;
    const big = (seq: number, units: number): string => row(seq, `"${'x'.repeat(units)}"`);
    const seqs: number[] = [];
    t.setSink((raw) => {
      const message = parsed(raw) as { k: string; s?: number };
      if (message.k === 'batch') throw new Error('x');
      seqs.push(message.s as number);
      if (message.s === 1) bridge.postEntry(big(4, 1_000));
      if (message.s === 2) bridge[second](row(5));
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
      bridge.postEntry(big(3, 199_700)); // does not fit: closes the first two
    });
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
  });

  it('a message posted over a waiting batch keeps its place before what the failed batch makes others post', () => {
    let bridge!: ReturnType<typeof make>['bridge'];
    let once = false;
    const t = make({
      onError: () => {
        if (!once) {
          once = true;
          bridge.post(row(4)); // then the session stops
          bridge.end();
        }
      },
    });
    bridge = t.bridge;
    t.setSink((raw) => {
      if (parsed(raw).k === 'batch') throw new Error('x');
      t.posted.push(raw);
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
      bridge.post(row(3));
    });
    expect(t.posted).toEqual([1, 2, 3, 4].map((n) => stamped(row(n))));
  });

  it('a sink that posts while a row is being resent gets each row once', () => {
    let bridge!: ReturnType<typeof make>['bridge'];
    const t = make();
    bridge = t.bridge;
    let posted = false;
    t.setSink((raw) => {
      if (parsed(raw).k === 'batch') throw new Error('x');
      t.posted.push(raw);
      if (!posted) {
        posted = true;
        bridge.postEntry(row(9));
      }
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
    });
    expect(t.posted).toEqual([stamped(row(1)), stamped(row(2)), stamped(row(9))]);
  });

  it('an onError that logs while rows are being resent does not overtake them', () => {
    let bridge!: ReturnType<typeof make>['bridge'];
    let logged = false;
    const t = make({
      onError: () => {
        if (!logged) {
          logged = true;
          bridge.postEntry(row(9)); // the failure is captured as a log row
        }
      },
    });
    bridge = t.bridge;
    t.setSink((raw) => {
      if (parsed(raw).k === 'batch') throw new Error('x');
      t.posted.push(raw);
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
    });
    expect(t.posted).toEqual([stamped(row(1)), stamped(row(2)), stamped(row(9))]);
  });

  it('a sink that posts again while it receives the batch: nothing is lost or sent twice', () => {
    const { bridge, posted, setSink } = make();
    let again = true;
    setSink((raw) => {
      posted.push(raw);
      if (again) {
        again = false;
        bridge.postEntry(row(7));
        bridge.post('{"b":2,"k":"secure"}');
      }
    });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
    });
    expect(posted).toEqual([
      `{"n":"xn","b":2,"k":"batch","t":"network","e":[${row(1)},${row(2)}]}`,
      stamped(row(7)),
      stamped('{"b":2,"k":"secure"}'),
    ]);
  });

  it('with no sink yet, rows are held one by one as today (never as a batch)', () => {
    vi.useFakeTimers();
    try {
      const posted: string[] = [];
      const global: { BugseeBridge?: { post: (r: string) => void } } = {};
      const bridge = createHostBridge({
        global,
        nonce: 'xn',
        transport: 'android',
        setTimeout: (fn, ms) => setTimeout(fn, ms),
      });
      bridge.group(() => {
        bridge.postEntry(row(1));
        bridge.postEntry(row(2));
      });
      global.BugseeBridge = { post: (r) => posted.push(r) };
      vi.advanceTimersByTime(1000);
      expect(posted).toEqual([stamped(row(1)), stamped(row(2))]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('with rows still held when the sink appears, a grouped row goes after them, unbatched', () => {
    const posted: string[] = [];
    const global: { BugseeBridge?: { post: (r: string) => void } } = {};
    const bridge = createHostBridge({
      global,
      nonce: 'xn',
      transport: 'android',
      setTimeout: () => 1,
    });
    bridge.postEntry(row(1));
    global.BugseeBridge = { post: (r) => posted.push(r) };
    bridge.group(() => {
      bridge.postEntry(row(2));
      expect(posted).toEqual([stamped(row(1)), stamped(row(2))]);
    });
    expect(posted).toHaveLength(2);
  });

  it('rows posted by the sink during a held-rows flush are held, not batched', () => {
    const posted: string[] = [];
    const global: { BugseeBridge?: { post: (r: string) => void } } = {};
    const bridge = createHostBridge({
      global,
      nonce: 'xn',
      transport: 'android',
      setTimeout: () => 1,
    });
    bridge.post(row(1));
    let again = true;
    global.BugseeBridge = {
      post: (r) => {
        posted.push(r);
        if (again) {
          again = false;
          bridge.group(() => {
            bridge.postEntry(row(2));
            bridge.postEntry(row(3));
          });
        }
      },
    };
    bridge.post(row(4));
    bridge.post(row(5));
    expect(posted).toEqual([1, 2, 3, 4, 5].map((n) => stamped(row(n))));
  });

  it('a nonce that cannot be written: nothing of a group leaves unstamped, reported once', () => {
    const { bridge, posted, errors } = make({ nonce: 1n as unknown as string });
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(row(2));
    });
    expect(posted).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('a page that replaces Array, String and JSON methods after load sees neither the nonce nor the rows', () => {
    const { bridge, posted } = make();
    const seen: unknown[] = [];
    const spy = (...args: unknown[]) => {
      seen.push(args);
      return '';
    };
    const originals = [
      [Array.prototype, 'join'],
      [Array.prototype, 'push'],
      [String.prototype, 'slice'],
      [String.prototype, 'startsWith'],
      [String.prototype, 'concat'],
      [JSON, 'stringify'],
    ] as const;
    const saved = originals.map(([host, name]) => (host as never)[name]);
    originals.forEach(([host, name]) => {
      (host as unknown as Record<string, unknown>)[name] = spy;
    });
    try {
      bridge.group(() => {
        bridge.postEntry(row(1));
        bridge.postEntry(row(2));
      });
    } finally {
      originals.forEach(([host, name], i) => {
        (host as unknown as Record<string, unknown>)[name] = saved[i];
      });
    }
    expect(posted).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain('xn');
    expect(seen).toEqual([]);
  });
});

describe('the envelope order native reads by text (#915)', () => {
  // Android finds a network row or a batch by the FIRST `"k":"` in the message: it must be the envelope's, and the members before it fixed
  const SINGLE = /^\{"n":"xn","b":2,"k":"entry","t":"network",/;
  const BATCH = /^\{"n":"xn","b":2,"k":"batch","t":"network","e":\[/;
  const firstKind = (raw: string): string =>
    raw.slice(raw.indexOf('"k":"'), raw.indexOf('"k":"') + 9);
  /** A payload that quotes an envelope of its own: it must stay behind the real one. */
  const tricky = '{"url":"x","body":"\\"k\\":\\"batch"}';

  it('a single row, a batch, and rows held for a late sink and drained', () => {
    const { bridge, posted } = make();
    bridge.post(row(1, tricky));
    bridge.group(() => {
      bridge.postEntry(row(2, tricky));
      bridge.postEntry(row(3));
    });
    bridge.group(() => bridge.postEntry(row(4)));
    expect(posted).toHaveLength(3);
    expect(posted[0]).toMatch(SINGLE);
    expect(posted[1]).toMatch(BATCH);
    expect(posted[2]).toMatch(SINGLE);
    expect(posted.map(firstKind)).toEqual(['"k":"entr', '"k":"batc', '"k":"entr']);

    const late: string[] = [];
    const global: Record<string, unknown> = {};
    const held = createHostBridge({ global, nonce: 'xn', transport: 'android' });
    held.group(() => {
      held.postEntry(row(5));
      held.postEntry(row(6));
    });
    global.BugseeBridge = { post: (raw: string) => late.push(raw) };
    held.post(row(7));
    expect(late).toHaveLength(3);
    for (const raw of late) expect(raw).toMatch(SINGLE);
  });

  it('the mark is there only when every element is a network row', () => {
    const { bridge, posted } = make();
    const log = encode(
      entryMessage({
        type: 'log',
        seq: 9,
        timestamp: 1,
        mono: 1,
        timeOrigin: 0,
        payload: '{}',
        redacted: false,
      }),
    );
    bridge.group(() => {
      bridge.postEntry(row(1));
      bridge.postEntry(log);
      bridge.postEntry(row(2));
    });
    bridge.group(() => {
      bridge.postEntry(row(3));
      bridge.postEntry(row(4));
    });
    expect(posted).toEqual([
      `{"n":"xn","b":2,"k":"batch","e":[${row(1)},${log},${row(2)}]}`,
      `{"n":"xn","b":2,"k":"batch","t":"network","e":[${row(3)},${row(4)}]}`,
    ]);
  });

  it('a log ahead of the rows leaves the batch unmarked', () => {
    const { bridge, posted } = make();
    const log = encode(
      entryMessage({
        type: 'log',
        seq: 9,
        timestamp: 1,
        mono: 1,
        timeOrigin: 0,
        payload: '{}',
        redacted: false,
      }),
    );
    bridge.group(() => {
      bridge.postEntry(log);
      bridge.postEntry(row(1));
    });
    expect(posted).toEqual([`{"n":"xn","b":2,"k":"batch","e":[${log},${row(1)}]}`]);
  });

  it("while another bridge's flush is under way, rows go one by one through the ordinary path", () => {
    const ring = { ...createPendingRing(), othersUnderWay: () => true };
    const { bridge, posted } = make({ ring: ring as never });
    bridge.group(() => {
      bridge.postEntry(row(1));
      expect(posted).toHaveLength(1);
    });
    expect(posted).toEqual([stamped(row(1))]);
  });
});
