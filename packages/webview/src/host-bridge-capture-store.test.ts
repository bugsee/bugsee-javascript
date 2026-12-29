import type { StoredEntry } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostBridge } from './host-bridge';
import { createHostBridgeCaptureStore } from './host-bridge-capture-store';
import { createPendingRing, RING_MAX_AGE_MS } from './pending-ring';
import type { EntryMessage } from './protocol';

function recordingBridge() {
  const posted: string[] = [];
  const bridge = { postEntry: (r: string) => posted.push(r) };
  return { bridge, msgs: () => posted.map((r) => JSON.parse(r) as EntryMessage) };
}

const rec = (type: StoredEntry['type'], serialized: string, timestamp = 1000): StoredEntry => ({
  type,
  timestamp,
  serialized,
});

afterEach(() => vi.restoreAllMocks());

describe('createHostBridgeCaptureStore', () => {
  it('asks for no tick: native owns the rolling window', () => {
    const bridge = { postEntry: () => {} } as never;
    expect(createHostBridgeCaptureStore({ bridge }).needsTick).toBe(false);
  });

  it('streams each added record as an entry envelope (type/seq/ts/payload), seq monotonic', () => {
    const { bridge, msgs } = recordingBridge();
    const store = createHostBridgeCaptureStore({ bridge, now: () => 5, timeOrigin: 900 });
    store.add(rec('network', '{"u":"x"}', 1000));
    store.add(rec('log', '"hello"', 2000));

    const m = msgs();
    expect(m).toHaveLength(2);
    expect(m[0]).toMatchObject({
      k: 'entry',
      t: 'network',
      s: 0,
      ts: 1000,
      mono: 5,
      o: 900,
      red: false,
      p: { u: 'x' },
    });
    expect(m[1]).toMatchObject({ k: 'entry', t: 'log', s: 1, ts: 2000, p: 'hello' }); // seq incremented
  });

  it('stamps the `red` provenance flag per entry from redactedFor(type)', () => {
    const { bridge, msgs } = recordingBridge();
    // A network filter is configured but not a log filter → only network entries cross as redacted.
    const store = createHostBridgeCaptureStore({
      bridge,
      redactedFor: (type) => type === 'network',
    });
    store.add(rec('network', '{"u":"x"}'));
    store.add(rec('log', '"hello"'));
    const m = msgs();
    expect(m[0]).toMatchObject({ t: 'network', red: true }); // a JS network filter ran
    expect(m[1]).toMatchObject({ t: 'log', red: false }); // no JS log filter → native redacts
  });

  it('defaults `red` to false when no redactedFor is injected (native redacts)', () => {
    const { bridge, msgs } = recordingBridge();
    const store = createHostBridgeCaptureStore({ bridge });
    store.add(rec('network', '"x"'));
    expect(msgs()[0]?.red).toBe(false);
  });

  it('draws seq from an injected counter (shared with the report path) when provided', () => {
    const { bridge, msgs } = recordingBridge();
    let n = 100;
    const store = createHostBridgeCaptureStore({ bridge, seq: () => n++ });
    store.add(rec('log', '"a"'));
    store.add(rec('log', '"b"'));
    expect(msgs().map((m) => m.s)).toEqual([100, 101]); // the injected counter, not an internal 0,1
  });

  it('stamps mono/timeOrigin from the injected sources', () => {
    const { bridge, msgs } = recordingBridge();
    let t = 10;
    const store = createHostBridgeCaptureStore({ bridge, now: () => t++, timeOrigin: 777 });
    store.add(rec('log', '"a"'));
    store.add(rec('log', '"b"'));
    expect(msgs().map((x) => x.mono)).toEqual([10, 11]); // now() read per entry
    expect(msgs().every((x) => x.o === 777)).toBe(true);
  });

  it('defaults mono to performance.now() and timeOrigin to performance.timeOrigin (not swapped)', () => {
    vi.spyOn(performance, 'now').mockReturnValue(4242);
    const { bridge, msgs } = recordingBridge();
    const store = createHostBridgeCaptureStore({ bridge }); // no now/timeOrigin injected
    store.add(rec('log', '"a"'));
    const m = msgs()[0] as EntryMessage;
    expect(m.mono).toBe(4242); // from performance.now() — a now/timeOrigin swap would fail this
    expect(m.o).toBe(performance.timeOrigin); // from performance.timeOrigin
  });

  it('snapshot() is an empty, releasable view (native owns the ring — no local export)', async () => {
    const { bridge } = recordingBridge();
    const store = createHostBridgeCaptureStore({ bridge });
    store.add(rec('log', '"a"'));
    const snap = store.snapshot();
    const streamed: StoredEntry[] = [];
    for await (const e of snap.stream()) streamed.push(e);
    expect(streamed).toEqual([]);
    expect([...(await snap.drainAll()).keys()]).toEqual([]);
    expect(() => snap.release()).not.toThrow();
  });

  it('drops entries while paused (control pause/resume) and resumes streaming', () => {
    const { bridge, msgs } = recordingBridge();
    let paused = false;
    const store = createHostBridgeCaptureStore({ bridge, paused: () => paused });
    store.add(rec('log', '"before"'));
    paused = true;
    store.add(rec('log', '"while-paused"')); // dropped — no bridge crossing while backgrounded
    paused = false;
    store.add(rec('log', '"after"'));
    expect(msgs().map((m) => m.p)).toEqual(['before', 'after']); // the paused entry never crossed
  });

  it('tick() and clear() are no-ops (native owns the rolling window) and never post', () => {
    const { bridge, msgs } = recordingBridge();
    const store = createHostBridgeCaptureStore({ bridge });
    expect(() => store.tick(1234)).not.toThrow();
    expect(() => store.clear()).not.toThrow();
    expect(msgs()).toEqual([]); // neither posts
  });

  it('shares one mono ONLY between a resource before and its complete (#831): other network rows, other types and a lone complete read their own', () => {
    const { bridge, msgs } = recordingBridge();
    let t = 0;
    const store = createHostBridgeCaptureStore({ bridge, now: () => ++t, timeOrigin: 900 });
    const resource = (type: 'before' | 'complete') =>
      JSON.stringify({ mechanism: 'resource', type, id: 'p1' });
    const fetchRow = (type: 'before' | 'complete') =>
      JSON.stringify({ mechanism: 'fetch', type, id: 'f1' });
    store.add(rec('network', resource('before'))); // 1, opens
    store.add(rec('network', resource('complete'))); // shares 1
    store.add(rec('network', fetchRow('before'))); // own (2)
    store.add(rec('network', fetchRow('complete'))); // own (3)
    store.add(rec('log', '"x"')); // own (4)
    store.add(rec('network', resource('complete'))); // lone complete: own (5)
    expect(msgs().map((m) => m.mono)).toEqual([1, 1, 2, 3, 4, 5]);
  });

  it('classifies a pair by the row itself, not by text inside a header or body (#831)', () => {
    const { bridge, msgs } = recordingBridge();
    let t = 0;
    const store = createHostBridgeCaptureStore({ bridge, now: () => ++t, timeOrigin: 900 });
    const headerRow = (type: 'before' | 'complete') =>
      JSON.stringify({
        mechanism: 'fetch',
        type,
        id: 'f1',
        custom: { headers: { mechanism: 'resource' } },
        body: '{"mechanism":"resource","type":"before"}',
      });
    store.add(rec('network', headerRow('before'))); // own (1)
    store.add(rec('network', headerRow('complete'))); // own (2): not a pair
    // the stored record shape `{timestamp, data}` pairs by its `data`
    const wrapped = (type: 'before' | 'complete') =>
      JSON.stringify({ timestamp: 1, data: { mechanism: 'resource', type, id: 'p1' } });
    store.add(rec('network', wrapped('before'))); // 3, opens
    store.add(rec('network', wrapped('complete'))); // shares 3
    expect(msgs().map((m) => m.mono)).toEqual([1, 2, 3, 3]);
  });
  it('a sub-resource pair the store posts while NO sink is attached is held whole and delivered however long it waited (the real wire shape, through the held-rows ring)', () => {
    const ring = createPendingRing();
    let clock = 0;
    const real = createHostBridge({
      global: {},
      ring,
      now: () => clock,
      setTimeout: () => 1,
      onError: () => undefined,
    });
    const store = createHostBridgeCaptureStore({ bridge: real, now: () => 5, timeOrigin: 900 });
    const resource = (type: 'before' | 'complete') =>
      JSON.stringify({ timestamp: 1, data: { mechanism: 'resource', type, id: 'p1' } });
    store.add(rec('network', resource('before')));
    clock = 1;
    store.add(rec('network', resource('complete')));
    store.add(rec('network', JSON.stringify({ mechanism: 'fetch', type: 'before', id: 'f1' })));
    expect(ring.size).toBe(3);
    const taken = ring.take(RING_MAX_AGE_MS + 10_000);
    expect(taken?.dropped).toBe(1); // the ordinary fetch row aged out
    expect(taken?.rows.length).toBe(2); // both rows of the resource pair crossed
    for (let i = 0; i < (taken?.rows.length ?? 0); i += 1) {
      expect(taken?.rows.get(i)).toContain('"mechanism":"resource"');
    }
  });

  describe('the envelope origin `o` (native drops every row without one)', () => {
    const originOf = (perf: unknown, opts: { now?: () => number; timeOrigin?: number } = {}) => {
      vi.stubGlobal('performance', perf);
      const { bridge, msgs } = recordingBridge();
      const store = createHostBridgeCaptureStore({ bridge, ...opts });
      store.add(rec('log', '"x"'));
      store.add(rec('log', '"y"'));
      vi.unstubAllGlobals();
      return msgs().map((m) => m.o);
    };

    it('is performance.timeOrigin when the engine has one, read once', () => {
      let reads = 0;
      const perf = {
        now: () => 5,
        get timeOrigin() {
          reads += 1;
          return 1_700_000_000_000;
        },
      };
      expect(originOf(perf)).toEqual([1_700_000_000_000, 1_700_000_000_000]);
      expect(reads).toBe(1);
    });

    it('falls back to the wall clock minus performance.now() when timeOrigin is missing, zero or not a number', () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      for (const timeOrigin of [undefined, 0, Number.NaN, 'x' as never]) {
        expect(originOf({ now: () => 5_000, timeOrigin })).toEqual([
          1_800_000_000_000 - 5_000,
          1_800_000_000_000 - 5_000,
        ]);
      }
    });

    it('is never an out-of-range date: the wall clock at creation replaces it', () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      expect(originOf({ now: () => 5_000, timeOrigin: 9e15 })).toEqual([
        1_800_000_000_000 - 5_000,
        1_800_000_000_000 - 5_000,
      ]);
    });

    it('an injected timeOrigin wins', () => {
      expect(originOf({ now: () => 5, timeOrigin: 1 }, { timeOrigin: 900 })).toEqual([900, 900]);
    });
  });
});
