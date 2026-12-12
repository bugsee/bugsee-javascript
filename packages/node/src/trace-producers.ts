import { type TraceProducer, TraceProducerBase } from '@bugsee/capture';
import { TraceName } from '@bugsee/protocol';
import {
  type ProcessEvents,
  type ProcessTracker,
  type ProcessTrackerEnv,
  processTrackerFor,
} from '@bugsee/trackers/node';
import { MathMax } from '@bugsee/util';

// Node `traces.system` producers (mirrors the mobile tracker/producer split): seven producers, each subscribed to ONE
// stage of the shared per-process ProcessTracker (`@bugsee/trackers/node`, the abstraction layer over the runtime's
// process APIs). This file is COMPOSITION only: which stage feeds which trace names, plus the runtime-identity gates
// the platform packages pass through (`measures*`). GC is deliberately NOT here: it is the `gc` system event (`system-events.ts`), not a trace. The tracker owns every runtime read, its lifetime and its
// honesty rules (a stage that cannot answer emits nothing, never a zero).
//
// REPORT-TIME END SAMPLES (issue #398; `sampleNow()`, called right before a report snapshot). A polled trace otherwise ends
// up to one tick before the report. Per producer, by what an honest reading at that moment is:
//   - a CURRENT reading (process memory, system memory, v8 heap, memory limit): ONE fresh synchronous read through
//     `tracker.sampleLive(stage)` (omitted when the runtime cannot answer). `ram_system_free` on macOS without a native source
//     comes from a cached async `vm_stat` figure (up to ~20 s old), which is not a live reading: it is left out at report
//     time (`ram_system_total` still lands).
//   - a RATE over an interval (cpu, event-loop lag, event-loop utilization): the partial window since the last tick through
//     `tracker.sampleWindow(stage)`, only past half the sampling interval, never consuming the tracker's window (the next
//     tick still measures its full interval). cpu emits the SHARE only (`cpu_usage_process`): `cpu_usage_user/_system` are
//     per-interval amounts in microseconds, and a partial amount beside full ones would read as a drop that never happened.
//   - nothing: the disk trace (`disk-space-producer.ts`: statfs is asynchronous on purpose) and `gc` (a drained count, not a trace).
// The probe consumes nothing, so the next tick's window overlaps it (a stall may show in both): each is a true measurement.
// Nothing is carried or repeated, there is no start baseline for a rate (cpu/ELU/lag keep theirs absent), and a stage that
// cannot answer (Bun's flat-zero ELU, a gated-off histogram or heap) emits nothing here either.

type Stage = keyof ProcessEvents;

abstract class StageProducer<S extends Stage> extends TraceProducerBase {
  #off: (() => void) | undefined;
  constructor(
    protected readonly tracker: ProcessTracker,
    private readonly stage: S,
  ) {
    super();
  }
  protected abstract publish(payload: ProcessEvents[S]): void;
  protected onStart(): void {
    this.#off = this.tracker.on(this.stage, (p) => this.poll(() => this.publish(p))); // subscribing arms the stage
    this.baseline();
  }
  /** The value emitted at start. Most families publish the current reading; windowed ones override (no baseline). */
  protected baseline(): void {
    this.publishCurrent();
  }
  /** Report time: a current-reading family takes one fresh read; a windowed (rate) family overrides this with its probe. */
  sampleNow(): void {
    this.publishCurrent(true);
  }
  protected publishCurrent(live = false): void {
    const current = live ? this.tracker.sampleLive(this.stage) : this.tracker.current(this.stage);
    if (current !== undefined) this.poll(() => this.publish(current));
  }
  protected override onStop(): void {
    this.#off?.();
    this.#off = undefined;
  }
}

class ProcessMemoryProducer extends StageProducer<'memory'> {
  readonly name = 'process-memory';
  constructor(tracker: ProcessTracker) {
    super(tracker, 'memory');
  }
  protected publish(m: ProcessEvents['memory']): void {
    this.emit(TraceName.PROCESS_MEMORY_RSS, m.rss);
    this.emit(TraceName.PROCESS_MEMORY_HEAP_TOTAL, m.heapTotal);
    this.emit(TraceName.PROCESS_MEMORY_HEAP_USED, m.heapUsed);
    this.emit(TraceName.PROCESS_MEMORY_EXTERNAL, m.external);
    this.emit(TraceName.PROCESS_MEMORY_ARRAY_BUFFERS, m.arrayBuffers);
  }
}

class SystemMemoryProducer extends StageProducer<'systemMemory'> {
  readonly name = 'system-memory';
  constructor(tracker: ProcessTracker) {
    super(tracker, 'systemMemory');
  }
  protected publish(m: ProcessEvents['systemMemory']): void {
    this.emit(TraceName.RAM_SYSTEM_TOTAL, m.total);
    // memory available to new work (Android parity), absent when no source answers
    if (m.free !== undefined) this.emit(TraceName.RAM_SYSTEM_FREE, m.free);
  }
}

class CpuProducer extends StageProducer<'cpu'> {
  readonly name = 'cpu';
  constructor(tracker: ProcessTracker) {
    super(tracker, 'cpu');
  }
  // No baseline: no window has elapsed at start, so any value would be invented (a zero-length window has no CPU share).
  protected override baseline(): void {}
  // Report time: the share of the partial window only (see the REPORT-TIME note above); nothing below the minimum window.
  override sampleNow(): void {
    const probe = this.tracker.sampleWindow('cpu');
    if (probe !== undefined)
      this.poll(() => this.emit(TraceName.CPU_USAGE_PROCESS, probe.processPct));
  }
  protected publish(c: ProcessEvents['cpu']): void {
    this.emit(TraceName.CPU_USAGE_USER, c.userDelta);
    this.emit(TraceName.CPU_USAGE_SYSTEM, c.systemDelta);
    if (c.processPct !== undefined) this.emit(TraceName.CPU_USAGE_PROCESS, c.processPct); // omitted on a zero wall window
  }
}

// Omitted, never zeroed, when the runtime cannot measure it (the tracker emits nothing then). No baseline: a
// window has not elapsed at start, and a restart while the stage stays armed must not re-emit the last window.
class EventLoopLagProducer extends StageProducer<'eventLoop'> {
  readonly name = 'event-loop-lag';
  constructor(tracker: ProcessTracker) {
    super(tracker, 'eventLoop');
  }
  protected override baseline(): void {}
  // Report time: the statistics of the window so far (the histogram is not reset), past the minimum window only.
  override sampleNow(): void {
    const probe = this.tracker.sampleWindow('eventLoop');
    if (probe !== undefined) this.poll(() => this.publish(probe));
  }
  protected publish(l: ProcessEvents['eventLoop']): void {
    // A field the histogram could not report is absent: omit that trace, never write a zero.
    if (l.meanMs !== undefined) this.emit(TraceName.EVENT_LOOP_LAG_MS, l.meanMs);
    if (l.maxMs !== undefined) this.emit(TraceName.EVENT_LOOP_LAG_MAX_MS, l.maxMs);
    if (l.p99Ms !== undefined) this.emit(TraceName.EVENT_LOOP_LAG_P99_MS, l.p99Ms);
  }
}

class EventLoopUtilizationProducer extends StageProducer<'utilization'> {
  readonly name = 'event-loop-utilization';
  constructor(tracker: ProcessTracker) {
    super(tracker, 'utilization');
  }
  protected override baseline(): void {}
  // Report time: the utilization of the window so far (the baseline does not move), past the minimum window only; Bun's
  // flat-zero answer stays omitted (the tracker's probe applies the same rule as a tick).
  override sampleNow(): void {
    const probe = this.tracker.sampleWindow('utilization');
    if (probe !== undefined) this.poll(() => this.publish(probe));
  }
  protected publish(u: ProcessEvents['utilization']): void {
    this.emit(TraceName.EVENT_LOOP_UTILIZATION, u.utilizationPercent); // percent 0-100, one decimal
  }
}

/** The name of the producer that writes `ram_js_heap_*` (a host that must know who writes the heap, like Electron main, looks for it). */
export const V8_HEAP_PRODUCER_NAME = 'v8-heap';

// `ram_js_heap_*` is the CEILING-based view shared with the browser and Android (`total` = the heap limit),
// so it is NOT an alias of `process_memory_heap_*` (committed heap). Only `used` is the same number.
class V8HeapProducer extends StageProducer<'v8Heap'> {
  readonly name = V8_HEAP_PRODUCER_NAME;
  constructor(tracker: ProcessTracker) {
    super(tracker, 'v8Heap');
  }
  protected publish(h: ProcessEvents['v8Heap']): void {
    this.emit(TraceName.V8_HEAP_SIZE_LIMIT, h.limit);
    this.emit(TraceName.V8_HEAP_AVAILABLE, h.available);
    this.emit(TraceName.V8_HEAP_MALLOCED, h.malloced);
    this.emit(TraceName.V8_HEAP_PEAK_MALLOCED, h.peakMalloced);
    this.emit(TraceName.RAM_JS_HEAP_TOTAL, h.limit);
    this.emit(TraceName.RAM_JS_HEAP_USED, h.used);
    this.emit(TraceName.RAM_JS_HEAP_FREE, MathMax(h.limit - h.used, 0));
  }
}

// Emitted every tick, never held for the provider's refresh: a cap can be lifted at runtime, and a held value
// would then be re-recorded as a stale limit instead of being omitted.
class MemoryLimitProducer extends StageProducer<'memoryLimit'> {
  readonly name = 'process-memory-limit';
  constructor(tracker: ProcessTracker) {
    super(tracker, 'memoryLimit');
  }
  protected publish(m: ProcessEvents['memoryLimit']): void {
    this.emit(TraceName.PROCESS_MEMORY_LIMIT, m.bytes);
  }
}

/**
 * The tracker seams plus the platform GATES (`measuresEventLoopDelay`, `measuresV8Heap`, `measuresConstrainedMemory`,
 * `measuresGc` (gates the `gc` EVENT source, not a trace); see {@link ProcessTrackerEnv}) — runtime-identity facts the platform packages pass in: Bun gates the
 * V8 heap, the cgroup cap off Linux and the GC reader (Bun also sets `readsProcMeminfo`).
 */
export interface NodeTraceProducerDeps extends ProcessTrackerEnv {
  onError?: (error: unknown) => void;
}

export function createNodeSystemTraceProducers(deps: NodeTraceProducerDeps = {}): TraceProducer[] {
  const { onError, ...env } = deps;
  // The per-process singleton: a relaunch (or a second producer set) shares it and hands it THIS launch's seams.
  const tracker = processTrackerFor(env, onError);
  return [
    new ProcessMemoryProducer(tracker),
    new SystemMemoryProducer(tracker),
    new CpuProducer(tracker),
    new EventLoopLagProducer(tracker),
    new EventLoopUtilizationProducer(tracker),
    new V8HeapProducer(tracker),
    new MemoryLimitProducer(tracker),
  ];
}
