import 'fake-indexeddb/auto';
import type { LockManagerLike } from '@bugsee/browser-utils';
import { strFromU8, unzipSync } from '@bugsee/util';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DeviceIdLocalStorage, resetBrowserDeviceIdCache } from './device-id';
import type { BrowserProbe } from './environment';
import type { Bugsee, BugseeLaunchOptions } from './launch';

// A report built before the lazy `import('@bugsee/replay')` resolved (a cold ESM load: the chunk is a network fetch) used to ship
// without `replay.bin` (#356). The browser composition now holds such a report for the chunk, a bounded time.
const hoisted = vi.hoisted(() => {
  const gate: { release: () => void; promise: Promise<void> } = {
    release: () => {},
    promise: Promise.resolve(),
  };
  return {
    registerReplay: vi.fn(),
    gate,
    created: [] as { reportSnapshots?: readonly ((now: number) => unknown)[] }[],
  };
});
const { registerReplay, gate, created } = hoisted;

const DEVICE_ID = 'a1b2c3d4-e5f6-4789-a012-3456789abcde';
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
const freeLocks: LockManagerLike = {
  request(name, options, callback) {
    if (options.ifAvailable) return Promise.resolve(callback({ name }));
    void callback({ name });
    return new Promise<never>(() => {});
  },
};
const deviceIdLocalStorage = (): DeviceIdLocalStorage => {
  const data = new Map([['bugsee.device_id', DEVICE_ID]]);
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
};
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

const clients: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop(0)));
  resetBrowserDeviceIdCache();
  vi.clearAllMocks();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const NOW = 1_000_000;
/** Lets every pending promise job and I/O callback run (timers are the only thing a test fakes). */
const flush = (): Promise<void> =>
  new Promise((resolve) =>
    (globalThis as unknown as { setImmediate(cb: () => void): void }).setImmediate(resolve),
  );

interface Harness {
  client: Bugsee;
  puts: Uint8Array[];
  core: typeof import('@bugsee/core');
}

async function boot(extra: Partial<BugseeLaunchOptions> = {}): Promise<Harness> {
  const puts: Uint8Array[] = [];
  const transport: NonNullable<BugseeLaunchOptions['transport']> = async (url, options) => {
    if (url.endsWith('/v2/sessions'))
      return { status: 200, headers: {}, body: json({ access_token: 'a' }) };
    if (url.endsWith('/v2/issues'))
      return {
        status: 200,
        headers: {},
        body: json({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    if (url === 'https://s3.test/put') puts.push(options?.body as Uint8Array);
    return { status: 200, headers: {}, body: new Uint8Array() };
  };
  // The module cache would hand every test after the first an already-resolved chunk: a fresh one per boot, whose
  // `@bugsee/replay` "arrives" when the test opens the gate.
  vi.resetModules();
  vi.doMock('@bugsee/replay', async () => {
    await gate.promise;
    return { registerReplay };
  });
  vi.doMock('@bugsee/core', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@bugsee/core')>();
    return {
      ...actual,
      createClient: (options: Parameters<typeof actual.createClient>[0]) => {
        created.push(options as (typeof created)[number]);
        return actual.createClient(options);
      },
    };
  });
  const { launch } = await import('./launch');
  const core = await import('@bugsee/core');
  const { CaptureDataEntryBase } = core;
  let launched: Bugsee | undefined;
  // The recorder opens with a snapshot the moment the chunk is wired in (rrweb emits it before record() returns).
  registerReplay.mockImplementation(
    (_c: unknown, files: { replay?: (p: unknown[]) => Uint8Array }) => {
      files.replay = (payloads) => new TextEncoder().encode(`R:${payloads.length}`);
      launched?.captureAggregator.addEntry(new CaptureDataEntryBase('replay', NOW, { type: 2 }));
      return { checkout: vi.fn() };
    },
  );
  const client = await launch('tok', {
    window: { addEventListener: () => {}, removeEventListener: () => {} } as unknown as Window,
    document: {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Document,
    transport,
    systemProbe: probe,
    captureNetwork: false,
    captureViewHierarchy: false,
    captureInteractions: false,
    persist: false,
    clock: { wallNow: () => NOW, monotonicNow: () => NOW },
    indexedDB: new IDBFactory(),
    locks: freeLocks,
    deviceIdEnv: { localStorage: deviceIdLocalStorage(), randomUUID: () => DEVICE_ID },
    ...extra,
  } as BugseeLaunchOptions);
  launched = client;
  clients.push(client);
  return { client, puts, core };
}

const replayOf = (put: Uint8Array | undefined): string | undefined => {
  const file = unzipSync(put as Uint8Array)['replay.bin'];
  return file === undefined ? undefined : strFromU8(file);
};

describe('browser launch — a report built before the lazy replay chunk arrived (#356)', () => {
  it('holds the report for the chunk and carries the recorder opening snapshot', async () => {
    gate.promise = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const { client, puts } = await boot();
    const reported = client.logException(new Error('early'));
    // The chunk has not arrived: nothing may have been built yet (a counted observation, not a wall-clock one).
    await Promise.resolve();
    expect(registerReplay).not.toHaveBeenCalled();
    expect(puts).toHaveLength(0);
    gate.release();
    await reported;
    expect(puts).toHaveLength(1);
    expect(replayOf(puts[0])).toBe('R:1');
  });

  it('adds nothing when the chunk was already in: the window carries the snapshot (no duplicate)', async () => {
    gate.promise = Promise.resolve();
    const { client, puts } = await boot();
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1));
    await client.logException(new Error('late'));
    expect(replayOf(puts[0])).toBe('R:1');
  });

  it('reads back only the replay entries: other captured data is not doubled', async () => {
    gate.promise = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const { client, puts, core } = await boot();
    client.captureAggregator.addEntry(
      new core.CaptureDataEntryBase('events.user', NOW, { name: 'e' }),
    );
    const reported = client.logException(new Error('early'));
    gate.release();
    await reported;
    const files = unzipSync(puts[0] as Uint8Array);
    const events = JSON.parse(strFromU8(files['events.user.json'] as Uint8Array)) as unknown[];
    expect(events).toHaveLength(1);
  });

  it('gives up after the bound and ships the report without a replay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      gate.promise = new Promise<void>(() => {}); // the chunk never arrives
      const real = (await import('@bugsee/core')).createMemoryCaptureStore();
      const snapshot = vi.spyOn(real, 'snapshot');
      const { client, puts } = await boot({ captureStore: real });
      const reported = client.logException(new Error('stuck'));
      await vi.advanceTimersByTimeAsync(3000);
      await reported;
      expect(puts).toHaveLength(1);
      expect(replayOf(puts[0])).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0); // the wait's timer is cleared once it ends
      expect(snapshot).toHaveBeenCalledTimes(1); // the window's own freeze: nothing was read back
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not give up before the bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      gate.promise = new Promise<void>(() => {});
      const { client, puts } = await boot();
      let done = false;
      const reported = client.logException(new Error('stuck')).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(2999);
      await flush();
      expect(done).toBe(false);
      expect(puts).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await reported;
      expect(puts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting when the chunk fails, and reports the failure', async () => {
    gate.promise = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const onError = vi.fn();
    const { client, puts } = await boot({ onError });
    registerReplay.mockImplementation(() => {
      throw new Error('boom');
    });
    const reported = client.logException(new Error('early'));
    gate.release();
    await reported;
    expect(puts).toHaveLength(1);
    expect(replayOf(puts[0])).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
  });

  it('a window frozen before the chunk settled is completed even if the chunk settles right after the freeze', async () => {
    gate.promise = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const { core: c0 } = { core: await import('@bugsee/core') };
    const real = c0.createMemoryCaptureStore();
    const captureStore = {
      ...real,
      snapshot: (o?: { owner?: string }) => {
        const snap = real.snapshot(o);
        gate.release(); // the chunk arrives the instant the window is frozen
        return snap;
      },
    } as unknown as NonNullable<BugseeLaunchOptions['captureStore']>;
    Object.setPrototypeOf(captureStore, real);
    const { client, puts } = await boot({ captureStore, captureViewHierarchy: true });
    await client.logException(new Error('edge'));
    expect(replayOf(puts[0])).toBe('R:1');
  });

  it('releases the wait timer as soon as the chunk arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      gate.promise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      const { client, puts } = await boot();
      const before = vi.getTimerCount();
      const reported = client.logException(new Error('early'));
      await flush();
      expect(vi.getTimerCount()).toBeGreaterThan(before); // the bound is armed while the report waits
      gate.release();
      await vi.advanceTimersByTimeAsync(0);
      await reported;
      expect(replayOf(puts[0])).toBe('R:1');
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the replay source ahead of every awaiting source (it must read the chunk state at the freeze)', async () => {
    gate.promise = new Promise<void>(() => {});
    const { client } = await boot({ captureViewHierarchy: true });
    void client;
    const sources = created.at(-1)?.reportSnapshots ?? [];
    expect(sources.length).toBeGreaterThan(1); // the viewtree source is there too
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // The replay source is the one that waits for the chunk (a viewtree source answers at once).
      expect(sources[0]?.(NOW)).toBeInstanceOf(Promise);
      expect(Array.isArray(sources[1]?.(NOW))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
