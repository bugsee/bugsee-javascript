// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import {
  createCaptureExporter,
  createMemoryCaptureStore,
  type HttpResponse,
  type HttpTransport,
} from '@bugsee/core';
import type { NetworkEvent } from '@bugsee/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetBrowserDeviceIdCache } from './device-id';
import type { BrowserProbe } from './environment';
import { type Bugsee, type BugseeLaunchOptions, launch, RESOURCE_TIMING_DEFAULT } from './launch';

// #831: sub-resource rows (Resource Timing) through the real browser composition root.

const probe: BrowserProbe = {
  userAgent: () => 'Mozilla/5.0 Chrome/119.0.0.0 Safari/537.36',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

const clients: Bugsee[] = [];
const observers: Array<(l: { getEntries(): unknown[] }) => void> = [];
const state = { disconnected: 0 };

function stubObserver(): void {
  class PO {
    static supportedEntryTypes = ['resource'];
    constructor(cb: (l: { getEntries(): unknown[] }) => void) {
      observers.push(cb);
    }
    observe(): void {}
    disconnect(): void {
      state.disconnected += 1;
    }
  }
  vi.stubGlobal('PerformanceObserver', PO);
}
const deliver = (...entries: unknown[]): void => {
  for (const cb of observers) cb({ getEntries: () => entries });
};

const start = async (over: Partial<BugseeLaunchOptions> = {}) => {
  const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
  const client = await launch('tok', {
    window,
    document,
    transport: vi.fn<HttpTransport>(
      async (): Promise<HttpResponse> => ({ status: 200, headers: {}, body: new Uint8Array() }),
    ),
    systemProbe: probe,
    systemMetricsSampler: () => [],
    replay: false,
    captureStore: store,
    deviceIdEnv: {
      localStorage: {
        getItem: () => 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
        setItem() {},
        removeItem() {},
      },
      randomUUID: () => 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
    },
    ...over,
  });
  clients.push(client);
  return { client, store };
};

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  observers.length = 0;
  state.disconnected = 0;
  vi.unstubAllGlobals();
  resetBrowserDeviceIdCache();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const entry = (over: Record<string, unknown> = {}) => ({
  name: 'https://cdn.example.com/hero.png?token=SECRETTOKENVALUE123',
  initiatorType: 'img',
  startTime: performance.now() - 50,
  duration: 40,
  responseEnd: performance.now() - 10,
  responseStatus: 200,
  encodedBodySize: 500,
  ...over,
});

const networkRows = async (store: ReturnType<typeof createMemoryCaptureStore>) =>
  ((await createCaptureExporter(store).drain()).get('network') ?? []).map(
    (r) => r.data as NetworkEvent,
  );

describe('captureResourceTiming (browser)', () => {
  it('the browser default is ON (owner decision 2026-12-26): rows appear with no option, and `false` opts out', async () => {
    expect(RESOURCE_TIMING_DEFAULT).toBe(true);
    stubObserver();
    const on = await start({ captureNetwork: true });
    expect(observers).toHaveLength(1);
    deliver(entry());
    expect((await networkRows(on.store)).filter((r) => r.mechanism === 'resource')).toHaveLength(2);
    await on.client.stop();
    observers.length = 0;
    await start({ captureNetwork: true, captureResourceTiming: false });
    expect(observers).toHaveLength(0);
  });

  it('a heavy page (2,000 resources delivered at once) is bounded by the token bucket: the 100-resource burst, never half a pair', async () => {
    stubObserver();
    const { store } = await start({ captureNetwork: true });
    // a frozen clock: the bucket cannot refill during the delivery, however slow the runner is
    const frozen = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    deliver(
      ...Array.from({ length: 2_000 }, (_, i) =>
        entry({ name: `https://cdn.example.com/img/${i}.png` }),
      ),
    );
    const rows = (await networkRows(store)).filter((r) => r.mechanism === 'resource');
    expect(rows).toHaveLength(200); // burst 100 resources = 200 rows; the per-session cap (5,000 rows) and the maxDataSize share are unit-tested in resource-timing-source.test.ts
    expect(rows.filter((r) => r.type === 'before')).toHaveLength(100);
    frozen.mockRestore();
  });

  it('captureResourceTiming:true writes redacted before+complete rows and never a bridge-only urlKey', async () => {
    stubObserver();
    const { store } = await start({ captureNetwork: true, captureResourceTiming: true });
    expect(observers).toHaveLength(1);
    deliver(entry());
    const rows = (await networkRows(store)).filter((r) => r.mechanism === 'resource');
    expect(rows.map((r) => r.type)).toEqual(['before', 'complete']);
    expect(rows[1]).toMatchObject({ initiator: 'img', status: 200, size: 500 });
    expect(JSON.stringify(rows)).not.toContain('SECRETTOKENVALUE123');
    expect(JSON.stringify(rows)).not.toContain('"finish"'); // bridge-only too
    expect(JSON.stringify(rows)).not.toContain('urlKey'); // the key is bridge-only: a browser bundle never carries it
  });

  describe("an injected `window` (#849): the rows come from ITS Resource Timing surfaces, never the host document's", () => {
    /** A window with its own PerformanceObserver / performance / timers, recording what the SDK asked of each. */
    const otherWindow = (over: Record<string, unknown> = {}) => {
      const seen = {
        observers: [] as Array<(l: { getEntries(): unknown[] }) => void>,
        disconnected: 0,
        timers: [] as number[],
        cleared: 0,
        clockReads: 0,
      };
      class PO {
        static supportedEntryTypes = ['resource'];
        constructor(cb: (l: { getEntries(): unknown[] }) => void) {
          seen.observers.push(cb);
        }
        observe(): void {}
        disconnect(): void {
          seen.disconnected += 1;
        }
      }
      const win = {
        addEventListener() {},
        removeEventListener() {},
        navigator: window.navigator,
        PerformanceObserver: PO,
        performance: {
          timeOrigin: 1_000,
          now: () => {
            seen.clockReads += 1;
            return 5_000;
          },
        },
        setTimeout: (cb: () => void, ms: number) => {
          seen.timers.push(ms);
          return globalThis.setTimeout(cb, ms);
        },
        clearTimeout: (h: ReturnType<typeof setTimeout>) => {
          seen.cleared += 1;
          globalThis.clearTimeout(h);
        },
        ...over,
      };
      return { win: win as unknown as Window, seen };
    };
    const deliverTo = (
      seen: { observers: Array<(l: { getEntries(): unknown[] }) => void> },
      ...e: unknown[]
    ) => {
      for (const cb of seen.observers) cb({ getEntries: () => e });
    };

    it("observes the injected window's PerformanceObserver and writes rows from it; the host observer is never constructed", async () => {
      stubObserver(); // the HOST has one too
      const { win, seen } = otherWindow();
      const { store } = await start({ window: win, captureNetwork: true });
      expect(seen.observers).toHaveLength(1);
      expect(observers).toHaveLength(0);
      deliverTo(
        seen,
        entry({ name: 'https://cdn.example.com/other.png', startTime: 4_950, responseEnd: 4_990 }),
      );
      const rows = (await networkRows(store)).filter((r) => r.mechanism === 'resource');
      expect(rows.map((r) => r.type)).toEqual(['before', 'complete']);
      expect(rows[0]?.url).toBe('https://cdn.example.com/other.png');
    });

    it("reads the injected window's clock, not the host performance", async () => {
      stubObserver();
      const { win, seen } = otherWindow();
      const { store } = await start({ window: win, captureNetwork: true });
      seen.clockReads = 0;
      deliverTo(
        seen,
        entry({ name: 'https://cdn.example.com/clock.png', startTime: 4_950, responseEnd: 4_990 }),
      );
      expect(seen.clockReads).toBeGreaterThan(0);
      expect((await networkRows(store)).filter((r) => r.mechanism === 'resource')).toHaveLength(2);
    });

    it("holds an unknown-status entry on the injected window's timers", async () => {
      stubObserver();
      const { win, seen } = otherWindow();
      await start({ window: win, captureNetwork: true });
      deliverTo(
        seen,
        entry({
          name: 'https://cdn.example.com/cross.png',
          startTime: 4_950,
          responseEnd: 4_990,
          responseStatus: 0,
        }),
      );
      expect(seen.timers).toContain(100);
    });

    it("a window without timers of its own falls back to the host's: the hold releases the row, and stop() clears a pending hold's handle on the host", async () => {
      stubObserver();
      // A clock the test moves: the source arms what is LEFT of a hold from a second read, so one that runs on its own can
      // arm 99 ms instead of 100 and the timer below is not found (#947).
      let now = 5_000;
      const { win, seen } = otherWindow({
        setTimeout: undefined,
        clearTimeout: undefined,
        performance: { timeOrigin: 1_000, now: () => now },
      });
      const hostSet = vi.spyOn(globalThis, 'setTimeout');
      const hostClear = vi.spyOn(globalThis, 'clearTimeout');
      const { client, store } = await start({ window: win, captureNetwork: true });
      const holdTimers = () =>
        hostSet.mock.calls
          .map((c, i) => ({ ms: c[1], handle: hostSet.mock.results[i]?.value }))
          .filter((t) => t.ms === 100);
      deliverTo(
        seen,
        entry({
          name: 'https://cdn.example.com/a.png',
          startTime: 4_950,
          responseEnd: 4_990,
          responseStatus: 0,
        }),
      );
      expect(holdTimers()).toHaveLength(1); // the hold ran on the HOST timer
      now += 100; // the hold is over by the time its timer fires
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await networkRows(store)).filter((r) => r.mechanism === 'resource')).toHaveLength(2);
      deliverTo(
        seen,
        entry({
          name: 'https://cdn.example.com/b.png',
          startTime: 4_950,
          responseEnd: 4_990,
          responseStatus: 0,
        }),
      );
      const pending = holdTimers().at(-1)?.handle;
      expect(pending).toBeDefined();
      await client.stop();
      expect(hostClear).toHaveBeenCalledWith(pending); // the pending hold's own handle was cleared on the host
      expect((await networkRows(store)).filter((r) => r.mechanism === 'resource')).toHaveLength(4); // and its row was flushed
      hostSet.mockRestore();
      hostClear.mockRestore();
    });

    it("clears a pending hold on the injected window's clearTimeout", async () => {
      const { win, seen } = otherWindow();
      const { client } = await start({ window: win, captureNetwork: true });
      deliverTo(
        seen,
        entry({
          name: 'https://cdn.example.com/c.png',
          startTime: 4_950,
          responseEnd: 4_990,
          responseStatus: 0,
        }),
      );
      await client.stop();
      expect(seen.cleared).toBeGreaterThan(0);
    });

    it('keeps the launch budgets: maxRecordingTime bounds how old an entry may be, on the injected window too', async () => {
      const { win, seen } = otherWindow();
      const { store } = await start({ window: win, captureNetwork: true, maxRecordingTime: 10 });
      deliverTo(
        seen,
        entry({ name: 'https://cdn.example.com/old.png', startTime: 4_000, responseEnd: 4_040 }),
      ); // ended 960 ms before the window's now (5 000): inside
      deliverTo(
        seen,
        entry({
          name: 'https://cdn.example.com/ancient.png',
          startTime: -40_000,
          responseEnd: -39_960,
        }),
      ); // ended 44 s ago: outside the 10 s window
      const urls = (await networkRows(store))
        .filter((r) => r.mechanism === 'resource')
        .map((r) => r.url);
      expect(urls).toEqual(['https://cdn.example.com/old.png', 'https://cdn.example.com/old.png']);
    });

    it('a throwing supportedEntryTypes getter costs only the sub-resource rows: launch succeeds, reported once', async () => {
      const errors: unknown[] = [];
      const { win, seen } = otherWindow();
      Object.defineProperty(
        (win as unknown as { PerformanceObserver: object }).PerformanceObserver,
        'supportedEntryTypes',
        {
          get() {
            throw new Error('hostile-set');
          },
        },
      );
      const { client } = await start({
        window: win,
        captureNetwork: true,
        onError: (e: unknown) => errors.push(e),
      });
      expect(seen.observers).toHaveLength(0);
      expect(errors.filter((e) => /hostile-set/.test(String((e as Error).message)))).toHaveLength(
        1,
      );
      await client.stop();
    });

    it('a throwing performance.timeOrigin getter is reported once and the source still exists (stored rows never need the origin)', async () => {
      const errors: unknown[] = [];
      const { win, seen } = otherWindow({
        performance: {
          now: () => 5_000,
          get timeOrigin(): number {
            throw new Error('hostile-to');
          },
        },
      });
      const { client } = await start({
        window: win,
        captureNetwork: true,
        onError: (e: unknown) => errors.push(e),
      });
      expect(seen.observers).toHaveLength(1);
      expect(errors.filter((e) => /hostile-to/.test(String((e as Error).message)))).toHaveLength(1);
      await client.stop();
    });

    it('a performance.now() that throws when CALLED never fails the launch and is reported once', async () => {
      const errors: unknown[] = [];
      const { win, seen } = otherWindow({
        performance: {
          timeOrigin: 1_000,
          now: () => {
            throw new Error('hostile-now');
          },
        },
      });
      const { client } = await start({
        window: win,
        captureNetwork: true,
        onError: (e: unknown) => errors.push(e),
      });
      expect(seen.observers).toHaveLength(1);
      deliverTo(
        seen,
        entry({ name: 'https://cdn.example.com/n.png', startTime: 1, responseEnd: 2 }),
      );
      deliverTo(
        seen,
        entry({ name: 'https://cdn.example.com/m.png', startTime: 1, responseEnd: 2 }),
      );
      expect(errors.filter((e) => /hostile-now/.test(String((e as Error).message)))).toHaveLength(
        1,
      );
      await client.stop();
    });

    it.each([
      ['a number', () => 42],
      ['a plain object', () => ({})],
      ['an array that does not list resource', () => ['navigation']],
      [
        'a Proxy whose includes throws',
        () =>
          new Proxy([], {
            get(_t, key) {
              if (key === 'includes') throw new Error('hostile-includes');
              return undefined;
            },
          }),
      ],
    ])('a supportedEntryTypes that is %s means "unsupported": no rows, no failed launch', async (_name, make) => {
      const { win, seen } = otherWindow();
      Object.defineProperty(
        (win as unknown as { PerformanceObserver: object }).PerformanceObserver,
        'supportedEntryTypes',
        {
          get: make,
        },
      );
      const { client } = await start({ window: win, captureNetwork: true });
      expect(seen.observers).toHaveLength(0);
      await client.stop();
    });

    it('a window with a null PerformanceObserver is simply unsupported: nothing is reported', async () => {
      const errors: unknown[] = [];
      const { win, seen } = otherWindow({ PerformanceObserver: null });
      const { client } = await start({
        window: win,
        captureNetwork: true,
        onError: (e: unknown) => errors.push(e),
      });
      expect(seen.observers).toHaveLength(0);
      expect(
        errors.filter((e) =>
          /PerformanceObserver|supportedEntryTypes|null/.test(String((e as Error).message)),
        ),
      ).toEqual([]);
      await client.stop();
    });

    it('reads supportedEntryTypes once: a getter that works once and throws afterwards cannot fail the launch', async () => {
      const errors: unknown[] = [];
      const { win, seen } = otherWindow();
      let reads = 0;
      Object.defineProperty(
        (win as unknown as { PerformanceObserver: object }).PerformanceObserver,
        'supportedEntryTypes',
        {
          get() {
            reads += 1;
            if (reads > 1) throw new Error('hostile-later');
            return ['resource'];
          },
        },
      );
      const { client } = await start({
        window: win,
        captureNetwork: true,
        onError: (e: unknown) => errors.push(e),
      });
      expect(reads).toBe(1);
      expect(seen.observers).toHaveLength(1); // still observing
      expect(errors.filter((e) => /hostile-later/.test(String((e as Error).message)))).toHaveLength(
        0,
      );
      await client.stop();
    });

    it("with network capture off, an injected window never touches the host's Resource Timing globals", async () => {
      let hostReads = 0;
      class HostPO {
        static get supportedEntryTypes(): string[] {
          hostReads += 1;
          return ['resource'];
        }
        observe(): void {}
        disconnect(): void {}
      }
      vi.stubGlobal('PerformanceObserver', HostPO);
      const { win } = otherWindow();
      const { client } = await start({ window: win, captureNetwork: false });
      await client.stop();
      expect(hostReads).toBe(0);
    });

    it('a throwing setTimeout getter is reported once, however many holds follow, and the host timer is used', async () => {
      const errors: unknown[] = [];
      const t0 = Date.now();
      const { win, seen } = otherWindow({
        performance: { now: () => 5_000 + (Date.now() - t0) },
      });
      Object.defineProperty(win, 'setTimeout', {
        get() {
          throw new Error('hostile-timer');
        },
      });
      const { store } = await start({
        window: win,
        captureNetwork: true,
        onError: (e: unknown) => errors.push(e),
      });
      for (const n of ['a', 'b', 'c']) {
        deliverTo(
          seen,
          entry({
            name: `https://cdn.example.com/${n}.png`,
            startTime: 4_950,
            responseEnd: 4_990,
            responseStatus: 0,
          }),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await networkRows(store)).filter((r) => r.mechanism === 'resource')).toHaveLength(6);
      expect(errors.filter((e) => /hostile-timer/.test(String((e as Error).message)))).toHaveLength(
        1,
      );
    });

    it('the timing env adds no report of a throwing window.performance getter: the count equals the feature-off count', async () => {
      const count = async (captureResourceTiming: boolean): Promise<number> => {
        const errors: unknown[] = [];
        const { win } = otherWindow();
        Object.defineProperty(win, 'performance', {
          get() {
            throw new Error('hostile-perf');
          },
        });
        const { client } = await start({
          window: win,
          captureNetwork: true,
          captureResourceTiming,
          onError: (e: unknown) => errors.push(e),
        });
        await client.stop();
        return errors.filter((e) => /hostile-perf/.test(String((e as Error).message))).length;
      };
      const off = await count(false);
      expect(off).toBeGreaterThan(0);
      expect(await count(true)).toBe(off);
    });

    it("does not read the window's Resource Timing surfaces when the feature is off, or when network capture is off", async () => {
      for (const over of [{ captureResourceTiming: false }, { captureNetwork: false }]) {
        let reads = 0;
        const { win } = otherWindow();
        Object.defineProperty(win, 'PerformanceObserver', {
          get() {
            reads += 1;
            return undefined;
          },
        });
        const { client } = await start({ window: win, captureNetwork: true, ...over });
        await client.stop();
        expect(reads).toBe(0);
      }
    });

    it("a window with no PerformanceObserver gets no sub-resource rows, and never borrows the host's", async () => {
      stubObserver();
      const { win } = otherWindow({ PerformanceObserver: undefined });
      await start({ window: win, captureNetwork: true });
      expect(observers).toHaveLength(0);
    });

    it('a window whose performance has no clock gets no sub-resource rows', async () => {
      stubObserver();
      const { win, seen } = otherWindow({ performance: {} });
      await start({ window: win, captureNetwork: true });
      expect(seen.observers).toHaveLength(0);
      expect(observers).toHaveLength(0);
    });

    it('a window whose surfaces throw on read costs only the sub-resource rows: the launch succeeds and the error is reported', async () => {
      stubObserver();
      const errors: unknown[] = [];
      const { win } = otherWindow();
      Object.defineProperty(win, 'PerformanceObserver', {
        get() {
          throw new Error('torn-down frame');
        },
      });
      await start({ window: win, captureNetwork: true, onError: (e: unknown) => errors.push(e) });
      expect(observers).toHaveLength(0);
      expect(errors.some((e) => /torn-down frame/.test(String((e as Error).message)))).toBe(true);
    });

    it("stop() disconnects the injected window's observer", async () => {
      const { win, seen } = otherWindow();
      const { client } = await start({ window: win, captureNetwork: true });
      await client.stop();
      expect(seen.disconnected).toBe(1);
    });
  });

  it('captureNetwork:false observes nothing even with captureResourceTiming:true', async () => {
    stubObserver();
    await start({ captureNetwork: false, captureResourceTiming: true });
    expect(observers).toHaveLength(0);
  });

  it('a non-boolean value fails closed and is reported once', async () => {
    stubObserver();
    const errors: Error[] = [];
    await start({
      captureNetwork: true,
      captureResourceTiming: 'yes' as never,
      onError: (e: unknown) => errors.push(e as Error),
    });
    expect(observers).toHaveLength(0);
    expect(
      errors.filter((e) => /captureResourceTiming must be a boolean/.test(e.message)),
    ).toHaveLength(1);
  });

  it('a load the failed-resource source reports is not written a second time as a resource row', async () => {
    stubObserver();
    const { store } = await start({ captureNetwork: true, captureResourceTiming: true });
    const img = document.createElement('img');
    img.setAttribute('src', 'https://cdn.example.com/broken.png');
    document.body.append(img);
    img.dispatchEvent(new Event('error')); // the element error the resource-error source (#492) listens for
    deliver(
      entry({
        name: 'https://cdn.example.com/broken.png',
        responseStatus: 404,
        encodedBodySize: 0,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 150)); // the 100 ms hold
    const rows = await networkRows(store);
    expect(rows.some((r) => r.mechanism === 'resource')).toBe(false);
    expect(rows.some((r) => r.customError === 'img load failed')).toBe(true);
  });
  it('pagehide writes the entries still held for the failed-load check, at once (not after the 100 ms hold)', async () => {
    stubObserver();
    const { store } = await start({ captureNetwork: true, captureResourceTiming: true });
    deliver(entry({ name: 'https://cdn.example.com/cross.png', responseStatus: 0 })); // hidden status: held
    expect((await networkRows(store)).filter((r) => r.mechanism === 'resource')).toEqual([]);
    window.dispatchEvent(new Event('pagehide'));
    const rows = (await networkRows(store)).filter((r) => r.mechanism === 'resource');
    expect(rows.map((r) => r.type)).toEqual(['before', 'complete']);
  });

  it('stop() writes the held entries before the pipeline stops', async () => {
    stubObserver();
    const { client, store } = await start({ captureNetwork: true, captureResourceTiming: true });
    deliver(entry({ name: 'https://cdn.example.com/cross.png', responseStatus: 0 }));
    await client.stop();
    const rows = (await networkRows(store)).filter((r) => r.mechanism === 'resource');
    expect(rows.map((r) => r.type)).toEqual(['before', 'complete']);
  });
});
