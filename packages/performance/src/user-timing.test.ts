import { describe, expect, it } from 'vitest';
import type { RecordChildSpanOptions, Span, TransactionWire } from './span';
import { applySpanFilter } from './span-filter';
import {
  flattenTransactionAttributes,
  normalizeTransactionAttributes,
} from './transaction-attributes';
import {
  collectUserTiming,
  MAX_USER_TIMING_NAME_LENGTH,
  MAX_USER_TIMING_SPANS,
  SDK_USER_TIMING_PREFIX,
} from './user-timing';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';

const entry = (over: Record<string, unknown>): PerformanceEntryLike =>
  ({ name: 'x', entryType: 'mark', startTime: 0, duration: 0, ...over }) as never;

const pending: Record<string, PerformanceEntryLike[]> = { mark: [], measure: [] };

function setup(supported = ['mark', 'measure']) {
  const observers: {
    type?: string;
    buffered?: boolean;
    disconnected: boolean;
    emit(e: PerformanceEntryLike[]): void;
  }[] = [];
  class FakePO {
    static supportedEntryTypes = supported;
    o: (typeof observers)[number];
    constructor(cb: (l: { getEntries(): PerformanceEntryLike[] }) => void) {
      this.o = {
        disconnected: false,
        emit: (e) => cb({ getEntries: () => e }),
      };
      observers.push(this.o);
    }
    observe(opts: { type: string; buffered?: boolean }) {
      this.o.type = opts.type;
      this.o.buffered = opts.buffered;
    }
    disconnect() {
      this.o.disconnected = true;
    }
    takeRecords() {
      return pending[this.o.type ?? '']?.splice(0) ?? [];
    }
  }
  const env: WebVitalsEnv = {
    PerformanceObserver: FakePO as never,
    performance: { timeOrigin: 1_000_000, now: () => 5 } as never,
    queueMicrotask: (cb) => cb(),
  };
  const recorded: { op: string; o: RecordChildSpanOptions }[] = [];
  const span = {
    recordChildSpan: (op: string, o: RecordChildSpanOptions) => recorded.push({ op, o }),
  } as unknown as Span;
  const emit = (type: string, e: PerformanceEntryLike[]) =>
    observers.find((o) => o.type === type)?.emit(e);
  return { env, span, recorded, emit, observers };
}

describe('collectUserTiming', () => {
  it('observes mark + measure buffered and records a measure as a span over its window', () => {
    const { env, span, recorded, emit, observers } = setup();
    collectUserTiming(env, span);
    expect(observers.map((o) => [o.type, o.buffered])).toEqual([
      ['mark', true],
      ['measure', true],
    ]);
    emit('measure', [
      entry({ name: 'checkout', entryType: 'measure', startTime: 100, duration: 50 }),
    ]);
    expect(recorded).toEqual([
      {
        op: 'user_timing.measure',
        o: { startTimestampMs: 1_000_100, endTimestampMs: 1_000_150, description: 'checkout' },
      },
    ]);
  });

  it('records a mark as a zero-duration span even if the entry carries a duration', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span);
    emit('mark', [entry({ name: 'ready', startTime: 40, duration: 9 })]);
    expect(recorded).toEqual([
      {
        op: 'user_timing.mark',
        o: { startTimestampMs: 1_000_040, endTimestampMs: 1_000_040, description: 'ready' },
      },
    ]);
  });

  it('excludes the SDK own entries by name prefix (marks and measures), keeps look-alikes', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span);
    emit('mark', [
      entry({ name: `${SDK_USER_TIMING_PREFIX}start` }),
      entry({ name: 'bugsee' }),
      entry({ name: 'my-bugsee:x' }),
    ]);
    emit('measure', [entry({ name: `${SDK_USER_TIMING_PREFIX}m`, entryType: 'measure' })]);
    expect(recorded.map((r) => r.o.description)).toEqual(['bugsee', 'my-bugsee:x']);
  });

  it('clamps a negative measure duration so end is never before start', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span);
    emit('measure', [entry({ name: 'neg', entryType: 'measure', startTime: 200, duration: -100 })]);
    expect(recorded[0]?.o).toMatchObject({
      startTimestampMs: 1_000_200,
      endTimestampMs: 1_000_200,
    });
  });

  it('bounds the entry name', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span);
    emit('mark', [entry({ name: 'n'.repeat(5000) })]);
    expect(recorded[0]?.o.description?.length).toBe(MAX_USER_TIMING_NAME_LENGTH);
  });

  it('caps the total count per transaction across both types', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span);
    const many = Array.from({ length: MAX_USER_TIMING_SPANS + 20 }, (_, i) =>
      entry({ name: `m${i}` }),
    );
    emit('mark', many);
    expect(recorded).toHaveLength(MAX_USER_TIMING_SPANS);
    emit('measure', [entry({ name: 'late', entryType: 'measure' })]);
    expect(recorded).toHaveLength(MAX_USER_TIMING_SPANS);
  });

  it('does not count SDK-excluded entries toward the cap', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span);
    emit('mark', [
      ...Array.from({ length: 50 }, () => entry({ name: `${SDK_USER_TIMING_PREFIX}a` })),
      ...Array.from({ length: MAX_USER_TIMING_SPANS }, (_, i) => entry({ name: `k${i}` })),
    ]);
    expect(recorded).toHaveLength(MAX_USER_TIMING_SPANS);
  });

  it('strips detail by default (and when includeDetail is false)', () => {
    const { env, span, recorded, observers } = setup();
    collectUserTiming(env, span);
    collectUserTiming(env, span, { includeDetail: false });
    for (const o of observers.filter((x) => x.type === 'mark')) {
      o.emit([entry({ name: 'a', detail: { email: 'a@b.c' } })]);
    }
    expect(recorded).toHaveLength(2); // both collectors saw the entry
    for (const r of recorded) expect(r.o.attributes).toBeUndefined();
    expect(JSON.stringify(recorded)).not.toContain('a@b.c');
  });

  it('passes the raw detail only when opted in; drops null/undefined detail', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span, { includeDetail: true });
    emit('mark', [
      entry({ name: 'd', detail: { step: 2 } }),
      entry({ name: 'nul', detail: null }),
      entry({ name: 'undef' }),
    ]);
    const attrs = (n: string) => recorded.find((r) => r.o.description === n)?.o.attributes;
    expect(attrs('d')).toEqual({ 'user_timing.detail': { step: 2 } });
    expect(attrs('nul')).toBeUndefined();
    expect(attrs('undef')).toBeUndefined();
  });

  it('a detail goes through the extension redaction + bounding pipeline (password redacted, cycles/huge safe)', () => {
    const { env, span, recorded, emit } = setup();
    collectUserTiming(env, span, { includeDetail: true });
    const circular: Record<string, unknown> = { ok: 1 };
    circular.self = circular;
    emit('mark', [
      entry({ name: 'a', detail: { password: 'hunter2', token: 't0k', step: 2 } }),
      entry({ name: 'b', detail: circular }),
      entry({ name: 'c', detail: 'x'.repeat(100_000) }),
    ]);
    const root = {
      traceId: 't',
      spanId: 'r',
      name: 'n',
      operation: 'pageload',
      status: 'OK',
      sampled: true,
      startTimestampMs: 0,
      isSnapshot: false,
      spans: recorded.map((r, i) => ({
        spanId: `s${i}`,
        operation: r.op,
        status: 'OK',
        startTimestampMs: 0,
        endTimestampMs: 0,
        durationNanos: 0,
        description: r.o.description,
        attributes: r.o.attributes,
      })),
    } as unknown as TransactionWire;
    const out = flattenTransactionAttributes(
      applySpanFilter(
        normalizeTransactionAttributes(root),
        null,
        () => {},
        true,
      ) as TransactionWire,
    );
    const json = JSON.stringify(out);
    expect(json).not.toContain('hunter2');
    expect(json).not.toContain('t0k');
    expect(json).toContain('\\"step\\":2');
    expect(json).toContain('<redacted>');
    expect(json.length).toBeLessThan(50_000);
  });

  it('stop() drains recorded-but-undelivered entries per type before disconnecting', () => {
    const { env, span, recorded } = setup();
    const stop = collectUserTiming(env, span);
    pending.measure?.push(entry({ name: 'late', entryType: 'measure', startTime: 4, duration: 2 }));
    pending.mark?.push(entry({ name: 'm', startTime: 9, duration: 7 }));
    stop();
    expect(recorded).toEqual([
      {
        op: 'user_timing.mark',
        o: { startTimestampMs: 1_000_009, endTimestampMs: 1_000_009, description: 'm' },
      },
      {
        op: 'user_timing.measure',
        o: { startTimestampMs: 1_000_004, endTimestampMs: 1_000_006, description: 'late' },
      },
    ]);
  });

  it('stop() disconnects both observers; unsupported types are a safe no-op', () => {
    const a = setup();
    const stop = collectUserTiming(a.env, a.span);
    stop();
    expect(a.observers.every((o) => o.disconnected)).toBe(true);
    const b = setup([]);
    expect(() => collectUserTiming(b.env, b.span)()).not.toThrow();
    expect(b.observers).toHaveLength(0);
  });

  it('works when only one type is supported', () => {
    const { env, span, recorded, emit } = setup(['measure']);
    collectUserTiming(env, span);
    emit('measure', [entry({ name: 'only', entryType: 'measure', duration: 1 })]);
    expect(recorded).toHaveLength(1);
  });
});
