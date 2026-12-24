import type { BrowserProbe, DeviceIdLocalStorage } from '@bugsee/browser';
import { launchCore, resetBrowserDeviceIdCache } from '@bugsee/browser';
import type { HttpRequestOptions, HttpResponse, HttpTransport } from '@bugsee/core';
import type { BugseeSpanProcessor } from '@bugsee/opentelemetry';
import {
  cancelPendingStopFinalizations,
  STOP_GRACE_MS,
  serializeTransaction,
  type Transaction,
} from '@bugsee/performance';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Bugsee, type BugseeLaunchOptionsWithPerformance, launch, relaunch } from './launch';
import { BugseeStatus, getStatus } from './status';

// --- fakes ---------------------------------------------------------------------------------------

function fakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    win: {
      addEventListener(type: string, l: (event: Event) => void) {
        (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(l);
      },
      removeEventListener(type: string, l: (event: Event) => void) {
        listeners.get(type)?.delete(l);
      },
    },
  };
}

// Stub a global PerformanceObserver and let the test push Event Timing `event` entries to every observer
// that subscribed to that type (the interaction source runs its callback synchronously; the web-vitals
// observers defer via queueMicrotask, so only the interaction source's transaction is observed inline).
function stubPerformanceObserver() {
  const eventCallbacks: Array<(list: { getEntries: () => unknown[] }) => void> = [];
  class PO {
    readonly #cb: (list: { getEntries: () => unknown[] }) => void;
    constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
      this.#cb = cb;
    }
    observe(o: { type: string }): void {
      if (o.type === 'event') eventCallbacks.push(this.#cb);
    }
    disconnect(): void {}
    takeRecords(): unknown[] {
      return [];
    }
  }
  (PO as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes = [
    'event',
    'first-input',
  ];
  vi.stubGlobal('PerformanceObserver', PO);
  return {
    pushEvent: (entry: unknown): void => {
      for (const cb of eventCallbacks) cb({ getEntries: () => [entry] });
    },
  };
}

const probe: BrowserProbe = {
  // A real agent — the environment builder derives the OS and browser from it.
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

const jsonBody = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));

// A transport that satisfies the session handshake and records every /v2/performance/transactions POST.
function recordingTransport() {
  const perfPosts: { url: string; body: string; auth: string | undefined }[] = [];
  const fn = vi.fn<HttpTransport>(async (url: string, opts: HttpRequestOptions = {}) => {
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'access-tok' }) };
    }
    if (url.endsWith('/v2/performance/transactions')) {
      perfPosts.push({ url, body: opts.body as string, auth: opts.headers?.authorization });
      return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
    }
    return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
  });
  return { fn, perfPosts };
}

// A scheduler that records each interval (distinct id + ms + callback) and which ids were cleared, and
// can fire a captured interval callback (the uploader's flush tick) and let its async flush settle.
function fakeScheduler() {
  const intervals: { id: number; ms: number; cb: () => void }[] = [];
  const cleared: number[] = [];
  let n = 0;
  const scheduler = {
    setInterval: (cb: () => void, ms: number) => {
      const id = ++n;
      intervals.push({ id, ms, cb });
      return id;
    },
    clearInterval: (h: unknown) => {
      cleared.push(h as number);
    },
  };
  const fire = async (ms: number) => {
    for (const i of intervals.filter((x) => x.ms === ms && !cleared.includes(x.id))) i.cb();
    // The flush chain awaits ensureSession (session POST) then the perf POST then onError — let the whole
    // microtask chain settle via a macrotask boundary.
    await new Promise((r) => setTimeout(r, 0));
  };
  return { scheduler, intervals, cleared, fire };
}

const TEST_DEVICE_ID = 'a1b2c3d4-e5f6-4789-a012-3456789abcde';

function testDeviceIdLocalStorage(): DeviceIdLocalStorage {
  const data = new Map([['bugsee.device_id', TEST_DEVICE_ID]]);
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

// --- harness -------------------------------------------------------------------------------------

const launched: Bugsee[] = [];
const track = async (client: Bugsee | Promise<Bugsee>): Promise<Bugsee> => {
  const resolved = await client;
  launched.push(resolved);
  return resolved;
};

beforeEach(() => {
  // The umbrella always wires http spans, which subscribes to the network interceptor; stub the network
  // globals to undefined so the cross-runtime leaves self-skip and no real fetch/XHR is patched.
  for (const g of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport']) {
    vi.stubGlobal(g, undefined);
  }
});

// Every carrier a test launched on: stop() waits out a grace period for the in-flight pageload transaction (#577), which
// teardown skips by cancelling it (the relaunch path) instead of waiting real seconds per test.
const carriers = new Set<object>();
afterEach(async () => {
  const stops = launched.splice(0).map((c) => c.stop());
  for (const carrier of [globalThis, ...carriers]) cancelPendingStopFinalizations(carrier);
  carriers.clear();
  await Promise.all(stops);
  resetBrowserDeviceIdCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const base = (
  over: Partial<BugseeLaunchOptionsWithPerformance> = {},
): BugseeLaunchOptionsWithPerformance => {
  if (over.carrier !== undefined) carriers.add(over.carrier);
  return {
    window: fakeWindow().win,
    transport: recordingTransport().fn,
    systemProbe: probe,
    systemMetricsSampler: () => [{ name: 'ram_js_heap_used', value: 42 }],
    captureNetwork: false,
    deviceIdEnv: {
      localStorage: testDeviceIdLocalStorage(),
      randomUUID: () => TEST_DEVICE_ID,
      ...(over.deviceIdEnv ?? {}),
    },
    ...over,
  };
};

// --- tests ---------------------------------------------------------------------------------------

describe('bugsee umbrella launch', () => {
  it('wires performance on by default: registers ext(performance) + starts an active pageload transaction', async () => {
    const client = await track(await launch('tok', base({ carrier: {} })));
    expect(() => client.ext('performance')).not.toThrow(); // the extension is registered
    expect(client.ext('performance').getActiveSpan()).toBeDefined(); // the pageload transaction is active
  });

  it("names the LCP element on the pageload transaction through the browser's MASKED describer", async () => {
    let deliver: ((list: { getEntries: () => unknown[] }) => void) | undefined;
    class PO {
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        this.cb = cb;
      }
      cb: (list: { getEntries: () => unknown[] }) => void;
      observe(o: { type: string }): void {
        if (o.type === 'largest-contentful-paint') deliver = this.cb;
      }
      disconnect(): void {}
      takeRecords(): unknown[] {
        return [];
      }
    }
    (PO as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes = [
      'largest-contentful-paint',
    ];
    vi.stubGlobal('PerformanceObserver', PO);
    const hide: (() => void)[] = [];
    vi.stubGlobal('window', {
      addEventListener: (t: string, l: () => void) => {
        if (t === 'pagehide') hide.push(l);
      },
    });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {} });
    const client = await track(await launch('tok', base({ carrier: {} })));
    const txn = client.ext('performance').getActiveSpan() as Transaction;
    const password = {
      tagName: 'IMG',
      id: 'user-4711-avatar',
      getAttribute: (n: string) => (n === 'class' ? 'bugsee-block' : null),
      closest: (selector: string) => (selector.includes('.bugsee-block') ? {} : null),
    };
    deliver?.({
      getEntries: () => [
        {
          name: '',
          entryType: 'largest-contentful-paint',
          startTime: 5,
          duration: 0,
          element: password,
          size: 3,
          url: 'https://x/files/jane-doe/id-card.png',
        },
      ],
    });
    await Promise.resolve(); // the observer defers its callback via queueMicrotask
    for (const l of hide) l();
    expect(txn.getAttributes()).toMatchObject({
      'web_vital.lcp.element': 'img', // masked (replay block marker): the tag only, never id/class
      'web_vital.lcp.size': 3,
    });
    expect(
      (txn.getAttributes() as Record<string, unknown> | undefined)?.['web_vital.lcp.url'],
    ).toBeUndefined(); // masked element: no url
  });

  it('reports the LCP image url for an UNMASKED element through the umbrella wiring', async () => {
    let deliver: ((list: { getEntries: () => unknown[] }) => void) | undefined;
    class PO {
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        this.cb = cb;
      }
      cb: (list: { getEntries: () => unknown[] }) => void;
      observe(o: { type: string }): void {
        if (o.type === 'largest-contentful-paint') deliver = this.cb;
      }
      disconnect(): void {}
      takeRecords(): unknown[] {
        return [];
      }
    }
    (PO as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes = [
      'largest-contentful-paint',
    ];
    vi.stubGlobal('PerformanceObserver', PO);
    const hide: (() => void)[] = [];
    vi.stubGlobal('window', {
      addEventListener: (t: string, l: () => void) => {
        if (t === 'pagehide') hide.push(l);
      },
    });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {} });
    const client = await track(await launch('tok', base({ carrier: {} })));
    const txn = client.ext('performance').getActiveSpan() as Transaction;
    const hero = { tagName: 'IMG', id: 'hero', closest: () => null };
    deliver?.({
      getEntries: () => [
        {
          name: '',
          entryType: 'largest-contentful-paint',
          startTime: 5,
          duration: 0,
          element: hero,
          size: 3,
          url: 'https://x/files/jane-doe/id-card.png',
        },
      ],
    });
    await Promise.resolve(); // the observer defers its callback via queueMicrotask
    for (const l of hide) l();
    expect(txn.getAttributes()).toMatchObject({
      'web_vital.lcp.element': 'img#hero',
      'web_vital.lcp.url': 'https://x/files/jane-doe/id-card.png',
      'web_vital.lcp.size': 3,
    });
  });

  it('exposes startTransaction / startSpan / getActiveSpan straight on the launched client', async () => {
    const client = await track(await launch('tok', base({ carrier: {} })));
    const txn = client.startTransaction('Checkout', 'ui.load', { cart: 2 });
    expect(txn.getName()).toBe('Checkout');
    expect(txn.getAttributes()).toMatchObject({ cart: 2 });
    expect(client.getActiveSpan()).toBe(txn);
    expect(client.ext('performance').getActiveSpan()).toBe(txn);
    expect(client.startSpan('db.query', 'select').getTraceId()).toBe(txn.getTraceId());
  });

  it('the calls are harmless no-ops when performanceMonitoring is false', async () => {
    const client = await track(
      await launch('tok', base({ carrier: {}, performanceMonitoring: false })),
    );
    expect(client.startTransaction('Checkout', 'ui.load').isSampled()).toBe(false);
    expect(client.startSpan('db').getOperation()).toBe('db');
    expect(client.getActiveSpan()).toBeUndefined();
  });

  it('a repeat launch still returns a client carrying the calls', async () => {
    const carrier = {};
    await track(await launch('tok', base({ carrier })));
    const second = await launch('tok', base({ carrier }));
    expect(typeof second.startTransaction).toBe('function');
  });

  it('does NOT wire performance when performanceMonitoring is false', async () => {
    const client = await track(
      await launch('tok', base({ carrier: {}, performanceMonitoring: false })),
    );
    expect(() => client.ext('performance')).toThrow(/not registered/); // extension never set up
  });

  // The performance switches were read raw (`?? true` / `?? false`), so `'false'` and `0` meant the
  // OPPOSITE of what the app wrote. Data-collecting switches fail CLOSED: only boolean `true` opts in to what is
  // off by default (propagateTrace), and an invalid value turns off what is on by default (monitoring, navigation,
  // interaction spans); each is reported.
  it.each([
    0,
    '',
    'false',
    null,
  ])('performanceMonitoring=%j (invalid) turns performance OFF and reports', async (bad) => {
    const onError = vi.fn();
    const client = await track(
      await launch('tok', base({ carrier: {}, performanceMonitoring: bad as never, onError })),
    );
    expect(() => client.ext('performance')).toThrow(/not registered/);
    expect(
      onError.mock.calls.filter((c) =>
        String((c[0] as Error).message).startsWith('performanceMonitoring must be a boolean'),
      ),
    ).toHaveLength(1);
  });

  it.each([
    0,
    'false',
  ])('traceInteractions=%j (invalid) does NOT wire interactions', async (bad) => {
    const { pushEvent } = stubPerformanceObserver();
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    const onError = vi.fn();
    const client = await track(
      await launch('tok', base({ carrier: {}, traceInteractions: bad as never, onError })),
    );
    pushEvent({ name: 'click', duration: 90, interactionId: 5, target: { tagName: 'BUTTON' } });
    expect((client.ext('performance').getActiveSpan() as Transaction).getOperation()).toBe(
      'pageload',
    );
    expect(
      onError.mock.calls.filter((c) =>
        String((c[0] as Error).message).startsWith('traceInteractions must be a boolean'),
      ),
    ).toHaveLength(1);
  });

  it.each([0, 'false'])('traceNavigations=%j (invalid) does NOT patch history', async (bad) => {
    const pushState = vi.fn();
    vi.stubGlobal('history', { pushState, replaceState: vi.fn() });
    vi.stubGlobal('location', { pathname: '/home' });
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    await track(await launch('tok', base({ carrier: {}, traceNavigations: bad as never })));
    expect((globalThis as { history: { pushState: unknown } }).history.pushState).toBe(pushState);
  });

  it.each([
    0,
    'false',
    'true',
    1,
    null,
  ])('propagateTrace=%j (invalid) does NOT propagate (only boolean true opts in)', async (bad) => {
    let received: { init: unknown } | undefined;
    vi.stubGlobal('fetch', async (_i: unknown, init: unknown) => {
      received = { init };
      return okResp;
    });
    await track(
      await launch(
        'tok',
        base({
          carrier: {},
          propagateTrace: bad as never,
          tracePropagationOrigin: 'https://app.test',
        }),
      ),
    );
    const init = { method: 'GET' };
    await globalFetch()('https://app.test/api', init);
    expect(received?.init).toBe(init);
  });

  it('threads performanceSampleRate into the head sampler (0 → the pageload transaction is unsampled)', async () => {
    const client = await track(
      await launch('tok', base({ carrier: {}, performanceSampleRate: 0 })),
    );
    expect((client.ext('performance').getActiveSpan() as Transaction).isSampled()).toBe(false);
  });

  describe('one navigation source per window, shared by the url trace and the navigation transactions (C23)', () => {
    const historyWindow = () => {
      const w = fakeWindow();
      const pushState = vi.fn();
      const replaceState = vi.fn();
      const history = { pushState, replaceState };
      const location = { pathname: '/p', href: 'https://a.com/p' };
      return { win: { ...w.win, history, location }, history, pushState, replaceState, location };
    };

    it('registers exactly ONE navigation source on the carrier and wraps history once', async () => {
      const w = historyWindow();
      const carrier = {};
      await track(await launch('tok', base({ carrier, window: w.win as never })));
      const { getCarrier } = await import('@bugsee/core');
      expect(getCarrier(carrier).interceptors.get('browser-navigation')).toBeDefined();
      // The umbrella asked for the source on the SAME carrier the launch was given: it did not build a second one on the
      // process-global carrier (which would wrap `history` a second time).
      expect(getCarrier(globalThis).interceptors.get('browser-navigation')).toBeUndefined();
      w.history.pushState({}, '', '/n'); // wrapped: runs the original exactly once, however many consumers listen
      expect(w.pushState).toHaveBeenCalledTimes(1);
    });

    it('stop() leaves history exactly as the page had it (no stale wrapper from either consumer)', async () => {
      const w = historyWindow();
      const client = await launch('tok', base({ carrier: {}, window: w.win as never }));
      expect(w.history.pushState).not.toBe(w.pushState); // patched while running
      await client.stop();
      expect(w.history.pushState).toBe(w.pushState);
      expect(w.history.replaceState).toBe(w.replaceState);
    });

    it('a third-party wrapper installed after launch survives stop()', async () => {
      const w = historyWindow();
      const client = await launch('tok', base({ carrier: {}, window: w.win as never }));
      const inner = w.history.pushState as (...a: unknown[]) => unknown;
      const thirdParty = vi.fn((...a: unknown[]) => inner(...a));
      w.history.pushState = thirdParty as never;
      await client.stop();
      expect(w.history.pushState).toBe(thirdParty);
      w.history.pushState({}, '', '/x');
      expect(w.pushState).toHaveBeenCalledTimes(1);
    });

    it('a launch without a window records no navigation source (nothing to bind to)', async () => {
      vi.stubGlobal('window', undefined);
      const { window: _omit, ...rest } = base({ carrier: {} });
      const client = await track(await launch('tok', rest));
      expect(client.ext('performance')).toBeDefined();
    });
  });

  it('names the pageload transaction from options.pageName', async () => {
    const client = await track(await launch('tok', base({ carrier: {}, pageName: '/checkout' })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe('/checkout');
  });

  it('defaults the pageload name to location.pathname when present', async () => {
    vi.stubGlobal('location', { pathname: '/dashboard' });
    const client = await track(await launch('tok', base({ carrier: {} })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe('/dashboard');
  });

  it('sanitizes the default pageload name: a landing URL token or session id never becomes the name', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SIGSECRETZabcdefghij';
    vi.stubGlobal('location', { pathname: `/verify/${jwt};jsessionid=SECRET0/reset` });
    const client = await track(await launch('tok', base({ carrier: {} })));
    const name = (client.ext('performance').getActiveSpan() as Transaction).getName();
    expect(name).not.toMatch(/SIGSECRETZ|SECRET0|eyJ/);
    expect(name.startsWith('/verify/')).toBe(true);
    expect(name.endsWith('/reset')).toBe(true);
  });

  it('names a file: page by its sanitized last segment, from location.href', async () => {
    vi.stubGlobal('location', {
      pathname: '/Users/bob/secret/app/index.html',
      href: 'file:///Users/bob/secret/app/index.html?token=S#/orders',
    });
    const client = await track(await launch('tok', base({ carrier: {} })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe(
      '/…/index.html',
    );
  });

  it('names the page from location.href alone when there is no pathname', async () => {
    vi.stubGlobal('location', { href: 'https://a.com/orders/42?token=S' });
    const client = await track(await launch('tok', base({ carrier: {} })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe('/orders/42');
  });

  it('a non-string href is ignored (pathname is used)', async () => {
    vi.stubGlobal('location', { pathname: '/p', href: 42 });
    const client = await track(await launch('tok', base({ carrier: {} })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe('/p');
  });

  it('names the pageload from the INJECTED window, not the host global', async () => {
    vi.stubGlobal('location', { pathname: '/host' });
    const win = { ...fakeWindow().win, location: { pathname: '/injected;jsessionid=S/x' } };
    const client = await track(await launch('tok', base({ carrier: {}, window: win as never })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe(
      `/injected;jsessionid=%3Credacted%3E/x`,
    );
  });

  it('an injected window with a throwing location getter falls back to the stable default', async () => {
    const win = {
      ...fakeWindow().win,
      get location(): never {
        throw new Error('torn down');
      },
    };
    const client = await track(await launch('tok', base({ carrier: {}, window: win as never })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe('pageload');
  });

  it.each([
    'href',
    'pathname',
  ])('a Location whose %s getter throws falls back to the stable default', async (prop) => {
    const location = {
      pathname: '/p',
      href: 'https://a.com/p',
      get [prop](): never {
        throw new Error('cross-origin');
      },
    };
    const win = { ...fakeWindow().win, location };
    const client = await track(await launch('tok', base({ carrier: {}, window: win as never })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe('pageload');
  });

  it('defaults the pageload name to "pageload" when no location is available', async () => {
    const client = await track(await launch('tok', base({ carrier: {} })));
    expect((client.ext('performance').getActiveSpan() as Transaction).getName()).toBe('pageload');
  });

  it('continues the pageload trace from a server-injected <meta name="traceparent">', async () => {
    vi.stubGlobal('document', {
      querySelector: (s: string) =>
        s === 'meta[name="traceparent"]'
          ? { getAttribute: () => '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' }
          : null,
      addEventListener: () => {}, // the web-vitals visibility watcher attaches here
      removeEventListener: () => {},
      visibilityState: 'visible',
    });
    const client = await track(await launch('tok', base({ carrier: {} })));
    const active = client.ext('performance').getActiveSpan() as Transaction;
    expect(active.getTraceId()).toBe('0af7651916cd43dd8448eb211c80319c'); // pageload joined the SSR trace
  });

  it('opens a `navigation` transaction on a real history.pushState (navigation wiring)', async () => {
    const pushState = vi.fn();
    vi.stubGlobal('history', { pushState, replaceState: vi.fn() });
    const location = { pathname: '/home' };
    vi.stubGlobal('location', location);
    // The navigation source binds to the window the launch is given (never to the host globals), so that window
    // carries the History and Location, as a real one does.
    const win = {
      addEventListener: () => {},
      removeEventListener: () => {},
      history: (globalThis as { history: unknown }).history,
      location,
    };
    vi.stubGlobal('window', win);
    const client = await track(await launch('tok', base({ carrier: {}, window: win as never })));
    // The launch wired + activated the navigation source, which patched history.pushState.
    location.pathname = '/users/42'; // the browser updated the URL …
    (globalThis as { history: { pushState: (...a: unknown[]) => void } }).history.pushState(
      {},
      '',
      '/users/42',
    ); // … then the app navigated
    expect(pushState).toHaveBeenCalled(); // the app's nav is not blocked
    const active = client.ext('performance').getActiveSpan() as Transaction;
    expect(active.getOperation()).toBe('navigation');
    expect(active.getName()).toBe('/users/42');
    expect(active.getAttributes()['nav.source']).toBe('url');
  });

  it('opens a `ui.interaction` transaction on a real Event Timing entry (interaction wiring)', async () => {
    const { pushEvent } = stubPerformanceObserver();
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    const client = await track(await launch('tok', base({ carrier: {} })));
    // The active span is the pageload — which must NOT block interactions.
    expect((client.ext('performance').getActiveSpan() as Transaction).getOperation()).toBe(
      'pageload',
    );
    pushEvent({
      name: 'click',
      duration: 90,
      interactionId: 5,
      target: { tagName: 'BUTTON', id: 'go' },
    });
    const active = client.ext('performance').getActiveSpan() as Transaction;
    expect(active.getOperation()).toBe('ui.interaction'); // the interaction took the active slot
    expect(active.getName()).toBe('click button#go');
    expect(active.getAttributes()['ui.interaction_type']).toBe('click');
  });

  it('opens no `ui.interaction` transaction during a blackout', async () => {
    const { pushEvent } = stubPerformanceObserver();
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    const client = await track(await launch('tok', base({ carrier: {} })));
    client.startBlackout();
    pushEvent({ name: 'click', duration: 90, interactionId: 5, target: { tagName: 'BUTTON' } });
    expect((client.ext('performance').getActiveSpan() as Transaction).getOperation()).toBe(
      'pageload',
    );
    client.endBlackout();
    pushEvent({ name: 'click', duration: 90, interactionId: 6, target: { tagName: 'BUTTON' } });
    expect((client.ext('performance').getActiveSpan() as Transaction).getOperation()).toBe(
      'ui.interaction',
    );
  });

  describe('User Timing spans', () => {
    const run = async (opts: Record<string, unknown>) => {
      const cbs: Array<(l: { getEntries: () => unknown[] }) => void> = [];
      class PO {
        static supportedEntryTypes = ['mark'];
        constructor(readonly cb: (l: { getEntries: () => unknown[] }) => void) {}
        observe(o: { type: string }) {
          if (o.type === 'mark') cbs.push(this.cb);
        }
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      vi.stubGlobal('PerformanceObserver', PO);
      vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
      const client = await track(await launch('tok', base({ carrier: {}, ...opts })));
      for (const cb of cbs) {
        cb({
          getEntries: () => [
            { name: 'ready', entryType: 'mark', startTime: 1, duration: 0, detail: { a: 1 } },
          ],
        });
      }
      await Promise.resolve();
      const wire = serializeTransaction(client.ext('performance').getActiveSpan() as Transaction);
      return wire.spans.filter((x) => x.operation === 'user_timing.mark');
    };

    it('is on by default and strips detail', async () => {
      const spans = await run({});
      expect(spans.map((x) => x.description)).toEqual(['ready']);
      expect(spans[0]?.attributes).not.toHaveProperty('user_timing.detail');
    });
    it('uploads detail only with userTimingDetail: true', async () => {
      const spans = await run({ userTimingDetail: true });
      expect(spans[0]?.attributes).toMatchObject({ 'user_timing.detail': { a: 1 } });
    });
    it('is off with traceUserTiming: false', async () => {
      expect(await run({ traceUserTiming: false })).toEqual([]);
    });
  });

  it('does NOT wire interactions when traceInteractions is false', async () => {
    const { pushEvent } = stubPerformanceObserver();
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    const client = await track(
      await launch('tok', base({ carrier: {}, traceInteractions: false })),
    );
    pushEvent({ name: 'click', duration: 90, interactionId: 5, target: { tagName: 'BUTTON' } });
    // No interaction source was created → the active span stays the pageload transaction.
    expect((client.ext('performance').getActiveSpan() as Transaction).getOperation()).toBe(
      'pageload',
    );
  });

  it('exposes the public naming seam: ext(performance).setRouteName refines the active transaction', async () => {
    const client = await track(await launch('tok', base({ carrier: {}, pageName: '/raw' })));
    const perf = client.ext('performance');
    expect((perf.getActiveSpan() as Transaction).getName()).toBe('/raw'); // the active pageload
    perf.setRouteName('/checkout/:step'); // the manual escape hatch (what a router adapter calls)
    const active = perf.getActiveSpan() as Transaction;
    expect(active.getName()).toBe('/checkout/:step');
    expect(active.getAttributes()['bugsee.name_source']).toBe('route');
  });

  it('does NOT wire navigation when traceNavigations is false', async () => {
    const pushState = vi.fn();
    vi.stubGlobal('history', { pushState, replaceState: vi.fn() });
    vi.stubGlobal('location', { pathname: '/home' });
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    const client = await track(await launch('tok', base({ carrier: {}, traceNavigations: false })));
    expect((globalThis as { history: { pushState: unknown } }).history.pushState).toBe(pushState); // NOT patched
    // the active span stays the pageload transaction (no navigation wiring)
    expect((client.ext('performance').getActiveSpan() as Transaction).getOperation()).toBe(
      'pageload',
    );
  });

  it('wires the send: a finished pageload transaction POSTs to /v2/performance/transactions with the session Bearer', async () => {
    const carrier = {};
    const { scheduler, fire } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const client = await track(
      await launch(
        'tok',
        base({ carrier, scheduler, transport, performanceFlushIntervalMs: 7777 }),
      ),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish(); // → buffered into the perf store
    await fire(7777); // run the uploader's flush tick at the injected interval
    expect(perfPosts).toHaveLength(1);
    expect(perfPosts[0]?.url.endsWith('/v2/performance/transactions')).toBe(true);
    expect(perfPosts[0]?.auth).toBe('Bearer access-tok');
    expect(JSON.parse(perfPosts[0]?.body ?? '{}').transactions).toHaveLength(1);
  });

  it("performanceUploadMode 'realtime' sends a finished transaction without waiting for the tick", async () => {
    const { scheduler } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const client = await track(
      await launch(
        'tok',
        base({ carrier: {}, scheduler, transport, performanceUploadMode: 'realtime' }),
      ),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish(); // no tick fired
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(perfPosts).toHaveLength(1);
  });

  // A 30s tick is the ONLY delivery path the uploader had, so anything buffered since the last one was
  // lost whenever the process ended first — which for a serverless invocation, a CLI, or a test is every
  // time. `flush()` is documented as "get everything out"; it drained reports but not transactions.
  it('flush() delivers buffered transactions instead of waiting for the interval', async () => {
    const { scheduler } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const client = await track(
      await launch(
        'tok',
        base({ carrier: {}, scheduler, transport, performanceFlushIntervalMs: 7777 }),
      ),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish(); // buffered, no tick fired
    expect(perfPosts).toHaveLength(0);

    await client.flush();

    expect(perfPosts).toHaveLength(1);
    expect(JSON.parse(perfPosts[0]?.body ?? '{}').transactions).toHaveLength(1);
  });

  it('stop() delivers what was buffered rather than dropping it on teardown', async () => {
    const { scheduler, fire } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const client = await track(
      launch('tok', base({ carrier: {}, scheduler, transport, performanceFlushIntervalMs: 7777 })),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish();

    const stopped = client.stop();
    await fire(STOP_GRACE_MS); // the pageload is still in flight: stop() waits out its grace period (#577)
    await stopped;

    expect(perfPosts).toHaveLength(1);
  });

  it('starts the uploader at performanceFlushIntervalMs', async () => {
    const { scheduler, intervals } = fakeScheduler();
    await track(
      await launch('tok', base({ carrier: {}, scheduler, performanceFlushIntervalMs: 7777 })),
    );
    expect(intervals.some((i) => i.ms === 7777)).toBe(true);
  });

  it('stop() tears performance down: the uploader interval is cleared', async () => {
    const { scheduler, intervals, cleared, fire } = fakeScheduler();
    const client = await track(
      launch('tok', base({ carrier: {}, scheduler, performanceFlushIntervalMs: 7777 })),
    );
    const perfInterval = intervals.find((i) => i.ms === 7777);
    expect(perfInterval).toBeDefined();
    const stopped = client.stop();
    await fire(STOP_GRACE_MS);
    await stopped;
    expect(cleared).toContain(perfInterval?.id); // wired.stop() → uploader.stop() → clearInterval(handle)
  });

  it('threads the persisted device id onto environment hardware.device_id and performance spans', async () => {
    const envCarrier = {};
    const { internals } = await launchCore('tok', base({ carrier: envCarrier }));
    expect((internals?.getEnvironment().hardware as { device_id: string }).device_id).toBe(
      TEST_DEVICE_ID,
    );
    const perfCarrier = {};
    const client = await track(await launch('tok', base({ carrier: perfCarrier })));
    const wire = serializeTransaction(client.ext('performance').getActiveSpan() as Transaction);
    expect(wire.attributes?.device_id).toBe(TEST_DEVICE_ID);
  });

  it('stamps the SAME session id the collector session was created with onto uploaded spans (session.id)', async () => {
    const { scheduler, fire } = fakeScheduler();
    const sessionBodies: string[] = [];
    const perf: string[] = [];
    const otlp: string[] = [];
    const transport = vi.fn<HttpTransport>(async (url: string, opts: HttpRequestOptions = {}) => {
      if (url.endsWith('/v2/sessions')) {
        sessionBodies.push(opts.body as string);
        return { status: 200, headers: {}, body: jsonBody({ access_token: 'access-tok' }) };
      }
      if (url.endsWith('/v2/performance/transactions')) perf.push(opts.body as string);
      if (url.endsWith('/v1/traces')) otlp.push(opts.body as string);
      return { status: 200, headers: {}, body: new Uint8Array() };
    });
    const client = await track(
      await launch(
        'tok',
        base({
          carrier: {},
          scheduler,
          transport,
          performanceFlushIntervalMs: 7777,
          otelExportUrl: 'https://collector.test/v1/traces',
        }),
      ),
    );
    const txn = client.ext('performance').getActiveSpan() as Transaction;
    txn.startChildSpan('http.client').finish();
    txn.finish();
    await fire(7777);
    const sessionId = JSON.parse(sessionBodies[0] ?? '{}').session_id as string;
    expect(sessionId).toMatch(/\S{8,}/);
    const [wire] = JSON.parse(perf[0] ?? '{}').transactions;
    expect(wire.attributes['session.id']).toBe(sessionId);
    expect(wire.spans[0].attributes['session.id']).toBe(sessionId);
    // The OTLP tee carries the same attribute on its spans (no resource entry: the id is span-level).
    const otlpSpans = JSON.parse(otlp[0] ?? '{}').resourceSpans[0].scopeSpans[0].spans as {
      attributes: { key: string; value: { stringValue?: string } }[];
    }[];
    expect(otlpSpans.length).toBeGreaterThanOrEqual(2); // the root and its child
    for (const span of otlpSpans) {
      expect(span.attributes).toContainEqual({
        key: 'session.id',
        value: { stringValue: sessionId },
      });
    }
  });

  it('threads appVersion/appBuild from the launch onto the performance transaction wire', async () => {
    const client = await track(
      await launch('tok', base({ carrier: {}, appVersion: '1.2.3', appBuild: '99' })),
    );
    const wire = serializeTransaction(client.ext('performance').getActiveSpan() as Transaction);
    expect(wire.appVersion).toBe('1.2.3');
    expect(wire.appBuild).toBe('99');
  });

  it('routes a performance send failure to the launch onError', async () => {
    const carrier = {};
    const { scheduler, fire } = fakeScheduler();
    const onError = vi.fn();
    const transport = vi.fn<HttpTransport>(async (url: string) => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: jsonBody({ access_token: 't' }) };
      }
      if (url.endsWith('/v2/performance/transactions')) {
        return { status: 500, headers: {}, body: new Uint8Array() }; // fail the perf upload
      }
      return { status: 200, headers: {}, body: new Uint8Array() };
    });
    const client = await track(
      await launch(
        'tok',
        base({ carrier, scheduler, transport, onError, performanceFlushIntervalMs: 7777 }),
      ),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish();
    await fire(7777);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('performance upload failed') }),
    );
  });

  it('a repeat launch returns the same client and does not double-wire (no "already registered" throw)', async () => {
    const carrier = {};
    const onError = vi.fn();
    const first = await track(await launch('tok', base({ carrier })));
    // A second launch on the same carrier must NOT run wirePerformance again (registerExt would throw).
    const second = await launch('tok', base({ carrier, onError }));
    expect(second).toBe(first); // the existing singleton client
    expect(onError).toHaveBeenCalledTimes(1); // the repeat-launch warning fired
    expect(() => second.ext('performance')).not.toThrow(); // still wired exactly once
  });

  // The fetch leaf wraps globalThis.fetch once the http-span collector subscribes (perf on by default).
  const okResp = { status: 200, statusText: 'OK', redirected: false, headers: { forEach() {} } };
  const globalFetch = () =>
    (globalThis as { fetch: (i: unknown, init?: unknown) => Promise<unknown> }).fetch;

  it('propagateTrace injects W3C traceparent + the bugsee= session tracestate on a same-origin fetch', async () => {
    let received: { init: unknown } | undefined;
    vi.stubGlobal('fetch', async (_i: unknown, init: unknown) => {
      received = { init };
      return okResp;
    });
    const client = await track(
      await launch(
        'tok',
        base({ carrier: {}, propagateTrace: true, tracePropagationOrigin: 'https://app.test' }),
      ),
    );
    const active = client.ext('performance').getActiveSpan() as Transaction;
    await globalFetch()('https://app.test/api', { method: 'GET' });
    const headers = (received?.init as { headers?: Record<string, string> }).headers;
    expect(headers?.traceparent).toBe(`00-${active.getTraceId()}-${active.getSpanId()}-01`);
    // The FE now also propagates its session-correlation id (so it floats to the backend).
    expect(headers?.tracestate).toMatch(/(^|,)bugsee=r1:s[0-9a-f]+/);
  });

  it('does NOT propagate cross-origin without an allowlist (no topology leak), but does with one', async () => {
    let received: { init: unknown } | undefined;
    vi.stubGlobal('fetch', async (_i: unknown, init: unknown) => {
      received = { init };
      return okResp;
    });
    await track(
      await launch(
        'tok',
        base({
          carrier: {},
          propagateTrace: true,
          tracePropagationOrigin: 'https://app.test',
          tracePropagationTargets: ['api.partner.test'],
        }),
      ),
    );
    await globalFetch()('https://third-party.test/x', { method: 'GET' });
    expect(
      (received?.init as { headers?: Record<string, string> }).headers?.traceparent,
    ).toBeUndefined();
    await globalFetch()('https://api.partner.test/x', { method: 'GET' });
    expect(
      (received?.init as { headers?: Record<string, string> }).headers?.traceparent,
    ).toBeDefined();
  });

  // `['']` is a substring of every URL; an invalid list is reported and propagates to nobody cross-origin.
  it('an empty-string target never reaches a third party, and an invalid entry is reported to onError', async () => {
    let received: { init: unknown } | undefined;
    vi.stubGlobal('fetch', async (_i: unknown, init: unknown) => {
      received = { init };
      return okResp;
    });
    const onError = vi.fn();
    await track(
      await launch(
        'tok',
        base({
          carrier: {},
          onError,
          propagateTrace: true,
          tracePropagationOrigin: 'https://app.test',
          tracePropagationTargets: ['', 5 as never],
        }),
      ),
    );
    await globalFetch()('https://third-party.test/x', { method: 'GET' });
    expect(
      (received?.init as { headers?: Record<string, string> }).headers?.traceparent,
    ).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0].message).toMatch(/tracePropagationTargets entries/);
  });

  it('defaults same-origin detection to location.origin when no tracePropagationOrigin is given', async () => {
    vi.stubGlobal('location', { origin: 'https://default.test', pathname: '/' });
    let received: { init: unknown } | undefined;
    vi.stubGlobal('fetch', async (_i: unknown, init: unknown) => {
      received = { init };
      return okResp;
    });
    // propagateTrace on, NO explicit origin → the decorator falls back to globalThis.location.origin.
    await track(await launch('tok', base({ carrier: {}, propagateTrace: true })));
    await globalFetch()('https://default.test/api', { method: 'GET' });
    expect(
      (received?.init as { headers?: Record<string, string> }).headers?.traceparent,
    ).toBeDefined(); // same-origin (location.origin) → propagated without an explicit origin
  });

  it('does NOT propagate when propagateTrace is off (browser default)', async () => {
    let received: { init: unknown } | undefined;
    vi.stubGlobal('fetch', async (_i: unknown, init: unknown) => {
      received = { init };
      return okResp;
    });
    // Set the origin so the request below WOULD be propagated if the feature were on — proving OFF.
    await track(
      await launch('tok', base({ carrier: {}, tracePropagationOrigin: 'https://app.test' })),
    ); // default off
    const init = { method: 'GET' };
    await globalFetch()('https://app.test/api', init); // same-origin → would get traceparent if on
    expect(received?.init).toBe(init); // unchanged (same ref) — no decorator registered
  });

  it('produce-tee: exports finished transactions to BOTH Bugsee and the OTLP endpoint (headers/resource)', async () => {
    const { scheduler, fire } = fakeScheduler();
    const calls: { url: string; body: string; headers: Record<string, string> | undefined }[] = [];
    const transport = vi.fn<HttpTransport>(async (url: string, opts: HttpRequestOptions = {}) => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: jsonBody({ access_token: 'tok' }) };
      }
      calls.push({ url, body: opts.body as string, headers: opts.headers });
      return { status: 200, headers: {}, body: new Uint8Array() };
    });
    const client = await track(
      await launch(
        'tok',
        base({
          carrier: {},
          scheduler,
          transport,
          performanceFlushIntervalMs: 7777,
          otelExportUrl: 'https://collector.test/v1/traces',
          otelExportHeaders: { 'x-honeycomb-team': 'k' },
          otelExportResource: { 'service.name': 'web' },
        }),
      ),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish();
    await fire(7777);
    expect(calls.find((c) => c.url.endsWith('/v2/performance/transactions'))).toBeDefined(); // Bugsee still gets it
    const otlp = calls.find((c) => c.url.endsWith('/v1/traces'));
    expect(otlp).toBeDefined();
    expect(otlp?.headers?.['x-honeycomb-team']).toBe('k');
    const body = JSON.parse(otlp?.body ?? '{}');
    expect(body.resourceSpans[0].resource.attributes).toContainEqual({
      key: 'service.name',
      value: { stringValue: 'web' },
    });
    expect(body.resourceSpans[0].resource.attributes).toContainEqual({
      key: 'device_id',
      value: { stringValue: TEST_DEVICE_ID },
    });
    expect(body.resourceSpans[0].scopeSpans[0].spans.length).toBeGreaterThan(0);
    // The instrumentation scope name is com.bugsee.<sdk>/<provider> — webjs on the browser.
    expect(body.resourceSpans[0].scopeSpans[0].scope.name).toBe('com.bugsee.webjs/performance');
  });

  // `otelExportUrl: ''` used to build an exporter that posted to the page's own URL. An empty (or
  // non-string) value means "no exporter": data is exported only to an explicitly configured endpoint.
  it.each([
    '',
    null,
    0,
  ])('otelExportUrl=%j builds NO exporter (nothing is posted to any OTLP endpoint)', async (bad) => {
    const { scheduler, fire } = fakeScheduler();
    const calls: string[] = [];
    const transport = vi.fn<HttpTransport>(async (url: string) => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: jsonBody({ access_token: 'tok' }) };
      }
      calls.push(url);
      return { status: 200, headers: {}, body: new Uint8Array() };
    });
    const client = await track(
      await launch(
        'tok',
        base({
          carrier: {},
          scheduler,
          transport,
          performanceFlushIntervalMs: 7777,
          otelExportUrl: bad as never,
        }),
      ),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish();
    await fire(7777);
    expect(calls.some((u) => u.endsWith('/v2/performance/transactions'))).toBe(true); // Bugsee still gets it
    expect(calls.filter((u) => !u.endsWith('/v2/performance/transactions'))).toEqual([]);
  });

  // A `URL` object worked before and was silently ignored after it; whitespace still built an exporter
  // (`fetch('   ')` is the page's own URL); numbers and objects were dropped without a word.
  describe('otelExportUrl forms', () => {
    async function runWith(
      otelExportUrl: unknown,
    ): Promise<{ otlpUrls: string[]; errors: Error[]; bugseeGotBatch: boolean }> {
      const { scheduler, fire } = fakeScheduler();
      const otlpUrls: string[] = [];
      const errors: Error[] = [];
      let bugseeGotBatch = false;
      const transport = vi.fn<HttpTransport>(async (url: string) => {
        if (url.endsWith('/v2/sessions')) {
          return { status: 200, headers: {}, body: jsonBody({ access_token: 'tok' }) };
        }
        if (url.endsWith('/v2/performance/transactions')) {
          bugseeGotBatch = true;
        } else {
          otlpUrls.push(url);
        }
        return { status: 200, headers: {}, body: new Uint8Array() };
      });
      const client = await track(
        await launch(
          'tok',
          base({
            carrier: {},
            scheduler,
            transport,
            onError: (error: unknown) => errors.push(error as Error),
            performanceFlushIntervalMs: 7777,
            otelExportUrl: otelExportUrl as never,
          }),
        ),
      );
      (client.ext('performance').getActiveSpan() as Transaction).finish();
      await fire(7777);
      return { otlpUrls, errors, bugseeGotBatch };
    }
    const COLLECTOR = 'https://collector.test/v1/traces';

    it('a URL object exports to its href', async () => {
      const result = await runWith(new URL(COLLECTOR));
      expect(result.otlpUrls).toEqual([COLLECTOR]);
      expect(result.errors).toEqual([]);
    });

    it('a string is trimmed', async () => {
      const result = await runWith(`  \n${COLLECTOR}\t `);
      expect(result.otlpUrls).toEqual([COLLECTOR]);
      expect(result.errors).toEqual([]);
    });

    it.each(['   ', '\n\t', ''])('%j is no exporter, silently', async (blank) => {
      const result = await runWith(blank);
      expect(result.otlpUrls).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(result.bugseeGotBatch).toBe(true);
    });

    it.each([undefined, null])('%j is no exporter, silently', async (absent) => {
      const result = await runWith(absent);
      expect(result.otlpUrls).toEqual([]);
      expect(result.errors).toEqual([]);
    });

    it.each([
      ['a number', 5, 'number'],
      ['zero', 0, 'number'],
      ['an object', { href: COLLECTOR }, 'object'],
      ['an array', [COLLECTOR], 'object'],
      ['true', true, 'boolean'],
      ['a function', () => COLLECTOR, 'function'],
    ])('%s is no exporter and is reported', async (_name, value, kind) => {
      const result = await runWith(value);
      expect(result.otlpUrls).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.message).toMatch(/otelExportUrl/);
      expect(result.errors[0]?.message).toContain(kind);
      expect(result.bugseeGotBatch).toBe(true); // Bugsee still receives its own batch
    });

    it('an invalid value told to an onError that throws, or that rejects: launch still resolves, nothing left unhandled', async () => {
      const unhandled: unknown[] = [];
      const listen = (reason: unknown): void => void unhandled.push(reason);
      process.on('unhandledRejection', listen);
      try {
        const told: string[] = [];
        // plain functions: a `vi.fn` would attach its own handlers to the promise it returns
        const sinks = [
          (error: unknown): void => {
            told.push((error as Error).message);
            throw new Error('sink throws');
          },
          async (error: unknown): Promise<void> => {
            told.push((error as Error).message);
            throw new Error('sink rejects');
          },
        ];
        for (const onError of sinks) {
          const { scheduler } = fakeScheduler();
          const transport = vi.fn<HttpTransport>(async () => ({
            status: 200,
            headers: {},
            body: jsonBody({ access_token: 'tok' }),
          }));
          await track(
            await launch(
              'tok',
              base({ carrier: {}, scheduler, transport, onError, otelExportUrl: 5 as never }),
            ),
          );
        }
        await new Promise((r) => setTimeout(r, 20));
        expect(told.filter((m) => m.includes('otelExportUrl'))).toHaveLength(2);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', listen);
      }
    });
  });

  it('produce-tee: an OTLP failure surfaces to onError, but Bugsee still receives the batch', async () => {
    const { scheduler, fire } = fakeScheduler();
    const onError = vi.fn();
    let bugseePosted = false;
    const transport = vi.fn<HttpTransport>(async (url: string) => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: jsonBody({ access_token: 'tok' }) };
      }
      if (url.endsWith('/v1/traces')) {
        return { status: 500, headers: {}, body: new Uint8Array() }; // OTLP export fails
      }
      bugseePosted = true; // /v2/performance/transactions
      return { status: 200, headers: {}, body: new Uint8Array() };
    });
    const client = await track(
      await launch(
        'tok',
        base({
          carrier: {},
          scheduler,
          transport,
          onError,
          performanceFlushIntervalMs: 7777,
          otelExportUrl: 'https://collector.test/v1/traces',
        }),
      ),
    );
    (client.ext('performance').getActiveSpan() as Transaction).finish();
    await fire(7777);
    expect(bugseePosted).toBe(true); // allSettled → Bugsee got it despite the OTLP failure
    expect(onError).toHaveBeenCalled(); // the OTLP failure surfaced
  });

  it('consume: hands over a SpanProcessor whose consumed spans ride the Bugsee upload', async () => {
    const { scheduler, fire } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    let sp: BugseeSpanProcessor | undefined;
    await track(
      await launch(
        'tok',
        base({
          carrier: {},
          scheduler,
          transport,
          performanceFlushIntervalMs: 7777,
          otelConsume: true,
          onOtelSpanProcessor: (p) => {
            sp = p;
          },
        }),
      ),
    );
    expect(sp).toBeDefined();
    // A finished OTel root span (no parent) → assembled into a transaction → recorded into the pipeline.
    sp?.onEnd({
      spanContext: () => ({
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: 'aaaaaaaaaaaaaaaa',
      }),
      name: 'GET /api',
      startTime: [1, 0],
      endTime: [2, 0],
      status: { code: 1 },
    });
    await fire(7777);
    expect(perfPosts).toHaveLength(1);
    expect(JSON.parse(perfPosts[0]?.body ?? '{}').transactions[0].name).toBe('GET /api');
  });

  it('otelConsume without onOtelSpanProcessor wires no SpanProcessor (no throw)', async () => {
    const client = await track(await launch('tok', base({ carrier: {}, otelConsume: true })));
    expect(client).toBeDefined();
  });
});

describe('umbrella relaunch / getStatus (browser)', () => {
  it('relaunch stops the old client and returns a fresh one with the extensions re-wired', async () => {
    const first = await track(launch('tok', base()));
    expect(getStatus()).toBe(BugseeStatus.Launched);
    const second = await track(relaunch(base()));
    expect(second).not.toBe(first);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(second.getStatus()).toBe(BugseeStatus.Launched);
    expect(() => second.ext('performance')).not.toThrow(); // the on-by-default extension is wired again
    expect(getStatus()).toBe(BugseeStatus.Launched);
  });

  it('relaunch with new options replaces the previous host options', async () => {
    await track(launch('tok', base({ captureLogs: false })));
    const second = await track(relaunch(base({ maxRecordingTime: 20 })));
    expect(second.getHostLaunchOptions()).not.toHaveProperty(['com.bugsee.option.capture.logs']);
    expect(second.getLaunchOptions()['com.bugsee.option.config.duration']).toBe(20);
  });

  it('getStatus reports Stopped once the client has been stopped', async () => {
    const client = await track(launch('tok', base()));
    await client.stop();
    expect(getStatus()).toBe(BugseeStatus.Stopped);
  });
});

describe('umbrella stop() finalizes the in-flight pageload transaction (#577)', () => {
  const pageloads = (posts: { body: string }[]) =>
    posts
      .flatMap(
        (p) =>
          JSON.parse(p.body).transactions as Array<
            Record<string, unknown> & { attributes?: Record<string, unknown> }
          >,
      )
      .filter((t) => t.operation === 'pageload');

  it('waits the grace period, then sends the pageload marked terminated_early, and tears down', async () => {
    const { scheduler, fire } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const client = await track(launch('tok', base({ carrier: {}, scheduler, transport })));
    const stopped = client.stop();
    await new Promise((r) => setTimeout(r, 0));
    expect(perfPosts).toHaveLength(0); // inside the window: nothing sent yet
    expect(client.getStatus()).toBe(BugseeStatus.Stopped); // the core stop is not delayed
    await fire(STOP_GRACE_MS);
    await stopped;
    const [txn] = pageloads(perfPosts);
    expect(txn?.attributes).toMatchObject({
      terminated_early: true,
      termination_reason: 'shutdown',
    });
    expect(txn?.endTimestampMs).toBeDefined();
  });

  it('stop twice sends one transaction, and each call answers within its own timeout', async () => {
    const { scheduler, fire } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const client = await track(launch('tok', base({ carrier: {}, scheduler, transport })));
    const first = client.stop();
    const repeat = client.stop(222); // bounded by ITS timeout, not the first call's grace wait
    await fire(222);
    expect(await repeat).toBe(false);
    await fire(STOP_GRACE_MS);
    expect(await first).toBe(true);
    expect(await client.stop()).toBe(true); // once settled, a repeat answers at once
    expect(pageloads(perfPosts)).toHaveLength(1);
  });

  it('a launch inside the window cancels the wait: the old transaction is sent once, now, by the old session', async () => {
    const carrier = {};
    const { scheduler } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const first = await track(launch('tok', base({ carrier, scheduler, transport })));
    const stopped = first.stop(); // grace timer never fires in this test
    const second = await track(launch('tok', base({ carrier, transport, scheduler })));
    await stopped; // settled by the launch's cancel, not by the timer
    expect(second).not.toBe(first); // the slot was free: a NEW client was built
    const old = pageloads(perfPosts).filter((t) => t.attributes?.terminated_early === true);
    expect(old).toHaveLength(1);
    // the new session owns its own, still in-flight pageload
    expect(second.ext('performance').getActiveSpan()).toBeDefined();
    expect(second.ext('performance').getActiveSpan()).not.toBe(
      first.ext('performance').getActiveSpan(),
    );
  });

  it('a launch after the window changes nothing for the finalized transaction', async () => {
    const carrier = {};
    const { scheduler, fire } = fakeScheduler();
    const { fn: transport, perfPosts } = recordingTransport();
    const first = await track(launch('tok', base({ carrier, scheduler, transport })));
    const stopped = first.stop();
    await fire(STOP_GRACE_MS);
    await stopped;
    await track(launch('tok', base({ carrier, transport, scheduler })));
    expect(
      pageloads(perfPosts).filter((t) => t.attributes?.terminated_early === true),
    ).toHaveLength(1);
  });

  it('relaunch() does not wait out the grace period: the old pageload is finalized at once and sent once', async () => {
    const carrier = {};
    const { scheduler } = fakeScheduler(); // the grace timer never fires here
    const { fn: transport, perfPosts } = recordingTransport();
    const first = await track(launch('tok', base({ carrier, scheduler, transport })));
    // Without the at-once finalize the relaunch sits out relaunch()'s own 5 s stop bound (the grace timer never fires here); the
    // 4 s race is far above the fast path's few ms yet below that bound, so it does not depend on machine speed.
    const settled = await Promise.race([
      relaunch(base({ carrier, scheduler, transport })),
      new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 4000)),
    ]);
    expect(settled).not.toBe('waited');
    const second = await track(settled as Bugsee);
    expect(second).not.toBe(first);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(
      pageloads(perfPosts).filter((t) => t.attributes?.terminated_early === true),
    ).toHaveLength(1);
  });

  it('stop() resolves true once the grace finalize and the core drain are done', async () => {
    const { scheduler, fire } = fakeScheduler();
    const client = await track(launch('tok', base({ carrier: {}, scheduler })));
    const stopped = client.stop();
    await fire(STOP_GRACE_MS);
    expect(await stopped).toBe(true);
  });

  it('a bounded stop(timeout) answers false at its deadline when the grace period outlasts it', async () => {
    const { scheduler, fire, intervals, cleared } = fakeScheduler();
    const client = await track(launch('tok', base({ carrier: {}, scheduler })));
    const stopped = client.stop(321);
    const deadline = intervals.find((i) => i.ms === 321);
    await fire(321); // the deadline passes before the grace timer would
    expect(await stopped).toBe(false);
    expect(cleared).toContain(deadline?.id); // the deadline tick does not re-fire
    await fire(STOP_GRACE_MS);
  });

  it('a bounded stop(timeout) that finishes in time answers true and clears its deadline timer', async () => {
    const { scheduler, fire, intervals, cleared } = fakeScheduler();
    const client = await track(launch('tok', base({ carrier: {}, scheduler })));
    const stopped = client.stop(321);
    await fire(STOP_GRACE_MS);
    expect(await stopped).toBe(true);
    const deadline = intervals.find((i) => i.ms === 321);
    expect(cleared).toContain(deadline?.id);
  });

  it.each([
    ['Infinity', Number.POSITIVE_INFINITY],
    ['2^31 (a timer would overflow and fire at once)', 2 ** 31],
    ['2^31 - 1', 2 ** 31 - 1],
  ])('stop(%s) is no bound at all (#603): it waits for the finalize', async (_n, value) => {
    const { scheduler, fire, intervals } = fakeScheduler();
    const client = await track(launch('tok', base({ carrier: {}, scheduler })));
    const armedBefore = intervals.length;
    const stopped = client.stop(value);
    // The only timer stop() arms is the finalize grace period: no deadline of any kind (not the raw value, not an
    // undefined / 0 / clamped one, which a real scheduler would fire at once) is armed for an unbounded timeout.
    expect(intervals.slice(armedBefore).map((i) => i.ms)).toEqual([STOP_GRACE_MS]);
    let settled = false;
    void stopped.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false); // not given up at once
    await fire(STOP_GRACE_MS);
    expect(await stopped).toBe(true);
  });

  it.each([
    ['NaN', Number.NaN],
    ['a negative value', -5],
  ])('stop(%s) is no wait at all (#603): its deadline is armed at 0 ms', async (_n, value) => {
    const { scheduler, fire, intervals } = fakeScheduler();
    const client = await track(launch('tok', base({ carrier: {}, scheduler })));
    const stopped = client.stop(value);
    expect(intervals.some((i) => Object.is(i.ms, value))).toBe(false); // the raw value never reaches a timer
    await fire(0);
    expect(await stopped).toBe(false);
    await fire(STOP_GRACE_MS);
  });

  it('a scheduler that cannot arm the stop(timeout) deadline leaves stop() unbounded, not rejected', async () => {
    const fake = fakeScheduler();
    let armed = false;
    const scheduler = {
      ...fake.scheduler,
      setInterval: (cb: () => void, ms: number) => {
        if (armed && ms === 321) throw new Error('deadline broke');
        return fake.scheduler.setInterval(cb, ms);
      },
    };
    const onError = vi.fn();
    const client = await track(launch('tok', base({ carrier: {}, scheduler, onError })));
    armed = true;
    const stopped = client.stop(321);
    await fake.fire(STOP_GRACE_MS);
    expect(await stopped).toBe(true);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'deadline broke' }));
    expect(fake.cleared).not.toContain(undefined); // no deadline timer was armed, so none is cleared
  });

  it('a scheduler whose clearInterval throws still lets a bounded stop(timeout) answer, at the deadline and when finished in time', async () => {
    const onError = vi.fn();
    for (const outcome of [false, true]) {
      const fake = fakeScheduler();
      let throwing = false;
      const scheduler = {
        ...fake.scheduler,
        clearInterval: (h: unknown) => {
          if (throwing && fake.intervals.find((i) => i.id === h)?.ms === 321)
            throw new Error('clear broke'); // only the deadline's
          fake.scheduler.clearInterval(h);
        },
      };
      const client = await track(launch('tok', base({ carrier: {}, scheduler, onError })));
      throwing = true;
      const stopped = client.stop(321);
      await fake.fire(outcome ? STOP_GRACE_MS : 321);
      expect(await stopped).toBe(outcome);
      throwing = false;
      if (!outcome) await fake.fire(STOP_GRACE_MS);
    }
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'clear broke' }));
  });

  it('a carrier that went hostile after launch makes stop() reject, never throw synchronously', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    const client = await launch('tok', base({ carrier: proxy })); // not tracked: its teardown stop() would reject too
    revoke();
    let result: Promise<boolean> | undefined;
    expect(() => {
      result = client.stop();
    }).not.toThrow();
    await expect(result).rejects.toThrow(TypeError);
  });
});
