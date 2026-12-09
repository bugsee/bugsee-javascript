import type { Bugsee as RendererBugsee } from '@bugsee/browser';
import { BlackoutToken, CaptureStoreToken, createBlackoutState } from '@bugsee/core';
import type { Bugsee } from '@bugsee/node';
import { resetProcessTracker } from '@bugsee/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CrashReporterStartOptions, installNativeCrashReporter } from './crash-reporter';
import { launchMain } from './launch-main';
import { launchRenderer } from './launch-renderer';
import type { IpcMainListener } from './main-receiver';
import {
  BUGSEE_BRIDGE_KEY,
  BUGSEE_HELLO_CHANNEL,
  BUGSEE_STREAM_CHANNEL,
  registerBugseePreload,
} from './preload-bridge';

// Review round 19, item 6: a public call never throws into the host because of a hostile ARGUMENT (`null`, a revoked Proxy, a
// throwing getter, a Symbol, a number). `launchMain(token, null)`, `launchRenderer(token, <revoked>)`, `registerBugseePreload(null)`
// and `installNativeCrashReporter(null)` all threw synchronously. A bad options argument is now ignored (the call goes on with its
// defaults), what of it cannot be read is told to its own `onError` once, and the client still launches.

// The renderer tests fake @bugsee/browser's launch through the `launch` seam; a hostile options argument cannot carry the seam, and this
// node test has no DOM for the real one, so the same fake stands in for `launchCore` itself (everything in launchRenderer stays real).
const browserLaunch = vi.hoisted(() => ({
  calls: [] as Array<{ token: string; options: unknown }>,
}));
vi.mock('@bugsee/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/browser')>();
  const { BlackoutToken: blackoutToken, createBlackoutState: blackoutState } = await import(
    '@bugsee/core'
  );
  return {
    ...actual,
    launchCore: async (token: string, options: unknown) => {
      browserLaunch.calls.push({ token, options });
      const blackout = blackoutState();
      let launched = true;
      const client = {
        stop: async () => {
          launched = false;
          return true;
        },
        getService: (t: unknown) => (t === blackoutToken ? blackout : undefined),
        isLaunched: () => launched,
        startBlackout: () => {},
        endBlackout: () => {},
        emitLifecycleEvent: () => {},
      };
      return { client, internals: undefined };
    },
  };
});

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const allGettersThrow = (): object =>
  new Proxy(
    {},
    {
      get() {
        throw new Error('hostile getter');
      },
      has() {
        throw new Error('hostile has');
      },
      ownKeys() {
        throw new Error('hostile ownKeys');
      },
    },
  );

const HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['undefined', () => undefined],
  ['a revoked Proxy', revoked],
  ['an object whose every getter throws', allGettersThrow],
  ['a Symbol', () => Symbol('options')],
  ['a number', () => 42],
  // Round 20: an own `__proto__` key (JSON.parse makes one) that is a revoked Proxy REPLACED the read options' prototype.
  [
    'an own `__proto__` that is a revoked Proxy',
    () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
  ],
];

/** `base` plus an enumerable `key` whose getter throws. */
const withThrowingKey = <T extends object>(base: T, key: string): T =>
  Object.defineProperty(base, key, {
    enumerable: true,
    get() {
      throw new Error(`hostile ${key}`);
    },
  });

type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};
const proc = (globalThis as unknown as { process: UnhandledHost }).process;
const unhandled: unknown[] = [];
const listen = (reason: unknown): void => void unhandled.push(reason);
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

const RENDERER_SLOT = Symbol.for('bugsee.electron.renderer');
const stoppers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(stoppers.splice(0).map((stop) => stop()));
  delete (globalThis as unknown as Record<symbol, unknown>)[RENDERER_SLOT];
  resetProcessTracker();
  proc.off('unhandledRejection', listen);
  unhandled.length = 0;
});

function fakeIpcMain() {
  const listeners = new Map<string, IpcMainListener>();
  return {
    ipcMain: {
      on: vi.fn((c: string, l: IpcMainListener) => listeners.set(c, l)),
      removeListener: vi.fn((c: string) => listeners.delete(c)),
    },
    has: (c: string) => listeners.has(c),
  };
}

/** The node launch seam, faked (what launch-main.test.ts uses): a client with a store, a blackout and stop/flush. */
function fakeNodeLaunch() {
  const blackout = createBlackoutState();
  const store = { add: vi.fn(), retireLane: vi.fn() };
  const client = {
    getService: (token: unknown) =>
      token === CaptureStoreToken ? store : token === BlackoutToken ? blackout : undefined,
    addDetectionProvider: vi.fn(),
    noteDroppedUpstream: vi.fn(),
    stop: vi.fn(() => Promise.resolve(true)),
    flush: vi.fn(() => Promise.resolve(true)),
  } as unknown as Bugsee;
  const launch = vi.fn(() => ({
    client,
    internals: { baseUrl: 'https://api.test', api: { sessionId: 'sess-1' } },
  }));
  return { launch: launch as never, client };
}

describe('launchMain: a hostile options argument', () => {
  it.each(
    HOSTILE,
  )('%s: no throw; the main process launches (real node launch) with the defaults', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    let client: Bugsee | undefined;
    expect(() => {
      client = launchMain('tok', make() as never);
    }).not.toThrow();
    if (client !== undefined) stoppers.push(() => (client as Bugsee).stop(0));
    expect(client?.isLaunched()).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('a throwing getter: that option is ignored, onError is told ONCE naming it, the rest applies', () => {
    const ipc = fakeIpcMain();
    const f = fakeNodeLaunch();
    const onError = vi.fn();
    const client = launchMain(
      'tok',
      withThrowingKey({ ipcMain: ipc.ipcMain, launch: f.launch, onError }, 'crashReporterExtra'),
    );
    expect(client).toBe(f.client);
    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(true); // the readable ipcMain is wired
    expect(ipc.has(BUGSEE_HELLO_CHANNEL)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'launchMain: ignoring options that cannot be read: `crashReporterExtra`',
    );
  });

  it.each([
    ['absent', undefined],
    ['a revoked Proxy', revoked()],
    ['an object without on/removeListener', {}],
    ['an object with `on` alone', { on: () => {} }],
    ['an object with `removeListener` alone', { removeListener: () => {} }],
    ['a number', 42],
  ])('an ipcMain that is %s: no throw; told ONCE; the main process still launches, stop still works', async (_n, ipcMain) => {
    const f = fakeNodeLaunch();
    const onError = vi.fn();
    let client: Bugsee | undefined;
    expect(() => {
      client = launchMain('tok', { ipcMain: ipcMain as never, launch: f.launch, onError });
    }).not.toThrow();
    expect(client).toBe(f.client);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'launchMain: `ipcMain` is missing or unusable: renderer capture is not received',
    );
    await expect((client as Bugsee).stop(0)).resolves.toBe(true);
    expect(() => (client as Bugsee).flush(0)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1); // the inert channel's own stop/flush tell nothing more
  });

  it('a crashReporter whose start throws is told to onError, never thrown out of launchMain', () => {
    const ipc = fakeIpcMain();
    const f = fakeNodeLaunch();
    const onError = vi.fn();
    const boom = new Error('start');
    expect(() =>
      launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        onError,
        crashReporter: {
          start: () => {
            throw boom;
          },
          getCrashesDirectory: () => '/tmp/never-read',
        },
      }),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
  });
});

describe('launchRenderer: a hostile options argument', () => {
  it.each(
    HOSTILE,
  )('%s: no throw, no rejection; the renderer launches (real browser launch) with the defaults', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    let pending: Promise<RendererBugsee> | undefined;
    expect(() => {
      pending = launchRenderer('tok', make() as never);
    }).not.toThrow();
    const client = await (pending as Promise<RendererBugsee>);
    stoppers.push(() => client.stop(0));
    expect(client.isLaunched()).toBe(true);
    // launched through the browser launch, with the renderer's own streaming store injected (the defaults' wiring)
    expect(browserLaunch.calls).toHaveLength(1);
    expect(browserLaunch.calls[0]?.token).toBe('tok');
    expect(
      (browserLaunch.calls[0]?.options as { captureStore?: unknown }).captureStore,
    ).toBeDefined();
    browserLaunch.calls.length = 0;
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('a throwing getter: told ONCE naming it; the readable launch seam applies', async () => {
    const onError = vi.fn();
    const blackout = createBlackoutState();
    const client = {
      stop: () => Promise.resolve(true),
      getService: (token: unknown) => (token === BlackoutToken ? blackout : undefined),
      isLaunched: () => true,
      startBlackout: () => {},
      endBlackout: () => {},
      emitLifecycleEvent: () => {},
    } as unknown as RendererBugsee;
    const launch = vi.fn(async () => ({ client, internals: undefined }));
    const bridge = { post: vi.fn(), sendHello: vi.fn(), onControl: vi.fn(() => () => {}) };
    const launched = await launchRenderer(
      'tok',
      withThrowingKey({ launch: launch as never, bridge, onError }, 'onSessionId'),
    );
    expect(launched).toBe(client);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(bridge.sendHello).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'launchRenderer: ignoring options that cannot be read: `onSessionId`',
    );
  });
});

describe('registerBugseePreload: a hostile argument', () => {
  const fakeElectron = () => {
    const exposed = new Map<string, unknown>();
    const contextBridge = {
      exposeInMainWorld: vi.fn((key: string, api: unknown) => exposed.set(key, api)),
    };
    const ipcRenderer = { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
    return { contextBridge, ipcRenderer, exposed };
  };

  it.each(HOSTILE)('%s: no throw (nothing to register with)', (_n, make) => {
    expect(() => registerBugseePreload(make() as never)).not.toThrow();
  });

  it.each(
    HOSTILE,
  )('a hostile contextBridge or ipcRenderer (%s): no throw, nothing exposed', (_n, make) => {
    const e = fakeElectron();
    expect(() =>
      registerBugseePreload({ contextBridge: make() as never, ipcRenderer: e.ipcRenderer }),
    ).not.toThrow();
    expect(() =>
      registerBugseePreload({ contextBridge: e.contextBridge, ipcRenderer: make() as never }),
    ).not.toThrow();
    expect(e.contextBridge.exposeInMainWorld).not.toHaveBeenCalled();
  });

  it.each([
    ['`send` alone', { send: () => {} }],
    ['`on` alone', { on: () => {} }],
  ])('an ipcRenderer with %s: nothing exposed', (_n, ipcRenderer) => {
    const e = fakeElectron();
    registerBugseePreload({ contextBridge: e.contextBridge, ipcRenderer: ipcRenderer as never });
    expect(e.contextBridge.exposeInMainWorld).not.toHaveBeenCalled();
  });

  it('a throwing exposeInMainWorld (contextIsolation off) is contained', () => {
    const e = fakeElectron();
    e.contextBridge.exposeInMainWorld.mockImplementation(() => {
      throw new Error('contextBridge API can only be used when contextIsolation is enabled');
    });
    expect(() => registerBugseePreload(e)).not.toThrow();
  });

  it.each([
    'channel',
    'helloChannel',
    'controlChannel',
    'key',
  ])('a throwing `%s` getter: that override is ignored (the default applies), the bridge is still exposed', (field) => {
    const e = fakeElectron();
    registerBugseePreload(withThrowingKey({ ...e }, field));
    expect(e.contextBridge.exposeInMainWorld).toHaveBeenCalledTimes(1);
    expect(e.exposed.has(BUGSEE_BRIDGE_KEY)).toBe(true);
    const bridge = e.exposed.get(BUGSEE_BRIDGE_KEY) as {
      post(raw: string): void;
      sendHello(raw: string): void;
    };
    bridge.post('x');
    bridge.sendHello('h');
    expect(e.ipcRenderer.send).toHaveBeenCalledWith(BUGSEE_STREAM_CHANNEL, 'x');
    expect(e.ipcRenderer.send).toHaveBeenCalledWith(BUGSEE_HELLO_CHANNEL, 'h');
  });

  it('each option is read ONCE', () => {
    const e = fakeElectron();
    const reads = new Map<string | symbol, number>();
    const options = new Proxy(
      { ...e, channel: 'c', key: 'k' },
      {
        get(target, key, receiver) {
          reads.set(key, (reads.get(key) ?? 0) + 1);
          return Reflect.get(target, key, receiver);
        },
      },
    );
    registerBugseePreload(options);
    for (const [key, count] of reads) expect([key, count]).toEqual([key, 1]);
    expect(reads.get('ipcRenderer')).toBe(1);
  });
});

describe('installNativeCrashReporter: a hostile argument', () => {
  it.each(HOSTILE)('%s: no throw', (_n, make) => {
    expect(() => installNativeCrashReporter(make() as never)).not.toThrow();
  });

  it('a throwing getter: ignored, told ONCE; the reporter still starts, correlated', () => {
    const starts: CrashReporterStartOptions[] = [];
    const onError = vi.fn();
    installNativeCrashReporter(
      withThrowingKey(
        {
          crashReporter: { start: (o: CrashReporterStartOptions) => void starts.push(o) },
          appToken: 'tok',
          sessionId: 's1',
          onError,
        },
        'extra',
      ),
    );
    expect(starts).toHaveLength(1);
    expect(starts[0]).toEqual({
      uploadToServer: false,
      extra: { session_id: 's1', app_token: 'tok' },
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'installNativeCrashReporter: ignoring options that cannot be read: `extra`',
    );
  });

  it('a crashReporter that cannot start (absent, hostile, throwing) is told to onError, never thrown', () => {
    for (const crashReporter of [
      undefined,
      revoked(),
      {
        start: () => {
          throw new Error('start');
        },
      },
    ]) {
      const onError = vi.fn();
      expect(() =>
        installNativeCrashReporter({
          crashReporter: crashReporter as never,
          appToken: 'tok',
          sessionId: 's',
          onError,
        }),
      ).not.toThrow();
      expect(onError).toHaveBeenCalledTimes(1);
    }
  });

  it('hostile extra / startOptions VALUES are contained and told', () => {
    const onError = vi.fn();
    const start = vi.fn();
    installNativeCrashReporter({
      crashReporter: { start },
      appToken: 'tok',
      sessionId: 's',
      extra: revoked() as never,
      onError,
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
