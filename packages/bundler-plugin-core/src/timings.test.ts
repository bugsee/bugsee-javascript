import { describe, expect, it } from 'vitest';
import {
  BuildTimer,
  buildTimingsPayload,
  MAX_TIMING_TASKS,
  TIMING_CATEGORIES,
  type TimedTask,
} from './timings';

const task = (
  path: string,
  category: TimedTask['category'],
  startMs: number,
  endMs: number,
): TimedTask => ({ path, category, startMs, endMs });

describe('BuildTimer', () => {
  it('uses a stepping clock for begin/end and records the span', () => {
    let t = 1000;
    const timer = new BuildTimer(() => (t += 10));
    const end = timer.begin('a', 'bundle'); // starts at 1010
    end(); // ends at 1020
    expect(timer.tasks()).toEqual([task('a', 'bundle', 1010, 1020)]);
  });

  it('records a phase once however often its end is called', () => {
    let t = 0;
    const timer = new BuildTimer(() => (t += 1));
    const end = timer.begin('a', 'emit');
    end();
    end();
    expect(timer.tasks()).toHaveLength(1);
  });

  it('marks a phase as the upload through begin() and record()', () => {
    const timer = new BuildTimer(() => 5);
    timer.begin('u', 'bugsee', true)();
    timer.record('v', 'bugsee', 1, 2, true);
    timer.record('w', 'bugsee', 1, 2);
    expect(timer.tasks().map((x) => x.upload)).toEqual([true, true, undefined]);
  });

  it('record() stores explicit times; tasks() returns a copy; reset() forgets', () => {
    const timer = new BuildTimer();
    timer.record('x', 'transform', 1, 5);
    const copy = timer.tasks() as TimedTask[];
    copy.pop();
    expect(timer.tasks()).toEqual([task('x', 'transform', 1, 5)]);
    timer.reset();
    expect(timer.tasks()).toEqual([]);
  });

  it('now() reads the injected clock, and the real clock by default', () => {
    expect(new BuildTimer(() => 42).now()).toBe(42);
    const before = Date.now();
    const real = new BuildTimer().now();
    expect(real).toBeGreaterThanOrEqual(before);
    expect(real).toBeLessThanOrEqual(Date.now());
  });
});

describe('buildTimingsPayload', () => {
  it('is undefined with no tasks', () => {
    expect(buildTimingsPayload([])).toBeUndefined();
  });

  it('is undefined when only the plugin own (bugsee) phases were observed', () => {
    expect(buildTimingsPayload([task('bugsee:sourcemaps', 'bugsee', 0, 50)])).toBeUndefined();
  });

  it('builds the Android-shaped summary: category sums, wall-clock total, slowest first', () => {
    const payload = buildTimingsPayload([
      task('build:transform', 'transform', 1000, 1400),
      task('build:render', 'bundle', 1400, 1900),
      task('build:write', 'emit', 1900, 1950),
      task('bugsee:sourcemaps', 'bugsee', 1950, 2050),
    ]);
    expect(payload?.summary).toEqual({
      transform_ms: 400,
      bundle_ms: 500,
      emit_ms: 50,
      bugsee_ms: 100,
      total_ms: 1050,
      top_tasks: [
        { name: 'build:render', duration_ms: 500 },
        { name: 'build:transform', duration_ms: 400 },
        { name: 'bugsee:sourcemaps', duration_ms: 100 },
        { name: 'build:write', duration_ms: 50 },
      ],
    });
  });

  it('total_ms is the span, not the sum, when phases overlap', () => {
    const payload = buildTimingsPayload([
      task('compile', 'bundle', 0, 100),
      task('bugsee:stamp', 'bugsee', 20, 60),
    ]);
    expect(payload?.summary.total_ms).toBe(100);
    expect(payload?.summary.bundle_ms).toBe(100);
    expect(payload?.summary.bugsee_ms).toBe(40);
  });

  it('the summary stops where the upload starts; only the sidecar carries the upload', () => {
    const payload = buildTimingsPayload([
      task('compile', 'bundle', 0, 100),
      { ...task('bugsee:sourcemaps', 'bugsee', 100, 900), upload: true },
    ]);
    expect(payload?.summary).toEqual({
      bundle_ms: 100,
      total_ms: 100,
      top_tasks: [{ name: 'compile', duration_ms: 100 }],
    });
    expect(payload?.sidecar.wall_clock_ms).toBe(900);
    expect(payload?.sidecar.tasks[1]).toEqual({
      path: 'bugsee:sourcemaps',
      category: 'bugsee',
      start_ms: 100,
      end_ms: 900,
    });
  });

  it('a build phase that took no time is not a build to report either', () => {
    expect(
      buildTimingsPayload([
        task('compile', 'bundle', 5, 5),
        { ...task('bugsee:sourcemaps', 'bugsee', 5, 900), upload: true },
      ]),
    ).toBeUndefined();
  });

  it('writes the schema-v1 sidecar with offsets from the earliest start, chronologically', () => {
    const payload = buildTimingsPayload([
      task('b', 'emit', 1500, 1600),
      task('a', 'bundle', 1000, 1500),
    ]);
    expect(payload?.sidecar).toEqual({
      schema_version: 1,
      build_started_at_ms: 1000,
      wall_clock_ms: 600,
      tasks: [
        { path: 'a', category: 'bundle', start_ms: 0, end_ms: 500 },
        { path: 'b', category: 'emit', start_ms: 500, end_ms: 600 },
      ],
    });
  });

  it('omits zero counters and zero-length phases from the summary but keeps them in the sidecar', () => {
    const payload = buildTimingsPayload([task('a', 'bundle', 10, 10), task('b', 'other', 10, 30)]);
    expect(payload?.summary).toEqual({
      other_ms: 20,
      total_ms: 20,
      top_tasks: [{ name: 'b', duration_ms: 20 }],
    });
    expect(payload?.sidecar.tasks.map((t) => t.path)).toEqual(['a', 'b']);
  });

  it('omits total_ms and top_tasks when only a task of no duration sits beside a real one', () => {
    const payload = buildTimingsPayload([task('a', 'bundle', 10, 10), task('b', 'bundle', 10, 12)]);
    expect(payload?.summary).toEqual({
      bundle_ms: 2,
      total_ms: 2,
      top_tasks: [{ name: 'b', duration_ms: 2 }],
    });
  });

  it('drops phases with non-finite or inverted times', () => {
    const payload = buildTimingsPayload([
      task('ok', 'bundle', 0, 10),
      task('nan', 'bundle', Number.NaN, 10),
      task('inf', 'bundle', 0, Number.POSITIVE_INFINITY),
      task('inverted', 'bundle', 50, 20),
    ]);
    expect(payload?.sidecar.tasks.map((t) => t.path)).toEqual(['ok']);
    expect(payload?.summary.bundle_ms).toBe(10);
  });

  it('keeps only the slowest tasks over the cap, still in chronological order', () => {
    const payload = buildTimingsPayload(
      [
        task('fast-1', 'other', 0, 1),
        task('slow-1', 'other', 10, 110),
        task('fast-2', 'other', 120, 121),
        task('slow-2', 'other', 130, 230),
      ],
      { maxTasks: 2 },
    );
    expect(payload?.sidecar.tasks.map((t) => t.path)).toEqual(['slow-1', 'slow-2']);
    // the summary still reflects every phase
    expect(payload?.summary.other_ms).toBe(202);
  });

  it('a cap of zero keeps no tasks; the default cap is the Android one', () => {
    expect(
      buildTimingsPayload([task('a', 'bundle', 0, 5)], { maxTasks: 0 })?.sidecar.tasks,
    ).toEqual([]);
    expect(MAX_TIMING_TASKS).toBe(10_000);
  });

  it('limits top_tasks', () => {
    const payload = buildTimingsPayload(
      [task('a', 'bundle', 0, 5), task('b', 'bundle', 5, 20), task('c', 'bundle', 20, 22)],
      { topTasks: 2 },
    );
    expect(payload?.summary.top_tasks?.map((t) => t.name)).toEqual(['b', 'a']);
  });

  it('names the vocabulary', () => {
    expect([...TIMING_CATEGORIES]).toEqual([
      'transform',
      'bundle',
      'minify',
      'emit',
      'bugsee',
      'other',
    ]);
  });
});
