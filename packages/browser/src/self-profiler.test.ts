import { describe, expect, it, vi } from 'vitest';
import {
  convertProfilerTraces,
  createSelfProfiler,
  MAX_ROTATION_WINDOW_MS,
  type ProfilerLike,
  type ProfilerTrace,
  SELF_PROFILING_POLICY_HINT,
} from './self-profiler';

const trace = (over: Partial<ProfilerTrace> = {}): ProfilerTrace => ({
  resources: ['https://app.example/main.js?token=SECRET123'],
  frames: [
    { name: 'spin', resourceId: 0, line: 3, column: 10 },
    { name: 'work', resourceId: 0, line: 8, column: 1 },
  ],
  // work -> spin
  stacks: [{ frameId: 1 }, { frameId: 0, parentId: 0 }],
  samples: [
    { timestamp: 10.0004 },
    { timestamp: 20, stackId: 1 },
    { timestamp: 31.5, stackId: 1 },
    { timestamp: 40, stackId: 0 },
  ],
  ...over,
});

describe('convertProfilerTraces', () => {
  it('builds a V8 cpuprofile: one node per stack, parents as children, 0-based positions', () => {
    const p = convertProfilerTraces([trace()]);
    expect(p?.nodes.map((n) => [n.id, n.callFrame.functionName, n.children, n.hitCount])).toEqual([
      [1, '(root)', [2, 4], 0],
      [2, 'work', [3], 1],
      [3, 'spin', [], 2],
      [4, '(program)', [], 1],
    ]);
    const spin = p?.nodes[2]?.callFrame;
    expect(spin).toMatchObject({ lineNumber: 2, columnNumber: 9 });
  });

  it('keeps samples, microsecond timestamps and non-negative deltas', () => {
    const p = convertProfilerTraces([trace()]);
    expect(p?.samples).toEqual([4, 3, 3, 2]);
    expect(p?.startTime).toBe(10000);
    expect(p?.endTime).toBe(40000);
    expect(p?.timeDeltas).toEqual([0, 10000, 11500, 8500]);
  });

  it('shares ONE (program) node between every sample without a stack', () => {
    const p = convertProfilerTraces([
      trace({
        samples: [
          { timestamp: 1 },
          { timestamp: 2 },
          { timestamp: 3, stackId: 0 },
          { timestamp: 4 },
        ],
      }),
    ]);
    const program = p?.nodes.filter((n) => n.callFrame.functionName === '(program)');
    expect(program).toHaveLength(1);
    expect(program?.[0]?.hitCount).toBe(3);
  });

  it('sanitizes script URLs', () => {
    const p = convertProfilerTraces([trace()]);
    const url = p?.nodes[2]?.callFrame.url;
    expect(url).toContain('https://app.example/main.js');
    expect(url).not.toContain('SECRET123');
  });

  it('drops samples before the cutoff and returns undefined when none are left', () => {
    expect(convertProfilerTraces([trace()], 25)?.samples).toEqual([3, 2]);
    expect(convertProfilerTraces([trace()], 1000)).toBeUndefined();
    expect(convertProfilerTraces([])).toBeUndefined();
  });

  it('tolerates a frame with no resource, no position, an unknown frame, parent or stack', () => {
    const p = convertProfilerTraces([
      trace({
        frames: [{ name: 'native' }],
        stacks: [{ frameId: 0 }, { frameId: 9, parentId: 77 }, { frameId: 0, parentId: 2 }],
        samples: [
          { timestamp: 1, stackId: 5 },
          { timestamp: 2, stackId: 1 },
        ],
      }),
    ]);
    expect(p?.nodes[1]?.callFrame).toMatchObject({
      functionName: 'native',
      url: '',
      lineNumber: -1,
      columnNumber: -1,
    });
    expect(p?.nodes[2]?.callFrame.functionName).toBe('');
    expect(p?.nodes[0]?.children).toContain(3); // unknown parent hangs off the root
    expect(p?.nodes[3]?.children).toEqual([]);
    expect(p?.samples).toEqual([5, 3]);
    expect(p?.nodes[4]?.callFrame.functionName).toBe('(program)');
  });

  it('keeps several traces side by side under one root and orders overlapping samples by time', () => {
    const a = trace({
      samples: [
        { timestamp: 50, stackId: 0 },
        { timestamp: 60, stackId: 0 },
      ],
    });
    const b = trace({ samples: [{ timestamp: 55, stackId: 0 }] });
    const p = convertProfilerTraces([a, b]);
    expect(p?.nodes).toHaveLength(5);
    // time order: 50 (trace a), 55 (trace b), 60 (trace a)
    expect(p?.samples).toEqual([2, 4, 2]);
    expect(p?.timeDeltas).toEqual([0, 5000, 5000]);
    expect(p?.startTime).toBe(50000);
    expect(p?.endTime).toBe(60000);
  });
});

function fakeScheduler() {
  const ticks: Array<() => void> = [];
  const delays: Array<number | undefined> = [];
  return {
    ticks,
    delays,
    scheduler: {
      setInterval: (cb: () => void, ms?: number) => {
        delays.push(ms);
        ticks.push(cb);
        return ticks.length;
      },
      clearInterval: vi.fn(),
    },
  };
}

function fakeProfilers(traces: ProfilerTrace[]) {
  const made: Array<{ init: unknown; stop: ReturnType<typeof vi.fn>; full?: () => void }> = [];
  class P implements ProfilerLike {
    stop = vi.fn(async () => traces.shift() ?? trace({ samples: [] }));
    full?: () => void;
    constructor(init: unknown) {
      made.push({
        init,
        stop: this.stop,
        get full() {
          return self.full;
        },
      } as never);
      const self = this;
    }
    addEventListener(_t: 'samplebufferfull', l: () => void) {
      this.full = l;
    }
  }
  return { P, made };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('createSelfProfiler', () => {
  it('reports once and stays off where the Profiler API is missing', async () => {
    const onError = vi.fn();
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: undefined,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      onError,
    });
    sp.start();
    sp.start();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain(
      'Document-Policy: js-profiling',
    );
    expect(ticks).toHaveLength(0);
    expect(await sp.snapshot(1)).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('reports once when the constructor throws (no Document-Policy)', () => {
    const onError = vi.fn();
    const { scheduler } = fakeScheduler();
    const ctor = vi.fn(() => {
      throw new Error('NotSupportedError');
    });
    const sp = createSelfProfiler({
      profilerCtor: ctor as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      onError,
    });
    sp.start();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain(SELF_PROFILING_POLICY_HINT);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('NotSupportedError');
  });

  it('survives a throwing onError sink', () => {
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: undefined,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      onError: () => {
        throw new Error('sink');
      },
    });
    expect(() => sp.start()).not.toThrow();
  });

  it('starts with the interval, a window-sized buffer and the rolling timer', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler, ticks } = fakeScheduler();
    createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
    }).start();
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 125 });
    expect(ticks).toHaveLength(1);
  });

  it('falls back to defaults on invalid window and interval', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler } = fakeScheduler();
    createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: Number.NaN,
      sampleIntervalMs: -5,
    }).start();
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 7500 });
  });

  it('treats an infinite window or interval as invalid, and rounds the buffer size up', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler } = fakeScheduler();
    createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: Number.POSITIVE_INFINITY,
      sampleIntervalMs: Number.POSITIVE_INFINITY,
    }).start();
    createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 16,
    }).start();
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 7500 });
    expect(made[1]?.init).toEqual({ sampleInterval: 16, maxBufferSize: 79 }); // ceil(62.5 * 1.25)
  });

  it('clamps the rotation timer and the buffer to 10 minutes, at the boundary and above it', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler, delays } = fakeScheduler();
    for (const windowMs of [MAX_ROTATION_WINDOW_MS, MAX_ROTATION_WINDOW_MS + 1, 2 ** 31, 2 ** 40]) {
      createSelfProfiler({
        profilerCtor: P as never,
        scheduler,
        windowMs,
        sampleIntervalMs: 10,
      }).start();
    }
    expect(MAX_ROTATION_WINDOW_MS).toBe(600_000);
    expect(delays).toEqual([600_000, 600_000, 600_000, 600_000]);
    for (const m of made) expect(m.init).toEqual({ sampleInterval: 10, maxBufferSize: 75_000 });
  });

  it('keeps the report-time cutoff at the requested window even when rotation is clamped', async () => {
    const hour = 3_600_000;
    const old = trace({ samples: [{ timestamp: 1_000, stackId: 0 }] });
    const { P } = fakeProfilers([old]);
    const { scheduler, ticks, delays } = fakeScheduler();
    let now = 1_000;
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: hour,
      sampleIntervalMs: 10,
      perfNow: () => now,
    });
    sp.start();
    expect(delays[0]).toBe(600_000);
    now = 1_000 + 600_000;
    ticks[0]?.();
    await flush();
    now = 1_000 + 1_800_000; // 30 min later: still within the requested 1 h window
    const entries = await sp.snapshot(1);
    expect((entries[0]?.data as { samples: number[] }).samples).toHaveLength(1);
  });

  it('a start() after the first is a no-op', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
    });
    sp.start();
    sp.start();
    expect(made).toHaveLength(1);
    expect(ticks).toHaveLength(1);
  });

  it('a report stops the active profiler, starts a fresh one and returns the window as a profile entry', async () => {
    const { P, made } = fakeProfilers([trace()]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 40,
    });
    sp.start();
    const entries = await sp.snapshot(123);
    expect(made).toHaveLength(2);
    expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.type).toBe('profile');
    expect(entries[0]?.timestamp).toBe(123);
    expect((entries[0]?.data as { samples: number[] }).samples).toEqual([4, 3, 3, 2]);
  });

  it('returns no entry when the window holds no sample', async () => {
    const { P } = fakeProfilers([trace({ samples: [] })]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 40,
    });
    sp.start();
    expect(await sp.snapshot(1)).toEqual([]);
  });

  it('the rolling tick rotates and keeps the last window; older traces are pruned', async () => {
    let now = 40;
    const t1 = trace({ samples: [{ timestamp: 10, stackId: 0 }] });
    const t2 = trace({ samples: [{ timestamp: 1500, stackId: 0 }] });
    const t3 = trace({ samples: [{ timestamp: 1900, stackId: 0 }] });
    const { P, made } = fakeProfilers([t1, t2, t3]);
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => now,
    });
    sp.start();
    now = 1000;
    ticks[0]?.(); // t1 kept
    await flush();
    now = 2000;
    ticks[0]?.(); // t2 kept, t1 (last sample 10 < 1000) pruned
    await flush();
    expect(made).toHaveLength(3);
    now = 2100;
    const entries = await sp.snapshot(5); // t3
    const profile = entries[0]?.data as { samples: number[]; nodes: unknown[] };
    // t1 pruned; t2 + t3 remain (1500, 1900 >= 1100)
    expect(profile.samples).toHaveLength(2);
    expect(profile.nodes).toHaveLength(5);
  });

  it('keeps a window that ends exactly at the cutoff', async () => {
    const { P } = fakeProfilers([trace({ samples: [{ timestamp: 40, stackId: 0 }] })]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 1040,
    });
    sp.start();
    expect(await sp.snapshot(1)).toHaveLength(1);
  });

  it('a malformed trace costs the profile, not the report, and is reported once', async () => {
    const onError = vi.fn();
    const { P } = fakeProfilers([{ samples: [{ timestamp: 40 }] } as never]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 40,
      onError,
    });
    sp.start();
    expect(await sp.snapshot(1)).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('serializes a report behind a rotation that is still stopping the previous profiler', async () => {
    const { P, made } = fakeProfilers([trace({ samples: [{ timestamp: 30, stackId: 0 }] })]);
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 40,
    });
    sp.start();
    let release: (t: ProfilerTrace) => void = () => undefined;
    made[0]?.stop.mockImplementation(
      () =>
        new Promise<ProfilerTrace>((resolve) => {
          release = resolve;
        }),
    );
    ticks[0]?.();
    await flush();
    made[1]?.stop.mockResolvedValue(trace({ samples: [{ timestamp: 35, stackId: 0 }] }));
    const report = sp.snapshot(1);
    await flush();
    release(trace({ samples: [{ timestamp: 20, stackId: 0 }] }));
    const entries = await report;
    // Both windows are in the report: it waited for the rotation instead of racing it.
    expect((entries[0]?.data as { samples: number[] }).samples).toHaveLength(2);
  });

  it('a report holds only the last window: older samples of a kept trace are cut', async () => {
    const { P } = fakeProfilers([
      trace({
        samples: [
          { timestamp: 100, stackId: 0 },
          { timestamp: 1500, stackId: 0 },
        ],
      }),
    ]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 1600,
    });
    sp.start();
    const entries = await sp.snapshot(1);
    expect((entries[0]?.data as { samples: number[] }).samples).toHaveLength(1);
  });

  it('a rotation that finishes after stop() leaves nothing for a later report', async () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 40,
    });
    sp.start();
    let release: (t: ProfilerTrace) => void = () => undefined;
    made[0]?.stop.mockImplementation(
      () =>
        new Promise<ProfilerTrace>((resolve) => {
          release = resolve;
        }),
    );
    ticks[0]?.();
    await flush();
    sp.stop();
    release(trace());
    await flush();
    expect(await sp.snapshot(1)).toEqual([]);
    expect(made).toHaveLength(2); // stop() started no replacement either
  });

  it('a report in flight when stop() lands gets no profile', async () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 40,
    });
    sp.start();
    let release: (t: ProfilerTrace) => void = () => undefined;
    made[0]?.stop.mockImplementation(
      () =>
        new Promise<ProfilerTrace>((resolve) => {
          release = resolve;
        }),
    );
    const report = sp.snapshot(1);
    await flush();
    sp.stop();
    release(trace());
    expect(await report).toEqual([]);
  });

  it('drops a kept trace once its last sample is older than one window, with its nodes', async () => {
    let now = 1000;
    const old = trace({ samples: [{ timestamp: 500, stackId: 0 }] });
    const recent = trace({ samples: [{ timestamp: 1700, stackId: 0 }] });
    const { P } = fakeProfilers([old, recent]);
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => now,
    });
    sp.start();
    ticks[0]?.(); // keeps `old` (500 >= 0)
    await flush();
    now = 1800; // cutoff 800: `old` is out of the window, 2 windows back would still keep it
    const entries = await sp.snapshot(1);
    const profile = entries[0]?.data as { nodes: unknown[]; samples: number[] };
    expect(profile.samples).toHaveLength(1);
    expect(profile.nodes).toHaveLength(3); // root + the recent trace's two stacks, none of the old trace's
  });

  it('sizes the buffer and requests the interval at Chromium floor of 10 ms, never finer', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler } = fakeScheduler();
    createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 60_000,
      sampleIntervalMs: 0.1,
    }).start();
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 7500 });
  });

  it('a stop() that never settles costs the profile, not the report, and the queue moves on', async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const { P, made } = fakeProfilers([]);
      const { scheduler } = fakeScheduler();
      const sp = createSelfProfiler({
        profilerCtor: P as never,
        scheduler,
        windowMs: 1000,
        sampleIntervalMs: 10,
        onError,
      });
      sp.start();
      made[0]?.stop.mockImplementation(() => new Promise<ProfilerTrace>(() => undefined));
      const report = sp.snapshot(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await report).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect((onError.mock.calls[0]?.[0] as Error).message).toContain('did not settle');
      // The replacement profiler is live and the next report works.
      made[1]?.stop.mockResolvedValue(
        trace({ samples: [{ timestamp: performance.now(), stackId: 0 }] }),
      );
      expect(await sp.snapshot(2)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the stop timer when stop() rejects', async () => {
    vi.useFakeTimers();
    try {
      const { P, made } = fakeProfilers([]);
      const { scheduler } = fakeScheduler();
      const sp = createSelfProfiler({
        profilerCtor: P as never,
        scheduler,
        windowMs: 1000,
        sampleIntervalMs: 10,
        onError: () => undefined,
      });
      sp.start();
      made[0]?.stop.mockRejectedValue(new Error('InvalidStateError'));
      await sp.snapshot(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits up to 2 s for a slow stop(): a stop() that settles at 1999 ms still yields the profile', async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const { P, made } = fakeProfilers([]);
      const { scheduler } = fakeScheduler();
      const sp = createSelfProfiler({
        profilerCtor: P as never,
        scheduler,
        windowMs: 1000,
        sampleIntervalMs: 10,
        perfNow: () => 40,
        onError,
      });
      sp.start();
      made[0]?.stop.mockImplementation(
        () => new Promise<ProfilerTrace>((resolve) => setTimeout(() => resolve(trace()), 1999)),
      );
      const report = sp.snapshot(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(await report).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not time out a stop() that settles in time (and clears its timer)', async () => {
    vi.useFakeTimers();
    try {
      const { P, made } = fakeProfilers([]);
      const { scheduler } = fakeScheduler();
      const sp = createSelfProfiler({
        profilerCtor: P as never,
        scheduler,
        windowMs: 1000,
        sampleIntervalMs: 10,
        perfNow: () => 40,
      });
      sp.start();
      made[0]?.stop.mockResolvedValue(trace());
      const entries = await sp.snapshot(1);
      expect(entries).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a full sample buffer rotates at once', async () => {
    const { P, made } = fakeProfilers([trace()]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      perfNow: () => 40,
    });
    sp.start();
    (made[0] as unknown as { full: () => void }).full();
    await flush();
    expect(made).toHaveLength(2);
    expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    // The stale profiler's event after replacement does nothing.
    (made[0] as unknown as { full: () => void }).full();
    await flush();
    expect(made).toHaveLength(2);
  });

  it('a failing stop is reported once and the replacement keeps running', async () => {
    const onError = vi.fn();
    const { P, made } = fakeProfilers([]);
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
      onError,
    });
    sp.start();
    made[0]?.stop.mockRejectedValue(new Error('InvalidStateError'));
    ticks[0]?.();
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(made).toHaveLength(2);
    made[1]?.stop.mockRejectedValue(new Error('again'));
    ticks[0]?.();
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('stop() clears the timer, stops the profiler, and later reports and ticks do nothing', async () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler, ticks } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
    });
    sp.start();
    sp.stop();
    sp.stop();
    expect(scheduler.clearInterval).toHaveBeenCalledTimes(1);
    expect(scheduler.clearInterval).toHaveBeenCalledWith(1); // the handle setInterval returned
    expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    ticks[0]?.();
    await flush();
    expect(made).toHaveLength(1);
    expect(await sp.snapshot(1)).toEqual([]);
    sp.start();
    expect(made).toHaveLength(1);
  });

  it('stop() handles a rejecting stop of the active profiler', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
    });
    sp.start();
    const rejected = Promise.reject(new Error('x'));
    const handled = vi.spyOn(rejected, 'catch');
    made[0]?.stop.mockReturnValue(rejected);
    sp.stop();
    expect(handled).toHaveBeenCalledTimes(1); // a rejection nobody observes would be an unhandled rejection
  });

  it('treats a zero window or interval as invalid (defaults), never an unbounded buffer', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler } = fakeScheduler();
    createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 0,
      sampleIntervalMs: 0,
    }).start();
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 7500 });
  });
});
