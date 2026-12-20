import type { Clock } from '@bugsee/core';
import {
  ArrayFrom,
  MathFloor,
  MathMax,
  MathRound,
  ObjectFromEntries,
  ObjectKeys,
} from '@bugsee/util';

// The APM Span/Transaction model (Android-canonical: contracts/performance/{Span,Transaction,SpanStatus}).
// Runtime-portable (no DOM/process); timing comes from the injected core Clock — wallNow() anchors the
// wire `*TimestampMs`, monotonicNow() gives the precise `durationNanos` (sub-ms preserved). Serializes to
// the transaction wire owned by this extension. Spans form a flat per-trace list linked by
// parentSpanId; the transaction is the root span (no parent) plus name/sampled.

/** Span outcome (Android SpanStatus parity; the wire `status` values). */
export type SpanStatus = 'OK' | 'ERROR' | 'TIMEOUT' | 'CANCELLED' | 'DEADLINE_EXCEEDED' | 'UNKNOWN';

/** A unit of work in a trace (Android contracts/performance/Span). Fluent setters return the span. */
export interface Span {
  setName(name: string): this;
  setDescription(description: string | undefined): this;
  setAttribute(key: string, value: unknown): this;
  setStatus(status: SpanStatus): this;
  /** Open a child span parented to this one, sharing the trace. */
  startChildSpan(operation: string, description?: string): Span;
  /**
   * Record an ALREADY-COMPLETED child span with explicit start/end times — for post-hoc timing data
   * (navigation/resource timing, long tasks) read from completed PerformanceEntrys, not opened live.
   */
  recordChildSpan(operation: string, options: RecordChildSpanOptions): RecordedChildSpan;
  getSpanId(): string;
  getTraceId(): string;
  getStatus(): SpanStatus;
  getOperation(): string;
  getDescription(): string | undefined;
  /** A shallow copy of the span's attributes. */
  getAttributes(): Record<string, unknown>;
  isFinished(): boolean;
  /** Close the span (idempotent); optionally set its final status. */
  finish(status?: SpanStatus): void;
}

/** The root span of a trace (Android contracts/performance/Transaction): adds a name + sampling flag. */
export interface Transaction extends Span {
  getName(): string;
  isSampled(): boolean;
}

/** Handle to an already-recorded child span: lets a late-arriving fact (e.g. a Resource Timing entry that
 *  only exists after the response body finished) be added after the fact. Each serialization snapshots the
 *  span, so a write only shows up in transactions serialized AFTER it: once the owning transaction has
 *  finished (and was serialized for upload) a later write is a no-op for that wire. */
export interface RecordedChildSpan {
  setAttribute(key: string, value: unknown): void;
}

/** Explicit timing for a recorded (already-completed) child span. */
export interface RecordChildSpanOptions {
  startTimestampMs: number;
  endTimestampMs: number;
  description?: string;
  attributes?: Record<string, unknown>;
}

/** A child span on the wire. */
export interface SpanWire {
  spanId: string;
  parentSpanId?: string;
  operation: string;
  description?: string;
  status: SpanStatus;
  startTimestampMs: number;
  endTimestampMs?: number;
  durationNanos?: number;
  attributes?: Record<string, unknown>;
}

/** The performance transaction wire. */
export interface TransactionWire {
  traceId: string;
  /**
   * The root span's OWN id — the same value `getSpanId()` returns and `traceparent` propagates.
   *
   * It was omitted here, so the OTLP converter fabricated one as `traceId.slice(0, 16)`. That broke a
   * distributed trace at every service boundary: the downstream root's `parentSpanId` is the id the
   * upstream PROPAGATED (the real one), while the upstream emitted its root under the derived one — so the
   * downstream pointed at a span nobody emitted. It also gave every service in a trace the same root id.
   */
  spanId: string;
  name: string;
  operation: string;
  /** The upstream parent span id when this transaction CONTINUES an inbound trace (else absent — a root). */
  parentSpanId?: string;
  status: SpanStatus;
  /** The head-sampling decision (surfaced on the OTLP root as `bugsee.sampled`). */
  sampled: boolean;
  startTimestampMs: number;
  endTimestampMs?: number;
  durationNanos?: number;
  isSnapshot: boolean;
  appVersion?: string;
  appBuild?: string;
  attributes?: Record<string, unknown>;
  spans: SpanWire[];
}

export interface TransactionOptions {
  name: string;
  operation: string;
  description?: string;
  /**
   * The parent span id for the root span — set ONLY when continuing an inbound distributed trace (the
   * upstream caller's span). Makes this transaction's root a true child of the upstream span.
   * Omitted → a fresh root with no parent (the default standalone transaction).
   */
  parentSpanId?: string;
  /** Whether the trace is sampled (kept). Default true. */
  sampled?: boolean;
  /** Marks a snapshot transaction (e.g. captured into an incident bundle). Default false. */
  isSnapshot?: boolean;
  appVersion?: string;
  appBuild?: string;
}

export interface CreateTransactionDeps {
  clock: Clock;
  /** Trace id generator; default a random 16-byte hex. */
  newTraceId?: () => string;
  /** Span id generator; default a random 8-byte hex. */
  newSpanId?: () => string;
  /** Stamped as `device_id` on the root and every child span unless the caller already set one. */
  deviceId?: string;
  /** Called ONCE when the root transaction finishes (child-span finishes do not trigger it). */
  onFinish?: (transaction: Transaction) => void;
}

// --- id generation (runtime-portable: WebCrypto when present, Math.random fallback) ---------------

const randomBytes = (n: number): Uint8Array => {
  const bytes = new Uint8Array(n);
  const webcrypto = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } })
    .crypto;
  if (webcrypto?.getRandomValues) {
    webcrypto.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < n; i++) {
    bytes[i] = MathFloor(Math.random() * 256);
  }
  return bytes;
};

const toHex = (bytes: Uint8Array): string =>
  ArrayFrom(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** A random 16-byte (32 hex char) trace id. */
export const defaultTraceId = (): string => toHex(randomBytes(16));
/** A random 8-byte (16 hex char) span id. */
export const defaultSpanId = (): string => toHex(randomBytes(8));

// --- the model -----------------------------------------------------------------------------------

/** Anything that can serialize itself to the child-span wire (a live SpanImpl or a RecordedSpan). */
interface SerializableSpan {
  toSpanWire(): SpanWire;
}

interface TraceEnv {
  readonly clock: Clock;
  readonly newSpanId: () => string;
  /** The shared per-trace recorder: the root span (index 0) followed by every descendant, in order. */
  readonly spans: SerializableSpan[];
  /** Stamped on every span when the caller has not already set `device_id`. */
  readonly deviceId?: string;
}

/** An already-completed span recorded with explicit times (no live Clock capture). */
class RecordedSpan implements SerializableSpan, RecordedChildSpan {
  readonly #wire: SpanWire;
  constructor(wire: SpanWire) {
    this.#wire = wire;
  }
  setAttribute(key: string, value: unknown): void {
    this.#wire.attributes = { ...this.#wire.attributes, [key]: value };
  }
  /** A COPY: a handle write after the transaction was serialized must not reach the already-queued wire
   *  (it would bypass the span filter/sanitizer that ran on it). */
  toSpanWire(): SpanWire {
    return {
      ...this.#wire,
      ...(this.#wire.attributes !== undefined ? { attributes: { ...this.#wire.attributes } } : {}),
    };
  }
}

class SpanImpl implements Span {
  // `protected` (not #) so TransactionImpl can read the recorder + name across the inheritance boundary.
  protected readonly env: TraceEnv;
  protected name: string | undefined;
  readonly #spanId: string;
  readonly #traceId: string;
  readonly #parentSpanId: string | undefined;
  #operation: string;
  #description: string | undefined;
  #status: SpanStatus = 'OK';
  readonly #attributes = new Map<string, unknown>();
  readonly #startTimestampMs: number;
  readonly #startMono: number;
  #endTimestampMs: number | undefined;
  #durationNanos: number | undefined;
  #finished = false;

  constructor(
    env: TraceEnv,
    traceId: string,
    parentSpanId: string | undefined,
    operation: string,
    description: string | undefined,
  ) {
    this.env = env;
    this.#spanId = env.newSpanId();
    this.#traceId = traceId;
    this.#parentSpanId = parentSpanId;
    this.#operation = operation;
    this.#description = description;
    this.#startTimestampMs = env.clock.wallNow();
    this.#startMono = env.clock.monotonicNow();
    env.spans.push(this);
  }

  setName(name: string): this {
    this.name = name;
    return this;
  }
  setDescription(description: string | undefined): this {
    this.#description = description;
    return this;
  }
  setAttribute(key: string, value: unknown): this {
    this.#attributes.set(key, value);
    return this;
  }
  setStatus(status: SpanStatus): this {
    this.#status = status;
    return this;
  }
  startChildSpan(operation: string, description?: string): Span {
    const child = new SpanImpl(this.env, this.#traceId, this.#spanId, operation, description);
    if (this.env.deviceId !== undefined && child.getAttributes().device_id === undefined) {
      child.setAttribute('device_id', this.env.deviceId);
    }
    return child;
  }
  recordChildSpan(operation: string, options: RecordChildSpanOptions): RecordedChildSpan {
    const wire: SpanWire = {
      spanId: this.env.newSpanId(),
      parentSpanId: this.#spanId,
      operation,
      status: 'OK',
      startTimestampMs: options.startTimestampMs,
      endTimestampMs: options.endTimestampMs,
      durationNanos: MathMax(
        0,
        MathRound((options.endTimestampMs - options.startTimestampMs) * 1_000_000),
      ),
    };
    if (options.description !== undefined) wire.description = options.description;
    const attributes =
      this.env.deviceId !== undefined && options.attributes?.device_id === undefined
        ? { device_id: this.env.deviceId, ...options.attributes }
        : options.attributes;
    if (attributes !== undefined && ObjectKeys(attributes).length > 0) {
      wire.attributes = attributes;
    }
    const recorded = new RecordedSpan(wire);
    this.env.spans.push(recorded);
    return recorded;
  }
  getSpanId(): string {
    return this.#spanId;
  }
  getTraceId(): string {
    return this.#traceId;
  }
  getStatus(): SpanStatus {
    return this.#status;
  }
  getOperation(): string {
    return this.#operation;
  }
  getDescription(): string | undefined {
    return this.#description;
  }
  getAttributes(): Record<string, unknown> {
    return ObjectFromEntries(this.#attributes);
  }
  isFinished(): boolean {
    return this.#finished;
  }
  finish(status?: SpanStatus): void {
    if (this.#finished) return;
    if (status !== undefined) this.#status = status;
    this.#endTimestampMs = this.env.clock.wallNow();
    // Clamp to >=0: monotonicNow() falls back to the non-monotonic Date.now() on some runtimes, where a
    // backwards adjustment could otherwise put a negative duration on the wire.
    this.#durationNanos = MathMax(
      0,
      MathRound((this.env.clock.monotonicNow() - this.#startMono) * 1_000_000),
    );
    this.#finished = true;
  }

  /** Serialize this span to the child-span wire (omitting absent optionals). */
  toSpanWire(): SpanWire {
    const wire: SpanWire = {
      spanId: this.#spanId,
      operation: this.#operation,
      status: this.#status,
      startTimestampMs: this.#startTimestampMs,
    };
    if (this.#parentSpanId !== undefined) wire.parentSpanId = this.#parentSpanId;
    if (this.#description !== undefined) wire.description = this.#description;
    if (this.#endTimestampMs !== undefined) wire.endTimestampMs = this.#endTimestampMs;
    if (this.#durationNanos !== undefined) wire.durationNanos = this.#durationNanos;
    if (this.#attributes.size > 0) wire.attributes = ObjectFromEntries(this.#attributes);
    return wire;
  }
}

class TransactionImpl extends SpanImpl implements Transaction {
  readonly #sampled: boolean;
  readonly #isSnapshot: boolean;
  readonly #appVersion: string | undefined;
  readonly #appBuild: string | undefined;
  readonly #onFinish: ((transaction: Transaction) => void) | undefined;

  constructor(
    env: TraceEnv,
    traceId: string,
    options: TransactionOptions,
    onFinish: ((transaction: Transaction) => void) | undefined,
  ) {
    super(env, traceId, options.parentSpanId, options.operation, options.description);
    this.name = options.name;
    this.#sampled = options.sampled ?? true;
    this.#isSnapshot = options.isSnapshot ?? false;
    this.#appVersion = options.appVersion;
    this.#appBuild = options.appBuild;
    this.#onFinish = onFinish;
  }

  getName(): string {
    // `name` is always assigned in the constructor (a required TransactionOptions field); the `?? ''`
    // only satisfies the base field's `string | undefined` type and is unreachable for a Transaction.
    /* v8 ignore next */
    return this.name ?? '';
  }
  isSampled(): boolean {
    return this.#sampled;
  }
  override finish(status?: SpanStatus): void {
    const alreadyFinished = this.isFinished();
    super.finish(status);
    if (!alreadyFinished) this.#onFinish?.(this); // fire once, after the span is closed
  }

  /** Serialize the whole trace to the transaction wire (root fields + non-root spans). */
  toTransactionWire(): TransactionWire {
    const root = this.toSpanWire(); // root span's own fields (spanId/operation/status/timestamps/...)
    const wire: TransactionWire = {
      traceId: this.getTraceId(),
      spanId: root.spanId, // the real id — propagated in `traceparent` and referenced by every child
      name: this.getName(),
      operation: root.operation,
      status: root.status,
      sampled: this.isSampled(),
      startTimestampMs: root.startTimestampMs,
      isSnapshot: this.#isSnapshot,
      spans: this.env.spans.filter((span) => span !== this).map((span) => span.toSpanWire()),
    };
    if (root.parentSpanId !== undefined) wire.parentSpanId = root.parentSpanId; // continuation: the upstream parent
    if (root.endTimestampMs !== undefined) wire.endTimestampMs = root.endTimestampMs;
    if (root.durationNanos !== undefined) wire.durationNanos = root.durationNanos;
    if (this.#appVersion !== undefined) wire.appVersion = this.#appVersion;
    if (this.#appBuild !== undefined) wire.appBuild = this.#appBuild;
    if (root.attributes !== undefined) wire.attributes = root.attributes;
    return wire;
  }
}

/** Start a new transaction (the root of a trace). */
export function createTransaction(
  options: TransactionOptions,
  deps: CreateTransactionDeps,
): Transaction {
  const env: TraceEnv = {
    clock: deps.clock,
    newSpanId: deps.newSpanId ?? defaultSpanId,
    spans: [],
    ...(deps.deviceId !== undefined ? { deviceId: deps.deviceId } : {}),
  };
  const traceId = (deps.newTraceId ?? defaultTraceId)();
  const transaction = new TransactionImpl(env, traceId, options, deps.onFinish);
  if (deps.deviceId !== undefined && transaction.getAttributes().device_id === undefined) {
    transaction.setAttribute('device_id', deps.deviceId);
  }
  return transaction;
}

/** Serialize a transaction (and its spans) to the wire shape. */
export function serializeTransaction(transaction: Transaction): TransactionWire {
  return (transaction as TransactionImpl).toTransactionWire();
}
