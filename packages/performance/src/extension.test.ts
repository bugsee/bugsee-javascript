import {
  type BugseeClient,
  type CaptureAggregator,
  type CaptureDataEntry,
  type CaptureProvider,
  type Clock,
  ClockToken,
  createFilterStore,
  type FilterStore,
  FiltersToken,
  type OperationDispatcher,
  type OptionsContainer,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { createSingleSlotActiveSpanStore } from './active-span-store';
import type { PerformanceApi } from './controller';
import { cpuNowMs } from './cpu-clock.test-helper';
import { createPerformanceExtension } from './extension';
import type { TransactionWire } from './span';
import { createTransactionStore } from './transaction-store';

/** The runtime's process, structurally: only what a test listening for an unhandled rejection needs (no Node types here). */
type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};

/** A macrotask later, through the runtime's timer (no Node or DOM types here). */
const later = (ms: number): Promise<void> =>
  new Promise((resolve) =>
    (globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }).setTimeout(
      resolve,
      ms,
    ),
  );

const externalWire = (over: Partial<TransactionWire> = {}): TransactionWire => ({
  traceId: 'ext',
  spanId: 's0',
  name: 'app.start',
  operation: 'startup',
  status: 'OK',
  sampled: true,
  startTimestampMs: 7,
  isSnapshot: false,
  spans: [],
  ...over,
});

const fixedClock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };
const enabledOptions: OptionsContainer = { get: (_k, fallback) => fallback, has: () => false };

function fakeClient(filters?: FilterStore) {
  const registered = new Map<string, unknown>();
  const providers: CaptureProvider[] = [];
  const captured: CaptureDataEntry[] = [];
  const aggregator: CaptureAggregator = {
    addEntry: (e) => void captured.push(e),
    addEntries: (es) => void captured.push(...es),
    clear: () => {
      captured.length = 0;
    },
  };
  const client = {
    getService: (token: unknown) =>
      token === ClockToken ? fixedClock : token === FiltersToken ? filters : undefined,
    registerExt: (name: string, api: unknown) => registered.set(name, api),
    // Mirror the capture coordinator's post-launch path: an added provider is init'd + started now.
    addCaptureProvider: (p: CaptureProvider) => {
      providers.push(p);
      p.init({ operations: {} as OperationDispatcher, captureAggregator: aggregator });
      p.start(enabledOptions);
    },
  } as unknown as BugseeClient;
  return {
    client,
    registered,
    providers,
    captured,
    ext: () => registered.get('performance') as PerformanceApi,
  };
}

describe('createPerformanceExtension', () => {
  it('is named "performance", owns a store, and has a callable no-op stop()', () => {
    const extension = createPerformanceExtension();
    expect(extension.name).toBe('performance');
    expect(extension.store.size()).toBe(0);
    expect(() => extension.stop()).not.toThrow();
  });

  it('setup registers a working ext("performance") API backed by the extension store + injected clock', () => {
    const extension = createPerformanceExtension();
    const { client, registered, ext } = fakeClient();
    extension.setup(client);
    expect(registered.has('performance')).toBe(true);
    const txn = ext().startTransaction({ name: 'T', operation: 'op' });
    expect(ext().getActiveSpan()).toBe(txn);
    txn.finish('OK');
    // the finished transaction lands in the extension's own store
    expect(extension.store.drain()).toHaveLength(1);
  });

  it('adds a `performance` capture provider that routes finished transactions into the capture ring', () => {
    const extension = createPerformanceExtension();
    const { client, providers, captured, ext } = fakeClient();
    extension.setup(client);
    expect(providers.map((p) => p.name)).toContain('performance');
    ext().startTransaction({ name: 'ring', operation: 'op' }).finish('OK');
    // The same finished transaction reaches BOTH the store (continuous upload) and the capture ring.
    expect(extension.store.drain()).toHaveLength(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.type).toBe('performance');
    expect(captured[0]?.data).toMatchObject({ name: 'ring' });
  });

  it('recordExternal dual-writes an externally-finished transaction to BOTH the store and the capture ring', () => {
    const extension = createPerformanceExtension();
    const { client, captured } = fakeClient();
    extension.setup(client);
    const wire = externalWire({ name: 'consumed-otel' });
    extension.recordExternal(wire);
    // continuous /v2 upload buffer …
    expect(extension.store.drain()).toEqual([wire]);
    // … AND the incident-bundle capture ring (so app.start / consumed OTel reach performance.json too).
    expect(captured).toHaveLength(1);
    expect(captured[0]?.type).toBe('performance');
    expect(captured[0]?.data).toBe(wire);
    expect(captured[0]?.timestamp).toBe(7); // the transaction's start
  });

  it('recordExternal before setup buffers to the store only (no provider yet — safe no-op on the ring)', () => {
    const extension = createPerformanceExtension();
    expect(() => extension.recordExternal(externalWire())).not.toThrow();
    expect(extension.store.size()).toBe(1);
  });

  it('stamps transactions with the configured app version/build', () => {
    const extension = createPerformanceExtension({ appVersion: '2.0', appBuild: 'b9' });
    const { client, ext } = fakeClient();
    extension.setup(client);
    ext().startTransaction({ name: 'T', operation: 'op' }).finish();
    expect(extension.store.drain()[0]).toMatchObject({ appVersion: '2.0', appBuild: 'b9' });
  });

  it('applies the injected sampler (head sampling)', () => {
    const extension = createPerformanceExtension({ sampler: () => false });
    const { client, ext } = fakeClient();
    extension.setup(client);
    const txn = ext().startTransaction({ name: 'T', operation: 'op' });
    expect(txn.isSampled()).toBe(false);
    txn.finish();
    expect(extension.store.size()).toBe(0); // unsampled → not buffered
  });

  it('uses an injected store when provided (so the launch can wire its drains)', () => {
    const store = createTransactionStore();
    const extension = createPerformanceExtension({ store });
    expect(extension.store).toBe(store);
    const { client, ext } = fakeClient();
    extension.setup(client);
    ext().startTransaction({ name: 'T', operation: 'op' }).finish();
    expect(store.size()).toBe(1);
  });

  it('honours maxTransactions on its default store', () => {
    const extension = createPerformanceExtension({ maxTransactions: 1 });
    const { client, ext } = fakeClient();
    extension.setup(client);
    ext().startTransaction({ name: 'a', operation: 'op' }).finish();
    ext().startTransaction({ name: 'b', operation: 'op' }).finish();
    expect(extension.store.size()).toBe(1); // bounded to 1 → only the newest kept
    expect(extension.store.drain()[0]).toMatchObject({ name: 'b' });
  });

  it('threads an injected activeSpanStore into the registered controller', () => {
    const activeSpanStore = createSingleSlotActiveSpanStore();
    const extension = createPerformanceExtension({ activeSpanStore });
    const { client, ext } = fakeClient();
    extension.setup(client);
    const txn = ext().startTransaction({ name: 'T', operation: 'op' });
    expect(activeSpanStore.get()).toBe(txn); // the start went through the injected store…
    expect(ext().getActiveSpan()).toBe(txn); // …and reads come back out of it
    txn.finish();
    expect(activeSpanStore.get()).toBeUndefined();
  });

  it('threads onError through to the controller so a broken store is reportable (R-3)', () => {
    const broken = (): never => {
      throw new Error('custom store broken');
    };
    const onError = vi.fn();
    const extension = createPerformanceExtension({
      activeSpanStore: { get: broken, set: broken, clear: broken },
      onError,
    });
    const { client, ext } = fakeClient();
    extension.setup(client);
    ext().startTransaction({ name: 'T', operation: 'op' });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'custom store broken' }),
    );
  });
});

describe('createPerformanceExtension — the span filter reaches CONSUMED spans', () => {
  it('scrubs a consumed OTel span attribute before either sink sees it', () => {
    // The whole point of the seam. `recordExternal` is the path a consumed OpenTelemetry span takes, and
    // `@opentelemetry/instrumentation-pg` puts the executed SQL — literals included — on `db.statement`.
    // Before this, every attribute went through verbatim with no way to reach it.
    const filters = createFilterStore(() => {});
    filters.span = (span) =>
      span.attributes?.['db.statement'] === undefined
        ? span
        : { ...span, attributes: { ...span.attributes, 'db.statement': '<redacted>' } };
    const { client, captured } = fakeClient(filters);
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    extension.recordExternal({
      traceId: 't',
      spanId: 's',
      name: 'pg.query',
      operation: 'db',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      endTimestampMs: 2,
      isSnapshot: false,
      attributes: { 'db.statement': "SELECT * FROM users WHERE email = 'a@b.com'" },
      spans: [],
    });
    // BOTH sinks: the continuous-upload store …
    expect(extension.store.drain()[0]?.attributes?.['db.statement']).toBe('<redacted>');
    // … and the incident-bundle capture ring, which is a separate write.
    expect(JSON.stringify(captured)).toContain('<redacted>');
    expect(JSON.stringify(captured)).not.toContain('a@b.com');
  });

  it('drops a consumed span whose filter THREW, and reports it once', () => {
    // Same rule as every other filter: a filter that threw cannot be assumed to have scrubbed anything,
    // so the span is dropped rather than shipped with whatever it was meant to remove still on it.
    const onError = vi.fn();
    const filters = createFilterStore(onError);
    filters.span = () => {
      throw new Error('bad filter');
    };
    const { client, captured } = fakeClient(filters);
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    extension.recordExternal({
      traceId: 't',
      spanId: 's',
      name: 'pg.query',
      operation: 'db',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      attributes: { 'db.statement': 'SELECT 1' },
      spans: [],
    });
    expect(extension.store.drain()).toEqual([]);
    expect(captured).toEqual([]);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('drops a consumed span the filter rejects, from both sinks', () => {
    const filters = createFilterStore(() => {});
    filters.span = () => null;
    const { client, captured } = fakeClient(filters);
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    extension.recordExternal({
      traceId: 't',
      spanId: 's',
      name: 'pg.query',
      operation: 'db',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    });
    expect(extension.store.drain()).toEqual([]);
    expect(captured).toEqual([]);
  });
});

describe('createPerformanceExtension — nested (AnyValue) attributes: redact as a tree, then flatten', () => {
  const external = (attributes: Record<string, unknown>) => ({
    traceId: 't',
    spanId: 's',
    name: 'req',
    operation: 'http',
    status: 'OK' as const,
    sampled: true,
    startTimestampMs: 1,
    endTimestampMs: 2,
    isSnapshot: false,
    attributes,
    spans: [],
  });

  it('redacts nested sensitive keys by DEFAULT and only then stringifies, in both sinks', () => {
    const { client, captured } = fakeClient(createFilterStore(() => {}));
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    extension.recordExternal(
      external({
        user: { name: 'ann', password: 'hunter2', authorization: 'Bearer abc' },
        'http.request.headers': { cookie: 'sid=1', accept: 'x' },
      }),
    );
    const stored = extension.store.drain()[0]?.attributes as Record<string, unknown>;
    expect(JSON.parse(stored.user as string)).toEqual({
      name: 'ann',
      password: '<redacted>',
      authorization: '<redacted>',
    });
    expect(JSON.parse(stored['http.request.headers'] as string)).toEqual({
      cookie: '<redacted>',
      accept: 'x',
    });
    for (const sink of [JSON.stringify(stored), JSON.stringify(captured)]) {
      expect(sink).not.toContain('hunter2');
      expect(sink).not.toContain('Bearer abc');
      expect(sink).not.toContain('sid=1');
    }
  });

  it('hands an integrator span filter the TREE, and still flattens whatever it returns', () => {
    const filters = createFilterStore(() => {});
    let seen: unknown;
    filters.span = (span) => {
      seen = span.attributes?.ctx;
      return span;
    };
    const { client } = fakeClient(filters);
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    extension.recordExternal(external({ ctx: { a: { b: 1 } } }));
    expect(seen).toEqual({ a: { b: 1 } });
    expect(extension.store.drain()[0]?.attributes?.ctx).toBe('{"a":{"b":1}}');
  });

  it('flattens before the sinks even when the sanitizer is switched off', () => {
    const { client } = fakeClient(createFilterStore(() => {}));
    const extension = createPerformanceExtension({ sanitizeSpans: false });
    extension.setup(client as unknown as BugseeClient);
    extension.recordExternal(external({ ctx: { k: [1, 'a'] } }));
    expect(extension.store.drain()[0]?.attributes?.ctx).toBe('{"k":[1,"a"]}');
  });
});

describe("createPerformanceExtension — raw attribute values on the SDK's own spans are bounded too", () => {
  const dag = (levels: number, fanout: number): unknown => {
    let node: unknown = { leaf: 'v' };
    for (let i = 0; i < levels; i++) {
      const level: Record<string, unknown> = {};
      for (let j = 0; j < fanout; j++) level[`k${j}`] = node;
      node = level;
    }
    return node;
  };
  const hostile = () => {
    const cyc: Record<string, unknown> = { password: 'hunter2' };
    for (let j = 0; j < 3; j++) cyc[`k${j}`] = cyc;
    return {
      dag: dag(14, 3),
      cyc,
      thrower: {
        ok: 1,
        get boom(): never {
          throw new Error('getter');
        },
      },
    };
  };

  // The point of the timing checks below is to catch a RUNAWAY walk (a 3 GB byte-array walk, an exponential DAG), which
  // takes minutes or exhausts memory, not to benchmark. A 2 s bound failed on a loaded shared runner at 2044 ms (#307), so
  // the budget is generous; the real assertions are on the BOUNDED result (length caps, redaction) that follow.
  const RUNAWAY_WALK_MS = 30_000;

  it('setAttribute with a DAG, a cycle and a throwing getter finishes fast and keeps the transaction', () => {
    const { client, ext, captured } = fakeClient(createFilterStore(() => {}));
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    const txn = ext().startTransaction({ name: 'T', operation: 'op' });
    for (const [k, v] of Object.entries(hostile())) txn.setAttribute(k, v);
    const started = cpuNowMs();
    txn.finish('OK');
    expect(cpuNowMs() - started).toBeLessThan(RUNAWAY_WALK_MS);
    const stored = extension.store.drain();
    expect(stored).toHaveLength(1);
    const attrs = stored[0]?.attributes as Record<string, string>;
    expect(typeof attrs.dag).toBe('string');
    expect(attrs.cyc).toContain('[Circular]');
    expect(attrs.cyc).not.toContain('hunter2');
    expect(attrs.thrower).toContain('[Unreadable]');
    expect(JSON.stringify(captured)).not.toContain('hunter2');
  });

  it('a 20 MB byte array set natively becomes a bounded base64 string, not a 3 GB walk', () => {
    const { client, ext } = fakeClient(createFilterStore(() => {}));
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    const started = cpuNowMs();
    ext()
      .startTransaction({ name: 'T', operation: 'op' })
      .setAttribute('buf', new Uint8Array(20 * 1024 * 1024))
      .setAttribute(
        'wide',
        Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i])),
      )
      .finish('OK');
    expect(cpuNowMs() - started).toBeLessThan(RUNAWAY_WALK_MS);
    const attrs = extension.store.drain()[0]?.attributes as Record<string, string>;
    expect(attrs.buf?.length).toBeLessThanOrEqual(8192);
    expect(attrs.wide?.length).toBeLessThanOrEqual(8192);
  });

  it('recordExternal and recordChildSpan-style raw attributes get the same treatment', () => {
    const { client } = fakeClient(createFilterStore(() => {}));
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    const raw = hostile();
    extension.recordExternal({
      ...externalWire(),
      attributes: raw,
      spans: [
        {
          spanId: 'c',
          operation: 'child',
          status: 'OK',
          startTimestampMs: 1,
          attributes: { cyc: raw.cyc },
        },
      ],
    });
    const stored = extension.store.drain()[0];
    expect(stored?.attributes?.thrower).toContain('[Unreadable]');
    expect(stored?.spans[0]?.attributes?.cyc).not.toContain('hunter2');
  });

  it('hands an integrator span filter a TREE even for a raw SDK value', () => {
    const filters = createFilterStore(() => {});
    let seen: unknown;
    filters.span = (span) => {
      seen = span.attributes?.ctx;
      return span;
    };
    const { client, ext } = fakeClient(filters);
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    ext().startTransaction({ name: 'T', operation: 'op' }).setAttribute('ctx', cyc).finish('OK');
    expect(seen).toEqual({ a: 1, self: '[Circular]' });
  });
});

describe('createPerformanceExtension — a statement CUT by a length cap still has its literals redacted', () => {
  const doc = Array.from(
    { length: 4000 },
    (_, i) => `patient${i}@clinic.example;hypertension`,
  ).join('\n');
  const sql = `INSERT INTO records (doc) VALUES ('${doc}')`;
  const leaked = (value: unknown): number =>
    (JSON.stringify(value).match(/@clinic\.example/g) ?? []).length;
  const run = (attributes: Record<string, unknown>, viaSdk = false) => {
    const { client, ext } = fakeClient(createFilterStore(() => {}));
    const extension = createPerformanceExtension();
    extension.setup(client as unknown as BugseeClient);
    if (viaSdk) {
      const txn = ext().startTransaction({ name: 'T', operation: 'op' });
      for (const [k, v] of Object.entries(attributes)) txn.setAttribute(k, v);
      txn.finish('OK');
    } else {
      extension.recordExternal({
        traceId: 't',
        spanId: 's',
        name: 'q',
        operation: 'db',
        status: 'OK',
        sampled: true,
        startTimestampMs: 1,
        endTimestampMs: 2,
        isSnapshot: false,
        attributes,
        spans: [],
      });
    }
    return extension.store.drain()[0]?.attributes as Record<string, unknown>;
  };

  it('scalar statement, recordExternal path', () => {
    expect(sql.length).toBeGreaterThan(100_000);
    expect(leaked(run({ 'db.statement': sql }))).toBe(0);
  });

  it('scalar statement, SDK setAttribute path', () => {
    expect(leaked(run({ 'db.statement': sql }, true))).toBe(0);
  });

  it('statement carried in a map, and db.query.text as an array', () => {
    const out = run({ 'db.statement': { text: sql }, 'db.query.text': [sql, sql] });
    expect(leaked(out)).toBe(0);
  });

  it('a nested map under a non-statement key that holds a statement-keyed member', () => {
    expect(leaked(run({ wrapper: { 'db.statement': sql } }))).toBe(0);
  });
});

// `sanitizeSpans?? true` let `0`, `''`, `'false'` (anything not nullish) DISABLE the built-in span
// sanitizer. It PROTECTS, so an invalid value keeps it ON and is reported; only boolean `false` opts out.
describe('createPerformanceExtension — sanitizeSpans is fail-on', () => {
  it('the invalid-value report told to an onError that REJECTS leaves no rejection unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    const proc = (globalThis as unknown as { process: UnhandledHost }).process;
    proc.on('unhandledRejection', listen);
    try {
      let told = 0;
      // a plain async function: a `vi.fn` would attach its own handlers to the promise it returns
      const onError = async (): Promise<void> => {
        told++;
        throw new Error('sink rejects');
      };
      createPerformanceExtension({ sanitizeSpans: 'no' as never, onError });
      await later(20);
      expect(told).toBeGreaterThanOrEqual(1);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listen);
    }
  });

  const SQL = "SELECT * FROM users WHERE email = 'a@b.com'";
  const run = (sanitizeSpans: unknown, onError = vi.fn()) => {
    const { client } = fakeClient(createFilterStore(() => {}));
    const extension = createPerformanceExtension({
      sanitizeSpans: sanitizeSpans as never,
      onError,
    });
    extension.setup(client as unknown as BugseeClient);
    extension.recordExternal({
      traceId: 't',
      spanId: 's',
      name: 'pg.query',
      operation: 'db',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      endTimestampMs: 2,
      isSnapshot: false,
      attributes: { 'db.statement': SQL },
      spans: [],
    });
    return { statement: extension.store.drain()[0]?.attributes?.['db.statement'], onError };
  };

  it.each([
    0,
    '',
    'false',
    'true',
    1,
    null,
  ])('sanitizeSpans=%j keeps the sanitizer ON and reports once', (bad) => {
    const { statement, onError } = run(bad);
    expect(String(statement)).not.toContain('a@b.com');
    const messages = onError.mock.calls.map((c) => String((c[0] as Error).message));
    expect(messages.filter((m) => m.startsWith('sanitizeSpans must be a boolean'))).toHaveLength(1);
  });

  it('a value String() cannot format (a null-prototype object) keeps the sanitizer ON and is reported, never thrown', () => {
    const { statement, onError } = run(Object.create(null));
    expect(String(statement)).not.toContain('a@b.com');
    expect(onError.mock.calls.map((c) => String((c[0] as Error).message))).toEqual([
      'sanitizeSpans must be a boolean (got [object Object]); using true',
    ]);
  });

  it('true and absent sanitize silently; boolean false opts out silently', () => {
    for (const on of [true, undefined]) {
      const { statement, onError } = run(on);
      expect(String(statement)).not.toContain('a@b.com');
      expect(onError).not.toHaveBeenCalled();
    }
    const off = run(false);
    expect(off.statement).toBe(SQL);
    expect(off.onError).not.toHaveBeenCalled();
  });

  it('a throwing onError does not break the extension or switch the sanitizer off', () => {
    const { statement } = run(
      0,
      vi.fn(() => {
        throw new Error('sink');
      }),
    );
    expect(String(statement)).not.toContain('a@b.com');
  });
});

describe('createPerformanceExtension — session.id correlation', () => {
  const SESSION = '8f14e45f-ceea-4e67-a9b0-6f2a1b3c4d5e';

  it('stamps session.id on a finished transaction and its child spans, in BOTH sinks, un-redacted (default sanitizer on)', () => {
    const extension = createPerformanceExtension({ sessionId: () => SESSION });
    const { client, ext, captured } = fakeClient();
    extension.setup(client);
    const txn = ext().startTransaction({ name: 'T', operation: 'op' });
    txn.startChildSpan('http.client').finish();
    txn.finish();
    const [wire] = extension.store.drain();
    expect(wire?.attributes?.['session.id']).toBe(SESSION);
    expect(wire?.spans[0]?.attributes?.['session.id']).toBe(SESSION);
    const entry = captured.find((e) => JSON.stringify(e).includes('http.client'));
    expect(entry).toBeDefined();
    const text = JSON.stringify(entry);
    // The capture ring holds the same wire: the root and the child each carry it (two occurrences).
    expect(text.split(`"session.id":"${SESSION}"`).length - 1).toBe(2);
  });

  it('stamps an externally recorded transaction too', () => {
    const extension = createPerformanceExtension({ sessionId: () => SESSION });
    const { client } = fakeClient();
    extension.setup(client);
    extension.recordExternal(externalWire());
    expect(extension.store.drain()[0]?.attributes?.['session.id']).toBe(SESSION);
  });

  it('reads the id lazily, at finish time, not at construction', () => {
    let id = 'first';
    const extension = createPerformanceExtension({ sessionId: () => id });
    const { client, ext } = fakeClient();
    extension.setup(client);
    const txn = ext().startTransaction({ name: 'T', operation: 'op' });
    id = 'second'; // changed AFTER the transaction started: only a finish-time read sees it
    txn.finish();
    expect(extension.store.drain()[0]?.attributes?.['session.id']).toBe('second');
  });

  it('replaces an app-set session.id with the SDK one, even though the sanitizer would redact it', () => {
    const extension = createPerformanceExtension({ sessionId: () => SESSION });
    const { client } = fakeClient();
    extension.setup(client);
    extension.recordExternal(
      externalWire({
        attributes: { 'session.id': 'app-owned' },
        spans: [
          {
            spanId: 'c1',
            operation: 'x',
            status: 'OK',
            startTimestampMs: 1,
            attributes: { 'session.id': 'app-child' },
          },
        ],
      }),
    );
    const [wire] = extension.store.drain();
    expect(wire?.attributes?.['session.id']).toBe(SESSION);
    expect(wire?.spans[0]?.attributes?.['session.id']).toBe(SESSION);
  });

  it('writes no session.id when none is configured', () => {
    const extension = createPerformanceExtension({});
    const { client } = fakeClient();
    extension.setup(client);
    extension.recordExternal(externalWire());
    expect(extension.store.drain()[0]?.attributes?.['session.id']).toBeUndefined();
  });

  it('a throwing or non-string provider never loses the transaction', () => {
    for (const sessionId of [
      () => {
        throw new Error('boom');
      },
      () => '',
      () => 5 as unknown as string,
    ]) {
      const extension = createPerformanceExtension({ sessionId });
      const { client } = fakeClient();
      extension.setup(client);
      extension.recordExternal(externalWire());
      const [wire] = extension.store.drain();
      expect(wire).toBeDefined();
      expect(wire?.attributes?.['session.id']).toBeUndefined();
    }
  });
});
