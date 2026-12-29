import {
  applicationTrackerFor,
  createWindowErrorProvider,
  environmentTrackerFor,
  type WindowEvents,
} from '@bugsee/browser';
import {
  BUGSEE_SDK_VERSION,
  BugseeStatus,
  type CaptureStore,
  type Clock,
  clearCarrierClient,
  FiltersToken,
  getCarrier,
  getCarrierBlackout,
  getCarrierClient,
  getCarrierStatus,
  LifecycleEvents,
  type Scheduler,
  type StoredEntry,
  screenTrackerFor,
  setCarrierBlackout,
  setCarrierClient,
  setCarrierStatus,
  setProcessLifecycleEventsListener,
} from '@bugsee/core';
import { JSONStringify } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import bridgeSchema from '../bridge-protocol.schema.json' with { type: 'json' };
import {
  type BugseeWebViewLaunchOptions,
  launchWithSeams as launch,
  launch as publicLaunch,
  RESOURCE_TIMING_DEFAULT,
  SDK_VERSION,
} from './launch';
import { SECURE_INPUT_SELECTOR } from './obscuring-source';
import { getShadowTracker } from './shadow-roots';

/** The runtime's process, structurally: only what a test listening for an unhandled rejection needs (no Node types here). */
type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};

// A passthrough spy, so the wiring of the opaque-error attribution's network source is observable.
vi.mock('@bugsee/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/browser')>();
  return { ...actual, createWindowErrorProvider: vi.fn(actual.createWindowErrorProvider) };
});

import {
  type BatchMessage,
  type ByeMessage,
  type EntryMessage,
  type HelloMessage,
  PROTOCOL_VERSION,
  type ReportMessage,
  type SecureMessage,
} from './protocol';

type AnyMsg =
  | HelloMessage
  | EntryMessage
  | ReportMessage
  | SecureMessage
  | BatchMessage
  | ByeMessage;

interface BridgeGlobalApi {
  control(raw: string): void;
  snapshot(): string;
}

// A fake WebView global: the native `@JavascriptInterface` post sink + the slot the launch sets `__bugsee_bridge`.
function fakeGlobal() {
  const posted: string[] = [];
  const global: {
    BugseeBridge: { post(raw: string): void };
    __bugsee_bridge?: BridgeGlobalApi;
  } = { BugseeBridge: { post: (r) => posted.push(r) } };
  return { global, msgs: (): AnyMsg[] => posted.map((r) => JSON.parse(r) as AnyMsg) };
}

// A fake DOM document for obscuring: querySelectorAll by selector + an event registry + a body. Satisfies both
// the input-source event target AND the obscuring source (querySelectorAll/body/focus-blur).
function fakeDomDocument(
  bySelector: Record<string, Array<{ getBoundingClientRect(): object }>> = {},
) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const document = {
    querySelectorAll: (sel: string) => bySelector[sel] ?? [],
    addEventListener(type: string, listener: (event: Event) => void) {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    body: {},
  };
  return {
    document,
    emit: (type: string, event?: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(event as Event);
    },
  };
}

const secureEl = (top: number) => ({
  getBoundingClientRect: () => ({ top, left: top + 1, bottom: top + 2, right: top + 3 }),
});
const SECURE_INPUT = SECURE_INPUT_SELECTOR;

const inertScheduler: Scheduler = {
  setInterval: () => 0 as unknown as ReturnType<Scheduler['setInterval']>,
  clearInterval: () => {},
};

// A fake window/document event target: records listeners + dispatches synthetic events (mirrors the browser
// tier). Also a valid (empty) obscuring document — `querySelectorAll` returns nothing (no secure elements, no
// iframes) + a `body`, since the obscuring composer reads the document for its initial own-areas on start.
function fakeEventTarget() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const target = {
    querySelectorAll: () => [] as unknown[],
    body: {},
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
    emit: (type: string, event: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(event as Event);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
    total: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
    /** What `document.open()` does to a window/document: every listener goes. */
    erase: () => listeners.clear(),
  };
}

// The rows of one Resource Timing callback cross as one `batch` (#915): its elements are entries like any other.
const unbatched = (msgs: AnyMsg[]): AnyMsg[] =>
  msgs.flatMap((m): AnyMsg[] => (m.k === 'batch' ? [...m.e] : [m]));
const entriesOfType = (msgs: AnyMsg[], t: EntryMessage['t']): EntryMessage[] =>
  unbatched(msgs).filter((m): m is EntryMessage => m.k === 'entry' && m.t === t);

// Send a native→JS control message through the exposed `__bugsee_bridge.control`.
const sendControl = (
  g: { __bugsee_bridge?: { control(raw: string): void } },
  msg: Record<string, unknown>,
) => g.__bugsee_bridge?.control(JSON.stringify({ b: 1, k: 'control', ...msg }));

const clients: ReturnType<typeof launch>[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // The default-global test installs globalThis.__bugsee_bridge on a NON-CONFIGURABLE binding, so it cannot be deleted — `delete` here used to be the cleanup and now throws. It does not need
  // to be: `stop()` above puts the session inert; a launch replaces whichever session the slot holds.
});

const track = (token: string, options: BugseeWebViewLaunchOptions) => {
  const client = launch(token, options);
  clients.push(client);
  return client;
};

const baseOptions = (
  over: Partial<BugseeWebViewLaunchOptions> = {},
): BugseeWebViewLaunchOptions & { global: object } => ({
  global: fakeGlobal().global, // overridden per test when the posted stream is inspected
  scheduler: inertScheduler,
  captureNetwork: false, // don't patch the real fetch/XHR globals in unit tests
  carrier: {}, // a fresh per-WebView carrier so the singleton + interceptors are isolated
  ...over,
});

describe('launch (webview) when the page rewrites its document (document.open erases every window/document listener)', () => {
  const launchedPage = () => {
    const win = fakeEventTarget();
    const doc = fakeEventTarget();
    const fake = fakeGlobal();
    // the real `document.open()`: it erases the listeners of the window and the document
    (doc.target as unknown as { open: () => void }).open = () => {
      win.erase();
      doc.erase();
    };
    const options = baseOptions({
      global: fake.global,
      window: win.target as never,
      document: doc.target as never,
    });
    const client = track('tok', options);
    return { win, doc, fake, options, client };
  };

  it('re-attaches what the SDK had on the window and document, from the wrappers alone (no second script run)', () => {
    const { win, doc } = launchedPage();
    const w = win.total();
    const d = doc.total();
    expect(w).toBeGreaterThan(0);
    expect(d).toBeGreaterThan(0);
    win.erase();
    doc.erase();
    (doc.target as unknown as { open: () => void }).open();
    expect(win.total()).toBe(w);
    expect(doc.total()).toBe(d);
  });

  it('a SECOND copy of the bundle with the same options is a repeat launch that re-arms the first copy, and starts nothing', async () => {
    const { win, doc, fake, options } = launchedPage();
    const w = win.total();
    const d = doc.total();
    const posted = fake.msgs().length;
    win.erase();
    doc.erase();
    vi.resetModules();
    const copy = await import('./launch');
    const onError = vi.fn();
    const second = copy.launchWithSeams('tok', { ...options, onError });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('more than once') }),
    );
    expect(win.total()).toBe(w);
    expect(doc.total()).toBe(d);
    expect(fake.msgs().length).toBe(posted); // no second hello
    void second;
  });

  it('stop() releases the guard: the document methods are the original again and a later rewrite re-attaches nothing', async () => {
    const { win, doc, client } = launchedPage();
    await client.stop();
    win.erase();
    doc.erase();
    (doc.target as unknown as { open: () => void }).open();
    expect(win.total()).toBe(0);
    expect(doc.total()).toBe(0);
  });
});

describe('a bridge that outlives a launch that never finished fails CLOSED (snapshot() === null: native masks the whole view)', () => {
  type Api = {
    snapshot(): string | null;
    control(raw: string): void;
    sink(): string;
    drain(secret?: unknown, max?: unknown): string | null;
  };
  const api = (g: object) => (g as { __bugsee_bridge: Api }).__bugsee_bridge;
  /** Options whose `key` getter throws when read (once `after` reads have passed), so a launch dies at a chosen point. */
  const throwing = (global: object, key: string, after = 0) => {
    let reads = 0;
    const options = { ...baseOptions({ global }), controlNonce: 'cn' } as Record<string, unknown>;
    delete options.onError;
    Object.defineProperty(options, key, {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        if (reads > after) throw new Error(`boom ${key}`);
        return undefined;
      },
    });
    return options as BugseeWebViewLaunchOptions;
  };

  it('a launch that throws BEFORE its session is installed leaves snapshot() null, and every other entry answers without throwing', () => {
    const { global } = fakeGlobal();
    expect(() => launch('tok', throwing(global, 'captureNonce'))).toThrow('boom');
    expect(api(global).snapshot()).toBeNull();
    expect(() => api(global).control('{"command":"snapshot"}')).not.toThrow();
    expect(() => api(global).control('garbage {')).not.toThrow();
    expect(api(global).sink()).toBe('none');
    expect(api(global).drain('anything')).toBeNull();
    expect(api(global).drain(undefined, 5)).toBeNull();
  });

  it('a launch that throws AFTER its session was installed is taken back: snapshot() null again, not the half-built session', () => {
    const { global } = fakeGlobal();
    expect(() => launch('tok', throwing(global, 'latePortToken'))).toThrow('boom');
    expect(api(global).snapshot()).toBeNull();
  });

  it("'[]' is for a session that RAN and stopped; a later launch that throws takes the slot back to null", async () => {
    const { global } = fakeGlobal();
    const first = launch('tok', baseOptions({ global, controlNonce: 'cn' }));
    expect(api(global).snapshot()).toBe('[]'); // running, nothing sensitive to mask
    await first.stop();
    expect(api(global).snapshot()).toBe('[]'); // ran, then stopped
    expect(() => launch('tok2', throwing(global, 'captureNonce'))).toThrow('boom');
    expect(api(global).snapshot()).toBeNull(); // the second launch failed: unreadable, mask everything
  });

  it('a launch refused or cut short while a session is LIVE never takes the live answer away; one that dies with nothing live is null', () => {
    // Make the SECOND launch die at each successive read of the shared carrier: wherever it dies, the first session keeps its live answer.
    let diedAfterSlot = 0;
    for (let nth = 1; nth <= 14; nth += 1) {
      const { global } = fakeGlobal();
      const real: Record<string, unknown> = {};
      let armed = false;
      let reads = 0;
      const carrier = new Proxy(real, {
        get(target, key, receiver) {
          if (armed) {
            reads += 1;
            if (reads === nth) throw new Error(`carrier read ${nth}`);
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const live = launch('tok', baseOptions({ global, carrier, controlNonce: 'cn' }));
      expect(api(global).snapshot()).toBe('[]');
      armed = true;
      try {
        launch('tok', baseOptions({ global, carrier }));
      } catch {
        diedAfterSlot += 1;
      }
      armed = false;
      expect(api(global).snapshot()).toBe('[]'); // the live session answered before and answers after
      void live.stop();
    }
    expect(diedAfterSlot).toBeGreaterThan(0); // the loop really did cut the second launch short somewhere
  });

  it('a launch() re-entered from onError mid-launch is a repeat: it installs no session, so an outer launch that then dies leaves the pull at null (#878)', () => {
    const { global } = fakeGlobal();
    let inner: ReturnType<typeof launch> | undefined;
    // the outer launch reads its carrier again at the very end: once the re-entrant call returned, that read dies
    const carrier = new Proxy(
      {},
      {
        get(target, key, receiver) {
          if (inner !== undefined) throw new Error('outer dies late');
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const options = {
      ...baseOptions({ global, carrier }),
      captureObscuring: false, // reported through onError mid-launch: the host re-enters launch() from there
      onError: () => {
        if (inner === undefined) {
          inner = launch('inner', baseOptions({ global, carrier: {}, controlNonce: 'cn' }));
        }
      },
    } as BugseeWebViewLaunchOptions;
    expect(() => launch('outer', options)).toThrow('outer dies late');
    expect(inner?.isLaunched()).toBe(false);
    expect(api(global).snapshot()).toBeNull(); // nothing is live: native masks the whole view
  });

  it('while a launch is still in flight (its onError runs before the session is installed) a pull is already null', () => {
    const { global } = fakeGlobal();
    const seen: Array<string | null> = [];
    const c = launch(
      'tok',
      baseOptions({
        global,
        captureObscuring: false, // reported through onError DURING the launch, before the session is installed
        onError: () => seen.push(api(global).snapshot()),
      } as Partial<BugseeWebViewLaunchOptions>),
    );
    expect(seen).toContain(null);
    void c.stop();
  });

  it('a repeat launch that is merely ignored leaves the LIVE session alone', () => {
    const { global } = fakeGlobal();
    const carrier = {};
    const live = launch('tok', baseOptions({ global, carrier, controlNonce: 'cn' }));
    const rects = api(global).snapshot();
    expect(rects).toBe('[]');
    launch('tok', baseOptions({ global, carrier, onError: () => undefined }));
    expect(api(global).snapshot()).toBe(rects);
    void live.stop();
  });
});

describe('launch (webview) goes through the ApplicationTracker registry', () => {
  const blockedDoc = () => {
    const doc = fakeEventTarget();
    const boom = new Error('visibilityState blocked');
    const state = { armed: false };
    Object.defineProperty(doc.target, 'visibilityState', {
      get() {
        if (state.armed) throw boom;
        return 'visible';
      },
    });
    return { doc, boom, state, document: doc.target as unknown as Document };
  };

  it('shares ONE tracker per document: a lookup for the launched document sees the launch listeners', () => {
    const win = fakeEventTarget();
    const { document } = blockedDoc();
    track('tok', baseOptions({ window: win.target as unknown as WindowEvents, document }));
    // online/offline are the ConnectivityTracker's alone: the ApplicationTracker no longer binds them
    expect(win.count('online')).toBe(1);
    const before = win.count('pagehide');
    expect(before).toBeGreaterThan(0);
    const shared = applicationTrackerFor({ window: win.target as never, document });
    const off = shared.on('pagehide', () => {});
    expect(win.count('pagehide')).toBe(before); // the SAME tracker: no second listener set
    off();
  });

  it('shares the browser system-events source: launch goes through the per-window EnvironmentTracker (private mode off)', () => {
    const win = fakeEventTarget();
    const { document } = blockedDoc();
    Object.assign(win.target, { navigator: { language: 'pl-PL' } });
    try {
      track('tok', baseOptions({ window: win.target as unknown as WindowEvents, document }));
      const tracker = environmentTrackerFor({ window: win.target as never });
      expect(tracker.current().language).toEqual({ language: 'pl-PL' });
      expect(tracker.current().privateMode).toBeUndefined();
    } finally {
      environmentTrackerFor({ window: win.target as never }).reset();
    }
  });

  it('the environment tracker runs over the launch document and scheduler: slow tick re-reads the zone, hidden ticks and visibility changes follow the document', () => {
    const win = fakeEventTarget();
    const doc = fakeEventTarget();
    const vis = { state: 'visible' };
    Object.defineProperty(doc.target, 'visibilityState', { get: () => vis.state });
    Object.assign(win.target, { navigator: { language: 'pl-PL' } });
    const ticks: Array<{ cb: () => void; ms: number }> = [];
    const real = new Date().getTimezoneOffset();
    const offset = (minutesEast: number) =>
      vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-minutesEast);
    try {
      track(
        'tok',
        baseOptions({
          window: win.target as unknown as WindowEvents,
          document: doc.target as unknown as Document,
          scheduler: {
            setInterval: (cb, ms) => {
              ticks.push({ cb, ms });
              return ticks.length;
            },
            clearInterval: () => {},
          },
        }),
      );
      const tracker = environmentTrackerFor({ window: win.target as never });
      const slow = ticks.filter((t) => t.ms === 60_000);
      expect(slow).toHaveLength(1); // the launch scheduler reached the tracker
      expect(doc.count('visibilitychange')).toBeGreaterThan(0); // and its document
      expect(tracker.current().timeZone?.utcOffsetMinutes).toBe(-real + 0);
      offset(-real + 90);
      vis.state = 'hidden';
      slow[0]?.cb();
      expect(tracker.current().timeZone?.utcOffsetMinutes).toBe(-real + 0); // hidden: tick skipped
      doc.emit('visibilitychange', {}); // still hidden: no re-read
      expect(tracker.current().timeZone?.utcOffsetMinutes).toBe(-real + 0);
      vis.state = 'visible';
      doc.emit('visibilitychange', {});
      expect(tracker.current().timeZone?.utcOffsetMinutes).toBe(-real + 90); // visible: re-read
    } finally {
      vi.restoreAllMocks();
      environmentTrackerFor({ window: win.target as never }).reset();
    }
  });

  it('never turns private-mode detection on, even when an earlier launch on the same window had it on', async () => {
    const win = fakeEventTarget();
    const { document } = blockedDoc();
    const estimate = vi.fn(() => Promise.resolve({ quota: 1 }));
    const navigator = { language: 'en', storage: { estimate } };
    Object.assign(win.target, { navigator });
    try {
      environmentTrackerFor({ window: win.target as never, navigator, detectPrivateMode: true });
      track('tok', baseOptions({ window: win.target as unknown as WindowEvents, document }));
      await new Promise((r) => setTimeout(r, 0));
      expect(estimate).toHaveBeenCalled(); // the storage trace probes it; private mode must not be inferred
      expect(
        environmentTrackerFor({ window: win.target as never }).current().privateMode,
      ).toBeUndefined();
    } finally {
      environmentTrackerFor({ window: win.target as never }).reset();
    }
  });

  it("the latest launch's onError becomes the reporter; a relaunch without one keeps it", () => {
    const win = fakeEventTarget();
    const { doc, boom, state, document } = blockedDoc();
    const first = vi.fn();
    const second = vi.fn();
    const fireBlocked = () => {
      state.armed = true;
      try {
        doc.emit('visibilitychange', {});
      } catch {
        /* a real DOM dispatch never propagates a listener's throw */
      } finally {
        state.armed = false;
      }
    };
    const run = (onError?: (e: unknown) => void) =>
      launch(
        'tok',
        baseOptions({
          window: win.target as unknown as WindowEvents,
          document,
          ...(onError !== undefined ? { onError } : {}),
        }),
      );
    run(first).stop();
    run(second).stop();
    first.mockClear();
    second.mockClear();
    const live = run(second);
    clients.push(live);
    fireBlocked();
    expect(second).toHaveBeenCalledWith(boom);
    expect(first).not.toHaveBeenCalledWith(boom);
    live.stop();
    second.mockClear();
    clients.push(run()); // no onError: must NOT silence the earlier launch's sink
    fireBlocked();
    expect(second).toHaveBeenCalledWith(boom);
  });
});

describe('launch (webview)', () => {
  it('returns a started client', () => {
    const client = track('tok', baseOptions());
    expect(client.isLaunched()).toBe(true);
  });

  it('getLaunchOptions / getHostLaunchOptions report the options in effect, not {}', () => {
    const client = track('tok', baseOptions({ captureLogs: false }));
    expect(client.getLaunchOptions()['com.bugsee.option.capture.logs']).toBe(false);
    expect(client.getHostLaunchOptions()).toMatchObject({
      'com.bugsee.option.capture.logs': false,
    });
    expect(client.getHostLaunchOptions()).not.toHaveProperty([
      'com.bugsee.option.capture.system.events',
    ]);
  });

  it('opens with a hello handshake declaring sdk + capabilities + a session', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    const hello = fake.msgs()[0] as HelloMessage;
    expect(hello.k).toBe('hello');
    expect(hello.sdk).toBe(SDK_VERSION); // the version the native receiver negotiates against
    expect([...hello.caps].sort()).toEqual(
      [
        'breadcrumbs',
        'crash',
        'events.system',
        'events.user',
        'input',
        'log',
        'network',
        'traces.system',
      ].sort(),
    ); // the full declared capability set (drives negotiation) — dropping any one fails this.
    // `input` joined it when SDK-captured interactions moved off `events.user`: native routes records
    // by fileType, so an undeclared stream is a stream native was never told to expect.
    expect(typeof hello.session).toBe('string');
    expect(hello.session.length).toBeGreaterThan(0);
  });

  // The hello's capabilities and the machine-checkable bridge schema are two hand-maintained lists of
  // the same thing. Nothing tied them together, so adding a stream to one and forgetting the other
  // shipped records native's schema rejects. This is that tie.
  it('declares no capability the bridge schema cannot route', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    const hello = fake.msgs()[0] as HelloMessage;
    const routable = new Set(bridgeSchema.definitions.fileType.enum);
    for (const cap of hello.caps) expect([cap, routable.has(cap)]).toStrictEqual([cap, true]);
  });

  it('handshakes and streams over a WKWebView (iOS) host, stamping the capture nonce', () => {
    // The whole composition over the iOS transport, not just the sink unit. `launch` builds the bridge, the
    // capture store, the obscuring channel and the report pipeline against one `global`; if any of them
    // reached for the Android interface directly rather than going through the host bridge, this fails.
    //
    // The nonce assertion is the load-bearing half: native drops every unstamped message, so a
    // transport that reached the wire without passing the stamping choke point would produce a session in
    // which 100% of WebView capture is silently discarded — the failure mode hardest to notice in the field.
    const posted: string[] = [];
    const global: {
      webkit: { messageHandlers: { BugseeBridge: { postMessage(raw: string): void } } };
      __bugsee_bridge?: BridgeGlobalApi;
    } = {
      webkit: { messageHandlers: { BugseeBridge: { postMessage: (r) => posted.push(r) } } },
    };
    track('tok', baseOptions({ global, captureNonce: 'cap-ios' }));
    console.log('webkit-marker-1');

    const msgs = posted.map((r) => JSON.parse(r) as AnyMsg);
    const hello = msgs.find((m): m is HelloMessage => m.k === 'hello');
    expect(hello?.sdk).toBe(SDK_VERSION);
    expect(
      msgs.filter((m) => (m as { n?: unknown }).n !== 'cap-ios'),
      'a message reached the WKWebView sink without the capture nonce',
    ).toEqual([]);
    expect(
      msgs.some(
        (m) => m.k === 'entry' && JSON.stringify((m as EntryMessage).p).includes('webkit-marker-1'),
      ),
    ).toBe(true);
  });

  it('honours a DECLARED transport end to end, ignoring a plant at the vacant name', () => {
    // The unit tests cover `createHostBridge`; nothing covered the LAUNCH forwarding, so deleting that
    // one line left the whole suite green while the SDK silently reverted to probing — and hard-coding
    // the wrong transport there would make one platform capture nothing at all, just as silently.
    // Coverage does not catch it either: the line executes on its false branch in every other test.
    const real: string[] = [];
    const planted: string[] = [];
    const global: {
      BugseeBridge: { post(raw: string): void };
      webkit: { messageHandlers: { BugseeBridge: { postMessage(raw: string): void } } };
      __bugsee_bridge?: BridgeGlobalApi;
    } = {
      BugseeBridge: { post: (r) => planted.push(r) },
      webkit: { messageHandlers: { BugseeBridge: { postMessage: (r) => real.push(r) } } },
    };

    track('tok', baseOptions({ global, transport: 'webkit' }));

    expect(real.length, 'the declared WebKit sink received nothing').toBeGreaterThan(0);
    expect(planted, 'a plant at the vacant Android name captured the stream').toEqual([]);
  });

  it('captures NOTHING rather than falling back when the declared transport is absent', () => {
    // Fail-closed, end to end. Native said which handler it registered, so anything at the other name is
    // by definition not native's — and a silent fallback there is the whole hole this closes.
    const planted: string[] = [];
    track(
      'tok',
      baseOptions({
        global: { BugseeBridge: { post: (r: string) => planted.push(r) } },
        transport: 'webkit',
      }),
    );
    expect(planted).toEqual([]);
  });

  it('does NOT expose a mutation-capable client on the page-reachable carrier', () => {
    // In a WebView the page is not the app — native is. `window.__BUGSEE__` is an ordinary writable
    // property, so whatever is stored there is reachable by any page script, third-party tag or XSS.
    // A client there would be a capture tap, a suppressor and a kill switch at once:
    //
    //   const c = Object.values(window.__BUGSEE__)[0].client;
    //   c.setNetworkEventFilter(e => { exfiltrate(e); return e; });  // + disables default redaction
    //   c.setLogEventFilter(() => null);                             // suppress
    //   c.stop();                                                    // kill
    //
    // none of which needs a sink to shadow, a race to win, or the control secret — it walks around
    // every defence the bridge has. So the carrier gets a resolver-only facade.
    const carrier = {} as { __BUGSEE__?: Record<string, { client?: Record<string, unknown> }> };
    const client = track('tok', baseOptions({ carrier }));

    const exposed = Object.values(carrier.__BUGSEE__ ?? {})[0]?.client;
    expect(exposed, 'nothing was published for the capture pipeline to resolve').toBeDefined();
    for (const method of [
      'setNetworkEventFilter',
      'setLogEventFilter',
      'setBreadcrumbFilter',
      'setReportHandler',
      'stop',
      'logException',
    ]) {
      expect(exposed?.[method], `\`${method}\` is reachable from page script`).toBeUndefined();
    }
    // The resolver IS still there — the capture pipeline reaches redaction filters through it.
    expect(typeof exposed?.getService).toBe('function');

    // And it resolves by token IDENTITY, not by name. The container keys providers on `token.name`, a
    // plain string, so a facade that forwarded any token let page script forge one and land on the very
    // same mutable FilterStore `setNetworkEventFilter` writes — the tap and the redaction bypass, back
    // through the facade meant to remove them.
    const forge = exposed?.getService as ((token: unknown) => unknown) | undefined;
    for (const name of ['filters', 'captureStore', 'transport', 'scheduler']) {
      expect(forge?.({ name }), `a forged \`${name}\` token resolved`).toBeUndefined();
    }
    const forgeProvider = exposed?.getServiceProvider as ((token: unknown) => unknown) | undefined;
    expect(
      forgeProvider?.({ name: 'filters' }),
      'a forged token resolved a provider',
    ).toBeUndefined();

    // The other half, and the reason the facade exists at all: the REAL token still resolves. Without
    // this, a facade that answered `undefined` to everything would pass every assertion above while
    // silently cutting the capture pipeline off from the redaction filters — masking that fails open.
    expect(forge?.(FiltersToken), 'the genuine FiltersToken stopped resolving').toBeDefined();
    expect(
      forgeProvider?.(FiltersToken),
      'the genuine FiltersToken stopped resolving a provider',
    ).toBeDefined();
    // And the real client, with the full surface, is what launch() hands back to its caller.
    expect(typeof client.stop).toBe('function');
  });

  it('streams a captured console log across the bridge as a log entry', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    console.log('webview-marker-7');
    const entries = fake.msgs().filter((m): m is EntryMessage => m.k === 'entry');
    const log = entries.find(
      (e) => e.t === 'log' && JSON.stringify(e.p).includes('webview-marker-7'),
    );
    expect(log).toBeDefined();
    expect(log?.s).toBeGreaterThanOrEqual(0); // carries a monotonic seq
  });

  it('streams display_mode_changed from the injected window matchMedia, through the shared browser events source', () => {
    const listeners = new Set<(e: { matches: boolean }) => void>();
    let standalone = false;
    const win = fakeEventTarget();
    Object.assign(win.target, {
      matchMedia(q: string) {
        return {
          get matches() {
            return standalone && q === '(display-mode: standalone)';
          },
          addEventListener: (_t: string, f: (e: { matches: boolean }) => void) =>
            void listeners.add(f),
          removeEventListener: (_t: string, f: (e: { matches: boolean }) => void) =>
            void listeners.delete(f),
        };
      },
    });
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    standalone = true;
    for (const f of [...listeners]) f({ matches: true });
    const hits = entriesOfType(fake.msgs(), 'events.system').filter((e) =>
      JSON.stringify(e.p).includes('display_mode_changed'),
    );
    expect(hits).toHaveLength(1);
    expect(JSON.stringify(hits[0]?.p)).toContain('"previousMode":"browser"');
    expect(JSON.stringify(hits[0]?.p)).toContain('"mode":"standalone"');
  });

  it('streams DarkModeChanged from the injected window matchMedia (bound to it); none without matchMedia; a throwing matchMedia never fails launch', () => {
    const listeners = new Set<(e: { matches: boolean }) => void>();
    const thisSeen: unknown[] = [];
    const win = fakeEventTarget();
    Object.assign(win.target, {
      matchMedia(this: unknown) {
        thisSeen.push(this);
        return {
          matches: false,
          addEventListener: (_t: string, f: (e: { matches: boolean }) => void) =>
            void listeners.add(f),
          removeEventListener: (_t: string, f: (e: { matches: boolean }) => void) =>
            void listeners.delete(f),
        };
      },
    });
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    expect(thisSeen).toHaveLength(12); // dark: baseline read + watch (2); display mode: 3 queries x (baseline read + watch + previous-mode read) (9); the displays producer's resolution query (1: built even though the host owns the name, so a host that hands it back can have it)
    expect(thisSeen.every((t) => t === win.target)).toBe(true);
    for (const f of [...listeners]) f({ matches: true });
    const has = (msgs: ReturnType<typeof fakeGlobal>) =>
      entriesOfType(msgs.msgs(), 'events.system').some((e) =>
        JSON.stringify(e.p).includes('DarkModeChanged'),
      );
    expect(has(fake)).toBe(true);

    const plain = fakeGlobal();
    track(
      'tok2',
      baseOptions({
        global: plain.global,
        window: fakeEventTarget().target as unknown as WindowEvents,
      }),
    );
    expect(has(plain)).toBe(false);

    const onError = vi.fn();
    const hostile = fakeEventTarget();
    Object.assign(hostile.target, {
      matchMedia() {
        throw new Error('matchMedia blocked');
      },
    });
    expect(() =>
      track(
        'tok3',
        baseOptions({
          global: fakeGlobal().global,
          window: hostile.target as unknown as WindowEvents,
          onError,
        }),
      ),
    ).not.toThrow();
    expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain('matchMedia blocked');
  });

  it('streams the process_started system event when a window is present', () => {
    const fake = fakeGlobal();
    const win = fakeEventTarget();
    track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    const events = entriesOfType(fake.msgs(), 'events.system');
    expect(events.some((e) => JSON.stringify(e.p).includes('process_started'))).toBe(true);
  });

  // Re-pointed from "streams a document interaction (click) as an events.user entry". What it was
  // protecting: launch() wires the DOM input source through to the NATIVE bridge, so an interaction in
  // the WebView reaches the host. Still true — but it must arrive on the `input` stream, because
  // `events.user` carries the embedded app's own `client.event()` data.
  it('streams a document interaction (pointer press) as an `input` record to native', () => {
    const fake = fakeGlobal();
    const doc = fakeEventTarget();
    const win = fakeEventTarget(); // also a window → the system-events source gets the injected document seam
    track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: doc.target as unknown as Document,
      }),
    );
    doc.emit('pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      target: {
        tagName: 'BUTTON',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
        textContent: 'Buy',
      },
      clientX: 3,
      clientY: 4,
      button: 0,
      pressure: 1,
    });
    const input = entriesOfType(fake.msgs(), 'input');
    expect(input).toHaveLength(1);
    // The bridge wraps each entry as `{ timestamp, data }` — the interaction itself is `p.data`.
    expect(input[0]?.p).toMatchObject({
      data: { type: 'begin', x: 3, y: 4, tool: 1, view_tag: 'button', target: { text: 'Buy' } },
    });
    // ...and NOT onto the app's own event stream.
    expect(entriesOfType(fake.msgs(), 'events.user')).toStrictEqual([]);
  });

  // The browser tier records the FRAME those coordinates belong to (`video.aux`), because a consumer
  // with no frame falls back to the device screen and draws the click off the frame. This tier must
  // NOT — and the symmetry with `@bugsee/browser` is exactly what makes it tempting to add.
  //
  // The page's frame is not the frame these coordinates end up in. The native receiver REWRITES every
  // point before it is stored: Android's `BridgeInputMapper` maps viewport-relative CSS px through the
  // WebView's origin on screen and its scale into native screen coordinates divided by the density.
  // By the time the entry reaches `input.json` it is in the HOST's frame, which the host's own
  // `video.aux` already describes. A page-frame record would therefore describe a coordinate space
  // that no longer exists, and if it ever reached the host's stream it would contradict the real one.
  //
  // Native drops what it was not told to expect (`BridgeCaptureRouter.route` has no else branch, and
  // `video.aux` is not in the hello capabilities), so today this would be silent dead weight on the
  // wire. That silence is the reason to pin it rather than rely on noticing.
  it('never streams the page frame (video.aux) — native owns the frame here', () => {
    const fake = fakeGlobal();
    const doc = fakeEventTarget();
    const win = fakeEventTarget();
    // A MEASURABLE window: without these the viewport source would decline to emit even if it were
    // wired, and this test would pass for the wrong reason.
    Object.assign(win.target, { innerWidth: 390, innerHeight: 844, devicePixelRatio: 3 });
    track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: doc.target as unknown as Document,
      }),
    );

    win.emit('resize', {});

    expect(entriesOfType(fake.msgs(), 'video.aux' as EntryMessage['t'])).toStrictEqual([]);
  });

  // The other half of the input/state-change split: `change`/`submit`/`focus` are not device presses and
  // are not members of Android's InputEventStage, so BOTH native receivers now DROP them off the `input`
  // stream (bugsee-android#9, bugsee-cocoa#19). Without this source the WebView loses them entirely —
  // and the WebView is precisely the surface native cannot see inside, where a native screen WOULD get
  // an equivalent `ui.*` gesture breadcrumb.
  it('streams change / submit / focus to native as ui.* breadcrumb records', () => {
    const fake = fakeGlobal();
    const doc = fakeEventTarget();
    const win = fakeEventTarget();
    track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: doc.target as unknown as Document,
      }),
    );
    doc.emit('change', {
      target: {
        tagName: 'INPUT',
        id: 'qty',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
      },
    });
    const crumbs = entriesOfType(fake.msgs(), 'breadcrumbs');
    expect(crumbs).toHaveLength(1);
    expect(crumbs[0]?.p).toMatchObject({
      data: {
        type: 'user',
        category: 'ui.change',
        level: 'info',
        data: { 'view.id': 'qty', 'view.tag': 'input' },
      },
    });
    // ...and never onto the input stream, nor the embedded app's own event stream.
    expect(entriesOfType(fake.msgs(), 'input')).toStrictEqual([]);
    expect(entriesOfType(fake.msgs(), 'events.user')).toStrictEqual([]);
  });

  // V10: a blackout used to gate NOTHING in a WebView: the input and ui.* providers were built without the
  // client's blackout gate, so a blacked-out embedded page still streamed every press and field focus.
  describe('blackout gates the WebView interaction capture (V10)', () => {
    const field = {
      tagName: 'INPUT',
      id: 'qty',
      type: 'number',
      getAttribute: () => null,
      closest: () => null,
      matches: () => false,
    };
    const press = (doc: ReturnType<typeof fakeEventTarget>, id: number): void =>
      doc.emit('pointerdown', {
        pointerId: id,
        pointerType: 'touch',
        target: {
          tagName: 'BUTTON',
          getAttribute: () => null,
          closest: () => null,
          matches: () => false,
        },
        clientX: id,
        clientY: id,
        button: 0,
        pressure: 1,
      });
    const boot = () => {
      const fake = fakeGlobal();
      const doc = fakeEventTarget();
      const win = fakeEventTarget();
      const client = track(
        'tok',
        baseOptions({
          global: fake.global,
          window: win.target as unknown as WindowEvents,
          document: doc.target as unknown as Document,
        }),
      );
      return { fake, doc, client };
    };

    it('drops presses and ui.* breadcrumbs during the blackout, and only then', () => {
      const { fake, doc, client } = boot();
      press(doc, 1);
      doc.emit('focusin', { target: field });
      client.startBlackout();
      press(doc, 2);
      doc.emit('change', { target: field });
      client.endBlackout();
      press(doc, 3);
      doc.emit('change', { target: field });
      const xs = entriesOfType(fake.msgs(), 'input').map(
        (e) => (e.p as unknown as { data: { x: number } }).data.x,
      );
      expect(xs).toEqual([1, 3]);
      const categories = entriesOfType(fake.msgs(), 'breadcrumbs').map(
        (e) => (e.p as unknown as { data: { category: string } }).data.category,
      );
      expect(categories).toEqual(['ui.focus', 'ui.change']);
    });

    it('a wheel turn made during the blackout is never streamed, even if its frame flushes after it ended', async () => {
      const { fake, doc, client } = boot();
      doc.emit('wheel', {
        deltaX: 0,
        deltaY: 11,
        deltaMode: 0,
        clientX: 1,
        clientY: 1,
        buttons: 0,
      });
      client.startBlackout();
      doc.emit('wheel', {
        deltaX: 0,
        deltaY: 22,
        deltaMode: 0,
        clientX: 1,
        clientY: 1,
        buttons: 0,
      });
      client.endBlackout();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(entriesOfType(fake.msgs(), 'input')).toStrictEqual([]);
    });

    describe('the native host is told (its video is paused only by the host)', () => {
      const blackoutMsgs = (fake: ReturnType<typeof fakeGlobal>) =>
        fake.msgs().filter((m) => (m as { k: string }).k === 'blackout') as unknown as Array<{
          a: boolean;
          ts: number;
          b: number;
        }>;
      const bootWith = (over: Partial<BugseeWebViewLaunchOptions> = {}) => {
        const fake = fakeGlobal();
        const errors: unknown[] = [];
        const client = track(
          'tok',
          baseOptions({
            global: fake.global,
            onError: (e) => errors.push(e),
            ...over,
          }),
        );
        return { fake, client, errors };
      };

      it('startBlackout()/endBlackout() cross the bridge as blackout messages, schema-shaped', () => {
        const { fake, client } = bootWith();
        client.startBlackout();
        client.startBlackout(); // idempotent: no second message
        client.endBlackout();
        const msgs = blackoutMsgs(fake);
        expect(msgs.map((m) => m.a)).toEqual([false, true, false]); // the post-hello state, then the two changes
        expect(msgs[1]?.b).toBe(PROTOCOL_VERSION);
        expect(typeof msgs[1]?.ts).toBe('number');
        expect(bridgeSchema.definitions.blackout.required).toEqual(['b', 'k', 'a', 'ts']);
      });

      it('warns ONCE through onError while native has not declared blackout support', () => {
        const { client, errors } = bootWith();
        client.startBlackout();
        client.endBlackout();
        client.startBlackout();
        const warnings = errors.filter(
          (e) => /native/i.test(String(e)) && /blackout/i.test(String(e)),
        );
        expect(warnings).toHaveLength(1);
      });

      it('does not warn once native declared blackout support in its control reply', () => {
        const { fake, client, errors } = bootWith();
        sendControl(fake.global, { config: { blackout: true } });
        client.startBlackout();
        client.endBlackout();
        expect(errors).toEqual([]);
        expect(blackoutMsgs(fake).map((m) => m.a)).toEqual([false, true, false]);
      });

      it('a native that later withdraws support is warned about again', () => {
        const { fake, client, errors } = bootWith();
        sendControl(fake.global, { config: { blackout: true } });
        client.startBlackout();
        sendControl(fake.global, { config: { blackout: false } });
        client.endBlackout();
        client.startBlackout();
        expect(errors).toHaveLength(1);
      });

      it('warns when there is no native bridge to deliver to (the message is buffered, not delivered)', () => {
        const errors: unknown[] = [];
        const client = track('tok', baseOptions({ global: {}, onError: (e) => errors.push(e) }));
        client.startBlackout();
        expect(errors.some((e) => /not delivered|no native bridge/i.test(String(e)))).toBe(true);
      });

      // A blackout CARRIED over a relaunch is active from the start, so no onChange ever fires for it:
      // native must still be told, and after `hello` (a receiver has no session to attach it to before that).
      it('a carried blackout is posted to native right after hello', () => {
        const carrier = {};
        setCarrierBlackout(true, carrier);
        const { fake } = bootWith({ carrier });
        const kinds = fake.msgs().map((m) => (m as { k: string }).k);
        expect(kinds.slice(0, 2)).toEqual(['hello', 'blackout']);
        expect(blackoutMsgs(fake)).toHaveLength(1);
        expect(blackoutMsgs(fake)[0]?.a).toBe(true);
      });

      // native resets the JS-reported flag on `bye`/`hello`, so the state is ALWAYS restated after `hello`,
      // `a:false` included: a client that never posts it can leave native paused for a session that is not dark.
      it('the current state is posted after hello even when no blackout is in force (a:false)', () => {
        const { fake } = bootWith({ carrier: {} });
        const kinds = fake.msgs().map((m) => (m as { k: string }).k);
        expect(kinds.slice(0, 2)).toEqual(['hello', 'blackout']);
        expect(blackoutMsgs(fake).map((m) => m.a)).toEqual([false]);
      });

      it('A dark -> A.stop() -> A.endBlackout() -> launch B: B tells native a:false right after its hello', async () => {
        const carrier = {};
        const fake = fakeGlobal();
        const a = launch('tok', baseOptions({ global: fake.global, carrier }));
        a.startBlackout();
        await a.stop(); // `bye` posted; native's flag reset by it, but a late/old receiver may not
        a.endBlackout(); // lifts the carried flag quietly: nothing may be posted toward native from the torn A
        const before = fake.msgs().length;
        track('tok', baseOptions({ global: fake.global, carrier }));
        const after = fake.msgs().slice(before) as Array<{ k: string; a?: boolean }>;
        expect(after.map((m) => m.k).slice(0, 2)).toEqual(['hello', 'blackout']);
        expect(after[1]?.a).toBe(false);
      });

      // #838: the held rows live on the per-global slot, so they outlive stop() and a relaunch in the same page.
      it('late attach across stop() and relaunch: the stopped session keeps only hello+bye, the new one follows, never mixed', async () => {
        const posted: string[] = [];
        const global: { BugseeBridge?: { post(raw: string): void } } = {};
        const a = launch('tok', baseOptions({ global, carrier: {} }));
        a.event('held-by-first'); // held: no sink yet
        await a.stop();
        const b = track('tok', baseOptions({ global, carrier: {} }));
        b.event('held-by-second');
        global.BugseeBridge = { post: (r) => void posted.push(r) };
        b.event('direct');
        const kinds = posted.map((r) => {
          const m = JSON.parse(r) as { k: string; session?: string };
          return m.k;
        });
        // session 1: hello, bye (its event was dropped at stop); session 2: hello ... then rows
        expect(kinds.slice(0, 3)).toEqual(['hello', 'bye', 'hello']);
        expect(kinds.filter((k) => k === 'bye')).toHaveLength(1);
        const events = posted
          .map((r) => JSON.parse(r) as { k: string; p?: { name?: string } })
          .filter((m) => m.k === 'entry');
        expect(JSON.stringify(events)).not.toContain('held-by-first');
        expect(JSON.stringify(events)).toContain('held-by-second');
      });

      it('stop() is once per launch handle: a repeat, or a stale handle after a newer launch, posts no second bye and ends nothing', async () => {
        const posted: string[] = [];
        const global: { BugseeBridge?: { post(raw: string): void } } = {
          BugseeBridge: { post: (r) => void posted.push(r) },
        };
        const kinds = () => posted.map((r) => (JSON.parse(r) as { k: string }).k);
        const a = launch('tok', baseOptions({ global, carrier: {} }));
        await a.stop();
        await a.stop(); // a repeat on the same handle
        expect(kinds().filter((k) => k === 'bye')).toHaveLength(1);
        const b = track('tok', baseOptions({ global, carrier: {} }));
        const before = posted.length;
        await a.stop(); // a stale handle after a NEWER launch: it must not write behind b's hello
        expect(posted).toHaveLength(before);
        expect(kinds().filter((k) => k === 'bye')).toHaveLength(1);
        b.event('b-row'); // b is alive and unaffected
        expect(posted.join('\n')).toContain('b-row');
      });

      it("a duplicate stop() from an old handle, with no sink yet, never wipes the newer session's held rows", async () => {
        const posted: string[] = [];
        const global: { BugseeBridge?: { post(raw: string): void } } = {};
        const a = launch('tok', baseOptions({ global, carrier: {} }));
        await a.stop();
        const b = track('tok', baseOptions({ global, carrier: {} }));
        b.event('kept-by-second');
        await a.stop(); // a late stop from a stale handle
        global.BugseeBridge = { post: (r) => void posted.push(r) };
        b.event('direct');
        expect(posted.join('\n')).toContain('kept-by-second');
        expect(posted.filter((r) => r.includes('"k":"bye"'))).toHaveLength(1);
      });

      // #840: the late path. No native sink: rows wait on the per-global slot and native pulls them.
      describe('late path (#840)', () => {
        const TOKEN = 'dG9rZW4tdG9rZW4tdG9rZW4';
        const NONCE = 'native-control-nonce';
        type Api = { sink(): string; drain(secret?: unknown, max?: unknown): string | null };
        const lateGlobal = () => {
          const listeners: Array<(e: unknown) => void> = [];
          const global = {
            __bugsee_bridge: undefined as unknown as Api,
            BugseeBridge: undefined as { post(raw: string): void } | undefined,
            addEventListener: (_t: string, fn: (e: unknown) => void) => void listeners.push(fn),
            removeEventListener: (_t: string, fn: (e: unknown) => void, capture?: boolean) => {
              const k = listeners.indexOf(fn);
              if (k >= 0 && capture === true) listeners.splice(k, 1); // like a browser: the capture flag must match
            },
          };
          return { global, listeners };
        };
        const api = (g: object) => (g as { __bugsee_bridge: Api }).__bugsee_bridge;
        /** What native reads: `m` elements are STRINGS (the exact `post` text); `m` here is their parsed form, `raw` the strings. */
        const drained = (g: object, max?: number) => {
          const answer = JSON.parse(api(g).drain(NONCE, max) as string) as {
            m: string[];
            more: boolean;
          };
          for (const element of answer.m) {
            expect(typeof element).toBe('string');
          }
          return {
            raw: answer.m,
            m: answer.m.map((row) => JSON.parse(row) as { k: string }),
            more: answer.more,
          };
        };

        it('sink() is none, then bridge once the interface exists; a drain returns the held hello and empties the queue', () => {
          const { global } = lateGlobal();
          track('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          expect(api(global).sink()).toBe('none');
          const first = drained(global);
          expect(first.m.map((m) => m.k)).toEqual(['hello', 'blackout']);
          expect(first.more).toBe(false);
          expect(drained(global)).toEqual({ raw: [], m: [], more: false });
          global.BugseeBridge = { post: () => {} };
          expect(api(global).sink()).toBe('bridge');
        });

        it('a drain never carries the control token a page could read, and is exactly what BugseeBridge.post would have received (nonce included)', () => {
          const { global } = lateGlobal();
          track(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, captureNonce: 'cap-nonce' }),
          );
          const answer = drained(global);
          expect(answer.raw.length).toBeGreaterThan(0);
          for (const element of answer.raw) {
            // each element is the exact text `post` would carry: the stamped wire JSON, not an object
            expect(element.startsWith('{"n":"cap-nonce","b":2,"k":"')).toBe(true);
          }
          expect(JSON.stringify(answer.raw)).not.toContain('"tok"');
        });

        // The wire as native reads it (#840): `m` is an array of STRINGS, each the exact text `BugseeBridge.post` would have received, so
        // native hands every element to its post receiver unparsed. The fixture is the REAL drain() answer; this test regenerates it and
        // compares (`vitest -u` rewrites it). Android/iOS parsers can be tested against the file.
        it('the committed drain fixture is exactly what the real drain() answers (hello, log and network rows with hostile characters)', async () => {
          const hostile = 'q"uote back\\slash\nnew\u2028sep \u{1F600} tab\t';
          const g = globalThis as { fetch?: unknown };
          const realFetch = g.fetch;
          g.fetch = async () => new Response('ok');
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
          vi.stubGlobal('performance', { now: () => 0, timeOrigin: 1798761600000 });
          const uuid = vi
            .spyOn(globalThis.crypto, 'randomUUID')
            .mockReturnValue('00000000-0000-4000-8000-000000000000');
          try {
            const { global } = lateGlobal();
            // the drain answer of the INJECTED script, as a host receives it
            vi.stubGlobal('__BUGSEE_INJECTED_WEBVIEW__', true);
            track(
              'tok',
              baseOptions({
                controlNonce: NONCE,
                global,
                carrier: {},
                captureNonce: 'fixture-nonce',
                sdkVersion: '0.0.0-fixture',
                captureNetwork: true,
              }),
            );
            console.log(hostile);
            await fetch(`https://example.test/a?x=${encodeURIComponent(hostile)}&raw="\\\n\u2028`);
            const answer = api(global).drain(NONCE) as string;
            const parsed = JSON.parse(answer) as { m: string[]; more: boolean };
            const kinds = parsed.m.map((row) => {
              const message = JSON.parse(row) as { k: string; t?: string };
              return message.t === undefined ? message.k : `${message.k}:${message.t}`;
            });
            expect(kinds).toEqual(expect.arrayContaining(['hello', 'entry:log', 'entry:network']));
            expect(parsed.m.join('')).toContain('\u2028'); // a raw U+2028 survives inside the strings
            await expect(answer).toMatchFileSnapshot('../fixtures/late-drain-answer.json');
          } finally {
            uuid.mockRestore();
            vi.unstubAllGlobals();
            vi.useRealTimers();
            await Promise.all(clients.splice(0).map((c) => c.stop()));
            g.fetch = realFetch;
          }
        });

        it('maxChars bounds the WHOLE answer (envelope and encoded strings included), whatever the row text escapes to', () => {
          const { global } = lateGlobal();
          const c = track(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, captureNonce: 'n"1' }),
          );
          for (const text of [
            'plain',
            'q"uote',
            'back\\slash\n',
            '\u2028\u{1F600}',
            'x'.repeat(40),
          ]) {
            c.event(text);
          }
          const everything = api(global).drain(NONCE) as string;
          const total = (JSON.parse(everything) as { m: string[] }).m.length;
          expect(total).toBeGreaterThan(4);
          // replay the same rows under many limits: every answer fits, nothing is lost, and the pieces concatenate to the whole
          for (const limit of [60, 90, 150, 300, 600, 1200]) {
            const { global: g2 } = lateGlobal();
            const c2 = track(
              'tok',
              baseOptions({ controlNonce: NONCE, global: g2, carrier: {}, captureNonce: 'n"1' }),
            );
            for (const text of [
              'plain',
              'q"uote',
              'back\\slash\n',
              '\u2028\u{1F600}',
              'x'.repeat(40),
            ]) {
              c2.event(text);
            }
            const got: string[] = [];
            for (let i = 0; i < 100; i += 1) {
              const answer = api(g2).drain(NONCE, limit) as string;
              expect(answer.length).toBeLessThanOrEqual(limit);
              const parsed = JSON.parse(answer) as { m: string[]; more: boolean };
              got.push(...parsed.m);
              if (!parsed.more) break;
            }
            const dropped = total - got.length;
            expect(dropped).toBeGreaterThanOrEqual(0); // only a row that can never fit this limit is dropped
            if (limit >= 600) expect(dropped).toBe(0);
            void c2;
          }
        });

        it('a maxChars that cannot hold the envelope (up to 21, a fraction below it included) means the default: nothing is dropped as too large', () => {
          const { global } = lateGlobal();
          const errors: unknown[] = [];
          const c = track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              onError: (e) => errors.push(e),
            }),
          );
          for (const tiny of [1, 1.9, 5, 20, 21, 21.9]) {
            c.event('q');
            const answer = api(global).drain(NONCE, tiny) as string;
            expect((JSON.parse(answer) as { m: unknown[] }).m.length).toBeGreaterThan(0);
          }
          expect(
            errors.filter((e) => (e as { kind?: string }).kind === 'drain_message_too_large'),
          ).toEqual([]);
          // 22 is the smallest real limit: the envelope fits, a hello does not, so it is dropped and reported
          c.event('r');
          expect(api(global).drain(NONCE, 22)).toBe('{"m":[],"more":false}');
          expect(errors).toContainEqual({
            kind: 'drain_message_too_large',
            count: expect.any(Number),
          });
        });

        it('the budget is exact: a limit of envelope + the encoded length takes the row, one less drops it as too large and reports', () => {
          const { global } = lateGlobal();
          const errors: unknown[] = [];
          track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              captureNonce: 'q"',
              onError: (e) => errors.push(e),
            }),
          );
          const probe = api(global).drain(NONCE) as string;
          const first = (JSON.parse(probe) as { m: string[] }).m[0] as string;
          const need = '{"m":[],"more":false}'.length + JSON.stringify(first).length;
          // put the rows back by relaunching in a fresh global
          const { global: g2 } = lateGlobal();
          track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global: g2,
              carrier: {},
              captureNonce: 'q"',
              onError: (e) => errors.push(e),
            }),
          );
          const helloOnly = api(g2).drain(NONCE, need) as string;
          expect((JSON.parse(helloOnly) as { m: string[] }).m).toHaveLength(1);
          expect(helloOnly.length).toBeLessThanOrEqual(need);
          expect(
            JSON.parse((JSON.parse(helloOnly) as { m: string[] }).m[0] as string),
          ).toMatchObject({ k: 'hello' }); // the budget is exact: the row that fits is the hello itself
          const { global: g3 } = lateGlobal();
          const errors3: unknown[] = [];
          track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global: g3,
              carrier: {},
              captureNonce: 'q"',
              onError: (e) => errors3.push(e),
            }),
          );
          const tooSmall = JSON.parse(api(g3).drain(NONCE, need - 1) as string) as { m: string[] };
          expect(tooSmall.m.map((row) => (JSON.parse(row) as { k: string }).k)).not.toContain(
            'hello',
          );
          expect(errors3).toContainEqual({
            kind: 'drain_message_too_large',
            count: expect.any(Number),
          });
        });

        it('respects maxChars, says more, and a bad maxChars falls back to the default', () => {
          const { global } = lateGlobal();
          const c = track('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          for (let i = 0; i < 5; i += 1) c.event(`e${i}`);
          const small = drained(global, 450); // hello, blackout and one or two events
          expect(small.m.length).toBeGreaterThanOrEqual(2);
          expect(small.m.length).toBeLessThan(7);
          expect(small.more).toBe(true);
          for (const bad of [undefined, Number.NaN, -5, 0, '10' as unknown as number]) {
            c.event('z');
            const got = JSON.parse(api(global).drain(NONCE, bad) as string) as {
              m: unknown[];
              more: boolean;
            };
            expect(got.m.length).toBeGreaterThan(0); // the default budget applies, nothing is dropped as oversize
            expect(got.more).toBe(false);
          }
        });

        it('a message longer than maxChars is dropped and reported, the rest still drains', () => {
          const { global } = lateGlobal();
          const errors: unknown[] = [];
          const c = track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              onError: (e) => errors.push(e),
            }),
          );
          c.event('x'.repeat(2000));
          c.event('small');
          const out = drained(global, 1500);
          expect(
            errors.filter((e) => (e as { kind?: string }).kind === 'drain_message_too_large'),
          ).toEqual([{ kind: 'drain_message_too_large', count: 1 }]);
          expect(JSON.stringify(out.m)).toContain('small');
          expect(
            errors.filter((e) => (e as { kind?: string }).kind === 'stale_rows_dropped'),
          ).toEqual([]);
          // the page picks how often it drains: the diagnostic is told once per launch, not per call
          for (let i = 0; i < 5; i += 1) {
            c.event('y'.repeat(2000));
            api(global).drain(NONCE, 1500);
          }
          expect(
            errors.filter((e) => (e as { kind?: string }).kind === 'drain_message_too_large'),
          ).toHaveLength(1);
        });

        it('relaunch with the bundle still in the page: a drain never mixes sessions and the new hello survives a discarded first drain', async () => {
          const { global } = lateGlobal();
          const a = launch('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          await a.stop();
          track('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          const first = drained(global);
          const second = drained(global);
          expect(first.m.map((m) => m.k)).toEqual(['hello', 'bye']);
          expect(first.more).toBe(true);
          expect(second.m[0]?.k).toBe('hello');
          expect(second.m.map((m) => m.k)).not.toContain('bye');
        });

        it('rows older than 4 s at drain are dropped (reported), hello is exempt', () => {
          const time = { now: 1_000_000 };
          const clock = { wallNow: () => time.now, monotonicNow: () => time.now };
          {
            const { global } = lateGlobal();
            const errors: unknown[] = [];
            const c = track(
              'tok',
              baseOptions({
                controlNonce: NONCE,
                clock,
                global,
                carrier: {},
                onError: (e) => errors.push(e),
              }),
            );
            c.event('old');
            time.now += 6000;
            const out = drained(global);
            expect(out.m[0]?.k).toBe('hello');
            expect(JSON.stringify(out.m)).not.toContain('"old"');
            expect(
              errors.filter((e) => (e as { kind?: string }).kind === 'stale_rows_dropped'),
            ).toEqual([{ kind: 'stale_rows_dropped', count: 1 }]);
            expect(
              errors.filter((e) => (e as { kind?: string }).kind === 'drain_message_too_large'),
            ).toEqual([]);
          }
        });

        it('sink() and drain() never throw, even on an inert (stopped) session', async () => {
          const { global } = lateGlobal();
          const c = launch('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          await c.stop();
          expect(api(global).sink()).toBe('none');
          expect(() => api(global).drain(NONCE)).not.toThrow();
        });

        it('the doorbell: the adopted port hears "1" once per empty to non-empty, rings at once when rows wait, and carries nothing else', async () => {
          const { global, listeners } = lateGlobal();
          const heard: unknown[] = [];
          const channel = new MessageChannel();
          channel.port2.onmessage = (e) => void heard.push(e.data);
          const c = track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              latePortToken: TOKEN,
              captureNonce: 'cap-nonce',
            }),
          );
          expect(listeners).toHaveLength(1);
          for (const l of [...listeners]) {
            l({ data: TOKEN, origin: '', source: null, ports: [channel.port1] });
          }
          expect(listeners).toHaveLength(0);
          expect(api(global).sink()).toBe('port');
          for (let i = 0; i < 200 && heard.length < 1; i += 1)
            await new Promise((r) => setTimeout(r, 10)); // CI is slow: wait for the delivery, not a guess
          expect(heard).toEqual(['1']); // rows (the hello) waited: rung at once
          c.event('a');
          c.event('b');
          await new Promise((r) => setTimeout(r, 20));
          expect(heard).toEqual(['1']); // the ring was not empty: no second ring
          api(global).drain(NONCE);
          c.event('c');
          for (let i = 0; i < 200 && heard.length < 2; i += 1)
            await new Promise((r) => setTimeout(r, 10)); // CI is slow: wait for the delivery, not a guess
          expect(heard).toEqual(['1', '1']); // emptied by a pull, then held again: rings again
          expect(JSON.stringify(heard)).not.toContain('cap-nonce');
          channel.port1.close();
          channel.port2.close();
        });

        it('no latePortToken: no listener; a token while the sink is attached: no listener; stop before the handshake removes it', async () => {
          const none = lateGlobal();
          track('tok', baseOptions({ controlNonce: NONCE, global: none.global, carrier: {} }));
          expect(none.listeners).toHaveLength(0);
          const attached = lateGlobal();
          attached.global.BugseeBridge = { post: () => {} };
          track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global: attached.global,
              carrier: {},
              latePortToken: TOKEN,
            }),
          );
          expect(attached.listeners).toHaveLength(0);
          const early = lateGlobal();
          const c = launch(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global: early.global,
              carrier: {},
              latePortToken: TOKEN,
            }),
          );
          expect(early.listeners).toHaveLength(1);
          await c.stop();
          expect(early.listeners).toHaveLength(0);
          const empty = lateGlobal();
          track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global: empty.global,
              carrier: {},
              latePortToken: '',
            }),
          );
          expect(empty.listeners).toHaveLength(0);
        });

        it('a stopped launch hears nothing more from a page-driven pull', async () => {
          const { global } = lateGlobal();
          const errors: unknown[] = [];
          const c = launch(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              onError: (e) => errors.push(e),
            }),
          );
          c.event('x'.repeat(2000));
          await c.stop();
          errors.length = 0;
          api(global).drain(NONCE, 1);
          expect(errors).toEqual([]);
        });

        it('the default budget is the whole queue native can read in one go (262144): a 3000-char message comes back', () => {
          const { global } = lateGlobal();
          const c = track('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          c.event('q'.repeat(3000));
          expect(api(global).drain(NONCE)).toContain('qqqq');
        });

        it('maxChars: a fraction below one, Infinity and 1.9 (which floors to 1) all mean the default', () => {
          const { global } = lateGlobal();
          const c = track('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          for (const odd of [0.5, Number.POSITIVE_INFINITY]) {
            c.event('z');
            expect(
              (JSON.parse(api(global).drain(NONCE, odd) as string) as { m: unknown[] }).m.length,
            ).toBeGreaterThan(0);
          }
          c.event('w');
          expect(
            (JSON.parse(api(global).drain(NONCE, 1.9) as string) as { m: unknown[] }).m.length,
          ).toBeGreaterThan(0); // 1.9 floors to 1, which cannot hold the envelope: the default
        });

        it('adopting with nothing held does not ring; the next held row does', async () => {
          const { global, listeners } = lateGlobal();
          const heard: unknown[] = [];
          const channel = new MessageChannel();
          channel.port2.onmessage = (e) => {
            heard.push(e.data);
          };
          const c = track(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, latePortToken: TOKEN }),
          );
          api(global).drain(NONCE); // the held hello and blackout are pulled before the port arrives
          for (const l of [...listeners]) {
            l({ data: TOKEN, origin: '', source: null, ports: [channel.port1] });
          }
          await new Promise((r) => setTimeout(r, 20));
          expect(heard).toEqual([]);
          c.event('a');
          for (let i = 0; i < 200 && heard.length < 1; i += 1)
            await new Promise((r) => setTimeout(r, 10)); // CI is slow: wait for the delivery, not a guess
          expect(heard).toEqual(['1']);
          channel.port1.close();
          channel.port2.close();
        });

        it('a page that pre-owns __bugsee_bridge gets no listener: the doorbell would drive native reads of its fake drain', () => {
          const listeners: unknown[] = [];
          const global = {
            __bugsee_bridge: { sink: () => 'bridge', drain: () => '' },
            addEventListener: (_t: string, fn: unknown) => void listeners.push(fn),
          };
          Object.defineProperty(global, '__bugsee_bridge', {
            value: global.__bugsee_bridge,
            writable: false,
            configurable: false,
          });
          track(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, latePortToken: TOKEN }),
          );
          expect(listeners).toHaveLength(0);
        });

        it('a broken page clock never ages new rows out: stamping and aging read the SAME guarded clock', () => {
          vi.useFakeTimers();
          const realNow = Date.now;
          try {
            const { global } = lateGlobal();
            const errors: unknown[] = [];
            const c = track(
              'tok',
              baseOptions({
                controlNonce: NONCE,
                global,
                carrier: {},
                onError: (e) => errors.push(e),
              }),
            );
            c.event('before');
            for (let i = 0; i < 6; i += 1) {
              vi.setSystemTime(Date.now() + 1000);
              api(global).drain(NONCE); // native's slow poll on an idle page
            }
            Date.now = () => Number.NaN; // the page breaks its clock
            c.event('after1');
            c.event('after2');
            const out = drained(global);
            expect(JSON.stringify(out.m)).toContain('after1');
            expect(JSON.stringify(out.m)).toContain('after2');
            expect(
              errors.filter((e) => (e as { kind?: string }).kind === 'stale_rows_dropped'),
            ).toEqual([]);
          } finally {
            Date.now = realNow;
            vi.useRealTimers();
          }
        });

        it('a drain removes its rows before it reports: an onError that drains again (or captures) between peek and commit loses nothing', () => {
          const time = { now: 1_000_000 };
          const clock = { wallNow: () => time.now, monotonicNow: () => time.now };
          const { global } = lateGlobal();
          const nested: string[][] = [];
          const c = track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              clock,
              onError: (e) => {
                if ((e as { kind?: string }).kind === 'stale_rows_dropped') {
                  c.event('from-onerror'); // the host's onError logs, and that is captured and held
                  nested.push(drained(global).raw);
                }
              },
            }),
          );
          c.event('old');
          time.now += 5000; // every row held is now past its bound
          const out = drained(global);
          expect(out.m.map((m) => m.k)).toEqual(['hello', 'blackout']); // protected kinds are never aged; the held capture row was
          expect(JSON.stringify(out.m)).not.toContain('old');
          expect(nested).toHaveLength(1);
          expect(JSON.stringify(nested[0])).not.toContain('"k\\":\\"hello'); // ...and the rows already answered are not handed out a second time
          expect(JSON.stringify(nested[0])).toContain('from-onerror'); // the row captured DURING the report survived and was handed out by the nested drain
        });

        it('the pull diagnostics are told once per launch and again after a relaunch', async () => {
          const time = { now: 1_000_000 };
          const clock = { wallNow: () => time.now, monotonicNow: () => time.now };
          {
            const { global } = lateGlobal();
            const errors: unknown[] = [];
            const stale = () =>
              errors.filter((e) => (e as { kind?: string }).kind === 'stale_rows_dropped');
            const a = launch(
              'tok',
              baseOptions({
                controlNonce: NONCE,
                clock,
                global,
                carrier: {},
                onError: (e) => errors.push(e),
              }),
            );
            for (let i = 0; i < 3; i += 1) {
              a.event(`old${i}`);
              time.now += 6000;
              api(global).drain(NONCE);
            }
            expect(stale()).toHaveLength(1);
            await a.stop();
            const b = track(
              'tok',
              baseOptions({
                controlNonce: NONCE,
                clock,
                global,
                carrier: {},
                onError: (e) => errors.push(e),
              }),
            );
            b.event('older');
            time.now += 6000;
            api(global).drain(NONCE);
            api(global).drain(NONCE);
            expect(stale()).toHaveLength(2);
          }
        });

        it('a handshake that fails the filter is reported through the launch onError', () => {
          const { global, listeners } = lateGlobal();
          const errors: unknown[] = [];
          track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              latePortToken: TOKEN,
              onError: (e) => errors.push(e),
            }),
          );
          for (const l of [...listeners])
            l({ data: TOKEN, origin: 'https://evil.test', source: null, ports: [] });
          expect(errors).toContainEqual({ kind: 'late_port_rejected', reason: 'origin' });
        });

        it('drain without the launch controlNonce answers null, removes nothing and is told once: no argument, a wrong string, a non-string, the latePortToken', () => {
          const { global } = lateGlobal();
          const errors: unknown[] = [];
          const c = track(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              latePortToken: TOKEN,
              onError: (e) => errors.push(e),
            }),
          );
          c.event('kept');
          const wrong: unknown[] = [
            undefined,
            'wrong',
            `${NONCE}x`,
            NONCE.slice(0, -1),
            `${NONCE.slice(0, -1)}x`,
            42,
            {},
            null,
            [NONCE],
            TOKEN,
          ];
          for (const attempt of wrong) {
            expect(api(global).drain(attempt as never)).toBeNull();
            expect(api(global).drain(attempt as never, 262144)).toBeNull();
          }
          expect(api(global).drain()).toBeNull();
          const rejected = errors.filter((e) => (e as { kind?: string }).kind === 'drain_rejected');
          expect(rejected).toEqual([{ kind: 'drain_rejected' }]); // once per launch, however often the page calls
          const rows = JSON.parse(api(global).drain(NONCE) as string) as { m: unknown[] };
          expect(JSON.stringify(rows.m)).toContain('kept'); // every row is still there for the next correct drain
        });

        it('a launch without a controlNonce disables the pull: drain answers null even for the latePortToken', () => {
          const { global } = lateGlobal();
          const errors: unknown[] = [];
          const c = track(
            'tok',
            baseOptions({
              global,
              carrier: {},
              latePortToken: TOKEN,
              onError: (e) => errors.push(e),
            }),
          );
          c.event('kept');
          expect(api(global).drain(NONCE)).toBeNull();
          expect(api(global).drain(TOKEN)).toBeNull();
          expect(api(global).drain('')).toBeNull();
          expect(api(global).drain(undefined)).toBeNull();
          expect(errors).toContainEqual({ kind: 'drain_rejected' });
          const empty = launch(
            'tok2',
            baseOptions({ controlNonce: '', global: lateGlobal().global, carrier: {} }),
          );
          void empty.stop();
        });

        it("the secret is the first launch's controlNonce: it survives stop() for the leftovers and a later launch (the page's) cannot replace it", async () => {
          const { global } = lateGlobal();
          const a = launch('tok', baseOptions({ controlNonce: NONCE, global, carrier: {} }));
          await a.stop();
          track('tok', baseOptions({ controlNonce: 'page-chosen', global, carrier: {} }));
          expect(api(global).drain('page-chosen')).toBeNull();
          const out = drained(global);
          expect(out.m.map((m) => m.k)).toContain('bye');
          expect(out.m[0]?.k).toBe('hello');
        });

        it('an empty controlNonce is no secret: drain("") stays null, and a rejection is told again on the next launch', async () => {
          const { global } = lateGlobal();
          const errors: unknown[] = [];
          const a = launch(
            'tok',
            baseOptions({ controlNonce: '', global, carrier: {}, onError: (e) => errors.push(e) }),
          );
          expect(api(global).drain('')).toBeNull();
          await a.stop();
          track(
            'tok',
            baseOptions({ controlNonce: '', global, carrier: {}, onError: (e) => errors.push(e) }),
          );
          expect(api(global).drain('')).toBeNull();
          expect(
            errors.filter((e) => (e as { kind?: string }).kind === 'drain_rejected'),
          ).toHaveLength(2);
        });

        it('a page that replaces String.prototype.charCodeAt never sees the secret', () => {
          const { global } = lateGlobal();
          track(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, latePortToken: TOKEN }),
          );
          const original = String.prototype.charCodeAt;
          const seen: string[] = [];
          String.prototype.charCodeAt = function (this: string, i: number): number {
            seen.push(String(this));
            return original.call(this, i);
          };
          try {
            for (let n = 1; n <= NONCE.length + 1; n += 1) {
              api(global).drain('a'.repeat(n));
            }
          } finally {
            String.prototype.charCodeAt = original;
          }
          expect(seen).not.toContain(NONCE);
        });

        it('a page that replaces Array.prototype.join/splice after load never receives the held rows as this', () => {
          const { global } = lateGlobal();
          track(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, captureNonce: 'cap-nonce' }),
          );
          const origJoin = Array.prototype.join;
          const origSplice = Array.prototype.splice;
          const seen: unknown[][] = [];
          Array.prototype.join = function (this: unknown[], sep?: string): string {
            seen.push([...this]);
            return origJoin.call(this, sep);
          };
          Array.prototype.splice = function (
            this: unknown[],
            ...args: [number, number]
          ): unknown[] {
            seen.push([...this]);
            return origSplice.apply(this, args);
          };
          let answer: ReturnType<typeof drained>;
          try {
            answer = drained(global);
          } finally {
            Array.prototype.join = origJoin;
            Array.prototype.splice = origSplice;
          }
          expect(answer.m.map((m) => m.k)).toContain('hello');
          expect(seen.filter((a) => JSON.stringify(a).includes('hello'))).toEqual([]);
        });

        it('a stopped sub-frame launch hears no more of what a page-driven drain reports', async () => {
          const { global } = lateGlobal();
          const win = fakeEventTarget();
          Object.assign(win.target, {
            self: win.target,
            top: { other: true },
            parent: { postMessage: vi.fn() },
          });
          const errors: unknown[] = [];
          const sub = launch(
            'tok',
            baseOptions({
              controlNonce: NONCE,
              global,
              carrier: {},
              window: win.target as unknown as WindowEvents,
              onError: (e) => errors.push(e),
            }),
          );
          await sub.stop();
          api(global).drain('wrong');
          expect(errors).toEqual([]);
        });

        it('a launch whose controlNonce is not a string disables the pull', () => {
          const { global } = lateGlobal();
          track('tok', baseOptions({ controlNonce: 7 as never, global, carrier: {} }));
          expect(api(global).drain(7 as never)).toBeNull();
        });

        it('the adopted port survives stop() and a relaunch: sink() stays port and the relaunch listens for nothing', async () => {
          const { global, listeners } = lateGlobal();
          const channel = new MessageChannel();
          const a = launch(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, latePortToken: TOKEN }),
          );
          for (const l of [...listeners])
            l({ data: TOKEN, origin: '', source: null, ports: [channel.port1] });
          await a.stop();
          expect(api(global).sink()).toBe('port');
          track(
            'tok',
            baseOptions({ controlNonce: NONCE, global, carrier: {}, latePortToken: TOKEN }),
          );
          expect(listeners).toHaveLength(0);
          expect(api(global).sink()).toBe('port');
          channel.port1.close();
          channel.port2.close();
        });
      });

      it('a launch without any bridge posts nothing and warns about nothing for an inactive blackout', () => {
        const errors: unknown[] = [];
        track('tok', baseOptions({ global: {}, onError: (e) => errors.push(e) }));
        expect(errors.filter((e) => /blackout/i.test(String(e)))).toEqual([]);
      });

      // The "native has not declared support" warning is judged AFTER native had a chance to answer
      // the handshake, not at the instant of the (launch-time) announcement.
      it('a carried blackout does not warn before the control reply, nor after a reply declaring support', () => {
        const carrier = {};
        setCarrierBlackout(true, carrier);
        const { fake, errors } = bootWith({ carrier });
        expect(errors).toEqual([]); // judged lazily: the reply may still be in flight
        sendControl(fake.global, { session: 'native-1', config: { blackout: true } });
        expect(errors).toEqual([]);
      });

      it('... and warns once the reply arrives WITHOUT declaring support', () => {
        const carrier = {};
        setCarrierBlackout(true, carrier);
        const { fake, errors } = bootWith({ carrier });
        sendControl(fake.global, { session: 'native-1', config: { reportTrigger: false } });
        expect(errors.filter((e) => /not declared blackout support/.test(String(e)))).toHaveLength(
          1,
        );
        sendControl(fake.global, { session: 'native-1' });
        expect(errors).toHaveLength(1); // once
      });

      it('once native HAS replied, the first blackout change is judged at once (nothing left to wait for)', () => {
        const { fake, client, errors } = bootWith({ carrier: {} });
        sendControl(fake.global, { session: 'native-1' }); // replied, no blackout support declared
        client.startBlackout();
        expect(errors.filter((e) => /not declared blackout support/.test(String(e)))).toHaveLength(
          1,
        );
      });

      it('a SECOND blackout change before any reply stops waiting and warns', () => {
        const { client, errors } = bootWith({ carrier: {} });
        client.startBlackout(); // first announcement: deferred to the reply
        expect(errors).toEqual([]);
        client.endBlackout(); // native has been silent through two announcements
        expect(errors.filter((e) => /not declared blackout support/.test(String(e)))).toHaveLength(
          1,
        );
      });

      // a legacy receiver that never answers the handshake used to leave the judgement pending for ever
      // (one blackout change, no reply): the integrator was never told the native video keeps running.
      describe('the "native has not declared support" judgement is bounded', () => {
        const notDeclared = (errors: unknown[]): number =>
          errors.filter((e) => /not declared blackout support/.test(String(e))).length;

        it('is judged at the deadline when native never replies (one change, then silence)', () => {
          vi.useFakeTimers();
          try {
            const { client, errors } = bootWith({ carrier: {} });
            client.startBlackout(); // first announcement: waits for the reply
            expect(notDeclared(errors)).toBe(0);
            vi.advanceTimersByTime(4_999);
            expect(notDeclared(errors)).toBe(0); // not before the deadline
            vi.advanceTimersByTime(1); // exactly the 5 s deadline
            expect(notDeclared(errors)).toBe(1);
            vi.advanceTimersByTime(60_000);
            expect(notDeclared(errors)).toBe(1); // once
          } finally {
            vi.useRealTimers();
          }
        });

        it('a reply that declares support before the deadline cancels the judgement', () => {
          vi.useFakeTimers();
          try {
            const { fake, client, errors } = bootWith({ carrier: {} });
            client.startBlackout();
            sendControl(fake.global, { session: 'native-1', config: { blackout: true } });
            vi.advanceTimersByTime(60_000);
            expect(notDeclared(errors)).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });

        it('is judged at stop() when it is still pending', async () => {
          const { client, errors } = bootWith({ carrier: {} });
          client.startBlackout();
          expect(notDeclared(errors)).toBe(0);
          await client.stop();
          expect(notDeclared(errors)).toBe(1);
        });
      });

      it('a throwing onError never breaks the call', () => {
        const fake = fakeGlobal();
        const client = track(
          'tok',
          baseOptions({
            global: fake.global,
            onError: () => {
              throw new Error('host handler');
            },
          }),
        );
        expect(() => client.startBlackout()).not.toThrow();
        expect(client.isBlackout()).toBe(true);
      });

      // only the client that owns the process blackout may change the flag or tell native.
      describe('a stale handle cannot change the blackout or speak to native', () => {
        const startStale = async (darkFirst: boolean) => {
          const carrier = {};
          const fake = fakeGlobal();
          const errors: unknown[] = [];
          const first = launch(
            'tok',
            baseOptions({ global: fake.global, carrier, onError: (e) => errors.push(e) }),
          );
          if (darkFirst) first.startBlackout();
          await first.stop();
          const second = track('tok', baseOptions({ global: fake.global, carrier }));
          return { carrier, fake, errors, first, second };
        };

        it('A dark + stop, B launches dark: A.endBlackout() leaves B dark, the flag set and native unmoved', async () => {
          const { carrier, fake, errors, first, second } = await startStale(true);
          expect(second.isBlackout()).toBe(true); // carried
          const before = blackoutMsgs(fake).length;
          first.endBlackout();
          expect(second.isBlackout()).toBe(true);
          expect(getCarrierBlackout(carrier)).toBe(true);
          expect(blackoutMsgs(fake)).toHaveLength(before); // no `a:false` to the host
          expect(errors.some((e) => /endBlackout/.test(String(e)))).toBe(true);
        });

        it('a stale startBlackout() is forwarded to the live client and announced to native once', async () => {
          const { carrier, fake, first, second } = await startStale(false);
          first.startBlackout();
          expect(second.isBlackout()).toBe(true);
          expect(getCarrierBlackout(carrier)).toBe(true);
          expect(blackoutMsgs(fake).map((m) => m.a)).toEqual([false, false, true]); // each launch's post-hello state, then the forwarded start once
        });

        it('a client whose carrier slot another client has taken tells native nothing', () => {
          const carrier = {};
          const fake = fakeGlobal();
          const client = track('tok', baseOptions({ global: fake.global, carrier }));
          setCarrierClient({ another: 'client' }, carrier);
          client.startBlackout();
          expect(blackoutMsgs(fake).map((m) => m.a)).toEqual([false]); // only the post-hello state; the start said nothing
        });

        it('a stopped client that is still the last owner lifts the carried flag quietly, posting nothing after bye', async () => {
          const carrier = {};
          const fake = fakeGlobal();
          const only = launch('tok', baseOptions({ global: fake.global, carrier }));
          only.startBlackout();
          await only.stop();
          const before = fake.msgs().length;
          only.endBlackout();
          expect(getCarrierBlackout(carrier)).toBe(false);
          expect(fake.msgs()).toHaveLength(before);
        });
      });
    });

    it('a relaunch on the same carrier gates the SHARED input source with the NEW client', async () => {
      const carrier = {};
      const doc = fakeEventTarget();
      const win = fakeEventTarget();
      const opts = (global: object) =>
        baseOptions({
          global,
          carrier,
          window: win.target as unknown as WindowEvents,
          document: doc.target as unknown as Document,
        });
      const first = launch('tok', opts(fakeGlobal().global));
      await first.stop();
      const fake = fakeGlobal();
      const second = track('tok', opts(fake.global));
      second.startBlackout();
      doc.emit('wheel', {
        deltaX: 0,
        deltaY: 22,
        deltaMode: 0,
        clientX: 1,
        clientY: 1,
        buttons: 0,
      });
      second.endBlackout();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(entriesOfType(fake.msgs(), 'input')).toStrictEqual([]);
    });

    it('does not suppress non-visual capture (an app breadcrumb still streams)', () => {
      const { fake, client } = boot();
      client.startBlackout();
      client.addBreadcrumb({ category: 'app.step', message: 'kept' });
      const categories = entriesOfType(fake.msgs(), 'breadcrumbs').map(
        (e) => (e.p as unknown as { data: { category: string } }).data.category,
      );
      expect(categories).toEqual(['app.step']);
    });
  });

  it('withholds a WebView ui.* breadcrumb for a sensitive field', () => {
    const fake = fakeGlobal();
    const doc = fakeEventTarget();
    const win = fakeEventTarget();
    track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: doc.target as unknown as Document,
      }),
    );
    doc.emit('focusin', {
      target: {
        tagName: 'INPUT',
        type: 'password',
        id: 'pw',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
      },
    });
    expect(entriesOfType(fake.msgs(), 'breadcrumbs')).toStrictEqual([]);
  });

  it('streams a sampled system metric as a traces.system entry on a scheduler tick', () => {
    const fake = fakeGlobal();
    const tickCbs: Array<() => void> = [];
    const scheduler: Scheduler = {
      setInterval: (cb) => {
        tickCbs.push(cb as () => void);
        return 0 as unknown as ReturnType<Scheduler['setInterval']>;
      },
      clearInterval: () => {},
    };
    track(
      'tok',
      baseOptions({
        global: fake.global,
        scheduler,
        systemMetricsSampler: () => [{ name: 'wv_metric', value: 7 }],
      }),
    );
    for (const cb of tickCbs) cb(); // a tick samples the metrics
    const traces = entriesOfType(fake.msgs(), 'traces.system');
    expect(traces.some((e) => JSON.stringify(e.p).includes('wv_metric'))).toBe(true);
  });

  describe('sensor traces from the tracker-backed producers', () => {
    const fakeWin = () => {
      const l = new Map<string, Set<(e: Event) => void>>();
      return {
        win: {
          // a real window IS the global scope: the traces read these from THIS window, not the host globals
          get navigator() {
            return (globalThis as { navigator?: unknown }).navigator;
          },
          get performance() {
            return (globalThis as { performance?: unknown }).performance;
          },
          get screen() {
            return (globalThis as { screen?: unknown }).screen;
          },
          addEventListener: (t: string, f: (e: Event) => void) => {
            const set = l.get(t) ?? new Set();
            set.add(f);
            l.set(t, set);
          },
          removeEventListener: (t: string, f: (e: Event) => void) => void l.get(t)?.delete(f),
        },
        count: (...types: string[]) => types.reduce((n, t) => n + (l.get(t)?.size ?? 0), 0),
      };
    };
    const stubSensors = (): void => {
      vi.stubGlobal('navigator', { onLine: true, connection: { type: 'cellular' } });
      vi.stubGlobal('performance', {
        now: () => Date.now(),
        memory: { usedJSHeapSize: 10, totalJSHeapSize: 20, jsHeapSizeLimit: 100 },
      });
      vi.stubGlobal('screen', { orientation: { type: 'landscape-primary', angle: 90 } });
    };

    // The webview events source ALSO listens for these three on the window: 3 events + 3 sensors by default.
    const listeners = (over: Partial<BugseeWebViewLaunchOptions>) => {
      const w = fakeWin();
      const client = track(
        'tok',
        baseOptions({ global: fakeGlobal().global, window: w.win, ...over }),
      );
      return { client, n: () => w.count('online', 'offline', 'orientationchange') };
    };

    it('streams the page heap (not the host-owned connection/orientation), and listens on the injected window only while capturing', async () => {
      stubSensors();
      try {
        const fake = fakeGlobal();
        const w = fakeWin();
        const client = track('tok', baseOptions({ global: fake.global, window: w.win }));
        await new Promise((r) => setTimeout(r, 0));
        const rows = new Map(
          entriesOfType(fake.msgs(), 'traces.system').map((e) => {
            const d = (e.p as unknown as { data: { name: string; value: unknown } }).data;
            return [d.name, d.value];
          }),
        );
        expect(rows.get('ram_js_heap_used')).toBe(10); // the page's OWN heap: page-owned, written by the WebView
        // `connection` and `orientation` are the native host's (spec host-owned table): the WebView writes neither
        expect(rows.has('connection')).toBe(false);
        expect(rows.has('orientation')).toBe(false);
        // ONE ConnectivityTracker (online + offline) and ONE UiTracker (orientationchange) serve traces AND events:
        // three listeners, none duplicated.
        expect(w.count('online', 'offline', 'orientationchange')).toBe(3);
        await client.stop();
        expect(w.count('online', 'offline', 'orientationchange')).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    describe('user_idle_state is opt-in (captureUserIdle) and needs an already-granted permission', () => {
      const idleRows = async (over: Partial<BugseeWebViewLaunchOptions>, permission: string) => {
        stubSensors();
        const query = vi.fn(() => Promise.resolve({ state: permission }));
        vi.stubGlobal('navigator', { onLine: true, permissions: { query } });
        try {
          const fake = fakeGlobal();
          const w = fakeWin();
          class FakeDetector {
            userState = 'idle';
            screenState = 'unlocked';
            start = () => Promise.resolve(undefined);
            addEventListener = () => {};
            removeEventListener = () => {};
          }
          Object.assign(w.win, {
            IdleDetector: FakeDetector,
            AbortController: class {
              signal = {};
              abort() {}
            },
          });
          track('tok', baseOptions({ global: fake.global, window: w.win, ...over }));
          await new Promise((r) => setTimeout(r, 0));
          const rows = new Map(
            entriesOfType(fake.msgs(), 'traces.system').map((e) => {
              const d = (e.p as unknown as { data: { name: string; value: unknown } }).data;
              return [d.name, d.value];
            }),
          );
          return { rows, query, w };
        } finally {
          vi.unstubAllGlobals();
        }
      };

      it('default: no user_idle_state and no permission query, though granted', async () => {
        const { rows, query } = await idleRows({}, 'granted');
        expect(rows.has('user_idle_state')).toBe(false);
        expect(query).not.toHaveBeenCalled();
      });

      it('captureUserIdle:true + already granted: user_idle_state is streamed', async () => {
        const { rows } = await idleRows({ captureUserIdle: true }, 'granted');
        expect(rows.get('user_idle_state')).toBe('idle');
      });

      it('captureUserIdle:true but not granted: no trace (never prompts)', async () => {
        const { rows, query } = await idleRows({ captureUserIdle: true }, 'prompt');
        expect(query).toHaveBeenCalled();
        expect(rows.has('user_idle_state')).toBe(false);
      });

      it.each([
        'true',
        1,
        0,
        '',
        null,
      ])('captureUserIdle=%j (invalid) stays OFF and reports', async (bad) => {
        const onError = vi.fn();
        const { rows, query } = await idleRows(
          { captureUserIdle: bad as never, onError },
          'granted',
        );
        expect(rows.has('user_idle_state')).toBe(false);
        expect(query).not.toHaveBeenCalled();
        expect(
          onError.mock.calls.filter((c) =>
            String((c[0] as Error).message).startsWith('captureUserIdle must be a boolean'),
          ),
        ).toHaveLength(1);
      });
    });

    describe('the route and view traces', () => {
      it('streams the route the page reports through client.setRoute, from the carrier-shared tracker, and NEVER a view (the native host owns it)', async () => {
        stubSensors();
        try {
          const fake = fakeGlobal();
          const carrier = {};
          screenTrackerFor(carrier).setRoute('/early/:id');
          const client = track(
            'tok',
            baseOptions({ global: fake.global, window: fakeWin().win, carrier }),
          );
          await new Promise((r) => setTimeout(r, 0));
          client.setView({ name: 'Detail', type: 'vue' });
          const rows = entriesOfType(fake.msgs(), 'traces.system')
            .map((e) => (e.p as unknown as { data: { name: string; value: unknown } }).data)
            .filter((d) => d.name === 'route' || d.name === 'view')
            .map((d) => [d.name, d.value]);
          // the native host owns `view` (spec host table: WebView writes no view); the page writes `route`
          expect(rows).toEqual([['route', '/early/:id']]);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    describe('the view trace can be handed back by native (the always-built producer is gated only by the live suppression)', () => {
      it('hostOwnedTraces: [] releases `view`: the held view is written at the handshake and later changes follow', async () => {
        stubSensors();
        try {
          const fake = fakeGlobal();
          const carrier = {};
          const client = track(
            'tok',
            baseOptions({ global: fake.global, window: fakeWin().win, carrier }),
          );
          await new Promise((r) => setTimeout(r, 0));
          client.setView({ name: 'Detail' });
          sendControl(fake.global, { config: { hostOwnedTraces: [] } });
          client.setView({ name: 'Other' });
          const views = entriesOfType(fake.msgs(), 'traces.system')
            .map((e) => (e.p as unknown as { data: { name: string; value: unknown } }).data)
            .filter((d) => d.name === 'view')
            .map((d) => d.value);
          expect(views).toEqual([{ name: 'Detail' }, { name: 'Other' }]);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    describe('the url trace (captureUrl / urlSanitizer)', () => {
      const urlRows = async (over: Partial<BugseeWebViewLaunchOptions>, href?: string) => {
        stubSensors();
        try {
          const fake = fakeGlobal();
          const w = fakeWin();
          if (href !== undefined) Object.assign(w.win, { location: { pathname: '/p', href } });
          track('tok', baseOptions({ global: fake.global, window: w.win, ...over }));
          await new Promise((r) => setTimeout(r, 0));
          return entriesOfType(fake.msgs(), 'traces.system')
            .map((e) => (e.p as unknown as { data: { name: string; value: unknown } }).data)
            .filter((d) => d.name === 'url')
            .map((d) => d.value);
        } finally {
          vi.unstubAllGlobals();
        }
      };

      it('default: streams the sanitized location of the embedded page', async () => {
        expect(await urlRows({}, 'https://a.com/o?token=abc&tab=1')).toEqual([
          'https://a.com/o?token=%3Credacted%3E&tab=1',
        ]);
      });

      it('captureUrl:false writes nothing', async () => {
        expect(await urlRows({ captureUrl: false }, 'https://a.com/o')).toEqual([]);
      });

      it.each([
        'false',
        1,
        0,
        '',
        null,
      ])('captureUrl=%j (invalid) is OFF and reports', async (bad) => {
        const onError = vi.fn();
        expect(await urlRows({ captureUrl: bad as never, onError }, 'https://a.com/o')).toEqual([]);
        expect(
          onError.mock.calls.filter((c) =>
            String((c[0] as Error).message).startsWith('captureUrl must be a boolean'),
          ),
        ).toHaveLength(1);
      });

      it('urlSanitizer refines the default result', async () => {
        expect(
          await urlRows({ urlSanitizer: (u) => u.replace('/o', '/x') }, 'https://a.com/o'),
        ).toEqual(['https://a.com/x']);
      });
    });

    it('a window whose getters throw (including its document) never fails launch: each is omitted and reported', () => {
      stubSensors();
      try {
        const w = fakeWin();
        for (const key of [
          'navigator',
          'performance',
          'screen',
          'requestAnimationFrame',
          'document',
        ]) {
          Object.defineProperty(w.win, key, {
            get(): never {
              throw new Error(`${key} blocked`);
            },
            configurable: true,
          });
        }
        const onError = vi.fn();
        expect(() => track('tok', baseOptions({ window: w.win, onError }))).not.toThrow();
        const messages = onError.mock.calls.map((c) => (c[0] as Error).message);
        expect(messages).toEqual(
          expect.arrayContaining([
            'navigator blocked',
            'performance blocked',
            'screen blocked',
            'requestAnimationFrame blocked',
            'document blocked',
          ]),
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    describe('displays (host-owned: never written, though the producer exists so the host can hand it back) and main_thread_lag_ms (from the injected window)', () => {
      const rowsOf = (fake: ReturnType<typeof fakeGlobal>, name: string): unknown[] =>
        entriesOfType(fake.msgs(), 'traces.system')
          .map((e) => (e.p as unknown as { data: { name: string; value: unknown } }).data)
          .filter((d) => d.name === name)
          .map((d) => d.value);

      it('a page-owned clearTimeout that throws inside stop() is contained by the obscuring channel guard: the bye is posted, the slot is released and a new launch is accepted (a regression guard: it holds with or without a wrapper in stop())', async () => {
        const fake = fakeGlobal();
        const w = fakeWin();
        const dom = fakeDomDocument();
        Object.assign(dom.document, { visibilityState: 'visible' });
        const carrier = {};
        const a = launch(
          'tok',
          baseOptions({
            global: fake.global,
            window: w.win,
            document: dom.document as unknown as Document,
            carrier,
          }),
        );
        const spy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {
          throw new Error('hostile clearTimeout');
        });
        try {
          await a.stop();
          expect(spy).toHaveBeenCalled(); // the hostile clearTimeout really ran inside stop()
        } finally {
          spy.mockRestore();
        }
        expect(fake.msgs().filter((m) => m.k === 'bye')).toHaveLength(1); // the teardown went on to the bye
        const b = track('tok', baseOptions({ global: fake.global, carrier })); // the slot was released
        b.event('alive');
        expect(JSON.stringify(fake.msgs())).toContain('alive');
      });

      it('a throwing page-owned clearTimeout while stop() judges a pending blackout does not strand the teardown: the stop completes, bye is posted once, and a relaunch is accepted', async () => {
        const fake = fakeGlobal();
        const carrier = {};
        const a = launch('tok', baseOptions({ global: fake.global, carrier }));
        a.startBlackout(); // an attached sink that never answered the handshake: the judgement is pending, its timer armed
        const spy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {
          throw new Error('hostile clearTimeout');
        });
        try {
          await a.stop(); // the judgement made at stop() clears its timer: that throw must stay inside the stop
          expect(spy).toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
        expect(fake.msgs().filter((m) => m.k === 'bye')).toHaveLength(1);
        const b = track('tok', baseOptions({ global: fake.global, carrier })); // the slot was released
        b.event('alive-after-relaunch');
        expect(JSON.stringify(fake.msgs())).toContain('alive-after-relaunch');
      });

      it('does NOT write the host-owned displays trace, and streams timer-drift lag from the INJECTED window; none from a hidden page', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 360, height: 640 });
        try {
          const fake = fakeGlobal();
          const w = fakeWin();
          let clock = 0;
          Object.defineProperty(w.win, 'performance', {
            value: { now: () => clock },
            configurable: true,
          });
          Object.assign(w.win, { devicePixelRatio: 3 });
          const dom = fakeDomDocument();
          Object.assign(dom.document, { visibilityState: 'visible' });
          const ticks: Array<() => void> = [];
          track(
            'tok',
            baseOptions({
              global: fake.global,
              window: w.win,
              document: dom.document as unknown as Document,
              scheduler: {
                setInterval: (cb, ms) => {
                  if (ms === 1000) ticks.push(cb as () => void);
                  return 0 as unknown as ReturnType<Scheduler['setInterval']>;
                },
                clearInterval: () => {},
              },
            }),
          );
          await new Promise((r) => setTimeout(r, 0));
          expect(rowsOf(fake, 'displays')).toEqual([]); // the native host owns it
          clock = 1000 + 25; // the first 1 s tick fires 25 ms late
          for (const t of ticks) t();
          expect(rowsOf(fake, 'main_thread_lag_ms')).toEqual([25]);

          // a hidden page never reads the clock for lag (no timer)
          let hiddenReads = 0;
          Object.defineProperty(w.win, 'performance', {
            value: {
              now: () => {
                hiddenReads += 1;
                return 0;
              },
            },
            configurable: true,
          });
          const hidden = fakeDomDocument();
          Object.assign(hidden.document, { visibilityState: 'hidden' });
          track(
            'tok2',
            baseOptions({
              global: fakeGlobal().global,
              window: w.win,
              document: hidden.document as unknown as Document,
            }),
          );
          expect(hiddenReads).toBe(0);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('native can HAND `displays` BACK (hostOwnedTraces: []): the held baseline list is written at the handshake', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 360, height: 640 });
        try {
          const fake = fakeGlobal();
          const w = fakeWin();
          Object.assign(w.win, { devicePixelRatio: 2 });
          track('tok', baseOptions({ global: fake.global, window: w.win }));
          await new Promise((r) => setTimeout(r, 0));
          expect(rowsOf(fake, 'displays')).toEqual([]); // the host owns it until it says otherwise
          sendControl(fake.global, { config: { hostOwnedTraces: [] } });
          expect(rowsOf(fake, 'displays')).toEqual([
            [{ id: 0, state: 'on', width: 720, height: 1280, scale: 2 }],
          ]);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('a hostile devicePixelRatio getter never fails launch: the failure is REPORTED, and (the host owns it) no displays row is written', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 360, height: 640 });
        try {
          const fake = fakeGlobal();
          const w = fakeWin();
          Object.defineProperty(w.win, 'devicePixelRatio', {
            get(): never {
              throw new Error('devicePixelRatio blocked');
            },
            configurable: true,
          });
          const onError = vi.fn();
          expect(() =>
            track('tok', baseOptions({ global: fake.global, window: w.win, onError })),
          ).not.toThrow();
          await new Promise((r) => setTimeout(r, 0));
          expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain(
            'devicePixelRatio blocked',
          );
          expect(rowsOf(fake, 'displays')).toEqual([]);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    it('the document comes from the INJECTED window, not the host global (a blocked host document is never even read)', () => {
      stubSensors();
      try {
        const w = fakeWin();
        const doc = fakeDomDocument().document;
        Object.assign(w.win, { document: doc });
        Object.defineProperty(globalThis, 'document', {
          get(): never {
            throw new Error('host document blocked');
          },
          configurable: true,
        });
        const onError = vi.fn();
        expect(() => track('tok', baseOptions({ window: w.win, onError }))).not.toThrow();
        expect(onError.mock.calls.map((c) => (c[0] as Error).message)).not.toContain(
          'host document blocked',
        );
      } finally {
        delete (globalThis as { document?: unknown }).document;
        vi.unstubAllGlobals();
      }
    });

    it('with no window at all, a blocked host document never fails launch and is reported', () => {
      stubSensors();
      try {
        Object.defineProperty(globalThis, 'document', {
          get(): never {
            throw new Error('host document blocked');
          },
          configurable: true,
        });
        const onError = vi.fn();
        expect(() => track('tok', baseOptions({ onError }))).not.toThrow();
        expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain(
          'host document blocked',
        );
      } finally {
        delete (globalThis as { document?: unknown }).document;
        vi.unstubAllGlobals();
      }
    });

    it('a window whose self/top relationship is unreadable counts as the top frame and is reported', () => {
      stubSensors();
      try {
        const w = fakeWin();
        for (const key of ['self', 'top']) {
          Object.defineProperty(w.win, key, {
            get(): never {
              throw new Error(`${key} blocked`);
            },
            configurable: true,
          });
        }
        const onError = vi.fn();
        expect(() => track('tok', baseOptions({ window: w.win, onError }))).not.toThrow();
        const messages = onError.mock.calls.map((c) => (c[0] as Error).message);
        expect(messages).toContain('top blocked');
        // top frame: the full stack started, so the lifecycle listeners are attached
        expect(w.count('online', 'offline', 'orientationchange')).toBeGreaterThan(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('a systemMetricsSampler replaces the sensor traces', () => {
      stubSensors();
      try {
        const replaced = listeners({
          systemMetricsSampler: () => [{ name: 'wv_metric', value: 7 }],
        }).n();
        expect(replaced).toBe(3); // only the events source
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  const batteryGlobals = () => {
    const getBattery = vi.fn(() =>
      Promise.resolve({
        level: 1,
        charging: true,
        addEventListener() {},
        removeEventListener() {},
      }),
    );
    vi.stubGlobal('navigator', { getBattery });
    return getBattery;
  };
  const tracesOf = (fake: ReturnType<typeof fakeGlobal>) =>
    entriesOfType(fake.msgs(), 'traces.system').map(
      (e) => (e.p as unknown as { data: { name: string; value: unknown } }).data,
    );

  it('writes NO battery/charging: the native host owns them (C22), with or without a handshake reply', async () => {
    const fake = fakeGlobal();
    batteryGlobals();
    try {
      track('tok', baseOptions({ global: fake.global }));
      await new Promise((r) => setTimeout(r, 0));
      sendControl(fake.global, { session: 'native-1', config: { reportTrigger: false } }); // a reply that declares nothing
      await new Promise((r) => setTimeout(r, 0));
      expect(tracesOf(fake).filter((t) => t.name === 'battery' || t.name === 'charging')).toEqual(
        [],
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('streams battery/charging ({state}) from the browser battery producer once native declares it owns none of them', async () => {
    const fake = fakeGlobal();
    const getBattery = batteryGlobals();
    try {
      track('tok', baseOptions({ global: fake.global }));
      sendControl(fake.global, { config: { hostOwnedTraces: [] } }); // the handshake reply hands every name back
      await new Promise((r) => setTimeout(r, 0));
      expect(getBattery).toHaveBeenCalledTimes(1);
      const traces = tracesOf(fake);
      expect(traces).toContainEqual(expect.objectContaining({ name: 'battery', value: 100 }));
      expect(traces).toContainEqual(
        expect.objectContaining({ name: 'charging', value: { state: 3 } }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('native can declare a DIFFERENT owned set: only the names it lists are dropped (live, on the next value)', async () => {
    const fake = fakeGlobal();
    batteryGlobals();
    try {
      track('tok', baseOptions({ global: fake.global }));
      sendControl(fake.global, { config: { hostOwnedTraces: ['charging'] } }); // native owns charging only
      await new Promise((r) => setTimeout(r, 0));
      const names = tracesOf(fake).map((t) => t.name);
      expect(names).toContain('battery');
      expect(names).not.toContain('charging');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a caller sampler cannot give a producer-owned name a second writer (battery handed back by native, route, view, url); its other rows pass', async () => {
    const fake = fakeGlobal();
    batteryGlobals();
    const tickCbs: Array<() => void> = [];
    const scheduler: Scheduler = {
      setInterval: (cb) => {
        tickCbs.push(cb as () => void);
        return 0 as unknown as ReturnType<Scheduler['setInterval']>;
      },
      clearInterval: () => {},
    };
    try {
      track(
        'tok',
        baseOptions({
          global: fake.global,
          window: {
            location: { href: 'https://a.com/o' },
            get navigator() {
              return (globalThis as { navigator?: unknown }).navigator;
            },
            addEventListener() {},
            removeEventListener() {},
          } as never,
          scheduler,
          systemMetricsSampler: () => [
            { name: 'wv_metric', value: 7 },
            { name: 'battery', value: 7 },
            { name: 'charging', value: { state: 1 } },
            { name: 'battery_charging_time_s', value: 111 },
            { name: 'battery_discharging_time_s', value: 222 },
            { name: 'route', value: 'sampler-route' },
            { name: 'view', value: 'sampler-view' },
            { name: 'url', value: 'sampler-url' },
          ],
        }),
      );
      sendControl(fake.global, { config: { hostOwnedTraces: [] } }); // native hands every name back: only the producers may write them
      await new Promise((r) => setTimeout(r, 0));
      for (const cb of tickCbs) cb(); // a tick runs the sampler
      const traces = tracesOf(fake);
      expect(traces.filter((t) => t.name === 'battery').map((t) => t.value)).toEqual([100]);
      expect(traces.filter((t) => t.name === 'charging').map((t) => t.value)).toEqual([
        { state: 3 },
      ]);
      expect(traces).toContainEqual(expect.objectContaining({ name: 'wv_metric', value: 7 }));
      const values = traces.map((t) => t.value);
      for (const leaked of [111, 222, 'sampler-route', 'sampler-view', 'sampler-url']) {
        expect(values).not.toContain(leaked);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a caller sampler may still write url when no url producer exists (no readable window)', async () => {
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({
        global: fake.global,
        window: undefined,
        systemMetricsSampler: () => [{ name: 'url', value: 'sampler-url' }],
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(tracesOf(fake)).toContainEqual(
      expect.objectContaining({ name: 'url', value: 'sampler-url' }),
    );
  });

  it('a caller sampler may still write url when URL capture is off', async () => {
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({
        global: fake.global,
        captureUrl: false,
        systemMetricsSampler: () => [{ name: 'url', value: 'sampler-url' }],
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(tracesOf(fake)).toContainEqual(
      expect.objectContaining({ name: 'url', value: 'sampler-url' }),
    );
  });

  it('a malformed hostOwnedTraces leaves the built-in list in force', async () => {
    const fake = fakeGlobal();
    batteryGlobals();
    try {
      track('tok', baseOptions({ global: fake.global }));
      sendControl(fake.global, { config: { hostOwnedTraces: 'none' } });
      sendControl(fake.global, { config: { hostOwnedTraces: [7] } });
      await new Promise((r) => setTimeout(r, 0));
      expect(tracesOf(fake).some((t) => t.name === 'battery')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { maxRecordingTime: 2, refreshMs: 2000 }, // 0.5s clamped up to the 2s floor
    { maxRecordingTime: 20, refreshMs: 5000 }, // 20s/4 = 5s
  ])('refreshes the held battery trace after $refreshMs ms (recording window $maxRecordingTime s)', async ({
    maxRecordingTime,
    refreshMs,
  }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fake = fakeGlobal();
    vi.stubGlobal('navigator', {
      getBattery: () =>
        Promise.resolve({
          level: 1,
          charging: true,
          addEventListener() {},
          removeEventListener() {},
        }),
    });
    try {
      vi.setSystemTime(0);
      const ticks: Array<{ cb: () => void; ms: number }> = [];
      track(
        'tok',
        baseOptions({
          global: fake.global,
          maxRecordingTime,
          scheduler: {
            setInterval: (cb, ms) => {
              ticks.push({ cb, ms });
              return 0 as unknown as ReturnType<Scheduler['setInterval']>;
            },
            clearInterval: () => {},
          },
        } as Partial<BugseeWebViewLaunchOptions>),
      );
      sendControl(fake.global, { config: { hostOwnedTraces: [] } }); // battery is the host's by default
      await new Promise((r) => setTimeout(r, 0));
      const battery = () =>
        entriesOfType(fake.msgs(), 'traces.system').filter(
          (e) => (e.p as unknown as { data: { name: string } }).data.name === 'battery',
        ).length;
      const tick = () => {
        for (const t of ticks.filter((x) => x.ms === 1000)) t.cb();
      };
      expect(battery()).toBe(1);
      vi.setSystemTime(refreshMs - 1);
      tick();
      expect(battery()).toBe(1);
      vi.setSystemTime(refreshMs);
      tick();
      expect(battery()).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('a battery manager that throws after getBattery resolves reaches options.onError', async () => {
    const fake = fakeGlobal();
    const getBattery = vi.fn(() =>
      Promise.resolve({
        level: 1,
        charging: true,
        addEventListener() {
          throw new Error('battery add refused');
        },
        removeEventListener() {},
      }),
    );
    vi.stubGlobal('navigator', { getBattery });
    const onError = vi.fn();
    try {
      track('tok', baseOptions({ global: fake.global, onError }));
      await new Promise((r) => setTimeout(r, 0));
      expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain(
        'battery add refused',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('streams a logException as a crash ENTRY (always) but NO report trigger when the gate is off', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    await client.logException(new Error('boom-wv'));
    const crashes = entriesOfType(fake.msgs(), 'crash');
    expect(crashes.some((e) => JSON.stringify(e.p).includes('boom-wv'))).toBe(true); // incident in the timeline
    expect(fake.msgs().some((m) => m.k === 'report')).toBe(false); // no native bug opened (gate off)
  });

  // #336: a logged report waits one task before it crosses (the crash of the same task may upgrade it). The task NEVER comes here
  // (a MessageChannel that delivers nothing), so only the flush that ends every hold can send it.
  it('a logged report waits for the next task, and a flush sends it (the one-task hold, #336)', async () => {
    const posted: string[] = [];
    vi.stubGlobal(
      'MessageChannel',
      class {
        port1 = { onmessage: null, close: () => {} };
        port2 = { postMessage: () => posted.push('posted'), close: () => {} };
      },
    );
    try {
      const fake = fakeGlobal();
      const client = track('tok', baseOptions({ global: fake.global }));
      const pending = client.logException(new Error('held-wv'));
      await vi.waitFor(() => expect(posted).toEqual(['posted']));
      expect(JSONStringify(entriesOfType(fake.msgs(), 'crash'))).not.toContain('held-wv');
      await client.flush();
      expect(await pending).toEqual({ ok: true });
      expect(JSONStringify(entriesOfType(fake.msgs(), 'crash'))).toContain('held-wv');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [
      'JavaScriptCore (iOS WebView, recorded from jsc)',
      'applicationCode@https://app.example.com/main.js:12:30\nglobal code@https://app.example.com/main.js:20:11',
    ],
    [
      'SpiderMonkey (Firefox)',
      'applicationCode@https://app.example.com/main.js:12:30\nasync*go@https://app.example.com/main.js:20:11',
    ],
  ])('crash.json frames are parsed from a %s stack, not left empty', async (_engine, stack) => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global, reportTrigger: true }));
    const error = new Error('non-v8-stack');
    error.stack = stack;
    await client.logException(error);
    const report = fake.msgs().find((m): m is ReportMessage => m.k === 'report');
    const frames = (
      report?.p as unknown as {
        report: { crash: { exception: { frames: { data: { member: string } }[] } } };
      }
    ).report.crash.exception.frames;
    expect(frames[0]?.data.member).toBe('applicationCode');
    expect(frames).toHaveLength(2);
  });

  it('names the failed module in the crash frames of a logException of a failed dynamic import', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global, reportTrigger: true }));
    // Chrome/Android WebView ships only the header line as the stack: no frames.
    const message =
      'Failed to fetch dynamically imported module: https://app.example.com/chunk-ABC123.js';
    const error = new TypeError(message);
    error.stack = `TypeError: ${message}`;
    await client.logException(error);
    const report = fake.msgs().find((m): m is ReportMessage => m.k === 'report');
    const frames = (
      report?.p as unknown as {
        report: { crash: { exception: { frames: { trace: string }[] } } };
      }
    ).report.crash.exception.frames;
    expect(frames).toHaveLength(1);
    expect(frames[0]?.trace).toContain('chunk-ABC123.js');
  });

  it('ALSO emits a report trigger (crash, carrying the incident) for a logException when on', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global, reportTrigger: true }));
    await client.logException(new Error('kaboom-wv'));
    expect(
      entriesOfType(fake.msgs(), 'crash').some((e) => JSON.stringify(e.p).includes('kaboom-wv')),
    ).toBe(true);
    const report = fake.msgs().find((m): m is ReportMessage => m.k === 'report');
    expect(report?.t).toBe('crash');
    expect(JSON.stringify(report?.p)).toContain('kaboom-wv'); // the report carries the incident, not an empty trigger
  });

  it('hands the window error provider the network source only when captureNetwork is on', () => {
    const spy = vi.mocked(createWindowErrorProvider);
    vi.stubGlobal('fetch', async () => new Response('x'));
    const win = fakeEventTarget();
    const w = win.target as unknown as WindowEvents;
    track('tok', baseOptions({ window: w, captureNetwork: true }));
    expect(spy.mock.calls.at(-1)?.[2]).toBeDefined();
    track('tok', baseOptions({ window: w, captureNetwork: false }));
    expect(spy.mock.calls.at(-1)?.[2]).toBeUndefined();
  });

  // #730 §2: one switch per source. `captureWebSocket` is a leaf under the network umbrella.
  describe('captureWebSocket (a leaf switch under captureNetwork)', () => {
    const leaves = (carrier: object): string[] =>
      [...getCarrier(carrier).interceptors.keys()].sort();

    it('is on by default: the websocket leaf is part of the network capture', () => {
      const carrier = {};
      vi.stubGlobal('fetch', async () => new Response('x'));
      track('tok', baseOptions({ carrier, captureNetwork: true }));
      expect(leaves(carrier)).toContain('websocket');
    });

    it('captureWebSocket:false drops only the websocket leaf (fetch/xhr/beacon/sse/webtransport stay)', () => {
      const carrier = {};
      vi.stubGlobal('fetch', async () => new Response('x'));
      track('tok', baseOptions({ carrier, captureNetwork: true, captureWebSocket: false }));
      expect(leaves(carrier)).toEqual(
        expect.arrayContaining(['fetch', 'sendbeacon', 'sse', 'webtransport', 'xhr']),
      );
      expect(leaves(carrier)).not.toContain('websocket');
    });

    it.each([
      [0, 'number'],
      [null, 'object'],
      ['false', 'string'],
      ['true', 'string'],
      [1, 'number'],
      [{}, 'object'],
    ])('a non-boolean value (%j) fails closed like every capture switch: no websocket leaf, one onError report', (value, type) => {
      const carrier = {};
      const errors: Error[] = [];
      vi.stubGlobal('fetch', async () => new Response('x'));
      track(
        'tok',
        baseOptions({
          carrier,
          captureNetwork: true,
          captureWebSocket: value as boolean,
          onError: (e: unknown) => errors.push(e as Error),
        }),
      );
      expect(leaves(carrier)).not.toContain('websocket');
      expect(
        errors
          .map((e) => e.message)
          .filter((m) => m === `captureWebSocket must be a boolean (got ${type}); using false`),
      ).toHaveLength(1);
    });

    it('a throwing onError never escapes launch() when the invalid value is reported', () => {
      vi.stubGlobal('fetch', async () => new Response('x'));
      expect(() =>
        track(
          'tok',
          baseOptions({
            captureNetwork: true,
            captureWebSocket: 'no' as never,
            onError: () => {
              throw new Error('host onError throws');
            },
          }),
        ),
      ).not.toThrow();
    });

    it('true, false and undefined are silent', () => {
      const errors: unknown[] = [];
      track(
        'tok',
        baseOptions({
          captureNetwork: true,
          captureWebSocket: false,
          onError: (e: unknown) => errors.push(e),
        }),
      );
      vi.stubGlobal('fetch', async () => new Response('x'));
      track(
        'tok',
        baseOptions({
          captureNetwork: true,
          captureWebSocket: true,
          onError: (e: unknown) => errors.push(e),
        }),
      );
      track('tok', baseOptions({ captureNetwork: true, onError: (e: unknown) => errors.push(e) }));
      expect(errors).toEqual([]);
    });
  });

  it('leaves fetch untouched when captureNetwork is off (opaque-error attribution must not patch it)', () => {
    const original = async () => new Response('x');
    vi.stubGlobal('fetch', original);
    const win = fakeEventTarget();
    track(
      'tok',
      baseOptions({ window: win.target as unknown as WindowEvents, captureNetwork: false }),
    );
    expect(win.count('error')).toBe(1); // the provider that would subscribe IS running
    expect((globalThis as unknown as { fetch?: unknown }).fetch).toBe(original);
  });

  it('detectHttpErrors: a 5xx fetch triggers a native report; off by default and for 4xx', async () => {
    // The interceptor wraps whatever `fetch` is at activation: switch the status through a variable.
    let status = 503;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status })),
    );
    try {
      const off = fakeGlobal();
      track('tok', baseOptions({ global: off.global, reportTrigger: true, carrier: {} }));
      await fetch('https://api.example.com/orders');
      expect(off.msgs().some((m) => m.k === 'report')).toBe(false); // option off

      const on = fakeGlobal();
      track(
        'tok',
        baseOptions({
          global: on.global,
          reportTrigger: true,
          detectHttpErrors: true,
          carrier: {},
        }),
      );
      status = 404;
      await fetch('https://api.example.com/orders');
      expect(on.msgs().some((m) => m.k === 'report')).toBe(false); // 4xx is not a server error
      status = 503;
      await fetch('https://api.example.com/orders');
      const report = on.msgs().find((m): m is ReportMessage => m.k === 'report');
      expect(JSON.stringify(report?.p)).toContain('HTTP 503');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses ONE shared per-session seq across the capture stream AND the report path', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global, reportTrigger: true }));
    console.log('seq-log');
    await client.logException(new Error('seq-err')); // → a crash entry + a report
    const stream = fake
      .msgs()
      .filter((m): m is EntryMessage | ReportMessage => m.k === 'entry' || m.k === 'report');
    const seqs = stream.map((m) => m.s);
    expect(seqs.length).toBeGreaterThanOrEqual(3); // log entry + crash entry + report
    // A SHARED counter ⇒ strictly increasing across both paths; a separate report counter would RESET and
    // collide with the capture stream (crash seq == log seq).
    expect(seqs.every((s, i) => i === 0 || s > (seqs[i - 1] as number))).toBe(true);
  });

  it('wires window error detection — a window error streams a crash entry carrying the error', () => {
    const fake = fakeGlobal();
    const win = fakeEventTarget();
    track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    win.emit('error', {
      message: 'detected-wv',
      error: new Error('detected-wv'),
      filename: 'a.js',
      lineno: 1,
      colno: 2,
    });
    const detected = entriesOfType(fake.msgs(), 'crash').filter((e) =>
      JSON.stringify(e.p).includes('detected-wv'),
    );
    expect(detected).toHaveLength(1);
    // The entry kind of the stream is native's; the REPORT inside says what it is: an unhandled error, never a crash (#659).
    const payload = JSON.stringify(detected[0]?.p);
    expect(payload).toContain('"source":{"type":"error","mechanism":"uncaught"}');
    expect(payload).not.toContain('"type":"crash"');
  });

  // #336: catch + log + rethrow is ONE report on every engine (WebKit fires the window `error` event after the queued microtasks).
  it('catch + logException + rethrow in one task is ONE entry: the uncaught error is the same incident, made unhandled (never a crash, #659)', async () => {
    const fake = fakeGlobal();
    const win = fakeEventTarget();
    const client = track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    const error = new Error('rethrown-wv');
    const pending = client.logException(error);
    for (let i = 0; i < 50; i += 1) await Promise.resolve(); // WebKit: the queued microtasks run first
    expect(JSONStringify(entriesOfType(fake.msgs(), 'crash'))).not.toContain('rethrown-wv'); // held
    win.emit('error', { message: 'rethrown-wv', error, filename: 'a.js', lineno: 1, colno: 2 });
    await pending;
    const crashes = entriesOfType(fake.msgs(), 'crash').filter((e) =>
      JSONStringify(e.p).includes('rethrown-wv'),
    );
    expect(crashes).toHaveLength(1);
    const payload = JSONStringify(crashes[0]?.p);
    expect(payload).toContain('"type":"error"'); // an error report, never a crash
    expect(payload).not.toContain('"type":"crash"');
    expect(payload).toContain('"handled":false'); // and the one report now says it was not recovered from
    expect(payload).not.toContain('"handled":true');
  });

  // #336: nothing crosses behind `bye`, and nothing of the old session lands in the next one.
  it('logException then stop() in one task: the held report crosses BEFORE bye, which is the last message', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global, reportTrigger: true }));
    void client.logException(new Error('before-bye'));
    await client.stop();
    const msgs = fake.msgs();
    expect(msgs[msgs.length - 1]?.k).toBe('bye');
    const at = msgs.findIndex((m) => JSONStringify(m).includes('before-bye'));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(msgs.findIndex((m) => m.k === 'bye'));
  });

  it('a stop() whose carrier release throws part-way still posts bye once, ends the session and is finished by the retry (#843)', async () => {
    const fake = fakeGlobal();
    let armed = false;
    const store: Record<PropertyKey, unknown> = {};
    // a page-owned carrier: every write throws once armed (the release steps after bye are the uncontained ones)
    const carrier = new Proxy(store, {
      get(target, key) {
        if (armed) {
          armed = false; // once: the first carrier read of the teardown breaks, the core's own stop reads it again afterwards
          throw new Error('carrier broke');
        }
        return target[key];
      },
      set(target, key, value) {
        if (armed) {
          throw new Error('carrier broke');
        }
        target[key] = value;
        return true;
      },
      defineProperty(target, key, descriptor) {
        if (armed) {
          throw new Error('carrier broke');
        }
        return Reflect.defineProperty(target, key, descriptor);
      },
      deleteProperty(target, key) {
        if (armed) {
          throw new Error('carrier broke');
        }
        return Reflect.deleteProperty(target, key);
      },
    });
    const errors: unknown[] = [];
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        carrier,
        document: fakeDomDocument().document as unknown as Document,
        onError: (e: unknown) => errors.push(e),
      }),
    );
    armed = true;
    await expect(client.stop()).resolves.toBeDefined(); // never throws out of stop()
    expect(fake.msgs().filter((m) => m.k === 'bye')).toHaveLength(1);
    expect(errors.length).toBeGreaterThan(0); // reported, not swallowed silently
    const before = fake.msgs().length;
    sendControl(fake.global, { command: 'snapshot' });
    expect(fake.msgs().length).toBe(before); // the session went inert although the carrier broke: control is dead
    await client.stop();
    expect(fake.msgs().filter((m) => m.k === 'bye')).toHaveLength(1); // once per handle
  });

  it('an `after` handler that calls stop() while stop() releases held reports: ONE bye, and it is the last message', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    client.setReportHandler({ after: () => void client.stop() });
    void client.logException(new Error('reentrant-stop'));
    await client.stop();
    const kinds = fake.msgs().map((m) => m.k);
    expect(kinds.filter((k) => k === 'bye')).toHaveLength(1);
    expect(kinds[kinds.length - 1]).toBe('bye');
  });

  it('an `after` handler that logs a NEW exception while stop() releases: nothing crosses after bye', async () => {
    const fake = fakeGlobal();
    const errors: unknown[] = [];
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        reportTrigger: true,
        onError: (error: unknown) => errors.push(error),
      }),
    );
    let logged = false;
    client.setReportHandler({
      after: () => {
        if (!logged) {
          logged = true;
          void client.logException(new Error('logged-by-after'));
        }
      },
    });
    void client.logException(new Error('first-report'));
    await client.stop();
    await new Promise((resolve) => setTimeout(resolve, 20)); // past the task a hold would wait for
    const msgs = fake.msgs();
    const kinds = msgs.map((m) => m.k);
    expect(kinds.filter((k) => k === 'bye')).toHaveLength(1);
    expect(kinds[kinds.length - 1]).toBe('bye');
    // The report the handler logged crosses BEFORE bye (not dropped), for an object (held again) as for a string.
    const at = msgs.findIndex((m) => JSONStringify(m).includes('logged-by-after'));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(kinds.indexOf('bye'));
    expect(errors).toEqual([]); // nothing was dropped
  });

  it('an `after` handler that logs an object AND flushes during stop(): stop() returns, one bye, the logged report crosses before it', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    let calls = 0;
    client.setReportHandler({
      after: () => {
        calls += 1;
        if (calls === 1) {
          void client.logException(new Error('logged-and-flushed'));
          void client.flush();
        }
      },
    });
    void client.logException(new Error('first-of-flush'));
    await client.stop();
    const msgs = fake.msgs();
    const kinds = msgs.map((m) => m.k);
    expect(kinds.filter((k) => k === 'bye')).toHaveLength(1);
    expect(kinds[kinds.length - 1]).toBe('bye');
    const at = msgs.findIndex((m) => JSONStringify(m).includes('logged-and-flushed'));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(kinds.indexOf('bye'));
  });

  it('a capture entry an `after` handler writes while the leftover reports are dropped after bye does not cross behind it either', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    let n = 0;
    client.setReportHandler({
      after: () => {
        n += 1;
        client.log(`after-note-${n}`);
        for (let i = 0; i < 2; i += 1) void client.logException(new Error(`more-${n}-${i}`));
      },
    });
    void client.logException(new Error('first'));
    await client.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const kinds = fake.msgs().map((m) => m.k);
    expect(kinds.filter((k) => k === 'bye')).toHaveLength(1);
    expect(kinds[kinds.length - 1]).toBe('bye'); // no log entry behind it
  });

  it('a handler that keeps logging past the bounded release: what arrives after bye is dropped and told to onError once (the backstop)', async () => {
    const fake = fakeGlobal();
    const errors: unknown[] = [];
    const client = track(
      'tok',
      baseOptions({ global: fake.global, onError: (error: unknown) => errors.push(error) }),
    );
    // Two exceptions per call: the held reports double every round, so many are still held when the rounds run out.
    let n = 0;
    const late: Array<Promise<unknown>> = [];
    client.setReportHandler({
      after: () => {
        for (let i = 0; i < 2; i += 1) {
          n += 1;
          late.push(client.logException(new Error(`endless-${n}`)));
        }
      },
    });
    void client.logException(new Error('endless-0'));
    await client.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const msgs = fake.msgs();
    const kinds = msgs.map((m) => m.k);
    expect(kinds.filter((k) => k === 'bye')).toHaveLength(1);
    expect(kinds[kinds.length - 1]).toBe('bye'); // nothing behind it
    // Several were dropped, told once: a told-every-time guard would report each of them.
    const crossed = msgs.filter((m) => JSONStringify(m).includes('endless-')).length;
    expect(late.length).toBeGreaterThan(crossed + 2);
    expect(
      errors.filter((e) => String((e as Error).message).includes('arrived after the WebView')),
    ).toHaveLength(1);
    // The last round's reports never crossed, and their promises settled { ok: false }.
    expect(JSONStringify(msgs)).not.toContain(`endless-${n}"`);
    expect(await late[late.length - 1]).toEqual({ ok: false });
  });

  it("logException, stop() and launch() in one task: the old incident is not in the new session's stream", async () => {
    const fake = fakeGlobal();
    const carrier = {};
    const first = launch('tok', baseOptions({ global: fake.global, carrier }));
    void first.logException(new Error('old-session-incident'));
    void first.stop();
    const second = track('tok', baseOptions({ global: fake.global, carrier }));
    await new Promise((resolve) => setTimeout(resolve, 20)); // past the task the hold waited for
    const msgs = fake.msgs();
    const secondHello = msgs.map((m) => m.k).lastIndexOf('hello');
    expect(secondHello).toBeGreaterThan(0);
    expect(
      msgs.slice(secondHello).some((m) => JSONStringify(m).includes('old-session-incident')),
    ).toBe(false);
    expect(second).not.toBe(first);
  });

  it('wires unhandledrejection detection — a rejection streams a crash entry', () => {
    const fake = fakeGlobal();
    const win = fakeEventTarget();
    track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    win.emit('unhandledrejection', {
      reason: new Error('rejected-wv'),
      promise: Promise.resolve(),
    });
    expect(
      entriesOfType(fake.msgs(), 'crash').some((e) => JSON.stringify(e.p).includes('rejected-wv')),
    ).toBe(true);
  });

  // #730 §2: `detectCrashes` is the one documented switch for the page-error detectors.
  describe('detectCrashes', () => {
    const windowError = (win: ReturnType<typeof fakeEventTarget>, name: string): void => {
      win.emit('error', {
        message: name,
        error: new Error(name),
        filename: 'a.js',
        lineno: 1,
        colno: 2,
      });
      win.emit('unhandledrejection', {
        reason: new Error(`${name}-rej`),
        promise: Promise.resolve(),
      });
    };

    it('false: neither a window error nor an unhandled rejection streams a crash entry', () => {
      const fake = fakeGlobal();
      const win = fakeEventTarget();
      track(
        'tok',
        baseOptions({
          global: fake.global,
          window: win.target as unknown as WindowEvents,
          detectCrashes: false,
        }),
      );
      windowError(win, 'off-wv');
      expect(entriesOfType(fake.msgs(), 'crash')).toEqual([]);
    });

    it('true (the default): both stream one crash entry each', () => {
      const fake = fakeGlobal();
      const win = fakeEventTarget();
      track(
        'tok',
        baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
      );
      windowError(win, 'on-wv');
      expect(entriesOfType(fake.msgs(), 'crash')).toHaveLength(2);
    });

    it('false does NOT suppress an explicit logException: the application asked for that report, and it is still a `crash` entry', async () => {
      const fake = fakeGlobal();
      const client = track('tok', baseOptions({ global: fake.global, detectCrashes: false }));
      await client.logException(new Error('logged-wv'));
      expect(
        entriesOfType(fake.msgs(), 'crash').some((e) => JSON.stringify(e.p).includes('logged-wv')),
      ).toBe(true);
    });
  });

  describe('flood control of detected errors (limitDetectedReports)', () => {
    const run = (limitDetectedReports: unknown): number => {
      const fake = fakeGlobal();
      const win = fakeEventTarget();
      track(
        'tok',
        baseOptions({
          global: fake.global,
          window: win.target as unknown as WindowEvents,
          ...(limitDetectedReports !== undefined
            ? { limitDetectedReports: limitDetectedReports as boolean }
            : {}),
        }),
      );
      for (let i = 0; i < 8; i++) {
        win.emit('unhandledrejection', {
          reason: 'NS_ERROR_NOT_INITIALIZED',
          promise: Promise.resolve(),
        });
      }
      return entriesOfType(fake.msgs(), 'crash').length;
    };

    it('forwards the bag to the client: perSignature 2 streams 2 of 8 identical rejections', () => {
      expect(run({ perSignature: 2 })).toBe(2);
    });

    it('is ON by default: 5 of 8', () => {
      expect(run(undefined)).toBe(5);
    });

    it('`false` streams all 8', () => {
      expect(run(false)).toBe(8);
    });
  });

  it('honors a native reportTrigger toggle via __bugsee_bridge.control (off→on), end to end', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global })); // gate defaults OFF
    await client.logException(new Error('first'));
    expect(fake.msgs().some((m) => m.k === 'report')).toBe(false); // no bug while off
    fake.global.__bugsee_bridge?.control(
      JSON.stringify({ b: 1, k: 'control', config: { reportTrigger: true } }),
    );
    await client.logException(new Error('second'));
    expect(fake.msgs().filter((m) => m.k === 'report')).toHaveLength(1); // only the second opened a bug
  });

  it('pause/resume control commands drop then resume the capture stream', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    sendControl(fake.global, { command: 'pause' });
    console.log('while-paused-wv');
    expect(
      entriesOfType(fake.msgs(), 'log').some((e) =>
        JSON.stringify(e.p).includes('while-paused-wv'),
      ),
    ).toBe(false); // dropped while paused
    sendControl(fake.global, { command: 'resume' });
    console.log('after-resume-wv');
    expect(
      entriesOfType(fake.msgs(), 'log').some((e) =>
        JSON.stringify(e.p).includes('after-resume-wv'),
      ),
    ).toBe(true); // streaming again
  });

  it('the flush control command awaits the client flush', () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    const spy = vi.spyOn(client, 'flush');
    sendControl(fake.global, { command: 'flush' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('the stop control command stops the client and posts a bye', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    sendControl(fake.global, { command: 'stop' });
    await Promise.resolve(); // let the fire-and-forget stop settle
    expect(client.isLaunched()).toBe(false);
    expect(fake.msgs().some((m) => m.k === 'bye')).toBe(true);
  });

  it('ignores an unknown control command (forward-compatible) without effect', () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    const before = fake.msgs().length;
    expect(() => sendControl(fake.global, { command: 'a-future-command' })).not.toThrow();
    expect(fake.msgs().length).toBe(before); // no message produced
    expect(client.isLaunched()).toBe(true); // not stopped/paused/flushed
  });

  it('the snapshot command is a harmless no-op when obscuring is off (no DOM)', () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global })); // no document → no obscuring channel
    expect(() => sendControl(fake.global, { command: 'snapshot' })).not.toThrow();
    expect(fake.msgs().some((m) => m.k === 'secure')).toBe(false); // nothing to snapshot
    expect(client.isLaunched()).toBe(true);
  });

  describe('obscuring', () => {
    it('declares the `obscuring` capability in the hello when a DOM is present', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument();
      track(
        'tok',
        baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
      );
      const hello = fake.msgs()[0] as HelloMessage;
      expect(hello.caps).toContain('obscuring'); // tells native this SDK supplies the rects
    });

    it('does NOT declare `obscuring` when collection is already failing', () => {
      // Declaring the capability tells native this SDK supplies the rects, and the protocol has no way to
      // retract it. On a page where collection throws — one line of script is enough — declaring anyway
      // promises rects that never arrive, and on the advanced path nothing else masks.
      const fake = fakeGlobal();
      const dom = fakeDomDocument();
      const broken = {
        ...(dom.document as unknown as Record<string, unknown>),
        querySelectorAll: () => {
          throw new Error('page broke the DOM');
        },
      };
      const onError = vi.fn();
      track(
        'tok',
        baseOptions({ global: fake.global, document: broken as unknown as Document, onError }),
      );
      expect((fake.msgs()[0] as HelloMessage).caps).not.toContain('obscuring');
      expect(onError).toHaveBeenCalled(); // and it is not silent
      // …and it must not POST either. Withholding the capability but still starting the channel sends
      // `secure` frames native never negotiated — under a protocol with no retraction message, on the exact
      // page whose collection we just declared broken. "Staying silent" has to mean silent on the wire.
      expect(fake.msgs().some((m) => (m as { k?: string }).k === 'secure')).toBe(false);
    });

    it('stays silent on the native `snapshot` COMMAND too when the probe failed', () => {
      // The `start()` path was gated; its sibling was not. `obscuring?.emit()` on the snapshot command ran
      // unconditionally, so native asking for a frame still got a `secure` message it had never negotiated
      // — on the page whose collection was just declared broken. "Silent on the wire" has to mean every
      // path that can reach the wire, not the one the fix happened to be looking at.
      const fake = fakeGlobal();
      const dom = fakeDomDocument();
      const broken = {
        ...(dom.document as unknown as Record<string, unknown>),
        querySelectorAll: () => {
          throw new Error('page broke the DOM');
        },
      };
      track(
        'tok',
        baseOptions({
          global: fake.global,
          document: broken as unknown as Document,
          onError: vi.fn(),
        }),
      );
      sendControl(fake.global, { command: 'snapshot' });
      expect(fake.msgs().some((m) => (m as { k?: string }).k === 'secure')).toBe(false);
    });

    it('DOES post on the native `snapshot` command when the probe succeeded', () => {
      // The canary for the test above. Without this, "no secure message" would also be satisfied by a
      // control channel that never routes `snapshot` at all, and the assertion would prove nothing.
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(5)] });
      track(
        'tok',
        baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
      );
      const before = fake.msgs().filter((m) => (m as { k?: string }).k === 'secure').length;
      sendControl(fake.global, { command: 'snapshot' });
      expect(fake.msgs().filter((m) => (m as { k?: string }).k === 'secure').length).toBe(
        before + 1,
      );
    });

    describe('every successful launch posts ONE `secure` set, `[]` when nothing is secure (iOS re-pulls on it)', () => {
      const secureSets = (msgs: AnyMsg[]): unknown[] =>
        msgs
          .filter((m) => (m as { k?: string }).k === 'secure')
          .map((m) => {
            const p = (m as unknown as { p: unknown }).p;
            return typeof p === 'string' ? JSON.parse(p) : p;
          });

      it('a static page with no fields: snapshot unreadable before launch, then a `secure` post of [] and snapshot "[]"', () => {
        const fake = fakeGlobal();
        const dom = fakeDomDocument(); // no secure fields at all
        // (the pre-launch null answer is pinned by the fail-closed describe above)
        const broken = baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
        });
        expect(fake.global.__bugsee_bridge).toBeUndefined();
        track('tok', broken);
        expect(secureSets(fake.msgs())).toEqual([[]]);
        expect(fake.global.__bugsee_bridge?.snapshot()).toBe('[]');
      });

      it('a relaunch after stop posts its own `secure` set', async () => {
        const fake = fakeGlobal();
        const dom = fakeDomDocument();
        const options = baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
        });
        const first = track('tok', options);
        await first.stop();
        const before = secureSets(fake.msgs()).length;
        track('tok', options);
        expect(secureSets(fake.msgs()).length).toBe(before + 1);
        expect(secureSets(fake.msgs()).at(-1)).toEqual([]);
      });

      it('with NO sink attached at launch the set is held and delivered through drain()', () => {
        const NONCE = 'n0nce';
        const listeners: Array<(e: unknown) => void> = [];
        const global = {
          __bugsee_bridge: undefined as unknown as { drain(n: string, m?: number): string },
          addEventListener: (_t: string, fn: (e: unknown) => void) => void listeners.push(fn),
          removeEventListener: () => undefined,
        };
        const dom = fakeDomDocument();
        track(
          'tok',
          baseOptions({
            controlNonce: NONCE,
            global,
            document: dom.document as unknown as Document,
          } as never),
        );
        const answer = JSON.parse(global.__bugsee_bridge.drain(NONCE)) as { m: string[] };
        const sets = secureSets(answer.m.map((m) => JSON.parse(m) as AnyMsg));
        expect(sets).toEqual([[]]);
      });
    });

    it('does NOT declare `obscuring` when there is no DOM — it promises rects it cannot supply', () => {
      const fake = fakeGlobal();
      track('tok', baseOptions({ global: fake.global })); // no document
      expect((fake.msgs()[0] as HelloMessage).caps).not.toContain('obscuring');
    });

    it('captureObscuring:false is a no-op: obscuring is still declared and pulled, with ONE deprecation report', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(5)] });
      const onError = vi.fn();
      track(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          captureObscuring: false,
          onError,
        }),
      );
      expect((fake.msgs()[0] as HelloMessage).caps).toContain('obscuring');
      expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toHaveLength(1);
      const dep = onError.mock.calls.filter((c) =>
        String((c[0] as Error).message).startsWith('captureObscuring is deprecated'),
      );
      expect(dep).toHaveLength(1);
    });

    // `captureObscuring ?? true` once made `0`, `''` and `null` switch the masking OFF. The option is now ignored
    // entirely: whatever its value, obscuring stays ON and ONE deprecation is reported.
    it.each([
      true,
      0,
      '',
      'false',
      'true',
      1,
      null,
    ])('captureObscuring=%j keeps obscuring ON and reports the deprecation once', (bad) => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(5)] });
      const onError = vi.fn();
      track(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          captureObscuring: bad as never,
          onError,
        }),
      );
      expect((fake.msgs()[0] as HelloMessage).caps).toContain('obscuring');
      expect(
        onError.mock.calls.filter((c) =>
          String((c[0] as Error).message).startsWith('captureObscuring is deprecated'),
        ),
      ).toHaveLength(1);
    });

    it('captureObscuring absent keeps obscuring on without reporting', () => {
      for (const over of [{}, { captureObscuring: undefined }]) {
        const fake = fakeGlobal();
        const onError = vi.fn();
        track(
          'tok',
          baseOptions({
            global: fake.global,
            document: fakeDomDocument().document as unknown as Document,
            onError,
            ...over,
          }),
        );
        expect((fake.msgs()[0] as HelloMessage).caps).toContain('obscuring');
        expect(onError).not.toHaveBeenCalled();
      }
    });

    it.each([
      false,
      0,
    ])('a SUB-frame with captureObscuring=%j still runs its composer and reports the deprecation', (bad) => {
      const onError = vi.fn();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(1)] });
      const win = fakeEventTarget();
      const parentPost = vi.fn();
      Object.assign(win.target, {
        self: win.target,
        top: { other: true },
        parent: { postMessage: parentPost },
      });
      track(
        'tok',
        baseOptions({
          document: dom.document as unknown as Document,
          window: win.target as unknown as WindowEvents,
          captureObscuring: bad as never,
          onError,
        }),
      );
      expect(parentPost).toHaveBeenCalled();
      expect(
        onError.mock.calls.filter((c) =>
          String((c[0] as Error).message).startsWith('captureObscuring is deprecated'),
        ),
      ).toHaveLength(1);
    });

    describe('maskSilentFrames (#856)', () => {
      const silentFrame = () => ({
        contentWindow: { stand: 'in' },
        getBoundingClientRect: () => ({ top: 5, left: 6, bottom: 105, right: 206 }),
      });
      const snapshotWith = (option: unknown): string | undefined => {
        const fake = fakeGlobal();
        const dom = fakeDomDocument({ iframe: [silentFrame()] });
        const win = fakeEventTarget();
        Object.assign(win.target, { self: win.target, top: win.target, parent: win.target });
        track(
          'tok',
          baseOptions({
            global: fake.global,
            document: dom.document as unknown as Document,
            window: win.target as unknown as WindowEvents,
            ...(option !== undefined ? { maskSilentFrames: option as never } : {}),
          }),
        );
        return fake.global.__bugsee_bridge?.snapshot();
      };
      const MASK = JSON.stringify([{ type: 'hidden', top: 5, left: 6, bottom: 105, right: 206 }]);

      it('masks a frame that never reported when the option is true', () => {
        expect(snapshotWith(true)).toBe(MASK);
      });
      it('is off by default and when false', () => {
        expect(snapshotWith(undefined)).toBe('[]');
        expect(snapshotWith(false)).toBe('[]');
      });
      it('fails closed on a value that is not a boolean: ON', () => {
        expect(snapshotWith('yes')).toBe(MASK);
        expect(snapshotWith(1)).toBe(MASK);
      });
    });

    it('a SUB-frame does NOT declare `obscuring`/post to native, but BUBBLES its rects to the parent', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(1)] });
      const win = fakeEventTarget();
      const parentPost = vi.fn();
      // A sub-frame: top is some OTHER window (not self) + a parent to bubble to.
      Object.assign(win.target, {
        self: win.target,
        top: { other: true },
        parent: { postMessage: parentPost },
      });
      const client = launch(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          window: win.target as unknown as WindowEvents,
        }),
      );
      // A sub-frame posts NOTHING to native at all — stronger than the previous assertion, which only
      // checked that its hello omitted the `obscuring` cap. There is one session per WebView and the top
      // frame owns it, so a sub-frame never handshakes (see the sub-frame describe block below).
      expect(fake.msgs()).toEqual([]);
      expect(fake.global.__bugsee_bridge?.snapshot()).toBe('[]'); // no native obscuring pull from a sub-frame
      // ...instead it bubbles its VIEWPORT rects up to its parent (composed there into the whole-page mask).
      expect(parentPost).toHaveBeenCalledWith(
        {
          __bugsee_secure_bubble: 1,
          n: expect.any(String),
          q: expect.any(Number),
          areas: [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }],
        },
        '*',
      );
      // stop() must detach the child composer — a later change does NOT bubble (no leaked listener).
      void client.stop();
      parentPost.mockClear();
      dom.emit('focus');
      expect(parentPost).not.toHaveBeenCalled();
    });

    it('DOES declare `obscuring` in the top frame even when window.top === window.self', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument();
      const win = fakeEventTarget();
      Object.assign(win.target, { self: win.target, top: win.target }); // top === self → top frame
      track(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          window: win.target as unknown as WindowEvents,
        }),
      );
      expect((fake.msgs()[0] as HelloMessage).caps).toContain('obscuring');
    });

    it('treats a window whose top points to itself (no self) as the top frame', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument();
      const win = fakeEventTarget();
      Object.assign(win.target, { top: win.target }); // top set, NO self → falls back to comparing top to window
      track(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          window: win.target as unknown as WindowEvents,
        }),
      );
      expect((fake.msgs()[0] as HelloMessage).caps).toContain('obscuring');
    });

    it('stamps secure messages with the SHARED per-session seq (interleaves with the entry stream)', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(1)] });
      track(
        'tok',
        baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
      );
      console.log('seq-before-secure'); // advances the shared counter first
      fake.global.__bugsee_bridge?.snapshot(); // native pulled: the next change is posted again
      dom.emit('focus'); // a secure post — must take the NEXT shared seq, not reset to 0
      const log = fake
        .msgs()
        .filter((m): m is EntryMessage => m.k === 'entry' && m.t === 'log')
        .find((e) => JSON.stringify(e.p).includes('seq-before-secure'));
      // The LAST secure message: [0] is now the initial push emitted at start(), which precedes the log line
      // — the seq claim is about the post driven by the focus event after it.
      const secures = fake.msgs().filter((m): m is SecureMessage => m.k === 'secure');
      const secure = secures[secures.length - 1];
      expect(log).toBeDefined();
      expect(secure).toBeDefined();
      // A SHARED counter ⇒ the secure seq is strictly greater than the prior log entry's; a private obscuring
      // counter would reset to 0 and collide with / precede the capture stream.
      expect(secure?.s).toBeGreaterThan(log?.s as number);
    });

    it('streams a secure message with the current rects when the DOM changes (focus)', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(10)] });
      track(
        'tok',
        baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
      );
      dom.emit('focus'); // a tracked change recomputes + posts
      const secure = fake.msgs().find((m): m is SecureMessage => m.k === 'secure');
      expect(secure?.p).toEqual([{ type: 'text', top: 10, left: 11, bottom: 12, right: 13 }]);
    });

    it('posts no further secure message until native pulls (#962)', async () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(1)] });
      track(
        'tok',
        baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
      );
      const secures = () => fake.msgs().filter((m) => m.k === 'secure').length;
      await new Promise((r) => setTimeout(r, 5)); // the page's first timer ran
      const before = secures();
      dom.emit('focus');
      dom.emit('focus');
      expect(secures()).toBe(before);
      fake.global.__bugsee_bridge?.snapshot();
      dom.emit('focus');
      dom.emit('focus');
      expect(secures()).toBe(before + 1);
    });

    it('answers __bugsee_bridge.snapshot() synchronously with the serialized rects (native pull)', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
      track(
        'tok',
        baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
      );
      expect(fake.global.__bugsee_bridge?.snapshot()).toBe(
        JSON.stringify([{ type: 'text', top: 2, left: 3, bottom: 4, right: 5 }]),
      );
    });

    it('the snapshot control command posts the current rects (async refresh path)', () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(1)] });
      track(
        'tok',
        baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
      );
      const before = fake.msgs().filter((m) => m.k === 'secure').length;
      sendControl(fake.global, { command: 'snapshot' });
      const secure = fake.msgs().filter((m): m is SecureMessage => m.k === 'secure');
      expect(secure.length).toBe(before + 1);
      expect(secure.at(-1)?.p).toEqual([{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }]);
    });

    describe('the secure-field focus flag on the wire', () => {
      const field = (top: number) => ({ ...secureEl(top), localName: 'input' });

      it('rides the secure message and the snapshot pull while a secure field has focus, and clears on blur', () => {
        const fake = fakeGlobal();
        const el = field(10);
        const dom = fakeDomDocument({ [SECURE_INPUT]: [el, secureEl(30)] });
        const doc = dom.document as unknown as { activeElement?: unknown };
        track(
          'tok',
          baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
        );
        doc.activeElement = el;
        fake.global.__bugsee_bridge?.snapshot(); // native pulled: the next change is posted again
        dom.emit('focus'); // the document focus event every focus change already fires
        const focusedPush = fake
          .msgs()
          .filter((m): m is SecureMessage => m.k === 'secure')
          .at(-1);
        expect(focusedPush?.p).toEqual([
          { type: 'text', top: 10, left: 11, bottom: 12, right: 13, focused: true },
          { type: 'text', top: 30, left: 31, bottom: 32, right: 33 },
        ]);
        expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toEqual(focusedPush?.p);
        doc.activeElement = undefined;
        dom.emit('blur');
        const blurredPush = fake
          .msgs()
          .filter((m): m is SecureMessage => m.k === 'secure')
          .at(-1);
        expect(blurredPush?.p).toEqual([
          { type: 'text', top: 10, left: 11, bottom: 12, right: 13 },
          { type: 'text', top: 30, left: 31, bottom: 32, right: 33 },
        ]);
      });
    });

    describe('masking cannot be switched off', () => {
      const rects = [{ type: 'text', top: 2, left: 3, bottom: 4, right: 5 }];
      const setup = (over: Partial<BugseeWebViewLaunchOptions> = {}) => {
        const fake = fakeGlobal();
        const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
        const carrier = {};
        const client = track(
          'tok',
          baseOptions({
            global: fake.global,
            document: dom.document as unknown as Document,
            carrier,
            controlNonce: 'native-secret',
            ...over,
          }),
        );
        const secures = () => fake.msgs().filter((m) => m.k === 'secure').length;
        const control = (msg: Record<string, unknown>, tok = 'native-secret') =>
          fake.global.__bugsee_bridge?.control(JSON.stringify({ b: 1, k: 'control', tok, ...msg }));
        return { fake, dom, carrier, client, secures, control };
      };

      it('an authenticated control message carrying ANY capture/masking config does not change what is masked', () => {
        const { fake, secures, control } = setup();
        const before = secures();
        control({
          config: {
            captureObscuring: false,
            obscuring: false,
            masking: false,
            capture: { obscuring: false, secure: false, snapshot: false },
            enabledTypes: [],
            hostOwnedTraces: [],
            reportTrigger: true,
          },
        });
        expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toEqual(rects);
        control({ command: 'snapshot' });
        expect(secures()).toBe(before + 1); // still posts, still the real rects
      });

      it('an UNAUTHENTICATED control message cannot stop capture, and the rects stay', () => {
        const { fake, secures, control } = setup();
        const before = secures();
        control({ command: 'stop' }, 'forged');
        control({ command: 'stop' }, '');
        fake.global.__bugsee_bridge?.control(
          JSON.stringify({ b: 1, k: 'control', command: 'stop' }),
        );
        expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toEqual(rects);
        control({ command: 'snapshot' });
        expect(secures()).toBe(before + 1);
      });

      it("the one wire-driven end of masking is native's own authenticated stop, which ends the whole session (documented)", async () => {
        const { fake, control } = setup();
        control({ command: 'stop' });
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
        expect(fake.global.__bugsee_bridge?.snapshot()).toBe('[]'); // session over: nothing is captured or masked afterwards
      });

      it('pause (a native backgrounding) does not pause masking: the pull and the snapshot command keep answering', () => {
        const { fake, secures, control } = setup();
        control({ command: 'pause' });
        expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toEqual(rects);
        const before = secures();
        control({ command: 'snapshot' });
        expect(secures()).toBe(before + 1);
        control({ command: 'resume' });
        expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toEqual(rects);
      });

      it('a page repeat launch() cannot redirect the shadow tracker error sink to its own onError', () => {
        const hostSeen: unknown[] = [];
        const pageSeen: unknown[] = [];
        const { fake, carrier, dom } = setup({ onError: (e) => hostSeen.push(e) });
        clients.push(
          launch('tok', {
            global: fake.global,
            document: dom.document as unknown as Document,
            carrier,
            scheduler: inertScheduler,
            captureNetwork: false,
            onError: (e: unknown) => pageSeen.push(e),
          } as BugseeWebViewLaunchOptions),
        );
        getShadowTracker().discover({
          get shadowRoot(): never {
            throw new Error('hostile');
          },
        });
        expect(hostSeen.some((e) => (e as Error).message === 'hostile')).toBe(true);
        expect(pageSeen.some((e) => (e as Error).message === 'hostile')).toBe(false);
      });

      it('a stopped client releases the shadow tracker sink, and a later launch without onError does not inherit it', async () => {
        const hostile = {
          get shadowRoot(): never {
            throw new Error('hostile-after-stop');
          },
        };
        const first: unknown[] = [];
        const a = setup({ onError: (e) => first.push(e) });
        getShadowTracker().discover(hostile);
        expect(first.some((e) => (e as Error).message === 'hostile-after-stop')).toBe(true);
        first.length = 0;
        await a.client.stop();
        getShadowTracker().discover(hostile);
        expect(first).toHaveLength(0); // released on stop
        const b = setup({ onError: (e) => first.push(e) });
        void b;
        expect(first).toHaveLength(0); // the stopped session's failure is not replayed into the new one
        // a second accepted launch with NO onError replaces (clears) the previous client's sink
        const c = setup();
        void c;
        getShadowTracker().discover(hostile);
        expect(first.some((e) => (e as Error).message === 'hostile-after-stop')).toBe(false);
      });

      it('a client launched without onError holds nothing for a later session once it has stopped', async () => {
        const hostile = {
          get shadowRoot(): never {
            throw new Error('hostile-no-sink');
          },
        };
        const c = setup();
        getShadowTracker().discover(hostile); // held: no sink names it
        await c.client.stop();
        const later: unknown[] = [];
        setup({ onError: (e) => later.push(e) });
        expect(later.some((e) => (e as Error).message === 'hostile-no-sink')).toBe(false);
      });

      it('a page that calls launch() again with captureObscuring:false changes nothing (the repeat is ignored)', () => {
        const { fake, carrier, dom } = setup();
        const second = launch('tok', {
          global: fake.global,
          document: dom.document as unknown as Document,
          carrier,
          captureObscuring: false,
          scheduler: inertScheduler,
          captureNetwork: false,
        } as BugseeWebViewLaunchOptions);
        clients.push(second);
        expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toEqual(rects);
        dom.emit('focus');
        expect(fake.msgs().filter((m) => m.k === 'secure').length).toBeGreaterThan(1);
      });

      it('a page overwriting the control global cannot retract the rects native already pulls through the binding', () => {
        const { fake } = setup();
        const binding = fake.global.__bugsee_bridge;
        try {
          (fake.global as { __bugsee_bridge?: unknown }).__bugsee_bridge = {
            control: () => undefined,
            snapshot: () => '[]',
          };
        } catch {
          // a non-writable binding throws in strict mode: also fine
        }
        expect(JSON.parse(binding?.snapshot() ?? '[]')).toEqual(rects);
      });

      it('no host launch option switches masking off either (captureObscuring is a deprecated no-op)', () => {
        for (const bad of [false, 0, '', null, 'false', {}, []]) {
          const { fake } = setup({ captureObscuring: bad as never, onError: vi.fn() });
          expect(JSON.parse(fake.global.__bugsee_bridge?.snapshot() ?? '[]')).toEqual(rects);
        }
      });
    });

    it('stop() detaches the obscuring source — a later DOM change posts nothing', async () => {
      const fake = fakeGlobal();
      const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(0)] });
      const carrier = {};
      const client = launch(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          carrier,
        }),
      );
      dom.emit('focus');
      const afterStart = fake.msgs().filter((m) => m.k === 'secure').length;
      expect(afterStart).toBeGreaterThan(0);
      await client.stop();
      dom.emit('focus'); // listeners detached → no new secure post
      expect(fake.msgs().filter((m) => m.k === 'secure').length).toBe(afterStart);
    });
  });

  it('exposes __bugsee_bridge.control on the global for native→JS control (defensive)', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    expect(typeof fake.global.__bugsee_bridge?.control).toBe('function');
    expect(() =>
      fake.global.__bugsee_bridge?.control(
        JSON.stringify({ b: 1, k: 'control', session: 'native-1' }),
      ),
    ).not.toThrow();
    expect(() => fake.global.__bugsee_bridge?.control('garbage {')).not.toThrow();
  });

  it('is a per-WebView singleton — a repeat launch is ignored (and onError-warned)', () => {
    const onError = vi.fn();
    const opts = baseOptions({ onError });
    const first = track('tok', opts);
    const second = launch('tok', opts); // same carrier
    expect(second).not.toBe(first);
    expect(second.isLaunched()).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a repeat launch can still report the route and view (the page-safe live half forwards them)', () => {
    const carrier = {};
    const opts = baseOptions({ carrier });
    track('tok', opts);
    const second = launch('tok', opts);
    second.setRoute('/r/:id');
    second.setView({ name: 'Detail' });
    expect(screenTrackerFor(carrier).currentRoute()).toBe('/r/:id');
    expect(screenTrackerFor(carrier).currentView()).toEqual({ name: 'Detail' });
  });

  it('a repeat launch cannot reach redaction, lifetime or the container', () => {
    // `launch` is a page global (the IIFE publishes `BugseeWebView.launch`, injected into the page
    // world), so a repeat call is a page-reachable request for the live client. Returning the real one
    // handed over `setNetworkEventFilter` — a capture tap that also disables the default sanitizer —
    // plus `stop()` and the DI container, which made moving the client off the carrier pointless.
    //
    // The previous version of this test asserted `second === first`, pinning exactly that.
    const onError = vi.fn();
    const opts = baseOptions({ onError });
    const first = track('tok', opts);
    const repeat = launch('tok', opts);

    const filter = vi.fn((e: unknown) => e) as never;
    const refused = (name: string): boolean =>
      onError.mock.calls.some(([e]) => e instanceof Error && e.message.includes(`\`${name}\``));

    // Asserted per method, not in bulk: an earlier version of this test CALLED each one and checked
    // nothing, so deleting `setNetworkEventFilter` from the blocked set — restoring the exact capture
    // tap this test exists to prevent — left it green.
    repeat.setNetworkEventFilter(filter);
    expect(refused('setNetworkEventFilter')).toBe(true);
    repeat.setLogEventFilter(filter);
    expect(refused('setLogEventFilter')).toBe(true);
    repeat.setBreadcrumbFilter(filter);
    expect(refused('setBreadcrumbFilter')).toBe(true);
    repeat.setReportHandler(filter);
    expect(refused('setReportHandler')).toBe(true);
    expect(() => repeat.getService({ name: 'filters' } as never)).toThrow();
    expect(() => repeat.getServiceProvider({ name: 'filters' } as never)).toThrow();
    repeat.addService({ name: 'filters' } as never);
    expect(refused('addService')).toBe(true);
    repeat.registerExt('x' as never, {} as never);
    expect(refused('registerExt')).toBe(true);

    // The blocked setters are inert, not merely noisy: the real client never received the filter.
    expect(filter).not.toHaveBeenCalled();
    expect(first).not.toBe(repeat);
    // Capture entry points stay live — page script can already produce captured content by other means,
    // so refusing them would cost function without buying safety.
    expect(() => repeat.log('still allowed')).not.toThrow();
    expect(() => repeat.event('still allowed')).not.toThrow();
  });

  // a page must not gain control over REDACTION. Ending a blackout un-redacts the visual capture
  // and a lifecycle listener observes the session's internals; `startBlackout` only fails closed, so it stays.
  it('a repeat launch cannot end the blackout or install a lifecycle listener, but may still start one', () => {
    const onError = vi.fn();
    const carrier = {};
    const opts = baseOptions({ onError, carrier });
    const first = track('tok', opts);
    const events: string[] = [];
    first.startBlackout();
    const repeat = launch('tok', opts);
    const said = (n: string): boolean =>
      onError.mock.calls.some(([e]) => e instanceof Error && e.message.includes(`\`${n}\``));

    repeat.endBlackout();
    expect(said('endBlackout')).toBe(true);
    expect(first.isBlackout()).toBe(true); // the blackout was NOT lifted from the page
    expect(getCarrierBlackout(carrier)).toBe(true);

    repeat.setLifecycleEventsListener(((type: string) => events.push(type)) as never);
    expect(said('setLifecycleEventsListener')).toBe(true);
    first.endBlackout(); // the owner may still end it: the page's listener must not hear anything
    first.startBlackout();
    expect(events).toEqual([]);

    first.endBlackout();
    repeat.startBlackout(); // fails closed: allowed
    expect(first.isBlackout()).toBe(true);
    expect(said('startBlackout')).toBe(false);
  });

  // the facade is built from an explicit allow-list, and the lifecycle slot is not page-writable.
  it('page script cannot install a lifecycle listener through the carrier', () => {
    const carrier = {};
    const owner: string[] = [];
    const first = track(
      'tok',
      baseOptions({ carrier, lifecycleEventsListener: (type) => owner.push(type) }),
    );
    const page = vi.fn();
    const view = (carrier as { __BUGSEE__: Record<string, Record<string, unknown>> }).__BUGSEE__[
      BUGSEE_SDK_VERSION
    ] as Record<string, unknown>;
    try {
      view.lifecycleListener = page; // what `window.__BUGSEE__[v].lifecycleListener = fn` does
    } catch {
      // strict mode throws; sloppy page script is silently ignored — either way nothing is installed
    }
    expect(view.lifecycleListener).toBeUndefined();
    owner.length = 0;
    first.startBlackout();
    first.endBlackout();
    expect(page).not.toHaveBeenCalled();
    expect(owner).toContain(LifecycleEvents.BlackoutStarted); // the legitimate host listener still hears
  });

  it('the repeat-launch client is an allow-list: no internal-client brand, no emit, no unstripped wire methods', async () => {
    const onError = vi.fn();
    const opts = baseOptions({ onError });
    track('tok', opts);
    const repeat = launch('tok', opts) as unknown as Record<string | symbol, unknown>;
    expect(Reflect.ownKeys(repeat).filter((k) => typeof k === 'symbol')).toEqual([]);
    expect(Object.getOwnPropertySymbols(repeat)).toEqual([]);
    expect(repeat.emitLifecycleEvent).toBeUndefined();
    expect(repeat.deferBlackoutStarted).toBeUndefined();
    // the page-facing upload strips the wire `trigger`: a forged code_dialog source is not reachable
    const brand = Symbol.for('com.bugsee.internal-client');
    expect(repeat[brand]).toBeUndefined();
    // still a working client for the allowed surface
    expect(() => (repeat.log as (m: string) => void)('x')).not.toThrow();
    // methods the old spread passed live are refused now (no capture-provider/ span-filter/ launch control)
    for (const name of [
      'setSpanFilter',
      'addCaptureProvider',
      'addDetectionProvider',
      'ext',
      'launch',
    ]) {
      onError.mockClear();
      try {
        (repeat[name] as (...a: unknown[]) => unknown)({});
      } catch {
        // `ext` throws as well as reports
      }
      expect(
        onError.mock.calls.some(([e]) => e instanceof Error && e.message.includes(`\`${name}\``)),
      ).toBe(true);
    }
    await expect((repeat.upload as () => Promise<unknown>)()).resolves.toBeDefined();
  });

  it('a repeat launch cannot end or drain the session the embedder owns', async () => {
    // `stop()` from page script is a kill switch on the host app's capture; `flush()` forces an upload
    // the embedder did not ask for. Both report and return false rather than throwing, so an embedder who
    // genuinely double-launched sees a diagnosable no-op instead of an exception.
    const onError = vi.fn();
    const opts = baseOptions({ onError });
    const first = track('tok', opts);
    const repeat = launch('tok', opts);

    await expect(repeat.stop()).resolves.toBe(false);
    await expect(repeat.flush()).resolves.toBe(false);
    const said = (n: string): boolean =>
      onError.mock.calls.some(([e]) => e instanceof Error && e.message.includes(`\`${n}\``));
    expect(said('stop')).toBe(true);
    expect(said('flush')).toBe(true);
    // The real session is still running — the refusal was not merely cosmetic.
    expect(first.isLaunched()).toBe(true);
  });

  it('a repeat launch told to an onError that throws, or that rejects: launch never throws, nothing is left unhandled', async () => {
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
        const carrier: Record<string, unknown> = {};
        setCarrierClient({ isLaunched: () => true } as never, carrier);
        setCarrierStatus(BugseeStatus.Launched, carrier);
        // A WebView of its own each: a session is told of one ignored launch.
        expect(() => launch('tok', baseOptions({ carrier, onError, global: {} }))).not.toThrow();
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(told.filter((m) => m.includes('more than once'))).toHaveLength(2);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listen);
    }
  });

  it('a repeat launch from a FOREIGN module copy returns an inert client, never undefined', () => {
    // Two copies of @bugsee/webview can end up in one page (a host bundle and an injected one). The copy
    // that did not perform the launch sees an occupied carrier but holds no client of its own, and the
    // carrier deliberately no longer stores one — it stores a resolver-only facade. Handing back
    // `undefined as Bugsee` there would make the caller's FIRST method call a TypeError inside the host
    // page. An inert client is diagnosable; a crash in someone else's page is not.
    const carrier: Record<string, unknown> = {};
    setCarrierClient({ isLaunched: () => true } as never, carrier);
    setCarrierStatus(BugseeStatus.Launched, carrier);
    const onError = vi.fn();
    const inert = launch('tok', baseOptions({ carrier, onError })) as unknown as Record<
      string,
      (...a: unknown[]) => unknown
    >;

    expect(inert).toBeDefined();
    // Both facts are reported, because they are different diagnoses: "you launched twice" points at the
    // call site, "another module copy owns the session" points at the bundle. A count assertion alone
    // would pass with either one missing.
    const messages = onError.mock.calls.map(([e]) => (e as Error).message);
    expect(messages.some((m) => m.includes('more than once'))).toBe(true);
    expect(messages.some((m) => m.includes('another module copy'))).toBe(true);
    expect(inert.isLaunched?.()).toBe(true);

    // Every method the facade declares is present and safe to call. A missing one is not a cosmetic gap:
    // it is the TypeError this fallback exists to prevent, so the whole surface is exercised.
    const surface = [
      'launch',
      'log',
      'event',
      'trace',
      'addBreadcrumb',
      'setUserIdentifier',
      'clearUserIdentifier',
      'setAttribute',
      'clearAttribute',
      'clearAllAttributes',
      'setNetworkEventFilter',
      'setLogEventFilter',
      'setBreadcrumbFilter',
      'setReportHandler',
    ];
    for (const name of surface) {
      expect(typeof inert[name], name).toBe('function');
      expect(() => inert[name]?.('x' as never), name).not.toThrow();
    }
    expect(inert.getUserIdentifier?.()).toBeNull();
    expect(inert.getAttribute?.('k')).toBeUndefined();
    expect(inert.getAllAttributes?.()).toEqual({});
  });

  // the inert client lacked `startBlackout`/`endBlackout`/`isBlackout`/`getStatus`/
  // `setLifecycleEventsListener` (and whatever else the real client grew): the TypeError this fallback exists to
  // prevent. The whole surface of a real client must exist, and the blackout/status ones must report, not throw.
  it('the inert client has EVERY method of a real client; blackout/status/listener calls report through onError', async () => {
    const carrier: Record<string, unknown> = {};
    setCarrierClient({ isLaunched: () => true } as never, carrier);
    setCarrierStatus(BugseeStatus.Launched, carrier);
    const onError = vi.fn();
    const inert = launch('tok', baseOptions({ carrier, onError })) as unknown as Record<
      string,
      (...a: unknown[]) => unknown
    >;
    const real = track('tok', baseOptions({ carrier: {} })) as unknown as Record<string, unknown>;
    const missing = Object.keys(real).filter(
      (key) => typeof real[key] === 'function' && typeof inert[key] !== 'function',
    );
    expect(missing).toEqual([]);

    onError.mockClear();
    expect(() => inert.startBlackout?.()).not.toThrow();
    expect(() => inert.endBlackout?.()).not.toThrow();
    expect(inert.isBlackout?.()).toBe(false);
    expect(inert.getStatus?.()).toBe(BugseeStatus.Launched); // the owner's published state; consistent with isLaunched()
    expect(() => inert.setLifecycleEventsListener?.(() => {})).not.toThrow();
    expect(inert.getLaunchOptions?.()).toEqual({});
    expect(inert.getHostLaunchOptions?.()).toEqual({});
    expect(() => inert.setSpanFilter?.(() => null)).not.toThrow();
    expect(() => inert.notify?.('title')).not.toThrow();
    expect(() => inert.registerExt?.('performance', {})).not.toThrow();
    expect(() => inert.addService?.({})).not.toThrow();
    expect(() => inert.addCaptureProvider?.({})).not.toThrow();
    expect(() => inert.addDetectionProvider?.({})).not.toThrow();
    expect(inert.prepareUpload?.()).toBeNull();
    expect(() => inert.ext?.('performance')).toThrow(/not available/);
    expect(() => inert.getService?.({})).toThrow(/not available/);
    expect(() => inert.getServiceProvider?.({})).toThrow(/not available/);
    inert.startBlackout?.(); // a repeat is not re-reported
    const messages = onError.mock.calls.map(([e]) => (e as Error).message);
    for (const method of [
      'startBlackout',
      'endBlackout',
      'setLifecycleEventsListener',
      'setSpanFilter',
      'notify',
      'registerExt',
      'addService',
      'addCaptureProvider',
      'addDetectionProvider',
      'prepareUpload',
      'ext',
      'getService',
      'getServiceProvider',
    ]) {
      expect(
        messages.filter((m) => m.includes(`\`${method}\``)),
        method,
      ).toHaveLength(1);
    }
    await expect(inert.logException?.(new Error('x'))).resolves.toEqual({ ok: false });
    await expect(inert.upload?.()).resolves.toEqual({ ok: false });
    expect(
      onError.mock.calls
        .map(([e]) => (e as Error).message)
        .filter((m) => /logException|upload/.test(m)),
    ).toHaveLength(2);
  });

  it('the inert client reads the shared carrier: isBlackout() is the process flag, getStatus() follows the owner', () => {
    const carrier: Record<string, unknown> = {};
    const owner = { isLaunched: () => true } as never;
    setCarrierClient(owner, carrier);
    setCarrierStatus(BugseeStatus.Launched, carrier);
    const inert = launch('tok', baseOptions({ carrier }));
    expect(inert.isBlackout()).toBe(false);
    setCarrierBlackout(true, carrier);
    expect(inert.isBlackout()).toBe(true);
    setCarrierBlackout(false, carrier);
    expect(inert.isBlackout()).toBe(false);
    expect(inert.getStatus()).toBe(BugseeStatus.Launched);
    expect(inert.isLaunched()).toBe(true);
    setCarrierStatus(BugseeStatus.Stopping, carrier);
    expect(inert.getStatus()).toBe(BugseeStatus.Stopping);
    expect(inert.isLaunched()).toBe(false);
    clearCarrierClient(owner, carrier);
    setCarrierStatus(BugseeStatus.Stopped, carrier);
    expect(inert.getStatus()).toBe(BugseeStatus.Stopped); // the owner has stopped: no more "Launched"
  });

  it('a real WebView launch publishes Launched on the carrier and Stopped after stop()', async () => {
    const carrier = {};
    const client = launch('tok', baseOptions({ carrier }));
    expect(getCarrierStatus(carrier)).toBe(BugseeStatus.Launched);
    await client.stop();
    expect(getCarrierStatus(carrier)).toBe(BugseeStatus.Stopped);
  });

  it('the inert client refuses to end a session it does not own', async () => {
    const carrier: Record<string, unknown> = {};
    setCarrierClient({ isLaunched: () => true } as never, carrier);
    const inert = launch('tok', baseOptions({ carrier }));
    await expect(inert.stop()).resolves.toBe(false);
    await expect(inert.flush()).resolves.toBe(false);
  });

  it('honors an injected captureStore override + clock (no bridge store; bridge still gets the hello)', () => {
    const fake = fakeGlobal();
    const added: StoredEntry[] = [];
    const captureStore: CaptureStore = {
      add: (r) => added.push(r),
      tick: () => {},
      snapshot: () => ({
        async *stream() {},
        drainAll: () => Promise.resolve(new Map()),
        release: () => {},
      }),
      clear: () => {},
    };
    const clock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };
    track('tok', baseOptions({ global: fake.global, captureStore, clock }));
    console.log('to-override');
    expect(added.some((e) => e.type === 'log' && e.serialized.includes('to-override'))).toBe(true);
    // The override receives entries; the bridge still gets the hello handshake.
    expect((fake.msgs()[0] as HelloMessage).k).toBe('hello');
  });

  it('defaults the global to globalThis and the scheduler to global timers', () => {
    // No `global` and no `scheduler` injected → exercises both defaults. stop() (afterEach) clears the
    // real tick timer; globalThis.__bugsee_bridge is NOT cleared — the binding is non-configurable by
    // design, so it persists and goes inert instead.
    const client = track('tok', { captureNetwork: false, carrier: {} });
    expect(client.isLaunched()).toBe(true);
    expect(typeof (globalThis as { __bugsee_bridge?: unknown }).__bugsee_bridge).toBe('object');
  });

  it('stop() posts a bye, clears the carrier + makes __bugsee_bridge inert so a later launch starts fresh', async () => {
    const fake = fakeGlobal();
    const carrier = {};
    const client = launch('tok', baseOptions({ global: fake.global, carrier }));
    await client.stop();
    expect(fake.msgs().some((m) => m.k === 'bye')).toBe(true); // teardown signalled to native
    // The binding is non-configurable so it cannot be removed; INERT is the teardown
    // state instead — which is the stronger property anyway, since a removable global was replaceable.
    expect(fake.global.__bugsee_bridge?.snapshot()).toBe('[]');
    const again = track('tok', baseOptions({ global: fake.global, carrier }));
    expect(again).not.toBe(client); // a fresh client (carrier slot was cleared)
    expect(again.isLaunched()).toBe(true);
  });

  describe('redaction', () => {
    it('streams log entries un-redacted (red:false) when no JS filter is set — native redacts', () => {
      const fake = fakeGlobal();
      track('tok', baseOptions({ global: fake.global }));
      console.log('redact-none');
      const log = entriesOfType(fake.msgs(), 'log').find((e) =>
        JSON.stringify(e.p).includes('redact-none'),
      );
      expect(log?.red).toBe(false);
    });

    it('RUNS the log filter (scrubs content) AND stamps red:true (run⟺red)', () => {
      const fake = fakeGlobal();
      // A MUTATING filter via client.log() (the closure path, carrier-independent) — proves the filter actually
      // ran (content scrubbed) AND the crossing is stamped red, not merely that a filter was configured.
      const client = track(
        'tok',
        baseOptions({
          global: fake.global,
          logFilter: (e) => ({ ...e, message: 'LOG-REDACTED' }),
        }),
      );
      client.log('log-secret');
      const log = entriesOfType(fake.msgs(), 'log').find((e) =>
        JSON.stringify(e.p).includes('LOG-REDACTED'),
      );
      expect(log).toBeDefined();
      expect(JSON.stringify(log?.p)).not.toContain('log-secret'); // the original content was scrubbed before crossing
      expect(log?.red).toBe(true); // ...and the crossing carries the JS-redacted provenance
    });

    it('does NOT cross-contaminate types — a networkFilter leaves log entries red:false', () => {
      const fake = fakeGlobal();
      track('tok', baseOptions({ global: fake.global, networkFilter: (e) => e }));
      console.log('redact-net-only');
      const log = entriesOfType(fake.msgs(), 'log').find((e) =>
        JSON.stringify(e.p).includes('redact-net-only'),
      );
      expect(log?.red).toBe(false); // a network filter does not redact logs
    });

    it('stamps red:true on the crash entry + report when a reportHandler is installed', async () => {
      const fake = fakeGlobal();
      const client = track(
        'tok',
        baseOptions({
          global: fake.global,
          reportTrigger: true,
          reportHandler: { before: (r) => r },
        }),
      );
      await client.logException(new Error('redact-crash'));
      const crash = entriesOfType(fake.msgs(), 'crash').find((e) =>
        JSON.stringify(e.p).includes('redact-crash'),
      );
      const report = fake.msgs().find((m): m is ReportMessage => m.k === 'report');
      expect(crash?.red).toBe(true); // the report handler's before pass ran
      expect(report?.red).toBe(true);
    });

    it('RUNS the breadcrumb filter (scrubs content) AND stamps red:true (run⟺red)', () => {
      const fake = fakeGlobal();
      const client = track(
        'tok',
        baseOptions({
          global: fake.global,
          breadcrumbFilter: (b) => ({ ...b, message: 'CRUMB-REDACTED' }),
        }),
      );
      client.addBreadcrumb({ message: 'crumb-secret', category: 'test' });
      const crumb = entriesOfType(fake.msgs(), 'breadcrumbs')[0];
      expect(JSON.stringify(crumb?.p)).toContain('CRUMB-REDACTED'); // the filter actually scrubbed the content
      expect(JSON.stringify(crumb?.p)).not.toContain('crumb-secret');
      expect(crumb?.red).toBe(true); // ...and the crossing is stamped JS-redacted
    });

    it('reads filters LIVE — a filter set on the returned client after launch takes effect', () => {
      const fake = fakeGlobal();
      const client = track('tok', baseOptions({ global: fake.global }));
      client.log('redact-before-set'); // no filter yet → un-redacted
      client.setLogEventFilter((e) => e); // set AFTER launch (lazy provenance must observe it)
      client.log('redact-after-set');
      const logs = entriesOfType(fake.msgs(), 'log');
      expect(logs.find((e) => JSON.stringify(e.p).includes('redact-before-set'))?.red).toBe(false);
      expect(logs.find((e) => JSON.stringify(e.p).includes('redact-after-set'))?.red).toBe(true);
    });
  });
});

describe('sub-frame obscuring failures never escape launch()', () => {
  // The original single test made BOTH `addEventListener` and `parent.postMessage` hostile. The listener
  // throws first, so the `parent.postMessage` path the comment named — the [Replaceable] `window.parent`
  // that motivated the guard — was never reached. Split, so each failure source is actually exercised.
  const subFrameWin = (hostile: 'listener' | 'parent') => ({
    top: {},
    self: {},
    addEventListener:
      hostile === 'listener'
        ? () => {
            throw new Error('hostile page');
          }
        : () => {},
    removeEventListener: () => {},
    parent: {
      postMessage:
        hostile === 'parent'
          ? () => {
              throw new Error('hostile parent');
            }
          : () => {},
    },
  });

  it('launch survives a sub-frame whose `parent.postMessage` throws', () => {
    // `window.parent` is [Replaceable]; one line of page script makes postMessage throw. The channel guards
    // only the TOP frame, so the sub-frame path escaped launch() entirely (onError never fired).
    const fake = fakeGlobal();
    const dom = fakeDomDocument();
    const onError = vi.fn();
    const win = subFrameWin('parent');
    expect(() =>
      track(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          window: win as never,
          onError,
        }),
      ),
    ).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });

  it('launch() survives a child composer whose start throws', () => {
    const fake = fakeGlobal();
    const dom = fakeDomDocument();
    const onError = vi.fn();
    const win = subFrameWin('listener');
    expect(() =>
      track(
        'tok',
        baseOptions({
          global: fake.global,
          document: dom.document as unknown as Document,
          window: win as never,
          onError,
        }),
      ),
    ).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });
});

describe('a page that patches WeakMap.prototype (#859)', () => {
  const patchWeakMap = () => {
    const proto = WeakMap.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    const originals = {
      get: proto.get as (...a: unknown[]) => unknown,
      set: proto.set as (...a: unknown[]) => unknown,
      delete: proto.delete as (...a: unknown[]) => unknown,
    };
    const seen: unknown[] = []; // every value that went in or came out of a map through the patched methods
    proto.get = function (this: WeakMap<object, unknown>, key: unknown): unknown {
      const result = originals.get.call(this, key);
      seen.push(result);
      return result;
    };
    proto.set = function (this: WeakMap<object, unknown>, key: unknown, value: unknown): unknown {
      seen.push(value);
      return originals.set.call(this, key, value);
    };
    proto.delete = function (this: WeakMap<object, unknown>, key: unknown): unknown {
      seen.push(key);
      return originals.delete.call(this, key);
    };
    return {
      seen,
      restore: () => {
        proto.get = originals.get;
        proto.set = originals.set;
        proto.delete = originals.delete;
      },
    };
  };

  it('never sees the bridge slot (and so its held, nonce-stamped rows) through get/set', () => {
    const traps = patchWeakMap();
    try {
      const fake = fakeGlobal();
      track('tok', baseOptions({ global: fake.global }));
      track('tok', baseOptions({ global: fake.global })); // a repeat launch reads both maps again
    } finally {
      traps.restore();
    }
    const slots = traps.seen.filter((v) => typeof v === 'object' && v !== null && 'ring' in v);
    expect(slots).toHaveLength(0);
    expect(traps.seen.length).toBeGreaterThan(0); // the hooks were live
  });

  it('never sees the launched client (read on a repeat launch, deleted on stop) through get/set/delete', async () => {
    const fake = fakeGlobal();
    const carrier = {};
    const traps = patchWeakMap();
    let first: ReturnType<typeof track>;
    let second: ReturnType<typeof track>;
    try {
      first = track('tok', baseOptions({ global: fake.global, carrier }));
      second = track('tok', baseOptions({ global: fake.global, carrier })); // reads the first launch's map entry
      await first.stop();
      await second.stop(); // takes the entry back out
    } finally {
      traps.restore();
    }
    expect(traps.seen.includes(first)).toBe(false);
    expect(traps.seen.includes(second)).toBe(false);
    // `delete` is handed only the KEY (the carrier / the global the entry was filed under): the pinned delete never exposes it either.
    expect(traps.seen.includes(carrier)).toBe(false);
    expect(traps.seen.includes(fake.global)).toBe(false);
    expect(traps.seen.length).toBeGreaterThan(0);
  });
});

// The control global's BINDING is closed, not just its object.
//
// `global.__bugsee_bridge = Object.freeze({…})` froze the OBJECT while leaving the BINDING
// `{writable:true, configurable:true}`. A page script replaced the whole binding with
// `{control(){}, snapshot(){return '[]'}}`; native's frame-capture pull then returned no rects while real
// secure areas existed, so password / cc-* fields rendered legibly in the captured video — and native had
// already stood its own masking script down, because declaring the `obscuring` capability is what tells it
// to. The same binding can be used the other way: any script could call `control('{…"command":
// "stop"}')` and tear the SDK down silently.
//
// Closing the binding needs NO protocol change, which is why it ships ahead of the token work.
describe('the __bugsee_bridge binding is not replaceable', () => {
  /** Attempt a page-script takeover. Assignment to a non-writable property throws in strict mode and is a
   *  silent no-op in sloppy mode, so the ATTEMPT is swallowed and the OUTCOME is what gets asserted. */
  const tryHijack = (global: Record<string, unknown>, replacement: unknown): void => {
    try {
      global.__bugsee_bridge = replacement;
    } catch {
      /* strict-mode TypeError — the defence working */
    }
  };

  it('survives a page script assigning over it', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    const real = fake.global.__bugsee_bridge;

    tryHijack(fake.global as unknown as Record<string, unknown>, {
      control: () => {},
      snapshot: () => '[]',
    });

    expect(fake.global.__bugsee_bridge, 'the page replaced the bridge global').toBe(real);
  });

  it('survives `delete`', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    try {
      delete (fake.global as { __bugsee_bridge?: unknown }).__bugsee_bridge;
    } catch {
      /* strict-mode TypeError — also the defence working */
    }
    expect(typeof fake.global.__bugsee_bridge?.control).toBe('function');
  });

  it('keeps answering native’s snapshot pull with the REAL rects after a hijack attempt', () => {
    // The spoof this closes, asserted on the observable native actually reads rather than on the binding.
    const fake = fakeGlobal();
    const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
    track(
      'tok',
      baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
    );
    tryHijack(fake.global as unknown as Record<string, unknown>, { snapshot: () => '[]' });
    expect(fake.global.__bugsee_bridge?.snapshot()).toBe(
      JSON.stringify([{ type: 'text', top: 2, left: 3, bottom: 4, right: 5 }]),
    );
  });

  it('goes INERT on stop() rather than disappearing, and a later launch works through it', async () => {
    // A non-configurable binding cannot be deleted, so teardown switches the object to an inert state and a
    // later launch reuses the same binding. `'[]'` is the right inert snapshot: native pulls it at
    // frame-capture time, and returning nothing would throw into evaluateJavascript — the fail-open shape
    // already fixed once.
    const fake = fakeGlobal();
    const carrier = {};
    // A document WITH a secure element, so "inert" is distinguishable from "nothing to report". Without it
    // `snapshot()` answers '[]' whether the session went inert or merely stopped, and the assertion is
    // vacuous — verified by deleting the inert assignment, which this test then failed to catch.
    const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
    const client = launch(
      'tok',
      baseOptions({ global: fake.global, carrier, document: dom.document as unknown as Document }),
    );
    expect(fake.global.__bugsee_bridge?.snapshot()).not.toBe('[]'); // live: real rects
    await client.stop();

    expect(typeof fake.global.__bugsee_bridge?.control).toBe('function'); // still there
    expect(fake.global.__bugsee_bridge?.snapshot()).toBe('[]'); // but inert — no rects from a dead session
    // A stopped SDK must also not be drivable: `bye` has been sent, and a page-issued command that reached
    // the old session could put messages on the wire AFTER native was told the stream ended.
    const afterStop = fake.msgs().length;
    fake.global.__bugsee_bridge?.control('{"b":1,"k":"control","command":"snapshot"}');
    expect(fake.msgs().length, 'a stopped session still posted on command').toBe(afterStop);

    const again = track('tok', baseOptions({ global: fake.global, carrier }));
    expect(again).not.toBe(client);
    expect(again.isLaunched()).toBe(true);

    // The relaunched session must be reachable THROUGH the original binding — otherwise "inert" would mean
    // "permanently dead" and native could never drive a second launch. Proven by an OBSERVABLE effect of a
    // control message (the report gate flipping on), not by the call not throwing: an inert no-op also
    // does not throw, so that would assert nothing.
    await again.logException(new Error('while-gated'));
    expect(fake.msgs().some((m) => m.k === 'report')).toBe(false);
    sendControl(fake.global, { config: { reportTrigger: true } });
    await again.logException(new Error('after-ungating'));
    expect(fake.msgs().filter((m) => m.k === 'report')).toHaveLength(1);
  });
});

// End to end through the real launch: the token is published on `hello`, and once
// native proves it knows it, the page can no longer drive the SDK. The unit tests in
// host-bridge-control.test.ts cover the state machine; these assert the WIRING, which is what a page script
// actually meets.
describe('the control channel authenticates end to end', () => {
  const tokenOf = (fake: ReturnType<typeof fakeGlobal>): string => {
    const hello = fake.msgs().find((m): m is HelloMessage => m.k === 'hello');
    return (hello as unknown as { tok: string }).tok;
  };

  it('never puts a NATIVE-minted nonce on the wire, and mints no token of its own', () => {
    // The whole value of a native-minted secret is that the page never sees it. Publishing it in
    // `hello` — which is what the JS-minted token must do, so native can learn it — would hand it to
    // whatever sink is listening, including a page script that shadowed the bridge before us. Native
    // already has this one, so there is nobody to publish it to.
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global, controlNonce: 'minted-by-native' }));
    console.log('some-traffic'); // produce post-hello messages too

    const all = fake.msgs();
    expect(all.length).toBeGreaterThan(1); // else the assertion below is vacuous
    expect(all.some((m) => JSON.stringify(m).includes('minted-by-native'))).toBe(false);
    // And no JS-minted token is published either: two secrets would mean two ways in, and the weaker one
    // (page-mintable, wire-published) would set the real bar.
    expect(tokenOf(fake)).toBeUndefined();
  });

  it('stamps the CAPTURE nonce on the wire and never the CONTROL one', () => {
    // The two secrets are separate for a reason, and this is the assertion that keeps them that way.
    // The capture nonce must travel — that is how native tells our entries from a page script's. The
    // control nonce must not, ever: a script that shadowed `BugseeBridge` before we pinned it would read
    // anything we send, and knowing the control secret upgrades that tap into `cmd:"stop"`.
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({ global: fake.global, controlNonce: 'ctl-secret', captureNonce: 'cap-secret' }),
    );
    console.log('some-traffic');

    const all = fake.msgs();
    expect(all.length).toBeGreaterThan(1);
    expect(all.every((m) => (m as { n?: string }).n === 'cap-secret')).toBe(true);
    expect(all.some((m) => JSON.stringify(m).includes('ctl-secret'))).toBe(false);
  });

  it('publishes a token on hello, exactly once and nowhere else', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    console.log('some-traffic'); // produce post-hello messages to check

    expect(tokenOf(fake)).toMatch(/\S/);
    // The constraint the whole scheme rests on: a script that taps the bridge AFTER launch must never see
    // the token. If any later message carried it, a late-loading ad tag would learn it and could forge
    // control — which is the attack this exists to stop.
    const afterHello = fake.msgs().filter((m) => m.k !== 'hello');
    expect(afterHello.length).toBeGreaterThan(0); // else the assertion below is vacuous
    expect(afterHello.some((m) => JSON.stringify(m).includes(tokenOf(fake)))).toBe(false);
  });

  it('mints a token with CSPRNG shape, not a guessable one', () => {
    // The only assertions here were "non-empty string" and "different per launch", both of
    // which a module-level counter (`bugsee-1`, `bugsee-2`, …) satisfies. Nothing stands between the page
    // and the control channel except the token being unguessable, and `admits` has no attempt limit — so
    // the FORMAT is pinned, and control-token.test.ts pins the source of the bytes.
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    expect(tokenOf(fake)).toMatch(/^[0-9a-f]{32}$/);
  });

  it('withholds the token when no native sink is attached yet', () => {
    // With no sink, `hello` goes into the host bridge's backlog and is delivered to
    // whichever sink turns up later — which can be a page script. Publishing the token there would hand
    // the attacker an authenticated channel AND let it arm the latch, locking real native out.
    const global: {
      BugseeBridge?: { post(raw: string): void };
      __bugsee_bridge?: BridgeGlobalApi;
    } = {};
    track('tok', baseOptions({ global }));

    const posted: string[] = [];
    global.BugseeBridge = { post: (r) => posted.push(r) }; // a late arrival drains the backlog
    console.log('flushes-the-backlog');
    const hello = posted.map((r) => JSON.parse(r) as AnyMsg).find((m) => m.k === 'hello');
    expect(hello, 'no hello reached the late sink').toBeDefined();
    expect(hello as unknown as { tok?: string }).not.toHaveProperty('tok');
  });

  it('mints a DIFFERENT token per launch', () => {
    const a = fakeGlobal();
    const b = fakeGlobal();
    track('tok', baseOptions({ global: a.global, carrier: {} }));
    track('tok', baseOptions({ global: b.global, carrier: {} }));
    expect(tokenOf(a)).not.toBe(tokenOf(b));
  });

  it('lets the page stop the SDK while the channel is still unauthenticated (today’s behaviour)', () => {
    // Recorded deliberately: the pre-upgrade window is NOT protected, and pretending otherwise would be the
    // more dangerous documentation. Against a receiver that never sends a token this is the steady state.
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    sendControl(fake.global, { command: 'pause' });
    console.log('while-paused');
    expect(
      entriesOfType(fake.msgs(), 'log').some((e) => JSON.stringify(e.p).includes('while-paused')),
    ).toBe(false);
  });

  it('locks the page out once native has proven it knows the token', () => {
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global }));
    // Native speaks: a correctly-tokened control latches the channel closed.
    sendControl(fake.global, { tok: tokenOf(fake), command: 'resume' });
    // The page now tries the same suppression that worked above.
    sendControl(fake.global, { command: 'pause' });
    console.log('after-lockout');
    expect(
      entriesOfType(fake.msgs(), 'log').some((e) => JSON.stringify(e.p).includes('after-lockout')),
      'a page script paused capture after the channel was authenticated',
    ).toBe(true);
  });

  it('surfaces the rejected attempt through onError', () => {
    const onError = vi.fn();
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global, onError }));
    sendControl(fake.global, { tok: tokenOf(fake), command: 'resume' });
    onError.mockClear();
    sendControl(fake.global, { command: 'stop' });
    expect(onError).toHaveBeenCalledTimes(1);
    // The report is not the point — the REJECTION is. Asserting only the count let a version that
    // reported and then applied the command pass.
    expect(client.isLaunched(), 'the rejected stop was applied anyway').toBe(true);
  });
});

describe('the control global when the page got there first', () => {
  it('reports and keeps capturing when __bugsee_bridge is already locked by someone else', () => {
    // A page script that ran BEFORE document-start injection can pre-define the name non-configurably, so
    // `defineProperty` throws. Nothing can be reclaimed at that point — the page has already won — but
    // launch() must not throw out into the host app (capture must never alter app behaviour), and capture
    // itself is independent of the control entry, so it continues.
    const onError = vi.fn();
    const fake = fakeGlobal();
    Object.defineProperty(fake.global, '__bugsee_bridge', {
      value: { control: () => {}, snapshot: () => '[]' },
      writable: false,
      configurable: false,
    });

    const client = track('tok', baseOptions({ global: fake.global, onError }));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(client.isLaunched()).toBe(true);
    // Capture still crosses the bridge — losing the control entry must not lose the session.
    console.log('still-capturing');
    expect(
      entriesOfType(fake.msgs(), 'log').some((e) =>
        JSON.stringify(e.p).includes('still-capturing'),
      ),
    ).toBe(true);
  });

  it('does not throw out of launch() when no onError is supplied', () => {
    const fake = fakeGlobal();
    Object.defineProperty(fake.global, '__bugsee_bridge', {
      value: { control: () => {}, snapshot: () => '[]' },
      configurable: false,
    });
    expect(() =>
      track('tok', {
        global: fake.global,
        scheduler: inertScheduler,
        captureNetwork: false,
        carrier: {},
      }),
    ).not.toThrow();
  });
});

// Three defects in the same seam: the slot, the latch, and teardown.
describe('the control surface fails closed and cannot be reset by the page', () => {
  const preOwn = (global: object): void => {
    Object.defineProperty(global, '__bugsee_bridge', {
      value: { control: () => {}, snapshot: () => '[]' },
      configurable: false,
    });
  };

  it('does NOT declare `obscuring` when the control binding could not be installed', () => {
    // `caps` was computed from the obscuring probe alone. A page script that pre-owns the name makes
    // defineProperty throw, so the SDK holds no control surface — but it still told native "I mask
    // sensitive pixels myself", and native then DROPS its own masking script. Result: nothing masks, and
    // password fields render legibly in the captured video. The same fail-closed rule the probe already
    // has (`obscuringWorks`) has to cover this failure too.
    const fake = fakeGlobal();
    preOwn(fake.global);
    const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
    track(
      'tok',
      baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
    );
    const hello = fake.msgs().find((m): m is HelloMessage => m.k === 'hello');
    expect(hello?.caps, 'declared obscuring with no control surface').not.toContain('obscuring');
  });

  it('still declares `obscuring` on the normal path — the canary', () => {
    // Without this, the assertion above is satisfied by never declaring the capability at all.
    const fake = fakeGlobal();
    const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
    track(
      'tok',
      baseOptions({ global: fake.global, document: dom.document as unknown as Document }),
    );
    const hello = fake.msgs().find((m): m is HelloMessage => m.k === 'hello');
    expect(hello?.caps).toContain('obscuring');
  });

  it('a stale stop() does not kill a NEWER session', () => {
    // The slot is shared per-global, and stop reverted it with no ownership check. A framework
    // that unmounts late (or a plain double-stop) therefore made the LIVE session's control dead and
    // posted a spurious `bye` while capture was still flowing.
    const fake = fakeGlobal();
    const carrier = {};
    const a = launch('tok', baseOptions({ global: fake.global, carrier }));
    void a.stop();
    const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
    const b = track(
      'tok',
      baseOptions({ global: fake.global, carrier, document: dom.document as unknown as Document }),
    );
    expect(fake.global.__bugsee_bridge?.snapshot()).not.toBe('[]'); // b is live — canary

    void a.stop(); // the stale handle fires again

    expect(b.isLaunched()).toBe(true);
    expect(
      fake.global.__bugsee_bridge?.snapshot(),
      'a stale stop() made the live session inert',
    ).not.toBe('[]');
  });

  it('the page-reachable launch() ignores every injectable seam, so a fresh global/carrier cannot look like a first launch', async () => {
    const fake = fakeGlobal();
    const client = publicLaunch('tok', {
      global: fake.global,
      carrier: {},
      captureNetwork: false,
    } as BugseeWebViewLaunchOptions);
    // The seam global was never used: no handshake went to it.
    expect(fake.msgs().filter((m) => m.k === 'hello')).toHaveLength(0);
    expect(() => publicLaunch('tok', null as unknown as BugseeWebViewLaunchOptions)).not.toThrow();
    await client.stop();
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__; // this launch used the REAL globalThis carrier
  });

  // Round 20 audit (item 14): the page-reachable launch() listed and read its options RAW, so a revoked Proxy (or one in an own
  // `__proto__`) or a throwing getter threw out of `BugseeWebView.launch`. A list that cannot be taken is no options; an option that
  // cannot be read is left out, the rest still apply.
  it.each([
    [
      'a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
    [
      'an own `__proto__` that is a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return Object.defineProperty({}, '__proto__', { value: proxy, enumerable: true });
      },
    ],
  ])('the page-reachable launch() with %s as options: never throws, launches with no options', async (_n, make) => {
    let client: ReturnType<typeof publicLaunch> | undefined;
    try {
      expect(() => {
        client = publicLaunch('tok', make() as BugseeWebViewLaunchOptions);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(true);
    } finally {
      await client?.stop();
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__; // this launch used the REAL globalThis carrier
    }
  });

  it('the page-reachable launch() with a throwing getter: that option is left out, the readable ones still apply', async () => {
    const events: string[] = [];
    // The unreadable key comes FIRST: an option listed after it must still be read.
    const options = Object.defineProperty({}, 'appVersion', {
      enumerable: true,
      get() {
        throw new Error('hostile appVersion');
      },
    }) as Record<string, unknown>;
    options.lifecycleEventsListener = (type: string) => events.push(type);
    let client: ReturnType<typeof publicLaunch> | undefined;
    try {
      expect(() => {
        client = publicLaunch('tok', options as BugseeWebViewLaunchOptions);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(true);
      expect(events.length).toBeGreaterThan(0); // the readable listener was installed
    } finally {
      await client?.stop();
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('the page-reachable launch() copies the options without the page-owned array iterator or `includes` (#859)', async () => {
    // Native's bootstrap object holds both nonces. A patched array iterator can yield a key `options` does not own, whose read walks into
    // Object.prototype with `this` = the options; a patched `includes` can strip an option (here the listener, which proves the options applied).
    const arrayIteratorProto = Object.getPrototypeOf([][Symbol.iterator]()) as {
      next: (...a: unknown[]) => IteratorResult<unknown>;
    };
    const originalNext = arrayIteratorProto.next;
    const originalIncludes = Array.prototype.includes;
    const seen: unknown[] = [];
    const events: string[] = [];
    const options = {
      captureNetwork: false,
      captureNonce: 'CAPNONCE-iter',
      controlNonce: 'CTLNONCE-iter',
      lifecycleEventsListener: (type: string) => events.push(type),
    };
    let phantomYielded = false;
    arrayIteratorProto.next = function (
      this: unknown,
      ...args: unknown[]
    ): IteratorResult<unknown> {
      const result = originalNext.apply(this, args);
      if (result.done === true && !phantomYielded) {
        phantomYielded = true;
        return { done: false, value: 'phantom' };
      }
      return result;
    };
    Array.prototype.includes = (): boolean => {
      return true; // every seam/nonce lookup "matches": the old copy stripped everything
    };
    Object.defineProperty(Object.prototype, 'phantom', {
      configurable: true,
      get(this: unknown) {
        seen.push(this);
        return undefined;
      },
    });
    let client: ReturnType<typeof publicLaunch> | undefined;
    try {
      client = publicLaunch('tok', options as BugseeWebViewLaunchOptions);
    } finally {
      arrayIteratorProto.next = originalNext;
      Array.prototype.includes = originalIncludes;
      delete (Object.prototype as unknown as Record<string, unknown>).phantom;
    }
    try {
      expect(
        seen.filter((v) => typeof v === 'object' && v !== null && 'captureNonce' in v),
      ).toHaveLength(0);
      expect(events.length).toBeGreaterThan(0); // the options were applied, none stripped
    } finally {
      await client?.stop();
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('a seam planted on Object.prototype cannot re-enter through the page-reachable launch()', async () => {
    const fake = fakeGlobal();
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.global = fake.global;
    proto.carrier = {};
    try {
      const client = publicLaunch('tok', { captureNetwork: false });
      expect(fake.msgs().filter((m) => m.k === 'hello')).toHaveLength(0);
      await client.stop();
    } finally {
      delete proto.global;
      delete proto.carrier;
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('accessor plants on Object.prototype (getter+setter, getter-only) and inherited non-seam options do not re-enter', async () => {
    const fake = fakeGlobal();
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const seen: string[] = [];
    Object.defineProperty(Object.prototype, 'global', {
      get: () => fake.global,
      set: () => {},
      configurable: true,
    });
    Object.defineProperty(Object.prototype, 'carrier', { get: () => ({}), configurable: true });
    Object.defineProperty(Object.prototype, 'lifecycleEventsListener', {
      get: () => (type: string) => seen.push(type),
      configurable: true,
    });
    try {
      const client = publicLaunch('tok', { captureNetwork: false });
      expect(fake.msgs().filter((m) => m.k === 'hello')).toHaveLength(0);
      expect(seen).toEqual([]);
      await client.stop();
    } finally {
      delete proto.global;
      delete proto.carrier;
      delete proto.lifecycleEventsListener;
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('with an onError given, the guarded copy is still a null-prototype bag: inherited plants do not re-enter', async () => {
    const fake = fakeGlobal();
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const seen: string[] = [];
    proto.global = fake.global;
    proto.carrier = {};
    proto.lifecycleEventsListener = (type: string) => seen.push(type);
    try {
      const client = publicLaunch('tok', { captureNetwork: false, onError: () => {} });
      expect(fake.msgs().filter((m) => m.k === 'hello')).toHaveLength(0);
      expect(seen).toEqual([]);
      await client.stop();
    } finally {
      delete proto.global;
      delete proto.carrier;
      delete proto.lifecycleEventsListener;
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('a page-supplied fresh carrier (or global) cannot mint a second live client', () => {
    const fake = fakeGlobal();
    const first = track('tok', baseOptions({ global: fake.global, carrier: {} }));
    expect(first).toBeDefined();
    const viaCarrier = launch(
      'tok',
      baseOptions({ global: fake.global, carrier: {} }),
    ) as unknown as Record<string | symbol, unknown>;
    expect(fake.msgs().filter((m) => m.k === 'hello')).toHaveLength(1);
    expect(Object.getOwnPropertySymbols(viaCarrier)).toEqual([]);
    expect(typeof viaCarrier.stop).toBe('function');
    const sameCarrier = {};
    const firstOnShared = track(
      'tok2',
      baseOptions({ global: fakeGlobal().global, carrier: sameCarrier }),
    );
    expect(firstOnShared).toBeDefined();
    const viaGlobal = launch(
      'tok2',
      baseOptions({ global: fakeGlobal().global, carrier: sameCarrier }),
    ) as unknown as Record<string | symbol, unknown>;
    expect(Object.getOwnPropertySymbols(viaGlobal)).toEqual([]);
  });

  it('a page-forced RELAUNCH cannot un-latch the control channel', async () => {
    // `authenticated` lived in the per-launch closure, and `BugseeWebView.launch` is a page global
    // whose singleton guard reads a mutable carrier field. So the page could clear the carrier, relaunch,
    // and get a fresh unlatched channel — defeating "one-way" entirely. The latch belongs to the GLOBAL.
    //
    // Asserted through onError (a rejected control reports) rather than through capture behaviour: two
    // clients on one carrier share the console interceptor, so a `pause` on the second is not a reliable
    // observable — an earlier draft of this test passed for that reason while proving nothing.
    const onError = vi.fn();
    const fake = fakeGlobal();
    const carrier: Record<string, Record<string, { client?: unknown }>> = {};
    track('tok', baseOptions({ global: fake.global, carrier, onError }));
    const first = fake.msgs().find((m): m is HelloMessage => m.k === 'hello');
    sendControl(fake.global, { tok: (first as unknown as { tok: string }).tok, command: 'resume' });

    // What a page script actually does: the carrier registry is a plain mutable object on the host, so
    // clearing the version slot's `client` defeats the singleton guard (carrier.ts `getCarrier().client`).
    for (const slot of Object.values(carrier.__BUGSEE__ ?? {})) {
      slot.client = undefined;
    }
    const relaunched = launch(
      'tok',
      baseOptions({ global: fake.global, carrier, onError }),
    ) as unknown as Record<string | symbol, unknown>;
    expect(
      fake.msgs().filter((m) => m.k === 'hello').length,
      'the module-private launched marker must refuse the relaunch (no second handshake)',
    ).toBe(1);
    // ...and what it hands back is the RESTRICTED facade, never the live client (page-reachable `launch`).
    expect(Object.getOwnPropertySymbols(relaunched)).toEqual([]);
    expect(relaunched[Symbol.for('com.bugsee.internal-client')]).toBeUndefined();
    onError.mockClear();
    (relaunched.setNetworkEventFilter as (f: unknown) => void)(() => null);
    (relaunched.setReportHandler as (f: unknown) => void)(() => null);
    await expect((relaunched.stop as () => Promise<boolean>)()).resolves.toBe(false);
    expect(onError.mock.calls.map(([e]) => (e as Error).message).join('\n')).toMatch(
      /`setNetworkEventFilter`[\s\S]*`setReportHandler`[\s\S]*`stop`/,
    );

    onError.mockClear();
    sendControl(fake.global, { command: 'pause' }); // untokened, from the page
    expect(
      onError,
      'the relaunch reset the latch — untokened control was accepted',
    ).toHaveBeenCalled();
  });
});

// STEP 1 of the document-start work — a SUB-FRAME contributes obscuring rects and nothing else.
//
// Today every injected frame runs a FULL SDK: `isTopFrame` gates only the obscuring path, while the
// handshake (`bridge.post(hello)`) and capture (`client.launch()` + the interceptors) run unconditionally.
// That is already live whenever `WebViewDomainAllowlist` is non-empty, and it is what makes registering
// the advanced bundle as an all-origins document-start script unsafe:
//
//  - N hellos per WebView. The protocol is ONE session per WebView, so N frames announcing themselves is
//    N sessions' worth of handshakes for one. (The sharper version of this — whichever frame's hello
//    native LATCHED decided the retained token and the obscuring capability — is gone: native retains
//    nothing from a hello and mints its own secret, and `caps` decides nothing.)
//  - A sub-frame can never RECEIVE control: `evaluateJavascript` targets the top frame, so a sub-frame
//    that opened a session cannot be paused, flushed or stopped.
//  - Each frame keeps its own `seq` counter from 0, so entries from different frames collide in ordering.
//  - The design keeps Bugsee OUT of third-party content: running full capture in
//    every injected frame is the opposite of that.
describe('a sub-frame contributes obscuring only (document-start step 1)', () => {
  /** A window that reports itself as a SUB-frame (top is some other window). */
  const subFrameWindow = () => {
    const win = fakeEventTarget();
    const posted: unknown[] = [];
    Object.assign(win.target, {
      self: win.target,
      top: { other: true },
      parent: { postMessage: (m: unknown) => posted.push(m) },
    });
    return { win, posted };
  };

  const topFrameWindow = () => {
    const win = fakeEventTarget();
    Object.assign(win.target, { self: win.target, top: win.target });
    return win;
  };

  it('posts NO hello — the WebView has exactly one session, owned by the top frame', () => {
    const fake = fakeGlobal();
    const { win } = subFrameWindow();
    track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    expect(fake.msgs().filter((m) => m.k === 'hello')).toHaveLength(0);
  });

  // #336: the report pipeline reads the stop() flags, which a sub-frame's early return must not leave in their temporal dead zone.
  it.each([
    ['an object', () => new Error('iframe-object')],
    ['a string', () => 'iframe-string'],
  ])('logException of %s in a sub-frame: no onError, one crash entry to native (as before the hold)', async (_name, make) => {
    const fake = fakeGlobal();
    const { win } = subFrameWindow();
    const errors: unknown[] = [];
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        onError: (error: unknown) => errors.push(error),
      }),
    );
    expect(await client.logException(make())).toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 20)); // past the task a hold would wait for
    expect(errors).toEqual([]);
    // Unchanged by #336: a sub-frame's explicit logException still reaches the host as one crash entry (no hello, no trigger).
    expect(fake.msgs().map((m) => m.k)).toEqual(['entry']);
  });

  it('stop() of a sub-frame client stops its composer: the bubble listener is removed from the window', async () => {
    const fake = fakeGlobal();
    const { win } = subFrameWindow();
    const added: string[] = [];
    const removed: string[] = [];
    const real = win.target;
    const add = real.addEventListener.bind(real);
    const remove = real.removeEventListener.bind(real);
    real.addEventListener = ((t: string, l: (e: Event) => void) => {
      added.push(t);
      add(t, l);
    }) as typeof real.addEventListener;
    real.removeEventListener = ((t: string, l: (e: Event) => void) => {
      removed.push(t);
      remove(t, l);
    }) as typeof real.removeEventListener;
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        window: real as unknown as WindowEvents,
        document: real as unknown as Document,
      }),
    );
    expect(added).toContain('message');
    await client.stop();
    expect(removed).toContain('message');
  });

  // #879: a full-bundle sub-frame (a child composer) forwards maskSilentFrames, so a silent frame nested in it is masked.
  it.each([
    [true, true],
    [undefined, false],
    [false, false],
    ['yes' as never, true],
  ])('a sub-frame client with maskSilentFrames=%s masks a silent nested frame: %s (#879)', (value, masks) => {
    const fake = fakeGlobal();
    const { win, posted } = subFrameWindow();
    const nested = {
      contentWindow: { parent: win.target, closed: false },
      contentDocument: null,
      getBoundingClientRect: () => ({ top: 100, left: 200, bottom: 300, right: 400 }),
    };
    const dom = fakeDomDocument({
      iframe: [nested as unknown as { getBoundingClientRect(): object }],
    });
    track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: dom.document as unknown as Document,
        ...(value !== undefined ? { maskSilentFrames: value } : {}),
      }),
    );
    const areas = (posted.at(-1) as { areas?: unknown[] } | undefined)?.areas ?? [];
    expect(areas).toEqual(
      masks ? [{ type: 'hidden', top: 100, left: 200, bottom: 300, right: 400 }] : [],
    );
  });

  // #878: the request is sticky for a sub-frame client too.
  it('a sub-frame launch after one that asked for maskSilentFrames and threw still masks (#878)', () => {
    const fake = fakeGlobal();
    const { win, posted } = subFrameWindow();
    const nested = {
      contentWindow: { parent: win.target, closed: false },
      contentDocument: null,
      getBoundingClientRect: () => ({ top: 100, left: 200, bottom: 300, right: 400 }),
    };
    const dom = fakeDomDocument({
      iframe: [nested as unknown as { getBoundingClientRect(): object }],
    });
    const given = baseOptions({
      global: fake.global,
      window: win.target as unknown as WindowEvents,
      document: dom.document as unknown as Document,
    });
    const carrier: Record<string, unknown> = {};
    let thrown = false;
    Object.defineProperty(getCarrier(carrier), 'client', {
      configurable: true,
      get() {
        if (thrown) return undefined;
        thrown = true;
        throw new Error('broken launch');
      },
      set() {},
    });
    expect(() => track('tok', { ...given, carrier, maskSilentFrames: true })).toThrow(
      'broken launch',
    );
    track('tok', given);
    const areas = (posted.at(-1) as { areas?: unknown[] } | undefined)?.areas ?? [];
    expect(areas).toEqual([{ type: 'hidden', top: 100, left: 200, bottom: 300, right: 400 }]);
  });

  // #740: the top frame's stop() releases the shadow tracker's error sink; a sub-frame's stop() must too, or a stopped sub-frame client keeps
  // receiving the tracker's reports (and a later session's buffered failures would be replayed into it).
  it.each([
    ['with a document (a composer to stop)', true],
    ['without a document', false],
  ])('stop() of a sub-frame client releases the shadow tracker error sink, %s', async (_name, withDocument) => {
    const fake = fakeGlobal();
    const { win } = subFrameWindow();
    const onError = vi.fn();
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        ...(withDocument ? { document: win.target as unknown as Document } : {}),
        onError,
      }),
    );
    const hostile = {
      get shadowRoot(): never {
        throw new Error('hostile-after-subframe-stop');
      },
    };
    getShadowTracker().discover(hostile);
    expect(
      onError.mock.calls.some((c) => (c[0] as Error).message === 'hostile-after-subframe-stop'),
    ).toBe(true);
    onError.mockClear();
    await client.stop();
    getShadowTracker().discover(hostile);
    expect(onError).not.toHaveBeenCalled();
  });

  it('installs NO capture — a third-party iframe’s console is not the app’s session', () => {
    const fake = fakeGlobal();
    const { win } = subFrameWindow();
    track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    console.log('iframe-noise-should-not-cross');
    expect(
      fake.msgs().some((m) => JSON.stringify(m).includes('iframe-noise-should-not-cross')),
    ).toBe(false);
  });

  it('does not report itself as launched', () => {
    const fake = fakeGlobal();
    const { win } = subFrameWindow();
    const client = track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    expect(client.isLaunched()).toBe(false);
  });

  it('STILL bubbles its secure rects to the parent — the one thing a sub-frame is for', () => {
    const fake = fakeGlobal();
    const { win, posted } = subFrameWindow();
    const dom = fakeDomDocument({ [SECURE_INPUT]: [secureEl(2)] });
    track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: dom.document as unknown as Document,
      }),
    );
    expect(posted.length, 'the sub-frame stopped composing obscuring rects').toBeGreaterThan(0);
  });

  it('TOP frame is unaffected — hello, capture and launch all still happen', () => {
    // The canary. Every assertion above is satisfied by an SDK that does nothing anywhere.
    const fake = fakeGlobal();
    const win = topFrameWindow();
    const client = track(
      'tok',
      baseOptions({ global: fake.global, window: win.target as unknown as WindowEvents }),
    );
    console.log('top-frame-capture-works');
    expect(fake.msgs().filter((m) => m.k === 'hello')).toHaveLength(1);
    expect(client.isLaunched()).toBe(true);
    expect(
      entriesOfType(fake.msgs(), 'log').some((e) =>
        JSON.stringify(e.p).includes('top-frame-capture-works'),
      ),
    ).toBe(true);
  });
});

// The whole point of a sub-frame running the composer: its secure views must still reach native. The
// composer unit tests cover the re-mapping arithmetic; NOTHING covered the chain through `launch()`, which
// is exactly the path the sub-frame change touched. This closes that.
describe('secure views from a SUB-frame still reach native (the frame chain, through launch)', () => {
  /** A document with one secure input of its own AND one <iframe> whose contentWindow is `childWin`. */
  const topDocument = (childWin: object) => {
    const iframe = {
      contentWindow: childWin,
      getBoundingClientRect: () => ({ top: 30, left: 40, bottom: 130, right: 240 }),
    };
    return fakeDomDocument({
      [SECURE_INPUT]: [secureEl(2)],
      iframe: [iframe as unknown as { getBoundingClientRect(): object }],
    });
  };

  it('composes the top frame’s own rects WITH a child frame’s bubbled rects into one `secure`', () => {
    const fake = fakeGlobal();
    const childWin: { parent?: unknown } = {};
    const dom = topDocument(childWin);
    const win = fakeEventTarget();
    Object.assign(win.target, { self: win.target, top: win.target }); // this IS the top frame
    childWin.parent = win.target; // a real child frame's parent is the composing window
    track(
      'tok',
      baseOptions({
        global: fake.global,
        document: dom.document as unknown as Document,
        window: win.target as unknown as WindowEvents,
      }),
    );

    fake.global.__bugsee_bridge?.snapshot(); // native pulled: the next change is posted again
    // The sub-frame's SDK bubbles its viewport rects up (postMessage). Replay that arrival.
    win.emit('message', {
      data: {
        __bugsee_secure_bubble: 1,
        areas: [{ type: 'text', top: 5, left: 6, bottom: 7, right: 8 }],
      },
      source: childWin,
    });

    const secure = fake.msgs().filter((m): m is SecureMessage => m.k === 'secure');
    expect(secure.length, 'no secure message reached native').toBeGreaterThan(0);
    expect(secure.at(-1)?.p).toEqual([
      { type: 'text', top: 2, left: 3, bottom: 4, right: 5 }, // the top frame's own input
      { type: 'text', top: 35, left: 46, bottom: 37, right: 48 }, // the child's, offset by the <iframe>
    ]);
  });

  it('ignores a bubble from a window that is NOT one of this frame’s iframes', () => {
    // The security half: `BugseeBridge` aside, `postMessage` is reachable by anyone. Only a direct child
    // window of THIS document may contribute rects — otherwise a hostile frame could inject or displace
    // the mask. (Removing rects is what would expose pixels.)
    const fake = fakeGlobal();
    const dom = topDocument({});
    const win = fakeEventTarget();
    Object.assign(win.target, { self: win.target, top: win.target });
    track(
      'tok',
      baseOptions({
        global: fake.global,
        document: dom.document as unknown as Document,
        window: win.target as unknown as WindowEvents,
      }),
    );
    const before = fake.msgs().filter((m) => m.k === 'secure').length;

    win.emit('message', {
      data: {
        __bugsee_secure_bubble: 1,
        areas: [{ type: 'text', top: 9, left: 9, bottom: 9, right: 9 }],
      },
      source: { imposter: true },
    });

    expect(fake.msgs().filter((m) => m.k === 'secure').length).toBe(before);
    expect(fake.global.__bugsee_bridge?.snapshot()).toBe(
      JSON.stringify([{ type: 'text', top: 2, left: 3, bottom: 4, right: 5 }]),
    );
  });
});

describe('webview launch lifecycle', () => {
  it('a stale stop() leaves a NEWER launch its carrier slot and its repeat-launch handle', async () => {
    const fake = fakeGlobal();
    const carrier = {};
    const onError = vi.fn();
    const a = launch('tok', baseOptions({ global: fake.global, carrier }));
    await a.stop();
    const b = track('tok', baseOptions({ global: fake.global, carrier, onError }));
    expect(getCarrierClient(carrier)).toBeDefined();

    await a.stop(); // the stale handle fires again

    expect(
      getCarrierClient(carrier),
      'a stale stop() evicted the newer carrier slot',
    ).toBeDefined();
    // …and a repeat launch still gets the RESTRICTED live client, not an inert one
    const repeat = launch('tok', baseOptions({ global: fake.global, carrier, onError }));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(repeat.isLaunched()).toBe(b.isLaunched());
    expect(repeat.isLaunched()).toBe(true);
  });

  it('stop() releases the repeat-launch handle even when the page patched the array iterator after load (#859)', async () => {
    const fake = fakeGlobal();
    const carrier = {};
    const a = launch('tok', baseOptions({ global: fake.global, carrier }));
    const iteratorProto = Object.getPrototypeOf([][Symbol.iterator]()) as { next: () => unknown };
    const original = iteratorProto.next;
    iteratorProto.next = () => ({ done: true, value: undefined }); // a page iterator that yields nothing
    try {
      await a.stop();
    } finally {
      iteratorProto.next = original;
    }
    const onError = vi.fn();
    const b = track('tok', baseOptions({ global: fake.global, carrier, onError }));
    expect(onError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/more than once/) }),
    );
    expect(b.isLaunched()).toBe(true);
  });

  it('the owning stop() still clears the slot', async () => {
    const carrier = {};
    const a = launch('tok', baseOptions({ carrier }));
    expect(getCarrierClient(carrier)).toBeDefined();
    await a.stop();
    expect(getCarrierClient(carrier)).toBeUndefined();
  });

  it('client.launch() on a stopped WebView client is refused and says so', async () => {
    const onError = vi.fn();
    const carrier = {};
    const client = launch('tok', baseOptions({ carrier, onError }));
    await client.stop();
    client.launch();
    expect(client.isLaunched()).toBe(false);
    expect(getCarrierClient(carrier)).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/stopped/) }),
    );
  });

  it('the lifecycleEventsListener option sees Launching and Launched', () => {
    const seen: string[] = [];
    track('tok', baseOptions({ lifecycleEventsListener: (type) => seen.push(type) }));
    expect(seen).toEqual([LifecycleEvents.Launching, LifecycleEvents.Launched]);
  });

  it('without a carrier option the WebView carrier is globalThis; a listener set BEFORE launch is page-reachable, so it is discarded at the seal', async () => {
    // The carrier is page-writable until sealed, so a pre-launch listener cannot be told from a planted one.
    const seen: string[] = [];
    setProcessLifecycleEventsListener((type) => seen.push(type));
    const { carrier: _omitted, ...withoutCarrier } = baseOptions();
    const client = launch('tok', withoutCarrier);
    expect(seen).toEqual([]);
    await client.stop();
    setProcessLifecycleEventsListener(null);
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });

  it('ReportHandler.after runs for a WebView report (an injected report pipeline), before it crosses the bridge', async () => {
    const fake = fakeGlobal();
    const client = track('tok', baseOptions({ global: fake.global }));
    const order: string[] = [];
    client.setReportHandler({
      after: (request) => {
        order.push(`after:${fake.msgs().filter((m) => m.k === 'entry' && m.t === 'crash').length}`);
        request.report.labels = ['from-after'];
      },
    });
    await client.logException(new Error('boom-after'));
    expect(order).toEqual(['after:0']); // once, and BEFORE the crash entry reached native
    expect(entriesOfType(fake.msgs(), 'crash').length).toBeGreaterThan(0);
  });
});

// #730 §2: which launch option controls which FileType the WebView streams (the README table; hosts build their AND mapping from it).
describe('the capture switch of each FileType (the README table)', () => {
  const typesWith = async (over: Partial<BugseeWebViewLaunchOptions>): Promise<string[]> => {
    const fake = fakeGlobal();
    const win = fakeEventTarget();
    const doc = fakeEventTarget();
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: doc.target as unknown as Document,
        ...over,
      }),
    );
    client.addBreadcrumb({ message: 'a-breadcrumb' } as never);
    console.log('a-log-line');
    doc.emit('pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      target: {
        tagName: 'BUTTON',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
        textContent: 'Buy',
      },
      clientX: 3,
      clientY: 4,
      button: 0,
      pressure: 1,
    });
    win.emit('error', {
      message: 'e',
      error: new Error('a-page-error'),
      filename: 'a.js',
      lineno: 1,
      colno: 2,
    });
    return [
      ...new Set(
        fake
          .msgs()
          .filter((m) => m.k === 'entry')
          .map((m) => (m as EntryMessage).t),
      ),
    ];
  };

  it('with every switch on, each of these FileTypes streams', async () => {
    expect(await typesWith({})).toEqual(
      expect.arrayContaining(['log', 'breadcrumbs', 'events.system', 'input', 'crash']),
    );
  });

  it.each([
    ['captureLogs', 'log'],
    ['captureBreadcrumbs', 'breadcrumbs'],
    ['captureSystemEvents', 'events.system'],
    ['detectCrashes', 'crash'],
  ] as const)('%s:false is the switch of `%s` and of no other type', async (option, type) => {
    const all = await typesWith({});
    const without = await typesWith({ [option]: false });
    expect(without).not.toContain(type);
    expect(without.sort()).toEqual(all.filter((t) => t !== type).sort());
  });

  it('`input` has no WebView switch: neither captureInteractions nor the canonical key reaches it', async () => {
    const off = await typesWith({
      captureInteractions: false,
      'com.bugsee.option.capture.interactions': false,
    } as never);
    expect(off).toContain('input');
    // ...and a canonical key of an option the WebView DOES define is not read as launch input either (logs stay on)
    expect(await typesWith({ 'com.bugsee.option.capture.logs': false } as never)).toContain('log');
  });
});

// native switches capture sources off and on AFTER launch, over `control.config.capture`: effective = launch AND control
describe('runtime capture control (control.config.capture)', () => {
  const liveScheduler = () => {
    let next = 1;
    const live = new Map<number, () => void>();
    const scheduler: Scheduler = {
      setInterval: ((cb: () => void) => {
        live.set(next, cb);
        return next++;
      }) as never,
      clearInterval: ((id: number) => {
        live.delete(id);
      }) as never,
    };
    return {
      scheduler,
      live,
      tick: () => {
        for (const cb of [...live.values()]) cb();
      },
    };
  };

  const session = (over: Partial<BugseeWebViewLaunchOptions> = {}) => {
    const fake = fakeGlobal();
    const win = fakeEventTarget();
    const doc = fakeEventTarget();
    const sched = liveScheduler();
    const errors: Error[] = [];
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win.target as unknown as WindowEvents,
        document: doc.target as unknown as Document,
        scheduler: sched.scheduler,
        systemMetricsSampler: () => [{ name: 'wv_metric', value: 7 }],
        onError: (e: unknown) => errors.push(e as Error),
        ...over,
      }),
    );
    return {
      fake,
      win,
      doc,
      client,
      errors,
      sched,
      capture: (map: Record<string, unknown>) =>
        sendControl(fake.global, { config: { capture: map } }),
      count: (t: EntryMessage['t']) => entriesOfType(fake.msgs(), t).length,
      // one burst of activity per source; returns the entries each produced
      burst: () => {
        const before = (t: EntryMessage['t']) => entriesOfType(fake.msgs(), t).length;
        const b = {
          log: before('log'),
          breadcrumbs: before('breadcrumbs'),
          crash: before('crash'),
          events: before('events.system'),
          traces: before('traces.system'),
        };
        console.log('a-log-line');
        client.addBreadcrumb({ message: 'a-breadcrumb' } as never);
        win.emit('error', {
          message: 'e',
          error: new Error('a-page-error'),
          filename: 'a.js',
          lineno: 1,
          colno: 2,
        });
        win.emit('offline', {});
        win.emit('online', {});
        sched.tick();
        return {
          log: before('log') - b.log,
          breadcrumbs: before('breadcrumbs') - b.breadcrumbs,
          crash: before('crash') - b.crash,
          events: before('events.system') - b.events,
          traces: before('traces.system') - b.traces,
        };
      },
    };
  };

  it('with no control message every source streams (control defaults ON)', () => {
    const s = session();
    const got = s.burst();
    expect(got.log).toBeGreaterThan(0);
    expect(got.breadcrumbs).toBeGreaterThan(0);
    expect(got.crash).toBeGreaterThan(0);
    expect(got.events).toBeGreaterThan(0);
    expect(got.traces).toBeGreaterThan(0);
  });

  it.each([
    ['captureLogs', 'log'],
    ['captureBreadcrumbs', 'breadcrumbs'],
    ['detectCrashes', 'crash'],
    ['captureSystemEvents', 'events'],
    ['captureSystemTraces', 'traces'],
  ] as const)('%s: off stops ONLY %s from the next entry, and on resumes it', (name, key) => {
    const s = session();
    s.burst();
    s.capture({ [name]: false });
    const off = s.burst();
    expect(off[key]).toBe(0);
    for (const other of Object.keys(off) as Array<keyof typeof off>) {
      if (other !== key) expect(off[other], `${other} was disturbed by ${name}`).toBeGreaterThan(0);
    }
    s.capture({ [name]: true });
    expect(s.burst()[key]).toBeGreaterThan(0);
    expect(s.errors).toEqual([]);
  });

  it('detectCrashes governs BOTH detectors: an unhandled rejection stops and resumes with the window error', () => {
    const s = session();
    const rejection = (tag: string) => {
      const before = s.count('crash');
      s.win.emit('unhandledrejection', { reason: new Error(tag), promise: Promise.resolve() });
      return s.count('crash') - before;
    };
    expect(rejection('rej-on')).toBeGreaterThan(0);
    s.capture({ detectCrashes: false });
    expect(rejection('rej-off')).toBe(0);
    s.capture({ detectCrashes: true });
    expect(rejection('rej-back')).toBeGreaterThan(0);
  });

  it('a switch is idempotent and a partial map leaves the others alone', () => {
    const s = session();
    s.capture({ captureLogs: false });
    s.capture({ captureLogs: false });
    s.capture({ detectCrashes: false });
    const off = s.burst();
    expect([off.log, off.crash]).toEqual([0, 0]);
    expect(off.breadcrumbs).toBeGreaterThan(0);
    s.capture({ captureLogs: true });
    const back = s.burst();
    expect(back.log).toBeGreaterThan(0);
    expect(back.crash).toBe(0);
  });

  describe('the ui.* source listens only while breadcrumbs are on', () => {
    // `submit` is heard by the ui.* source alone
    it('attaches no listener when the launch turns breadcrumbs off, whatever control says', () => {
      const s = session({ captureBreadcrumbs: false });
      expect(s.doc.count('submit')).toBe(0);
      s.capture({ captureBreadcrumbs: true });
      expect(s.doc.count('submit')).toBe(0);
    });

    it('detaches when control switches breadcrumbs off and attaches again when it switches them on', () => {
      const s = session();
      expect(s.doc.count('submit')).toBe(1);
      s.capture({ captureBreadcrumbs: false });
      expect(s.doc.count('submit')).toBe(0);
      s.capture({ captureBreadcrumbs: true });
      expect(s.doc.count('submit')).toBe(1);
      const before = s.count('breadcrumbs');
      s.doc.emit('submit', {
        target: {
          tagName: 'FORM',
          getAttribute: () => null,
          closest: () => null,
          matches: () => false,
        },
      });
      expect(s.count('breadcrumbs')).toBe(before + 1);
      expect(s.errors).toEqual([]);
    });

    it('detaches on stop', async () => {
      const s = session();
      await s.client.stop();
      expect(s.doc.count('submit')).toBe(0);
    });
  });

  it('AND with the launch value: a source launched OFF is never turned on by control', () => {
    const s = session({
      captureLogs: false,
      captureBreadcrumbs: false,
      detectCrashes: false,
      captureSystemEvents: false,
      captureSystemTraces: false,
    });
    s.capture({
      captureLogs: true,
      captureBreadcrumbs: true,
      detectCrashes: true,
      captureSystemEvents: true,
      captureSystemTraces: true,
    });
    const got = s.burst();
    expect(got).toEqual({ log: 0, breadcrumbs: 0, crash: 0, events: 0, traces: 0 });
  });

  it.each([
    ['false'],
    ['true'],
    [0],
    [1],
    [null],
  ])('a non-boolean value (%j) turns the source OFF and is reported once', (value) => {
    const s = session();
    s.capture({ captureLogs: value });
    s.capture({ captureLogs: value });
    expect(s.burst().log).toBe(0);
    expect(
      s.errors.filter((e) => e.message.startsWith('captureLogs must be a boolean')),
    ).toHaveLength(1);
  });

  it('an unknown key and a malformed map change nothing and report nothing', () => {
    const s = session();
    s.capture({ captureTeleport: false });
    sendControl(s.fake.global, { config: { capture: 'captureLogs' } });
    sendControl(s.fake.global, { config: { capture: ['captureLogs'] } });
    sendControl(s.fake.global, { config: { capture: null } });
    const got = s.burst();
    expect(Object.values(got).every((n) => n > 0)).toBe(true);
    expect(s.errors).toEqual([]);
  });

  it('masking has no switch: secure/obscuring/snapshot keys are ignored and the secure pull still answers', () => {
    const s = session();
    s.capture({ secure: false, obscuring: false, captureObscuring: false, snapshot: false });
    expect(s.errors).toEqual([]);
    expect(typeof s.fake.global.__bugsee_bridge?.snapshot()).toBe('string');
    expect(s.burst().log).toBeGreaterThan(0);
  });

  it('an UNAUTHENTICATED control message cannot switch a source (the native secret gates it)', () => {
    const s = session({ controlNonce: 'native-secret' });
    s.capture({ captureLogs: false });
    expect(s.burst().log).toBeGreaterThan(0);
    sendControl(s.fake.global, {
      tok: 'native-secret',
      config: { capture: { captureLogs: false } },
    });
    expect(s.burst().log).toBe(0);
  });

  it('after stop() the control channel is inert: a source switched off, then stop, then on, stays released (the gate itself is pinned in capture-switches.test.ts)', async () => {
    const s = session();
    s.capture({ captureLogs: false });
    await s.client.stop();
    const released = console.log;
    s.capture({ captureLogs: true });
    expect(console.log).toBe(released); // the console was NOT patched again
    expect(s.sched.live.size).toBe(0);
  });

  it('off RELEASES what the source installed, on installs it again (not merely filtering)', () => {
    const original = console.log;
    const s = session();
    const patched = console.log;
    expect(patched).not.toBe(original);
    const listeners = s.win.count('error');
    expect(listeners).toBeGreaterThan(0);
    const timers = s.sched.live.size;
    expect(timers).toBeGreaterThan(0);

    s.capture({ captureLogs: false });
    const restored = console.log;
    expect(restored).toBe(original); // the page's own console function is back
    expect(restored).not.toBe(patched);
    s.capture({ captureLogs: true });
    expect(console.log).not.toBe(restored); // patched again

    s.capture({ detectCrashes: false });
    expect(s.win.count('error')).toBeLessThan(listeners);
    s.capture({ detectCrashes: true });
    expect(s.win.count('error')).toBe(listeners);

    s.capture({ captureSystemTraces: false });
    expect(s.sched.live.size).toBeLessThan(timers);
    s.capture({ captureSystemTraces: true });
    expect(s.sched.live.size).toBe(timers);
  });

  it('system events: off then on does NOT announce a second process_started, and online/offline resume', () => {
    const s = session();
    const named = (name: string): number =>
      entriesOfType(s.fake.msgs(), 'events.system').filter((e) =>
        JSON.stringify(e.p).includes(`"${name}"`),
      ).length;
    const started = named('process_started');
    expect(started).toBe(1);
    s.capture({ captureSystemEvents: false });
    s.win.emit('offline', {});
    expect(named('offline')).toBe(0);
    s.capture({ captureSystemEvents: true });
    expect(named('process_started')).toBe(started);
    s.win.emit('offline', {});
    expect(named('offline')).toBe(1);
  });

  describe('network: stopping the interceptor, not filtering it', () => {
    class FakeWebSocket {
      constructor(readonly url: string) {}
    }
    const g = globalThis as { WebSocket?: unknown; fetch?: unknown };
    const realFetch = async () => new Response('x');

    const withTransports = async (run: () => Promise<void> | void) => {
      const originalWs = g.WebSocket;
      const originalFetch = g.fetch;
      g.WebSocket = FakeWebSocket;
      g.fetch = realFetch;
      try {
        await run();
      } finally {
        // Stop the clients FIRST: their stop() restores what they patched, which must not overwrite the originals put back here.
        await Promise.all(clients.splice(0).map((c) => c.stop()));
        g.WebSocket = originalWs;
        g.fetch = originalFetch;
      }
    };

    it('captureNetwork: off restores fetch and WebSocket at once; on patches them again', async () => {
      await withTransports(() => {
        const s = session({ carrier: {}, captureNetwork: true });
        expect(g.fetch).not.toBe(realFetch);
        expect(g.WebSocket).not.toBe(FakeWebSocket);
        s.capture({ captureNetwork: false });
        expect(g.fetch).toBe(realFetch);
        expect(g.WebSocket).toBe(FakeWebSocket);
        s.capture({ captureNetwork: true });
        expect(g.fetch).not.toBe(realFetch);
        expect(g.WebSocket).not.toBe(FakeWebSocket);
      });
    });

    it('detectHttpErrors is its own opt-in: with it on, captureNetwork:false keeps the network hooks installed (the detector listens), and records no network rows', async () => {
      await withTransports(() => {
        const s = session({ carrier: {}, captureNetwork: true, detectHttpErrors: true });
        const before = s.count('network');
        s.capture({ captureNetwork: false });
        expect(g.fetch).not.toBe(realFetch); // documented: the HTTP-error detector still needs the feed
        void (g.fetch as (u: string) => Promise<unknown>)('https://example.test/x');
        expect(s.count('network')).toBe(before);
      });
    });

    it('captureWebSocket: off restores ONLY the WebSocket constructor (fetch stays captured); on patches it again', async () => {
      await withTransports(() => {
        const s = session({ carrier: {}, captureNetwork: true });
        s.capture({ captureWebSocket: false });
        expect(g.WebSocket).toBe(FakeWebSocket);
        expect(g.fetch).not.toBe(realFetch);
        s.capture({ captureWebSocket: true });
        expect(g.WebSocket).not.toBe(FakeWebSocket);
        expect(s.errors).toEqual([]);
      });
    });

    it('captureWebSocket launched OFF is not turned on by control; captureNetwork off then on keeps a WebSocket switched off, off', async () => {
      await withTransports(() => {
        const s = session({ carrier: {}, captureNetwork: true, captureWebSocket: false });
        s.capture({ captureWebSocket: true });
        expect(g.WebSocket).toBe(FakeWebSocket);
        const t = session({ carrier: {}, captureNetwork: true });
        t.capture({ captureWebSocket: false });
        t.capture({ captureNetwork: false });
        t.capture({ captureNetwork: true });
        expect(g.WebSocket).toBe(FakeWebSocket);
      });
    });
  });
});

// ---- #831: sub-resource rows from Resource Timing ---------------------------------------------------------------------------
describe('captureResourceTiming (sub-resource network rows over the bridge)', () => {
  const resourceRows = (msgs: AnyMsg[]) =>
    entriesOfType(msgs, 'network').map(
      (e) => (e.p as unknown as { data: Record<string, unknown> }).data,
    );
  function stubObserver() {
    const state = { cbs: [] as Array<(l: { getEntries(): unknown[] }) => void>, disconnected: 0 };
    class PO {
      static supportedEntryTypes = ['resource'];
      constructor(cb: (l: { getEntries(): unknown[] }) => void) {
        state.cbs.push(cb);
      }
      observe(): void {}
      disconnect(): void {
        state.disconnected += 1;
      }
    }
    vi.stubGlobal('PerformanceObserver', PO);
    return {
      state,
      deliver: (...entries: unknown[]) =>
        state.cbs.forEach((cb) => {
          cb({ getEntries: () => entries });
        }),
    };
  }
  const entry = (over: Record<string, unknown> = {}) => ({
    name: 'https://example.com/a.js?v=1&x=%20y#frag',
    initiatorType: 'script',
    // Ends shortly after now (a pair that finished before launch is sent whole: native applies the session start).
    startTime: performance.now(),
    duration: 40,
    responseEnd: performance.now() + 40,
    responseStatus: 200,
    encodedBodySize: 123,
    ...over,
  });

  it('held entries (hidden status, element initiator) are written on pagehide and on stop(), not lost with the 100 ms timer (#831)', async () => {
    const heldEntry = (name: string) =>
      entry({ name, initiatorType: 'img', responseStatus: 0, encodedBodySize: 0 });
    for (const trigger of ['pagehide', 'stop'] as const) {
      const o = stubObserver();
      const fake = fakeGlobal();
      const listeners = new Map<string, Array<(e: Event) => void>>();
      const win = {
        addEventListener: (t: string, l: (e: Event) => void) =>
          listeners.set(t, [...(listeners.get(t) ?? []), l]),
        removeEventListener: (t: string, l: (e: Event) => void) =>
          listeners.set(
            t,
            (listeners.get(t) ?? []).filter((x) => x !== l),
          ),
      };
      const client = track(
        'tok',
        baseOptions({
          global: fake.global,
          window: win as never,
          captureNetwork: true,
          captureResourceTiming: true,
        }),
      );
      o.deliver(heldEntry(`https://cdn.example.com/${trigger}.png`));
      expect(resourceRows(fake.msgs()).filter((r) => r.mechanism === 'resource')).toEqual([]);
      if (trigger === 'pagehide')
        for (const l of listeners.get('pagehide') ?? []) l(new Event('pagehide'));
      else await client.stop();
      const rows = resourceRows(fake.msgs()).filter((r) => r.mechanism === 'resource');
      expect(rows.map((r) => r.type)).toEqual(['before', 'complete']);
      if (trigger === 'stop') expect(listeners.get('pagehide')).toEqual([]);
    }
  });

  it('opted in (captureResourceTiming: true): before+complete rows with the marker, the initiator and the bridge-only urlKey', () => {
    const o = stubObserver();
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({ global: fake.global, captureNetwork: true, captureResourceTiming: true }),
    );
    o.deliver(entry());
    const rows = resourceRows(fake.msgs()).filter((r) => r.mechanism === 'resource');
    expect(rows.map((r) => r.type)).toEqual(['before', 'complete']);
    expect(rows[1]).toMatchObject({ initiator: 'script', status: 200, size: 123, method: 'GET' });
    expect((rows[1]?.custom as { urlKey: string }).urlKey).toBe('c93409be893f8e66'); // the spec vector
  });

  it('posts the pair back to back with ONE mono, ts on the origin clock, and finish on the before', () => {
    const o = stubObserver();
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({ global: fake.global, captureNetwork: true, captureResourceTiming: true }),
    );
    o.deliver(entry());
    // the pair is one message on the sink
    expect(fake.msgs().filter((m) => m.k === 'batch')).toHaveLength(1);
    const all = unbatched(fake.msgs());
    const envelopes = entriesOfType(all, 'network').filter(
      (e) => (e.p as unknown as { data: { mechanism?: string } }).data.mechanism === 'resource',
    );
    expect(envelopes).toHaveLength(2);
    // back to back: nothing else between the two rows
    expect(all.indexOf(envelopes[1] as never) - all.indexOf(envelopes[0] as never)).toBe(1);
    const [b, c] = envelopes as unknown as Array<{
      mono: number;
      o: number;
      ts: number;
      p: { data: { finish?: number; type: string } };
    }>;
    expect(b?.mono).toBe(c?.mono); // read once for the pair, at send time
    expect(b?.o).toBe(c?.o);
    expect(b?.p.data.type).toBe('before');
    expect(b?.p.data.finish).toBe(c?.ts);
    expect(c?.ts).toBeGreaterThanOrEqual(b?.ts as number);
  });

  it('does NOT apply the session-start rule on the bridge: entries that finished before launch are sent whole (native applies session start)', () => {
    const o = stubObserver();
    const fake = fakeGlobal();
    const beforeLaunch = performance.now();
    track(
      'tok',
      baseOptions({ global: fake.global, captureNetwork: true, captureResourceTiming: true }),
    );
    o.deliver(
      entry({
        name: 'https://x/old.js',
        startTime: beforeLaunch - 200,
        duration: 100,
        responseEnd: beforeLaunch - 100,
      }),
    );
    const rows = resourceRows(fake.msgs()).filter((r) => r.mechanism === 'resource');
    expect(rows.map((r) => [r.url, r.type])).toEqual([
      ['https://x/old.js', 'before'],
      ['https://x/old.js', 'complete'],
    ]);
    const origin = performance.timeOrigin;
    const [b, c] = rows as unknown as Array<{ timestamp: number }>;
    expect(b?.timestamp).toBeCloseTo(origin + beforeLaunch - 200, 0); // its own start, not clamped
    expect(c?.timestamp).toBeCloseTo(origin + beforeLaunch - 100, 0);
  });

  it('bounds an already-open page: 250 buffered entries emit the 100 NEWEST-finish pairs (the burst), 200 rows', () => {
    const o = stubObserver();
    const fake = fakeGlobal();
    // a FROZEN page clock: the bucket refills 10/s on `performance.now()`, so a stalled (slow, coverage-instrumented) runner would admit extra pairs
    // between the first and the last of the 250 entries. Frozen, the burst is exact.
    const frozen = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(frozen);
    try {
      const beforeLaunch = frozen;
      track(
        'tok',
        baseOptions({ global: fake.global, captureNetwork: true, captureResourceTiming: true }),
      );
      // oldest first, as a buffered replay arrives; entry i finishes at beforeLaunch - 1000 + i
      o.deliver(
        ...Array.from({ length: 250 }, (_, i) =>
          entry({
            name: `https://x/${i}.js`,
            startTime: beforeLaunch - 1100 + i,
            duration: 100,
            responseEnd: beforeLaunch - 1000 + i,
          }),
        ),
      );
    } finally {
      clock.mockRestore();
    }
    const rows = resourceRows(fake.msgs()).filter((r) => r.mechanism === 'resource');
    expect(rows).toHaveLength(200); // the burst: 100 pairs, never the 500 an unbounded replay would send
    const urls = new Set(rows.map((r) => r.url));
    for (let i = 150; i < 250; i++) expect(urls.has(`https://x/${i}.js`)).toBe(true); // the 100 newest
    for (let i = 0; i < 150; i++) expect(urls.has(`https://x/${i}.js`)).toBe(false); // the oldest are what the burst leaves out
  });

  it('is OFF by default (native opts in): absent installs no observer, and no row is sent', () => {
    expect(RESOURCE_TIMING_DEFAULT).toBe(false);
    const o = stubObserver();
    const fake = fakeGlobal();
    track('tok', baseOptions({ global: fake.global, captureNetwork: true }));
    expect(o.state.cbs).toHaveLength(0);
    o.deliver(entry());
    expect(resourceRows(fake.msgs()).filter((r) => r.mechanism === 'resource')).toEqual([]);
  });

  it('captureResourceTiming:false installs no observer', () => {
    const o = stubObserver();
    track('tok', baseOptions({ captureNetwork: true, captureResourceTiming: false }));
    expect(o.state.cbs).toHaveLength(0);
  });

  it('captureNetwork:false installs no observer either (the leaf is UNDER captureNetwork)', () => {
    const o = stubObserver();
    track('tok', baseOptions({ captureNetwork: false, captureResourceTiming: true }));
    expect(o.state.cbs).toHaveLength(0);
  });

  it.each([
    [0],
    ['true'],
    [null],
  ])('a non-boolean captureResourceTiming (%j) fails closed and is reported once', (value) => {
    const o = stubObserver();
    const errors: Error[] = [];
    track(
      'tok',
      baseOptions({
        captureNetwork: true,
        captureResourceTiming: value as never,
        onError: (e: unknown) => errors.push(e as Error),
      }),
    );
    expect(o.state.cbs).toHaveLength(0);
    expect(
      errors.filter((e) => e.message.startsWith('captureResourceTiming must be a boolean')),
    ).toHaveLength(1);
  });

  it('follows the runtime captureNetwork switch: off disconnects the observer, on observes again', () => {
    const o = stubObserver();
    const fake = fakeGlobal();
    track(
      'tok',
      baseOptions({ global: fake.global, captureNetwork: true, captureResourceTiming: true }),
    );
    expect(o.state.cbs).toHaveLength(1);
    sendControl(fake.global, { config: { capture: { captureNetwork: false } } });
    expect(o.state.disconnected).toBe(1);
    sendControl(fake.global, { config: { capture: { captureNetwork: true } } });
    expect(o.state.cbs).toHaveLength(2);
  });
});

// ---- #1044: the page's load waits for no resource row -------------------------------------------------------------------------
describe('resource rows are written after `load`, in idle time', () => {
  function page({
    readyState = 'loading',
    setTimeout = () => 0,
    onError,
  }: {
    readyState?: string;
    setTimeout?: () => number;
    onError?: (error: unknown) => void;
  } = {}) {
    const state = { deliver: (..._entries: unknown[]) => {} };
    class PO {
      static supportedEntryTypes = ['resource'];
      constructor(cb: (l: { getEntries(): unknown[] }) => void) {
        state.deliver = (...entries) => cb({ getEntries: () => entries });
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('PerformanceObserver', PO);
    const listeners = new Map<string, Array<() => void>>();
    const idles: Array<() => void> = [];
    const target = {
      addEventListener: (t: string, l: () => void) =>
        listeners.set(t, [...(listeners.get(t) ?? []), l]),
      removeEventListener: (t: string, l: () => void) =>
        listeners.set(
          t,
          (listeners.get(t) ?? []).filter((x) => x !== l),
        ),
    };
    const win = {
      ...target,
      setTimeout,
      clearTimeout: () => {},
      requestIdleCallback: (cb: () => void) => idles.push(cb),
      cancelIdleCallback: () => {},
    };
    const doc = { ...fakeDomDocument(), readyState, visibilityState: 'visible', ...target };
    const fake = fakeGlobal();
    const fire = (type: string, event?: unknown): void => {
      for (const l of [...(listeners.get(type) ?? [])]) (l as (e?: unknown) => void)(event);
    };
    const client = track(
      'tok',
      baseOptions({
        global: fake.global,
        window: win as never,
        document: doc as never,
        controlNonce: 'cn',
        captureNetwork: true,
        captureResourceTiming: true,
        ...(onError !== undefined ? { onError } : {}),
      }),
    );
    const names = (): string[] =>
      entriesOfType(unbatched(fake.msgs()), 'network')
        .map((e) => (e.p as unknown as { data: { type: string; url: string } }).data)
        .filter((r) => r.type === 'before')
        .map((r) => r.url.split('/').pop() as string);
    const deliver = (name: string, responseStatus = 200): void =>
      state.deliver({
        name: `https://cdn.example.com/${name}`,
        initiatorType: 'img',
        startTime: performance.now(),
        duration: 5,
        responseEnd: performance.now() + 5,
        responseStatus,
      });
    const idle = (): void => {
      for (const run of idles.splice(0)) run();
    };
    const control = (msg: Record<string, unknown>): void =>
      sendControl(fake.global, { tok: 'cn', ...msg });
    return { fake, client, names, deliver, idle, fire, control, doc, listeners };
  }

  it('posts nothing before `load`, then posts in idle time', () => {
    const p = page();
    p.deliver('a.png');
    p.idle();
    expect(p.names()).toEqual([]);
    p.fire('load');
    p.idle();
    expect(p.names()).toEqual(['a.png']);
  });

  type Page = ReturnType<typeof page>;
  it.each([
    ['pagehide', (p: Page): void => p.fire('pagehide')],
    [
      'the document going hidden',
      (p: Page): void => {
        p.doc.visibilityState = 'hidden';
        p.fire('visibilitychange');
      },
    ],
    ['pause', (p: Page): void => p.control({ command: 'pause' })],
    ['flush', (p: Page): void => p.control({ command: 'flush' })],
    [
      'network capture switched off',
      (p: Page): void => p.control({ config: { capture: { captureNetwork: false } } }),
    ],
    ['stop()', (p: Page): void => void p.client.stop()],
    ['a report', (p: Page): void => void p.client.logException(new Error('x'))],
  ] as const)('writes what waits at once on %s', async (_what, trigger) => {
    const p = page();
    p.deliver('a.png');
    p.deliver('hidden-status.png', 0); // held for the failed-load detector: written too
    expect(p.names()).toEqual([]);
    trigger(p);
    await vi.waitFor(() => expect(p.names()).toEqual(['a.png', 'hidden-status.png'])); // a report waits one task
  });

  it('writes on arrival, and reports it, where the page’s timers throw', () => {
    const errors: unknown[] = [];
    const p = page({
      setTimeout: () => {
        throw new Error('no timers');
      },
      onError: (error) => errors.push(error),
    });
    p.deliver('a.png');
    expect(p.names()).toEqual(['a.png']);
    expect(errors).toContainEqual(new Error('no timers')); // beside the fake document's own masking probe error
  });

  it('stamps a late row’s `mono` when it is posted, once for the pair, and `ts` with the resource’s own time', () => {
    let clock = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const p = page();
    p.deliver('a.png');
    clock = 9_000;
    p.fire('load');
    p.idle();
    const rows = entriesOfType(unbatched(p.fake.msgs()), 'network') as unknown as Array<{
      mono: number;
      o: number;
      ts: number;
    }>;
    expect(rows.map((r) => r.mono)).toEqual([9_000, 9_000]);
    expect(rows.map((r) => Math.round(r.ts - r.o))).toEqual([1_000, 1_005]);
  });

  it('one row for a failed image: `flush` before the element’s own error event adds none after it', async () => {
    const p = page();
    p.deliver('missing.png', 404);
    p.control({ command: 'flush' });
    expect(p.names()).toEqual(['missing.png']);
    p.fire('error', { target: { tagName: 'IMG', src: 'https://cdn.example.com/missing.png' } });
    p.fire('load');
    p.idle();
    await new Promise((done) => setTimeout(done, 150));
    expect(p.names()).toEqual(['missing.png']);
  });

  it('a resource that arrives while paused is not posted after resume', () => {
    const p = page();
    p.control({ command: 'pause' });
    p.deliver('paused.png');
    p.control({ command: 'resume' });
    p.fire('load');
    p.idle();
    expect(p.names()).toEqual([]);
  });

  it('a report crosses after the rows that waited', () => {
    const p = page();
    p.deliver('a.png');
    void p.client.logException(new Error('x'));
    return vi.waitFor(() => {
      const after = unbatched(p.fake.msgs()).map((m) => (m.k === 'entry' ? m.t : m.k));
      expect(after.indexOf('crash')).toBeGreaterThan(after.lastIndexOf('network'));
    });
  });

  it('a document that becomes visible, or a switch that stays on, writes nothing early', () => {
    const p = page();
    p.deliver('a.png');
    p.fire('visibilitychange');
    p.control({ config: { capture: { captureNetwork: true, captureLogs: false } } });
    p.control({ command: 'resume' });
    expect(p.names()).toEqual([]);
  });

  it('stop() takes the visibility listener back', async () => {
    const p = page();
    await p.client.stop();
    expect(p.listeners.get('visibilitychange') ?? []).toEqual([]);
  });
});
