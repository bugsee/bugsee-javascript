import { describe, expect, it, vi } from 'vitest';
import { createCaptureAggregator } from './capture-aggregator';
import { CaptureDataEntryBase } from './capture-data-entry';
import { createCaptureExporter } from './capture-exporter';
import type { CaptureDataEntry, CaptureStore, StoredEntry } from './contracts';
import { createMemoryCaptureStore } from './memory-capture-store';
import type { RequestContext } from './request-context';

function fakeStore() {
  const added: StoredEntry[] = [];
  const store: CaptureStore = {
    add: (r) => added.push(r),
    tick: vi.fn(),
    snapshot: vi.fn(() => ({
      stream: async function* () {},
      drainAll: async () => new Map(),
      release: () => {},
    })),
    clear: vi.fn(),
  };
  return { store, added };
}

describe('createCaptureAggregator', () => {
  it('serializes an entry and routes the record to the store', () => {
    const { store, added } = fakeStore();
    const e = new CaptureDataEntryBase('network', 1, { url: 'u' });
    createCaptureAggregator(store).addEntry(e);
    expect(added).toEqual([{ type: 'network', timestamp: 1, serialized: e.serialize() }]);
  });

  it('carries an anchor entry to the store as an out-of-band flag, not in the payload', () => {
    const { store, added } = fakeStore();
    const e = new CaptureDataEntryBase('replay', 1, { type: 4 }, true);
    createCaptureAggregator(store).addEntry(e);
    expect(added).toEqual([
      { type: 'replay', timestamp: 1, serialized: e.serialize(), anchor: true },
    ]);
    expect(added[0]?.serialized).not.toContain('anchor');
  });

  it('leaves the anchor flag off for an ordinary entry', () => {
    const { store, added } = fakeStore();
    createCaptureAggregator(store).addEntry(new CaptureDataEntryBase('log', 1, {}));
    expect(added[0]).not.toHaveProperty('anchor');
  });

  it("routes the entry's OWN serialize() output", () => {
    const { store, added } = fakeStore();
    const custom: CaptureDataEntry = {
      type: 'log',
      timestamp: 5,
      data: {},
      serialize: () => 'MARKER',
      deserialize: () => {},
    };
    createCaptureAggregator(store).addEntry(custom);
    expect(added[0]).toEqual({ type: 'log', timestamp: 5, serialized: 'MARKER' });
  });

  it('serializes and routes each entry of a batch, in order', () => {
    const { store, added } = fakeStore();
    const a = new CaptureDataEntryBase('log', 1, { a: 1 });
    const b = new CaptureDataEntryBase('network', 2, { b: 2 });
    createCaptureAggregator(store).addEntries([a, b]);
    expect(added).toEqual([
      { type: 'log', timestamp: 1, serialized: a.serialize() },
      { type: 'network', timestamp: 2, serialized: b.serialize() },
    ]);
  });

  it('clear delegates to store.clear', () => {
    const { store } = fakeStore();
    createCaptureAggregator(store).clear();
    expect(store.clear).toHaveBeenCalledTimes(1);
  });

  it('an entry whose serialize() throws goes to onError, never thrown into the caller (the interceptor)', () => {
    // The funnel is reached SYNCHRONOUSLY from interceptors (e.g. console.log(circularObj) → serialize →
    // JSON.stringify throws). Capture must NEVER throw into the app — report it + keep the funnel working.
    const { store, added } = fakeStore();
    const errors: unknown[] = [];
    const bad: CaptureDataEntry = {
      type: 'log',
      timestamp: 1,
      data: {},
      serialize: () => {
        throw new Error('circular');
      },
      deserialize: () => {},
    };
    const good = new CaptureDataEntryBase('log', 2, { ok: true });
    const agg = createCaptureAggregator(store, { onError: (e) => errors.push(e) });
    expect(() => agg.addEntry(bad)).not.toThrow();
    expect(errors.map((e) => (e as Error).message)).toEqual(['circular']);
    agg.addEntry(good); // the funnel still works after a bad entry
    expect(added).toEqual([{ type: 'log', timestamp: 2, serialized: good.serialize() }]);
  });

  it('addEntries isolates a throwing entry: the rest of the batch still routes, the error → onError', () => {
    const { store, added } = fakeStore();
    const errors: unknown[] = [];
    const a = new CaptureDataEntryBase('log', 1, { a: 1 });
    const bad: CaptureDataEntry = {
      type: 'log',
      timestamp: 2,
      data: {},
      serialize: () => {
        throw new Error('boom');
      },
      deserialize: () => {},
    };
    const c = new CaptureDataEntryBase('log', 3, { c: 3 });
    createCaptureAggregator(store, { onError: (e) => errors.push(e) }).addEntries([a, bad, c]);
    expect(added.map((r) => r.timestamp)).toEqual([1, 3]); // the bad entry skipped, a + c still routed
    expect(errors).toHaveLength(1);
  });

  it('without an onError, a throwing entry is silently swallowed (still never throws into the caller)', () => {
    const { store } = fakeStore();
    const bad: CaptureDataEntry = {
      type: 'log',
      timestamp: 1,
      data: {},
      serialize: () => {
        throw new Error('x');
      },
      deserialize: () => {},
    };
    expect(() => createCaptureAggregator(store).addEntry(bad)).not.toThrow(); // default no-op sink
  });
});

describe('createCaptureAggregator context stamping', () => {
  const log = (timestamp: number, data: unknown) =>
    new CaptureDataEntryBase('log', timestamp, data);

  it('stamps context_id from the active context into each entry payload (data + serialized record)', () => {
    const { store, added } = fakeStore();
    const ctx: RequestContext = { contextId: 'ctx-1' };
    const e = log(1, { message: 'hi' });
    createCaptureAggregator(store, { getContext: () => ctx }).addEntry(e);
    expect(e.data).toEqual({ message: 'hi', context_id: 'ctx-1' });
    expect(JSON.parse(added[0]?.serialized as string)).toEqual({
      timestamp: 1,
      data: { message: 'hi', context_id: 'ctx-1' },
    });
  });

  it('also stamps trace_id/span_id when the active context carries a trace', () => {
    const { store } = fakeStore();
    const ctx: RequestContext = {
      contextId: 'ctx-1',
      trace: {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
      },
    };
    const e = log(2, { url: 'u' });
    createCaptureAggregator(store, { getContext: () => ctx }).addEntry(e);
    expect(e.data).toEqual({
      url: 'u',
      context_id: 'ctx-1',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      span_id: '00f067aa0ba902b7',
    });
  });

  it('stamps onto a COPY — never mutates the caller’s data object (no leak to a shared source event)', () => {
    const { store } = fakeStore();
    const ctx: RequestContext = {
      contextId: 'ctx-1',
      trace: {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
      },
    };
    const original = { message: 'hi' };
    const e = log(1, original);
    createCaptureAggregator(store, { getContext: () => ctx }).addEntry(e);
    // The object the provider handed us (which a source emitter may broadcast to other subscribers, or
    // app code may still reference) stays clean — the correlation ids went onto a copy.
    expect(original).toEqual({ message: 'hi' });
    expect(e.data).not.toBe(original);
    expect(e.data).toEqual({
      message: 'hi',
      context_id: 'ctx-1',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      span_id: '00f067aa0ba902b7',
    });
  });

  it('does not stamp trace ids when the context has no active trace', () => {
    const { store } = fakeStore();
    const ctx: RequestContext = { contextId: 'ctx-1' };
    const e = log(1, { message: 'hi' });
    createCaptureAggregator(store, { getContext: () => ctx }).addEntry(e);
    expect(Object.keys(e.data as object)).toEqual(['message', 'context_id']);
  });

  it('does not stamp when no context is active (getContext returns undefined)', () => {
    const { store } = fakeStore();
    const e = log(1, { message: 'hi' });
    createCaptureAggregator(store, { getContext: () => undefined }).addEntry(e);
    expect(e.data).toEqual({ message: 'hi' });
  });

  it('does not stamp when no provider is wired (default) — byte-identical to today', () => {
    const { store, added } = fakeStore();
    const e = log(1, { message: 'hi' });
    createCaptureAggregator(store).addEntry(e);
    expect(e.data).toEqual({ message: 'hi' });
    expect(JSON.parse(added[0]?.serialized as string)).toEqual({
      timestamp: 1,
      data: { message: 'hi' },
    });
  });

  it('leaves non-object entry data (array / primitive / null) untouched and never throws', () => {
    const { store } = fakeStore();
    const ctx: RequestContext = { contextId: 'ctx-1' };
    const agg = createCaptureAggregator(store, { getContext: () => ctx });
    const arr = log(1, [1, 2, 3]);
    const prim = log(2, 'raw');
    const nul = log(3, null);
    agg.addEntry(arr);
    agg.addEntry(prim);
    agg.addEntry(nul);
    expect(arr.data).toEqual([1, 2, 3]);
    expect(prim.data).toBe('raw');
    expect(nul.data).toBeNull();
  });

  // Round 20: the context is the application's object. A field it broke (a throwing accessor, a revoked trace, a contextId that is
  // not a string) used to drop EVERY entry recorded in that request (route threw); now only the bad field is left out of the stamp.
  it('a context whose trace getter throws: the entry is kept, stamped with the id alone, nothing told', () => {
    const { store, added } = fakeStore();
    const errors: unknown[] = [];
    const ctx = Object.defineProperty({ contextId: 'ctx-1' }, 'trace', {
      get() {
        throw new Error('trace getter');
      },
    });
    const e = log(1, { message: 'hi' });
    createCaptureAggregator(store, {
      getContext: () => ctx as RequestContext,
      onError: (error) => errors.push(error),
    }).addEntry(e);
    expect(e.data).toEqual({ message: 'hi', context_id: 'ctx-1' });
    expect(added).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('a revoked context: the entry is kept unstamped', () => {
    const { store, added } = fakeStore();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const original = { message: 'hi' };
    const e = log(1, original);
    createCaptureAggregator(store, { getContext: () => proxy as RequestContext }).addEntry(e);
    expect(e.data).toBe(original); // nothing to stamp: not even copied
    expect(added).toHaveLength(1);
    expect(added[0]?.owner).toBeUndefined();
  });

  it('a contextId that is not a string is not stamped; a valid trace still is', () => {
    const { store } = fakeStore();
    const ctx = {
      contextId: { id: 1 },
      trace: {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
      },
    };
    const e = log(1, { message: 'hi' });
    createCaptureAggregator(store, { getContext: () => ctx as never }).addEntry(e);
    expect(e.data).toEqual({
      message: 'hi',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      span_id: '00f067aa0ba902b7',
    });
    expect(Object.keys(e.data as object)).toEqual(['message', 'trace_id', 'span_id']); // no `context_id: undefined`
  });

  it('an owner that is not a string, or cannot be read, routes nowhere', () => {
    const { store, added } = fakeStore();
    const owners = [
      { contextId: 'c', owner: 42 },
      Object.defineProperty({ contextId: 'c' }, 'owner', {
        get() {
          throw new Error('owner getter');
        },
      }),
    ];
    for (const ctx of owners) {
      createCaptureAggregator(store, { getContext: () => ctx as never }).addEntry(log(1, {}));
    }
    expect(added.map((s) => s.owner)).toEqual([undefined, undefined]);
    expect(added.every((s) => !('owner' in s))).toBe(true);
  });

  it('reads the context ONCE per entry (the stamp and the owner come from one read)', () => {
    const { store, added } = fakeStore();
    let calls = 0;
    createCaptureAggregator(store, {
      getContext: () => {
        calls += 1;
        return { contextId: `c${calls}`, owner: `o${calls}` } as RequestContext;
      },
    }).addEntry(log(1, { m: 1 }));
    expect(calls).toBe(1);
    expect(JSON.parse(added[0]?.serialized as string).data.context_id).toBe('c1');
    expect(added[0]?.owner).toBe('o1');
  });

  it('a getContext that throws: every entry is kept unstamped, never lost; the breakage is told ONCE', () => {
    // Told, not silent: a broken custom binding must be loud from launch (node launch.test pins it), and once: this runs per entry.
    const { store, added } = fakeStore();
    const errors: unknown[] = [];
    const broken = new Error('provider broken');
    const e = log(1, { message: 'hi' });
    const aggregator = createCaptureAggregator(store, {
      getContext: () => {
        throw broken;
      },
      onError: (error) => errors.push(error),
    });
    aggregator.addEntry(e);
    aggregator.addEntry(log(2, { message: 'again' }));
    expect(e.data).toEqual({ message: 'hi' });
    expect(added).toHaveLength(2);
    expect(errors).toEqual([broken]);
  });

  it('stamps every entry of a batch', () => {
    const { store } = fakeStore();
    const ctx: RequestContext = { contextId: 'ctx-1' };
    const a = log(1, { a: 1 });
    const b = new CaptureDataEntryBase('network', 2, { b: 2 });
    createCaptureAggregator(store, { getContext: () => ctx }).addEntries([a, b]);
    expect((a.data as Record<string, unknown>).context_id).toBe('ctx-1');
    expect((b.data as Record<string, unknown>).context_id).toBe('ctx-1');
  });
});

describe('createCaptureAggregator (exporter round-trip)', () => {
  it('round-trips entries through the in-memory store + exporter', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const aggregator = createCaptureAggregator(store);
    const exporter = createCaptureExporter(store);
    aggregator.addEntry(new CaptureDataEntryBase('log', 1, { m: 'hi' }));
    const out = await exporter.drain();
    expect(
      out.get('log')?.map((e) => ({ type: e.type, timestamp: e.timestamp, data: e.data })),
    ).toEqual([{ type: 'log', timestamp: 1, data: { m: 'hi' } }]);
    // The exporter snapshots (non-destructive): a second drain still sees the live data.
    expect((await exporter.drain()).get('log')).toHaveLength(1);
  });
});

// The tenant OWNER travels out-of-band.
//
// Durable Objects for different tenants share one isolate, one client and one capture ring, so an incident
// in one DO uploads every other DO's data (proven on real workerd).
// Partitioning the store needs an owner key AT WRITE TIME. It cannot be recovered from `context_id`: that is
// stamped INSIDE entry.data and then serialized, and StoredEntry deliberately keeps queryable fields
// out-of-band "so ordering/time-bounds need no deserialize" (contracts.ts). So `owner` rides alongside
// `type`/`timestamp`, never inside the payload.
describe('createCaptureAggregator — owner (tenant partitioning key)', () => {
  const ctx = (c: Partial<RequestContext> & { owner?: string }): RequestContext =>
    ({ contextId: 'c1', ...c }) as RequestContext;

  it('passes the active context owner to the store out-of-band', () => {
    const { store, added } = fakeStore();
    const aggregator = createCaptureAggregator(store, {
      getContext: () => ctx({ owner: 'tenant-A' }),
    });
    aggregator.addEntry(new CaptureDataEntryBase('log', 1, { message: 'hi' }));
    expect(added[0]?.owner).toBe('tenant-A');
  });

  it('leaves owner undefined when the context carries none (single-tenant path unchanged)', () => {
    const { store, added } = fakeStore();
    const aggregator = createCaptureAggregator(store, { getContext: () => ctx({}) });
    aggregator.addEntry(new CaptureDataEntryBase('log', 1, { message: 'hi' }));
    expect(added[0]?.owner).toBeUndefined();
  });

  it('leaves owner undefined when there is no context at all', () => {
    const { store, added } = fakeStore();
    createCaptureAggregator(store).addEntry(new CaptureDataEntryBase('log', 1, { message: 'hi' }));
    expect(added[0]?.owner).toBeUndefined();
  });

  it('does NOT leak the owner into the serialized payload', () => {
    // The payload is the wire; the owner is an internal routing key. Same reasoning that keeps interceptor
    // bookkeeping off the entry data.
    const { store, added } = fakeStore();
    const aggregator = createCaptureAggregator(store, {
      getContext: () => ctx({ owner: 'tenant-A' }),
    });
    aggregator.addEntry(new CaptureDataEntryBase('log', 1, { message: 'hi' }));
    expect(added[0]?.serialized).not.toContain('tenant-A');
    expect(added[0]?.serialized).toContain('c1'); // context_id still rides inside, as before
  });

  it('does NOT leak the owner into the payload when a trace is also active', () => {
    // Covers the trace-present branch of the stamp. Without this case a mutation that wrote the owner into
    // the payload alongside trace_id SURVIVED, because the trace-less context above never runs that branch.
    const { store, added } = fakeStore();
    const aggregator = createCaptureAggregator(store, {
      getContext: () =>
        ctx({
          owner: 'tenant-A',
          trace: {
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            spanId: '00f067aa0ba902b7',
            sampled: true,
          },
        }),
    });
    aggregator.addEntry(new CaptureDataEntryBase('log', 1, { message: 'hi' }));
    expect(added[0]?.serialized).not.toContain('tenant-A');
    expect(added[0]?.serialized).toContain('trace_id'); // the trace branch really did run
    expect(added[0]?.owner).toBe('tenant-A'); // still routed out-of-band
  });

  it('omits the owner KEY entirely when there is none, rather than setting it undefined', () => {
    // `{owner: undefined}` and `{}` read alike, so this pins the shape a persisting store would serialize.
    const { store, added } = fakeStore();
    createCaptureAggregator(store).addEntry(new CaptureDataEntryBase('log', 1, { message: 'hi' }));
    expect(Object.hasOwn(added[0] as object, 'owner')).toBe(false);
  });
});
