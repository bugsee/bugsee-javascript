import {
  type CaptureDataEntry,
  CaptureDataEntryBase,
  debugIdsForFiles,
  type Scheduler,
  scrubFramePath,
} from '@bugsee/core';
import { sanitizeUrl } from '@bugsee/protocol';
import { MathCeil, MathMax, MathRound, NumberIsFinite, ObjectFromEntries } from '@bugsee/util';
import { parseStack } from './stack';

// Opt-in sampled CPU profiling in the browser, over the JS Self-Profiling API (`new Profiler({ sampleInterval,
// maxBufferSize })`, Chromium 94+). It produces the SAME `profile` FileType node does: `profile.json`, a bare V8
// `.cpuprofile` object, so the viewer's profile support is reused (docs/design/node-diagnostics.md).
//
// The page must be served with `Document-Policy: js-profiling`, otherwise the constructor throws. That, and any
// other construction failure, is reported ONCE through `onError` and the feature stays off: it never throws into
// the page. Chunks of 60 s are kept for the whole retention window (`maxRecordingTime`) under a memory backstop,
// profiling pauses while the tab is hidden, and a report `stop()`s the active profiler (a fresh one takes over) and
// merges the retained chunks into one profile.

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
  /**
   * The source-map join: `{ <callFrame.url>: <debugId> }` for the scripts of a stamped build that the profile references
   * (exact string keys, deduplicated). Absent when no script has an id.
   */
  debugIds?: Record<string, string>;
  /** The header (see `ProfileHeader`): always present on what `snapshot` returns. */
  bugsee?: ProfileHeader;
}

/**
 * The top-level `bugsee` key of `profile.json` (spec: `sdk/reporting/bundle/profile.md`). DevTools and speedscope ignore
 * unknown keys. It always carries the wall-clock anchor; the truncation fields ride it only when the memory backstop
 * dropped chunks that were still inside the window.
 */
export interface ProfileHeader {
  /**
   * Epoch milliseconds at which the profile's clock (`performance.now()`'s) read 0, measured when the profile is assembled: the wall time of a
   * sample is `timeOriginEpochMs + (startTime + sum(timeDeltas)) / 1000`.
   */
  timeOriginEpochMs: number;
  truncated?: true;
  /** The budget that tripped (the most recent drop's). */
  reason?: 'samples' | 'stacks';
  droppedChunks?: number;
  droppedSamples?: number;
}

/**
 * Resources sent through the URL sanitizer BEFORE the crash-frame scrubber (see `convertProfilerTraces`): any scheme with no `://`. A `data:` url is
 * redacted by the scrubber itself since #654 (to the sanitizer's own `data:%3Credacted%3E`), so its branch here only keeps the two paths identical.
 */
const SANITIZE_FIRST = /^\s*data:|^(?!.*:\/\/)/i;

/** V8's own name for time with no JS on the stack (native work, or idle): a sample that carries no `stackId`. */
const PROGRAM = '(program)';
/**
 * A gap between two chunks above this (100 ms: ten default sampling intervals), or above GAP_INTERVALS configured
 * sampling intervals when those are long, is a pause, not sampling jitter. The filler then sits one sampling
 * interval after the last real sample.
 */
const GAP_MICROS = 100_000;
const GAP_INTERVALS = 5;

/**
 * Convert sampled traces to ONE V8 cpuprofile. Each trace stack becomes one call-tree node (its `parentId` is the
 * caller), the traces' trees are kept side by side under a single root (their stack ids are per trace), and
 * `resources` (script URLs) are scrubbed like a crash frame's `file` (URL sanitizer included). Samples earlier than `cutoffMs` are dropped, so the
 * result spans at most the rolling window. `undefined` when no sample remains.
 */
export function convertProfilerTraces(
  traces: readonly ProfilerTrace[],
  cutoffMs = -Infinity,
  sampleIntervalMs = DEFAULT_SAMPLE_INTERVAL_MS,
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
  const ensureProgram = (): number => {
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
    return programId;
  };
  const points: Array<{ id: number; time: number }> = [];
  let trimmed = false;
  // The first and last kept sample time (microseconds) of each trace that kept any, in trace order.
  const spans: Array<[number, number]> = [];

  for (const trace of traces) {
    const before = points.length;
    // Whatever a crash frame of the same script carries as its `file` (and so what the debug-id registrations are keyed by); a
    // `data:` script is redacted to the same `data:%3Credacted%3E` in a crash frame (#654) and is never stamped.
    const urls = trace.resources.map((resource) =>
      // A URL goes through the crash-frame scrubber alone: it sanitizes it itself, once (a `file://`/`webpack://` query tail too;
      // sanitizing first would encode a nested url twice and no longer equal a crash frame's `file`). The sanitizer runs FIRST only
      // where the scrubber would not reach it: a scheme with no `://` (a `data:` url too, though the scrubber redacts that to the same name).
      scrubFramePath(SANITIZE_FIRST.test(resource) ? sanitizeUrl(resource) : resource),
    );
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
      if (sample.timestamp < cutoffMs) {
        trimmed = true;
        continue;
      }
      let id = sample.stackId === undefined ? undefined : ids[sample.stackId];
      if (id === undefined) id = ensureProgram();
      (nodes[id - 1] as CpuProfileNode).hitCount += 1;
      points.push({ id, time: MathRound(sample.timestamp * 1000) });
    }
    if (points.length > before) {
      // a trace's samples are in time order: its kept span runs from its first kept sample to its last
      spans.push([
        (points[before] as { time: number }).time,
        (points[points.length - 1] as { time: number }).time,
      ]);
    }
  }

  if (points.length === 0) return undefined;
  // A sample's node runs until the NEXT sample, so the silent gap between two chunks (a hidden tab pauses the profiler)
  // would be charged to the last stack before it. Chromium samples every ~10 ms even when idle: a gap between chunks
  // this long is ours, and one `(program)` sample just after the last real sample of the earlier chunk closes that
  // stack, leaving the rest of the gap as non-JS time.
  const withFillers = points; // sorted below, once the fillers are in
  for (let i = 0; i + 1 < spans.length; i++) {
    const [, earlierLast] = spans[i] as [number, number];
    const [laterFirst] = spans[i + 1] as [number, number];
    if (laterFirst - earlierLast > MathMax(GAP_MICROS, sampleIntervalMs * 1000 * GAP_INTERVALS)) {
      const id = ensureProgram();
      (nodes[id - 1] as CpuProfileNode).hitCount += 1;
      withFillers.push({ id, time: MathRound(earlierLast + sampleIntervalMs * 1000) });
    }
  }
  // A rotation starts the next profiler before the previous one is stopped, so neighbouring traces overlap in time:
  // put the samples back in time order (the sort is stable) so the deltas are real intervals.
  withFillers.sort((x, y) => x.time - y.time);
  if (trimmed) pruneUnsampledNodes(nodes, withFillers);
  const samples = withFillers.map((point) => point.id);
  const times = withFillers.map((point) => point.time);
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

/**
 * Drop the call frames no kept sample reaches: a frame only a trimmed sample used would still ship its function name
 * and script URL from outside the window. Keeps each kept sample's ancestors (so the root, id 1, stays), re-numbers
 * `nodes` sequentially (in place) and rewrites `children` and the points' ids to match.
 */
function pruneUnsampledNodes(nodes: CpuProfileNode[], points: Array<{ id: number }>): void {
  const keep = new Set<number>();
  for (const point of points) keep.add(point.id);
  const parent = new Map<number, number>();
  for (const node of nodes) for (const child of node.children) parent.set(child, node.id);
  for (const point of points) {
    for (let up = parent.get(point.id); up !== undefined && !keep.has(up); up = parent.get(up)) {
      keep.add(up);
    }
  }
  const renumbered = new Map<number, number>();
  const kept = nodes.filter((node) => keep.has(node.id));
  kept.forEach((node, i) => {
    renumbered.set(node.id, i + 1);
  });
  for (const node of kept) {
    node.children = node.children.flatMap((child) => {
      const mapped = renumbered.get(child);
      return mapped === undefined ? [] : [mapped];
    });
    node.id = renumbered.get(node.id) as number;
  }
  nodes.length = 0;
  for (const node of kept) nodes.push(node);
  for (const point of points) point.id = renumbered.get(point.id) as number;
}

/**
 * Add the `debugIds` map of the scripts `profile` references. A resolver that throws costs the map (reported through `onError`),
 * never the profile.
 */
function addDebugIds(
  profile: BrowserCpuProfile,
  resolve: (urls: string[]) => Record<string, string | null> | undefined,
  onError: ((error: unknown) => void) | undefined,
): void {
  const urls = new Set<string>();
  for (const node of profile.nodes) if (node.callFrame.url !== '') urls.add(node.callFrame.url);
  if (urls.size === 0) return; // an idle page: nothing to join
  try {
    const ids = resolve([...urls]);
    if (ids === undefined) return;
    // Only urls this profile references, with string ids, and never an empty map (a custom resolver may answer for more).
    const found = new Map<string, string>();
    for (const url of urls) {
      const id = ids[url];
      if (typeof id === 'string') found.set(url, id);
    }
    if (found.size > 0) profile.debugIds = ObjectFromEntries(found);
  } catch (error) {
    try {
      onError?.(error); // every time, not through the one-shot latch: it must not hide a later "cannot profile" report (nor be hidden by one)
    } catch {
      // a throwing host sink must not cost the profile
    }
  }
}

/** The page-visibility seam: the profiler pauses while the tab is hidden. */
export interface PageVisibility {
  isHidden(): boolean;
  /** Call `listener` on every visibility change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface SelfProfilerDeps {
  /** The page's `Profiler` constructor, or undefined where the API does not exist (everything but Chromium). */
  profilerCtor: ProfilerCtor | undefined;
  scheduler: Scheduler;
  /** The retention window (ms), `maxRecordingTime`: chunks are kept for all of it and a report holds at most this much. */
  windowMs: number;
  /** Sampling interval (ms). */
  sampleIntervalMs: number;
  /** Length of one chunk (ms). Default 60 s. */
  chunkMs?: number;
  /** Pause while hidden: stop the chunk on hidden, start a new one on visible. Absent: never paused. */
  visibility?: PageVisibility;
  /** `performance.now()`; injectable for tests. */
  perfNow?: () => number;
  /** Receives the one-time "cannot profile" report and any stop failure. */
  onError?: (error: unknown) => void;
  /** Wall-clock epoch milliseconds (default `Date.now`); the anchor is this minus `perfNow()`. Injectable for tests. */
  wallNow?: () => number;
  /**
   * The `debugIds` of the scripts a profile references (`urls` are its `callFrame.url`s, deduplicated, never empty):
   * `undefined` for none. Default: the crash-frame stamp's registrations and browser stack parser.
   */
  debugIds?: (urls: string[]) => Record<string, string | null> | undefined;
}

export interface SelfProfiler {
  /** Start sampling and the chunk rotation. A no-op (reported once) where the API or the policy is missing. */
  start(): void;
  /** The pull-at-report source: stop the active profiler (a fresh one takes over) and return the window as `profile`. */
  snapshot(now: number): Promise<CaptureDataEntry[]>;
  stop(): void;
}

/** One chunk is 60 s (Datadog's unit; Sentry's UI profiler too). */
export const CHUNK_MS = 60_000;
/** The chunk's sample buffer holds 1.5 chunks of samples (9,000 at 10 ms), so a late rotation never finds it full. */
const BUFFER_CHUNKS = 1.5;
/** A chunk shorter than this is dropped at report time (see `reportChunks`). */
export const MIN_CHUNK_MS = 5000;
const DEFAULT_SAMPLE_INTERVAL_MS = 10;
const MIN_SAMPLE_INTERVAL_MS = 10;
/** How long ONE `Profiler.stop()` is waited for (a report may queue behind a rotation's): a profile is never worth losing the report for. */
const STOP_TIMEOUT_MS = 2000;

/**
 * The memory backstop on everything retained, sized to about 23 MB of heap at the limits. Derived from the
 * measurements on #568 (headless Chromium, 10 ms): a retained sample costs about 41 B of heap (about 8 B in the
 * serialized profile.json) and a unique stack about 170 B (heap: (3,560 KB/min - 5,018 samples * 41 B) / 20,083
 * stacks; 170 B serialized too). Samples grow with time, stacks with call-path diversity, so BOTH are capped:
 *   150,000 samples * 41 B  =  ~6 MB  (30 min at the measured ~5,000 samples/min)
 *   100,000 stacks  * 170 B = ~17 MB
 * Over either, the OLDEST chunk goes first; the newest never does.
 */
export const MAX_RETAINED_SAMPLES = 150_000;
export const MAX_RETAINED_STACKS = 100_000;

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

/** A retained chunk: its trace, and whether a report (not the timer, a full buffer or a hide) ended it. */
interface Chunk {
  trace: ProfilerTrace;
  byReport: boolean;
}

const sumSamples = (lost: readonly { samples: number }[]): number => {
  let sum = 0;
  for (const d of lost) sum += d.samples;
  return sum;
};
const lastTime = (t: ProfilerTrace): number => t.samples[t.samples.length - 1]?.timestamp ?? -1;
const spanMs = (t: ProfilerTrace): number =>
  t.samples.length === 0 ? 0 : lastTime(t) - (t.samples[0] as { timestamp: number }).timestamp;

export function createSelfProfiler(deps: SelfProfilerDeps): SelfProfiler {
  const { profilerCtor, scheduler, onError, visibility } = deps;
  // An invalid option value (not a positive finite number) falls back to the default rather than breaking the profiler.
  const positive = (value: number, fallback: number): number =>
    NumberIsFinite(value) && value > 0 ? value : fallback;
  const windowMs = positive(deps.windowMs, 60_000);
  // Chromium samples no faster than every 10 ms: a smaller request would only inflate the buffer sized from it.
  const sampleIntervalMs = MathMax(
    positive(deps.sampleIntervalMs, DEFAULT_SAMPLE_INTERVAL_MS),
    MIN_SAMPLE_INTERVAL_MS,
  );
  const perfNow = deps.perfNow ?? ((): number => performance.now());
  const wallNow = deps.wallNow ?? ((): number => Date.now());
  const debugIdsFor = deps.debugIds ?? ((urls: string[]) => debugIdsForFiles(urls, { parseStack }));
  const chunkMs = positive(deps.chunkMs ?? CHUNK_MS, CHUNK_MS);
  // The buffer is sized from the CHUNK, never the window: it is bounded however long `maxRecordingTime` is.
  const maxBufferSize = MathCeil((chunkMs / sampleIntervalMs) * BUFFER_CHUNKS);

  let active: ProfilerLike | undefined;
  let handle: unknown;
  let unsubscribe: (() => void) | undefined;
  let started = false;
  let refused = false;
  let stopped = false;
  let reported = false;
  let completed: Chunk[] = [];
  // Chunks the backstop dropped that were still inside the window: when each ended, and its samples.
  let dropped: { end: number; samples: number; reason: 'samples' | 'stacks' }[] = [];
  // Rotation (the timer, a full buffer, a visibility change) and a report's collect all stop+restart the profiler: one at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task);
    // The queue survives a task that throws (e.g. a failing injected scheduler): the caller still sees the rejection.
    chain = next.catch(() => undefined);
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
    try {
      // start() has already reported and bailed where there is no constructor: open() only runs with one.
      const profiler = new (profilerCtor as ProfilerCtor)({
        sampleInterval: sampleIntervalMs,
        maxBufferSize,
      });
      // The profiler stops itself when its buffer fills: take the trace and start over right away.
      profiler.addEventListener?.('samplebufferfull', () => {
        // Checked again when the task RUNS: a report or hide queued ahead of it may have replaced `active` by then.
        if (profiler === active) {
          void enqueue(() => (profiler === active ? rotate(false) : Promise.resolve()));
        }
      });
      return profiler;
    } catch (error) {
      // Latched off (no more visibility events reach us): a policy refusal is permanent for this document, and every retry would log a console error and
      // a `document-policy-violation` report (which a customer's reporting endpoint would also receive).
      refused = true;
      unsubscribe?.();
      unsubscribe = undefined;
      disarm(); // a refusal during a rotation leaves the old timer running
      report(new Error(`${SELF_PROFILING_POLICY_HINT} (${String(error)})`));
      return undefined;
    }
  };

  const keep = (trace: ProfilerTrace, byReport: boolean): void => {
    if (trace.samples.length === 0) return; // nothing to keep: hide/show cycles must not grow the list
    const cutoff = perfNow() - windowMs;
    completed.push({ trace, byReport });
    completed = completed.filter((c) => lastTime(c.trace) >= cutoff);
    dropped = dropped.filter((d) => d.end >= cutoff);
    // Backstop: the oldest chunk goes first, the newest (just pushed) never.
    const total = (pick: (t: ProfilerTrace) => number): number => {
      let sum = 0;
      for (const c of completed) sum += pick(c.trace);
      return sum;
    };
    const reason = (): 'samples' | 'stacks' | undefined =>
      total((t) => t.samples.length) > MAX_RETAINED_SAMPLES
        ? 'samples'
        : total((t) => t.stacks.length) > MAX_RETAINED_STACKS
          ? 'stacks'
          : undefined;
    for (let why = reason(); why !== undefined && completed.length > 1; why = reason()) {
      const oldest = (completed.shift() as Chunk).trace;
      dropped.push({ end: lastTime(oldest), samples: oldest.samples.length, reason: why });
    }
  };

  // Stop the active profiler and, unless `resume`, start no replacement (a hidden tab). The replacement starts BEFORE
  // the stop settles, so no sampling gap opens between two chunks.
  async function rotate(byReport: boolean, resume = true): Promise<void> {
    const old = active;
    if (old === undefined || stopped) return;
    // A tab that went hidden while this task was queued gets no replacement (the visibility task behind it would
    // otherwise find a running profiler it reads as already paused): the timer stops too, a resume re-arms both.
    active = resume && visibility?.isHidden() !== true ? open() : undefined;
    if (resume && active === undefined) disarm();
    // A report starts a fresh chunk: restart the timer with it, or the old timer would cut a sliver (< 5 s, so
    // dropped later) out of the chunk right after the report, leaving a hole in every following profile.
    if (byReport && active !== undefined && handle !== undefined) {
      try {
        scheduler.clearInterval(handle);
        startTimer();
      } catch (error) {
        report(error); // a failing scheduler must not skip the stop below, nor poison the queue
      }
    }
    try {
      const stopping = await withTimeout(old.stop(), STOP_TIMEOUT_MS);
      if (!stopped) keep(stopping, byReport); // a stop() that landed meanwhile has already dropped the window
    } catch (error) {
      // The replacement is already running; the chunk just ended is lost. Reported once like every other failure.
      report(error);
    }
  }

  // Each interval carries a generation: a tick already QUEUED when a report restarts (or a hide stops) the timer
  // belongs to the old one and must not cut a sliver out of the fresh chunk.
  let timerGeneration = 0;
  const startTimer = (): void => {
    const generation = ++timerGeneration;
    handle = scheduler.setInterval(
      () =>
        void enqueue(() => (generation === timerGeneration ? rotate(false) : Promise.resolve())),
      chunkMs,
    );
  };
  const arm = (): void => {
    active = open();
    if (active !== undefined) startTimer();
  };
  const disarm = (): void => {
    timerGeneration++;
    const stale = handle;
    handle = undefined;
    if (stale === undefined) return;
    try {
      scheduler.clearInterval(stale);
    } catch (error) {
      report(error); // a failing scheduler must not skip the profiler stop that follows, nor poison the queue
    }
  };

  // Reconcile with the tab's visibility: hidden stops the chunk (no replacement), visible starts a new one.
  // `sawHidden` remembers a hide whose task has not run yet: a show queued behind it (both behind a pending stop)
  // would otherwise find the tab visible and leave the running chunk spanning the hidden interval. The chunk is
  // ended when this task runs; the show's own queued task then opens the next one.
  let sawHidden = false;
  const syncVisibility = (): Promise<void> =>
    enqueue(async () => {
      if (stopped || refused || visibility === undefined) return;
      const hide = sawHidden || visibility.isHidden();
      sawHidden = false;
      if (hide) {
        disarm();
        await rotate(false, false);
      } else if (active === undefined) {
        arm();
      }
    });

  /**
   * The chunks a report carries: those inside the window, minus any shorter than MIN_CHUNK_MS (a sliver a hide cut
   * short, or a full-buffer rotation, is noise in the MIDDLE of a history). NOT dropped: a chunk a REPORT ended
   * (the moments before an incident, however short) and every short chunk NEWER than the newest substantial one
   * (the lead-up to this report: a report right after a resume finds the fresh chunk holding a handful of samples,
   * and the short chunk before the hide is the only record of what the page was doing).
   */
  const reportChunks = (cutoff: number): ProfilerTrace[] => {
    let lastSubstantial = -1;
    completed.forEach((c, i) => {
      if (spanMs(c.trace) >= MIN_CHUNK_MS) lastSubstantial = i;
    });
    return completed
      .filter((c, i) => c.byReport || i > lastSubstantial || spanMs(c.trace) >= MIN_CHUNK_MS)
      .filter((c) => lastTime(c.trace) >= cutoff)
      .map((c) => c.trace);
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      if (profilerCtor === undefined) {
        report(new Error(SELF_PROFILING_POLICY_HINT));
        return;
      }
      if (visibility !== undefined) {
        unsubscribe = visibility.subscribe(() => {
          if (visibility.isHidden()) sawHidden = true;
          void syncVisibility().catch(report);
        });
        if (visibility.isHidden()) return; // starts at the first visible
      }
      arm();
    },
    snapshot(now) {
      return enqueue(async () => {
        if (stopped) return [];
        await rotate(true);
        try {
          const cutoff = perfNow() - windowMs;
          const profile = convertProfilerTraces(reportChunks(cutoff), cutoff, sampleIntervalMs);
          if (profile === undefined) return [];
          addDebugIds(profile, debugIdsFor, onError);
          const lost = dropped.filter((d) => d.end >= cutoff);
          profile.bugsee = {
            // Measured now, against the clock the samples are on (`performance.now()`): places samples taken AFTER a page-clock
            // adjustment or a suspend correctly, which `performance.timeOrigin + performance.now()` does not (earlier ones are off by the jump).
            timeOriginEpochMs: MathRound(wallNow() - perfNow()),
            ...(lost.length > 0
              ? {
                  truncated: true as const,
                  reason: (lost[lost.length - 1] as { reason: 'samples' | 'stacks' }).reason,
                  droppedChunks: lost.length,
                  droppedSamples: sumSamples(lost),
                }
              : {}),
          };
          return [new CaptureDataEntryBase('profile', now, profile)];
        } catch (error) {
          report(error); // a malformed trace costs the profile, never the report
          return [];
        }
      });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      disarm();
      unsubscribe?.();
      unsubscribe = undefined;
      const last = active;
      active = undefined;
      completed = [];
      dropped = [];
      last?.stop().catch(() => undefined);
    },
  };
}
