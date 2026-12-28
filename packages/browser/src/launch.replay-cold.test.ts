import 'fake-indexeddb/auto';
import type { LockManagerLike } from '@bugsee/browser-utils';
import {
  ArrayIsArray,
  gunzipSync,
  JSONParse,
  JSONStringify,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectSetPrototypeOf,
  strFromU8,
  unzipSync,
} from '@bugsee/util';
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
    builtClients: [] as { logException(error: Error): Promise<unknown> }[],
  };
});
const { registerReplay, gate, created, builtClients } = hoisted;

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
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSONStringify(value));

const clients: Bugsee[] = [];
afterEach(async () => {
  delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
  await Promise.all(clients.splice(0).map((c) => c.stop(0)));
  resetBrowserDeviceIdCache();
  vi.clearAllMocks();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const NOW = 1_000_000;
/**
 * The failure ceiling of the wall-clock waits below. It MUST stay under the package's `testTimeout` (30 s, vitest.config.ts), with room for
 * the boot before it: otherwise vitest's own timeout fires first and a regression reads as a generic timeout instead of the message here.
 * It is only ever a ceiling: a wait whose condition holds is never delayed by it.
 */
const WAIT_CEILING_MS = 20_000;
/** The real timers, captured at load: a test that fakes setTimeout still needs a real failure ceiling. */
const realTimers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
/** Lets every pending promise job and I/O callback run (timers are the only thing a test fakes). */
const flush = (): Promise<void> =>
  new Promise((resolve) =>
    (globalThis as unknown as { setImmediate(cb: () => void): void }).setImmediate(resolve),
  );

/**
 * Polls a condition between macrotask hops until it holds. A hop COUNT is no bound (how many hops a chain needs depends on how loaded the
 * runner is), so the ceiling is wall-clock time, and only ever the failure ceiling: a condition that holds is never delayed by it.
 */
const waitUntil = async (
  condition: () => boolean,
  what: string,
  ceilingMs = WAIT_CEILING_MS,
): Promise<void> => {
  const deadline = Date.now() + ceilingMs; // Date is never faked here (tests fake setTimeout/clearTimeout only)
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await flush();
  }
};

interface Harness {
  client: Bugsee;
  puts: Uint8Array[];
  core: typeof import('@bugsee/core');
}

async function boot(extra: Partial<BugseeLaunchOptions> = {}): Promise<Harness> {
  // The environment tracker reads the zone id when idle (#942): run at once, so these tests count only the replay wait's timers.
  Object.assign(globalThis, { requestIdleCallback: (task: () => void) => void task() });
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
        const built = actual.createClient(options);
        builtClients.push(built);
        return built;
      },
    };
  });
  const { launch } = await import('./launch');
  const core = await import('@bugsee/core');
  const { CaptureDataEntryBase } = core;
  let launched: Bugsee | undefined;
  // The recorder opens with a snapshot the moment the chunk is wired in (an unsliced snapshot: before record() returns), and
  // says so through `onOpening`.
  registerReplay.mockImplementation(
    (
      _c: unknown,
      files: { replay?: (p: unknown[]) => Uint8Array },
      opts?: { onOpening?: (base: number | undefined) => void },
    ) => {
      files.replay = (payloads) => new TextEncoder().encode(`R:${payloads.length}`);
      launched?.captureAggregator.addEntry(new CaptureDataEntryBase('replay', NOW, { type: 2 }));
      opts?.onOpening?.(NOW);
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
    const events = JSONParse(strFromU8(files['events.user.json'] as Uint8Array)) as unknown[];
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
    ObjectSetPrototypeOf(captureStore, real);
    const { client, puts } = await boot({ captureStore, captureViewHierarchy: true });
    await client.logException(new Error('edge'));
    expect(replayOf(puts[0])).toBe('R:1');
  });

  it('with profiling on, a window frozen before the chunk settled is still completed', async () => {
    gate.promise = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    class SlowProfiler {
      stop = () =>
        new Promise((r) =>
          setTimeout(
            () =>
              r({
                resources: [],
                frames: [{ name: 'f' }],
                stacks: [{ frameId: 0 }],
                samples: [{ timestamp: performance.now(), stackId: 0 }],
              }),
            5,
          ),
        );
    }
    vi.stubGlobal('Profiler', SlowProfiler);
    try {
      const { core: c0 } = { core: await import('@bugsee/core') };
      const real = c0.createMemoryCaptureStore();
      const captureStore = {
        ...real,
        snapshot: (o?: { owner?: string }) => {
          const snap = real.snapshot(o);
          gate.release();
          return snap;
        },
      } as unknown as NonNullable<BugseeLaunchOptions['captureStore']>;
      ObjectSetPrototypeOf(captureStore, real);
      const { client, puts } = await boot({
        captureStore,
        captureViewHierarchy: true,
        profiling: true,
      } as never);
      await client.logException(new Error('edge'));
      expect(unzipSync(puts[0] as Uint8Array)['profile.json']).toBeDefined();
      expect(replayOf(puts[0])).toBe('R:1');
    } finally {
      vi.unstubAllGlobals();
    }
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
      const waiting = sources[0]?.(NOW);
      expect(waiting).toBeInstanceOf(Promise);
      expect(ArrayIsArray(sources[1]?.(NOW))).toBe(true);
      await vi.advanceTimersByTimeAsync(3000); // the bound ends the wait: nothing is left pending
      expect(await waiting).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  const pendingGate = (): void => {
    gate.promise = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
  };
  const hideWindow = () => {
    const handlers = new Map<string, () => void>();
    const win = {
      addEventListener: (type: string, cb: () => void) => void handlers.set(type, cb),
      removeEventListener: () => {},
    } as unknown as Window;
    return { win, fire: (type: string) => handlers.get(type)?.() };
  };

  it('a page hide ends the wait: the report is assembled and enqueued with the chunk still pending', async () => {
    pendingGate();
    const { win, fire } = hideWindow();
    const { client, puts } = await boot({ window: win });
    void client.logException(new Error('early'));
    await flush();
    expect(puts).toHaveLength(0); // held for the chunk
    fire('pagehide');
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    expect(replayOf(puts[0])).toBeUndefined();
    expect(registerReplay).not.toHaveBeenCalled(); // the chunk never arrived
  });

  it('flush() ends the wait', async () => {
    pendingGate();
    const { client, puts } = await boot();
    const reported = client.logException(new Error('early'));
    await flush();
    expect(puts).toHaveLength(0);
    expect(await client.flush()).toBe(true);
    await reported;
    expect(puts).toHaveLength(1);
    expect(replayOf(puts[0])).toBeUndefined();
  });

  it('stop() ends the wait', async () => {
    // The bound is faked and never advanced: only stop() itself can end the wait.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      pendingGate();
      const { client, puts } = await boot();
      const reported = client.logException(new Error('early'));
      await flush();
      expect(puts).toHaveLength(0);
      await client.stop();
      await reported;
      expect(puts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a departure latches: a report logged after a flush in the cold window ships at once, without waiting', () =>
    withFrozenBound(async () => {
      const { client, puts } = await boot();
      const first = client.logException(new Error('one'));
      await flush();
      await client.flush();
      await first;
      const before = vi.getTimerCount();
      await client.logException(new Error('two')); // the bound is never advanced: it must not wait
      expect(puts).toHaveLength(2);
      expect(replayOf(puts[1])).toBeUndefined();
      expect(vi.getTimerCount()).toBe(before);
    }));

  it('after the chunk settled a report carries the replay again, whatever departed before', async () => {
    pendingGate();
    const { client, puts } = await boot();
    const first = client.logException(new Error('one'));
    await flush();
    await client.flush();
    await first;
    gate.release();
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1));
    await client.logException(new Error('two'));
    expect(replayOf(puts[1])).toBe('R:1');
  });

  it('a bounded flush that answers before a slow upload ends: the report queued behind it still arms no new wait', () =>
    withFrozenBound(async () => {
      // A's upload is HELD at its PUT. The test waits for that PUT to arrive rather than assuming it did within the macrotask hops a
      // timer advance happens to yield: releasing a hold not yet taken was a no-op, so A's PUT then hung forever (a CI timeout, #371).
      let reachFirstPut!: () => void;
      const firstPutReached = new Promise<void>((resolve) => {
        reachFirstPut = resolve;
      });
      let holdFirstPut!: () => void;
      const firstPutHeld = new Promise<void>((resolve) => {
        holdFirstPut = resolve;
      });
      let firstPut = true;
      const uploaded: unknown[] = [];
      const inner: NonNullable<BugseeLaunchOptions['transport']> = async (url, options) => {
        if (url === 'https://s3.test/put') {
          uploaded.push(options?.body);
          if (firstPut) {
            firstPut = false;
            reachFirstPut();
            await firstPutHeld;
          }
        }
        if (url.endsWith('/v2/sessions'))
          return { status: 200, headers: {}, body: json({ access_token: 'a' }) };
        if (url.endsWith('/v2/issues'))
          return {
            status: 200,
            headers: {},
            body: json({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
          };
        return { status: 200, headers: {}, body: new Uint8Array() };
      };
      const { client } = await boot({ transport: inner });
      // A replay wait armed after the flush can only end at a bound this test never advances: it is reported, not waited out.
      const fakeSetTimeout = globalThis.setTimeout;
      let rearmed!: () => void;
      const waitRearmed = new Promise<'rearmed'>((resolve) => {
        rearmed = () => resolve('rearmed');
      });
      let replayWaits = 0;
      const waits = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        handler: () => void,
        ms?: number,
      ) => {
        if (ms === 3000 && ++replayWaits > 1) rearmed();
        return fakeSetTimeout(handler, ms);
      }) as typeof setTimeout);
      const a = client.logException(new Error('a'));
      const b = client.logException(new Error('b'));
      await flush();
      const armed = () => waits.mock.calls.filter((c) => c[1] === 3000).length;
      expect(armed()).toBe(1); // A's wait
      const flushed = client.flush(50);
      await vi.advanceTimersByTimeAsync(50);
      expect(await flushed).toBe(false); // answered at its timeout; A's upload is still going
      await firstPutReached;
      expect(uploaded).toHaveLength(1); // A's upload is in flight and B is not assembled yet
      holdFirstPut(); // A's upload ends; only now does the pipeline assemble B
      const settled = await Promise.race([Promise.all([a, b]).then(() => 'settled'), waitRearmed]);
      expect(settled).toBe('settled'); // B armed no fresh wait
      expect(armed()).toBe(1);
      expect(uploaded).toHaveLength(2);
    }));

  it('reports queued during one wait share ONE deadline, and a hung chunk is not waited for again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      gate.promise = new Promise<void>(() => {});
      const { client, puts } = await boot();
      const before = vi.getTimerCount();
      const burst = Promise.all([1, 2, 3, 4].map((n) => client.logException(new Error(`b${n}`))));
      await flush();
      expect(vi.getTimerCount()).toBe(before + 1); // one timer for the whole burst
      await vi.advanceTimersByTimeAsync(3000); // ONE bound
      await burst;
      expect(puts).toHaveLength(4);
      // The deadline is spent: a later report goes straight out, with no timer to advance.
      await client.logException(new Error('after'));
      expect(puts).toHaveLength(5);
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles the wait the moment the recorder is wired: a window frozen right after reads nothing back', async () => {
    pendingGate();
    const { client, core } = await boot();
    const sources = created.at(-1)?.reportSnapshots ?? [];
    let probe: unknown;
    registerReplay.mockImplementation(
      (
        _c: unknown,
        files: { replay?: (p: unknown[]) => Uint8Array },
        opts?: { onOpening?: (base: number | undefined) => void },
      ) => {
        files.replay = (payloads) => new TextEncoder().encode(`R:${payloads.length}`);
        client.captureAggregator.addEntry(
          new core.CaptureDataEntryBase('replay', NOW, { type: 2 }),
        );
        opts?.onOpening?.(NOW);
        // The first job after this handler's synchronous part: a freeze here already holds the snapshot.
        queueMicrotask(() => {
          probe = sources[0]?.(NOW);
        });
        return { checkout: vi.fn() };
      },
    );
    gate.release();
    await vi.waitFor(() => expect(probe).toBeDefined());
    expect(await probe).toEqual([]);
  });

  it('a sliced opening snapshot: a held report waits for it, past registration, and carries it', async () => {
    pendingGate();
    const { client, puts, core } = await boot();
    let open: (() => void) | undefined;
    registerReplay.mockImplementation(
      (
        _c: unknown,
        files: { replay?: (p: unknown[]) => Uint8Array },
        opts?: { onOpening?: (base: number | undefined) => void },
      ) => {
        files.replay = (payloads) => new TextEncoder().encode(`R:${payloads.length}`);
        // The snapshot is still being serialized in slices when registerReplay returns.
        open = () => {
          client.captureAggregator.addEntry(
            new core.CaptureDataEntryBase('replay', NOW, { type: 2 }),
          );
          opts?.onOpening?.(NOW);
        };
        return { checkout: vi.fn() };
      },
    );
    let done = false;
    const reported = client.logException(new Error('early')).then(() => {
      done = true;
    });
    gate.release();
    await vi.waitFor(() => expect(open).toBeDefined());
    for (let i = 0; i < 5; i++) await flush();
    expect(done, 'released before the opening snapshot was stored').toBe(false);
    open?.();
    await reported;
    expect(puts).toHaveLength(1);
    expect(replayOf(puts[0])).toBe('R:1');
  });

  describe('a slow chunk and a slow sliced snapshot do not share one bound', () => {
    const slicedRecorder = (client: Bugsee, core: typeof import('@bugsee/core')) => {
      const state: { open?: () => void } = {};
      registerReplay.mockImplementation(
        (
          _c: unknown,
          files: { replay?: (p: unknown[]) => Uint8Array },
          opts?: { onOpening?: (base: number | undefined) => void },
        ) => {
          files.replay = (payloads) => new TextEncoder().encode(`R:${payloads.length}`);
          state.open = () => {
            client.captureAggregator.addEntry(
              new core.CaptureDataEntryBase('replay', NOW, { type: 2 }),
            );
            opts?.onOpening?.(NOW);
          };
          return { checkout: vi.fn() };
        },
      );
      return state;
    };

    it('the wait is re-armed when the recorder is created, and the report carries the snapshot', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        pendingGate();
        const { client, puts, core } = await boot();
        const state = slicedRecorder(client, core);
        let done = false;
        const reported = client.logException(new Error('early')).then(() => {
          done = true;
        });
        await vi.advanceTimersByTimeAsync(2500); // the chunk takes 2.5 s
        gate.release();
        // not vi.waitFor: under fake timers it advances them while it polls
        for (let i = 0; i < 50 && state.open === undefined; i++)
          await vi.advanceTimersByTimeAsync(0);
        expect(state.open).toBeDefined();
        await vi.advanceTimersByTimeAsync(2000); // the sliced snapshot takes 2 s more: 4.5 s in all
        await flush();
        expect(done, 'gave up on the old bound').toBe(false);
        state.open?.();
        await reported;
        expect(puts).toHaveLength(1);
        expect(replayOf(puts[0])).toBe('R:1');
      } finally {
        vi.useRealTimers();
      }
    });

    it('a snapshot that never comes still ends the wait, on the snapshot bound', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        pendingGate();
        const { client, puts, core } = await boot();
        const state = slicedRecorder(client, core);
        let done = false;
        const reported = client.logException(new Error('early')).then(() => {
          done = true;
        });
        await vi.advanceTimersByTimeAsync(1000);
        gate.release();
        // not vi.waitFor: under fake timers it advances them while it polls
        for (let i = 0; i < 50 && state.open === undefined; i++)
          await vi.advanceTimersByTimeAsync(0);
        expect(state.open).toBeDefined();
        await vi.advanceTimersByTimeAsync(2999);
        await flush();
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await reported;
        expect(puts).toHaveLength(1);
        expect(replayOf(puts[0])).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('a restart (a byte-cap reset) holds a report until its new base lands', () => {
    const restartable = (client: Bugsee, core: typeof import('@bugsee/core')) => {
      const state: {
        land?: (kept?: boolean) => void;
        rebase?: () => void;
        checkouts: number;
      } = { checkouts: 0 };
      registerReplay.mockImplementation(
        (
          _c: unknown,
          files: { replay?: (p: unknown[]) => Uint8Array },
          opts?: { onOpening?: (base: number | undefined) => void; onRebase?: () => void },
        ) => {
          files.replay = (payloads) =>
            new TextEncoder().encode(
              `R:${payloads.map((p) => (p as { type: number; n?: number }).n ?? (p as { type: number }).type).join(',')}`,
            );
          const add = (data: object, at = NOW): void =>
            client.captureAggregator.addEntry(new core.CaptureDataEntryBase('replay', at, data));
          add({ type: 4, n: 40 });
          add({ type: 2, n: 20 });
          opts?.onOpening?.(NOW);
          add({ type: 3, n: 30 }); // a mutation after the opening base
          // A restart, as the provider does it: onRebase now; its sliced Meta + FullSnapshot land in a later task (`land`),
          // then what the page did meanwhile. `kept: false` = the store refused the FullSnapshot (onOpening still names it).
          state.rebase = () => {
            opts?.onRebase?.();
            state.land = (kept = true) => {
              add({ type: 4, n: 41 }, NOW + 10);
              if (kept) add({ type: 2, n: 21 }, NOW + 10);
              opts?.onOpening?.(NOW + 10);
              add({ type: 3, n: 31 }, NOW + 11);
            };
          };
          return {
            checkout: () => {
              state.checkouts += 1;
              state.rebase?.();
            },
          };
        },
      );
      return state;
    };

    it('waits for the new base and reads back only from it (the window already has what came before)', async () => {
      let restart: (() => void) | undefined;
      gate.promise = Promise.resolve();
      const { client, puts, core } = await boot({
        onReplayRestart: (fn: () => void) => {
          restart = fn;
        },
      } as Partial<BugseeLaunchOptions>);
      const state = restartable(client, core);
      await waitUntil(() => registerReplay.mock.calls.length > 0, 'the replay chunk to register');
      expect(registerReplay).toHaveBeenCalledTimes(1);
      restart?.();
      expect(state.checkouts).toBe(1);
      let done = false;
      const reported = client.logException(new Error('during the restart')).then(() => {
        done = true;
      });
      for (let i = 0; i < 5; i++) await flush();
      expect(done, 'shipped without the new base').toBe(false);
      state.land?.();
      await reported;
      expect(puts).toHaveLength(1);
      // The window (opening base + mutation), then the read-back from the new base on: nothing twice.
      expect(replayOf(puts[0])).toBe('R:40,20,30,41,21,31');
    });

    it('a restart that settles without a new base (a blackout, a dropped snapshot) reads nothing back: no duplicate', async () => {
      let restart: (() => void) | undefined;
      gate.promise = Promise.resolve();
      let settle: ((base: number | undefined) => void) | undefined;
      const { client, puts, core } = await boot({
        onReplayRestart: (fn: () => void) => {
          restart = fn;
        },
      } as Partial<BugseeLaunchOptions>);
      const state = restartable(client, core);
      registerReplay.mockImplementation(
        (
          _c: unknown,
          files: { replay?: (p: unknown[]) => Uint8Array },
          opts?: { onOpening?: (base: number | undefined) => void; onRebase?: () => void },
        ) => {
          files.replay = (payloads) =>
            new TextEncoder().encode(
              `R:${payloads.map((p) => (p as { n?: number }).n ?? (p as { type: number }).type).join(',')}`,
            );
          const add = (data: object): void =>
            client.captureAggregator.addEntry(new core.CaptureDataEntryBase('replay', NOW, data));
          add({ type: 4, n: 40 });
          add({ type: 2, n: 20 });
          opts?.onOpening?.(NOW);
          add({ type: 3, n: 30 });
          settle = (base) => opts?.onOpening?.(base);
          return { checkout: () => opts?.onRebase?.() };
        },
      );
      await waitUntil(() => registerReplay.mock.calls.length > 0, 'the replay chunk to register');
      expect(state.checkouts).toBe(0);
      restart?.();
      const reported = client.logException(new Error('during the restart'));
      for (let i = 0; i < 5; i++) await flush();
      settle?.(undefined); // e.g. a blackout began: no snapshot comes from this restart
      await reported;
      // The window only: the store's old base is already in it.
      expect(replayOf(puts[0])).toBe('R:40,20,30');
    });

    it('a base the store did not keep is not read back, nor an older one in its place', async () => {
      let restart: (() => void) | undefined;
      gate.promise = Promise.resolve();
      const { client, puts, core } = await boot({
        onReplayRestart: (fn: () => void) => {
          restart = fn;
        },
      } as Partial<BugseeLaunchOptions>);
      const state = restartable(client, core);
      await waitUntil(() => registerReplay.mock.calls.length > 0, 'the replay chunk to register');
      restart?.();
      const reported = client.logException(new Error('during the restart'));
      for (let i = 0; i < 5; i++) await flush();
      state.land?.(false);
      await reported;
      expect(replayOf(puts[0])).toBe('R:40,20,30'); // the window only: no second copy of the old base
    });

    it('a restart the recorder starts itself (a blackout ended) holds a report the same way', async () => {
      gate.promise = Promise.resolve();
      const { client, puts, core } = await boot();
      const state = restartable(client, core);
      await waitUntil(() => registerReplay.mock.calls.length > 0, 'the replay chunk to register');
      state.rebase?.(); // the provider's onRebase, as at the end of a blackout
      let done = false;
      const reported = client.logException(new Error('right after the blackout')).then(() => {
        done = true;
      });
      for (let i = 0; i < 5; i++) await flush();
      expect(done).toBe(false);
      state.land?.();
      await reported;
      expect(replayOf(puts[0])).toBe('R:40,20,30,41,21,31');
    });

    it('a base that never comes ends the wait on the snapshot bound; the next restart gets a fresh one', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let restart: (() => void) | undefined;
        gate.promise = Promise.resolve();
        const { client, puts, core } = await boot({
          onReplayRestart: (fn: () => void) => {
            restart = fn;
          },
        } as Partial<BugseeLaunchOptions>);
        const state = restartable(client, core);
        for (let i = 0; i < 50 && registerReplay.mock.calls.length === 0; i++)
          await vi.advanceTimersByTimeAsync(0);
        restart?.();
        let done = false;
        const first = client.logException(new Error('a')).then(() => {
          done = true;
        });
        await vi.advanceTimersByTimeAsync(2999);
        await flush();
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await first;
        expect(replayOf(puts[0])).toBe('R:40,20,30'); // the window only
        restart?.(); // a later restart waits again (the give-up was for the previous one)
        let done2 = false;
        const second = client.logException(new Error('b')).then(() => {
          done2 = true;
        });
        await vi.advanceTimersByTimeAsync(10);
        await flush();
        expect(done2).toBe(false);
        state.land?.();
        await second;
        expect(replayOf(puts[1])).toBe('R:40,20,30,41,21,31');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('a recorder that will record nothing (no handle) does not hold a report', async () => {
    pendingGate();
    const { client, puts } = await boot();
    registerReplay.mockImplementation(() => undefined);
    const reported = client.logException(new Error('early'));
    gate.release();
    await reported;
    expect(puts).toHaveLength(1);
    expect(replayOf(puts[0])).toBeUndefined();
  });

  it('adds no replay source and no wait when replay is off', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      pendingGate();
      const { client, puts } = await boot({ replay: false, captureViewHierarchy: false });
      // only the always-on web-state source (each of its parts self-skips without its API): no replay source, so no wait
      expect(created.at(-1)?.reportSnapshots).toHaveLength(1);
      const before = vi.getTimerCount();
      await client.logException(new Error('plain'));
      expect(puts).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(before);
      expect(registerReplay).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds no replay source and no wait on a host without a DOM', async () => {
    pendingGate();
    const { client, puts } = await boot({
      document: undefined,
      captureViewHierarchy: false,
    } as Partial<BugseeLaunchOptions>);
    // only the always-on web-state source (each of its parts self-skips without its API): no replay source, so no wait
    expect(created.at(-1)?.reportSnapshots).toHaveLength(1);
    await client.logException(new Error('plain'));
    expect(puts).toHaveLength(1);
  });

  // The bound is faked and never advanced in these: only the departure itself can let a report through.
  const withFrozenBound = async (body: () => Promise<void>): Promise<void> => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      pendingGate();
      await body();
    } finally {
      vi.useRealTimers();
    }
  };

  it('a flush covers every report queued before it: none arms a fresh wait behind the first', () =>
    withFrozenBound(async () => {
      const { client, puts } = await boot();
      const before = vi.getTimerCount();
      const a = client.logException(new Error('a'));
      const b = client.logException(new Error('b'));
      await flush();
      expect(puts).toHaveLength(0);
      expect(await client.flush()).toBe(true);
      await Promise.all([a, b]);
      expect(puts).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(before);
    }));

  it('a page hide covers every report queued before it', () =>
    withFrozenBound(async () => {
      const { win, fire } = hideWindow();
      const { client, puts } = await boot({ window: win });
      void client.logException(new Error('a'));
      void client.logException(new Error('b'));
      await flush();
      fire('pagehide');
      await vi.waitFor(() => expect(puts).toHaveLength(2));
    }));

  it('logException then flush in the same tick: enqueued without waiting', () =>
    withFrozenBound(async () => {
      const { client, puts } = await boot();
      const before = vi.getTimerCount();
      const reported = client.logException(new Error('same tick'));
      const flushed = client.flush();
      await Promise.all([reported, flushed]);
      expect(puts).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(before);
    }));

  it('stop() with reports queued leaves no wait armed, and the client waits for nothing after it', () =>
    withFrozenBound(async () => {
      const { client, puts } = await boot();
      const before = vi.getTimerCount();
      const a = client.logException(new Error('a'));
      const b = client.logException(new Error('b'));
      await flush();
      await client.stop();
      await Promise.all([a, b]);
      expect(puts).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(before);
    }));

  it('reports a torn record met while reading the replay back, and still ships the rest', async () => {
    pendingGate();
    const { core: c0 } = { core: await import('@bugsee/core') };
    const real = c0.createMemoryCaptureStore();
    let snapshots = 0;
    const captureStore = {
      ...real,
      snapshot: (o?: { owner?: string }) => {
        const snap = real.snapshot(o);
        snapshots += 1;
        if (snapshots === 1) return snap; // the report's own freeze
        return {
          ...snap,
          stream: async function* () {
            yield { type: 'replay', timestamp: NOW, serialized: '{torn' };
            yield* snap.stream();
          },
          release: () => snap.release(),
        };
      },
    } as unknown as NonNullable<BugseeLaunchOptions['captureStore']>;
    ObjectSetPrototypeOf(captureStore, real);
    const onError = vi.fn();
    const { client, puts } = await boot({ captureStore, onError });
    const reported = client.logException(new Error('early'));
    gate.release();
    await reported;
    expect(replayOf(puts[0])).toBe('R:1');
    expect(onError).toHaveBeenCalledWith(expect.any(SyntaxError));
  });

  it('writes the read-back replay inside the report window: no event after manifest.time.end (the viewer never reaches one)', async () => {
    pendingGate();
    let now = NOW;
    const { client, puts, core } = await boot({
      clock: { wallNow: () => now, monotonicNow: () => now },
    });
    const real = await vi.importActual<typeof import('@bugsee/replay')>('@bugsee/replay');
    registerReplay.mockImplementation(
      (
        _c: unknown,
        _files: unknown,
        o: {
          streamEncoders?: { replay?: unknown };
          onOpening?: (base: number | undefined) => void;
        },
      ) => {
        (o.streamEncoders as { replay: unknown }).replay = real.createReplayStreamEncoder();
        now = NOW + 500; // the chunk arrives half a second after the report froze its window
        const emit = (type: number, at: number) =>
          client.captureAggregator.addEntry(
            new core.CaptureDataEntryBase(
              'replay',
              at,
              { type, timestamp: at, data: {} },
              type === 2,
            ),
          );
        emit(4, NOW + 500);
        emit(2, NOW + 501);
        o.onOpening?.(NOW + 501);
        return { checkout: vi.fn() };
      },
    );
    const reported = client.logException(new Error('early'));
    gate.release();
    await reported;
    const files = unzipSync(puts[0] as Uint8Array);
    const manifest = JSONParse(strFromU8(files['manifest.json'] as Uint8Array)) as {
      time: { start: number; end: number };
    };
    const events = JSONParse(strFromU8(gunzipSync(files['replay.bin'] as Uint8Array))) as {
      type: number;
      timestamp: number;
    }[];
    expect(events.map((e) => e.type)).toEqual([4, 2]);
    for (const e of events) expect(e.timestamp).toBeLessThan(manifest.time.end);
  });
});

describe('browser launch — a failed launch does not wait out the replay bound (#798)', () => {
  /** A carrier whose version slot refuses a defined client: setCarrierClient throws just before launch returns. */
  const refusingCarrier = () => {
    const slots = new Map<string, Record<string, unknown>>();
    const registry = new Proxy(ObjectCreate(null) as Record<string, unknown>, {
      get(_t, key) {
        if (typeof key !== 'string') return undefined;
        let slot = slots.get(key);
        if (slot === undefined) {
          let client: unknown;
          slot = { version: key, interceptors: new Map() };
          ObjectDefineProperty(slot, 'client', {
            get: () => client,
            set: (v: unknown) => {
              if (v !== undefined) throw new Error('carrier refused');
              client = v;
            },
            enumerable: true,
          });
          slots.set(key, slot);
        }
        return slot;
      },
    });
    return { __BUGSEE__: registry };
  };

  it('ends the replay wait a held report sits in, so the lock is released without the 3 s bound', async () => {
    // The bound is faked and never advanced: only the failed launch itself can end the wait.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      gate.promise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      const held: string[] = [];
      const released: string[] = [];
      // Resolved once every lock taken has been released: the test waits for THAT, never for a count of macrotask hops.
      let resolveAllReleased: () => void = () => {};
      const allReleased = new Promise<void>((resolve) => {
        resolveAllReleased = resolve;
      });
      const notifyIfAllReleased = (): void => {
        if (held.length > 0 && released.length >= held.length) resolveAllReleased();
      };
      const logged: Promise<unknown>[] = [];
      const locks: LockManagerLike = {
        request(name, options, callback) {
          if (options.ifAvailable) return Promise.resolve(callback({ name }));
          held.push(name);
          void Promise.resolve(callback({ name })).then(() => {
            released.push(name);
            notifyIfAllReleased(); // the release signal the test waits on
          });
          return new Promise<never>(() => {});
        },
      };
      const failed = boot({
        carrier: refusingCarrier(),
        persist: true,
        locks,
        // A report held on the replay wait the moment the client is up, before the launch fails.
        lifecycleEventsListener: (type: unknown) => {
          if (String(type).endsWith('Launched')) {
            // Two: assembly is serial, so the second arms its OWN wait after the first is through, and only the departure latch spares it.
            for (const name of ['held', 'queued behind it']) {
              const report = builtClients.at(-1)?.logException(new Error(name));
              if (report !== undefined) logged.push(report.catch(() => undefined));
            }
          }
        },
      } as Partial<BugseeLaunchOptions>);
      await expect(failed).rejects.toThrow('carrier refused');
      expect(held.length).toBeGreaterThan(0);
      // The guard is only a guard if both reports really were logged on the half-built client (a listener that never fires would pass without the fix).
      expect(logged).toHaveLength(2);
      // Wait for the release ITSELF (the signal every lock release resolves), not for a number of macrotask hops and not via vi.waitFor
      // (under fake timers it advances them while it polls, which would fire the very bound this test proves is never waited for). The faked
      // 3 s bound is never advanced, so without the fix nothing can ever release a lock: the release arriving AT ALL is the proof, whatever
      // the runner's speed. The 20 s deadline (a REAL timer, captured before setTimeout is faked) is only the failure ceiling.
      notifyIfAllReleased(); // releases that already landed before this point
      let ceiling: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        allReleased.then(() => 'released' as const),
        new Promise<'deadline'>((resolve) => {
          ceiling = realTimers.setTimeout(() => resolve('deadline'), WAIT_CEILING_MS);
        }),
      ]);
      realTimers.clearTimeout(ceiling);
      expect(outcome).toBe('released');
      expect(released).toHaveLength(held.length);
      await Promise.all(logged); // and neither report was left waiting on the bound
    } finally {
      vi.useRealTimers();
    }
  });
});
