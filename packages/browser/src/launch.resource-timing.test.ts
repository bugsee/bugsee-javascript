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
