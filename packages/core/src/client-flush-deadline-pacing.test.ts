import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { CaptureDataEntryBase } from './capture-data-entry';
import { createClient, createUrgency } from './client';
import type { Clock } from './clock';
import { createMemoryCaptureStore } from './memory-capture-store';
import type { UploadPipeline } from './transport';

// #750: report assembly is paced by `scheduler.yield` between ~16 ms slices (#738, #519). On a busy loop one turn can outlast an
// app-called flush(t) / stop(t) deadline, so a bounded call would time out where it used to finish. While ANY bounded flush/stop is
// pending the yields collapse (also the one already waiting); an unbounded flush keeps its pacing; the pacing resumes after.

const getEnvironment = (): EnvironmentEnvelope => ({
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
});
// Every reading is a whole slice, so the assembler asks to yield between entries.
const slowClock = (): Clock => {
  let now = 0;
  return { wallNow: () => 1000, monotonicNow: () => (now += 20) };
};
const timers = globalThis as unknown as {
  setTimeout(cb: () => void, ms: number): unknown;
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};
/** Keep releasing busy turns, as an eventually-idle loop would; returns the stop function. */
const pumpTurns = (release: () => void): (() => void) => {
  const handle = timers.setInterval(release, 1);
  return () => timers.clearInterval(handle);
};
const tick = async (ms = 0): Promise<void> => {
  await new Promise<void>((resolve) => timers.setTimeout(() => resolve(), ms));
};

/** A "busy loop": every yield turn outlasts any deadline in these tests, until the test releases the turns. */
const busyLoop = () => {
  const waiting: Array<() => void> = [];
  const yieldFn = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        waiting.push(resolve);
      }),
  );
  return {
    yieldFn,
    releaseTurns: () => {
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
};

const build = (yieldFn: () => Promise<void>, uploadFlush?: () => Promise<boolean>) => {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const uploadPipeline: UploadPipeline = {
    enqueue,
    flush: uploadFlush ?? (async () => true),
    drop: vi.fn(),
  };
  const client = createClient({
    uploadPipeline,
    appToken: 'tok',
    getEnvironment,
    captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    clock: slowClock(),
    scheduler: { setInterval: () => 'h', clearInterval: () => {}, yield: yieldFn },
    onError: vi.fn(),
  });
  for (let i = 0; i < 6; i += 1) {
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', i, { msg: `m${i}` }));
  }
  return { client, enqueue };
};

describe('createClient: a bounded flush/stop deadline stops the pacing of report assembly (#750)', () => {
  it('control: an unbounded flush keeps the pacing (it waits through a busy turn)', async () => {
    const { yieldFn, releaseTurns } = busyLoop();
    const { client, enqueue } = build(yieldFn);
    void client.logException(new Error('boom'));
    await tick();
    expect(yieldFn).toHaveBeenCalledTimes(1);
    let settled = false;
    const flushed = client.flush().then((ok) => {
      settled = true;
      return ok;
    });
    await tick(20);
    expect(settled).toBe(false); // still paced: the turn has not been released
    expect(yieldFn).toHaveBeenCalledTimes(1);
    const pump = pumpTurns(releaseTurns); // the loop goes idle: later slices keep asking for turns, release them as they come
    expect(await flushed).toBe(true);
    pump();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('a bounded flush finishes a report that is waiting on a busy turn, within the deadline', async () => {
    const { yieldFn } = busyLoop();
    const { client, enqueue } = build(yieldFn);
    void client.logException(new Error('boom'));
    await tick();
    expect(yieldFn).toHaveBeenCalledTimes(1); // assembling, parked on a turn that never ends
    expect(await client.flush(1500)).toBe(true);
    // `true`, not the deadline's `false`: the parked yield was released
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(yieldFn).toHaveBeenCalledTimes(1); // and no later slice asked for another turn
  });

  it('a report that starts while a bounded flush is pending is not paced', async () => {
    const { yieldFn } = busyLoop();
    let openUpload: (ok: boolean) => void = () => {};
    const gate = new Promise<boolean>((resolve) => {
      openUpload = resolve;
    });
    const { client, enqueue } = build(yieldFn, () => gate);
    const flushed = client.flush(5000);
    await tick();
    await client.logException(new Error('late')); // queued behind the pending flush
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(yieldFn).not.toHaveBeenCalled();
    openUpload(true);
    expect(await flushed).toBe(true);
  });

  it('a bounded stop collapses the pacing too', async () => {
    const { yieldFn } = busyLoop();
    const { client, enqueue } = build(yieldFn);
    client.launch();
    void client.logException(new Error('boom'));
    await tick();
    expect(yieldFn).toHaveBeenCalledTimes(1);
    expect(await client.stop(1500)).toBe(true);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('pacing resumes once the bounded flush has settled', async () => {
    const { yieldFn, releaseTurns } = busyLoop();
    const { client, enqueue } = build(yieldFn);
    expect(await client.flush(1000)).toBe(true);
    const pump = pumpTurns(releaseTurns);
    await client.logException(new Error('after'));
    pump();
    expect(yieldFn).toHaveBeenCalled(); // paced again
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('pacing resumes after a bounded flush gave up at its deadline', async () => {
    const { yieldFn, releaseTurns } = busyLoop();
    const never = new Promise<boolean>(() => {});
    const { client } = build(yieldFn, () => never);
    expect(await client.flush(20)).toBe(false);
    const pump = pumpTurns(releaseTurns);
    await client.logException(new Error('after'));
    pump();
    expect(yieldFn).toHaveBeenCalled();
  });

  it('concurrent flushes: pacing stays off until the LAST bounded one settles; an unbounded one does not hold it off', async () => {
    const { yieldFn, releaseTurns } = busyLoop();
    let openUpload: (ok: boolean) => void = () => {};
    const gate = new Promise<boolean>((resolve) => {
      openUpload = resolve;
    });
    const upload = vi.fn(() => gate);
    const { client } = build(yieldFn, upload);
    const unbounded = client.flush();
    const short = client.flush(20);
    const long = client.flush(5000);
    expect(await short).toBe(false); // gave up; `long` is still pending
    await client.logException(new Error('during'));
    expect(yieldFn).not.toHaveBeenCalled(); // the long bounded flush still holds the pacing off
    openUpload(true);
    expect(await long).toBe(true);
    expect(await unbounded).toBe(true);
    const pump = pumpTurns(releaseTurns);
    await client.logException(new Error('after'));
    pump();
    expect(yieldFn).toHaveBeenCalled(); // all bounded calls settled: paced again
  });

  it('an unbounded flush alone does not stop the pacing of a report assembled after it', async () => {
    const { yieldFn, releaseTurns } = busyLoop();
    let openUpload: (ok: boolean) => void = () => {};
    const gate = new Promise<boolean>((resolve) => {
      openUpload = resolve;
    });
    const { client } = build(yieldFn, () => gate);
    const flushed = client.flush();
    const pump = pumpTurns(releaseTurns);
    await client.logException(new Error('paced'));
    pump();
    expect(yieldFn).toHaveBeenCalled();
    openUpload(true);
    await flushed;
  });
});

describe('createUrgency (#750)', () => {
  it('a yield that settled leaves nothing registered; a wake-released one leaves nothing either', async () => {
    const urgency = createUrgency();
    await urgency.yieldOf({
      setInterval: () => 'h',
      clearInterval: () => {},
      yield: async () => {},
    })();
    expect(urgency.waiting()).toBe(0);
    const parked = urgency.yieldOf({
      setInterval: () => 'h',
      clearInterval: () => {},
      yield: () => new Promise<void>(() => {}),
    })();
    await tick();
    expect(urgency.waiting()).toBe(1);
    const relax = urgency.enter();
    await parked;
    expect(urgency.waiting()).toBe(0);
    relax();
  });
});
