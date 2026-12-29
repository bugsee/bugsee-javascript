import { EventEmitter } from 'node:events';
import type { SystemEvent, TraceProducer, TraceSink } from '@bugsee/capture';
import {
  BlackoutToken,
  CaptureDataEntryBase,
  CaptureStoreToken,
  createBlackoutState,
  createReportingRequest,
  InterceptorBase,
  openCarrierRelaunchClaim,
} from '@bugsee/core';
import type { Bugsee, BugseeLaunchOptions } from '@bugsee/node';
import { resetProcessTracker } from '@bugsee/node';
import { EventName } from '@bugsee/protocol';
import {
  electronApplicationTrackerFor,
  electronDisplayTrackerFor,
  electronPowerTrackerFor,
  electronProcessTrackerFor,
} from '@bugsee/trackers/electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type LaunchMainOptions, launchMain } from './launch-main';
import type { IpcMainEventLike, IpcMainListener } from './main-receiver';
import { encodePixelVideo } from './pixel-video-controller';
import {
  BUGSEE_CONTROL_CHANNEL,
  BUGSEE_HELLO_CHANNEL,
  BUGSEE_STREAM_CHANNEL,
} from './preload-bridge';
import { decodeControl, encodeHello, encodeStreamEntry } from './protocol';
import type { VideoCaptureSource } from './video-capture';

// Wraps (never replaces) the registry accessor so a launch-level test can prove launchMain builds its tracker THROUGH it
// (mutating launchMain to `new ElectronProcessTracker(...)` makes the spy go uncalled). Behaviour is untouched.
vi.mock('@bugsee/trackers/electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/trackers/electron')>();
  return {
    ...actual,
    electronProcessTrackerFor: vi.fn(actual.electronProcessTrackerFor),
    electronPowerTrackerFor: vi.fn(actual.electronPowerTrackerFor),
    electronDisplayTrackerFor: vi.fn(actual.electronDisplayTrackerFor),
    electronApplicationTrackerFor: vi.fn(actual.electronApplicationTrackerFor),
  };
});

afterEach(() => {
  resetProcessTracker(); // the node tracker is a process singleton: a test's fake scheduler must not leak
});

function fakeIpcMain() {
  const listeners = new Map<string, IpcMainListener>();
  return {
    ipcMain: {
      on: vi.fn((c: string, l: IpcMainListener) => listeners.set(c, l)),
      removeListener: vi.fn((c: string) => listeners.delete(c)),
    },
    emit: (c: string, e: IpcMainEventLike, raw: unknown) => listeners.get(c)?.(e, raw),
    has: (c: string) => listeners.has(c),
  };
}

/** A fake renderer webContents sender that records the control it receives DOWN. */
function fakeSender(id = 1) {
  const sent: Array<{ channel: string; raw: string }> = [];
  return { id, send: vi.fn((channel: string, raw: string) => sent.push({ channel, raw })), sent };
}

/** A fake node launch: a client that resolves a recording store from getService + stop/flush spies. */
function fakeLaunch(options: { internals?: boolean } = {}) {
  const added: unknown[] = [];
  const stop = vi.fn(() => Promise.resolve(true));
  const flush = vi.fn(() => Promise.resolve(true));
  const retireLane = vi.fn();
  const store = { add: (e: unknown) => added.push(e), retireLane };
  const blackout = createBlackoutState();
  const client = {
    getService: vi.fn((token: unknown) => {
      if (token === CaptureStoreToken) return store;
      if (token === BlackoutToken) return blackout;
      return undefined;
    }),
    // The real client has this (client.ts:493); the fake lacked it, which is why wiring the detection
    // provider surfaced here rather than in production.
    addDetectionProvider: vi.fn(),
    noteDroppedUpstream: vi.fn(), // internal (asInternalClient): the per-window budget's drops go to main's flood control
    stop,
    flush,
  } as unknown as Bugsee;
  const internals =
    options.internals === false
      ? undefined
      : { baseUrl: 'https://api.test', api: { sessionId: 'sess-xyz' } };
  let received: { appToken: string; options: BugseeLaunchOptions } | undefined;
  const launch = vi.fn((appToken: string, launchOptions: BugseeLaunchOptions) => {
    received = { appToken, options: launchOptions };
    return { client, internals };
  });
  return {
    launch: launch as never,
    client,
    blackout,
    stop,
    flush,
    added,
    retireLane,
    get received() {
      return received;
    },
  };
}

describe('launchMain', () => {
  it('a missing app token reports once, returns a disabled client and arms nothing (no launch, no receiver)', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const onError = vi.fn();
    const client = launchMain(undefined as unknown as string, {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      onError,
      carrier: {},
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/app token is missing/);
    expect(client.isLaunched()).toBe(false);
    expect(f.received).toBeUndefined();
    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(false);
  });

  it('a missing app token while a relaunch owns an empty slot (no client to hand back) is still the disabled client (#326)', () => {
    const carrier = {};
    const { release } = openCarrierRelaunchClaim(carrier);
    const f = fakeLaunch();
    const onError = vi.fn();
    const client = launchMain(undefined as unknown as string, {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      onError,
      carrier,
    });
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/app token is missing/);
    expect(client.isLaunched()).toBe(false);
    expect(f.received).toBeUndefined();
    release();
  });

  it('hands node launch a GUARDED onError: a throwing or rejecting application sink is contained wherever it is called', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      let told = 0;
      // plain functions: a `vi.fn` would attach its own handlers to the promise it returns
      const sinks = [
        (): void => {
          told++;
          throw new Error('sink throws');
        },
        async (): Promise<void> => {
          told++;
          throw new Error('sink rejects');
        },
      ];
      for (const onError of sinks) {
        const ipc = fakeIpcMain();
        const f = fakeLaunch();
        launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, onError, carrier: {} });
        const handed = f.received?.options.onError;
        expect(handed).toBeTypeOf('function');
        expect(handed).not.toBe(onError);
        expect(() => handed?.(new Error('x'))).not.toThrow();
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(told).toBe(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('runs node launch (options minus ipcMain/launch) and starts the receiver on the stream channel', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      appVersion: '1.2.3',
    });

    expect(client).toBe(f.client);
    expect(f.received?.appToken).toBe('tok');
    expect(f.received?.options.appVersion).toBe('1.2.3');
    expect('ipcMain' in (f.received?.options ?? {})).toBe(false);
    expect('launch' in (f.received?.options ?? {})).toBe(false);
    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(true);
  });

  it("merges a renderer's streamed entry into the main store (resolved via getService)", () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });

    const wire = encodeStreamEntry({
      type: 'log' as never,
      seq: 1,
      timestamp: 9,
      mono: 0,
      timeOrigin: 0,
      redacted: false,
      payload: '{"m":1}',
    });
    ipc.emit(BUGSEE_STREAM_CHANNEL, {}, wire);

    expect(f.added).toEqual([{ type: 'log', timestamp: 9, serialized: '{"m":1}' }]);
  });

  it('stopping the client removes the IPC listeners, broadcasts stop, AND calls node stop', async () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const client = launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    // A renderer registers via hello so the stop broadcast has a target.
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    r.sent.length = 0;

    await client.stop();

    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(false); // receiver stopped
    expect(ipc.has(BUGSEE_HELLO_CHANNEL)).toBe(false); // control listener removed
    expect(r.sent.map((m) => decodeControl(m.raw)?.command)).toEqual(['stop']); // renderer told to stop
    expect(f.stop).toHaveBeenCalledTimes(1); // original node stop still runs
  });

  describe('a window that is gone retires its replay lane in the main store', () => {
    it('retires the lane named by the window id, when its renderer process is gone', () => {
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      const handlers = new Map<string, (...args: never[]) => void>();
      const app = {
        on: (event: string, listener: (...args: never[]) => void) => handlers.set(event, listener),
      };
      launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, app } as never);
      const r = fakeSender(7);
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
      handlers.get('render-process-gone')?.(
        {} as never,
        { id: 7 } as never,
        { reason: 'crashed' } as never,
      );
      expect(f.retireLane).toHaveBeenCalledWith('7');
    });
  });

  describe('a visual reset of one window (per-window lanes)', () => {
    const setup = () => {
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      let now = 0;
      launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        clock: { wallNow: () => now, monotonicNow: () => now },
      } as never);
      const a = fakeSender(1);
      const b = fakeSender(2);
      for (const r of [a, b]) {
        ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
        r.sent.length = 0;
      }
      const reset = (lane?: string): void =>
        (
          f.received?.options as unknown as { onVisualReset: (lane?: string) => void }
        ).onVisualReset(lane);
      return { a, b, reset, at: (t: number) => (now = t) };
    };
    const asked = (r: { sent: Array<{ raw: string }> }) =>
      r.sent.map((m) => decodeControl(m.raw)?.command);

    it('restarts only the window whose lane lost its bases', () => {
      const { a, b, reset } = setup();
      reset('2');
      expect(asked(a)).toEqual([]);
      expect(asked(b)).toEqual(['checkout']);
    });

    it('paces each window on its own: window 2 backing off does not delay window 1', () => {
      const { a, b, reset, at } = setup();
      reset('2');
      at(1_000);
      reset('2'); // inside window 2's quiet period
      reset('1'); // window 1 has never asked
      expect(asked(b)).toEqual(['checkout']);
      expect(asked(a)).toEqual(['checkout']);
    });

    it('a window with no registered renderer spends no budget and asks nobody', () => {
      const { a, b, reset } = setup();
      reset('99');
      expect([...asked(a), ...asked(b)]).toEqual([]);
    });

    it('a reset of a window that has not registered yet leaves its budget unspent', () => {
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      let now = 0;
      launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        clock: { wallNow: () => now, monotonicNow: () => now },
      } as never);
      const reset = (lane: string): void =>
        (
          f.received?.options as unknown as { onVisualReset: (lane?: string) => void }
        ).onVisualReset(lane);
      reset('9'); // window 9 is not there yet
      now = 1_000;
      const late = fakeSender(9);
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: late }, encodeHello());
      late.sent.length = 0;
      reset('9'); // inside what would have been the quiet period had the first call spent it
      expect(asked(late)).toEqual(['checkout']);
    });

    it('an unkeyed reset still asks every renderer', () => {
      const { a, b, reset } = setup();
      reset();
      expect(asked(a)).toEqual(['checkout']);
      expect(asked(b)).toEqual(['checkout']);
    });

    it("hands the lane to the caller's own callback", () => {
      const own = vi.fn();
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, onVisualReset: own } as never);
      (f.received?.options as unknown as { onVisualReset: (lane?: string) => void }).onVisualReset(
        '5',
      );
      expect(own).toHaveBeenCalledWith('5');
    });
  });

  describe('a visual reset in the main store (every replay base shed under the byte cap)', () => {
    const setup = (over: Record<string, unknown> = {}) => {
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      let now = 0;
      launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        clock: { wallNow: () => now, monotonicNow: () => now },
        ...over,
      } as never);
      const r = fakeSender();
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
      r.sent.length = 0;
      const reset = (): void =>
        (f.received?.options as unknown as { onVisualReset: () => void }).onVisualReset();
      return { f, r, reset, at: (t: number) => (now = t) };
    };

    it('asks every renderer to restart its replay recorder', () => {
      const { r, reset } = setup();
      reset();
      expect(r.sent.map((m) => decodeControl(m.raw)?.command)).toEqual(['checkout']);
    });

    it('a reset while no renderer is registered spends none of the budget, so the first renderer is not made to wait', () => {
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      let now = 0;
      launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        clock: { wallNow: () => now, monotonicNow: () => now },
      } as never);
      const reset = (): void =>
        (f.received?.options as unknown as { onVisualReset: () => void }).onVisualReset();
      reset(); // nobody to tell
      now = 1_000;
      const r = fakeSender();
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
      r.sent.length = 0;
      reset(); // inside what would have been the quiet period
      expect(r.sent.map((m) => decodeControl(m.raw)?.command)).toEqual(['checkout']);
    });

    it('is paced: a reset inside the quiet period asks nothing, a later one asks again (backing off)', () => {
      const { r, reset, at } = setup();
      reset();
      at(1_000);
      reset();
      expect(r.sent).toHaveLength(1);
      at(5_000);
      reset();
      expect(r.sent).toHaveLength(2);
      at(10_000); // the interval doubled to 10 s
      reset();
      expect(r.sent).toHaveLength(2);
      at(15_000);
      reset();
      expect(r.sent).toHaveLength(3);
    });

    it("still calls the caller's own onVisualReset", () => {
      const own = vi.fn();
      const { reset } = setup({ onVisualReset: own });
      reset();
      expect(own).toHaveBeenCalledTimes(1);
    });

    it('a throwing caller callback neither stops the restart nor escapes', () => {
      const { r, reset } = setup({
        onVisualReset: () => {
          throw new Error('host broke');
        },
      });
      expect(reset).not.toThrow();
      expect(r.sent.map((m) => decodeControl(m.raw)?.command)).toEqual(['checkout']);
    });

    it('does nothing once the client is stopped (control is released)', async () => {
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      const client = launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch } as never);
      const r = fakeSender();
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
      await client.stop();
      r.sent.length = 0;
      (f.received?.options as unknown as { onVisualReset: () => void }).onVisualReset();
      expect(r.sent).toEqual([]);
    });
  });

  it('replies to a renderer hello with the owner session id (the handshake)', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    expect(r.sent[0]?.channel).toBe(BUGSEE_CONTROL_CHANNEL);
    expect(decodeControl((r.sent[0] as { raw: string }).raw)).toEqual({
      command: 'session',
      sessionId: 'sess-xyz',
      blackout: false, // main's blackout state rides every handshake reply
      // the names main writes itself ride it too, so renderers do not write a second one (C22): only its own V8 heap here
      hostOwnedTraces: ['ram_js_heap_total', 'ram_js_heap_used', 'ram_js_heap_free'],
    });
  });

  describe('the handshake declares only the trace names main actually writes (C22)', () => {
    const declared = (
      over: Partial<Parameters<typeof launchMain>[1]> = {},
    ): string[] | undefined => {
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, ...over } as never);
      const r = fakeSender();
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
      return decodeControl((r.sent[0] as { raw: string }).raw)?.hostOwnedTraces;
    };
    const HEAP = ['ram_js_heap_total', 'ram_js_heap_used', 'ram_js_heap_free'];
    const screen = Object.assign(
      new (class {
        on() {}
        removeListener() {}
      })(),
      {
        getAllDisplays: () => [],
      },
    );
    const video = { source: { start() {}, stop() {}, clear() {}, snapshot: async () => [] } };

    it('displays only with a screen; capture only with pixel video; the heap by default', () => {
      expect(declared({ screen } as never)?.sort()).toEqual([...HEAP, 'displays'].sort());
      expect(declared({ video } as never)?.sort()).toEqual([...HEAP, 'capture'].sort());
      expect(declared({ screen, video } as never)?.sort()).toEqual(
        [...HEAP, 'displays', 'capture'].sort(),
      );
    });

    it('ram_js_heap_* is declared from the ACTUAL producers: a caller set WITH a v8-heap producer (createNodeSystemTraceProducers()) still owns it, one without does not', () => {
      const named = (name: string) => ({ name, start() {}, stop() {} });
      expect(declared({ systemTraceProducers: [], screen } as never)).toEqual(['displays']);
      expect(declared({ systemTraceProducers: [named('cpu')], screen } as never)).toEqual([
        'displays',
      ]);
      expect(
        declared({
          systemTraceProducers: [named('cpu'), named('v8-heap')],
          screen,
        } as never)?.sort(),
      ).toEqual([...HEAP, 'displays'].sort());
    });

    it('a legacy systemMetricsSampler or captureSystemTraces:false (or a non-boolean, which is off) means main writes none of them', () => {
      expect(declared({ systemMetricsSampler: () => [], screen, video } as never)).toEqual([]);
      expect(declared({ captureSystemTraces: false, screen, video } as never)).toEqual([]);
      expect(declared({ captureSystemTraces: 'yes', screen } as never)).toEqual([]);
    });
  });

  it('flushing the client broadcasts flush to renderers AND calls node flush', async () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const client = launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    r.sent.length = 0;

    await client.flush();

    expect(r.sent.map((m) => decodeControl(m.raw)?.command)).toEqual(['flush']);
    expect(f.flush).toHaveBeenCalledTimes(1);
  });

  it('starts Electron crashReporter in harvest mode (uploadToServer:false, session-correlated)', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const crashReporter = { start: vi.fn() };
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, crashReporter });
    expect(crashReporter.start).toHaveBeenCalledTimes(1);
    expect(crashReporter.start.mock.calls[0]?.[0]).toMatchObject({
      uploadToServer: false, // Bugsee harvests + bundles the dump; no direct Crashpad upload
      extra: { session_id: 'sess-xyz', app_token: 'tok' },
    });
  });

  it('forwards crashReporterExtra under the session correlation', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const crashReporter = { start: vi.fn() };
    launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      crashReporter,
      crashReporterExtra: { app_version: '2.0' },
    });
    expect(crashReporter.start.mock.calls[0]?.[0]?.extra).toEqual({
      app_version: '2.0',
      session_id: 'sess-xyz',
      app_token: 'tok',
    });
  });

  it('wires nativeCrash (source + Crashpad dump dir) into the node launch when a crashReporter is given', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const crashReporter = {
      start: vi.fn(),
      getCrashesDirectory: vi.fn(() => '/tmp/Crashpad'),
    };
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, crashReporter });

    const opts = f.received?.options as BugseeLaunchOptions;
    expect(opts.nativeCrash?.dumpDir).toBe('/tmp/Crashpad');
    expect(typeof opts.nativeCrash?.source.harvest).toBe('function');
    expect(typeof opts.nativeCrash?.source.claim).toBe('function');
  });

  it('resolves the dump dir from app.getPath("crashDumps") when crashReporter has no getCrashesDirectory (Electron 45)', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const crashReporter = { start: vi.fn() };
    const app = { on: vi.fn(), getPath: vi.fn(() => '/user/Crashpad') };
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, crashReporter, app: app as never });
    expect((f.received?.options as BugseeLaunchOptions).nativeCrash?.dumpDir).toBe(
      '/user/Crashpad',
    );
    expect(app.getPath).toHaveBeenCalledWith('crashDumps');
  });

  it('omits nativeCrash when the crashReporter exposes no crash-dumps directory', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const crashReporter = { start: vi.fn() }; // no getCrashesDirectory
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, crashReporter });
    expect((f.received?.options as BugseeLaunchOptions).nativeCrash).toBeUndefined();
  });

  it('does NOT start a crashReporter when none is provided', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    // (nothing to assert beyond no throw; covered by the absence of a crashReporter)
    expect(f.received?.appToken).toBe('tok');
  });

  it('skips the crashReporter on a repeat launch (internals undefined — installed once)', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch({ internals: false });
    const crashReporter = { start: vi.fn() };
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, crashReporter });
    expect(crashReporter.start).not.toHaveBeenCalled();
  });

  it('wires opt-in pixel video: starts the source + forwards its snapshot & encoder to node launch', async () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const source: VideoCaptureSource & { started: boolean; stopped: boolean } = {
      started: false,
      stopped: false,
      start() {
        source.started = true;
      },
      stop() {
        source.stopped = true;
      },
      clear() {},
      snapshot: vi.fn(async (now: number) => [
        // MP4-shaped (a box size, `ftyp`, a brand): the controller drops any other container
        new CaptureDataEntryBase(
          'video',
          now,
          new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4]),
        ),
      ]),
    };
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      video: { source, hasPermission: () => true },
    });
    await Promise.resolve(); // let the async permission check + start() settle
    expect(source.started).toBe(true);

    // The controller's snapshot is forwarded as a report snapshot source, and the video encoder is wired.
    const opts = f.received?.options as BugseeLaunchOptions;
    expect(opts.reportSnapshots).toHaveLength(1);
    expect(await opts.reportSnapshots?.[0]?.(5)).toHaveLength(1); // pulls the source (active)
    expect(opts.fileEncoders?.video).toBe(encodePixelVideo);
    expect('video' in (f.received?.options ?? {})).toBe(false); // stripped before node launch

    await client.stop();
    expect(source.stopped).toBe(true); // client.stop stops pixel capture
  });

  it('client.stop still runs the node stop even if an Electron cleanup step throws', async () => {
    const ipc = fakeIpcMain();
    // A malformed ipcMain whose removeListener throws — the real shutdown must still complete.
    ipc.ipcMain.removeListener = (() => {
      throw new Error('removeListener boom');
    }) as unknown as typeof ipc.ipcMain.removeListener;
    const onError = vi.fn();
    const f = fakeLaunch();
    f.stop.mockResolvedValue(false); // the node stop reports "not fully drained" — the wrapper must return it
    const client = launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, onError });

    const result = await client.stop(); // does not throw

    expect(result).toBe(false); // the wrapper returns the REAL node stop's result, not a fabricated one
    expect(f.stop).toHaveBeenCalledTimes(1); // the real node stop ALWAYS runs
    expect(onError).toHaveBeenCalled(); // the cleanup error was routed, not propagated
  });

  it('hands the replay stream encoder to the node launch, so the report splits one replay member per window', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    const opts = f.received?.options as BugseeLaunchOptions;
    const replay = opts.streamEncoders?.replay;
    expect(typeof replay?.begin).toBe('function');
    // the real encoder: a session that saw no base writes nothing
    expect(replay?.begin({ start: undefined, end: 1 }).end()).toEqual([]);
  });

  it('a stream encoder the caller passed wins over the default one', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const mine = { begin: () => ({ write: () => [], end: () => [] }) };
    launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      streamEncoders: { replay: mine },
    });
    expect((f.received?.options as BugseeLaunchOptions).streamEncoders?.replay).toBe(mine);
  });

  it('omits pixel-video wiring entirely when no video option is given', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    const opts = f.received?.options as BugseeLaunchOptions;
    expect(opts.reportSnapshots).toBeUndefined();
    expect(opts.fileEncoders).toBeUndefined();
  });

  it('wires nothing on a repeat launch (no receiver, no control) — returns the client untouched', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch({ internals: false });
    const client = launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    expect(client).toBe(f.client);
    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(false); // no second receiver
    expect(ipc.has(BUGSEE_HELLO_CHANNEL)).toBe(false); // no second control manager
    expect(client.stop).toBe(f.stop); // stop NOT re-wrapped (the first launch owns the wiring)
  });
});

describe('launchMain — renderer incidents are WIRED end to end', () => {
  // The code review found stopped renderers uploading, but nothing on the main side received or
  // submitted the forwarded incident, so renderer incidents were silently DESTROYED while the app was told
  // `{ok:true}` — strictly worse than the defect being fixed. These tests exist so that cannot recur: they
  // fail if launchMain stops passing `onReport`, or stops registering the provider that submits it.
  it('registers a detection provider that renderer incidents are submitted through', () => {
    const h = fakeLaunch();
    const { launch, client } = h;
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch });
    expect(client.addDetectionProvider).toHaveBeenCalledTimes(1);
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as {
      name: string;
    };
    expect(provider.name).toBe('electron-renderer-incident');
  });

  it('a forwarded incident reaches the provider and becomes a reporting request', () => {
    const h = fakeLaunch();
    const { launch, client } = h;
    const ipc = fakeIpcMain();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch });
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as {
      start: (c: unknown, report: (r: unknown) => void) => void;
    };
    const submitted: unknown[] = [];
    provider.start(client, (r) => submitted.push(r));

    ipc.emit(
      BUGSEE_STREAM_CHANNEL,
      {},
      JSON.stringify({
        k: 'report',
        p: {
          source: { type: 'crash', mechanism: 'uncaught' },
          report: createReportingRequest({ source: { type: 'crash' }, summary: 'renderer boom' })
            .report,
        },
        ts: 1,
      }),
    );

    expect(submitted).toHaveLength(1);
    expect(JSON.stringify(submitted[0])).toContain('renderer boom');
    // The mechanism must survive — re-filing it as a handled error is the defect the design forbids.
    expect(JSON.stringify(submitted[0])).toContain('uncaught');
  });

  it("what the per-window budget drops (10 a minute) is told to the client's flood control, with the drops its note reported", () => {
    const { launch, client } = fakeLaunch();
    const ipc = fakeIpcMain();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch });
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as { start: (c: unknown, report: (r: unknown) => void) => void };
    const submitted: unknown[] = [];
    provider.start(client, (r) => submitted.push(r));
    const incident = (fn?: number) =>
      JSON.stringify({
        k: 'report',
        p: {
          source: { type: 'error', mechanism: 'unhandledrejection' },
          report: createReportingRequest({ source: { type: 'error' }, summary: 'x' }).report,
        },
        ts: 1,
        ...(fn !== undefined ? { fn } : {}),
      });
    for (let i = 0; i < 10; i++) ipc.emit(BUGSEE_STREAM_CHANNEL, {}, incident());
    ipc.emit(BUGSEE_STREAM_CHANNEL, {}, incident(3));
    expect(submitted).toHaveLength(10);
    const noted = (client as unknown as { noteDroppedUpstream: ReturnType<typeof vi.fn> })
      .noteDroppedUpstream;
    expect(noted.mock.calls).toEqual([
      [4, 'dropping incidents a renderer window forwards beyond 10 a minute'],
    ]);
  });

  it('watches render-process-gone when an app is supplied', () => {
    const { launch } = fakeLaunch();
    const on = vi.fn();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch, app: { on } as never });
    expect(on).toHaveBeenCalledWith('render-process-gone', expect.any(Function));
  });
});

describe('launchMain — render-process-gone wiring detail', () => {
  const goneOf = (over: Partial<Parameters<typeof launchMain>[1]> = {}) => {
    const { launch, client } = fakeLaunch();
    let listener:
      | ((e: unknown, c: { id?: number }, d: { reason: string; exitCode?: number }) => void)
      | undefined;
    launchMain('tok', {
      launch,
      app: { on: (_e: string, l: never) => (listener = l) } as never,
      ipcMain: fakeIpcMain().ipcMain,
      ...over,
    });
    return { client, fire: (id: number, reason: string) => listener?.({}, { id }, { reason }) };
  };

  it('submits a gone incident through the provider (no crashReporter → no dump to claim)', async () => {
    const { client, fire } = goneOf();
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as {
      start: (c: unknown, r: (x: unknown) => void) => void;
    };
    const submitted: unknown[] = [];
    provider.start(client, (r) => submitted.push(r));
    fire(11, 'oom');
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(JSON.stringify(submitted[0])).toContain('oom');
    expect(JSON.stringify(submitted[0])).toContain('11'); // the faulting window id
  });

  it('ignores clean-exit rather than manufacturing a crash', async () => {
    const { client, fire } = goneOf();
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as {
      start: (c: unknown, r: (x: unknown) => void) => void;
    };
    const submitted: unknown[] = [];
    provider.start(client, (r) => submitted.push(r));
    fire(11, 'clean-exit');
    await new Promise((r) => setTimeout(r, 10));
    expect(submitted).toEqual([]);
  });

  it('defaults a missing webContents id to -1 rather than throwing', async () => {
    const { launch, client } = fakeLaunch();
    let listener: ((e: unknown, c: undefined, d: { reason: string }) => void) | undefined;
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch,
      app: { on: (_e: string, l: never) => (listener = l) } as never,
    });
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as {
      start: (c: unknown, r: (x: unknown) => void) => void;
    };
    const submitted: unknown[] = [];
    provider.start(client, (r) => submitted.push(r));
    expect(() => listener?.({}, undefined, { reason: 'oom' })).not.toThrow();
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
  });

  it('a non-number webContents id is reported as -1, never copied (round 22)', async () => {
    const { launch, client } = fakeLaunch();
    let listener: ((e: unknown, c: unknown, d: { reason: string }) => void) | undefined;
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch,
      app: { on: (_e: string, l: never) => (listener = l) } as never,
    });
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as {
      start: (c: unknown, r: (x: unknown) => void) => void;
    };
    const submitted: Array<{ report: Record<string, unknown> }> = [];
    provider.start(client, (r) => submitted.push(r as { report: Record<string, unknown> }));
    listener?.({}, { id: 'x'.repeat(100_000) }, { reason: 'oom' });
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]?.report.electron_window_id).toBe(-1);
  });
});

describe('launchMain — gone handling without a crashReporter', () => {
  it('uses an inert dump source for a dump-producing reason, and still submits', async () => {
    // No crashReporter → no Crashpad dir → nothing to claim. The handler must fall back to capture + reason
    // rather than failing, which exercises the inert source's harvest/claim.
    const { launch, client } = fakeLaunch();
    let listener: ((e: unknown, c: { id?: number }, d: { reason: string }) => void) | undefined;
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch,
      app: { on: (_e: string, l: never) => (listener = l) } as never,
    });
    const provider = (client.addDetectionProvider as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as {
      start: (c: unknown, r: (x: unknown) => void) => void;
    };
    const submitted: unknown[] = [];
    provider.start(client, (r) => submitted.push(r));
    listener?.({}, { id: 4 }, { reason: 'crashed' }); // a DUMP reason, so the source is consulted
    await vi.waitFor(() => expect(submitted).toHaveLength(1), { timeout: 5000 });
    expect(JSON.stringify(submitted[0])).toContain('crashed');
  }, 10_000);
});

describe('launchMain - blackout is forwarded to every renderer (privacy)', () => {
  const commands = (r: { sent: Array<{ raw: string }> }) =>
    r.sent.map((m) => decodeControl(m.raw)?.command);

  it('the main blackout starting / ending is broadcast to every registered renderer', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    const a = fakeSender(1);
    const b = fakeSender(2);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: a }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: b }, encodeHello());
    f.blackout.start();
    f.blackout.end();
    expect(commands(a)).toEqual(['session', 'blackout-start', 'blackout-end']);
    expect(commands(b)).toEqual(['session', 'blackout-start', 'blackout-end']);
  });

  it('a renderer that says hello DURING a blackout is told so in its session reply', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    f.blackout.start();
    const late = fakeSender(3);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: late }, encodeHello());
    expect(decodeControl((late.sent[0] as { raw: string }).raw)?.blackout).toBe(true);
  });

  it('stopping the client unsubscribes from the blackout (no broadcast after stop)', async () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const client = launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch });
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    await client.stop();
    r.sent.length = 0;
    f.blackout.start();
    expect(r.sent).toEqual([]);
  });

  it('gates the opt-in pixel video: the source is stopped and CLEARED when the blackout begins', async () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const calls: string[] = [];
    const source: VideoCaptureSource = {
      start: () => void calls.push('start'),
      stop: () => void calls.push('stop'),
      clear: () => void calls.push('clear'),
      snapshot: vi.fn(async () => [new CaptureDataEntryBase('video', 1, new Uint8Array([1]))]),
    };
    launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      video: { source, hasPermission: () => true },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['start']);
    f.blackout.start();
    expect(calls).toEqual(['start', 'stop', 'clear']);
    const snapshotSource = (f.received?.options.reportSnapshots ?? [])[0] as (
      now: number,
    ) => Promise<unknown[]>;
    expect(await snapshotSource(5)).toEqual([]);
    f.blackout.end();
    expect(calls).toEqual(['start', 'stop', 'clear', 'start']);
  });
});

describe('launchMain — GPU info as environment.hardware.gpu (ST6a)', () => {
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const gpuInfo = {
    gpuDevice: [
      { vendorId: 4318, deviceId: 1, active: true, vendorString: 'NVIDIA', deviceString: 'RTX' },
    ],
  };
  const extrasOf = (f: ReturnType<typeof fakeLaunch>) =>
    (f.received as { options: BugseeLaunchOptions }).options.hardwareExtras as () => unknown;
  const appWith = (getGPUInfo?: (t: 'basic') => Promise<unknown>) => ({
    on: vi.fn(),
    ...(getGPUInfo !== undefined ? { getGPUInfo } : {}),
  });

  it('a resolved getGPUInfo shows up on the NEXT environment assemble, not before', async () => {
    let resolve!: (v: unknown) => void;
    const getGPUInfo = vi.fn(() => new Promise<unknown>((r) => (resolve = r)));
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(getGPUInfo),
    });
    expect(getGPUInfo).toHaveBeenCalledExactlyOnceWith('basic');
    expect(extrasOf(f)()).toBeUndefined();
    resolve(gpuInfo);
    await flush();
    expect(extrasOf(f)()).toEqual({ gpu: { vendor: 'NVIDIA', renderer: 'RTX' } });
  });

  it('a rejected getGPUInfo: launch succeeds, no unhandledRejection, no gpu, error reported', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const boom = new Error('no acceleration');
      const onError = vi.fn();
      const f = fakeLaunch();
      const client = launchMain('tok', {
        ipcMain: fakeIpcMain().ipcMain,
        launch: f.launch,
        app: appWith(() => Promise.reject(boom)),
        onError,
      });
      await flush();
      await flush();
      expect(client).toBe(f.client);
      expect(extrasOf(f)()).toBeUndefined();
      expect(onError).toHaveBeenCalledWith(boom);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a late resolve after client.stop() is ignored', async () => {
    let resolve!: (v: unknown) => void;
    const f = fakeLaunch();
    const client = launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(() => new Promise<unknown>((r) => (resolve = r))),
    });
    await client.stop();
    resolve(gpuInfo);
    await flush();
    expect(extrasOf(f)()).toBeUndefined();
  });

  it('the wrapper keeps serving an already-resolved GPU after client.stop() (reports still draining)', async () => {
    const f = fakeLaunch();
    const client = launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(async () => gpuInfo),
    });
    await flush();
    await client.stop();
    expect(extrasOf(f)()).toEqual({ gpu: { vendor: 'NVIDIA', renderer: 'RTX' } });
  });

  it('an app without getGPUInfo (older Electron / bare fake) just omits, no error', async () => {
    const onError = vi.fn();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(),
      onError,
    });
    await flush();
    expect(extrasOf(f)()).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('no app at all: hardwareExtras is still wired and answers undefined', () => {
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch });
    expect(extrasOf(f)()).toBeUndefined();
  });

  it('a caller gpu overrides the cache FIELD-WISE: its non-empty fields win, the rest come from the cache', async () => {
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(async () => gpuInfo),
      hardwareExtras: () => ({ gpu: { vendor: 'Mine', gl_version: ' 3.0 ' } }),
    });
    await flush();
    expect(extrasOf(f)()).toEqual({
      gpu: { vendor: 'Mine', renderer: 'RTX', gl_version: '3.0' },
    });
  });

  it('a caller gpu that is the ONLY source (cache unsettled) is reported as given', () => {
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(() => new Promise<unknown>(() => {})),
      hardwareExtras: () => ({ gpu: { vendor: 'Mine' } }),
    });
    expect(extrasOf(f)()).toEqual({ gpu: { vendor: 'Mine' } });
  });

  it.each([
    ['no gpu', {}],
    ['an empty gpu', { gpu: {} }],
    ['a null gpu', { gpu: null }],
    ['a blank vendor', { gpu: { vendor: '' } }],
    ['a whitespace vendor', { gpu: { vendor: '  ' } }],
    ['undefined', undefined],
  ])('a caller extra returning %s does NOT hide the cache GPU', async (_n, value) => {
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(async () => gpuInfo),
      hardwareExtras: () => value as never,
    });
    await flush();
    expect(extrasOf(f)()).toEqual({ gpu: { vendor: 'NVIDIA', renderer: 'RTX' } });
  });

  it('a throwing caller extra falls back to the cache and is reported (a throwing sink is survived)', async () => {
    const boom = new Error('caller');
    const onError = vi.fn();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(async () => gpuInfo),
      hardwareExtras: () => {
        throw boom;
      },
      onError,
    });
    await flush();
    expect(extrasOf(f)()).toEqual({ gpu: { vendor: 'NVIDIA', renderer: 'RTX' } });
    expect(onError).toHaveBeenCalledWith(boom);
    // polled on every report build: the same failure reaches the sink ONCE, a different one is still reported
    extrasOf(f)();
    extrasOf(f)();
    expect(onError).toHaveBeenCalledTimes(1);

    const f2 = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f2.launch,
      app: appWith(async () => gpuInfo),
      hardwareExtras: () => {
        throw boom;
      },
      onError: () => {
        throw new Error('sink');
      },
    });
    await flush();
    expect(extrasOf(f2)()).toEqual({ gpu: { vendor: 'NVIDIA', renderer: 'RTX' } });
  });

  it("passes gpuInfoType to getGPUInfo (default 'basic') and does not forward it to node launch", () => {
    const getGPUInfo = vi.fn(() => new Promise<unknown>(() => {}));
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(getGPUInfo),
      gpuInfoType: 'complete',
    });
    expect(getGPUInfo).toHaveBeenCalledExactlyOnceWith('complete');
    expect('gpuInfoType' in (f.received?.options ?? {})).toBe(false);
  });

  it('a throwing onError sink cannot stop client.stop() from running', async () => {
    const ipc = fakeIpcMain();
    ipc.ipcMain.removeListener.mockImplementation(() => {
      throw new Error('ipc broke');
    });
    const f = fakeLaunch();
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      onError: () => {
        throw new Error('sink');
      },
    });
    await expect(client.stop()).resolves.toBe(true);
    expect(f.stop).toHaveBeenCalled();
  });

  it('an async onError that rejects during stop leaves NO unhandledRejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const ipc = fakeIpcMain();
      ipc.ipcMain.removeListener.mockImplementation(() => {
        throw new Error('ipc broke');
      });
      const f = fakeLaunch();
      const client = launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        onError: async () => {
          throw new Error('async sink');
        },
      });
      await expect(client.stop()).resolves.toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a repeat launch (no internals) does not start the GPU read', () => {
    const getGPUInfo = vi.fn(async () => gpuInfo);
    const f = fakeLaunch({ internals: false });
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: appWith(getGPUInfo),
    });
    expect(getGPUInfo).not.toHaveBeenCalled();
  });
});

describe('launchMain — app identity', () => {
  const identityOf = (over: Partial<Parameters<typeof launchMain>[1]>) => {
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, ...over });
    return f.received?.options.appIdentitySource;
  };
  const appWith = (getVersion: () => string) => ({ on: vi.fn(), getVersion }) as never;

  it('offers app.getVersion() as the version source', () => {
    expect(identityOf({ app: appWith(() => '4.2.0') })?.()).toEqual({ version: '4.2.0' });
  });

  it('passes no source when the app cannot report a version', () => {
    expect(identityOf({ app: { on: vi.fn() } as never })).toBeUndefined();
    expect(identityOf({})).toBeUndefined();
  });

  it('keeps a caller-supplied source untouched when there is no app version', () => {
    const own = () => ({ version: '1.0.0' });
    expect(identityOf({ appIdentitySource: own })).toBe(own);
  });

  it('asks the caller-supplied source first and fills the gaps from app.getVersion()', () => {
    const app = appWith(() => '4.2.0');
    expect(identityOf({ app, appIdentitySource: () => ({ version: '9.0.0' }) })?.()).toEqual({
      version: '9.0.0',
    });
    expect(identityOf({ app, appIdentitySource: () => ({ build: '12' }) })?.()).toEqual({
      version: '4.2.0',
      build: '12',
    });
    expect(identityOf({ app, appIdentitySource: () => ({ version: ' ' }) })?.()).toEqual({
      version: '4.2.0',
    });
    expect(identityOf({ app, appIdentitySource: () => undefined })?.()).toEqual({
      version: '4.2.0',
    });
  });

  it('lets a throwing caller source fall through to app.getVersion()', () => {
    const source = identityOf({
      app: appWith(() => '4.2.0'),
      appIdentitySource: () => {
        throw new Error('boom');
      },
    });
    expect(source?.()).toEqual({ version: '4.2.0' });
  });

  it('reports nothing, rather than throwing, when app.getVersion() throws', () => {
    const app = appWith(() => {
      throw new Error('not ready');
    });
    expect(identityOf({ app })?.()).toEqual({});
  });

  it('ignores an app.getVersion() that returns something other than text', () => {
    expect(identityOf({ app: appWith(() => 5 as never) })?.()).toEqual({});
  });
});

describe('launchMain — Electron process tracker composition (TR9, part 1)', () => {
  const optsOf = (f: ReturnType<typeof fakeLaunch>) =>
    (f.received as { options: BugseeLaunchOptions }).options;

  function fakeScheduler() {
    const armed = new Map<number, () => void>();
    let next = 1;
    return {
      setInterval: (callback: () => void) => {
        const id = next++;
        armed.set(id, callback);
        return id;
      },
      clearInterval: (id: unknown) => {
        armed.delete(id as number);
      },
      tick: () => {
        for (const cb of [...armed.values()]) cb();
      },
    };
  }

  type GoneL = (event: unknown, details: unknown) => void;
  function appWith(getAppMetrics?: () => unknown) {
    // `render-process-gone` is registered on this app by launchMain itself: only the child-process-gone ones are tracked
    const listeners: GoneL[] = [];
    return {
      listeners,
      app: {
        on: vi.fn((event: string, l: GoneL) => {
          if (event === 'child-process-gone') listeners.push(l);
        }),
        removeListener: vi.fn((event: string, l: GoneL) => {
          const i = listeners.indexOf(l);
          if (event === 'child-process-gone' && i >= 0) listeners.splice(i, 1);
        }),
        ...(getAppMetrics !== undefined ? { getAppMetrics } : {}),
      },
    };
  }
  const metric = {
    pid: 1,
    type: 'Browser',
    cpu: { percentCPUUsage: 2 },
    memory: { workingSetSize: 1024 },
  };

  const sinkOf = () => {
    const emitted: Array<{ name: string; value: unknown }> = [];
    const sink: TraceSink = { emit: (name, value) => emitted.push({ name, value }) };
    return { emitted, sink };
  };

  it('builds the tracker THROUGH the registry accessor, keyed on the injected app, with the launch scheduler/onError', () => {
    const accessor = vi.mocked(electronProcessTrackerFor);
    accessor.mockClear();
    const { app } = appWith();
    const scheduler = fakeScheduler();
    const onError = vi.fn();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      scheduler,
      onError,
    });
    // The launch's onError, guarded once: the same sink node launch is handed, forwarding to the application's.
    const handed = f.received?.options.onError;
    expect(handed).not.toBe(onError);
    expect(accessor).toHaveBeenCalledExactlyOnceWith({ app, scheduler }, handed);
    const probe = new Error('probe');
    handed?.(probe);
    expect(onError).toHaveBeenCalledWith(probe);
  });

  it('builds no tracker, no producers and no events wrapper without an app', () => {
    const accessor = vi.mocked(electronProcessTrackerFor);
    accessor.mockClear();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch });
    expect(accessor).not.toHaveBeenCalled();
    expect(optsOf(f).systemTraceProducers).toBeUndefined();
    expect(optsOf(f).wrapSystemEventsSource).toBeUndefined();
  });

  it('passes node producers PLUS app_metrics, with no producer or trace name twice', () => {
    const { app } = appWith(() => [metric]);
    const f = fakeLaunch();
    const scheduler = fakeScheduler();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, app, scheduler });
    const producers = optsOf(f).systemTraceProducers as readonly TraceProducer[];
    const names = producers.map((p) => p.name);
    expect(names).toContain('process-memory');
    expect(names).toContain('event-loop-lag');
    expect(names).toContain('electron-app-metrics');
    expect(new Set(names).size).toBe(names.length);
    // Which TRACE names does each producer emit? Start them one at a time so the owner of every name is known.
    const owners = new Map<string, string[]>();
    for (const p of producers) {
      const { emitted, sink } = sinkOf();
      p.start(sink);
      scheduler.tick(); // every producer's tracker is tick-driven on the launch scheduler
      scheduler.tick();
      p.stop();
      for (const name of new Set(emitted.map((e) => e.name))) {
        owners.set(name, [...(owners.get(name) ?? []), p.name]);
      }
    }
    expect(owners.get('app_metrics')).toEqual(['electron-app-metrics']); // really emitted (after the first tick)
    expect(owners.get('process_memory_rss')).toEqual(['process-memory']);
    expect(owners.get('cpu_usage_process')).toEqual(['cpu']);
    const twice = [...owners].filter(([, by]) => by.length > 1).map(([name]) => name);
    expect(twice).toEqual([]);
  });

  it('a caller-supplied systemTraceProducers is kept and the Electron producer is ADDED to it', () => {
    const own: TraceProducer = { name: 'mine', start: () => {}, stop: () => {} };
    const { app } = appWith();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      systemTraceProducers: [own],
    });
    expect((optsOf(f).systemTraceProducers as readonly TraceProducer[]).map((p) => p.name)).toEqual(
      ['mine', 'electron-app-metrics'],
    );
  });

  it('a legacy systemMetricsSampler is left alone: no producer list is built', () => {
    const { app } = appWith();
    const f = fakeLaunch();
    const sampler = () => [];
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      systemMetricsSampler: sampler,
    });
    expect(optsOf(f).systemTraceProducers).toBeUndefined();
    expect(optsOf(f).systemMetricsSampler).toBe(sampler);
  });

  it('the app_metrics producer reads the SAME tracker the accessor returned (shared per app)', () => {
    const accessor = vi.mocked(electronProcessTrackerFor);
    accessor.mockClear();
    const getAppMetrics = vi.fn(() => [metric]);
    const { app } = appWith(getAppMetrics);
    const scheduler = fakeScheduler();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, app, scheduler });
    const producer = (optsOf(f).systemTraceProducers as readonly TraceProducer[]).find(
      (p) => p.name === 'electron-app-metrics',
    ) as TraceProducer;
    const { emitted, sink } = sinkOf();
    producer.start(sink);
    scheduler.tick();
    // the tracker the accessor returned holds the very sample the producer just published
    expect(accessor.mock.results[0]?.value.current('appMetrics')).toEqual({
      processes: [{ type: 'Browser', pid: 1, cpuPct: 2, workingSetBytes: 1024 * 1024 }],
    });
    expect(emitted).toEqual([
      {
        name: 'app_metrics',
        value: { processes: [{ type: 'Browser', pid: 1, cpu_percent: 2, working_set_mb: 1 }] },
      },
    ]);
    producer.stop();
  });

  it('a getAppMetrics that throws drops only app_metrics: the node producers still start and emit', () => {
    const onError = vi.fn();
    const { app } = appWith(() => {
      throw new Error('metrics');
    });
    const scheduler = fakeScheduler();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      scheduler,
      onError,
    });
    const producers = optsOf(f).systemTraceProducers as readonly TraceProducer[];
    const { emitted, sink } = sinkOf();
    expect(() => {
      for (const p of producers) p.start(sink);
    }).not.toThrow();
    scheduler.tick();
    for (const p of producers) p.stop();
    expect(emitted.map((e) => e.name)).toContain('process_memory_rss');
    expect(emitted.map((e) => e.name)).not.toContain('app_metrics');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'metrics' }));
  });

  describe('the events wrapper handed to node', () => {
    class Inner extends InterceptorBase<{ event: SystemEvent }> {
      readonly name = 'inner';
      protected onActivate(): void {
        this.emit('event', { name: EventName.PROCESS_STARTED });
      }
    }

    it('wraps lazily: nothing is attached until subscribed, and everything is released on unsubscribe', () => {
      const { app, listeners } = appWith();
      const f = fakeLaunch();
      launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, app });
      const wrap = optsOf(f).wrapSystemEventsSource as NonNullable<
        BugseeLaunchOptions['wrapSystemEventsSource']
      >;
      const inner = new Inner();
      const mux = wrap(inner);
      expect(app.on).not.toHaveBeenCalledWith('child-process-gone', expect.anything());
      const seen = vi.fn();
      const off = mux.on('event', seen);
      expect(listeners).toHaveLength(1);
      expect(seen.mock.calls.map((c) => (c[0] as SystemEvent).name)).toEqual(['process_started']);
      listeners[0]?.({}, { type: 'GPU', reason: 'crashed', exitCode: 1 });
      expect((seen.mock.calls[1]?.[0] as SystemEvent).name).toBe('child_process_gone');
      off();
      expect(listeners).toHaveLength(0);
    });

    it('composes with a caller wrapper: the caller sees the plain source, ours wraps its result', () => {
      const { app } = appWith();
      const f = fakeLaunch();
      const seenInner: unknown[] = [];
      const callerResult = new Inner();
      launchMain('tok', {
        ipcMain: fakeIpcMain().ipcMain,
        launch: f.launch,
        app,
        wrapSystemEventsSource: (inner) => {
          seenInner.push(inner);
          return callerResult;
        },
      });
      const wrap = optsOf(f).wrapSystemEventsSource as NonNullable<
        BugseeLaunchOptions['wrapSystemEventsSource']
      >;
      const plain = new Inner();
      const mux = wrap(plain);
      const seen = vi.fn();
      mux.on('event', seen);
      expect(seenInner).toEqual([plain]);
      expect(seen).toHaveBeenCalledWith({ name: EventName.PROCESS_STARTED }); // came through the caller's source
    });
  });
});

describe('launchMain — Electron domain trackers: power, display, application windows (TR9, part 2)', () => {
  const optsOf = (f: ReturnType<typeof fakeLaunch>) =>
    (f.received as { options: BugseeLaunchOptions }).options;
  type L = (...a: unknown[]) => void;
  class FakeEmitter {
    table = new Map<string, L[]>();
    on = vi.fn((e: string, l: L) => {
      this.table.set(e, [...(this.table.get(e) ?? []), l]);
    });
    removeListener = vi.fn((e: string, l: L) => {
      this.table.set(
        e,
        (this.table.get(e) ?? []).filter((x) => x !== l),
      );
    });
    emit(e: string, ...a: unknown[]) {
      for (const l of [...(this.table.get(e) ?? [])]) l({}, ...a);
    }
    total() {
      return [...this.table.values()].reduce((n, l) => n + l.length, 0);
    }
  }
  const accessors = () => ({
    power: vi.mocked(electronPowerTrackerFor),
    display: vi.mocked(electronDisplayTrackerFor),
    application: vi.mocked(electronApplicationTrackerFor),
  });
  const clear = () => {
    for (const a of Object.values(accessors())) a.mockClear();
  };
  class Inner extends InterceptorBase<{ event: SystemEvent }> {
    readonly name = 'inner';
    protected onActivate(): void {}
  }
  const wrapOf = (f: ReturnType<typeof fakeLaunch>) =>
    optsOf(f).wrapSystemEventsSource as NonNullable<BugseeLaunchOptions['wrapSystemEventsSource']>;
  const producersOf = (f: ReturnType<typeof fakeLaunch>) =>
    (optsOf(f).systemTraceProducers ?? []).map((p: TraceProducer) => p.name);

  it('builds each tracker THROUGH its registry accessor, keyed on the injected object, with the launch onError', () => {
    clear();
    const powerMonitor = new FakeEmitter();
    const screen = Object.assign(new FakeEmitter(), { getAllDisplays: () => [] });
    const app = new FakeEmitter();
    const BrowserWindow = { getAllWindows: () => [] };
    const onError = vi.fn();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      powerMonitor,
      screen,
      BrowserWindow,
      onError,
    });
    const a = accessors();
    // The launch's onError, guarded once: the same sink node launch is handed, forwarding to the application's.
    const handed = f.received?.options.onError;
    expect(handed).not.toBe(onError);
    expect(a.power).toHaveBeenCalledExactlyOnceWith({ powerMonitor }, handed);
    expect(a.display).toHaveBeenCalledExactlyOnceWith(
      { screen, keyWindowBounds: expect.any(Function) },
      handed,
    );
    expect(a.application).toHaveBeenCalledExactlyOnceWith({ app, BrowserWindow }, handed);
    const probe = new Error('probe');
    handed?.(probe);
    expect(onError).toHaveBeenCalledWith(probe);
  });

  it('the application tracker is built without a BrowserWindow key when none was injected', () => {
    clear();
    const app = new FakeEmitter();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, app });
    expect(accessors().application).toHaveBeenCalledExactlyOnceWith({ app }, undefined);
  });

  it('absent Electron objects mean those domains are simply off: no accessor, no producer, no wrapper', () => {
    clear();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch });
    for (const a of Object.values(accessors())) expect(a).not.toHaveBeenCalled();
    expect(optsOf(f).systemTraceProducers).toBeUndefined();
    expect(optsOf(f).wrapSystemEventsSource).toBeUndefined();
  });

  it('a powerMonitor alone is enough for the events mux (no app needed) and adds only the power trace producers', () => {
    const powerMonitor = new FakeEmitter();
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, powerMonitor });
    expect(producersOf(f)).toContain('process-memory');
    expect(producersOf(f)).toContain('thermal_state');
    expect(producersOf(f)).toContain('cpu_speed_limit');
    expect(producersOf(f)).not.toContain('electron-app-metrics');
    expect(producersOf(f)).not.toContain('displays');
    const mux = wrapOf(f)(new Inner());
    expect(powerMonitor.total()).toBe(0); // lazy
    const seen = vi.fn();
    mux.on('event', seen);
    powerMonitor.emit('suspend');
    expect(seen).toHaveBeenCalledWith({ name: 'power_suspend' });
  });

  it('a screen adds the displays producer next to the node set, once', () => {
    const screen = Object.assign(new FakeEmitter(), { getAllDisplays: () => [] });
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, screen });
    const names = producersOf(f);
    expect(names).toContain('process-memory');
    expect(names.filter((n: string) => n === 'displays')).toHaveLength(1);
    expect(names).not.toContain('electron-app-metrics');
  });

  it('an app adds app_metrics but not displays; a screen without app adds displays but not app_metrics', () => {
    const f = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: f.launch, app: new FakeEmitter() });
    expect(producersOf(f)).toContain('electron-app-metrics');
    expect(producersOf(f)).not.toContain('displays');
  });

  it('a legacy systemMetricsSampler with only a screen builds no producer list', () => {
    const screen = Object.assign(new FakeEmitter(), { getAllDisplays: () => [] });
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      screen,
      systemMetricsSampler: () => [],
    });
    expect(optsOf(f).systemTraceProducers).toBeUndefined();
  });

  it('a legacy systemMetricsSampler with only a powerMonitor builds no producer list (the power producers would never start)', () => {
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      powerMonitor: new FakeEmitter(),
      systemMetricsSampler: () => [],
    });
    expect(optsOf(f).systemTraceProducers).toBeUndefined();
  });

  describe('the key window (C26): which renderer writes the per-window traces', () => {
    class KeyWin extends FakeEmitter {
      gone = false;
      constructor(
        public id: unknown,
        public webContents: unknown,
      ) {
        super();
      }
      isDestroyed = () => this.gone;
      isVisible = () => true;
    }
    function keyWorld(
      over: {
        fromWebContents?: unknown;
        withApp?: boolean;
        captureWindowEvents?: boolean;
        getAllWindows?: () => unknown;
      } = {},
    ) {
      const contents = (id: number) => ({
        id,
        sent: [] as Array<{ channel: string; raw: string }>,
        send(channel: string, raw: string) {
          this.sent.push({ channel, raw });
        },
      });
      const contentsA = contents(101);
      const contentsB = contents(102);
      const a = new KeyWin(1, contentsA);
      const b = new KeyWin(2, contentsB);
      let focused: KeyWin | null = null;
      const list: KeyWin[] = [a, b];
      const BrowserWindow = {
        getAllWindows: over.getAllWindows ?? (() => list),
        getFocusedWindow: () => focused,
        ...('fromWebContents' in over
          ? { fromWebContents: over.fromWebContents }
          : {
              fromWebContents: (c: unknown) => (c === contentsA ? a : c === contentsB ? b : null),
            }),
      };
      const app = new FakeEmitter();
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      const onError = vi.fn();
      const client = launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        ...(over.withApp === false ? {} : { app }),
        BrowserWindow: BrowserWindow as never,
        ...(over.captureWindowEvents !== undefined
          ? { captureWindowEvents: over.captureWindowEvents }
          : {}),
        onError,
      });
      const join = (c: ReturnType<typeof contents>) => {
        ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: c }, encodeHello());
        return c; // the SAME object: Electron hands main the webContents itself
      };
      return {
        a,
        b,
        app,
        client,
        onError,
        join,
        contentsA,
        contentsB,
        focus: (w: KeyWin) => {
          focused = w;
          w.emit('focus');
        },
        // focus a window that is not one of the two instrumented ones (it needs no listeners here)
        focusOther: (o: KeyWin) => {
          list.push(o);
          app.emit('browser-window-created', o);
          focused = o;
          o.emit('focus');
        },
      };
    }
    const msgs = (r: { sent: Array<{ raw: string }> }) => r.sent.map((m) => decodeControl(m.raw));

    it('every session reply states whether the renderer is the key window (first created until a window is focused)', () => {
      const w = keyWorld();
      expect(msgs(w.join(w.contentsA))[0]?.keyWindow).toBe(true);
      expect(msgs(w.join(w.contentsB))[0]?.keyWindow).toBe(false);
    });

    it('a focus change tells exactly the renderers whose answer moved (window-key), and stop() releases the window listeners', async () => {
      const w = keyWorld();
      const ra = w.join(w.contentsA);
      const rb = w.join(w.contentsB);
      ra.sent.length = 0;
      rb.sent.length = 0;
      w.focus(w.b);
      expect(msgs(ra)).toEqual([{ command: 'window-key', keyWindow: false }]);
      expect(msgs(rb)).toEqual([{ command: 'window-key', keyWindow: true }]);
      expect(w.a.table.get('focus')?.length ?? 0).toBeGreaterThan(0);
      await w.client.stop();
      expect(w.a.total()).toBe(0);
      expect(w.b.total()).toBe(0);
      expect(w.app.total()).toBe(0);
    });

    it('arms the key-window stage even with captureWindowEvents:false and no screen (it is not a window EVENT)', () => {
      const w = keyWorld({ captureWindowEvents: false });
      expect(w.app.table.get('browser-window-created')?.length ?? 0).toBeGreaterThan(0);
    });

    it('without `BrowserWindow.fromWebContents` the rule is off: no `kw` is stated and nothing is armed for it', () => {
      const w = keyWorld({ fromWebContents: undefined });
      expect(JSON.parse(w.join(w.contentsA).sent[0]?.raw as string)).not.toHaveProperty('kw');
      w.focus(w.b);
      expect(w.onError).not.toHaveBeenCalled();
    });

    it('a BrowserWindow whose fromWebContents read throws turns the rule off and reports it, never failing launch', () => {
      const BrowserWindow = new Proxy(
        { getAllWindows: () => [] },
        {
          get(target, key) {
            if (key === 'fromWebContents') throw new Error('not ready');
            return (target as Record<PropertyKey, unknown>)[key];
          },
        },
      );
      const onError = vi.fn();
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      expect(() =>
        launchMain('tok', {
          ipcMain: ipc.ipcMain,
          launch: f.launch,
          app: new FakeEmitter(),
          BrowserWindow: BrowserWindow as never,
          onError,
        }),
      ).not.toThrow();
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'not ready' }));
      const r = {
        id: 1,
        sent: [] as Array<{ raw: string }>,
        send(_c: string, raw: string) {
          this.sent.push({ raw });
        },
      };
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
      expect(JSON.parse(r.sent[0]?.raw as string)).not.toHaveProperty('kw');
    });

    it('a window list that cannot be read (nothing focused) fails OPEN: no renderer is silenced because the tracker cannot say', () => {
      const w = keyWorld({
        getAllWindows: () => {
          throw new Error('windows');
        },
      });
      expect(msgs(w.join(w.contentsA))[0]?.keyWindow).toBe(true);
      expect(msgs(w.join(w.contentsB))[0]?.keyWindow).toBe(true);
      w.focus(w.b); // without the list no window can be placed, so everyone stays key (never silenced)
      expect(msgs(w.join(w.contentsA)).at(-1)?.keyWindow).toBe(true);
    });

    it('a fromWebContents that throws when called is reported to the launch onError and fails OPEN (the renderer keeps writing)', () => {
      const w = keyWorld({
        fromWebContents: () => {
          throw new Error('owner lookup');
        },
      });
      expect(msgs(w.join(w.contentsA))[0]?.keyWindow).toBe(true);
      expect(w.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'owner lookup' }));
    });

    it('a focus change costs a CONSTANT number of getAllWindows() calls and one fromWebContents per renderer, however many windows (50 here)', () => {
      const N = 50;
      const wins: KeyWin[] = [];
      const contents: Array<{
        id: number;
        sent: Array<{ raw: string }>;
        send(c: string, raw: string): void;
      }> = [];
      for (let i = 1; i <= N; i++) {
        const c = {
          id: 100 + i,
          sent: [] as Array<{ raw: string }>,
          send(_c: string, raw: string) {
            this.sent.push({ raw });
          },
        };
        contents.push(c);
        wins.push(new KeyWin(i, c));
      }
      let focused: KeyWin | null = null;
      let listCalls = 0;
      let fromCalls = 0;
      const BrowserWindow = {
        getAllWindows: () => {
          listCalls += 1;
          return [...wins].reverse(); // real Electron: newest first
        },
        getFocusedWindow: () => focused,
        fromWebContents: (c: unknown) => {
          fromCalls += 1;
          return wins.find((w) => w.webContents === c) ?? null;
        },
      };
      const app = new FakeEmitter();
      const ipc = fakeIpcMain();
      const f = fakeLaunch();
      launchMain('tok', {
        ipcMain: ipc.ipcMain,
        launch: f.launch,
        app,
        BrowserWindow: BrowserWindow as never,
        onError: vi.fn(),
      });
      for (const c of contents) ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: c }, encodeHello());
      listCalls = 0;
      fromCalls = 0;
      focused = wins[24] as KeyWin;
      (wins[24] as KeyWin).emit('focus');
      expect(listCalls).toBeLessThanOrEqual(4); // not one per renderer
      expect(fromCalls).toBeLessThanOrEqual(N * 2); // one owner lookup per renderer per evaluation (the tracker publish + control re-diff)
      expect(contents[24]?.sent.length).toBeGreaterThan(0); // and the focus did move the key
    });

    it('a webContents with no owning window, or an owner with no numeric id, cannot be placed: it fails OPEN (key)', () => {
      const w = keyWorld({
        fromWebContents: (c: unknown) => (c === undefined ? null : { id: Number.NaN }),
      });
      expect(msgs(w.join(w.contentsA))[0]?.keyWindow).toBe(true); // owner id is NaN
      const w2 = keyWorld({ fromWebContents: () => null });
      expect(msgs(w2.join(w2.contentsA))[0]?.keyWindow).toBe(true); // no owner
    });

    it("falls back to the webContents' own getOwnerBrowserWindow() when fromWebContents finds no window (a view's owner)", () => {
      const w = keyWorld({ fromWebContents: () => null });
      (w.contentsB as unknown as { getOwnerBrowserWindow: () => unknown }).getOwnerBrowserWindow =
        () => w.b;
      (w.contentsA as unknown as { getOwnerBrowserWindow: () => unknown }).getOwnerBrowserWindow =
        () => w.a;
      expect(msgs(w.join(w.contentsA))[0]?.keyWindow).toBe(true); // window 1 is the key window
      expect(msgs(w.join(w.contentsB))[0]?.keyWindow).toBe(false); // owned by window 2
    });

    it('a renderer hosted in a BaseWindow (owner resolves, but the BrowserWindow list does not contain it) is unplaceable: key, never silenced', () => {
      const w = keyWorld({
        fromWebContents: (c: unknown) =>
          (c as { id: number }).id === 101 ? { id: 1 } : { id: 77 }, // 77: a BaseWindow's id, not in getAllWindows()
      });
      expect(msgs(w.join(w.contentsA))[0]?.keyWindow).toBe(true);
      expect(msgs(w.join(w.contentsB))[0]?.keyWindow).toBe(true); // before the fix: false, for the whole session
      w.focus(w.b);
      expect(msgs(w.contentsB).at(-1)?.keyWindow).toBe(true);
    });

    it('a focused window with no SDK renderer does not silence the instrumented ones', () => {
      const w = keyWorld();
      w.join(w.contentsA);
      w.join(w.contentsB);
      const noSdk = new KeyWin(3, { id: 103 });
      w.focus(w.b);
      w.contentsA.sent.length = 0;
      w.contentsB.sent.length = 0;
      w.focusOther(noSdk);
      // window 2 (b) was the last participating key window: it stays key, window 1 stays non-key; nobody is told anything
      expect([w.contentsA.sent, w.contentsB.sent]).toEqual([[], []]);
    });

    it('fromWebContents wins over getOwnerBrowserWindow when it answers', () => {
      const w = keyWorld();
      w.join(w.contentsA);
      (w.contentsB as unknown as { getOwnerBrowserWindow: () => unknown }).getOwnerBrowserWindow =
        () => w.a; // would say "window 1": it must not be asked
      expect(msgs(w.join(w.contentsB))[0]?.keyWindow).toBe(false); // fromWebContents says window 2
    });

    it('without an `app` there is no key-window rule (no tracker): no `kw`', () => {
      const w = keyWorld({ withApp: false });
      expect(JSON.parse(w.join(w.contentsA).sent[0]?.raw as string)).not.toHaveProperty('kw');
    });
  });

  it('NEVER forwards the Electron objects or captureWindowEvents to the node launch', () => {
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: new FakeEmitter(),
      powerMonitor: new FakeEmitter(),
      screen: new FakeEmitter(),
      BrowserWindow: { getAllWindows: () => [] },
      captureWindowEvents: true,
    });
    const keys = Object.keys(optsOf(f));
    for (const key of [
      'app',
      'powerMonitor',
      'screen',
      'BrowserWindow',
      'captureWindowEvents',
      'ipcMain',
    ]) {
      expect(keys).not.toContain(key);
    }
  });

  it('captureWindowEvents:false turns the window domain off (no application tracker, no app listeners); the others stay', () => {
    clear();
    const app = new FakeEmitter();
    const powerMonitor = new FakeEmitter();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      powerMonitor,
      captureWindowEvents: false,
    });
    expect(accessors().application).not.toHaveBeenCalled();
    expect(accessors().power).toHaveBeenCalledOnce();
    const mux = wrapOf(f)(new Inner());
    mux.on('event', () => {});
    expect(app.table.get('browser-window-created')).toBeUndefined();
    expect(app.table.get('web-contents-created')).toBeUndefined();
    expect(powerMonitor.total()).toBe(6);
  });

  it('with a screen, the application tracker is built for the KEY window even when captureWindowEvents is false; the display tracker reads its bounds; no window EVENTS are forwarded', () => {
    clear();
    const app = new FakeEmitter();
    const screen = Object.assign(new FakeEmitter(), { getAllDisplays: () => [] });
    const bounds = { x: 5, y: 6, width: 7, height: 8 };
    const BrowserWindow = {
      getAllWindows: () => [],
      getFocusedWindow: () => ({ isDestroyed: () => false, getBounds: () => bounds }),
    };
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      screen,
      BrowserWindow,
      captureWindowEvents: false,
    });
    expect(accessors().application).toHaveBeenCalledOnce();
    const env = vi.mocked(electronDisplayTrackerFor).mock.calls[0]?.[0];
    expect(env?.keyWindowBounds?.()).toEqual(bounds);
    const mux = wrapOf(f)(new Inner());
    mux.on('event', () => {});
    expect(app.table.get('browser-window-created')).toBeUndefined(); // the events mux arms none
  });

  it("a `video.source` factory is called once with the launch tracker's key window, so video display 0 follows the same source as the displays trace", () => {
    clear();
    const app = new FakeEmitter();
    const screen = Object.assign(new FakeEmitter(), { getAllDisplays: () => [] });
    const bounds = { x: 1, y: 2, width: 3, height: 4 };
    const BrowserWindow = {
      getAllWindows: () => [],
      getFocusedWindow: () => ({ isDestroyed: () => false, getBounds: () => bounds }),
    };
    const source: VideoCaptureSource = {
      start() {},
      stop() {},
      clear() {},
      snapshot: async () => [],
    };
    const factory = vi.fn((_env: { keyWindowBounds: () => unknown }) => source);
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: fakeLaunch().launch,
      app,
      screen,
      BrowserWindow,
      video: { source: factory },
    });
    expect(factory).toHaveBeenCalledOnce();
    expect(factory.mock.calls[0]?.[0].keyWindowBounds()).toEqual(bounds);
  });

  it('a throwing `video.source` factory is reported and launch carries on WITHOUT video: the receiver is still started', async () => {
    clear();
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const onError = vi.fn();
    const boom = new RangeError('fps must be a positive finite number, got 0');
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      onError,
      video: {
        source: () => {
          throw boom;
        },
      },
    });
    expect(onError).toHaveBeenCalledWith(boom);
    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(true); // the rest of the Electron wiring still ran
    const opts = f.received?.options as BugseeLaunchOptions;
    expect(await opts.reportSnapshots?.[0]?.(5)).toEqual([]); // no video, and no crash at report time
    await client.stop();
    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(false); // the wrapped stop still removes the listeners
  });

  it('a `video.source` factory still gets a keyWindowBounds that answers undefined when no window tracker exists', () => {
    clear();
    const factory = vi.fn((_env: { keyWindowBounds: () => unknown }) => ({
      start() {},
      stop() {},
      clear() {},
      snapshot: async () => [],
    }));
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: fakeLaunch().launch,
      video: { source: factory },
    });
    expect(factory).toHaveBeenCalledOnce();
    expect(factory.mock.calls[0]?.[0].keyWindowBounds()).toBeUndefined();
  });

  it.each([
    null,
    0,
    '',
    'false',
    'true',
    1,
    {},
  ])('an invalid captureWindowEvents (%j) is OFF and reported (fail closed)', (value) => {
    clear();
    const onError = vi.fn();
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app: new FakeEmitter(),
      onError,
      captureWindowEvents: value as never,
    });
    expect(accessors().application).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining('captureWindowEvents') }),
    );
  });

  it('captureWindowEvents:true and undefined keep the window domain on, without a report', () => {
    for (const value of [true, undefined]) {
      clear();
      const onError = vi.fn();
      launchMain('tok', {
        ipcMain: fakeIpcMain().ipcMain,
        launch: fakeLaunch().launch,
        app: new FakeEmitter(),
        onError,
        ...(value !== undefined ? { captureWindowEvents: value } : {}),
      });
      expect(accessors().application).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it('the mux handed to node is LAZY: until subscribed no domain listener exists; subscribing attaches all, unsubscribing releases all', () => {
    const powerMonitor = new FakeEmitter();
    const screen = Object.assign(new FakeEmitter(), { getAllDisplays: () => [] });
    const app = new FakeEmitter();
    const win = Object.assign(new FakeEmitter(), {
      id: 1,
      isDestroyed: () => false,
      webContents: Object.assign(new FakeEmitter(), { id: 11, isDestroyed: () => false }),
    });
    const f = fakeLaunch();
    launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      powerMonitor,
      screen,
      BrowserWindow: { getAllWindows: () => [win] },
    });
    const mux = wrapOf(f)(new Inner());
    const owned = () =>
      powerMonitor.total() + screen.total() + win.total() + win.webContents.total();
    // launchMain itself registers render-process-gone on app; the domain listeners are the REST
    const appBefore = app.total();
    expect(owned()).toBe(0);
    const off = mux.on('event', () => {});
    expect(powerMonitor.total()).toBe(6);
    expect(screen.total()).toBe(3);
    expect(win.total()).toBe(6); // focus, blur, show, hide + one `closed` per window stage
    off();
    expect(owned()).toBe(0);
    expect(app.total()).toBe(appBefore);
  });
});

describe('launchMain — render-process-gone listener lifecycle', () => {
  type Gone = (e: unknown, c: { id?: number }, d: { reason: string }) => void;
  function countingApp(mode: 'removeListener' | 'off' | 'none') {
    const listeners: Gone[] = [];
    const app: Record<string, unknown> = {
      on: (event: string, l: Gone) => {
        if (event === 'render-process-gone') listeners.push(l);
      },
    };
    const remove = (event: string, l: Gone) => {
      const i = listeners.indexOf(l);
      if (event === 'render-process-gone' && i >= 0) listeners.splice(i, 1);
    };
    if (mode !== 'none') app[mode] = remove;
    return { app: app as never, listeners };
  }

  it.each(['removeListener', 'off'] as const)('releases the handler on stop via %s', (mode) => {
    const { launch } = fakeLaunch();
    const { app, listeners } = countingApp(mode);
    const client = launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch, app });
    expect(listeners).toHaveLength(1);
    void client.stop();
    expect(listeners).toHaveLength(0);
  });

  it('stop twice removes once and does not throw', () => {
    const { launch } = fakeLaunch();
    const remove = vi.fn();
    const client = launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch,
      app: { on: vi.fn(), removeListener: remove } as never,
    });
    void client.stop();
    void client.stop();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('render-process-gone', expect.any(Function));
  });

  it('prefers removeListener over off when both exist (one removal only)', () => {
    const { launch } = fakeLaunch();
    const removeListener = vi.fn();
    const off = vi.fn();
    const client = launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch,
      app: { on: vi.fn(), removeListener, off } as never,
    });
    void client.stop();
    expect(removeListener).toHaveBeenCalledTimes(1);
    expect(off).not.toHaveBeenCalled();
  });

  it('a missing remover does not throw and stop still runs', () => {
    const f = fakeLaunch();
    const { app, listeners } = countingApp('none');
    const onError = vi.fn();
    const client = launchMain('tok', {
      ipcMain: fakeIpcMain().ipcMain,
      launch: f.launch,
      app,
      onError,
    });
    expect(() => client.stop()).not.toThrow();
    expect(f.stop).toHaveBeenCalledTimes(1); // the real shutdown ran
    expect(listeners).toHaveLength(1); // nothing could remove it, and nothing pretended to
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    'removeListener',
    'off',
  ] as const)('a throwing %s is reported and every other cleanup step still runs on the FIRST stop', (mode) => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const onError = vi.fn();
    const boom = new Error('remover boom');
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      onError,
      app: {
        on: vi.fn(),
        [mode]: () => {
          throw boom;
        },
      } as never,
    });
    const r = fakeSender(1);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    r.sent.length = 0;
    void client.stop();
    expect(onError).toHaveBeenCalledWith(boom);
    expect(ipc.has(BUGSEE_HELLO_CHANNEL)).toBe(false); // control.stop() ran
    expect(ipc.has(BUGSEE_STREAM_CHANNEL)).toBe(false); // receiver.stop() ran
    expect(r.sent.map((m) => decodeControl(m.raw)?.command)).toContain('stop'); // renderers told to stop
    expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it('relaunch after stop leaves exactly one listener; a repeat launch adds none', () => {
    const { app, listeners } = countingApp('removeListener');
    const a = fakeLaunch();
    const c1 = launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: a.launch, app });
    void c1.stop();
    const b = fakeLaunch();
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: b.launch, app });
    expect(listeners).toHaveLength(1);
    const rep = fakeLaunch({ internals: false });
    launchMain('tok', { ipcMain: fakeIpcMain().ipcMain, launch: rep.launch, app });
    expect(listeners).toHaveLength(1);
  });
});

describe('launchMain — a gone renderer is forgotten by the control channel', () => {
  it('stops addressing the webContents after render-process-gone, and re-addresses it after a re-hello', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    let gone: ((e: unknown, c: { id?: number }, d: { reason: string }) => void) | undefined;
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      app: { on: (_e: string, l: never) => (gone = l) } as never,
    });
    const r = fakeSender(5);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    r.sent.length = 0;
    gone?.({}, { id: 5 }, { reason: 'killed' });
    void client.flush();
    expect(r.sent).toEqual([]);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello()); // the reloaded frame
    r.sent.length = 0;
    void client.flush();
    expect(r.sent).toHaveLength(1);
  });

  // Round 22: `contents.id` was read unguarded inside the APP's `emit('render-process-gone')`: a throwing getter threw
  // out of `emit` and skipped the app's own listeners after this one. A non-number id named no window.
  it("an unreadable or non-number contents id never throws out of the app's emit and forgets nothing", () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    const app = new EventEmitter();
    const client = launchMain('tok', { ipcMain: ipc.ipcMain, launch: f.launch, app: app as never });
    const after = vi.fn();
    app.on('render-process-gone', after);
    const r = fakeSender(5);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    const hostile = Object.defineProperty({}, 'id', {
      get() {
        throw new Error('id getter');
      },
    });
    expect(() => app.emit('render-process-gone', {}, hostile, { reason: 'killed' })).not.toThrow();
    app.emit('render-process-gone', {}, { id: '5' }, { reason: 'killed' });
    expect(after).toHaveBeenCalledTimes(2);
    expect(f.retireLane).not.toHaveBeenCalled();
    r.sent.length = 0;
    void client.flush();
    expect(r.sent).toHaveLength(1); // still addressed
    app.emit('render-process-gone', {}, { id: 5 }, { reason: 'killed' });
    expect(f.retireLane).toHaveBeenCalledExactlyOnceWith('5');
  });

  it('an id-less gone event forgets nothing even with other senders registered; a shared id forgets every match', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    let gone: ((e: unknown, c: unknown, d: { reason: string }) => void) | undefined;
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      app: { on: (_e: string, l: never) => (gone = l) } as never,
    });
    const noId = { ...fakeSender(1), id: undefined as number | undefined };
    const a = fakeSender(5);
    const b = fakeSender(5);
    for (const s of [noId, a, b]) ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: s }, encodeHello());
    for (const s of [noId, a, b]) s.sent.length = 0;
    gone?.({}, {}, { reason: 'killed' }); // contents without an id
    void client.flush();
    expect([noId.sent.length, a.sent.length, b.sent.length]).toEqual([1, 1, 1]);
    for (const s of [noId, a, b]) s.sent.length = 0;
    gone?.({}, { id: 5 }, { reason: 'killed' });
    void client.flush();
    expect([noId.sent.length, a.sent.length, b.sent.length]).toEqual([1, 0, 0]);
  });

  it('a gone event without a contents id forgets nothing', () => {
    const ipc = fakeIpcMain();
    const f = fakeLaunch();
    let gone: ((e: unknown, c: unknown, d: { reason: string }) => void) | undefined;
    const client = launchMain('tok', {
      ipcMain: ipc.ipcMain,
      launch: f.launch,
      app: { on: (_e: string, l: never) => (gone = l) } as never,
    });
    const r = fakeSender(5);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r }, encodeHello());
    r.sent.length = 0;
    gone?.({}, undefined, { reason: 'killed' });
    void client.flush();
    expect(r.sent).toHaveLength(1);
  });
});

describe('launchMain — Electron’s error dialog (#1014)', () => {
  /** An Electron main process with the built-in listener, and a node launch that adds a listener of the SDK's own. */
  function setUp(overrides: { type?: string; catches?: boolean; electrons?: boolean } = {}) {
    const proc = Object.assign(new EventEmitter(), { type: overrides.type ?? 'browser' });
    const shown: unknown[] = [];
    const electrons = (error: unknown): void => {
      if (proc.listenerCount('uncaughtException') > 1) return;
      shown.push(error);
    };
    electrons.toString = () =>
      "function(e){process.listenerCount('uncaughtException')>1||t.showErrorBox('A JavaScript error occurred in the main process')}";
    Object.defineProperty(electrons, 'name', { value: '' });
    if (overrides.electrons !== false) proc.on('uncaughtException', electrons);
    const fake = fakeLaunch();
    const sdks = () => {};
    const launch = vi.fn((token: string, options: BugseeLaunchOptions) => {
      if (overrides.catches !== false) proc.on('uncaughtException', sdks);
      return (fake.launch as unknown as (t: string, o: BugseeLaunchOptions) => unknown)(
        token,
        options,
      );
    });
    const start = (options: Partial<LaunchMainOptions> = {}) =>
      launchMain('tok', {
        ipcMain: fakeIpcMain().ipcMain,
        launch: launch as never,
        process: proc as never,
        carrier: {},
        ...options,
      });
    return { proc, shown, fake, start };
  }

  it('shows it for an exception, at once', () => {
    const { proc, shown, start } = setUp();
    start();
    const error = new Error('boom');
    proc.emit('uncaughtException', error);
    expect(shown).toEqual([error]);
  });

  /** How many listeners `launchMain` itself added: Electron's and node's are the other two. */
  const added = (proc: EventEmitter) => proc.listenerCount('removeListener');

  it.each<[string, { type?: string; catches?: boolean; electrons?: boolean }]>([
    ['a utility process', { type: 'utility' }],
    ['a renderer', { type: 'renderer' }],
    ['a launch that catches nothing', { catches: false }],
    ['a process without Electron’s listener', { electrons: false }],
  ])('watches nothing in %s', (_label, overrides) => {
    const { proc, start } = setUp(overrides);
    start();
    expect(added(proc)).toBe(0);
  });

  it('reports a process that will not let the listener go, and still stops', async () => {
    const { proc, start, fake } = setUp();
    const onError = vi.fn();
    const client = start({ onError });
    const failure = new Error('no');
    proc.off = () => {
      throw failure;
    };
    await client.stop();
    expect(onError).toHaveBeenCalledWith(failure);
    expect(fake.stop).toHaveBeenCalled();
  });

  it('takes its listeners off when the client stops', async () => {
    const { proc, start } = setUp();
    const client = start();
    expect(added(proc)).toBe(1);
    expect(proc.listenerCount('uncaughtException')).toBe(3); // Electron's, node's and ours
    await client.stop();
    expect(added(proc)).toBe(0);
    expect(proc.listenerCount('uncaughtException')).toBe(2);
  });

  it('keeps the dialog’s time out of hang detection, over the application’s own watchdog', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const { proc, start, fake } = setUp();
      const onHang = vi.fn();
      const made = { start: () => {}, stop: () => {} };
      let given: ((level: 'fair', durationMs: number, startedAt: number) => void) | undefined;
      start({
        hangWatchdogFactory: (deps) => {
          given = deps.onHang;
          return made;
        },
      });
      const factory = fake.received?.options.hangWatchdogFactory;
      expect(factory?.({ thresholds: { fairMs: 1, mediumMs: 2, severeMs: 3 }, onHang })).toBe(made);
      proc.emit('uncaughtException', new Error('boom'));
      for (let i = 0; i < 40; i++) await null;
      given?.('fair', 3_000, 7_900); // measured while the dialog was open
      expect(onHang).not.toHaveBeenCalled();
      given?.('fair', 3_000, 21_000);
      expect(onHang).toHaveBeenCalledExactlyOnceWith('fair', 3_000, 21_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the watchdog alone where there is no dialog to show', () => {
    const { start, fake } = setUp({ electrons: false });
    start();
    expect(fake.received?.options.hangWatchdogFactory).toBeUndefined();
  });
});
