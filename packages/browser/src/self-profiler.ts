import { type CaptureDataEntry, CaptureDataEntryBase, type Scheduler } from '@bugsee/core';
import { sanitizeUrl } from '@bugsee/protocol';
import { MathCeil, MathMax, MathMin, MathRound, NumberIsFinite } from '@bugsee/util';

// Opt-in sampled CPU profiling in the browser, over the JS Self-Profiling API (`new Profiler({ sampleInterval,
// maxBufferSize })`, Chromium 94+). It produces the SAME `profile` FileType node does: `profile.json`, a bare V8
// `.cpuprofile` object, so the viewer's profile support is reused (docs/design/node-diagnostics.md).
//
// The page must be served with `Document-Policy: js-profiling`, otherwise the constructor throws. That, and any
// other construction failure, is reported ONCE through `onError` and the feature stays off: it never throws into
// the page. Rolling window like node: the profiler is restarted every `windowMs`, the traces of the last window
// are kept, and a report `stop()`s the active profiler (restarting a fresh one) and converts what it has.

/** `ProfilerTrace` (JS Self-Profiling spec). Timestamps are milliseconds on the `performance.now()` scale. */
export interface ProfilerTrace {
  resources: string[];
  frames: { name: string; resourceId?: number; line?: number; column?: number }[];
  stacks: { parentId?: number; frameId: number }[];
  samples: { timestamp: number; stackId?: number }[];
}

/** The `Profiler` instance surface this module uses. */
export interface ProfilerLike {
  stop(): Promise<ProfilerTrace>;
  addEventListener?(type: 'samplebufferfull', listener: () => void): void;
}

export type ProfilerCtor = new (init: {
  sampleInterval: number;
  maxBufferSize: number;
}) => ProfilerLike;

/** One call-tree node of a V8 `.cpuprofile`. */
interface CpuProfileNode {
  id: number;
  callFrame: {
    functionName: string;
    scriptId: string;
    url: string;
    lineNumber: number;
    columnNumber: number;
  };
  hitCount: number;
  children: number[];
}

/** The V8 `.cpuprofile` object (what node's `Profiler.stop` returns). */
export interface BrowserCpuProfile {
  nodes: CpuProfileNode[];
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
}

/** V8's own name for time with no JS on the stack (native work, or idle): a sample that carries no `stackId`. */
const PROGRAM = '(program)';

/**
 * Convert sampled traces to ONE V8 cpuprofile. Each trace stack becomes one call-tree node (its `parentId` is the
 * caller), the traces' trees are kept side by side under a single root (their stack ids are per trace), and
 * `resources` (script URLs) go through the URL sanitizer. Samples earlier than `cutoffMs` are dropped, so the
 * result spans at most the rolling window. `undefined` when no sample remains.
 */
export function convertProfilerTraces(
  traces: readonly ProfilerTrace[],
  cutoffMs = Number.NEGATIVE_INFINITY,
): BrowserCpuProfile | undefined {
  const nodes: CpuProfileNode[] = [
    {
      id: 1,
      callFrame: {
        functionName: '(root)',
        scriptId: '0',
        url: '',
        lineNumber: -1,
        columnNumber: -1,
      },
      hitCount: 0,
      children: [],
    },
  ];
  let programId: number | undefined;
  const points: Array<{ id: number; time: number }> = [];

  for (const trace of traces) {
    const urls = trace.resources.map((resource) => sanitizeUrl(resource));
    const ids: number[] = [];
    for (const stack of trace.stacks) {
      const frame = trace.frames[stack.frameId];
      const id = nodes.length + 1;
      ids.push(id);
      nodes.push({
        id,
        callFrame: {
          functionName: frame?.name ?? '',
          scriptId: '0',
          url: frame?.resourceId === undefined ? '' : (urls[frame.resourceId] ?? ''),
          // The Profiler API counts lines and columns from 1 (verified in Chromium); a cpuprofile from 0.
          lineNumber: frame?.line === undefined ? -1 : frame.line - 1,
          columnNumber: frame?.column === undefined ? -1 : frame.column - 1,
        },
        hitCount: 0,
        children: [],
      });
    }
    trace.stacks.forEach((stack, index) => {
      const parent = stack.parentId === undefined ? undefined : ids[stack.parentId];
      // A stack with no (or an unknown, or its own) parent hangs off the root.
      const parentNode =
        parent === undefined || parent === ids[index] ? nodes[0] : nodes[parent - 1];
      parentNode?.children.push(ids[index] as number);
    });
    for (const sample of trace.samples) {
      if (sample.timestamp < cutoffMs) continue;
      let id = sample.stackId === undefined ? undefined : ids[sample.stackId];
      if (id === undefined) {
        if (programId === undefined) {
          programId = nodes.length + 1;
          nodes.push({
            id: programId,
            callFrame: {
              functionName: PROGRAM,
              scriptId: '0',
              url: '',
              lineNumber: -1,
              columnNumber: -1,
            },
            hitCount: 0,
            children: [],
          });
          nodes[0]?.children.push(programId);
        }
        id = programId;
      }
      (nodes[id - 1] as CpuProfileNode).hitCount += 1;
      points.push({ id, time: MathRound(sample.timestamp * 1000) });
    }
  }

  if (points.length === 0) return undefined;
  // A rotation starts the next profiler before the previous one is stopped, so neighbouring traces overlap in time:
  // put the samples back in time order (the sort is stable) so the deltas are real intervals.
  points.sort((a, b) => a.time - b.time);
  const samples = points.map((point) => point.id);
  const times = points.map((point) => point.time);
  const startTime = times[0] as number;
  return {
    nodes,
    startTime,
    endTime: times[times.length - 1] as number,
    samples,
    // Microseconds since the previous sample (the first since startTime); the samples are in time order.
    timeDeltas: times.map((t, i) => t - (i === 0 ? startTime : (times[i - 1] as number))),
  };
}

export interface SelfProfilerDeps {
  /** The page's `Profiler` constructor, or undefined where the API does not exist (everything but Chromium). */
  profilerCtor: ProfilerCtor | undefined;
  scheduler: Scheduler;
  /** The rolling window (ms): the profiler restarts this often and a report holds at most this much. */
  windowMs: number;
  /** Sampling interval (ms). */
  sampleIntervalMs: number;
  /** `performance.now()`; injectable for tests. */
  perfNow?: () => number;
  /** Receives the one-time "cannot profile" report and any stop failure. */
  onError?: (error: unknown) => void;
}

export interface SelfProfiler {
  /** Start sampling and the rolling restart. A no-op (reported once) where the API or the policy is missing. */
  start(): void;
  /** The pull-at-report source: stop the active profiler (a fresh one takes over) and return the window as `profile`. */
  snapshot(now: number): Promise<CaptureDataEntry[]>;
  stop(): void;
}

/** Headroom over the samples a window should hold, so the buffer is not full before the window ends. */
const BUFFER_HEADROOM = 1.25;
const DEFAULT_WINDOW_MS = 60_000;
/**
 * The longest rotation period (and the window the buffer is sized for): 10 minutes. A timer delay above 2^31-1 ms
 * (~24.8 days) overflows and the timer then fires at once, continuously; and a buffer sized from a huge window is
 * itself unbounded. The report-time cutoff still honours the requested window.
 */
export const MAX_ROTATION_WINDOW_MS = 600_000;
const DEFAULT_SAMPLE_INTERVAL_MS = 10;
const MIN_SAMPLE_INTERVAL_MS = 10;
/** How long ONE `Profiler.stop()` is waited for (a report may queue behind a rotation's): a profile is never worth losing the report for. */
const STOP_TIMEOUT_MS = 2000;

export const SELF_PROFILING_POLICY_HINT =
  'JS Self-Profiling needs a Chromium browser and the response header `Document-Policy: js-profiling`; CPU profiling is off.';

/** Settle with `promise`, or reject after `ms` (the timer is always cleared). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Profiler.stop() did not settle')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createSelfProfiler(deps: SelfProfilerDeps): SelfProfiler {
  const { profilerCtor, scheduler, onError } = deps;
  // An invalid option value (not a positive finite number) falls back to the default rather than breaking the profiler.
  const positive = (value: number, fallback: number): number =>
    NumberIsFinite(value) && value > 0 ? value : fallback;
  const windowMs = positive(deps.windowMs, DEFAULT_WINDOW_MS);
  // Chromium samples no faster than every 10 ms: a smaller request would only inflate the buffer sized from it.
  const sampleIntervalMs = MathMax(
    positive(deps.sampleIntervalMs, DEFAULT_SAMPLE_INTERVAL_MS),
    MIN_SAMPLE_INTERVAL_MS,
  );
  const perfNow = deps.perfNow ?? ((): number => performance.now());
  const rotationMs = MathMin(windowMs, MAX_ROTATION_WINDOW_MS);
  const maxBufferSize = MathCeil((rotationMs / sampleIntervalMs) * BUFFER_HEADROOM);

  let active: ProfilerLike | undefined;
  let handle: unknown;
  let stopped = false;
  let reported = false;
  let completed: ProfilerTrace[] = [];
  // Rotation (the timer, a full buffer) and a report's collect all stop+restart the profiler: one at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task);
    chain = next; // every task settles: rotate() and snapshot() catch their own failures
    return next;
  };

  const report = (error: unknown): void => {
    if (reported) return;
    reported = true;
    try {
      onError?.(error);
    } catch {
      // a throwing host sink must not break the page
    }
  };

  const open = (): ProfilerLike | undefined => {
    if (profilerCtor === undefined) {
      report(new Error(SELF_PROFILING_POLICY_HINT));
      return undefined;
    }
    try {
      const profiler = new profilerCtor({ sampleInterval: sampleIntervalMs, maxBufferSize });
      // The profiler stops itself when its buffer fills: take the trace and start over right away.
      profiler.addEventListener?.('samplebufferfull', () => {
        if (profiler === active) void enqueue(rotate);
      });
      return profiler;
    } catch (error) {
      report(new Error(`${SELF_PROFILING_POLICY_HINT} (${String(error)})`));
      return undefined;
    }
  };

  const keep = (trace: ProfilerTrace): void => {
    const cutoff = perfNow() - windowMs;
    completed.push(trace);
    completed = completed.filter(
      (t) => (t.samples[t.samples.length - 1]?.timestamp ?? -1) >= cutoff,
    );
  };

  async function rotate(): Promise<void> {
    const old = active;
    if (old === undefined || stopped) return;
    active = open();
    try {
      const stopping = await withTimeout(old.stop(), STOP_TIMEOUT_MS);
      if (!stopped) keep(stopping); // a stop() that landed meanwhile has already dropped the window
    } catch (error) {
      // The replacement is already running; the window just ended is lost. Reported once like every other failure.
      report(error);
    }
  }

  return {
    start() {
      if (stopped || active !== undefined) return;
      active = open();
      if (active !== undefined) {
        handle = scheduler.setInterval(() => void enqueue(rotate), rotationMs);
      }
    },
    snapshot(now) {
      return enqueue(async () => {
        if (stopped) return [];
        await rotate();
        try {
          const profile = convertProfilerTraces(completed, perfNow() - windowMs);
          return profile === undefined ? [] : [new CaptureDataEntryBase('profile', now, profile)];
        } catch (error) {
          report(error); // a malformed trace costs the profile, never the report
          return [];
        }
      });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (handle !== undefined) scheduler.clearInterval(handle);
      handle = undefined;
      const last = active;
      active = undefined;
      completed = [];
      last?.stop().catch(() => undefined);
    },
  };
}
