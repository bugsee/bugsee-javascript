import { type Scheduler, setStackAppRoot } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import type { CpuProfile, CpuProfiler } from './cpu-profiler';
import {
  CHUNK_MS,
  createProfilingController,
  MAX_RETAINED_NODES,
  MAX_RETAINED_SAMPLES,
  MAX_ROLLING_INTERVAL_MS,
} from './profiling-controller';

// Drain microtasks (the serialization chain settles across several `.then` hops + promise adoption).
const flush = () => new Promise((r) => setTimeout(r, 0));

// The header every document carries (the clock anchor), when nothing was truncated.
const UNTRUNCATED = { timeOriginEpochMs: expect.any(Number) };
const documented = (profile: CpuProfile) => ({ ...profile, bugsee: UNTRUNCATED });

const aProfile = (over: Partial<CpuProfile> = {}): CpuProfile => ({
  nodes: [{ id: 1 }],
  startTime: 0,
  endTime: 1,
  samples: [1],
  timeDeltas: [0],
  ...over,
});

// A fake profiler that records calls and (optionally) defers collect() resolution so serialization is
// observable.
function fakeProfiler(opts: { profile?: CpuProfile | undefined; defer?: boolean } = {}) {
  const calls = { start: 0, stop: 0, collect: 0 };
  let running = false;
  const pending: Array<(p: CpuProfile | undefined) => void> = [];
  const profile = 'profile' in opts ? opts.profile : aProfile();
  const profiler: CpuProfiler = {
    get running() {
      return running;
    },
    async start() {
      calls.start += 1;
      running = true;
    },
    async collect() {
      calls.collect += 1;
      if (opts.defer) {
        return new Promise<CpuProfile | undefined>((resolve) => pending.push(resolve));
      }
      return profile;
    },
    async stop() {
      calls.stop += 1;
      running = false;
      return profile;
    },
  };
  return { profiler, calls, profile, resolveNext: (p?: CpuProfile) => pending.shift()?.(p) };
}

function fakeScheduler() {
  let cb: (() => void) | undefined;
  let ms: number | undefined;
  let cleared = false;
  const handle = 'h';
  const scheduler: Scheduler = {
    setInterval: (fn, interval) => {
      cb = fn as () => void;
      ms = interval;
      return handle;
    },
    clearInterval: (h) => {
      if (h === handle) {
        cleared = true;
      }
    },
  };
  return { scheduler, fire: () => cb?.(), intervalMs: () => ms, cleared: () => cleared };
}

describe('createProfilingController', () => {
  it.each([
    ['no samples/timeDeltas', { samples: undefined, timeDeltas: undefined }],
    ['no timeDeltas', { timeDeltas: undefined }],
    ['no samples', { samples: undefined }],
    ['empty samples but no timeDeltas', { samples: [], timeDeltas: undefined }],
    ['empty timeDeltas for some samples', { samples: [1, 1], timeDeltas: [] }],
  ])('a profile with %s: exactly one onError across collects, and no profile entry', async (_n, over) => {
    const errors: unknown[] = [];
    const p = fakeProfiler({ profile: aProfile(over as Partial<CpuProfile>) });
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: fakeScheduler().scheduler,
      rollingIntervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    c.start();
    expect(await c.snapshot(1)).toEqual([]);
    expect(await c.snapshot(2)).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain('cpuProfiler');
  });

  it('fewer timeDeltas than samples: one onError; only the timed samples reach profile.json', async () => {
    const errors: unknown[] = [];
    const c = createProfilingController({
      profiler: fakeProfiler({ profile: aProfile({ samples: [1, 1, 1], timeDeltas: [0, 1] }) })
        .profiler,
      scheduler: fakeScheduler().scheduler,
      rollingIntervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    c.start();
    const [entry] = await c.snapshot(1);
    await c.snapshot(2);
    expect(errors).toHaveLength(1);
    expect((entry as { data: CpuProfile }).data.samples).toHaveLength(2);
  });

  it('more timeDeltas than samples is conforming: nothing reported, every sample kept', async () => {
    const errors: unknown[] = [];
    const c = createProfilingController({
      profiler: fakeProfiler({ profile: aProfile({ samples: [1, 1], timeDeltas: [0, 1, 1] }) })
        .profiler,
      scheduler: fakeScheduler().scheduler,
      rollingIntervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    c.start();
    const [entry] = await c.snapshot(1);
    expect(errors).toEqual([]);
    expect((entry as { data: CpuProfile }).data.samples).toHaveLength(2);
  });

  it('an empty segment (empty samples and timeDeltas arrays) is conforming and reports nothing', async () => {
    const errors: unknown[] = [];
    const c = createProfilingController({
      profiler: fakeProfiler({ profile: aProfile({ samples: [], timeDeltas: [] }) }).profiler,
      scheduler: fakeScheduler().scheduler,
      rollingIntervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    c.start();
    await c.snapshot(1);
    expect(errors).toEqual([]);
  });

  it('a conforming profile reports nothing', async () => {
    const errors: unknown[] = [];
    const c = createProfilingController({
      profiler: fakeProfiler().profiler,
      scheduler: fakeScheduler().scheduler,
      rollingIntervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    c.start();
    expect(await c.snapshot(1)).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('a throwing onError sink does not break collecting', async () => {
    const c = createProfilingController({
      profiler: fakeProfiler({ profile: aProfile({ samples: undefined }) }).profiler,
      scheduler: fakeScheduler().scheduler,
      rollingIntervalMs: 60_000,
      onError: () => {
        throw new Error('sink');
      },
    });
    c.start();
    expect(await c.snapshot(1)).toEqual([]);
  });

  it.each([
    [2 ** 31 - 1, 60_000],
    [2 ** 31, 60_000],
    [2 ** 40, 60_000],
    [3_600_000, 60_000],
    [60_000, 60_000],
    [1000, 1000],
    [0, 60_000],
    [-5, 60_000],
    [Number.NaN, 60_000],
    [Number.POSITIVE_INFINITY, 60_000],
  ])('a window of %f ms ticks every min(window, 60 s) = %i ms (never a delay Node runs as 1 ms)', (given, expected) => {
    const s = fakeScheduler();
    createProfilingController({
      profiler: fakeProfiler().profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: given,
    }).start();
    expect(s.intervalMs()).toBe(expected);
  });

  it('measures a late tick against the clamped interval', async () => {
    const now = { t: 0 };
    const p = fakeProfiler();
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 2 ** 40,
      now: () => now.t,
    });
    c.start();
    now.t = MAX_ROLLING_INTERVAL_MS + 10_000; // 10 s behind the clamped interval
    s.fire();
    await flush();
    now.t += 100;
    await c.snapshot(now.t);
    expect(p.calls.collect).toBe(1); // the late tick's segment was retained and reused
  });

  it('start() starts the profiler and schedules the rolling-restart timer at the window interval', () => {
    const p = fakeProfiler();
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
    });
    c.start();
    expect(p.calls.start).toBe(1);
    expect(s.intervalMs()).toBe(60_000);
  });

  it('snapshot(now) collects the current segment and returns it as a `profile` entry stamped at now', async () => {
    const p = fakeProfiler();
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
    });
    c.start();
    const entries = await c.snapshot(1700);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.type).toBe('profile');
    expect(entries[0]?.timestamp).toBe(1700);
    expect(entries[0]?.data).toEqual(documented(p.profile as CpuProfile));
    expect(p.calls.collect).toBe(1);
  });

  it('snapshot returns NO entry when there is no profile (collect undefined)', async () => {
    const p = fakeProfiler({ profile: undefined });
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
    });
    c.start();
    expect(await c.snapshot(1700)).toEqual([]);
  });

  it('the rolling timer collects (and discards) to bound the segment', async () => {
    const p = fakeProfiler();
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
    });
    c.start();
    s.fire();
    await flush();
    expect(p.calls.collect).toBe(1); // the rolling tick collected
  });

  it('SERIALIZES overlapping collects (a report during a rolling tick never double-stops the session)', async () => {
    let clockMs = 0;
    const p = fakeProfiler({ defer: true });
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
      now: () => (clockMs += 4000), // every read is past the hold TTL: the tick's segment is not reusable
    });
    c.start();
    s.fire(); // rolling collect #1 — pending (deferred)
    const snap = c.snapshot(1700); // queued behind #1
    await flush();
    expect(p.calls.collect).toBe(1); // the 2nd collect has NOT started yet (serialized)
    p.resolveNext(aProfile()); // resolve #1
    await flush();
    expect(p.calls.collect).toBe(2); // now the snapshot's collect runs
    p.resolveNext(aProfile({ startTime: 50, endTime: 99, samples: [1, 1], timeDeltas: [0, 10] }));
    // the report carries the chunk the tick cut AND its own, merged in order
    const merged = (await snap)[0]?.data as CpuProfile;
    expect(merged.samples).toEqual([1, 1, 1]);
    expect(merged.endTime).toBe(99);
  });

  it('stop() clears the rolling timer and stops the profiler', () => {
    const p = fakeProfiler();
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
    });
    c.start();
    c.stop();
    expect(s.cleared()).toBe(true);
    expect(p.calls.stop).toBe(1);
  });

  it('stop() before start() is a safe no-op (no timer to clear)', () => {
    const p = fakeProfiler();
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: p.profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
    });
    expect(() => c.stop()).not.toThrow();
    expect(s.cleared()).toBe(false);
    expect(p.calls.stop).toBe(1); // profiler.stop() is still called (idempotent no-op when not running)
  });

  describe('hold() — the hang-report segment', () => {
    const STALL = 5000; // a stall long enough that the held segment is always after its start
    const mk = (nowRef: { t: number }) => {
      const p = fakeProfiler();
      const s = fakeScheduler();
      const c = createProfilingController({
        profiler: p.profiler,
        scheduler: s.scheduler,
        rollingIntervalMs: 60_000,
        now: () => nowRef.t,
      });
      c.start();
      return { p, s, c };
    };

    it('collects the segment and returns the profile', async () => {
      const { p, c } = mk({ t: 0 });
      expect((await c.hold(STALL))?.profile).toEqual(p.profile);
      expect(p.calls.collect).toBe(1);
    });

    it('returns undefined when there is no profile, and holds nothing', async () => {
      const p = fakeProfiler({ profile: undefined });
      const s = fakeScheduler();
      const c = createProfilingController({
        profiler: p.profiler,
        scheduler: s.scheduler,
        rollingIntervalMs: 60_000,
      });
      c.start();
      expect(await c.hold(STALL)).toBeUndefined();
      await c.hold(STALL);
      expect(p.calls.collect).toBe(2); // nothing was retained, so the second call collects again
    });

    it('a second hold() within the TTL reuses the held segment instead of collecting an empty one', async () => {
      const now = { t: 0 };
      const { p, c } = mk(now);
      now.t = 10_000; // the stall began at 4000 and was measured at 9000, inside the segment the profiler began at 0
      await c.hold(STALL);
      now.t = 12_999;
      expect((await c.hold(STALL, 4000))?.profile).toEqual(p.profile);
      expect(p.calls.collect).toBe(1);
    });

    it('collects afresh once the TTL has passed', async () => {
      const now = { t: 0 };
      const { p, c } = mk(now);
      await c.hold(STALL);
      now.t = 3000;
      await c.hold(STALL);
      expect(p.calls.collect).toBe(2);
    });

    it('snapshot() within the TTL returns the held segment (the hang report keeps its profile.json)', async () => {
      const now = { t: 0 };
      const { p, c } = mk(now);
      await c.hold(STALL);
      now.t = 10;
      const entries = await c.snapshot(1700);
      expect(entries[0]?.data).toEqual(documented(p.profile as CpuProfile));
      expect(entries[0]?.timestamp).toBe(1700);
      expect(p.calls.collect).toBe(1);
    });

    it('snapshot() alone never retains (a later snapshot collects a fresh segment)', async () => {
      const { p, c } = mk({ t: 0 });
      await c.snapshot(1);
      await c.snapshot(2);
      expect(p.calls.collect).toBe(2);
    });

    it('a LATE rolling tick (it ran behind a block) retains its segment for the hang report that follows it', async () => {
      const now = { t: 0 };
      const { p, s, c } = mk(now);
      await c.hold(STALL);
      now.t = 60_251; // 251ms behind its interval
      s.fire();
      await flush();
      expect(p.calls.collect).toBe(2); // the tick collected afresh rather than reusing the old hold
      now.t = 60_300;
      await c.hold(STALL);
      expect(p.calls.collect).toBe(2); // the hang's hold() reuses the tick's segment
      now.t = 63_251;
      await c.hold(STALL);
      expect(p.calls.collect).toBe(3); // never retained beyond the TTL
    });

    it("a tick that lands right after a hang's hold leaves the held stall alone (no collect, no discard)", async () => {
      const now = { t: 60_300 };
      const { p, s, c } = mk(now);
      await c.hold(STALL); // the hang's segment, taken at 60300
      now.t = 60_400;
      s.fire(); // the overdue tick, handled after the hang message
      await flush();
      expect(p.calls.collect).toBe(1);
      const entries = await c.snapshot(5); // the hang report's profile.json is still the stall
      expect(entries[0]?.data).toEqual(documented(p.profile as CpuProfile));
      expect(p.calls.collect).toBe(1);
    });

    it('a LATE tick keeps its segment for the snapshot that follows; an on-time one does not', async () => {
      const late = { t: 0 };
      const l = mk(late);
      late.t = 70_000; // 10s behind its 60s interval
      l.s.fire();
      await flush();
      late.t = 70_100;
      await l.c.snapshot(late.t);
      expect(l.p.calls.collect).toBe(1);
      const onTime = { t: 0 };
      const o = mk(onTime);
      onTime.t = 60_000;
      o.s.fire();
      await flush();
      onTime.t = 60_100;
      await o.c.snapshot(onTime.t);
      expect(o.p.calls.collect).toBe(2);
    });

    it('an ON-TIME rolling tick retains nothing (its segment predates any later stall)', async () => {
      const now = { t: 0 };
      const { p, s, c } = mk(now);
      now.t = 60_250; // exactly on the slack boundary: not late
      s.fire();
      await flush();
      now.t = 62_500;
      await c.hold(1000); // a stall that began at 61500, after the tick's segment ended
      expect(p.calls.collect).toBe(2); // hold() collected its own
    });

    it('lateness is measured between ticks, not from launch', async () => {
      const now = { t: 0 };
      const { p, s, c } = mk(now);
      now.t = 60_000;
      s.fire();
      await flush();
      now.t = 120_100; // 60.1s after the previous tick: on time
      s.fire();
      await flush();
      now.t = 120_500;
      await c.hold(100); // began at 120400, after the tick's segment ended
      expect(p.calls.collect).toBe(3);
    });

    it('never reuses a held segment taken before the stall began (an earlier hang, or an earlier tick)', async () => {
      const now = { t: 0 };
      const { p, c } = mk(now);
      await c.hold(STALL); // an earlier hang's segment, taken at 0
      now.t = 1000;
      await c.hold(500); // a new stall that began at 500
      expect(p.calls.collect).toBe(2);
      now.t = 1100;
      await c.hold(500); // the stall began at 600, the held segment was taken at 1000: reusable
      expect(p.calls.collect).toBe(2);
    });

    it('a segment taken exactly when the stall began is not reusable (it ended before the stall)', async () => {
      const now = { t: 0 };
      const { p, c } = mk(now);
      await c.hold(STALL); // taken at 0
      now.t = 1000;
      await c.hold(1000); // the stall began at 0
      expect(p.calls.collect).toBe(2);
    });

    // The #424 race: a report assembling when a block starts finishes its snapshot() collect AFTER the block, which
    // takes the stall's segment and restarts the profiler. The watchdog's hold() then runs, later, and used to
    // collect an empty segment, so the hang report shipped without its stall frames. The segment that straddles the
    // stall's start holds the stall whoever collected it.
    describe('a segment someone else collected', () => {
      it('is reused when it straddles the stall start, even though a snapshot (which retains nothing) took it', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t); // took the segment [0, 1000], which holds a stall that began at 500
        now.t = 1300; // the hang message is handled long after the block ended
        expect((await c.hold(100, 500))?.profile).toEqual(p.profile);
        expect(p.calls.collect).toBe(1);
      });

      it('is reused when it began exactly when the stall did', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t); // [0, 1000]
        now.t = 1300;
        expect((await c.hold(100, 0))?.profile).toEqual(p.profile);
        expect(p.calls.collect).toBe(1);
      });

      it("is then shared with the hang report's own snapshot (its profile.json is not an empty segment)", async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t);
        now.t = 1300;
        await c.hold(100, 500);
        const entries = await c.snapshot(now.t);
        expect(entries).toHaveLength(1);
        expect(p.calls.collect).toBe(1);
      });

      it('began when the PREVIOUS collect ended, not when the first one did', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t); // [0, 1000]
        now.t = 4500;
        await c.snapshot(now.t); // [1000, 4500]; the first is past the retention window by now
        now.t = 4600;
        await c.hold(100, 500); // began at 500, before the second segment did
        expect(p.calls.collect).toBe(3);
      });

      it('is forgotten by stop()', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t);
        c.stop();
        now.t = 1300;
        await c.hold(100, 500);
        expect(p.calls.collect).toBe(2);
      });

      it('reports how far back the stall can reach: from the segment end to the stall start', async () => {
        const now = { t: 0 };
        const { c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t); // [0, 1000]
        now.t = 1300;
        expect((await c.hold(100, 500))?.lookbackMs).toBe(500); // reused: 1000 - 500
      });

      it("reports the lookback of a segment that began after the stall did as that segment's own span", async () => {
        const now = { t: 0 };
        const { c } = mk(now);
        now.t = 520; // after the last heartbeat (500), before the block
        await c.snapshot(now.t);
        now.t = 1300;
        // collected fresh: [520, 1300] holds the whole block, and nothing before it
        expect((await c.hold(100, 500))?.lookbackMs).toBe(780);
      });

      it('derives the stall start from the stall length when none is given', async () => {
        const now = { t: 0 };
        const { c } = mk(now);
        now.t = 10_000;
        expect((await c.hold(4000))?.lookbackMs).toBe(4000); // [0, 10000], the stall began at 6000
      });

      it('is not reused when it ended before the stall began', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 400;
        await c.snapshot(now.t);
        now.t = 1300;
        await c.hold(100, 500);
        expect(p.calls.collect).toBe(2);
      });

      it('is not reused when it ended before the stall was measured (the loop was still blocked at that point)', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 520; // after the last heartbeat (500) but before the block (which held the loop at 600)
        await c.snapshot(now.t);
        now.t = 1300;
        await c.hold(100, 500);
        expect(p.calls.collect).toBe(2);
      });

      it('is not reused when it ended exactly when the stall was measured (that is not after the block)', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 600;
        await c.snapshot(now.t);
        now.t = 1300;
        await c.hold(100, 500);
        expect(p.calls.collect).toBe(2);
      });

      it('is reused when it began between the last heartbeat and the block (it still holds the whole block)', async () => {
        const now = { t: 0 };
        const { c, p } = mk(now);
        now.t = 520; // after the last heartbeat (500); the block began after this collect
        await c.snapshot(now.t);
        now.t = 1000; // a collect issued before the block, completing after it
        await c.snapshot(now.t);
        now.t = 1300;
        const held = await c.hold(100, 500);
        expect(p.calls.collect).toBe(2); // reused, not collected afresh
        expect(held?.lookbackMs).toBe(480); // [520, 1000]
      });

      it('is not reused when it began exactly when the stall was measured (that is not before the block)', async () => {
        const now = { t: 0 };
        const { c } = mk(now);
        now.t = 600;
        await c.snapshot(now.t); // [0, 600]
        now.t = 1000;
        await c.snapshot(now.t); // [600, 1000]
        now.t = 1300;
        expect(await c.hold(100, 500)).toBeUndefined();
      });

      it('gives up on a fresh segment that began exactly when the stall was measured', async () => {
        const now = { t: 0 };
        const { c } = mk(now);
        now.t = 600;
        await c.snapshot(now.t);
        c.stop();
        now.t = 1300;
        expect(await c.hold(100, 500)).toBeUndefined();
      });

      it('is not recorded for an on-time rolling tick (it ended before any later stall was measured)', async () => {
        const now = { t: 0 };
        const { p, s, c } = mk(now);
        now.t = 60_000;
        s.fire();
        await flush();
        now.t = 60_500;
        // Were the tick's [0, 60000] segment kept, it would straddle this stall's measurement at 59600 and be reused.
        expect(await c.hold(100, 59_500)).toBeUndefined(); // the fresh segment began after the stall was measured
        expect(p.calls.collect).toBe(2);
      });

      it('is not recorded by a collect that was still in flight when stop() ran', async () => {
        const p = fakeProfiler({ defer: true });
        const s = fakeScheduler();
        const now = { t: 0 };
        const c = createProfilingController({
          profiler: p.profiler,
          scheduler: s.scheduler,
          rollingIntervalMs: 60_000,
          now: () => now.t,
        });
        c.start();
        const snap = c.snapshot(1);
        await flush();
        c.stop();
        now.t = 1000;
        p.resolveNext(aProfile());
        await snap;
        const held = c.hold(100, 500);
        await flush();
        expect(p.calls.collect).toBe(2); // collected afresh: the stale [0, 1000] was not recorded
        p.resolveNext(aProfile());
        await held;
      });

      it('does not keep a segment as held when stop() ran during its collect', async () => {
        const p = fakeProfiler({ defer: true });
        const s = fakeScheduler();
        const now = { t: 0 };
        const c = createProfilingController({
          profiler: p.profiler,
          scheduler: s.scheduler,
          rollingIntervalMs: 60_000,
          now: () => now.t,
        });
        c.start();
        const inFlight = c.hold(STALL);
        await flush();
        c.stop();
        now.t = 1000;
        p.resolveNext(aProfile());
        expect((await inFlight)?.profile).toEqual(aProfile()); // the caller still gets its segment
        const snap = c.snapshot(2);
        await flush();
        expect(p.calls.collect).toBe(2); // collected afresh: the pre-stop segment was not left as held
        p.resolveNext(aProfile());
        await snap;
      });

      it('gives up when the segment that held the stall is gone (a fresh one began after the block)', async () => {
        const now = { t: 0 };
        const { c } = mk(now);
        now.t = 700;
        await c.snapshot(now.t);
        c.stop(); // forgets the recorded segments
        now.t = 1300;
        expect(await c.hold(100, 500)).toBeUndefined(); // the fresh segment began at 700, after the stall was measured (600)
      });

      it('is not reused when it began after the stall began (a LATER segment misses the stall)', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t); // [0, 1000] holds the stall
        now.t = 1100;
        await c.snapshot(now.t); // [1000, 1100] does not
        now.t = 1300;
        const held = await c.hold(100, 500);
        expect(p.calls.collect).toBe(2); // reused the first, collected nothing new
        expect(held?.lookbackMs).toBe(500); // the first segment, [0, 1000]
      });

      it('is forgotten once older than the retention window', async () => {
        const now = { t: 0 };
        const { p, c } = mk(now);
        now.t = 1000;
        await c.snapshot(now.t);
        now.t = 1000 + 3000;
        await c.hold(100, 500);
        expect(p.calls.collect).toBe(2);
      });
    });

    it('serializes with snapshot(): a snapshot queued behind a hold reuses its segment', async () => {
      const p = fakeProfiler({ defer: true });
      const s = fakeScheduler();
      const c = createProfilingController({
        profiler: p.profiler,
        scheduler: s.scheduler,
        rollingIntervalMs: 60_000,
        now: () => 0,
      });
      c.start();
      const held = c.hold(STALL);
      const snap = c.snapshot(5);
      await flush();
      p.resolveNext(aProfile({ endTime: 7 }));
      expect((await held)?.profile).toEqual(aProfile({ endTime: 7 }));
      expect((await snap)[0]?.data).toEqual(documented(aProfile({ endTime: 7 })));
      expect(p.calls.collect).toBe(1);
    });

    it('stop() drops the held segment', async () => {
      const { p, c } = mk({ t: 0 });
      await c.hold(STALL);
      c.stop();
      await c.hold(STALL);
      expect(p.calls.collect).toBe(2);
    });
  });
});

describe('profile.json document (anchor, urls, debugIds)', () => {
  const frame = (id: number, url: string) => ({
    id,
    callFrame: { functionName: 'f', scriptId: '1', url, lineNumber: 1, columnNumber: 2 },
    hitCount: 1,
    children: [],
  });
  const one = (over: Partial<CpuProfile> = {}): CpuProfile => ({
    nodes: [{ id: 1, children: [2] }, frame(2, 'file:///srv/app/dist/main.js')],
    startTime: 90_000_000,
    endTime: 90_002_000,
    samples: [2],
    timeDeltas: [0],
    ...over,
  });
  const run = async (
    profile: CpuProfile,
    now: () => number,
    onError?: (e: unknown) => void,
    stampedDebugId?: (fileUrl: string) => string | undefined,
  ) => {
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: {
        running: true,
        start: async () => {},
        collect: async () => profile,
        stop: async () => undefined,
      },
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
      now,
      ...(onError !== undefined ? { onError } : {}),
      ...(stampedDebugId !== undefined ? { stampedDebugId } : {}),
    });
    c.start();
    return (await c.snapshot(1))[0]?.data as CpuProfile & {
      bugsee: { timeOriginEpochMs: number };
      debugIds?: Record<string, string>;
    };
  };

  it('anchors the profile clock to the wall clock at the moment the newest chunk was collected', async () => {
    const t = 1_700_000_000_000; // a constant clock keeps the collect time `at` exact
    const data = await run(one(), () => t);
    // zero of the profile clock = collect time - endTime (90_002_000 us = 90_002 ms)
    expect(data.bugsee.timeOriginEpochMs).toBe(t - 90_002);
  });

  it('measures the anchor on the newest chunk, not at report time: a held segment reused later keeps its own', async () => {
    let t = 1_700_000_000_000;
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: {
        running: true,
        start: async () => {},
        collect: async () => one(),
        stop: async () => undefined,
      },
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
      now: () => t,
    });
    c.start();
    const t0 = t;
    await c.hold(50); // collects (and holds) the segment at t0
    t += 1_000; // inside the hold window: the report reuses that segment instead of collecting again
    const data = (await c.snapshot(1))[0]?.data as { bugsee: { timeOriginEpochMs: number } };
    // anchored where the segment was collected (t0), not at the report (t0 + 1 s)
    expect(data.bugsee.timeOriginEpochMs).toBe(t0 - 90_002);
  });

  it('with several chunks the anchor comes from the NEWEST one', async () => {
    let t = 1_700_000_000_000;
    const chunks = [
      one({ startTime: 5_000_000, endTime: 5_003_000 }),
      one({ startTime: 61_000_000, endTime: 61_003_000 }),
    ];
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: {
        running: true,
        start: async () => {},
        collect: async () => chunks.shift(),
        stop: async () => undefined,
      },
      scheduler: s.scheduler,
      rollingIntervalMs: 3_600_000,
      now: () => t,
    });
    c.start();
    t += 60_000;
    s.fire(); // chunk 1, collected at t1
    await flush();
    t += 60_000;
    const t2 = t;
    const data = (await c.snapshot(1))[0]?.data as {
      bugsee: { timeOriginEpochMs: number };
      samples: number[];
    };
    expect(data.samples).toHaveLength(2); // both chunks are in the document
    expect(data.bugsee.timeOriginEpochMs).toBe(t2 - 61_003);
  });

  it('rounds the anchor to a whole millisecond', async () => {
    const data = await run(one({ endTime: 90_002_600 }), () => 1_700_000_000_000);
    expect(data.bugsee.timeOriginEpochMs).toBe(1_700_000_000_000 - 90_003);
  });

  it('scrubs the frame urls like crash frames (app root relative)', async () => {
    setStackAppRoot('/srv/app');
    try {
      const data = await run(one(), () => 1_700_000_000_000);
      expect((data.nodes[1] as ReturnType<typeof frame>).callFrame.url).toBe('./dist/main.js');
    } finally {
      setStackAppRoot(undefined);
    }
  });

  it("joins a script's own stamp when no registration did (#649), through the stampedDebugId dep", async () => {
    setStackAppRoot('/srv/app');
    try {
      const asked: string[] = [];
      const data = await run(
        one(),
        () => 1_700_000_000_000,
        undefined,
        (url) => {
          asked.push(url);
          return 'stamp-id';
        },
      );
      expect(asked).toEqual(['file:///srv/app/dist/main.js']);
      expect(data.debugIds).toEqual({ './dist/main.js': 'stamp-id' });
    } finally {
      setStackAppRoot(undefined);
    }
  });

  it('adds the debugIds of the stamped scripts the profile references, and reports a failing registry', async () => {
    setStackAppRoot('/srv/app');
    const g = globalThis as { _bugseeDebugIds?: unknown };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = {
      'Error\n    at <anonymous> (/srv/app/dist/main.js:1:2)': 'main-id',
      'Error\n    at <anonymous> (/srv/app/dist/unused.js:1:2)': 'unused-id',
    };
    try {
      const data = await run(one(), () => 1_700_000_000_000);
      expect(data.debugIds).toEqual({ './dist/main.js': 'main-id' });
      Object.defineProperty(g, '_bugseeDebugIds', {
        configurable: true,
        get() {
          throw new Error('hostile');
        },
      });
      const errors: unknown[] = [];
      const broken = await run(
        one(),
        () => 1_700_000_000_000,
        (e) => errors.push(e),
      );
      expect('debugIds' in broken).toBe(false);
      expect(broken.samples).toEqual([2]);
      expect(errors).toHaveLength(1);
    } finally {
      Object.defineProperty(g, '_bugseeDebugIds', {
        configurable: true,
        writable: true,
        value: prev,
      });
      if (prev === undefined) delete g._bugseeDebugIds;
      setStackAppRoot(undefined);
    }
  });
});

describe('chunked retention', () => {
  // A profiler that hands out the given segments in order (then empty ones).
  const sequence = (profiles: CpuProfile[]) => {
    const queue = [...profiles];
    const profiler: CpuProfiler = {
      running: true,
      async start() {},
      async collect() {
        return queue.shift();
      },
      async stop() {
        return undefined;
      },
    };
    return profiler;
  };
  // `count` samples of node 1, 1 ms apart, starting at `start` (microseconds).
  const chunk = (start: number, count: number, nodes = 1): CpuProfile => ({
    nodes: Array.from({ length: nodes }, (_, i) => ({ id: i + 1, hitCount: 0, children: [] })),
    startTime: start,
    endTime: start + count * 1000,
    samples: Array.from({ length: count }, () => 1),
    timeDeltas: Array.from({ length: count }, (_, i) => (i === 0 ? 0 : 1000)),
  });
  const make = (profiles: CpuProfile[], windowMs: number, chunkMs?: number) => {
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence(profiles),
      scheduler: s.scheduler,
      rollingIntervalMs: windowMs,
      ...(chunkMs !== undefined ? { chunkMs } : {}),
      now: () => (t += 10_000), // every read is past the hold TTL
    });
    c.start();
    return { c, s };
  };
  const tick = async (s: ReturnType<typeof fakeScheduler>) => {
    s.fire();
    await flush();
  };
  const snap = async (c: ReturnType<typeof createProfilingController>) =>
    (await c.snapshot(1))[0]?.data as (CpuProfile & { bugsee?: unknown }) | undefined;

  it('exports the 60 s chunk length', () => {
    expect(CHUNK_MS).toBe(60_000);
  });

  it('keeps the chunks of the whole window and merges them with the report segment', async () => {
    const { c, s } = make([chunk(0, 3), chunk(10_000_000, 2), chunk(20_000_000, 1)], 3_600_000);
    await tick(s);
    await tick(s);
    const p = await snap(c);
    expect(p?.samples).toHaveLength(6);
    expect(p?.startTime).toBe(0);
    expect(p?.endTime).toBe(20_001_000);
    expect(p?.bugsee).toEqual(UNTRUNCATED);
    expect((p?.nodes as unknown[]).length).toBe(1); // each chunk is a lone root: they share the merged one
  });

  it('a window larger than one chunk is covered in full by 15 s chunks (#736), with the profiler rolling at the chunk length', async () => {
    // A 15 s chunk holds 3 samples, at 4/8/12 s into it (profile clock, microseconds).
    const quarter = (i: number): CpuProfile => ({
      nodes: [{ id: 1, hitCount: 0, children: [] }],
      startTime: i * 15e6,
      endTime: (i + 1) * 15e6,
      samples: [1, 1, 1],
      timeDeltas: [4e6, 4e6, 4e6],
    });
    const s = fakeScheduler();
    let t = 0;
    const profiler = sequence(Array.from({ length: 9 }, (_, i) => quarter(i)));
    const c = createProfilingController({
      profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000, // the report window
      chunkMs: 15_000, // the profiler chunk
      now: () => t,
    });
    c.start();
    expect(s.intervalMs()).toBe(15_000); // the profiler rolls every 15 s, not every window
    for (let i = 1; i <= 7; i++) {
      t = i * 15_000;
      s.fire();
      await flush();
    }
    t = 8 * 15_000;
    const p = await snap(c); // collects chunk 7 (105 s .. 120 s): the window is 60 s .. 120 s
    // 60 s of the profile clock is held: the chunks 4..7 (60 s .. 120 s), 12 samples, not just the newest 15 s (3); chunk 3 ended at the cutoff, its samples are before it
    expect(p?.samples).toHaveLength(12);
    expect(p?.startTime).toBe(4 * 15e6 + 4e6); // the first sample at or after the cutoff
    expect(p?.endTime).toBe(8 * 15e6);
    expect(p?.bugsee).toEqual(UNTRUNCATED);
  });

  it('cuts at the window: a chunk that ended before it is gone, and a chunk straddling it is trimmed', async () => {
    // window 15 s: the newest ends at 30_001_000 us, so the cutoff is 15_001_000
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: sequence([chunk(0, 3), chunk(10_000_000, 7_000), chunk(30_000_000, 1)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 15_000,
      now: () => 30_000, // a still clock: the report is taken the instant the newest chunk ends
    });
    c.start();
    await tick(s);
    await tick(s);
    const p = await snap(c);
    // chunk 1 ended at 3 ms: out. chunk 2 (10 s .. 17 s) keeps the samples from 15.001 s on (1,999). chunk 3: one.
    expect(p?.samples).toHaveLength(2_000);
    expect(p?.startTime).toBe(15_001_000);
    expect((p?.timeDeltas ?? []).every((d) => d >= 0)).toBe(true);
  });

  it('the backstop limits are inclusive: exactly the budget is kept whole, with no marker', async () => {
    const bySamples = make(
      [chunk(0, MAX_RETAINED_SAMPLES / 2), chunk(1e6, MAX_RETAINED_SAMPLES / 2)],
      1e9,
    );
    await tick(bySamples.s);
    const p = await snap(bySamples.c);
    expect(p?.samples).toHaveLength(MAX_RETAINED_SAMPLES);
    expect(p?.bugsee).toEqual(UNTRUNCATED);
    const byNodes = make(
      [chunk(0, 2, MAX_RETAINED_NODES / 2), chunk(1e6, 2, MAX_RETAINED_NODES / 2)],
      1e9,
    );
    await tick(byNodes.s);
    const q = await snap(byNodes.c);
    expect(q?.samples).toHaveLength(4);
    expect(q?.bugsee).toEqual(UNTRUNCATED);
  });

  it('stop() forgets the retained chunks and the recorded drops', async () => {
    const half = MAX_RETAINED_SAMPLES / 2 + 1;
    const { c, s } = make([chunk(0, half), chunk(1e6, half), chunk(2e6, 2)], 1e9);
    await tick(s);
    await tick(s); // two chunks retained, the older dropped (a recorded drop)
    c.stop();
    const p = await snap(c);
    expect(p?.samples).toHaveLength(2); // only the report's own segment
    expect(p?.bugsee).toEqual(UNTRUNCATED);
  });

  it('an expired chunk leaves the retained history, so a lone fresh chunk is returned as it is', async () => {
    const fresh = chunk(100e6, 2);
    const { c, s } = make([chunk(0, 2), fresh], 60_000);
    await tick(s); // retains the first chunk
    const data = (await c.snapshot(1))[0]?.data; // collects the second; the first ended > 60 s before it
    expect(data).toEqual(documented(fresh));
    expect(data).not.toBe(fresh); // the retained chunk itself is never mutated into the document
    expect(fresh).not.toHaveProperty('bugsee');
  });

  it('drops the OLDEST chunk when retained samples pass the backstop, never the newest, and marks it', async () => {
    const half = MAX_RETAINED_SAMPLES / 2 + 1;
    const { c, s } = make([chunk(0, half), chunk(1e9, half), chunk(2e9, half)], 1e9);
    await tick(s);
    await tick(s);
    const p = await snap(c);
    expect(p?.samples).toHaveLength(half); // only the newest survives
    expect(p?.startTime).toBe(2e9);
    expect(p?.bugsee).toEqual({
      ...UNTRUNCATED,
      truncated: true,
      reason: 'samples',
      droppedChunks: 2,
      droppedSamples: 2 * half,
    });
  });

  it('keeps the newer of two chunks that fit, dropping only the oldest', async () => {
    const third = Math.floor(MAX_RETAINED_SAMPLES / 3) + 1;
    const { c, s } = make(
      [chunk(0, third), chunk(1e9, third), chunk(2e9, third), chunk(3e9, 1)],
      1e12,
    );
    await tick(s);
    await tick(s);
    await tick(s);
    const p = await snap(c);
    // 3 * third > limit: the oldest goes; the two newest + the report's one sample fit
    expect(p?.startTime).toBe(1e9);
    expect(p?.samples).toHaveLength(2 * third + 1);
    expect(p?.bugsee).toMatchObject({ droppedChunks: 1, droppedSamples: third });
  });

  it('backstop on nodes: few samples but many unique stacks still trips it', async () => {
    const { c, s } = make(
      [chunk(0, 2, MAX_RETAINED_NODES / 2 + 1), chunk(1e6, 2, MAX_RETAINED_NODES / 2 + 1)],
      1e9,
    );
    await tick(s);
    const p = await snap(c);
    expect(p?.samples).toHaveLength(2);
    expect(p?.startTime).toBe(1e6);
    expect(p?.bugsee).toMatchObject({ reason: 'stacks', droppedChunks: 1, droppedSamples: 2 });
  });

  it('the truncation marker goes on a copy: a retained lone chunk is never mutated', async () => {
    const big = chunk(1e6, 2, MAX_RETAINED_NODES + 1);
    const { c, s } = make([chunk(0, 2, 2), big], 1e9);
    await tick(s);
    const p = await snap(c);
    expect(p?.bugsee).toMatchObject({ droppedChunks: 1 });
    expect(p).not.toBe(big);
    expect('bugsee' in big).toBe(false);
  });

  it('the marker reports the MOST RECENT drop reason when drops had different reasons', async () => {
    const { c, s } = make(
      [
        chunk(0, MAX_RETAINED_SAMPLES),
        chunk(1e9, 2, MAX_RETAINED_NODES),
        chunk(2e9, 2, MAX_RETAINED_NODES),
        chunk(3e9, 2, MAX_RETAINED_NODES),
      ],
      1e12,
    );
    await tick(s);
    await tick(s);
    await tick(s);
    const p = await snap(c); // drops: 'samples' (chunk 1 over chunk 2), then 'stacks' twice
    expect(p?.bugsee).toMatchObject({ truncated: true, reason: 'stacks' });
    expect((p?.bugsee as { droppedChunks: number }).droppedChunks).toBe(3);
  });

  it('a lone chunk over the budget is kept, unmarked', async () => {
    const { c } = make([chunk(0, MAX_RETAINED_SAMPLES + 3)], 1e9);
    const p = await snap(c);
    expect(p?.samples).toHaveLength(MAX_RETAINED_SAMPLES + 3);
    expect(p?.bugsee).toEqual(UNTRUNCATED);
  });

  it('a drop that has left the window is not reported as truncation', async () => {
    const half = MAX_RETAINED_SAMPLES / 2 + 1;
    // window 10 s: the drop happens at the 2nd collect, a far later chunk then makes the dropped one irrelevant
    const s = fakeScheduler();
    const c = createProfilingController({
      profiler: sequence([chunk(0, half), chunk(1000, half), chunk(1e12, 3)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 10_000,
      now: () => 30_000, // a still clock: the report is taken the instant the newest chunk ends
    });
    c.start();
    await tick(s);
    await tick(s);
    const p = await snap(c);
    expect(p?.samples).toHaveLength(3); // a real profile (not an empty answer), with the stale drop unreported
    expect(p?.bugsee).toEqual(UNTRUNCATED);
  });

  it('retains a chunk once: a held segment reused by a later report is not merged twice', async () => {
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([chunk(0, 5)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
      now: () => (t += 1),
    });
    c.start();
    await c.hold(5);
    const p = (await c.snapshot(1))[0]?.data as CpuProfile;
    expect(p.samples).toHaveLength(5);
  });

  it('retains nothing after stop(): a collect that lands later does not resurrect the window', async () => {
    const s = fakeScheduler();
    let release: (p: CpuProfile) => void = () => undefined;
    let calls = 0;
    const profiler: CpuProfiler = {
      running: true,
      async start() {},
      collect: () => {
        if (calls++ > 0) return Promise.resolve(undefined);
        return new Promise<CpuProfile>((resolve) => (release = resolve));
      },
      async stop() {
        return undefined;
      },
    };
    const c = createProfilingController({
      profiler,
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
    });
    c.start();
    const pending = c.snapshot(1);
    await flush();
    c.stop();
    release(chunk(0, 2));
    // the report in flight still answers with its own segment alone
    expect(((await pending)[0]?.data as CpuProfile).samples).toHaveLength(2);
    expect(await c.snapshot(2)).toEqual([]);
  });

  it('a report whose window holds no sample yields no profile', async () => {
    // the segment ended 1,000 s after its only sample; the window is 1 s
    const { c } = make([{ ...chunk(0, 1), endTime: 1e9 }], 1_000);
    expect(await c.snapshot(1)).toEqual([]);
  });

  it('counts a segment without a samples array as empty for the backstop', async () => {
    const { c, s } = make([{ ...chunk(0, 1), samples: undefined }, chunk(1e6, 2)], 1e9);
    await tick(s);
    expect((await snap(c))?.bugsee).toEqual(UNTRUNCATED);
  });

  it('a failed collect at report time still reports the history already retained', async () => {
    const { c, s } = make([chunk(0, 3), chunk(1e6, 2)], 1e9);
    await tick(s); // retains chunk 1; chunk 2 is handed to the snapshot below
    await tick(s); // retains chunk 2
    // the profiler is now out of segments: the next collect() yields undefined (a torn-down session)
    const p = await snap(c);
    expect(p?.samples).toHaveLength(5); // both retained chunks, ending at the last successful collect
    expect(p?.endTime).toBe(1e6 + 2000);
  });

  it('a dead session reports no history older than the window (wall clock)', async () => {
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([chunk(0, 3)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
      now: () => t,
    });
    c.start();
    t = 10_000;
    s.fire();
    await flush(); // retains the chunk at t = 10 s
    t = 20_000;
    expect((await c.snapshot(1))[0]).toBeDefined(); // inside the 60 s window
    t = 200_000;
    expect(await c.snapshot(2)).toEqual([]); // the same frozen history, 190 s old: not reported
  });

  it('a failed collect trims the retained history to the wall-clock window, not the last chunk end', async () => {
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([
        {
          nodes: [{ id: 1, hitCount: 0, children: [] }],
          startTime: 0,
          endTime: 59e6,
          samples: [1, 1, 1],
          timeDeltas: [0, 30e6, 29e6], // samples at 0 s, 30 s, 59 s
        },
      ]),
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
      now: () => t,
    });
    c.start();
    t = 59_000;
    s.fire();
    await flush(); // retained at wall 59 s (profile end 59 s)
    t = 100_000; // collect fails; the window is wall 40..100 s, i.e. profile time 40 s on
    const p = (await c.snapshot(1))[0]?.data as CpuProfile;
    expect(p.samples).toHaveLength(1); // only the 59 s sample: those at 0 s and 30 s are older than the window
  });

  it('a reused held segment does not widen the window: the cutoff follows the wall clock, not the last chunk end', async () => {
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([
        {
          nodes: [{ id: 1, hitCount: 0, children: [] }],
          startTime: 0,
          endTime: 59e6,
          samples: [1, 1, 1],
          timeDeltas: [0, 30e6, 29e6], // samples at 0 s, 30 s, 59 s
        },
      ]),
      scheduler: s.scheduler,
      rollingIntervalMs: 60_000,
      now: () => t,
    });
    c.start();
    t = 59_000;
    const held = await c.hold(100, 58_000); // collects the chunk and holds it
    expect(held).toBeDefined();
    t = 61_000; // within the 3 s hold: a report reuses it without collecting; window is wall 1..61 s
    expect(((await c.snapshot(1))[0]?.data as CpuProfile).samples).toHaveLength(2); // 30 s and 59 s; not 0 s
  });

  it('window boundaries are inclusive: a sample, a retained chunk and a drop exactly at the edge still count', async () => {
    const edge = (): CpuProfile => ({
      nodes: [{ id: 1, hitCount: 0, children: [] }],
      startTime: 0,
      endTime: 2000,
      samples: [1],
      timeDeltas: [2000], // the one sample sits exactly at the chunk's end
    });
    // (a) a chunk that ends exactly at the cutoff is retained, and its edge sample is reported
    const s1 = fakeScheduler();
    let t = 0;
    const c1 = createProfilingController({
      profiler: sequence([edge(), chunk(60_000_000, 2)]), // the newest ends at 60_002_000: cutoff 2000
      scheduler: s1.scheduler,
      rollingIntervalMs: 60_000,
      now: () => t,
    });
    c1.start();
    t = 1000;
    s1.fire();
    await flush();
    t = 1100;
    expect(((await c1.snapshot(1))[0]?.data as CpuProfile).samples).toHaveLength(3);
    // (b) after a failed collect, a chunk collected exactly one window ago is expired, one a ms younger is not
    const s2 = fakeScheduler();
    t = 0;
    const c2 = createProfilingController({
      profiler: sequence([edge()]),
      scheduler: s2.scheduler,
      rollingIntervalMs: 60_000,
      now: () => t,
    });
    c2.start();
    t = 10_000;
    s2.fire();
    await flush();
    t = 69_999;
    expect(((await c2.snapshot(2))[0]?.data as CpuProfile).samples).toHaveLength(1);
    t = 70_000;
    expect(await c2.snapshot(3)).toEqual([]);
    // (c) a drop that ended exactly at the window start is still reported
    const half = MAX_RETAINED_NODES / 2 + 1;
    const s3 = fakeScheduler();
    t = 0;
    const c3 = createProfilingController({
      profiler: sequence([chunk(0, 2, half), chunk(1e6, 3, half)]),
      scheduler: s3.scheduler,
      rollingIntervalMs: 1001, // the newest ends at 1_003_000: cutoff 2000 = where the dropped chunk ended
      now: () => t,
    });
    c3.start();
    t = 1000;
    await c3.snapshot(4); // collects the first chunk
    t = 1100;
    const out = (await c3.snapshot(5))[0]?.data as CpuProfile & { bugsee?: unknown };
    expect(out.bugsee).toMatchObject({ droppedChunks: 1 });
  });

  it('a report does not reuse a held segment that is older than the window itself (a window shorter than the hold)', async () => {
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([chunk(0, 3), chunk(10e6, 2)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 1000, // a 1 s window, shorter than the 3 s hold reuse
      now: () => t,
    });
    c.start();
    t = 1000;
    await c.hold(100, 500); // collects the first chunk and holds it
    t = 2500; // 1.5 s later: within the hold TTL, but outside the 1 s window
    const data = (await c.snapshot(1))[0]?.data as CpuProfile;
    expect(data.samples).toHaveLength(2); // a fresh collect of the live profiler, not the stale held segment
  });

  it('a clock that steps backwards never widens the window', async () => {
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([
        {
          nodes: [{ id: 1, hitCount: 0, children: [] }],
          startTime: 0,
          endTime: 59e6,
          samples: [1, 1, 1],
          timeDeltas: [0, 25e6, 34e6], // samples at 0 s, 25 s, 59 s
        },
      ]),
      scheduler: s.scheduler,
      rollingIntervalMs: 30_000,
      now: () => t,
    });
    c.start();
    t = 59_000;
    s.fire();
    await flush(); // retained at wall 59 s
    t = 50_000; // the wall clock stepped back 9 s; the collect fails
    expect(((await c.snapshot(1))[0]?.data as CpuProfile).samples).toHaveLength(1); // only 59 s (cutoff 29 s)
  });

  it('after a failed collect the window is the configured one (not the chunk length) and old drops are not reported', async () => {
    const half = MAX_RETAINED_SAMPLES / 2 + 1;
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([chunk(0, half), chunk(1e6, half), chunk(2e6, 2)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 120_000, // window 120 s ...
      chunkMs: 10_000, // ... chunks of 10 s
      now: () => t,
    });
    c.start();
    t = 10_000;
    s.fire();
    await flush(); // chunk 1 retained (at 10 s)
    t = 20_000;
    s.fire();
    await flush(); // chunk 2 retained (at 20 s); the backstop drops chunk 1 (drop recorded at 10 s)
    t = 30_000;
    s.fire();
    await flush(); // chunk 3 (at 30 s)
    t = 100_000; // collect now fails: chunks at 20 s and 30 s are 80 s / 70 s old: inside 120 s, outside 10 s
    const p = (await c.snapshot(1))[0]?.data as CpuProfile & { bugsee?: unknown };
    expect(p.samples).toHaveLength(half + 2);
    expect(p.bugsee).toMatchObject({ droppedChunks: 1 });
    t = 135_000; // chunk 2 (20 s) is now 115 s old: kept; the drop (10 s) 125 s old: no longer reported
    const later = (await c.snapshot(2))[0]?.data as CpuProfile & { bugsee?: unknown };
    expect(later.samples).toHaveLength(half + 2);
    expect(later.bugsee).toEqual(UNTRUNCATED);
  });

  it('a held segment the backstop evicted does not replace the retained newest chunk', async () => {
    const half = MAX_RETAINED_NODES / 2 + 1;
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([chunk(0, 2, half), chunk(1e6, 3, half)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 1e9,
      now: () => t,
    });
    c.start(); // segment A begins at t = 0
    t = 1000;
    await c.snapshot(1); // collects A (0..1000): retained
    t = 1100;
    const second = (await c.snapshot(2))[0]?.data as CpuProfile; // collects B: the backstop evicts A
    expect(second.samples).toHaveLength(3);
    t = 1200;
    // a stall measured at t = 550 lies inside A: hold() reuses A even though it is no longer retained
    const held = await c.hold(50, 500);
    expect(held?.profile.samples).toHaveLength(2);
    t = 1300;
    const third = (await c.snapshot(3))[0]?.data as CpuProfile & { bugsee?: unknown };
    // the report reuses the held A, yet carries the retained newest chunk B (not A), and A counts as dropped
    expect(third.samples).toHaveLength(3);
    expect(third.startTime).toBe(1e6);
    expect(third.bugsee).toMatchObject({ droppedChunks: 1, droppedSamples: 2 });
  });
  it('a drop that the wall-clock-advanced cutoff has passed is no longer reported (held segment reused)', async () => {
    const half = MAX_RETAINED_NODES / 2 + 1;
    const s = fakeScheduler();
    let t = 0;
    const c = createProfilingController({
      profiler: sequence([chunk(0, 2, half), chunk(1e6, 3, half)]),
      scheduler: s.scheduler,
      rollingIntervalMs: 1001,
      now: () => t,
    });
    c.start(); // segment A begins at t = 0
    t = 1000;
    await c.snapshot(1); // collects A (0..1000): retained
    t = 1100;
    const second = (await c.snapshot(2))[0]?.data as CpuProfile; // collects B: the backstop evicts A
    expect(second.samples).toHaveLength(3);
    t = 1200;
    // a stall measured at t = 550 lies inside A: hold() reuses A even though it is no longer retained
    const held = await c.hold(50, 500);
    expect(held?.profile.samples).toHaveLength(2);
    t = 1300;
    const third = (await c.snapshot(3))[0]?.data as CpuProfile & { bugsee?: unknown };
    // the report reuses the held A, yet carries the retained newest chunk B (not A), and A counts as dropped
    expect(third.samples).toHaveLength(3);
    expect(third.startTime).toBe(1e6);
    expect(third.bugsee).toEqual(UNTRUNCATED); // A ended before the window as of the report (1.3 s), though not as of chunk B's end
  });

  it('ticks at the given chunk length when shorter than the window', () => {
    expect(make([], 3_600_000, 5_000).s.intervalMs()).toBe(5_000);
    expect(make([], 1_000, 5_000).s.intervalMs()).toBe(1_000);
    expect(make([], 3_600_000, -1).s.intervalMs()).toBe(60_000);
  });
});
