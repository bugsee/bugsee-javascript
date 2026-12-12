import { readFileSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import nodeProcess from 'node:process';
import { getHeapStatistics } from 'node:v8';
import { InterceptorBase } from '../interceptor-base';
import { createTrackerRegistry } from '../tracker-registry';
import { createGcSource, type GcInterval, type GcSource, type ObserverCtor } from './gc-observer';
import {
  createGuardedEluReader,
  createGuardedEventLoopSource,
  type EventLoopSource,
  type PerfHooks,
  realPerfHooks,
} from './guarded-event-loop';
import {
  createElectronMemoryReader,
  createMemoryLimitReader,
  createProcMeminfoReader,
  createSystemFreeReader,
  createV8HeapReader,
  type ElectronMemoryInfoLike,
  firstAnswer,
  type V8HeapStats,
} from './runtime-readers';
import { createVmStatSampler, type ExecFileLike, type VmStatSource } from './vm-stat';

// Node/Bun PROCESS tracker (domain tracker, design §15.2/§15.3; Android reference: BugseeTrackerProcess). It
// owns everything the runtime can say about its own process, as EIGHT independent stages:
//
//   memory          process.memoryUsage()                          -> { rss, heapTotal, heapUsed, external, arrayBuffers }
//   systemMemory    os.totalmem() + memory AVAILABLE to new work   -> { total, free? }  (see createSystemFreeReader;
//                   macOS Node/Bun: a rare async vm_stat read, started lazily and stopped with this stage)
//   cpu             process.cpuUsage() deltas over the wall window -> { userDelta, systemDelta, processPct? }
//   eventLoop       monitorEventLoopDelay histogram (guarded)      -> { meanMs?, maxMs?, p99Ms? }
//   utilization     performance.eventLoopUtilization() (guarded)   -> { utilizationPercent }
//   gc              PerformanceObserver('gc') interval             -> { count, pauseMs, maxPauseMs }
//   v8Heap          v8.getHeapStatistics()                         -> { limit, used, available, malloced, peakMalloced }
//   memoryLimit     process.constrainedMemory() (a real cap only)  -> { bytes }
//
// PER-STAGE ACTIVATION. Nothing runs at construction. ONE shared sampling timer exists only while some stage has a
// listener (`listenerCount`, re-evaluated after every listener mutation via `onListenersChanged`; an `onAny` listener
// counts for every stage), and each stage's own machinery exists only while THAT stage is wanted: the GC observer
// only for `gc`, the histogram for `eventLoop`, the ELU baseline for `utilization`, the CPU baseline for `cpu`.
// `start()`/`stop()` (InterceptorBase) therefore do nothing here. Every tick reads each armed stage on its own and
// emits it; a stage whose read throws is reported and drops ONLY itself for that tick.
//
// ABSENCE IS NEVER ZERO. A stage whose runtime cannot answer emits nothing: ELU on Bun (flat idle/active zeros),
// the event-loop histogram when it has no sample yet or when the platform gated it off (a histogram that never sees a blocked
// loop), the GC observer where it is blind (Bun) or refused, the heap/limit/available-memory readers when their
// numbers are not true. The platform GATES (`measures*`) are runtime-identity facts the composition root passes in;
// the tracker only honours them. An injected source/reader always wins over its gate.
//
// SINGLETON per key object (see `processTrackerFor`: the `process` object by default). SEAMS MERGE, NEVER DROP: the
// tracker outlives launches, so a later launch that omits `scheduler`/`onError`/a reader KEEPS the previous launch's
// (it can replace a seam, never shed one). Merely BUILDING a producer set (`createNodeSystemTraceProducers`) rebinds
// the shared tracker, so a Bun default set built before `...options` in their launch.ts already hands its seams over.
// Tests that inject fakes must use a private `key` or call `resetProcessTracker()`. RETENTION rule — what survives
// a stage's last unsubscribe: ONLY the resolved seams, and the "this runtime refused" memory inside the guarded
// sources (a refusing histogram/observer is not hammered again until a rebind swaps the seams). Everything windowed
// starts FRESH on the next subscription: the CPU baseline, the ELU baseline, the last-emitted samples
// (`current()` of a windowed stage), the histogram and the GC interval — a stale window would be a lie. Every timer
// callback is guarded by the run that armed it, so a timer whose clear failed can never emit.
//
// REPORT-TIME PROBES (issue #398). A report taken mid-interval would otherwise end up to one interval before the report.
// `sampleLive(stage)` answers the STATELESS stages live (memory, systemMemory, v8Heap, memoryLimit; macOS `free` from the
// cached async vm_stat figure is left out: it is not a live reading). The WINDOWED
// stages that are a RATE (cpu, eventLoop, utilization) answer `sampleWindow(stage)`: the same measurement over the
// partial window since the last tick (or arming), WITHOUT consuming it (no baseline moves, no histogram reset), so the next
// tick still measures its full interval. Only past a minimum window of half the interval (a rate over a few ms is noise:
// the kernel accounts CPU in scheduler ticks of several ms and the loop-delay histogram needs samples to mean anything), and
// never for a stage the runtime cannot answer or whose source cannot look without consuming (an injected reader). `cpu`
// answers the SHARE only: its deltas are amounts per interval, and a partial amount beside full ones would read as a drop.
// Because nothing is consumed, the next tick covers a SUPERSET of the probe's window: one stall can appear in both the
// report-time `event_loop_lag_max_ms`/`_p99_ms` and the next tick, and the cpu/ELU windows overlap. That is deliberate (the issue
// forbids consuming the interval); both values are true measurements of their own window.
// `gc` is windowed but a COUNT per interval (not a rate) and reading it drains it, so it has no probe.
//
// FAILURE. A source that fails to start is reported and the stage is left unarmed (never half-armed); it is retried
// on the next listener change or rebind. A timer that cannot be armed unwinds every stage armed for it.

export type { GcInterval, GcSource } from './gc-observer';
export type { EventLoopSource } from './guarded-event-loop';

export interface ProcessMemory {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}
export interface ProcessEvents {
  memory: ProcessMemory;
  /** `free` is memory available to new work (Android parity); absent when no source answers. */
  systemMemory: { total: number; free?: number };
  /** Deltas since the previous tick (µs), and the process's share of all cores (%) over that window (`processPct` is omitted when the window has no positive length). */
  cpu: { userDelta: number; systemDelta: number; processPct?: number };
  eventLoop: { meanMs?: number; maxMs?: number; p99Ms?: number };
  /** Event-loop utilization over the previous tick, PERCENT 0-100 (one decimal) of the window the loop was not idle. */
  utilization: { utilizationPercent: number };
  /** GC activity since the previous tick (a quiet interval is a TRUE zero: the observer is running). */
  gc: GcInterval;
  v8Heap: V8HeapStats;
  memoryLimit: { bytes: number };
}
type Stage = keyof ProcessEvents;
// Read order of a tick. GC is last: its read drains the interval, so nothing after it may fail the tick.
const STAGES: readonly Stage[] = [
  'memory',
  'systemMemory',
  'cpu',
  'eventLoop',
  'utilization',
  'v8Heap',
  'memoryLimit',
  'gc',
];
/** Stages whose reading is a window since the previous read: they cannot be re-read on demand. */
const WINDOWED: ReadonlySet<Stage> = new Set<Stage>(['cpu', 'eventLoop', 'utilization', 'gc']);

export interface ProcessTimers {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** What the tracker needs from a launch. Every member is optional; an absent one falls back to the runtime default. */
export interface ProcessEnv {
  memoryUsage?: () => ProcessMemory;
  cpuUsage?: () => { user: number; system: number };
  /** Overrides the whole system-memory read (and every free-memory source below). */
  systemMemory?: () => { total: number; free?: number };
  cpuCount?: () => number;
  monotonicNowMs?: () => number;
  /** Overrides the guarded histogram source (and its gate). */
  eventLoop?: EventLoopSource;
  /** Overrides the GC observer source (and its gate). */
  gc?: GcSource;
  /** Injected ELU reader, PERCENT 0-100 (the guarded default converts perf_hooks' fraction). */
  eventLoopUtilization?: () => number | undefined;
  /** Each reader answers undefined when the runtime cannot give a true value. Override their defaults and gates. */
  v8Heap?: () => V8HeapStats | undefined;
  memoryLimit?: () => number | undefined;
  /** Raw `/proc/meminfo` text (Linux), consulted only when `readsProcMeminfo` is true. Default reads the file on Linux only. */
  meminfo?: () => string | undefined;
  /** `os.freemem()` bytes (not a source on macOS, where `vm_stat` is; see `createSystemFreeReader`). */
  freeMemory?: () => number;
  /**
   * macOS only: read memory available to new work from `/usr/bin/vm_stat` (a rare async read; see ./vm-stat) when no
   * native source answers. Default `true`; `false` is the opt-out (the trace is then omitted on macOS Node/Bun).
   */
  readsVmStat?: boolean;
  /** Replaces the `vm_stat` sampler (it is stopped when the memory stage loses its last listener). */
  vmStat?: VmStatSource;
  /** The spawn function for the default `vm_stat` sampler (test seam; default `child_process.execFile`). */
  vmStatExecFile?: ExecFileLike;
  /**
   * A runtime-native memory-available-to-new-work reader (bytes), tried before every other free-memory source. Default:
   * Electron's `process.getSystemMemoryInfo()` when the `process` object has it (absent on plain Node/Bun).
   */
  nativeAvailableMemory?: () => number | undefined;
  /** `process.platform` for the free-memory source choice. Default the real one. */
  platform?: string;
  /** perf_hooks primitives for the event-loop metrics (partial on Bun). Default node:perf_hooks. */
  perfHooks?: PerfHooks;
  /** Test seam for the GC observer constructor. Default `node:perf_hooks`. */
  performanceObserver?: ObserverCtor;
  /**
   * Does this runtime's `monitorEventLoopDelay` observe a BLOCKED loop? Default `true`. A runtime whose histogram
   * answers but never registers a stall passes `false`, and the histogram is never constructed.
   */
  measuresEventLoopDelay?: boolean;
  /**
   * Is `v8.getHeapStatistics()` a real V8 heap with a ceiling? Default `true`. Bun's is JSC-derived (not a ceiling,
   * and ~1000x Node's cost per call), so `@bugsee/bun` passes `false`.
   */
  measuresV8Heap?: boolean;
  /**
   * Can this runtime truthfully answer `process.constrainedMemory()`? Default `true`. `@bugsee/bun`
   * passes `false` off Linux, the only platform where a cgroup cap exists and where its answer was measured real
   * (Bun 1.4.4 in `docker -m`: the cap; unconstrained: Bun total RAM, Node the 2^64 sentinel).
   * The value filter alone decided before; this makes the platform answer explicit, so the trace is omitted, not guessed.
   */
  measuresConstrainedMemory?: boolean;
  /**
   * Read `/proc/meminfo` MemAvailable before `os.freemem()` on Linux? Default `false`. Only `@bugsee/bun` sets it
   * (Bun < 1.3.13's `os.freemem()` is not MemAvailable).
   */
  readsProcMeminfo?: boolean;
  /** Does `PerformanceObserver({entryTypes:['gc']})` see collections? Default `true`; blind on Bun. */
  measuresGc?: boolean;
  /** Drives the shared sampling timer; default the global timers, unref'd so the tracker never holds a process alive. */
  scheduler?: ProcessTimers;
  /** Sampling period in ms (default 1000). */
  intervalMs?: number;
}

const DEFAULT_INTERVAL_MS = 1000;
const VM_STAT_MIN_INTERVAL_MS = 10_000;

const defaultScheduler: ProcessTimers = {
  setInterval: (cb, ms) => {
    const h = setInterval(cb, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

const SEAM_KEYS = [
  'memoryUsage',
  'cpuUsage',
  'systemMemory',
  'cpuCount',
  'monotonicNowMs',
  'eventLoop',
  'gc',
  'eventLoopUtilization',
  'v8Heap',
  'memoryLimit',
  'meminfo',
  'freeMemory',
  'readsVmStat',
  'vmStat',
  'vmStatExecFile',
  'nativeAvailableMemory',
  'platform',
  'perfHooks',
  'performanceObserver',
  'measuresEventLoopDelay',
  'measuresV8Heap',
  'measuresConstrainedMemory',
  'readsProcMeminfo',
  'measuresGc',
  'scheduler',
  'intervalMs',
] as const satisfies readonly (keyof ProcessEnv)[];

/** One armed stage. `read` may throw; `stop` is called once on teardown. */
interface StageRun {
  read(): unknown;
  /**
   * A reading of the window SO FAR that consumes nothing (see the REPORT-TIME PROBES note), or undefined while the window
   * is shorter than `minWindowMs`. Present only on a windowed rate stage whose source can look without consuming.
   */
  peek?(minWindowMs: number): unknown;
  stop(): void;
}

/** What a report-time probe answers per rate stage (see {@link ProcessTracker.sampleWindow}). */
export interface ProcessProbes {
  /** The share only: the per-interval deltas are not comparable across window lengths. */
  cpu: { processPct: number };
  eventLoop: ProcessEvents['eventLoop'];
  utilization: ProcessEvents['utilization'];
}

/** The sources/readers an env resolves to; built lazily and kept until the seams are swapped. */
interface Resolved {
  eventLoop: EventLoopSource | undefined;
  gc: GcSource | undefined;
  v8Heap: (() => V8HeapStats | undefined) | undefined;
  memoryLimit: (() => number | undefined) | undefined;
  systemFree: () => number | undefined;
  /** macOS only: the `vm_stat` sampler behind `systemFree` (stopped with the systemMemory stage). */
  vmStat: VmStatSource | undefined;
}

const NOOP_RUN: StageRun = { read: () => undefined, stop: () => {} };

export class ProcessTracker extends InterceptorBase<ProcessEvents> {
  readonly name = 'node-process';
  #env: ProcessEnv;
  #resolved: Resolved | undefined;
  /** Armed stages (and their teardown). */
  readonly #armed = new Map<Stage, StageRun>();
  /** The last emitted/seeded sample of each WINDOWED stage, for the current run only. */
  readonly #last = new Map<Stage, unknown>();
  /** True while `current()` answers a stage that is NOT armed: free memory may then read the vm_stat cache but never spawn. */
  #peekOnly = false;
  /** True while a report-time live read runs: a cached figure (the async macOS `vm_stat` value) must not answer. */
  #liveOnly = false;
  #timer: { handle: unknown; scheduler: ProcessTimers } | null = null;
  /** Bumped whenever the timer is torn down: a callback of an older run never emits. */
  #gen = 0;
  // Mutable indirection: the SHARED tracker outlives launches, so the reporter is always the latest launch's.
  readonly #report: { fn: ((error: unknown) => void) | undefined };

  constructor(env: ProcessEnv = {}, onError?: (error: unknown) => void) {
    const report = { fn: onError };
    // A throwing reporter must not escape into the emitter's dispatch (which runs inside the host's timers).
    super((error) => {
      try {
        report.fn?.(error);
      } catch {
        /* the reporter itself failed */
      }
    });
    this.#report = report;
    this.#env = env;
  }

  /**
   * Hand the latest launch's seams to this shared tracker. A defined `onError` replaces the reporter (undefined keeps
   * it). Every defined seam REPLACES ours; an undefined one never clobbers an earlier one (merge, never drop). When a
   * seam actually changed, every armed stage is first torn down with the seams it was ARMED with (the timer is
   * cleared on the scheduler that armed it), then the merged seams are swapped in and the stages that still have
   * listeners start again against them (fresh baselines). An unchanged relaunch restarts nothing.
   */
  rebind(env: ProcessEnv, onError?: (error: unknown) => void): void {
    if (onError !== undefined) this.#report.fn = onError;
    const merged: Record<string, unknown> = {};
    let changed = false;
    for (const key of SEAM_KEYS) {
      const next = env[key] ?? this.#env[key];
      if (next !== undefined) merged[key] = next;
      if (next !== this.#env[key]) changed = true;
    }
    if (!changed) return;
    this.#stopAll(); // OLD seams
    this.#env = merged as ProcessEnv;
    this.#resolved = undefined;
    this.#sync();
  }

  /**
   * The latest reading of `stage`. Stateless stages are read LIVE (guarded: undefined when the runtime cannot answer
   * or the read threw, which is reported). A WINDOWED stage (cpu, eventLoop, utilization, gc) cannot be re-read
   * without consuming its window, so it answers the last sample of the current run: undefined until the first
   * tick (a baseline would be a made-up reading: a zero-length window has no CPU share to report), and undefined
   * while the stage is not armed.
   */
  current<S extends Stage>(stage: S): ProcessEvents[S] | undefined {
    if (WINDOWED.has(stage)) {
      const run = this.#armed.get(stage);
      return run === undefined
        ? undefined
        : (this.#last.get(stage) as ProcessEvents[S] | undefined);
    }
    this.#peekOnly = !this.#armed.has(stage);
    try {
      const value = this.#makeRun(stage).read() as ProcessEvents[S] | undefined;
      return value === undefined ? undefined : { ...value };
    } catch (error) {
      this.#onError(error);
      return undefined;
    } finally {
      this.#peekOnly = false;
    }
  }

  /**
   * `current()` for a report-time end sample: a LIVE read only. The same as `current()` for a stateless stage, except that a
   * figure that is only available from a cache is left out: on macOS without a native source `free` comes from a rare async
   * `vm_stat` read whose value lives up to two of its intervals, so writing it at the report's timestamp would carry an old
   * reading as a new one. `total` and every other field are live. A windowed stage answers `current()`'s last sample, which is
   * not live: use {@link sampleWindow} for those.
   */
  sampleLive<S extends Stage>(stage: S): ProcessEvents[S] | undefined {
    this.#liveOnly = true;
    try {
      return this.current(stage);
    } finally {
      this.#liveOnly = false;
    }
  }

  /**
   * ONE report-time reading of a RATE stage over the partial window since its last tick (or arming), for a consumer closing a
   * recording before the next tick would. A probe, not a tick: it emits nothing and consumes nothing, so the next tick still
   * measures its whole interval. Undefined (never a zero) while the stage is not armed, while the window is shorter than half
   * the sampling interval, when the runtime or an injected source cannot look without consuming, or when the read throws
   * (reported). A payload is a fresh copy.
   */
  sampleWindow<S extends keyof ProcessProbes>(stage: S): ProcessProbes[S] | undefined {
    const run = this.#armed.get(stage);
    if (run?.peek === undefined) return undefined;
    try {
      const value = run.peek((this.#env.intervalMs ?? DEFAULT_INTERVAL_MS) / 2);
      return value === undefined ? undefined : ({ ...(value as object) } as ProcessProbes[S]);
    } catch (error) {
      this.#onError(error);
      return undefined;
    }
  }

  /** Test/teardown: drop EVERY listener (which releases every stage and the timer). */
  reset(): void {
    this.removeAllListeners();
  }

  // Activation is per stage (onListenersChanged); the whole-tracker hook has nothing to do.
  protected onActivate(): void {}

  protected override onListenersChanged(): void {
    this.#sync();
  }

  #onError(error: unknown): void {
    try {
      this.#report.fn?.(error);
    } catch {
      /* the reporter itself failed */
    }
  }

  #sync(): void {
    for (const stage of STAGES) {
      if (this.listenerCount(stage) === 0) this.#stopStage(stage);
      else if (!this.#armed.has(stage)) this.#startStage(stage);
    }
    this.#syncTimer();
  }

  #startStage(stage: Stage): void {
    try {
      const run = this.#makeRun(stage);
      this.#armed.set(stage, run);
    } catch (error) {
      this.#onError(error); // left unarmed: retried on the next listener change / rebind
    }
  }

  #stopStage(stage: Stage): void {
    const run = this.#armed.get(stage);
    this.#armed.delete(stage);
    this.#last.delete(stage);
    if (run === undefined) return;
    try {
      run.stop();
    } catch (error) {
      this.#onError(error); // one failing stop must not strand another stage
    }
  }

  #stopAll(): void {
    for (const stage of [...this.#armed.keys()]) this.#stopStage(stage);
    this.#clearTimer();
  }

  #syncTimer(): void {
    // A stage the runtime can never answer (gated off: NOOP_RUN) must not keep a timer alive for nothing.
    if (![...this.#armed.values()].some((run) => run !== NOOP_RUN)) {
      this.#clearTimer();
      return;
    }
    if (this.#timer !== null) return;
    const scheduler = this.#env.scheduler ?? defaultScheduler;
    const gen = ++this.#gen;
    try {
      const handle = scheduler.setInterval(() => {
        if (gen === this.#gen) this.#tick();
      }, this.#env.intervalMs ?? DEFAULT_INTERVAL_MS);
      this.#timer = { handle, scheduler };
    } catch (error) {
      this.#gen += 1;
      this.#onError(error);
      // Nothing would ever read these stages: do not leave an observer/histogram running for them.
      this.#stopAll();
    }
  }

  #clearTimer(): void {
    const timer = this.#timer;
    this.#timer = null;
    this.#gen += 1;
    if (timer === null) return;
    try {
      timer.scheduler.clearInterval(timer.handle);
    } catch (error) {
      this.#onError(error);
    }
  }

  #tick(): void {
    const gen = this.#gen;
    for (const stage of [...this.#armed.keys()]) {
      if (gen !== this.#gen) return; // a listener tore this run down (or rebound the seams) mid-tick
      const run = this.#armed.get(stage); // a listener may have removed it mid-tick
      if (run === undefined) continue;
      let value: unknown;
      try {
        value = run.read();
      } catch (error) {
        this.#onError(error);
        continue;
      }
      if (value === undefined) continue; // absence, never zero
      if (WINDOWED.has(stage)) this.#last.set(stage, value);
      // Emitted payloads are copies: a subscriber cannot mutate the retained sample.
      this.emit(stage, { ...(value as object) } as never);
    }
  }

  #resolve(): Resolved {
    if (this.#resolved !== undefined) return this.#resolved;
    const env = this.#env;
    const perf = env.perfHooks ?? realPerfHooks;
    // `??` / explicit gates (never a spread over defaults): an injected source wins; otherwise the default is wired
    // only where the runtime can give a true value, and an unwired source means the stage is ABSENT.
    const platform = env.platform ?? nodeProcess.platform;
    // macOS free memory: the rare async `vm_stat` read (an injected sampler or spawn function wins).
    const vmStat =
      platform === 'darwin' && env.readsVmStat !== false
        ? (env.vmStat ??
          createVmStatSampler({
            ...(env.vmStatExecFile !== undefined ? { execFile: env.vmStatExecFile } : {}),
            // A value read on one tick must still be fresh (<= 2 sampler intervals) on the next tick, so the cache life
            // follows a slower tracker interval; never faster than 10 s (the spawn cadence).
            intervalMs: Math.max(VM_STAT_MIN_INTERVAL_MS, env.intervalMs ?? DEFAULT_INTERVAL_MS),
            onError: (error) => this.#onError(error),
          }))
        : undefined;
    const macFree = (): number | undefined =>
      vmStat === undefined || this.#liveOnly
        ? undefined
        : this.#peekOnly
          ? vmStat.peek()
          : vmStat.read();
    const resolved: Resolved = {
      vmStat,
      eventLoop:
        env.eventLoop ??
        (env.measuresEventLoopDelay !== false
          ? createGuardedEventLoopSource(perf.monitorEventLoopDelay)
          : undefined),
      gc:
        env.gc ?? (env.measuresGc !== false ? createGcSource(env.performanceObserver) : undefined),
      v8Heap:
        env.v8Heap ??
        (env.measuresV8Heap !== false ? createV8HeapReader(getHeapStatistics) : undefined),
      memoryLimit:
        env.memoryLimit ??
        (env.measuresConstrainedMemory !== false
          ? createMemoryLimitReader(nodeProcess, totalmem)
          : undefined),
      systemFree: createSystemFreeReader({
        platform,
        native:
          env.nativeAvailableMemory ??
          firstAnswer([
            createElectronMemoryReader(nodeProcess as ElectronMemoryInfoLike, platform),
          ]),
        ...(env.readsProcMeminfo === true
          ? { meminfo: env.meminfo ?? createProcMeminfoReader(platform, readProcFile) }
          : {}),
        vmStat: macFree,
        freemem: env.freeMemory ?? freemem,
        total: totalmem,
      }),
    };
    this.#resolved = resolved;
    return resolved;
  }

  /** Builds the machinery of one stage against the CURRENT seams. May throw (the caller reports it). */
  #makeRun(stage: Stage): StageRun {
    const env = this.#env;
    const res = this.#resolve();
    switch (stage) {
      case 'memory': {
        const read = env.memoryUsage ?? (() => nodeProcess.memoryUsage());
        return { read, stop: () => {} };
      }
      case 'systemMemory': {
        const read =
          env.systemMemory ??
          (() => {
            const total = totalmem();
            const free = res.systemFree();
            return free === undefined ? { total } : { total, free };
          });
        return { read, stop: () => res.vmStat?.stop() };
      }
      case 'v8Heap':
        return optionalRun(res.v8Heap);
      case 'memoryLimit':
        return optionalRun(res.memoryLimit, (bytes) => ({ bytes }));
      case 'cpu':
        return this.#cpuRun();
      case 'eventLoop': {
        const source = res.eventLoop;
        if (source === undefined) return NOOP_RUN;
        source.start();
        const nowMs = env.monotonicNowMs ?? (() => performance.now());
        let windowStart = nowMs(); // start() reset the histogram: its window opens now
        const peek = source.peek;
        return {
          read: () => {
            const value = source.read();
            windowStart = nowMs(); // conservative when an empty histogram was not reset: the probe just waits longer
            return value;
          },
          ...(peek !== undefined
            ? {
                peek: (minWindowMs: number) =>
                  nowMs() - windowStart >= minWindowMs ? peek.call(source) : undefined,
              }
            : {}),
          stop: () => source.stop(),
        };
      }
      case 'gc': {
        const source = res.gc;
        if (source === undefined) return NOOP_RUN;
        source.start();
        return { read: () => source.read(), stop: () => source.stop() };
      }
      case 'utilization': {
        // Created per run: a fresh baseline, so the first tick never spans a period nobody was listening.
        const perf = env.perfHooks ?? realPerfHooks;
        // An injected reader consumes on every call and cannot look: it has no probe.
        const guarded =
          env.eventLoopUtilization === undefined
            ? createGuardedEluReader(perf.eventLoopUtilization)
            : undefined;
        const elu = env.eventLoopUtilization ?? (guarded as { read(): number | undefined }).read;
        const nowMs = env.monotonicNowMs ?? (() => performance.now());
        let windowStart = nowMs();
        // Omit anything that is not a real percentage (NaN, infinite, negative): never reported, never zeroed.
        const wire = (utilizationPercent: number | undefined) =>
          utilizationPercent === undefined ||
          !Number.isFinite(utilizationPercent) ||
          utilizationPercent < 0
            ? undefined
            : { utilizationPercent };
        return {
          read: () => {
            const value = wire(elu());
            windowStart = nowMs();
            return value;
          },
          ...(guarded !== undefined
            ? {
                peek: (minWindowMs: number) =>
                  nowMs() - windowStart >= minWindowMs ? wire(guarded.peek()) : undefined,
              }
            : {}),
          stop: () => {},
        };
      }
    }
  }

  #cpuRun(): StageRun {
    const env = this.#env;
    const cpuUsage = env.cpuUsage ?? (() => nodeProcess.cpuUsage());
    const nowMs = env.monotonicNowMs ?? (() => performance.now());
    const cpuCount = env.cpuCount ?? (() => cpus().length);
    let last = cpuUsage();
    let lastWallMs = nowMs();
    return {
      read: () => {
        // Read BEFORE any baseline moves: a throw here fails this read and must not advance the CPU window.
        const cpu = cpuUsage();
        const wall = nowMs();
        // `os.cpus()` can be empty (some containers/Android): a share of "no cores" is unknowable, so omit the sample
        // rather than emit Infinity/NaN. Checked before the baseline moves.
        const cores = cpuCount();
        if (!(cores >= 1)) return undefined;
        const userDelta = cpu.user - last.user;
        const systemDelta = cpu.system - last.system;
        const wallMsDelta = wall - lastWallMs;
        last = cpu;
        lastWallMs = wall;
        // The CPU deltas are real regardless of the window. The SHARE is not: a zero-length (or backwards) wall window
        // has no defined percentage, so `processPct` is omitted (never written as 0%).
        // Normalized process CPU %: busy-µs / wall-µs / cores * 100.
        if (!(wallMsDelta > 0)) return { userDelta, systemDelta };
        const processPct = ((userDelta + systemDelta) / (wallMsDelta * 1000) / cores) * 100;
        return { userDelta, systemDelta, processPct };
      },
      // The SAME arithmetic over the window so far, leaving `last`/`lastWallMs` alone (nothing is consumed).
      peek: (minWindowMs) => {
        const cpu = cpuUsage();
        const wall = nowMs();
        const cores = cpuCount();
        const wallMsDelta = wall - lastWallMs;
        if (!(cores >= 1) || !(wallMsDelta >= minWindowMs) || !(wallMsDelta > 0)) return undefined;
        const busy = cpu.user - last.user + (cpu.system - last.system);
        return { processPct: (busy / (wallMsDelta * 1000) / cores) * 100 };
      },
      stop: () => {},
    };
  }
}

/** A stateless run over a reader that may be unwired (absent) or answer undefined (cannot give a true value). */
function optionalRun<T>(
  reader: (() => T | undefined) | undefined,
  wrap: (value: T) => unknown = (value) => value,
): StageRun {
  if (reader === undefined) return NOOP_RUN;
  return {
    read: () => {
      const value = reader();
      return value === undefined ? undefined : wrap(value);
    },
    stop: () => {},
  };
}

/* v8 ignore next -- only invoked on Linux (createProcMeminfoReader gates on platform); the gating and parsing are unit-tested with injected readers */
const readProcFile = (file: string): string => readFileSync(file, 'utf8');

const registry = createTrackerRegistry<ProcessTracker>();

/** A {@link ProcessEnv} plus the object the singleton is keyed on (default: the `process` object). */
export interface ProcessTrackerEnv extends ProcessEnv {
  key?: object;
}

function seamsOf(env: ProcessTrackerEnv): ProcessEnv {
  const seams: Record<string, unknown> = {};
  for (const key of SEAM_KEYS) {
    const value = env[key];
    if (value !== undefined) seams[key] = value;
  }
  return seams as ProcessEnv;
}

/**
 * The singleton ProcessTracker for the env's key (the `process` object by default). Every call (a relaunch
 * included) hands the shared tracker the latest launch's `onError` and seams (see {@link ProcessTracker.rebind});
 * nothing else of the env is kept.
 */
export function processTrackerFor(
  env: ProcessTrackerEnv = {},
  onError?: (error: unknown) => void,
): ProcessTracker {
  const seams = seamsOf(env);
  return registry.for(
    env.key ?? nodeProcess,
    () => new ProcessTracker(seams, onError),
    (tracker) => tracker.rebind(seams, onError),
  );
}

/** Test/teardown: drop the key's tracker (resetting it, so its timer and sources are released). */
export function resetProcessTracker(key: object = nodeProcess): void {
  registry.reset(key);
}
