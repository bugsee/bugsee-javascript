import 'fake-indexeddb/auto';
import type { LockManagerLike } from '@bugsee/browser-utils';
import {
  BugseeStatus,
  clearCarrierClient,
  contributeServiceManifest,
  createMemoryCaptureStore,
  getCarrier,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  LifecycleEvents,
  SchedulerToken,
  setCarrierClient,
  setCarrierLastLaunch,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUnhandledRejectionProvider, createWindowErrorProvider } from './detection-providers';
import { resetBrowserDeviceIdCache } from './device-id';
import type { BrowserProbe } from './environment';
import {
  type Bugsee,
  type BugseeLaunchOptions,
  getStatus,
  launch,
  launchCore,
  relaunch,
} from './launch';

/** The runtime's process, structurally: only what a test listening for an unhandled rejection needs (no Node types here). */
type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};

// Lifecycle (launch -> stop -> launch) behaviour of the browser composition root: status, relaunch, the
// introspectable launch options, and — the point — that a repeat cycle leaves nothing behind.

vi.mock('@bugsee/replay', () => ({ registerReplay: vi.fn() }));

// A passthrough spy, so the wiring of the opaque-error attribution's network source is observable.
vi.mock('./detection-providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./detection-providers')>();
  return {
    ...actual,
    createWindowErrorProvider: vi.fn(actual.createWindowErrorProvider),
    createUnhandledRejectionProvider: vi.fn(actual.createUnhandledRejectionProvider),
  };
});

const TEST_DEVICE_ID = 'a1b2c3d4-e5f6-4789-a012-3456789abcde';
const probe: BrowserProbe = {
  userAgent: () =>
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

// A window/document fake that counts live listeners per type.
function fakeTarget() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const target = {
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    target,
    total: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

const okTransport = (): HttpTransport =>
  vi.fn(
    async (_url: string, _options: HttpRequestOptions = {}): Promise<HttpResponse> => ({
      status: 200,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
    }),
  );

/**
 * Make `options` fail its launch MID-WAY, after the slot was claimed: its window refuses every use (`no idb`) once `arm()` is called,
 * right after the launch call returned. (Round 20: an options GETTER is read once, up front, so it can no longer do this; the window is
 * this launch's own, so a concurrent launch is untouched.)
 */
const failsAfterClaim = (options: BugseeLaunchOptions): (() => void) => {
  let armed = false;
  options.window = new Proxy(options.window as object, {
    get(target, key, receiver) {
      if (armed) throw new Error('no idb');
      return Reflect.get(target, key, receiver);
    },
  }) as Window;
  return () => {
    armed = true;
  };
};

const opts = (over: Partial<BugseeLaunchOptions> = {}): BugseeLaunchOptions => ({
  window: fakeTarget().target as unknown as Window,
  transport: okTransport(),
  systemProbe: probe,
  systemMetricsSampler: () => [],
  captureNetwork: false,
  replay: false,
  deviceIdEnv: {
    localStorage: { getItem: () => TEST_DEVICE_ID, setItem: () => {}, removeItem: () => {} },
    randomUUID: () => TEST_DEVICE_ID,
  },
  ...over,
});

// A Web Locks fake that frees a lock when its holder settles (the real contract).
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

// An IDBFactory counting open connections.
function countingIdb(real: IDBFactory) {
  let open = 0;
  const idb = {
    open: (name: string, version?: number) => {
      const request = real.open(name, version);
      request.addEventListener('success', () => {
        open += 1;
        const db = request.result;
        const close = db.close.bind(db);
        db.close = () => {
          open -= 1;
          close();
        };
      });
      return request;
    },
  } as unknown as IDBFactory;
  return { idb, open: () => open };
}

// The real-browser shape of a launch: no injected probe and the window's navigator IS the global one, so the build also awaits the
// async environment (UA client hints) after the device id, i.e. it yields twice before the client exists. With an injected probe it
// yields once, and same-depth waits resume in call order, which hid the race.
const browserLike = (over: Partial<BugseeLaunchOptions> = {}): BugseeLaunchOptions =>
  opts({
    systemProbe: undefined,
    window: { ...fakeTarget().target, navigator: globalThis.navigator } as unknown as Window,
    ...over,
  });

const live: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.stop()));
  resetBrowserDeviceIdCache();
  vi.unstubAllGlobals();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});
const track = async (token: string, options: BugseeLaunchOptions) => {
  const client = await launch(token, options);
  live.push(client);
  return client;
};

describe('status', () => {
  it('is Stopped before any launch', () => {
    expect(getStatus()).toBe(BugseeStatus.Stopped);
  });

  it('is Launching while the async launch is in flight, then Launched, Stopping while draining, Stopped', async () => {
    const pending = launchCore('tok', opts());
    expect(getStatus()).toBe(BugseeStatus.Launching);
    const { client } = await pending;
    live.push(client);
    expect(getStatus()).toBe(BugseeStatus.Launched);
    expect(client.getStatus()).toBe(BugseeStatus.Launched);

    const stopping = client.stop();
    expect(getStatus()).toBe(BugseeStatus.Stopping);
    await stopping;
    expect(getStatus()).toBe(BugseeStatus.Stopped);
    expect(client.getStatus()).toBe(BugseeStatus.Stopped);
  });

  it('stays Stopping until the capture store has flushed, and a relaunch during it keeps its own status', async () => {
    let release!: () => void;
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    store.flush = () => new Promise<void>((r) => (release = r));
    const client = await track('tok', opts({ captureStore: store }));
    const stopping = client.stop();
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(getStatus()).toBe(BugseeStatus.Stopping);

    const second = await track('tok', opts()); // launch while the old one is still draining
    expect(getStatus()).toBe(BugseeStatus.Launched);
    release();
    await stopping;
    expect(getStatus()).toBe(BugseeStatus.Launched); // the old stop must not clobber the new client's state
    expect(second.getStatus()).toBe(BugseeStatus.Launched);
  });

  it('falls back to Stopped when the launch throws', async () => {
    const bad = opts({ persist: true });
    const arm = failsAfterClaim(bad);
    const launching = launchCore('tok', bad);
    arm();
    await expect(launching).rejects.toThrow('no idb');
    expect(getStatus()).toBe(BugseeStatus.Stopped);
  });

  it('a repeat launch while launched does not disturb the status', async () => {
    const first = await track('tok', opts());
    const onError = vi.fn();
    const again = await launch('tok', opts({ onError }));
    expect(again).toBe(first);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(getStatus()).toBe(BugseeStatus.Launched);
  });

  it('a repeat launch told to an onError that throws, or that rejects: launch still resolves, nothing is left unhandled', async () => {
    const first = await track('tok', opts());
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    const proc = (globalThis as unknown as { process: UnhandledHost }).process;
    proc.on('unhandledRejection', listen);
    try {
      const told: string[] = [];
      // plain functions: a `vi.fn` would attach its own handlers to the promise it returns
      const sinks = [
        (e: unknown): void => {
          told.push((e as Error).message);
          throw new Error('sink throws');
        },
        async (e: unknown): Promise<void> => {
          told.push((e as Error).message);
          throw new Error('sink rejects');
        },
      ];
      for (const onError of sinks) {
        await expect(launch('tok', opts({ onError }))).resolves.toBe(first);
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(told).toEqual([
        'Bugsee.launch() called more than once in this process; the repeat call is ignored',
        'Bugsee.launch() called more than once in this process; the repeat call is ignored',
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listen);
    }
  });

  // The build awaits (the device id) before the client exists, so a check of the carrier's client alone let a second call
  // that arrived meanwhile build a SECOND client: two sessions, every error reported twice, no warning.
  it('concurrent launches build ONE client: the later calls wait for the launch in flight and get it back with the warning', async () => {
    const onErrors = [vi.fn(), vi.fn(), vi.fn()];
    const clients = await Promise.all(
      onErrors.map((onError) => launch('tok', browserLike({ onError }))),
    );
    live.push(...clients);
    expect(clients[1]).toBe(clients[0]);
    expect(clients[2]).toBe(clients[0]);
    expect(onErrors[0]).not.toHaveBeenCalled(); // the call that built it is not a repeat
    for (const onError of onErrors.slice(1)) {
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String(onError.mock.calls[0]?.[0])).toContain('called more than once');
    }
    expect(getStatus()).toBe(BugseeStatus.Launched);
    expect(getCarrier().pendingLaunch).toBeUndefined(); // the slot is released once the launch settles
  });

  it('concurrent launches on a custom carrier wait for the launch in flight on THAT carrier', async () => {
    const carrier = {};
    const onError = vi.fn();
    const [a, b] = await Promise.all([
      launch('tok', browserLike({ carrier })),
      launch('tok', browserLike({ carrier, onError })),
    ]);
    live.push(a);
    expect(b).toBe(a);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(getStatus(carrier)).toBe(BugseeStatus.Launched);
    expect(getCarrier(carrier).pendingLaunch).toBeUndefined();
  });

  it('a repeat call is settled at call time: a stop() before its build would have resumed cannot make it build a second client', async () => {
    const first = await track('tok', browserLike());
    const onError = vi.fn();
    const repeat = launch('tok', browserLike({ onError })); // a repeat: `first` owns the slot now
    await first.stop();
    const next = await track('tok', browserLike());
    const repeated = await repeat;
    live.push(repeated);
    expect(repeated).toBe(first); // handed the client that was live when it was called, not a client of its own
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('called more than once');
    expect(await launch('tok', browserLike({ onError: () => {} }))).toBe(next); // `next` is still the singleton
  });

  it('a settled launch left on the carrier is waited for once, never spun on: the launch goes ahead and builds', async () => {
    const carrier = {};
    let reads = 0;
    const stale = Promise.resolve();
    Object.defineProperty(getCarrier(carrier), 'pendingLaunch', {
      configurable: true,
      get() {
        reads += 1;
        // A loop that re-awaits the same settled promise would spin on microtasks (no timer could end the test): fail it instead.
        if (reads > 20) throw new Error('spinning on a settled pending launch');
        return stale;
      },
      set() {}, // the stale slot stays, as if its owner never released it
    });
    const onError = vi.fn();
    const client = await launch('tok', browserLike({ carrier, onError }));
    live.push(client);
    expect(client.getStatus()).toBe(BugseeStatus.Launched);
    expect(onError).not.toHaveBeenCalled();
    expect(reads).toBe(3); // the first look, the re-check after waiting, the release's own look (the claim only writes)
  });

  it('a launch that arrives while another is in flight claims nothing: the status and the pending launch stay the first one', async () => {
    const first = launchCore('tok', browserLike());
    const pending = getCarrier().pendingLaunch;
    expect(pending).toBeDefined();
    const second = launchCore('tok', browserLike({ onError: () => {} }));
    expect(getCarrier().pendingLaunch).toBe(pending); // not overwritten by the waiting call
    expect(getStatus()).toBe(BugseeStatus.Launching);
    const [a, b] = await Promise.all([first, second]);
    live.push(a.client);
    expect(b.client).toBe(a.client);
    expect(a.internals).toBeDefined();
    expect(b.internals).toBeUndefined(); // the repeat call wires nothing of its own
  });

  it('a failed launch in flight releases the slot: a concurrent launch then builds its own client', async () => {
    const bad = browserLike({ persist: true });
    const arm = failsAfterClaim(bad);
    const onError = vi.fn();
    const failing = launchCore('tok', bad);
    arm();
    const [failed, next] = await Promise.allSettled([
      failing,
      launch('tok', browserLike({ onError })),
    ]);
    expect(failed.status).toBe('rejected');
    expect(next.status).toBe('fulfilled');
    const client = (next as PromiseFulfilledResult<Bugsee>).value;
    live.push(client);
    expect(client.getStatus()).toBe(BugseeStatus.Launched);
    expect(onError).not.toHaveBeenCalled(); // it was not a repeat: the first never produced a client
    expect(getStatus()).toBe(BugseeStatus.Launched);
    expect(getCarrier().pendingLaunch).toBeUndefined();
  });

  it.each([
    ['the default carrier', undefined],
    ['a custom carrier', {}],
  ])('two callers waiting on a failed launch on %s do not both build: the first to resume claims the slot, the other waits for it', async (_, carrier) => {
    const bad = browserLike({ persist: true, carrier });
    const arm = failsAfterClaim(bad);
    const later = [vi.fn(), vi.fn()];
    const failing = launchCore('tok', bad);
    arm();
    const [failed, ...rest] = await Promise.allSettled([
      failing,
      ...later.map((onError) => launch('tok', browserLike({ onError, carrier }))),
    ]);
    expect(failed?.status).toBe('rejected');
    const [b, c] = rest.map((r) => (r as PromiseFulfilledResult<Bugsee>).value);
    live.push(b as Bugsee);
    expect(c).toBe(b);
    expect(later[0]).not.toHaveBeenCalled();
    expect(later[1]).toHaveBeenCalledTimes(1);
  });

  it('stopping a client that no longer owns the slot leaves the newer client and its status alone', async () => {
    const stale = await track('tok', opts());
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__; // the slot is reset under it
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    store.flush = () => new Promise<void>(() => {}); // newer's stop() never finishes draining
    const newer = await track('tok', opts({ captureStore: store }));
    void newer.stop();
    expect(getStatus()).toBe(BugseeStatus.Stopping);
    await stale.stop();
    expect(getStatus()).toBe(BugseeStatus.Stopping); // the stale stop settled without touching it
  });

  it('a second stop() after a relaunch does not evict the newer client', async () => {
    const first = await track('tok', opts());
    await first.stop();
    const second = await track('tok', opts());
    await first.stop(); // stale, repeated stop
    expect(getCarrier().status).toBe(BugseeStatus.Launched); // the carrier state was not rewritten either
    expect(getStatus()).toBe(BugseeStatus.Launched);
    expect(await launch('tok', opts({ onError: () => {} }))).toBe(second); // still the singleton
  });
});

describe('opaque-error attribution wiring', () => {
  it('hands the window error provider the network source only when captureNetwork is on', async () => {
    const spy = vi.mocked(createWindowErrorProvider);
    spy.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok')),
    );
    const on = await launch('tok', opts({ captureNetwork: true }));
    await on.stop();
    expect(spy.mock.calls.at(-1)?.[2]).toBeDefined();
    const off = await launch('tok', opts({ captureNetwork: false }));
    await off.stop();
    expect(spy.mock.calls.at(-1)?.[2]).toBeUndefined();
  });

  it('hands the unhandled-rejection provider the network source on the same condition', async () => {
    const spy = vi.mocked(createUnhandledRejectionProvider);
    spy.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok')),
    );
    const on = await launch('tok', opts({ captureNetwork: true }));
    await on.stop();
    expect(spy.mock.calls.at(-1)?.[3]).toBeDefined();
    const off = await launch('tok', opts({ captureNetwork: false }));
    await off.stop();
    expect(spy.mock.calls.at(-1)?.[3]).toBeUndefined();
  });
});

describe('captureNetwork: false', () => {
  it('leaves fetch untouched (the opaque-error attribution must not activate network patching)', async () => {
    const originalFetch = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', originalFetch);
    const client = await launch('tok', opts({ captureNetwork: false }));
    try {
      expect(globalThis.fetch).toBe(originalFetch);
    } finally {
      await client.stop();
    }
  });
});

describe('launch -> stop -> launch cycles leave nothing behind', () => {
  it('3 cycles: window/document listeners, the fetch patch, the Web Lock and IDB connections all return to baseline', async () => {
    const win = fakeTarget();
    const doc = fakeTarget();
    const originalFetch = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', originalFetch);
    const locks = realLocks();
    const real = countingIdb(new IDBFactory());
    const options = (): BugseeLaunchOptions =>
      opts({
        window: win.target as unknown as Window,
        document: doc.target as unknown as Document,
        captureNetwork: true,
        persist: true,
        locks: locks.manager,
        indexedDB: real.idb,
      });

    let runningListeners = -1;
    for (let cycle = 0; cycle < 3; cycle++) {
      const client = await launch('tok', options());
      expect(client.getStatus()).toBe(BugseeStatus.Launched);
      expect(globalThis.fetch).not.toBe(originalFetch); // patched exactly once…
      await globalThis.fetch('https://example.test/');
      expect(originalFetch).toHaveBeenCalledTimes(cycle + 1); // …so each request reaches the app's fetch once
      expect(locks.held.size).toBe(1);
      const listeners = win.total() + doc.total();
      expect(listeners).toBeGreaterThan(0);
      if (runningListeners === -1) runningListeners = listeners;
      expect(listeners).toBe(runningListeners); // no accumulation across cycles

      await client.stop();
      expect(getStatus()).toBe(BugseeStatus.Stopped);
      expect(win.total() + doc.total()).toBe(0);
      expect(globalThis.fetch).toBe(originalFetch); // patch removed
      await vi.waitFor(() => expect(locks.held.size).toBe(0));
      await vi.waitFor(() => expect(real.open()).toBe(0));
      expect(getCarrier().client).toBeUndefined();
    }
  });

  it('stop() with a deadline does not wait out a slow launch-time recovery scan', async () => {
    const locks = realLocks();
    const idb = new IDBFactory();
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const never = new Promise<void>(() => {});
    // A bundle store whose hydration never completes keeps the launch recovery pending forever.
    const bundleStore = {
      put: () => {},
      list: () => [],
      read: () => undefined,
      remove: () => {},
      whenReady: never,
    };
    const client = await launch(
      'tok',
      opts({
        persist: true,
        locks: locks.manager,
        indexedDB: idb,
        captureStore: store,
        bundleStore,
      }),
    );
    // Deterministic, no wall clock: only the deadline timer is faked, advanced in 20 ms steps.
    // If stop() waited for the never-settling scan (or used a longer deadline) this would never resolve.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const stopping = client.stop(20).then((drained) => {
        settled = true;
        return drained;
      });
      // The deadline timer is armed a few async steps into stop(): advance in deadline-sized steps, at most 5
      // (100 ms of fake time in all), so a longer or missing deadline fails instead of passing slowly.
      for (let step = 0; step < 5 && !settled; step++) {
        await vi.advanceTimersByTimeAsync(20);
      }
      expect(settled).toBe(true);
      expect(await stopping).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(getStatus()).toBe(BugseeStatus.Stopped);
  });

  it('a stopped instance is recovered by the NEXT launch as a dead sibling (its lock was released)', async () => {
    const locks = realLocks();
    const idb = new IDBFactory();
    const base = { persist: true, locks: locks.manager, indexedDB: idb };
    const first = await launch('tok', opts(base));
    await first.stop();
    const onError = vi.fn();
    const second = await track('tok', opts({ ...base, onError }));
    expect(second).not.toBe(first);
    expect(onError).not.toHaveBeenCalled();
    expect(locks.held.size).toBe(1); // only the live instance holds a lock
  });

  it('flush failure during stop is routed to onError and does not break the shutdown', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    store.flush = () => Promise.reject(new Error('commit failed'));
    const onError = vi.fn();
    const client = await launch('tok', opts({ captureStore: store, onError }));
    expect(await client.stop()).toBe(true);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'commit failed' }));
    expect(getStatus()).toBe(BugseeStatus.Stopped);
  });

  it('stop() on a client that is no longer launched (killed) releases the slot and reports Stopped', async () => {
    const client = await launch('tok', opts());
    // Simulate the kill-state: the core client is no longer launched but still owns the slot.
    vi.spyOn(client, 'isLaunched').mockReturnValue(false);
    expect(await client.stop()).toBe(true);
    expect(getStatus()).toBe(BugseeStatus.Stopped);
    expect(getCarrier().client).toBeUndefined();
  });
});

describe('stop() releases the instance lock and IndexedDB only when it is safe to do so', () => {
  const never = (): HttpTransport => () => new Promise(() => {});
  // The collector's KILL_SDK verdict (99099) arrives as a v2 envelope; every call answers with it.
  const killTransport = (): HttpTransport => async () => ({
    status: 200,
    headers: {},
    body: new TextEncoder().encode(
      JSON.stringify({ ok: false, error: { type: 'KillSdk', message: 'off', code: 99099 } }),
    ),
  });

  it('a drain that timed out keeps the lock and the IDB connections (the upload may still run)', async () => {
    const locks = realLocks();
    const real = countingIdb(new IDBFactory());
    const client = await launch(
      'tok',
      opts({ persist: true, locks: locks.manager, indexedDB: real.idb, transport: never() }),
    );
    void client.logException(new Error('in flight'));
    expect(await client.stop(30)).toBe(false);
    expect(locks.held.size).toBe(1); // another tab must NOT see this instance as dead and re-upload
    expect(real.open()).toBeGreaterThan(0);
    expect(getStatus()).toBe(BugseeStatus.Stopped);
  });

  it('a clean drain with the recovery settled still releases the lock and the connections', async () => {
    const locks = realLocks();
    const real = countingIdb(new IDBFactory());
    const client = await launch(
      'tok',
      opts({ persist: true, locks: locks.manager, indexedDB: real.idb }),
    );
    expect(await client.stop()).toBe(true);
    await vi.waitFor(() => expect(locks.held.size).toBe(0));
    await vi.waitFor(() => expect(real.open()).toBe(0));
  });

  it('a client.launch() while the stop is draining is refused, and the stop still releases the lock', async () => {
    const locks = realLocks();
    const onError = vi.fn();
    const client = await launch(
      'tok',
      opts({ persist: true, locks: locks.manager, indexedDB: new IDBFactory(), onError }),
    );
    const stopping = client.stop();
    client.launch(); // core would restart WITHOUT the page-hide flush, the carrier slot or the lock
    await stopping;
    expect(client.isLaunched()).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/stopped/) }),
    );
    await vi.waitFor(() => expect(locks.held.size).toBe(0)); // nothing is writing: safe to release
  });

  it('after stop(), a refused client.launch() leaves the process free for a NEW client (no two-client state)', async () => {
    const first = await launch('tok', opts({ onError: () => {} }));
    await first.stop();
    first.launch();
    const second = await track('tok', opts());
    expect(second).not.toBe(first);
    expect(getCarrier().client).toBe(second);
    expect(first.isLaunched()).toBe(false);
    expect(getStatus()).toBe(BugseeStatus.Launched);
  });

  it('a hung stop(timeout) then a repeat stop(timeout) keeps the lock: the upload may still run', async () => {
    const locks = realLocks();
    const client = await launch(
      'tok',
      opts({
        persist: true,
        locks: locks.manager,
        indexedDB: new IDBFactory(),
        transport: never(),
      }),
    );
    void client.logException(new Error('in flight'));
    expect(await client.stop(30)).toBe(false);
    expect(await client.stop(30)).toBe(false); // used to answer true at once and release the lock below
    expect(locks.held.size).toBe(1);
  });

  it('stop() on a KILLED client still releases the lock and the connections', async () => {
    const locks = realLocks();
    const real = countingIdb(new IDBFactory());
    const onError = vi.fn();
    const client = await launch(
      'tok',
      opts({
        persist: true,
        locks: locks.manager,
        indexedDB: real.idb,
        transport: killTransport(),
        onError,
      }),
    );
    await client.logException(new Error('boom'));
    await vi.waitFor(() => expect(client.isLaunched()).toBe(false)); // the collector killed the SDK
    expect(locks.held.size).toBe(1); // still held until stop()
    await client.stop();
    await vi.waitFor(() => expect(locks.held.size).toBe(0));
    await vi.waitFor(() => expect(real.open()).toBe(0));
    expect(getStatus()).toBe(BugseeStatus.Stopped);
  });
});

describe('launch options introspection', () => {
  it('getLaunchOptions is host over defaults by canonical key; getHostLaunchOptions only what the host set', async () => {
    const client = await track('tok', opts({ captureLogs: false, maxRecordingTime: 30 }));
    const effective = client.getLaunchOptions();
    expect(effective[BugseeOption.CaptureLogs]).toBe(false); // host value
    expect(effective[BugseeOption.Duration]).toBe(30); // host value
    expect(effective[BugseeOption.CaptureNetwork]).toBe(false); // the test harness sets captureNetwork: false
    expect(effective[BugseeOption.CaptureSystemEvents]).toBe(true); // default
    expect(effective[BugseeOption.CaptureViewHierarchy]).toBe(true); // browser default
    expect(client.getHostLaunchOptions()).toMatchObject({
      [BugseeOption.CaptureLogs]: false,
      [BugseeOption.Duration]: 30,
    });
    expect(client.getHostLaunchOptions()).not.toHaveProperty(BugseeOption.CaptureSystemEvents);
  });

  it('never exposes secrets: no token, no transport/headers, only registered canonical keys', async () => {
    const client = await track('SECRET-APP-TOKEN', opts({ endpoint: 'https://x.test' }));
    for (const view of [client.getLaunchOptions(), client.getHostLaunchOptions()]) {
      expect(JSON.stringify(view)).not.toContain('SECRET-APP-TOKEN');
      for (const key of Object.keys(view)) expect(key).toMatch(/^com\.bugsee\.option\./);
    }
    // Only the harness's own captureNetwork:false and replay:false are host-supplied (replay is recorded as the
    // effective boolean, never the options object); endpoint/transport/token are not options.
    expect(Object.keys(client.getHostLaunchOptions()).sort()).toEqual([
      BugseeOption.CaptureNetwork,
      'com.bugsee.option.replay.enabled',
    ]);
  });

  it('the host options are replaced on each launch, not merged', async () => {
    const first = await launch('tok', opts({ captureLogs: false }));
    expect(first.getHostLaunchOptions()).toHaveProperty([BugseeOption.CaptureLogs], false);
    await first.stop();
    const second = await track('tok', opts());
    expect(second.getHostLaunchOptions()).not.toHaveProperty([BugseeOption.CaptureLogs]);
    expect(second.getLaunchOptions()[BugseeOption.CaptureLogs]).toBe(true);
  });
});

describe('relaunch', () => {
  it('rejects before any launch', async () => {
    await expect(relaunch()).rejects.toThrow(/before launch/);
  });

  it('stops the current client, then launches a FRESH one with the same token and DEFAULT options', async () => {
    const first = await launch('tok-1', opts({ captureLogs: false }));
    const second = await relaunch();
    live.push(second);
    expect(second).not.toBe(first);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(second.getStatus()).toBe(BugseeStatus.Launched);
    expect(getStatus()).toBe(BugseeStatus.Launched);
    // Like Android and iOS: no options means defaults, so the earlier `captureLogs: false` is gone...
    expect(second.getHostLaunchOptions()).not.toHaveProperty([BugseeOption.CaptureLogs]);
    // ...and the integration seams are kept (see the transport test below).
  });

  it('keeps the injected transport across a no-options relaunch (the seam, not a Bugsee option)', async () => {
    const transport = okTransport();
    await launch('tok-1', opts({ transport }));
    const second = await relaunch();
    live.push(second);
    vi.mocked(transport).mockClear();
    second.log('x');
    await second.upload({ summary: 's' });
    expect(transport).toHaveBeenCalled();
  });

  // Round 21 (item 6a): the guarded options read dropped every undefined-valued key, so `relaunch({ onError: undefined })` no longer
  // cleared the kept sink (the raw spread it replaced did). An own `undefined` is the caller saying "none".
  it('an explicit onError: undefined clears the kept sink; leaving it out keeps it', async () => {
    const onError = vi.fn();
    await launch('tok', opts({ onError }));
    live.push(await relaunch({ captureLogs: 'yes' as never }));
    // control: the kept sink is told about the invalid value
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/must be/) }),
    );
    onError.mockClear();
    live.push(await relaunch({ onError: undefined, captureLogs: 'yes' as never }));
    expect(onError).not.toHaveBeenCalled();
  });

  it('the lifecycle listener passed as an option sees Launching/Launched, and survives relaunch', async () => {
    const seen: string[] = [];
    await launch('tok', opts({ lifecycleEventsListener: (type) => seen.push(type) }));
    expect(seen).toEqual([LifecycleEvents.Launching, LifecycleEvents.Launched]);
    seen.length = 0;
    const second = await relaunch();
    live.push(second);
    expect(seen).toEqual([
      LifecycleEvents.Stopping,
      LifecycleEvents.Stopped,
      LifecycleEvents.Launching,
      LifecycleEvents.Launched,
    ]);
  });

  it('a blackout in force is still in force on the relaunched client', async () => {
    const first = await launch('tok', opts());
    first.startBlackout();
    const second = await relaunch();
    live.push(second);
    expect(second.isBlackout()).toBe(true);
    second.endBlackout();
    expect(second.isBlackout()).toBe(false);
  });

  describe('the carrier-shared input source follows the CURRENT client blackout', () => {
    // A document fake with emit(); wheel frames are driven by hand through requestAnimationFrame.
    function wheelRig() {
      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const document = {
        addEventListener: (t: string, l: (e: unknown) => void) => {
          const set = listeners.get(t) ?? new Set();
          set.add(l);
          listeners.set(t, set);
        },
        removeEventListener: (t: string, l: (e: unknown) => void) => {
          listeners.get(t)?.delete(l);
        },
      };
      const frames: Array<() => void> = [];
      vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
      return {
        document: document as unknown as Document,
        turn: (deltaY: number) => {
          for (const l of listeners.get('wheel') ?? []) {
            l({ deltaX: 0, deltaY, deltaMode: 0, clientX: 1, clientY: 1, buttons: 0 });
          }
        },
        flush: () => {
          for (const cb of frames.splice(0)) cb();
        },
      };
    }
    const sourceOf = (carrier: object) =>
      getCarrier(carrier).interceptors.get('browser-input') as {
        onAny: (l: (stage: string, e: unknown) => void) => () => void;
      };

    it('a wheel turn during a blackout begun on the relaunched client is never flushed after it ends', async () => {
      const carrier = {};
      const rig = wheelRig();
      await launch('tok', opts({ carrier, document: rig.document }));
      const second = await relaunch(opts({ carrier, document: rig.document }));
      live.push(second);
      const seen: unknown[] = [];
      const off = sourceOf(carrier).onAny((_s, e) => seen.push(e));
      second.startBlackout();
      rig.turn(40);
      second.endBlackout();
      rig.flush();
      expect(seen).toEqual([]);
      off();
    });

    it('a relaunch DURING a blackout still drops wheel turns, and capture resumes after it ends', async () => {
      const carrier = {};
      const rig = wheelRig();
      const first = await launch('tok', opts({ carrier, document: rig.document }));
      first.startBlackout();
      const second = await relaunch(opts({ carrier, document: rig.document }));
      live.push(second);
      const seen: Array<{ scrollY?: number }> = [];
      const off = sourceOf(carrier).onAny((_s, e) => seen.push(e as { scrollY?: number }));
      rig.turn(40);
      rig.flush();
      expect(seen).toEqual([]);
      second.endBlackout();
      rig.turn(3);
      rig.flush();
      expect(seen.map((e) => e.scrollY)).toEqual([3]);
      off();
    });
  });

  it('a relaunch with startInBlackout over a CARRIED blackout does not announce a second BlackoutStarted', async () => {
    const seen: string[] = [];
    const listener = (type: string) => seen.push(type);
    const first = await launch('tok', opts({ lifecycleEventsListener: listener }));
    first.startBlackout();
    seen.length = 0;
    const second = await relaunch(opts({ startInBlackout: true }));
    live.push(second);
    expect(second.isBlackout()).toBe(true);
    expect(seen).not.toContain(LifecycleEvents.BlackoutStarted);
  });

  it('uses NEW options when given (they replace the previous host options)', async () => {
    await launch('tok', opts({ captureLogs: false }));
    const second = await relaunch(opts({ maxRecordingTime: 15 }));
    live.push(second);
    expect(second.getHostLaunchOptions()).not.toHaveProperty([BugseeOption.CaptureLogs]);
    expect(second.getLaunchOptions()[BugseeOption.Duration]).toBe(15);
  });

  it('3 relaunches in a row leave exactly one live client and no accumulated listeners', async () => {
    const win = fakeTarget();
    await launch('tok', opts({ window: win.target as unknown as Window }));
    const baseline = win.total();
    for (let i = 0; i < 3; i++) {
      const next = await relaunch(opts({ window: win.target as unknown as Window }));
      live.push(next);
      expect(win.total()).toBe(baseline);
    }
  });

  it('a relaunch during an in-flight launch waits for it, stops that client and builds one with the NEW options', async () => {
    const inFlight = launch('tok', opts());
    const relaunched = relaunch(opts({ maxRecordingTime: 15 }));
    const first = await inFlight;
    const second = await relaunched;
    live.push(second);
    expect(second).not.toBe(first);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(second.getStatus()).toBe(BugseeStatus.Launched);
    expect(second.getLaunchOptions()[BugseeOption.Duration]).toBe(15);
  });

  // #326: `stop()` frees the slot synchronously, so a plain launch() during the relaunch's stop drain used to build the client
  // itself and the relaunch resolved to it as the warned repeat, its options dropped. Android parity: the relaunch's own
  // launch wins, the call made meanwhile is the ignored one.
  it('a plain launch() during the relaunch stop drain waits for the relaunch: ITS options win, the plain call is the warned repeat (#326)', async () => {
    const first = await launch('tok', opts());
    const relaunchError = vi.fn();
    const plainError = vi.fn();
    const relaunching = relaunch(opts({ maxRecordingTime: 15, onError: relaunchError }));
    const plain = launch('tok', opts({ maxRecordingTime: 30, onError: plainError }));
    const [r, p] = await Promise.all([relaunching, plain]);
    live.push(r);
    expect(r).not.toBe(first);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(p).toBe(r);
    expect(r.getLaunchOptions()[BugseeOption.Duration]).toBe(15);
    expect(relaunchError).not.toHaveBeenCalled(); // the relaunch is not the repeat
    expect(plainError).toHaveBeenCalledTimes(1);
    expect(String(plainError.mock.calls[0]?.[0])).toContain('called more than once');
    expect(getCarrier().relaunchClaim).toBeUndefined(); // released once the relaunch ends
    expect(getStatus()).toBe(BugseeStatus.Launched);
  });

  it('launch(undefined) during the relaunch stop drain waits for the relaunch and is the warned repeat, not a disabled client (#326)', async () => {
    live.push(await launch('tok', opts()));
    const plainError = vi.fn();
    const relaunching = relaunch(opts({ maxRecordingTime: 15 }));
    const plain = launch(undefined as unknown as string, opts({ onError: plainError }));
    const [r, p] = await Promise.all([relaunching, plain]);
    live.push(r);
    expect(p).toBe(r);
    expect(plainError).toHaveBeenCalledTimes(1);
    expect(String(plainError.mock.calls[0]?.[0])).toContain('called more than once');
  });

  it('launch(undefined) that waited for a relaunch which then failed is the disabled client (no client to hand back, no token to build with) (#326)', async () => {
    live.push(await launch('tok', opts()));
    const failing = opts({ maxRecordingTime: 15 });
    const arm = failsAfterClaim(failing);
    const relaunching = relaunch(failing);
    arm();
    const plainError = vi.fn();
    const plainWindow = fakeTarget();
    const plain = launch(
      undefined as unknown as string,
      // captureNetwork on: the early RESOURCE buffer (#492) is installed too, and must be released as well.
      opts({
        window: plainWindow.target as unknown as Window,
        onError: plainError,
        captureNetwork: true,
      }),
    );
    await expect(relaunching).rejects.toThrow('no idb');
    const p = await plain;
    expect(plainWindow.total()).toBe(0); // the early error buffer it installed is released, not leaked
    expect(p.getStatus()).not.toBe(BugseeStatus.Launched);
    expect(String(plainError.mock.calls[0]?.[0])).toContain('app token is missing');
    expect(getCarrier().client).toBeUndefined();
  });

  // The relaunch's own launch awaits a launch in flight in its wait loop; after that await it is no longer "synchronously inside" the
  // relaunch call, and used to take ITS OWN claim for a rival's and wait for it forever (so did every later launch of the page).
  it('two relaunches queued behind a launch in flight that FAILS both settle: the own launch never waits for its own claim (#326)', async () => {
    const first = await launch('tok', opts());
    await first.stop();
    const failing = opts();
    const arm = failsAfterClaim(failing);
    const inFlight = launch('tok', failing);
    arm();
    const a = relaunch(opts({ maxRecordingTime: 15 }));
    const b = relaunch(opts({ maxRecordingTime: 30 }));
    await expect(inFlight).rejects.toThrow('no idb');
    const [ra, rb] = await Promise.all([a, b]);
    live.push(ra, rb);
    expect(getCarrier().client).toBe(rb);
    expect(getCarrier().relaunchClaim).toBeUndefined();
    const later = await launch('tok', opts()); // and the page's later launches are not stuck behind a claim
    expect(later).toBe(rb);
  });

  // "Own" is the claim of the relaunch whose launch is running, NOT whatever claim is on top when the launch captures it: with three
  // overlapping relaunches A's launch took Y's claim for its own, then waited on W, whose release re-published A: A waited for itself.
  it("three overlapping relaunches settle: a launch never takes another relaunch's claim for its own (#326)", async () => {
    const gates: Array<() => void> = [];
    const navigatorStub = {
      userAgent: 'x',
      userAgentData: {
        getHighEntropyValues: () =>
          new Promise<Record<string, unknown>>((resolve) => gates.push(() => resolve({}))),
      },
    };
    vi.stubGlobal('navigator', navigatorStub);
    let finishStop!: () => void;
    const draining: { stop: () => Promise<boolean> } = {
      stop: () =>
        new Promise<boolean>((resolve) => {
          clearCarrierClient(draining); // like a client's stop(): the slot is freed at once, the drain takes its time
          finishStop = () => resolve(true);
        }),
    };
    setCarrierClient(draining);
    setCarrierLastLaunch('tok', opts());
    const a = relaunch(opts({ maxRecordingTime: 11 }));
    // Y launches at once (the slot is empty) and its build stays in flight on the gated UA client hints
    const y = relaunch(
      opts({
        maxRecordingTime: 12,
        systemProbe: undefined,
        window: { ...fakeTarget().target, navigator: navigatorStub } as unknown as Window,
      }),
    );
    expect(getCarrier().pendingLaunch).toBeDefined();
    finishStop(); // A's drain ends: its own launch now waits behind Y's build
    for (let i = 0; i < 50; i++) await Promise.resolve();
    const w = relaunch(opts({ maxRecordingTime: 13 })); // W opens on top of Y's claim
    for (const gate of gates.splice(0)) gate();
    // Bounded: a regression is a deadlock, which must fail fast and by name, not by the test runner's 30 s timeout.
    const settled = Promise.all([y, w, a]);
    const deadline = new Promise<'deadlock'>((resolve) =>
      setTimeout(() => resolve('deadlock'), 3000),
    );
    const result = await Promise.race([settled, deadline]);
    expect(result).not.toBe('deadlock');
    const [ry, rw, ra] = result as Bugsee[];
    live.push(ry as Bugsee, rw as Bugsee, ra as Bugsee);
    expect(ry?.getLaunchOptions()[BugseeOption.Duration]).toBe(12);
    expect(rw?.getLaunchOptions()[BugseeOption.Duration]).toBe(13);
    expect(ra).toBe(rw); // A's launch is the repeat of W's client (the last to build)
    expect(getCarrier().relaunchClaim).toBeUndefined();
    const laterSettled = launch('tok', opts()); // and the page's later launches are not stuck
    const later = await Promise.race([
      laterSettled,
      new Promise<'stuck'>((resolve) => setTimeout(() => resolve('stuck'), 3000)),
    ]);
    expect(later).not.toBe('stuck');
    live.push(later as Bugsee);
    expect(later).toBe(getCarrier().client);
  });

  it('launch(undefined) while the relaunch still waits for a launch in flight (claim open, no client to hand back yet) waits, it is not answered disabled (#326)', async () => {
    const inFlight = launch('tok', opts());
    const relaunching = relaunch(opts({ maxRecordingTime: 15 }));
    expect(getCarrier().relaunchClaim?.previous).toBeUndefined(); // still waiting on the launch in flight: nothing being stopped yet
    const plainError = vi.fn();
    const plain = launch(undefined as unknown as string, opts({ onError: plainError }));
    const first = await inFlight;
    const [r, p] = await Promise.all([relaunching, plain]);
    live.push(first, r);
    expect(p).toBe(r); // it waited for the relaunch and is the warned repeat
    expect(String(plainError.mock.calls[0]?.[0])).toContain('called more than once');
    expect(plainError.mock.calls.some((c) => String(c[0]).includes('app token is missing'))).toBe(
      false,
    );
  });

  it('a plain launch() made while a launch is still in flight, with a relaunch behind it, also waits for the relaunch (#326)', async () => {
    const inFlight = launch('tok', opts());
    const relaunching = relaunch(opts({ maxRecordingTime: 15 }));
    const plain = launch('tok', opts({ maxRecordingTime: 30 }));
    const first = await inFlight;
    const [r, p] = await Promise.all([relaunching, plain]);
    live.push(r);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(p).toBe(r);
    expect(r.getLaunchOptions()[BugseeOption.Duration]).toBe(15);
  });

  it('a relaunch that fails releases its claim: the plain launch that waited builds its own client (#326)', async () => {
    live.push(await launch('tok', opts()));
    const failing = opts({ maxRecordingTime: 15 });
    const arm = failsAfterClaim(failing);
    const relaunching = relaunch(failing);
    arm(); // the relaunch's launch breaks once the old client is gone
    const plain = launch('tok', opts({ maxRecordingTime: 30 }));
    await expect(relaunching).rejects.toThrow('no idb');
    const p = await plain;
    live.push(p);
    expect(p.getStatus()).toBe(BugseeStatus.Launched);
    expect(p.getLaunchOptions()[BugseeOption.Duration]).toBe(30);
    expect(getCarrier().relaunchClaim).toBeUndefined();
  });

  it('records the build as in flight while it runs, clears it when it settles, and ignores a repeat launch', async () => {
    const building = launch('tok', opts());
    expect(getCarrier().pendingLaunch).toBeDefined();
    live.push(await building);
    expect(getCarrier().pendingLaunch).toBeUndefined();
    const repeat = launch('tok', opts());
    expect(getCarrier().pendingLaunch).toBeUndefined(); // the singleton exists: nothing is being built
    await repeat;
  });
});

describe('the deferred BlackoutStarted of startInBlackout', () => {
  // The client is not handed back until launch() returns, so a Launching listener reaches it the way a service
  // manifest does: the container is the client itself at runtime.
  const withClientRef = () => {
    const carrier = {};
    const ref: { client?: Bugsee } = {};
    contributeServiceManifest((registrar) => {
      ref.client = registrar as unknown as Bugsee;
    }, carrier);
    return { carrier, ref };
  };

  it('a Launching listener that ends the blackout still hears Started before Ended', async () => {
    const { carrier, ref } = withClientRef();
    const seen: string[] = [];
    await track(
      'tok',
      opts({
        carrier,
        startInBlackout: true,
        lifecycleEventsListener: (type) => {
          seen.push(type);
          if (type === LifecycleEvents.Launching) {
            ref.client?.endBlackout();
          }
        },
      }),
    );
    expect(seen).toEqual([
      LifecycleEvents.Launching,
      LifecycleEvents.BlackoutStarted,
      LifecycleEvents.BlackoutEnded,
      LifecycleEvents.Launched,
    ]);
  });

  it('a client stopped by a Launching listener does not announce BlackoutStarted', async () => {
    const { carrier, ref } = withClientRef();
    const seen: string[] = [];
    await track(
      'tok',
      opts({
        carrier,
        startInBlackout: true,
        lifecycleEventsListener: (type) => {
          seen.push(type);
          if (type === LifecycleEvents.Launching) {
            void ref.client?.stop();
          }
        },
      }),
    );
    expect(seen).not.toContain(LifecycleEvents.BlackoutStarted);
  });

  it('is announced once, after Launched, when nothing interferes', async () => {
    const seen: string[] = [];
    await track(
      'tok',
      opts({ startInBlackout: true, lifecycleEventsListener: (t) => seen.push(t) }),
    );
    expect(seen).toEqual([
      LifecycleEvents.Launching,
      LifecycleEvents.Launched,
      LifecycleEvents.BlackoutStarted,
    ]);
  });
});

describe('scheduler (#519)', () => {
  it('defaults to the background scheduler: deferrable work can leave the interaction task', async () => {
    const client = await track('tok', opts());
    const scheduler = client.getService(SchedulerToken);
    expect(typeof scheduler.postBackground).toBe('function');
    expect(typeof scheduler.yield).toBe('function');
  });

  it("the default scheduler reads the document the launch watches: an injected document, else the injected window's", async () => {
    const hiddenDoc = { visibilityState: 'hidden' } as unknown as Document;
    const viaDocument = await track('tok', opts({ document: hiddenDoc }));
    const ran = vi.fn();
    (viaDocument.getService(SchedulerToken).postBackground as (cb: () => void) => void)(ran);
    expect(ran).toHaveBeenCalledTimes(1); // hidden: run at once
    await viaDocument.stop();

    const win = { ...fakeTarget().target, document: hiddenDoc } as unknown as Window;
    const viaWindow = await track('tok', opts({ window: win }));
    const ran2 = vi.fn();
    (viaWindow.getService(SchedulerToken).postBackground as (cb: () => void) => void)(ran2);
    expect(ran2).toHaveBeenCalledTimes(1);

    // A window whose `document` throws reads as no document (visible): the launch is not failed by it.
    await viaWindow.stop();
    const broken = {
      ...fakeTarget().target,
      get document(): never {
        throw new Error('torn down');
      },
    } as unknown as Window;
    const viaBroken = await track('tok', opts({ window: broken }));
    expect(typeof viaBroken.getService(SchedulerToken).postBackground).toBe('function');
  });

  it('an injected scheduler is used as it is (the application owns its timers)', async () => {
    const injected = { setInterval: () => 'h', clearInterval: () => undefined };
    const client = await track('tok', opts({ scheduler: injected }));
    expect(client.getService(SchedulerToken)).toBe(injected);
  });
});
