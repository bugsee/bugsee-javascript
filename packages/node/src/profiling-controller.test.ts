import type { Scheduler } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import type { CpuProfile, CpuProfiler } from './cpu-profiler';
import { createProfilingController, MAX_ROLLING_INTERVAL_MS } from './profiling-controller';

// Drain microtasks (the serialization chain settles across several `.then` hops + promise adoption).
const flush = () => new Promise((r) => setTimeout(r, 0));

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
    [2 ** 31 - 1, 2 ** 31 - 1],
    [2 ** 31, 2 ** 31 - 1],
    [2 ** 40, 2 ** 31 - 1],
    [3_600_000, 3_600_000],
    [1000, 1000],
    [0, 60_000],
    [-5, 60_000],
    [Number.NaN, 60_000],
    [Number.POSITIVE_INFINITY, 60_000],
  ])('a rolling interval of %f ms schedules the timer at %i (never a delay Node runs as 1 ms)', (given, expected) => {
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
    expect(entries[0]?.data).toEqual(p.profile);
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
    p.resolveNext(aProfile({ endTime: 99 }));
    expect((await snap)[0]?.data).toEqual(aProfile({ endTime: 99 }));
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
      expect(entries[0]?.data).toEqual(p.profile);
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
      expect(entries[0]?.data).toEqual(p.profile);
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
      expect((await snap)[0]?.data).toEqual(aProfile({ endTime: 7 }));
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
