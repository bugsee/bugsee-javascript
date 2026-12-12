import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

// Guarded, LAZY event-loop sources for node-family runtimes with PARTIAL perf_hooks (Bun). Nothing is
// constructed or enabled until start(): a source that is never started costs nothing, and a runtime whose
// monitorEventLoopDelay throws degrades to "lag omitted" rather than aborting SDK startup.

export interface EventLoopSource {
  /**
   * Mean/max/p99 lag (ms) since the previous read, or undefined when the runtime cannot measure it. A field the
   * histogram reports as non-finite is OMITTED from the result (never zeroed); when none is usable the read is undefined.
   */
  read(): { meanMs?: number; maxMs?: number; p99Ms?: number } | undefined;
  /**
   * The SAME statistics over the window so far, WITHOUT consuming it (no reset): the next `read()` still covers the whole
   * window. Optional: a source that cannot look without consuming (an injected one) simply has no end-of-window probe.
   */
  peek?(): { meanMs?: number; maxMs?: number; p99Ms?: number } | undefined;
  start(): void;
  stop(): void;
}

/** The slice of an event-loop-delay histogram the lag metrics read. */
export interface DelayHistogram {
  enable(): void;
  disable?(): void;
  reset(): void;
  /** Samples taken since the last reset (Node). Absent on runtimes that do not expose it. */
  readonly count?: number;
  readonly mean: number;
  readonly max: number;
  percentile(p: number): number;
}
export interface Elu {
  utilization: number;
  /** Present on a real implementation; used to tell "not implemented" from "idle" — see `eluUnavailable`. */
  idle?: number;
  active?: number;
}
/** The two perf_hooks primitives the event-loop metrics need (partial on Bun, so injected). */
export interface PerfHooks {
  monitorEventLoopDelay: () => DelayHistogram;
  eventLoopUtilization: (a?: Elu, b?: Elu) => Elu;
}

export const realPerfHooks: PerfHooks = {
  monitorEventLoopDelay: () => monitorEventLoopDelay(),
  eventLoopUtilization: (a, b) =>
    (performance.eventLoopUtilization as (a?: Elu, b?: Elu) => Elu)(a, b),
};

/**
 * Does this delta mean "the runtime does not implement ELU" rather than "the loop was idle"?
 *
 * `performance.eventLoopUtilization()` exists on Bun and does not throw — it simply answers
 * `{idle:0, active:0, utilization:0}` for ever. Measured 2026-09-01, after a 120ms CPU burn and a 60ms
 * sleep: node reported `{idle:61.0, active:0.118}` while Bun reported zeros. A throw-guard
 * cannot see that, so the SDK shipped a confident 0% utilization — which reads, to whoever opens the
 * report, exactly like a perfectly healthy idle process.
 *
 * `idle` is the discriminator, not `utilization`: on any honest implementation idle accumulates
 * wall-clock time between samples, so at a 1s cadence it cannot be zero. A process that genuinely did
 * nothing reports utilization 0 with a non-zero idle, and that reading is true and worth keeping.
 */
export const eluUnavailable = (delta: { idle?: number; active?: number }): boolean =>
  delta.idle === 0 && delta.active === 0;

/** ns → ms; undefined (omit, never zero) when a sampled histogram still reports a non-finite field. */
const lagMs = (ns: number): number | undefined => (Number.isFinite(ns) ? ns / 1e6 : undefined);

/**
 * Has the histogram taken no sample yet? Right after enable()+reset() its mean is NaN and max/p99 are ~0 —
 * reading it then would fabricate a "healthy loop" baseline. `count` is authoritative when the runtime
 * exposes it; otherwise a non-finite mean is the tell.
 */
const isEmpty = (h: DelayHistogram): boolean =>
  typeof h.count === 'number' ? h.count === 0 : !Number.isFinite(h.mean);

/** The histogram's statistics (ms), consuming the window only when `consume`. Undefined (never zero) when nothing usable. */
function summarize(
  histogram: DelayHistogram | undefined,
  consume: boolean,
): { meanMs?: number; maxMs?: number; p99Ms?: number } | undefined {
  if (histogram === undefined) return undefined; // not started: omit, never zero
  try {
    if (isEmpty(histogram)) return undefined; // nothing measured yet: omit, never a fake zero
    const meanMs = lagMs(histogram.mean);
    const maxMs = lagMs(histogram.max);
    const p99Ms = lagMs(histogram.percentile(99));
    if (consume) histogram.reset();
    if (meanMs === undefined && maxMs === undefined && p99Ms === undefined) return undefined;
    return {
      ...(meanMs !== undefined ? { meanMs } : {}),
      ...(maxMs !== undefined ? { maxMs } : {}),
      ...(p99Ms !== undefined ? { p99Ms } : {}),
    };
  } catch {
    return undefined;
  }
}

export function createGuardedEventLoopSource(
  monitor: () => DelayHistogram,
): Required<EventLoopSource> {
  let histogram: DelayHistogram | undefined;
  let unusable = false;
  return {
    start() {
      if (unusable) return;
      try {
        histogram ??= monitor();
        histogram.enable();
        histogram.reset();
      } catch {
        unusable = true; // a partial runtime must not abort SDK startup
        try {
          histogram?.disable?.(); // enable() may have succeeded: never leave a dropped histogram running
        } catch {
          /* best-effort */
        }
        histogram = undefined;
      }
    },
    stop() {
      try {
        histogram?.disable?.();
      } catch {
        /* best-effort */
      }
    },
    read() {
      return summarize(histogram, true);
    },
    peek() {
      return summarize(histogram, false);
    },
  };
}

// A utilization reader returning PERCENT 0-100 of the window the loop was not idle, one decimal (perf_hooks reports a
// 0..1 fraction; the wire unit is percent, like `cpu_usage_process`). `undefined` — NOT zero — whenever the runtime cannot give a real
// reading: it threw, or it answered the Bun way (idle and active both zero for ever).
export function createGuardedElu(elu: PerfHooks['eventLoopUtilization']): () => number | undefined {
  return createGuardedEluReader(elu).read;
}

/**
 * The same reader plus `peek()`: the utilization of the window since the last `read()` WITHOUT moving the baseline (a
 * report-time probe: the next `read()` still measures the whole window). Same honesty rules as `read()`.
 */
export function createGuardedEluReader(elu: PerfHooks['eventLoopUtilization']): {
  read(): number | undefined;
  peek(): number | undefined;
} {
  const toPercent = (fraction: number): number => Math.round(fraction * 1000) / 10;
  let prev: Elu;
  try {
    prev = elu();
  } catch {
    return { read: () => undefined, peek: () => undefined };
  }
  const measure = (advance: boolean): number | undefined => {
    try {
      const current = elu();
      const delta = elu(current, prev);
      if (advance) prev = current;
      return eluUnavailable(delta) ? undefined : toPercent(delta.utilization);
    } catch {
      return undefined;
    }
  };
  return { read: () => measure(true), peek: () => measure(false) };
}
