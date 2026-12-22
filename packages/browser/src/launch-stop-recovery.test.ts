import 'fake-indexeddb/auto';
import {
  captureDatabaseName,
  createIdbKeyedStore,
  type LockManagerLike,
} from '@bugsee/browser-utils';
import { createUploadPipeline, recoverReports, runLaunchRecovery } from '@bugsee/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetBrowserDeviceIdCache } from './device-id';
import type { BrowserProbe } from './environment';
import { type BugseeLaunchOptions, launch } from './launch';

// stop() must not release the instance lock / IndexedDB while the launch-time recovery is still
// running (it may be reading or writing), and must release once it has settled.
vi.mock('@bugsee/replay', () => ({ registerReplay: vi.fn() }));
vi.mock('@bugsee/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/core')>();
  return {
    ...actual,
    runLaunchRecovery: vi.fn(actual.runLaunchRecovery),
    recoverReports: vi.fn(actual.recoverReports),
    createUploadPipeline: vi.fn(actual.createUploadPipeline),
  };
});

const probe: BrowserProbe = {
  userAgent: () => 'Mozilla/5.0 (Macintosh) Chrome/119.0.0.0 Safari/537.36',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

function realLocks() {
  const held = new Set<string>();
  const manager: LockManagerLike = {
    request(name, options, callback) {
      if (options.ifAvailable && held.has(name)) return Promise.resolve(callback(null));
      held.add(name);
      return Promise.resolve(callback({ name })).finally(() => held.delete(name));
    },
  };
  return { manager, held };
}

const opts = (over: Partial<BugseeLaunchOptions>): BugseeLaunchOptions => ({
  window: { addEventListener() {}, removeEventListener() {} } as unknown as Window,
  transport: async () => ({
    status: 200,
    headers: {},
    body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
  }),
  systemProbe: probe,
  systemMetricsSampler: () => [],
  captureNetwork: false,
  replay: false,
  persist: true,
  deviceIdEnv: {
    localStorage: { getItem: () => 'dev', setItem: () => {}, removeItem: () => {} },
    randomUUID: () => 'dev',
  },
  ...over,
});

afterEach(() => {
  resetBrowserDeviceIdCache();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('browser stop() and the launch-time recovery', () => {
  it('keeps the lock while the recovery is still running, bounded by the stop deadline', async () => {
    vi.mocked(runLaunchRecovery).mockImplementationOnce(() => new Promise<void>(() => {}));
    const locks = realLocks();
    const client = await launch('tok', opts({ locks: locks.manager, indexedDB: new IDBFactory() }));
    expect(locks.held.size).toBe(1);
    // Deterministic, no wall clock: only the deadline timer is faked, advanced in 20 ms steps.
    // If stop() waited for the never-settling recovery (or used a longer deadline) this would never resolve.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const stopping = client.stop(20).then((drained) => {
        settled = true;
        return drained;
      });
      // The deadline timer is armed a few async steps into stop(): advance in deadline-sized steps, at most 8
      // (160 ms of fake time in all; vitest's fake-timer harness needs one more advance step to flush the extra promise hop core's
      // self-cancelling deadline adds, which is a test-harness effect and not a behavior change), so a longer or missing deadline fails instead of passing slowly; the
      // setImmediate lets fake-indexeddb's own (unfaked) macrotasks run between steps.
      for (let step = 0; step < 8 && !settled; step++) {
        await vi.advanceTimersByTimeAsync(20);
        await new Promise<void>((resolve) =>
          (globalThis as unknown as { setImmediate(cb: () => void): void }).setImmediate(resolve),
        );
      }
      expect(settled).toBe(true);
      expect(await stopping).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(locks.held.size).toBe(1); // recovery may still be reading/writing: not dead yet
  });

  it('releases its deadline timer once the recovery wins the race', async () => {
    vi.mocked(runLaunchRecovery).mockImplementationOnce(
      () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
    );
    // Every 60 s deadline timer armed during stop(60_000) must be cleared with ITS OWN handle: core's flush/stop deadline and this
    // launch's recovery wait are two of them, so one clearing both cannot hide the other leaking.
    const armed = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const locks = realLocks();
    const client = await launch('tok', opts({ locks: locks.manager, indexedDB: new IDBFactory() }));
    armed.mockClear();
    expect(await client.stop(60_000)).toBe(true);
    const deadlines = armed.mock.calls
      .map((call, index) => ({ ms: call[1], handle: armed.mock.results[index]?.value }))
      .filter((timer) => timer.ms === 60_000)
      .map((timer) => timer.handle);
    const cleared = clear.mock.calls.map((call) => call[0]);
    armed.mockRestore();
    clear.mockRestore();
    expect(deadlines.length).toBeGreaterThanOrEqual(2);
    for (const handle of deadlines) expect(cleared).toContain(handle);
    await vi.waitFor(() => expect(locks.held.size).toBe(0));
  });

  it('with no deadline, waits for the recovery and then releases the lock', async () => {
    let finish: () => void = () => {};
    vi.mocked(runLaunchRecovery).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const locks = realLocks();
    const client = await launch('tok', opts({ locks: locks.manager, indexedDB: new IDBFactory() }));
    let settled = false;
    const stopping = client.stop().then((drained) => {
      settled = true;
      return drained;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    expect(locks.held.size).toBe(1);
    finish();
    expect(await stopping).toBe(true);
    await vi.waitFor(() => expect(locks.held.size).toBe(0));
  });
});

describe('the marker leg of a dead sibling uploads through a pipeline that stops with the launch', () => {
  it('hands recoverReports a pipeline that refuses everything once the launch is released', async () => {
    const idb = new IDBFactory();
    const chunks = createIdbKeyedStore({
      databaseName: captureDatabaseName('tok'),
      storeName: 'capture',
      indexedDB: idb,
    });
    await chunks.put('deadsib/m/9/0', new Uint8Array([1])); // a dead sibling's trace: its recovery runs
    chunks.close?.();
    const transport = vi.fn(async () => ({
      status: 200,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
    }));
    const locks = realLocks();
    const client = await launch('tok', opts({ locks: locks.manager, indexedDB: idb, transport }));
    await vi.waitFor(() => expect(vi.mocked(recoverReports)).toHaveBeenCalled());
    const pipeline = vi.mocked(recoverReports).mock.calls[0]?.[0].uploadPipeline;
    expect(await client.stop(5_000)).toBe(true);
    await vi.waitFor(() => expect(locks.held.size).toBe(0)); // released
    const before = transport.mock.calls.length;
    const bundle = {
      request: { type: 'crash', summary: 'late' },
      body: new Uint8Array([1]),
      fileName: 'b.zip',
    } as unknown as Parameters<NonNullable<typeof pipeline>['enqueue']>[0];
    // the launch's own pipelines are wrapped, not handed over as they are
    const own = vi
      .mocked(createUploadPipeline)
      .mock.results.map((r) => (r.value as { enqueue: unknown }).enqueue);
    expect(own).not.toContain(pipeline?.enqueue);
    expect(await pipeline?.enqueue(bundle)).toEqual({ ok: false });
    expect(transport.mock.calls.length).toBe(before); // nothing was sent
  });
});

describe('browser stop(timeout) normalises the timeout it waits the recovery for (#603)', () => {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const launchWithHungRecovery = async () => {
    let finish: () => void = () => {};
    vi.mocked(runLaunchRecovery).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const locks = realLocks();
    const client = await launch('tok', opts({ locks: locks.manager, indexedDB: new IDBFactory() }));
    return { client, finish: () => finish() };
  };

  it.each([
    ['NaN', Number.NaN],
    ['a negative value', -5],
    ['-Infinity', Number.NEGATIVE_INFINITY],
  ])('stop(%s) does not wait for a never-settling recovery', async (_n, value) => {
    const { client, finish } = await launchWithHungRecovery();
    const armed = vi.spyOn(globalThis, 'setTimeout');
    const answer = await Promise.race([client.stop(value), sleep(1500).then(() => 'hung')]);
    expect(answer).toBe(true); // the drain itself was fine; the recovery wait gave up at once
    expect(armed.mock.calls.some((call) => !(Number(call[1]) >= 0))).toBe(false); // no NaN / negative delay reached a timer
    armed.mockRestore();
    finish();
  });

  it.each([
    ['Infinity', Number.POSITIVE_INFINITY],
    ['2^31', 2 ** 31],
    ['2^31 - 1', 2 ** 31 - 1],
    ['a huge value', Number.MAX_SAFE_INTEGER],
  ])('stop(%s) waits for the recovery as long as it takes', async (_n, value) => {
    const { client, finish } = await launchWithHungRecovery();
    const armed = vi.spyOn(globalThis, 'setTimeout');
    let settled = false;
    const stopping = client.stop(value).then((drained) => {
      settled = true;
      return drained;
    });
    await sleep(150);
    expect(settled).toBe(false); // an overflowing timer would have answered already
    expect(armed.mock.calls.some((call) => Number(call[1]) >= 2 ** 31 - 1)).toBe(false);
    armed.mockRestore();
    finish();
    expect(await stopping).toBe(true);
  });

  it('a normal value still bounds the wait, and holds it open for the recovery up to that bound', async () => {
    const { client, finish } = await launchWithHungRecovery();
    expect(await client.stop(40)).toBe(true); // a never-settling recovery: given up on at the bound
    finish();
    // A recovery that settles inside the bound is waited for (a 0 ms wait would answer before it).
    let recovered = false;
    vi.mocked(runLaunchRecovery).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            recovered = true;
            resolve();
          }, 40),
        ),
    );
    const locks = realLocks();
    const second = await launch('tok', opts({ locks: locks.manager, indexedDB: new IDBFactory() }));
    expect(await second.stop(60_000)).toBe(true);
    expect(recovered).toBe(true);
  });
});
