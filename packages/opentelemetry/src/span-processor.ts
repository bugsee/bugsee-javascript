import { neverThrow, readCallerOptions } from '@bugsee/core';
import { normalizeAttributes, type TransactionWire } from '@bugsee/performance';
import type { ConsumedSpan } from './from-otlp';
import { createTraceAssembler } from './trace-assembler';

// The consume bridge — a Bugsee SpanProcessor the user registers on their OTel TracerProvider.
// `onEnd(readableSpan)` normalizes the span and feeds the trace assembler, which emits one Bugsee
// transaction per trace (root-end policy). STRUCTURAL types (no @opentelemetry/* import) — robust to OTel
// SDK version churn (1.x `parentSpanId` vs 2.x `parentSpanContext`) and keeps the package install-lean;
// @opentelemetry/api + the SDK (sdk-trace-base on OTel 1.x/2.x, sdk-trace on 3.x, which removed the former)
// are declared as OPTIONAL peer deps (a consumer needs them for their TracerProvider; produce-only users
// do not). The returned object is structurally assignable to OTel's
// `SpanProcessor`.

/** OTel `HrTime`: `[seconds, nanoseconds]` since the epoch. */
export type HrTime = [number, number];

/** The OTel `SpanContext` subset we read. */
export interface SpanContextLike {
  traceId: string;
  spanId: string;
  /** Set by OTel 2.x when the parent was propagated from a remote process. */
  isRemote?: boolean;
}

/** The OTel `ReadableSpan` subset we read (covering SDK 1.x and 2.x parent shapes). */
export interface ReadableSpanLike {
  spanContext(): SpanContextLike;
  /** OTel SDK 1.x: the parent span id (undefined for a root). */
  parentSpanId?: string;
  /** OTel SDK 2.x: the parent span context (replaces `parentSpanId`). */
  parentSpanContext?: SpanContextLike;
  name: string;
  /** OTel `SpanKind`. */
  kind?: number;
  startTime: HrTime;
  endTime: HrTime;
  status: { code: number; message?: string };
  /** OTel `Attributes`. Since API 1.10 a value is an `AnyValue` (maps, mixed arrays, bytes): see `normalizeAttributes`. */
  attributes?: Record<string, unknown>;
}

const hrTimeToMs = ([seconds, nanos]: HrTime): number => seconds * 1000 + nanos / 1_000_000;

/** Normalize a finished OTel `ReadableSpan` to a `ConsumedSpan`. A REMOTE parent (a downstream service
 *  continuing a propagated trace) is treated as a LOCAL ROOT (`parentSpanId` omitted) so the assembler's
 *  root rule stays simple. */
export function readableSpanToConsumed(span: ReadableSpanLike): ConsumedSpan {
  const ctx = span.spanContext();
  const parent = span.parentSpanContext;
  const parentSpanId =
    parent?.isRemote === true ? undefined : (parent?.spanId ?? span.parentSpanId);
  return {
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    name: span.name,
    ...(span.kind !== undefined ? { kind: span.kind } : {}),
    startTimeMs: hrTimeToMs(span.startTime),
    endTimeMs: hrTimeToMs(span.endTime),
    status: {
      code: span.status.code,
      ...(span.status.message !== undefined ? { message: span.status.message } : {}),
    },
    ...(span.attributes !== undefined ? { attributes: normalizeAttributes(span.attributes) } : {}),
  };
}

/** Options for {@link createBugseeSpanProcessor}. */
export interface BugseeSpanProcessorOptions {
  /** Called with each assembled Bugsee transaction (e.g. into the performance store / OTLP exporter). */
  onTransaction: (transaction: TransactionWire) => void;
  /** Wall-clock source for the assembler's eviction. Default `performance.timeOrigin + performance.now()` (NOT `Date.now`, which Next.js `cacheComponents` flags when read while prerendering — #259). */
  clock?: { wallNow(): number };
  /** Drop a trace whose root never arrives after this many ms. Default 30000. */
  maxAgeMs?: number;
  /** Cap on concurrently-buffered traces. Default 1000. */
  maxTraces?: number;
  /**
   * Where an SDK-internal failure is reported. It is never thrown into the host: `onEnd` is called BY the
   * application's own tracing SDK inside `span.end()`, so a throw would surface in the customer's request
   * path because Bugsee is installed.
   */
  onError?: (error: unknown) => void;
}

/** Structurally assignable to OTel's `SpanProcessor`. */
export interface BugseeSpanProcessor {
  onStart(): void;
  onEnd(span: ReadableSpanLike): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Wall-clock ms from the Performance API — immune to Next.js's prerender `Date.now()` flag (#259). */
function monotonicWallNow(): number {
  const perf = (globalThis as unknown as { performance?: { timeOrigin: number; now(): number } })
    .performance;
  // A runtime without the Performance API falls back to Date.now (not flagged there) rather than dropping every span.
  return perf === undefined ? Date.now() : perf.timeOrigin + perf.now();
}

/** Build a Bugsee `SpanProcessor` — register it on your OTel `TracerProvider` to consume OTel spans. */
export function createBugseeSpanProcessor(
  givenOptions: BugseeSpanProcessorOptions,
): BugseeSpanProcessor {
  // Read ONCE, guarded (round 23): read raw, a revoked Proxy or a throwing getter threw out of the app's OTel setup, and `onError` was
  // read again on every span. An unreadable sink is absent: the assembled transaction's delivery fails inside `onEnd`'s guard.
  const options = readCallerOptions<BugseeSpanProcessorOptions>(
    'createBugseeSpanProcessor',
    givenOptions,
    ['onTransaction', 'clock', 'maxAgeMs', 'maxTraces', 'onError'],
  );
  const assembler = createTraceAssembler({
    onTransaction: options.onTransaction as BugseeSpanProcessorOptions['onTransaction'],
    clock: options.clock ?? { wallNow: monotonicWallNow },
    ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
    ...(options.maxTraces !== undefined ? { maxTraces: options.maxTraces } : {}),
  });
  let stopped = false;
  return {
    onStart() {}, // we assemble on span end, not start
    onEnd(span) {
      if (stopped) return; // OTel: a shut-down processor receives nothing further
      // CONTAINED. Two independent host inputs meet here and BOTH can throw: the `span` (whatever OTel
      // version and exporter chain the app configured — every property read is a chance) and, downstream of
      // the assembler, the application's own `onTransaction` sink. Either one escaping lands inside the
      // customer's `span.end()` call.
      neverThrow(() => assembler.add(readableSpanToConsumed(span)), options.onError);
    },
    forceFlush() {
      return Promise.resolve();
    },
    shutdown() {
      stopped = true;
      assembler.clear();
      return Promise.resolve();
    },
  };
}
