// Build timings for a JavaScript build (#402; contract: bugsee/specs#93, docs/design/web-build-registration.md §7).
//
// Two outputs, as on Android (`TimingsPayloadSerializer.kt`, `BuildTimingService.kt`):
//   - the inline SUMMARY, `build_metadata.timings` on the registration POST: `<category>_ms` sums, `total_ms`
//     (the wall-clock span, NOT the sum, so overlapping phases do not inflate it) and `top_tasks`;
//   - the `timings.json` SIDECAR (schema v1): `build_started_at_ms`, `wall_clock_ms` and `tasks[{path, category,
//     start_ms, end_ms}]`, with the offsets relative to `build_started_at_ms`.
//
// What is recorded is what a bundler's hooks let us OBSERVE, and nothing is split further than that: most
// bundlers expose a start and an end, not their phases. Tasks may therefore overlap (the plugin's own stamp runs
// inside webpack's compile), which is why `total_ms` is a span and the category sums are not parts of it.

/**
 * The JavaScript category vocabulary. The mobile ones (`managed_code`, `native`, `resources`, `packaging`) do
 * not describe a JS build. `minify` is reserved: no bundler hook isolates it today, so it is never emitted
 * (a phase we cannot observe is not invented).
 */
export const TIMING_CATEGORIES = [
  'transform',
  'bundle',
  'minify',
  'emit',
  'bugsee',
  'other',
] as const;

export type TimingCategory = (typeof TIMING_CATEGORIES)[number];

/** One observed phase. Times are wall-clock epoch milliseconds. */
export interface TimedTask {
  path: string;
  category: TimingCategory;
  startMs: number;
  endMs: number;
  /**
   * The source-map upload. It is in the sidecar only, NOT in the summary (`total_ms`, the category sums, `top_tasks`):
   * the appserver defines that as the wall clock up to the upload's start (Android sends it before the upload), so
   * it must not grow with the network.
   */
  upload?: true;
}

/** Wire-format schema version of `timings.json`. Bump in lockstep with the worker's supported set. */
export const TIMINGS_SCHEMA_VERSION = 1;
/** Cap on the sidecar's tasks, as on Android: the slowest are kept. */
export const MAX_TIMING_TASKS = 10_000;
/** How many slowest tasks the inline summary names. */
export const TOP_TASKS = 10;

/** Collects the phases of ONE build. */
export class BuildTimer {
  private recorded: TimedTask[] = [];

  constructor(private readonly clock: () => number = () => Date.now()) {}

  /** The current time, from the same clock the phases use. */
  now(): number {
    return this.clock();
  }

  /** Forget everything: a new build (a watch rebuild) starts here. */
  reset(): void {
    this.recorded = [];
  }

  record(
    path: string,
    category: TimingCategory,
    startMs: number,
    endMs: number,
    upload?: true,
  ): void {
    this.recorded.push({ path, category, startMs, endMs, ...(upload === true ? { upload } : {}) });
  }

  /** Start a phase now; the returned function ends it (idempotent: only the first call records). */
  begin(path: string, category: TimingCategory, upload?: true): () => void {
    const startMs = this.now();
    let done = false;
    return () => {
      if (!done) {
        done = true;
        this.record(path, category, startMs, this.now(), upload);
      }
    };
  }

  /** What has been recorded so far (a copy). */
  tasks(): readonly TimedTask[] {
    return [...this.recorded];
  }
}

/** `build_metadata.timings`: every field optional on the wire, absent when zero. */
export type TimingsSummary = {
  total_ms?: number;
  top_tasks?: Array<{ name: string; duration_ms: number }>;
} & { [C in TimingCategory as `${C}_ms`]?: number };

/** The `timings.json` document. */
export interface TimingsSidecar {
  schema_version: 1;
  build_started_at_ms: number;
  wall_clock_ms: number;
  tasks: Array<{ path: string; category: TimingCategory; start_ms: number; end_ms: number }>;
}

export interface TimingsPayload {
  summary: TimingsSummary;
  sidecar: TimingsSidecar;
}

/**
 * Turn the recorded phases into the summary and the sidecar, or `undefined` when there is nothing honest to
 * send. That is the case when no phase of the BUILD was observed — only the plugin's own (`bugsee`) work, as in
 * an integration that runs after the build and cannot see it (the Angular uploader): "total time" would then be
 * the upload's, mislabelled as the build's.
 */
export function buildTimingsPayload(
  tasks: readonly TimedTask[],
  limits: { maxTasks?: number; topTasks?: number } = {},
): TimingsPayload | undefined {
  const valid = tasks.filter(
    (task) =>
      Number.isFinite(task.startMs) && Number.isFinite(task.endMs) && task.endMs >= task.startMs,
  );
  // Real work of the BUILD: a phase of the plugin's own, or one that took no time, is not a build to report
  // (Android's `hasUsefulTimings` asks the same).
  if (!valid.some((task) => task.category !== 'bugsee' && task.endMs > task.startMs)) {
    return undefined;
  }
  let earliest = Infinity;
  let latest = -Infinity;
  // The summary's total stops where the upload starts (see TimedTask.upload).
  let buildLatest = -Infinity;
  const sums = new Map<TimingCategory, number>();
  for (const task of valid) {
    earliest = Math.min(earliest, task.startMs);
    latest = Math.max(latest, task.endMs);
    if (task.upload !== true) {
      buildLatest = Math.max(buildLatest, task.endMs);
    }
    // The summary is the build up to the upload's start, as Android's is (its snapshot precedes the upload): the
    // upload counts in the sidecar only.
    if (task.upload !== true) {
      sums.set(task.category, (sums.get(task.category) ?? 0) + (task.endMs - task.startMs));
    }
  }
  const wall = latest - earliest;

  const summary: TimingsSummary = {};
  for (const category of TIMING_CATEGORIES) {
    const sum = sums.get(category) ?? 0;
    if (sum > 0) {
      summary[`${category}_ms`] = sum;
    }
  }
  const total = buildLatest - earliest;
  if (total > 0) {
    summary.total_ms = total;
  }
  // Zero-length phases are noise in a "slowest" list (Android filters them the same way).
  const top = [...valid]
    .filter((task) => task.endMs > task.startMs && task.upload !== true)
    .sort((a, b) => b.endMs - b.startMs - (a.endMs - a.startMs))
    .slice(0, limits.topTasks ?? TOP_TASKS)
    .map((task) => ({ name: task.path, duration_ms: task.endMs - task.startMs }));
  if (top.length > 0) {
    summary.top_tasks = top;
  }

  const cap = Math.max(0, limits.maxTasks ?? MAX_TIMING_TASKS);
  // Over the cap, keep the SLOWEST (what a reader opens the tab to inspect), then read chronologically.
  const kept =
    valid.length > cap
      ? [...valid].sort((a, b) => b.endMs - b.startMs - (a.endMs - a.startMs)).slice(0, cap)
      : valid;
  const sidecar: TimingsSidecar = {
    schema_version: TIMINGS_SCHEMA_VERSION,
    build_started_at_ms: earliest,
    wall_clock_ms: wall,
    tasks: [...kept]
      .sort((a, b) => a.startMs - b.startMs)
      .map((task) => ({
        path: task.path,
        category: task.category,
        start_ms: task.startMs - earliest,
        end_ms: task.endMs - earliest,
      })),
  };
  return { summary, sidecar };
}
