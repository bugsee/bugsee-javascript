import { describe, expect, it, vi } from 'vitest';
import {
  CHUNK_MS,
  convertProfilerTraces,
  createSelfProfiler,
  MAX_RETAINED_SAMPLES,
  MAX_RETAINED_STACKS,
  MIN_CHUNK_MS,
  type ProfilerLike,
  type ProfilerTrace,
  SELF_PROFILING_POLICY_HINT,
} from './self-profiler';
import { parseStack } from './stack';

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

  it('drops the call frames only trimmed samples used, keeps ancestors and renumbers', () => {
    // stacks: dead(1) | a(2) -> b(3) -> c(4); `dead` is sampled only before the cutoff
    const t = trace({
      frames: [{ name: 'dead' }, { name: 'a' }, { name: 'b' }, { name: 'c' }],
      stacks: [
        { frameId: 0 },
        { frameId: 1 },
        { frameId: 2, parentId: 1 },
        { frameId: 3, parentId: 2 },
      ],
      samples: [
        { timestamp: 10, stackId: 0 },
        { timestamp: 20, stackId: 3 },
        { timestamp: 30, stackId: 3 },
      ],
    });
    const p = convertProfilerTraces([t], 15);
    expect(p?.nodes.map((n) => [n.id, n.callFrame.functionName, n.children, n.hitCount])).toEqual([
      [1, '(root)', [2], 0],
      [2, 'a', [3], 0],
      [3, 'b', [4], 0],
      [4, 'c', [], 2],
    ]);
    expect(p?.samples).toEqual([4, 4]);
    // untrimmed: every frame is kept
    expect(convertProfilerTraces([t])?.nodes).toHaveLength(5);
  });

  it('charges a gap filler to the (program) node even when the cutoff renumbered the nodes', () => {
    const a = trace({
      frames: [{ name: 'x' }],
      stacks: [{ frameId: 0 }],
      samples: [
        { timestamp: 10, stackId: 0 }, // trimmed: its frame goes
        { timestamp: 20 }, // (program), kept
      ],
    });
    const b = trace({
      frames: [{ name: 'y' }],
      stacks: [{ frameId: 0 }],
      samples: [{ timestamp: 1000, stackId: 0 }], // 980 ms later: a pause, so one filler
    });
    const p = convertProfilerTraces([a, b], 15);
    const names = p?.nodes.map((n) => n.callFrame.functionName);
    expect(names).toEqual(['(root)', '(program)', 'y']);
    expect(p?.samples).toEqual([2, 2, 3]); // the real (program) sample, the filler, then y
  });

  it('prunes a huge stack table without overflowing the call stack', () => {
    const count = 300_000;
    const t = trace({
      frames: [{ name: 'f' }],
      stacks: Array.from({ length: count + 1 }, () => ({ frameId: 0 })),
      samples: [
        { timestamp: 10, stackId: count }, // trimmed: only its own frame goes
        ...Array.from({ length: count }, (_, i) => ({ timestamp: 20 + i, stackId: i })),
      ],
    });
    expect(convertProfilerTraces([t], 15)?.nodes).toHaveLength(count + 1); // root + every kept stack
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

const samplesAt = (from: number, count: number, step = 10, stackId = 0) =>
  Array.from({ length: count }, (_, i) => ({ timestamp: from + i * step, stackId }));

function fakeVisibility(hiddenAtStart = false) {
  let hidden = hiddenAtStart;
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn();
  return {
    unsubscribe,
    visibility: {
      isHidden: () => hidden,
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => {
          unsubscribe();
          listeners.delete(l);
        };
      },
    },
    set(h: boolean) {
      hidden = h;
      for (const l of listeners) l();
    },
  };
}

const ORIGIN = 1_700_000_000_000;
const ANCHOR = { timeOriginEpochMs: ORIGIN };

describe('chunked retention', () => {
  const setup = (traces: ProfilerTrace[], over: Record<string, unknown> = {}) => {
    const { P, made } = fakeProfilers(traces);
    const { scheduler, ticks } = fakeScheduler();
    let now = 0;
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 3_600_000,
      sampleIntervalMs: 10,
      perfNow: () => now,
      wallNow: () => ORIGIN + now, // the anchor (wall - perf) stays ORIGIN however the fake clock moves
      ...over,
    });
    return {
      sp,
      made,
      ticks,
      scheduler,
      setNow: (n: number) => {
        now = n;
      },
    };
  };
  const profileOf = async (sp: ReturnType<typeof createSelfProfiler>) =>
    (await sp.snapshot(1))[0]?.data as
      | {
          samples: number[];
          timeDeltas: number[];
          startTime: number;
          endTime: number;
          nodes: {
            id: number;
            children: number[];
            hitCount: number;
            callFrame: { functionName: string };
          }[];
          bugsee?: unknown;
          debugIds?: unknown;
        }
      | undefined;

  // The samples that came from a chunk: without the `(program)` fillers a gap between chunks gets.
  const real = (p: Awaited<ReturnType<typeof profileOf>>) =>
    (p?.samples ?? []).filter(
      (id) => p?.nodes.find((n) => n.id === id)?.callFrame.functionName !== '(program)',
    );

  it('merges chunk boundaries into one time-ordered profile with consistent nodes', async () => {
    const c1 = trace({ samples: samplesAt(0, 3, 10_000) }); // 0, 10 s, 20 s
    const c2 = trace({ samples: samplesAt(60_000, 2, 10_000) });
    const { sp, ticks, setNow } = setup([c1, c2, trace({ samples: samplesAt(120_000, 1) })]);
    sp.start();
    setNow(60_000);
    ticks[0]?.();
    await flush();
    setNow(120_000);
    ticks[0]?.();
    await flush();
    setNow(121_000);
    const p = await profileOf(sp);
    expect(real(p)).toHaveLength(6);
    expect(p?.startTime).toBe(0);
    expect(p?.endTime).toBe(120_000 * 1000);
    // the deltas include the real 40 s / 50 s gaps between chunks, and add up to the span
    expect(p?.timeDeltas.every((d) => d >= 0)).toBe(true);
    expect(p?.timeDeltas.reduce((a, b) => a + b, 0)).toBe(120_000 * 1000);
    // every node id is unique and every child / sample refers to an existing node
    const ids = new Set(p?.nodes.map((n) => n.id));
    expect(ids.size).toBe(p?.nodes.length);
    for (const n of p?.nodes ?? []) for (const c of n.children) expect(ids.has(c)).toBe(true);
    for (const id of p?.samples ?? []) expect(ids.has(id)).toBe(true);
    // 6 real samples + the 2 (program) fillers that close the stacks before the two chunk gaps
    expect(p?.samples).toHaveLength(8);
    expect(p?.nodes.reduce((a, n) => a + n.hitCount, 0)).toBe(8);
    expect(p?.bugsee).toEqual(ANCHOR);
  });

  it('drops a chunk shorter than 5 s that a timer ended, but not one at exactly 5 s', async () => {
    const short = trace({ samples: samplesAt(0, 2, MIN_CHUNK_MS - 1) });
    const exact = trace({ samples: samplesAt(100_000, 2, MIN_CHUNK_MS) });
    const { sp, ticks, setNow } = setup([short, exact, trace({ samples: samplesAt(200_000, 1) })]);
    sp.start();
    setNow(60_000);
    ticks[0]?.();
    await flush();
    setNow(120_000);
    ticks[0]?.();
    await flush();
    setNow(200_001);
    expect(real(await profileOf(sp))).toHaveLength(3); // exact (2) + the report's chunk (1)
  });

  it('keeps a short chunk that a REPORT ended: the moments before an incident', async () => {
    const { sp, setNow } = setup([trace({ samples: samplesAt(10, 3) })]);
    sp.start();
    setNow(100);
    expect(real(await profileOf(sp))).toHaveLength(3);
  });

  it('a report right after a resume still carries the samples leading up to the hide (the fresh chunk is empty)', async () => {
    const v = fakeVisibility();
    const { sp, setNow } = setup(
      [trace({ samples: samplesAt(0, 3) }), trace({ samples: [] })], // 30 ms before the hide; nothing yet since the resume
      { visibility: v.visibility },
    );
    sp.start();
    setNow(30);
    v.set(true);
    await flush();
    setNow(100_000);
    v.set(false);
    await flush();
    const p = await profileOf(sp);
    expect(real(p)).toHaveLength(3); // the short hide-cut chunk is newer than any substantial one
  });

  it('keeps EVERY short chunk newer than the newest substantial one (the lead-up), even when a resume chunk has samples', async () => {
    const v = fakeVisibility();
    const { sp, setNow } = setup(
      [trace({ samples: samplesAt(0, 3) }), trace({ samples: samplesAt(1000, 2) })],
      { visibility: v.visibility },
    );
    sp.start();
    setNow(30);
    v.set(true);
    await flush();
    setNow(1000);
    v.set(false);
    await flush();
    setNow(1100);
    expect(real(await profileOf(sp))).toHaveLength(5);
  });

  it('but an older short hide-cut chunk is dropped once a newer chunk has samples', async () => {
    const v = fakeVisibility();
    const { sp, setNow } = setup(
      [trace({ samples: samplesAt(0, 3) }), trace({ samples: samplesAt(100_000, 2, 10_000) })],
      { visibility: v.visibility },
    );
    sp.start();
    setNow(30);
    v.set(true);
    await flush();
    setNow(100_000);
    v.set(false);
    await flush();
    setNow(120_000);
    expect(real(await profileOf(sp))).toHaveLength(2);
  });

  it('pauses while hidden: the chunk stops, no profiler runs, the timer is cleared; visible starts a new chunk', async () => {
    const v = fakeVisibility();
    const { sp, made, ticks, scheduler } = setup([trace({ samples: samplesAt(0, 2, 10_000) })], {
      visibility: v.visibility,
    });
    sp.start();
    expect(made).toHaveLength(1);
    v.set(true);
    await flush();
    expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    expect(made).toHaveLength(1); // no replacement while hidden
    expect(scheduler.clearInterval).toHaveBeenCalledTimes(1);
    expect(scheduler.clearInterval).toHaveBeenLastCalledWith(1);
    ticks[0]?.(); // a tick the cleared timer still delivers is ignored
    await flush();
    expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    v.set(true); // a repeated hidden is a no-op
    await flush();
    expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    v.set(false);
    await flush();
    expect(made).toHaveLength(2);
    expect(ticks).toHaveLength(2); // a fresh chunk timer
    v.set(false); // a repeated visible does not stack a second profiler
    await flush();
    expect(made).toHaveLength(2);
  });

  it('a gap while hidden shows as one real interval in the merged profile', async () => {
    const v = fakeVisibility();
    const { sp, setNow } = setup(
      [
        trace({ samples: samplesAt(0, 2, 10_000) }),
        trace({ samples: samplesAt(500_000, 2, 10_000) }),
      ],
      { visibility: v.visibility },
    );
    sp.start();
    setNow(10_000);
    v.set(true);
    await flush();
    setNow(500_000);
    v.set(false);
    await flush();
    setNow(510_001);
    const p = await profileOf(sp);
    // a (program) filler 10 ms after the last sample before the gap closes that stack; the rest of the gap follows it
    expect(p?.timeDeltas).toEqual([0, 10_000_000, 10_000, 489_990_000, 10_000_000]);
    const names = p?.samples.map((id) => p.nodes.find((n) => n.id === id)?.callFrame.functionName);
    expect(names?.[2]).toBe('(program)');
  });

  it('puts one (program) filler after the last sample before a gap between chunks, only for gaps over 100 ms', async () => {
    const mk = (gapMs: number) =>
      setup([trace({ samples: samplesAt(0, 3) }), trace({ samples: samplesAt(20 + gapMs, 3) })]);
    for (const [gapMs, fillers] of [
      [100, 0],
      [101, 1],
      [5000, 1],
    ] as const) {
      const { sp, ticks, setNow } = mk(gapMs);
      sp.start();
      setNow(60_000);
      ticks[0]?.();
      await flush();
      setNow(61_000);
      const p = await profileOf(sp);
      expect(p?.samples.length).toBe(6 + fillers);
      expect(p?.nodes.filter((n) => n.callFrame.functionName === '(program)')).toHaveLength(
        fillers,
      );
      expect(p?.nodes.find((n) => n.callFrame.functionName === '(program)')?.hitCount ?? 0).toBe(
        fillers,
      );
    }
  });

  it('adds no filler where chunks OVERLAP in time, however much (a rotation starts the next profiler first)', async () => {
    const { sp, ticks, setNow } = setup([
      trace({ samples: samplesAt(1000, 3, 100) }), // 1000..1200 ms
      trace({ samples: samplesAt(500, 3, 100) }), // starts 700 ms before the earlier chunk's end
    ]);
    sp.start();
    setNow(60_000);
    ticks[0]?.();
    await flush();
    setNow(60_500);
    const p = await profileOf(sp);
    expect(p?.samples).toHaveLength(6);
    expect(p?.nodes.some((n) => n.callFrame.functionName === '(program)')).toBe(false);
  });

  it('puts the filler on an integer microsecond even with a fractional sampling interval', async () => {
    const { sp, ticks, setNow } = setup(
      [trace({ samples: samplesAt(0, 3) }), trace({ samples: samplesAt(1000, 3) })],
      { sampleIntervalMs: 10.0005 },
    );
    sp.start();
    setNow(60_000);
    ticks[0]?.();
    await flush();
    setNow(61_000);
    const p = await profileOf(sp);
    expect(p?.samples.length).toBe(7); // a 1 s gap is a pause: one filler
    expect(p?.timeDeltas.every((d) => Number.isInteger(d))).toBe(true);
  });

  it('scales the gap threshold and the filler offset with a long configured sampling interval', async () => {
    // 1 s sampling: chunks that end at 59 s and begin at 60 s are contiguous sampling, not a pause
    const mk = (gapMs: number) =>
      setup(
        [
          trace({ samples: samplesAt(0, 3, 1000) }),
          trace({ samples: samplesAt(2000 + gapMs, 3, 1000) }),
        ],
        { sampleIntervalMs: 1000 },
      );
    for (const [gapMs, fillers] of [
      [1000, 0],
      [5000, 0],
      [5001, 1],
    ] as const) {
      const { sp, ticks, setNow } = mk(gapMs);
      sp.start();
      setNow(60_000);
      ticks[0]?.();
      await flush();
      setNow(61_000);
      const p = await profileOf(sp);
      expect(p?.samples.length).toBe(6 + fillers);
      if (fillers > 0) {
        // the filler sits one sampling interval (1 s) after the last real sample before the gap
        expect(p?.timeDeltas[3]).toBe(1_000_000);
      }
    }
  });

  it('starts hidden: nothing runs until the first visible; a report meanwhile is empty', async () => {
    const v = fakeVisibility(true);
    const { sp, made } = setup([], { visibility: v.visibility });
    sp.start();
    expect(made).toHaveLength(0);
    expect(await sp.snapshot(1)).toEqual([]);
    v.set(false);
    await flush();
    expect(made).toHaveLength(1);
  });

  it('stop() unsubscribes from visibility and later changes do nothing', async () => {
    const v = fakeVisibility();
    const { sp, made } = setup([], { visibility: v.visibility });
    sp.start();
    sp.stop();
    expect(v.unsubscribe).toHaveBeenCalledTimes(1);
    v.set(true);
    v.set(false);
    await flush();
    expect(made).toHaveLength(1);
  });

  it('a visibility change racing stop() starts nothing', async () => {
    const v = fakeVisibility();
    const { sp, made } = setup([], { visibility: v.visibility });
    sp.start();
    v.set(true); // queued
    sp.stop();
    await flush();
    v.set(false);
    await flush();
    expect(made).toHaveLength(1);
  });

  it('with no Profiler API it reports once and never subscribes', () => {
    const v = fakeVisibility();
    const onError = vi.fn();
    const { sp } = setup([], { profilerCtor: undefined, visibility: v.visibility, onError });
    sp.start();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(v.unsubscribe).not.toHaveBeenCalled();
    v.set(true);
  });

  it('backstop on samples: drops the OLDEST chunk first, never the newest, and marks the profile', async () => {
    const big = (from: number) =>
      trace({ samples: samplesAt(from, MAX_RETAINED_SAMPLES / 2 + 1, 10_000) });
    const { sp, ticks, setNow } = setup([big(0), big(1e11), big(2e11)], { windowMs: 1e13 });
    sp.start();
    for (const t of [1, 2]) {
      setNow(t * 60_000);
      ticks[0]?.();
      await flush();
    }
    setNow(2e11 + 1);
    const p = await profileOf(sp);
    // c1 + c2 > limit -> c1 dropped at the 2nd keep; c3 (report) + c2 > limit -> c2 dropped; c3 stays
    expect(real(p)).toHaveLength(MAX_RETAINED_SAMPLES / 2 + 1);
    expect(p?.startTime).toBe(2e11 * 1000);
    expect(p?.bugsee).toEqual({
      ...ANCHOR,
      truncated: true,
      reason: 'samples',
      droppedChunks: 2,
      droppedSamples: 2 * (MAX_RETAINED_SAMPLES / 2 + 1),
    });
  });

  it('the backstop limits are inclusive: exactly the budget is kept whole, with no marker', async () => {
    const run = async (a: ProfilerTrace, b: ProfilerTrace) => {
      const { sp, ticks, setNow } = setup([a, b], { windowMs: 1e13 });
      sp.start();
      setNow(60_000);
      ticks[0]?.();
      await flush();
      setNow(1e11 + 1);
      return profileOf(sp);
    };
    const half = MAX_RETAINED_SAMPLES / 2;
    const bySamples = await run(
      trace({ samples: samplesAt(0, half, 10_000) }),
      trace({ samples: samplesAt(1e11, half, 10_000) }),
    );
    expect(real(bySamples)).toHaveLength(MAX_RETAINED_SAMPLES);
    expect(bySamples?.bugsee).toEqual(ANCHOR);
    const stacky = (from: number) =>
      trace({
        frames: [{ name: 'f' }],
        stacks: Array.from({ length: MAX_RETAINED_STACKS / 2 }, () => ({ frameId: 0 })),
        samples: samplesAt(from, 2, 10_000),
      });
    const byStacks = await run(stacky(0), stacky(1e11));
    expect(real(byStacks)).toHaveLength(4);
    expect(byStacks?.bugsee).toEqual(ANCHOR);
  });

  it('backstop on stacks: a few samples but many unique stacks still trips it', async () => {
    const stacky = (from: number) =>
      trace({
        frames: [{ name: 'f' }],
        stacks: Array.from({ length: MAX_RETAINED_STACKS / 2 + 1 }, () => ({ frameId: 0 })),
        samples: samplesAt(from, 2, 10_000),
      });
    const { sp, ticks, setNow } = setup([stacky(0), stacky(100_000)], { windowMs: 1e9 });
    sp.start();
    setNow(60_000);
    ticks[0]?.();
    await flush();
    setNow(120_000);
    const p = await profileOf(sp);
    expect(real(p)).toHaveLength(2);
    expect(p?.startTime).toBe(100_000_000);
    expect(p?.bugsee).toMatchObject({
      truncated: true,
      reason: 'stacks',
      droppedChunks: 1,
      droppedSamples: 2,
    });
  });

  it('a lone chunk over the budget is kept (the newest is never dropped), unmarked', async () => {
    const huge = trace({ samples: samplesAt(0, MAX_RETAINED_SAMPLES + 5) });
    const { sp, setNow } = setup([huge]);
    sp.start();
    setNow(1);
    const p = await profileOf(sp);
    expect(real(p)).toHaveLength(MAX_RETAINED_SAMPLES + 5);
    expect(p?.bugsee).toEqual(ANCHOR);
  });

  it('a chunk the backstop dropped that has since left the window is not a truncation', async () => {
    const big = (from: number) =>
      trace({ samples: samplesAt(from, MAX_RETAINED_SAMPLES / 2 + 1, 1) });
    const { sp, ticks, setNow } = setup(
      [big(0), big(100_000), trace({ samples: samplesAt(5_000_000, 1) })],
      {
        windowMs: 1_000_000,
      },
    );
    sp.start();
    setNow(60_000);
    ticks[0]?.();
    await flush();
    setNow(120_000);
    ticks[0]?.(); // drops chunk 1 (ended ~75 k): inside the window now
    await flush();
    setNow(5_000_000); // far later: chunk 1's end is outside the 1 000 s window
    const p = await profileOf(sp);
    expect(p?.bugsee).toEqual(ANCHOR);
  });

  it('a chunk a report ended stays even when it is not the newest and is under 5 s', async () => {
    const { sp, ticks, setNow } = setup([
      trace({ samples: samplesAt(10, 3) }), // ended by the first report
      trace({ samples: samplesAt(100_000, 2, 10_000) }), // a full timer chunk, newer
    ]);
    sp.start();
    setNow(100);
    expect(real(await profileOf(sp))).toHaveLength(3);
    setNow(120_000);
    ticks[0]?.();
    await flush();
    setNow(120_001);
    expect(real(await profileOf(sp))).toHaveLength(5);
  });

  it('a hidden tab reports no truncation for a drop that has left the window (no rotation prunes it)', async () => {
    const v = fakeVisibility();
    const big = (from: number) =>
      trace({ samples: samplesAt(from, MAX_RETAINED_SAMPLES / 2 + 1, 1) });
    const { sp, ticks, setNow } = setup([big(0), big(100_000)], {
      windowMs: 1_000_000,
      visibility: v.visibility,
    });
    sp.start();
    setNow(60_000);
    ticks[0]?.();
    await flush();
    setNow(120_000);
    v.set(true); // closes chunk 2: drops chunk 1
    await flush();
    setNow(100_000_000);
    expect(await sp.snapshot(1)).toEqual([]); // everything is outside the window
    setNow(300_000);
    const p = await profileOf(sp);
    expect(p?.bugsee).toMatchObject({ droppedChunks: 1 });
    setNow(1_000_000 + MAX_RETAINED_SAMPLES / 2); // the window now starts exactly where chunk 1 ended: it still counts
    expect((await profileOf(sp))?.bugsee).toMatchObject({ droppedChunks: 1 });
    setNow(1_150_000); // chunk 1 ended ~75 k..: out of window; chunk 2 (ended 100 k + 75 k) is in
    expect((await profileOf(sp))?.bugsee).toEqual(ANCHOR);
  });

  it('a report restarts the chunk timer: the sliver the old timer would have cut never exists', async () => {
    const { sp, ticks, scheduler, made, setNow } = setup([trace({ samples: samplesAt(10, 3) })]);
    sp.start();
    expect(ticks).toHaveLength(1);
    setNow(100);
    await profileOf(sp);
    expect(scheduler.clearInterval).toHaveBeenCalledTimes(1);
    expect(scheduler.clearInterval).toHaveBeenLastCalledWith(1); // the OLD timer
    expect(ticks).toHaveLength(2); // a fresh 60 s timer starts with the fresh chunk
    ticks[1]?.(); // and it rotates like the first
    await flush();
    expect(made).toHaveLength(3);
    sp.stop();
    expect(scheduler.clearInterval).toHaveBeenLastCalledWith(2); // stop() clears the NEW handle
  });

  it('a tick already queued behind a report is skipped: it would cut a sliver out of the fresh chunk', async () => {
    const { sp, ticks, made, setNow } = setup([trace({ samples: samplesAt(10, 3) })]);
    sp.start();
    setNow(100);
    const report = sp.snapshot(1);
    ticks[0]?.(); // the old timer fires while the report is in progress
    await report;
    await flush();
    expect(made).toHaveLength(2); // the report's replacement only: no second rotation
    ticks[1]?.();
    await flush();
    expect(made).toHaveLength(3); // the new timer still rotates
  });

  it('a buffer-full event queued behind a report does not stop the profiler the report just started', async () => {
    const { sp, made, setNow } = setup([trace({ samples: samplesAt(10, 3) })]);
    sp.start();
    setNow(100);
    const report = sp.snapshot(1);
    made[0]?.full?.(); // the buffer fills while the report is queued/running
    await report;
    await flush();
    expect(made).toHaveLength(2); // only the report's replacement
    expect(made[1]?.stop).not.toHaveBeenCalled();
  });

  it('a refused construction (no Document-Policy) latches the profiler off: visibility changes never retry it', async () => {
    const v = fakeVisibility();
    const onError = vi.fn();
    const ctor = vi.fn(() => {
      throw new Error('NotSupportedError');
    });
    const { sp } = setup([], { profilerCtor: ctor, visibility: v.visibility, onError });
    sp.start();
    expect(v.unsubscribe).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      v.set(true);
      v.set(false);
      await flush();
    }
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a construction refused only on a LATER chunk also stops the retries', async () => {
    const v = fakeVisibility();
    let calls = 0;
    const made: unknown[] = [];
    class Flaky {
      stop = vi.fn(async () => trace({ samples: samplesAt(0, 3) }));
      constructor() {
        if (++calls > 1) throw new Error('refused');
        made.push(this);
      }
    }
    const onError = vi.fn();
    const { sp, ticks, scheduler } = setup([], {
      profilerCtor: Flaky,
      visibility: v.visibility,
      onError,
    });
    sp.start();
    ticks[0]?.(); // rotation: the replacement is refused
    await flush();
    expect(scheduler.clearInterval).toHaveBeenCalledWith(1); // the chunk timer does not outlive the profiler
    expect(v.unsubscribe).toHaveBeenCalledTimes(1);
    v.set(true);
    v.set(false);
    await flush();
    expect(calls).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('visibility tasks already queued behind a slow stop() do not retry a refused construction', async () => {
    const v = fakeVisibility();
    let calls = 0;
    let release: (t: ProfilerTrace) => void = () => undefined;
    class SlowThenRefused {
      constructor() {
        if (++calls > 1) throw new Error('refused');
      }
      stop() {
        return new Promise<ProfilerTrace>((resolve) => {
          release = resolve;
        });
      }
    }
    const { sp } = setup([], { profilerCtor: SlowThenRefused, visibility: v.visibility });
    sp.start();
    v.set(true); // task 1 runs and hangs in stop()
    await flush();
    v.set(false); // tasks 2-4 queue behind it; each would arm() (a visible tab with no profiler)
    v.set(true);
    v.set(false);
    await flush();
    release(trace({ samples: samplesAt(0, 3) }));
    await flush();
    await flush();
    expect(calls).toBe(2); // the refusal latches: the tasks queued behind it never construct again
  });

  it('a rotation that runs once the tab is hidden opens no replacement and stops the timer; a resume re-arms', async () => {
    const v = fakeVisibility();
    const { sp, made, ticks, scheduler } = setup([trace({ samples: samplesAt(0, 3) })], {
      visibility: v.visibility,
    });
    sp.start();
    // hidden becomes true, but its visibility task has not run yet when the timer's rotation does
    (v.visibility as { isHidden: () => boolean }).isHidden = () => true;
    ticks[0]?.();
    await flush();
    expect(made).toHaveLength(1); // no replacement while hidden
    expect(scheduler.clearInterval).toHaveBeenCalledWith(1);
    (v.visibility as { isHidden: () => boolean }).isHidden = () => false;
    v.set(false);
    await flush();
    expect(made).toHaveLength(2);
    expect(ticks).toHaveLength(2);
  });

  it('a scheduler that throws while a rotation disarms the timer still stops the old profiler', async () => {
    const v = fakeVisibility();
    const onError = vi.fn();
    const { sp, made, ticks, scheduler } = setup([trace({ samples: samplesAt(0, 3) })], {
      visibility: v.visibility,
      onError,
    });
    sp.start();
    (v.visibility as { isHidden: () => boolean }).isHidden = () => true; // hidden before its task ran
    scheduler.clearInterval.mockImplementationOnce(() => {
      throw new Error('scheduler gone');
    });
    ticks[0]?.();
    await flush();
    expect(made[0]?.stop).toHaveBeenCalledTimes(1); // not left sampling with no active handle
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a scheduler that throws when arming the timer is reported and does not jam the queue', async () => {
    const v = fakeVisibility(true);
    const onError = vi.fn();
    const { sp, made, scheduler } = setup([trace({ samples: samplesAt(0, 3) })], {
      visibility: v.visibility,
      onError,
    });
    sp.start();
    scheduler.setInterval = () => {
      throw new Error('scheduler gone');
    };
    v.set(false); // the first visible: opens a profiler, then the timer start throws
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    v.set(true); // the queue still runs: the hide stops that profiler
    await flush();
    expect(made[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('a scheduler that throws on the post-report timer restart is reported, and the report still completes', async () => {
    const onError = vi.fn();
    const { sp, scheduler, setNow } = setup([trace({ samples: samplesAt(10, 3) })], { onError });
    sp.start();
    scheduler.clearInterval.mockImplementation(() => {
      throw new Error('scheduler gone');
    });
    setNow(100);
    expect(real(await profileOf(sp))).toHaveLength(3);
    expect(onError).toHaveBeenCalledTimes(1);
    scheduler.clearInterval.mockReset();
    setNow(200);
    await profileOf(sp); // the queue is not poisoned
  });

  it('an empty trace is not retained: hide/show cycles cannot crowd real chunks out through the stack backstop', async () => {
    const v = fakeVisibility();
    const empty = trace({
      frames: [{ name: 'f' }],
      stacks: Array.from({ length: MAX_RETAINED_STACKS }, () => ({ frameId: 0 })),
      samples: [],
    });
    const { sp, setNow } = setup([trace({ samples: samplesAt(0, 3) }), empty], {
      visibility: v.visibility,
    });
    sp.start();
    setNow(30);
    v.set(true); // chunk 1 (3 samples) kept
    await flush();
    v.set(false);
    await flush();
    v.set(true); // the second chunk comes back empty but with a huge stack table
    await flush();
    setNow(60);
    const p = await profileOf(sp);
    expect(real(p)).toHaveLength(3);
    expect(p?.bugsee).toEqual(ANCHOR);
  });

  it('the marker reports the MOST RECENT drop reason when drops had different reasons', async () => {
    const lots = trace({ samples: samplesAt(0, MAX_RETAINED_SAMPLES), stacks: [{ frameId: 0 }] });
    const stacky = (from: number) =>
      trace({
        frames: [{ name: 'f' }],
        stacks: Array.from({ length: MAX_RETAINED_STACKS }, () => ({ frameId: 0 })),
        samples: samplesAt(from, 2, 10_000),
      });
    const { sp, ticks, setNow } = setup([lots, stacky(1e6), stacky(2e6), stacky(3e6)], {
      windowMs: 1e12,
    });
    sp.start();
    for (const t of [1, 2, 3]) {
      setNow(t * 60_000);
      ticks[0]?.();
      await flush();
    }
    setNow(4 * 60_000);
    const p = await profileOf(sp);
    // `lots` went for samples? it alone fits; chunk 2 pushes samples over -> 'samples' drop; later stack-heavy drops -> 'stacks'
    expect(p?.bugsee).toMatchObject({ truncated: true, reason: 'stacks' });
    expect((p?.bugsee as { droppedChunks: number }).droppedChunks).toBeGreaterThanOrEqual(2);
  });

  it('a throwing scheduler on a visibility change does not jam the queue', async () => {
    const v = fakeVisibility();
    const onError = vi.fn();
    const { sp, made, scheduler, setNow } = setup([trace({ samples: samplesAt(10, 3) })], {
      visibility: v.visibility,
      onError,
    });
    sp.start();
    scheduler.clearInterval.mockImplementationOnce(() => {
      throw new Error('scheduler gone');
    });
    v.set(true);
    await flush();
    expect(made[0]?.stop).toHaveBeenCalledTimes(1); // the profiler is stopped even though disarming threw
    expect(onError).toHaveBeenCalledTimes(1);
    setNow(100);
    expect(real(await profileOf(sp))).toHaveLength(3); // the report still runs
  });

  it('a hide and show queued behind a pending stop still ends the running chunk and opens a fresh one', async () => {
    const v = fakeVisibility();
    let release: (t: ProfilerTrace) => void = () => undefined;
    const made: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
    class Slow {
      stop = vi.fn(() => {
        if (made[0] === this) {
          return new Promise<ProfilerTrace>((resolve) => {
            release = resolve;
          });
        }
        return Promise.resolve(trace({ samples: samplesAt(0, 3) }));
      });
      constructor() {
        made.push(this);
      }
    }
    const { sp, ticks } = setup([], { profilerCtor: Slow, visibility: v.visibility });
    sp.start();
    ticks[0]?.(); // the chunk timer's rotation hangs in stop()
    await flush();
    v.set(true); // hidden, then visible again, while that stop is pending
    v.set(false);
    await flush();
    release(trace({ samples: samplesAt(0, 3) }));
    await flush();
    await flush();
    // the rotation opened made[1]; the hide task must still end it, and the show's task opens made[2]
    expect(made).toHaveLength(3);
    expect(made[1]?.stop).toHaveBeenCalledTimes(1);
  });

  it("a stop() during the hide task's own stop starts no fresh chunk when it finishes", async () => {
    const v = fakeVisibility();
    let release: (t: ProfilerTrace) => void = () => undefined;
    const made: unknown[] = [];
    class Slow {
      constructor() {
        made.push(this);
      }
      stop() {
        return new Promise<ProfilerTrace>((resolve) => {
          release = resolve;
        });
      }
    }
    const { sp } = setup([], { profilerCtor: Slow, visibility: v.visibility });
    sp.start();
    v.set(true); // the hide task hangs in stop()
    await flush();
    v.set(false); // visible again ...
    void sp.stop(); // ... but the SDK is stopped before the hide task finishes
    release(trace({ samples: samplesAt(0, 3) }));
    await flush();
    await flush();
    expect(made).toHaveLength(1);
  });

  it('exposes sane budget constants (~23 MB of heap at the limits)', () => {
    expect(MAX_RETAINED_SAMPLES * 41 + MAX_RETAINED_STACKS * 170).toBeLessThan(30 * 1024 * 1024);
    expect(MAX_RETAINED_SAMPLES * 41 + MAX_RETAINED_STACKS * 170).toBeGreaterThan(20 * 1024 * 1024);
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

describe('profile.json header and debugIds', () => {
  const setup = (over: Record<string, unknown> = {}, traces: ProfilerTrace[] = [trace()]) => {
    const { P } = fakeProfilers(traces);
    const { scheduler } = fakeScheduler();
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 3_600_000,
      sampleIntervalMs: 10,
      perfNow: () => 50,
      wallNow: () => ORIGIN + 50,
      ...over,
    });
    sp.start();
    return sp;
  };
  const dataOf = async (sp: ReturnType<typeof createSelfProfiler>) =>
    (await sp.snapshot(1))[0]?.data as {
      bugsee?: unknown;
      debugIds?: Record<string, string>;
      nodes: { callFrame: { url: string } }[];
    };

  it('carries the wall-clock anchor in the bugsee header of every profile', async () => {
    const data = await dataOf(setup());
    expect(data.bugsee).toEqual({ timeOriginEpochMs: ORIGIN });
  });

  it('rounds the anchor to whole milliseconds', async () => {
    const data = await dataOf(setup({ wallNow: () => 1_700_000_000_050.6, perfNow: () => 50 }));
    expect((data.bugsee as { timeOriginEpochMs: number }).timeOriginEpochMs).toBe(
      1_700_000_000_001,
    );
  });

  it('measures the anchor at assembly: wall clock minus performance.now(), so a clock jump before it shows', async () => {
    let wall = 1_700_000_000_000;
    const sp = setup({ wallNow: () => wall, perfNow: () => 500 });
    wall += 3_600_000; // the machine slept for an hour: wall time moved on, the page clock did not
    const data = await dataOf(sp);
    expect((data.bugsee as { timeOriginEpochMs: number }).timeOriginEpochMs).toBe(
      1_700_000_000_000 + 3_600_000 - 500,
    );
  });

  it('defaults to Date.now() and performance.now(): the anchor is exactly their difference, rounded', async () => {
    // Both clocks pinned to known values, so the assertion is exact and cannot flake on a ms boundary under load.
    const wall = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const perf = vi.spyOn(performance, 'now').mockReturnValue(1234.6);
    try {
      const data = await dataOf(setup({ wallNow: undefined, perfNow: undefined }));
      expect((data.bugsee as { timeOriginEpochMs: number }).timeOriginEpochMs).toBe(
        1_700_000_000_000 - 1235, // round(...765.4) = ...765: a fraction below .5 rounds down, so a ceil would fail
      );
      expect(wall).toHaveBeenCalled();
      expect(perf).toHaveBeenCalled();
    } finally {
      wall.mockRestore();
      perf.mockRestore();
    }
  });

  it('adds debugIds keyed by the exact callFrame.url, only for urls the profile references, once each', async () => {
    const seen: string[][] = [];
    const sp = setup({
      debugIds: (urls: string[]) => {
        seen.push([...urls]);
        return { 'https://app.example/main.js?token=%3Credacted%3E': 'id-1' };
      },
    });
    const data = await dataOf(sp);
    expect(data.debugIds).toEqual({ 'https://app.example/main.js?token=%3Credacted%3E': 'id-1' });
    // the sanitized url of both stacks' frames, once, and never the empty url of (root) / (program)
    expect(seen).toEqual([['https://app.example/main.js?token=%3Credacted%3E']]);
    expect(data.nodes.map((n) => n.callFrame.url)).toContain(Object.keys(data.debugIds ?? {})[0]);
  });

  it('never calls the resolver for a profile that references no script (an idle page)', async () => {
    const resolver = vi.fn(() => ({ 'x.js': 'id' }));
    const idle = trace({
      resources: [],
      frames: [],
      stacks: [],
      samples: [{ timestamp: 10 }, { timestamp: 20 }],
    });
    const data = await dataOf(setup({ debugIds: resolver }, [idle]));
    expect(resolver).not.toHaveBeenCalled();
    expect('debugIds' in data).toBe(false);
  });

  it('keeps only referenced urls with string ids from a resolver that answers for more', async () => {
    const data = await dataOf(
      setup({
        debugIds: () => ({
          'https://app.example/main.js?token=%3Credacted%3E': 'ok',
          'https://other.example/x.js': 'unreferenced',
        }),
      }),
    );
    expect(data.debugIds).toEqual({ 'https://app.example/main.js?token=%3Credacted%3E': 'ok' });
    // a conflicted file (null) ships no id
    const conflicted = await dataOf(
      setup({ debugIds: () => ({ 'https://app.example/main.js?token=%3Credacted%3E': null }) }),
    );
    expect('debugIds' in conflicted).toBe(false);
    const bad = await dataOf(
      setup({
        debugIds: () => ({ 'https://app.example/main.js?token=%3Credacted%3E': 7 as never }),
      }),
    );
    expect('debugIds' in bad).toBe(false);
  });

  it('omits debugIds when the resolver finds none (never an empty object)', async () => {
    const data = await dataOf(setup({ debugIds: () => undefined }));
    expect('debugIds' in data).toBe(false);
  });

  it('a throwing resolver costs the map, never the profile', async () => {
    const onError = vi.fn();
    const data = await dataOf(
      setup({
        onError,
        debugIds: () => {
          throw new Error('registry');
        },
      }),
    );
    expect('debugIds' in data).toBe(false);
    expect(data.nodes.length).toBeGreaterThan(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a failing resolver is reported on its own: it neither uses up nor is hidden by the one-shot report', async () => {
    const onError = vi.fn();
    const sp = setup({
      onError,
      debugIds: () => {
        throw new Error('registry');
      },
    });
    await sp.snapshot(1);
    await sp.snapshot(2);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('a throwing onError sink does not cost the profile when the resolver fails', async () => {
    const data = await dataOf(
      setup({
        onError: () => {
          throw new Error('sink');
        },
        debugIds: () => {
          throw new Error('registry');
        },
      }),
    );
    expect(data.nodes.length).toBeGreaterThan(1);
  });

  describe('against real registrations (the crash-frame stamp)', () => {
    const bundleStack = (file: string) => `Error\n    at <anonymous> (${file}:1:234)`;
    const withRegistry = async (registry: Record<string, string>, resources: string[]) => {
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      g._bugseeDebugIds = registry;
      try {
        const sp = setup({}, [
          trace({
            resources,
            frames: resources.map((_, i) => ({ name: `f${i}`, resourceId: i, line: 1, column: 1 })),
            stacks: resources.map((_, i) => ({ frameId: i })),
            samples: resources.map((_, i) => ({ timestamp: 10 * (i + 1), stackId: i })),
          }),
        ]);
        return await dataOf(sp);
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    };

    it('keys equal the profile callFrame.url set for a url with a query string and one with a fragment', async () => {
      const resources = [
        'https://cdn.example/a.js?v=2',
        'https://cdn.example/b.js#frag',
        'https://cdn.example/c.js?token=SECRET',
        'https://cdn.example/none.js',
        'https://cdn.example/d.js?next=https://y.example/?token=SECRET2',
      ];
      // a stamped build registers the RAW top frame; the crash-frame parser (which keys the map) sanitizes it
      const registry = {
        [bundleStack('https://cdn.example/a.js?v=2')]: 'id-a',
        [bundleStack('https://cdn.example/b.js#frag')]: 'id-b',
        [bundleStack('https://cdn.example/c.js?token=SECRET')]: 'id-c',
        [bundleStack('https://cdn.example/d.js?next=https://y.example/?token=SECRET2')]: 'id-d',
        [bundleStack('https://cdn.example/unreferenced.js')]: 'id-u',
      };
      const data = await withRegistry(registry, resources);
      const urls = new Set(data.nodes.map((n) => n.callFrame.url));
      const keys = Object.keys(data.debugIds ?? {});
      expect(keys.length).toBe(4);
      for (const key of keys) expect(urls.has(key)).toBe(true);
      expect(data.debugIds?.['https://cdn.example/a.js?v=2']).toBe('id-a');
      expect(data.debugIds?.['https://cdn.example/b.js#frag']).toBe('id-b');
      // the sensitive query value is redacted in the key exactly as in the frame url
      const redacted = keys.find((k) => k.startsWith('https://cdn.example/c.js'));
      expect(redacted).toBe('https://cdn.example/c.js?token=%3Credacted%3E');
      expect(data.debugIds?.[redacted as string]).toBe('id-c');
      expect(Object.values(data.debugIds ?? {}).sort()).toEqual(['id-a', 'id-b', 'id-c', 'id-d']);
      expect(JSON.stringify(data)).not.toContain('SECRET');
      // a nested raw url with a sensitive key: sanitized ONCE, exactly as the crash frame's `file` (no double encoding)
      expect(Object.keys(data.debugIds ?? {})).toContain(
        'https://cdn.example/d.js?next=https://y.example/?token=%3Credacted%3E',
      );
    });

    it('writes the same url a crash frame of that script carries (file://, webpack://), and redacts a data: url', async () => {
      const resources = [
        'file:///Users/alice/app/index.js',
        'webpack://app/./src/a.js',
        'data:text/javascript,secret()',
      ];
      const registry = {
        [bundleStack('file:///Users/alice/app/index.js')]: 'id-file',
        [bundleStack('webpack://app/./src/a.js')]: 'id-webpack',
      };
      const data = await withRegistry(registry, resources);
      expect(data.nodes.map((n) => n.callFrame.url).filter((u) => u !== '')).toEqual([
        '/Users/alice/app/index.js',
        'app/./src/a.js',
        'data:%3Credacted%3E',
      ]);
      // each key is the crash-frame `file` of its registration; a data: script (redacted to one shared name, like its crash frame) has none
      expect(data.debugIds).toEqual({
        '/Users/alice/app/index.js': 'id-file',
        'app/./src/a.js': 'id-webpack',
      });
      expect(JSON.stringify(data)).not.toContain('secret');
    });

    it('redacts a secret in the query of a file:// or webpack:// script (the scrubber alone would not)', async () => {
      const data = await withRegistry({}, [
        'file:///app/index.js?token=SECRET3',
        'webpack://app/./src/a.js?sig=SECRET4',
      ]);
      const urls = data.nodes.map((n) => n.callFrame.url).filter((u) => u !== '');
      expect(urls).toEqual([
        '/app/index.js?token=%3Credacted%3E',
        'app/./src/a.js?sig=%3Credacted%3E',
      ]);
      expect(JSON.stringify(data)).not.toContain('SECRET3');
      expect(JSON.stringify(data)).not.toContain('SECRET4');
    });

    it('a blob: script with a nested raw url is sanitized once, equal to its crash frame file', async () => {
      const raw = 'blob:https://a.example/u?next=https://y.example/?token=S5';
      const data = await withRegistry({ [bundleStack(raw)]: 'id-blob' }, [raw]);
      expect(data.debugIds).toEqual({
        'blob:https://a.example/u?next=https://y.example/?token=%3Credacted%3E': 'id-blob',
      });
    });

    it('redacts a data: script whose body contains a url (the scrubber alone would keep the script text)', async () => {
      const data = await withRegistry({}, [
        "data:text/javascript,globalThis.privateValue='PRIVATE';/*https://example.test*/",
      ]);
      expect(JSON.stringify(data)).not.toContain('PRIVATE');
      expect(data.nodes.map((n) => n.callFrame.url).filter((u) => u !== '')).toEqual([
        'data:%3Credacted%3E',
      ]);
    });

    it('a file:// or webpack:// script with a nested raw url in its query equals the crash-frame file of the same script (sanitized once)', async () => {
      const files = [
        'file:///app/n.js?next=https://y.example/?token=S6',
        'webpack://app/./src/n.js?next=https://y.example/?token=S7',
      ];
      const crash = files.map(
        (f) => parseStack(`Error\n    at <anonymous> (${f}:1:2)`)[0]?.file as string,
      );
      const data = await withRegistry(
        Object.fromEntries(files.map((f, i) => [bundleStack(f), `id-${i}`])),
        files,
      );
      expect(data.nodes.map((n) => n.callFrame.url).filter((u) => u !== '')).toEqual(crash);
      expect(data.debugIds).toEqual({ [crash[0] as string]: 'id-0', [crash[1] as string]: 'id-1' });
      expect(JSON.stringify(data)).not.toContain('S6');
    });

    it('redacts a data: script whatever its case or leading whitespace', async () => {
      const data = await withRegistry({}, [
        "DATA:text/javascript,globalThis.p1='PRIVATE1';/*https://example.test*/",
        " data:text/javascript,globalThis.p2='PRIVATE2';/*https://example.test*/",
      ]);
      expect(JSON.stringify(data)).not.toContain('PRIVATE');
    });

    it('has no debugIds without a stamped build', async () => {
      const data = await withRegistry({}, ['https://cdn.example/a.js']);
      expect('debugIds' in data).toBe(false);
    });
  });
});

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

  it('starts with the interval, a chunk-sized buffer (1.5 chunks) and the chunk timer', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler, ticks, delays } = fakeScheduler();
    createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: 1000,
      sampleIntervalMs: 10,
    }).start();
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
    expect(ticks).toHaveLength(1);
    expect(delays).toEqual([60_000]);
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
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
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
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
    expect(made[1]?.init).toEqual({ sampleInterval: 16, maxBufferSize: 5625 }); // ceil(60000 / 16 * 1.5)
  });

  it('sizes the buffer and the timer from the chunk, never the window, however long maxRecordingTime is', () => {
    const { P, made } = fakeProfilers([]);
    const { scheduler, delays } = fakeScheduler();
    for (const windowMs of [1000, 3_600_000, 2 ** 31, 2 ** 40]) {
      createSelfProfiler({
        profilerCtor: P as never,
        scheduler,
        windowMs,
        sampleIntervalMs: 10,
      }).start();
    }
    expect(CHUNK_MS).toBe(60_000);
    expect(delays).toEqual([60_000, 60_000, 60_000, 60_000]);
    for (const m of made) expect(m.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
  });

  it('keeps chunks for the WHOLE window: a 1 h window still holds a chunk from 30 min ago', async () => {
    const hour = 3_600_000;
    const old = trace({
      samples: [
        { timestamp: 1_000, stackId: 0 },
        { timestamp: 1_000 + MIN_CHUNK_MS, stackId: 0 },
      ],
    });
    const { P } = fakeProfilers([old]);
    const { scheduler, ticks } = fakeScheduler();
    let now = 1_000;
    const sp = createSelfProfiler({
      profilerCtor: P as never,
      scheduler,
      windowMs: hour,
      sampleIntervalMs: 10,
      perfNow: () => now,
    });
    sp.start();
    now = 1_000 + 60_000;
    ticks[0]?.();
    await flush();
    now = 1_000 + 1_800_000; // 30 min later: still within the requested 1 h window
    const entries = await sp.snapshot(1);
    expect((entries[0]?.data as { samples: number[] }).samples).toHaveLength(2);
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
    const t2 = trace({
      samples: [
        { timestamp: 1500, stackId: 0 },
        { timestamp: 1500 + MIN_CHUNK_MS, stackId: 0 },
      ],
    });
    const t3 = trace({ samples: [{ timestamp: 1900, stackId: 0 }] }); // ended by the report: exempt from the 5 s rule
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
    // t1 pruned; t2 (2 samples) + t3 remain
    expect(profile.samples).toHaveLength(3);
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
    release(
      trace({
        samples: [
          { timestamp: 20, stackId: 0 },
          { timestamp: 20 + MIN_CHUNK_MS, stackId: 0 },
        ],
      }),
    );
    const entries = await report;
    // Both windows are in the report: it waited for the rotation instead of racing it.
    expect((entries[0]?.data as { samples: number[] }).samples).toHaveLength(3);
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
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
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
    expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
  });
});
