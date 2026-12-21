import type { SystemEvent } from '@bugsee/capture';
import {
  type CaptureProviderInit,
  createCaptureAggregator,
  createCaptureExporter,
  createMemoryCaptureStore,
  createMultiKeyEmitter,
  createOperationDispatcher,
  createOptionsContainer,
  type MultiKeyEmitter,
} from '@bugsee/core';
import { BugseeOption, EventName, eventParamProblems } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createServiceWorkerProvider,
  createServiceWorkerSource,
  MESSAGE_ERROR_CAP,
  SERVICE_WORKER_EVENT_CAP,
} from './service-worker-source';

type Listener = (event: Event) => void;

/** A minimal EventTarget that counts live listeners. */
class FakeTarget {
  readonly listeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>();
  addEventListener(type: string, fn: Listener, capture = false): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), { fn, capture }]);
  }
  removeEventListener(type: string, fn: Listener, capture = false): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((l) => l.fn !== fn || l.capture !== capture),
    );
  }
  count(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }
  total(): number {
    let n = 0;
    for (const l of this.listeners.values()) n += l.length;
    return n;
  }
  fire(type: string, props: Record<string, unknown> = {}): void {
    for (const l of this.listeners.get(type) ?? [])
      l.fn({ type, isTrusted: true, ...props } as never);
  }
}

class FakeWorker extends FakeTarget {
  constructor(
    public scriptURL: string | undefined,
    public state = 'installing',
  ) {
    super();
  }
}
class FakeRegistration extends FakeTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active: FakeWorker | null = null;
}
class FakeContainer extends FakeTarget {
  controller: FakeWorker | null = null;
  registrations: FakeRegistration[] = [];
  getRegistrations: () => PromiseLike<FakeRegistration[]> = vi.fn(() =>
    Promise.resolve(this.registrations),
  );
  ready: Promise<FakeRegistration> | undefined;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function setup(
  opts: { container?: FakeContainer; onError?: (e: unknown) => void; noContainer?: boolean } = {},
) {
  const win = new FakeTarget();
  const container = opts.noContainer ? undefined : (opts.container ?? new FakeContainer());
  const src = createServiceWorkerSource({
    window: win as never,
    container: container as never,
    ...(opts.onError ? { onError: opts.onError } : {}),
  });
  const events: SystemEvent[] = [];
  const off = src.on('event', (e) => events.push(e));
  return { win, container, src, events, off };
}

describe('service-worker-source', () => {
  it('emits sw_controller_changed with the sanitized previous and new script URLs', async () => {
    const c = new FakeContainer();
    c.controller = new FakeWorker('https://a.test/sw-v1.js?token=SECRET#frag', 'activated');
    const { events } = setup({ container: c });
    c.controller = new FakeWorker('https://a.test/sw-v2.js?token=SECRET', 'activated');
    c.fire('controllerchange');
    expect(events).toHaveLength(1);
    expect(events[0]?.name).toBe(EventName.SW_CONTROLLER_CHANGED);
    const p = events[0]?.params as Record<string, string>;
    expect(p.scriptURL).toBe('https://a.test/sw-v2.js');
    expect(p.previousScriptURL).toBe('https://a.test/sw-v1.js');
    expect(JSON.stringify(p)).not.toContain('SECRET');
    expect(eventParamProblems(EventName.SW_CONTROLLER_CHANGED, p)).toEqual([]);
    // the new one becomes the previous of the next change
    c.controller = null;
    c.fire('controllerchange');
    const p2 = events[1]?.params as Record<string, string>;
    expect(p2.scriptURL).toBeUndefined();
    expect(p2.previousScriptURL).toContain('sw-v2.js');
    await flush();
  });

  it('strips userinfo, and omits an empty or non-string script address', () => {
    const c = new FakeContainer();
    const { events } = setup({ container: c });
    c.controller = new FakeWorker('https://user:pw@a.test/sw.js?x=1');
    c.fire('controllerchange');
    c.controller = new FakeWorker('');
    c.fire('controllerchange');
    c.controller = new FakeWorker(42 as never);
    c.fire('controllerchange');
    expect(events.map((e) => e.params)).toEqual([
      { scriptURL: 'https://a.test/sw.js' },
      { previousScriptURL: 'https://a.test/sw.js' },
      {},
    ]);
  });

  it('strips everything up to the last @ of the authority', () => {
    const c = new FakeContainer();
    const { events } = setup({ container: c });
    c.controller = new FakeWorker('https://u@x:p@a.test/sw.js');
    c.fire('controllerchange');
    expect(events[0]?.params).toEqual({ scriptURL: 'https://a.test/sw.js' });
  });

  it('drops a fragment even without a query, and skips a non-object registration without losing the rest', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    c.registrations = [null as never, 1 as never, reg];
    const { events } = setup({ container: c });
    await flush();
    expect(reg.count('updatefound')).toBe(1);
    c.controller = new FakeWorker('https://a.test/sw.js#tok');
    c.fire('controllerchange');
    expect(events[0]?.params).toEqual({ scriptURL: 'https://a.test/sw.js' });
  });

  it('ignores a non-object installing worker instead of throwing into the dispatch', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    c.registrations = [reg];
    const { events } = setup({ container: c });
    await flush();
    (reg as { installing: unknown }).installing = 'not-a-worker';
    expect(() => reg.fire('updatefound')).not.toThrow();
    expect(events.map((e) => e.name)).toEqual([EventName.SW_UPDATE_FOUND]);
  });

  it('omits previousScriptURL when the page was not controlled', () => {
    const c = new FakeContainer();
    const { events } = setup({ container: c });
    c.controller = new FakeWorker('https://a.test/sw.js');
    c.fire('controllerchange');
    expect(events[0]?.params).toEqual({ scriptURL: expect.stringContaining('/sw.js') });
  });

  it('reports updatefound then each statechange of the installing worker', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    c.registrations = [reg];
    const { events } = setup({ container: c });
    await flush();
    const w = new FakeWorker('https://a.test/sw.js?v=1');
    reg.installing = w;
    reg.fire('updatefound');
    for (const state of ['installed', 'activating', 'activated', 'redundant']) {
      w.state = state;
      w.fire('statechange');
    }
    expect(events.map((e) => e.name)).toEqual([
      EventName.SW_UPDATE_FOUND,
      EventName.SW_STATE_CHANGED,
      EventName.SW_STATE_CHANGED,
      EventName.SW_STATE_CHANGED,
      EventName.SW_STATE_CHANGED,
    ]);
    expect(events.slice(1).map((e) => (e.params as { state: string }).state)).toEqual([
      'installed',
      'activating',
      'activated',
      'redundant',
    ]);
    for (const e of events) {
      expect(eventParamProblems(e.name, e.params as never)).toEqual([]);
      expect(JSON.stringify(e.params)).not.toContain('v=1');
    }
    expect(events[0]?.params).toEqual({ scriptURL: 'https://a.test/sw.js' });
  });

  it('updatefound without a readable installing worker carries no scriptURL', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    c.registrations = [reg];
    const { events } = setup({ container: c });
    await flush();
    reg.fire('updatefound');
    expect(events).toEqual([{ name: EventName.SW_UPDATE_FOUND, params: {} }]);
  });

  it('watches workers that already exist (waiting becomes activating) and ignores unknown states', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    const waiting = new FakeWorker('https://a.test/w.js', 'installed');
    const noUrl = new FakeWorker(undefined, 'activated');
    reg.waiting = waiting;
    reg.active = noUrl;
    c.registrations = [reg];
    const { events } = setup({ container: c });
    await flush();
    waiting.state = 'activating';
    waiting.fire('statechange');
    waiting.state = 'installing'; // not an observable change: never reported
    waiting.fire('statechange');
    waiting.state = 'parsed';
    waiting.fire('statechange');
    noUrl.state = 'redundant';
    noUrl.fire('statechange');
    expect(events.map((e) => e.params)).toEqual([
      { state: 'activating', scriptURL: expect.stringContaining('/w.js') },
      { state: 'redundant' },
    ]);
  });

  it('attaches once per registration and worker even when scanned repeatedly', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    const w = new FakeWorker('https://a.test/sw.js');
    reg.installing = w;
    c.registrations = [reg];
    const { events } = setup({ container: c });
    await flush();
    c.fire('controllerchange');
    await flush();
    expect(reg.count('updatefound')).toBe(1);
    expect(w.count('statechange')).toBe(1);
    // updatefound for a worker the scan already watches does not attach a second listener
    reg.fire('updatefound');
    expect(w.count('statechange')).toBe(1);
    w.state = 'installed';
    w.fire('statechange');
    expect(events.filter((e) => e.name === EventName.SW_STATE_CHANGED)).toHaveLength(1);
  });

  it('picks up a registration the app creates later through ready', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    c.ready = Promise.resolve(reg);
    const { events } = setup({ container: c });
    await flush();
    expect(reg.count('updatefound')).toBe(1);
    reg.installing = new FakeWorker('https://a.test/sw.js');
    reg.fire('updatefound');
    expect(events[0]?.name).toBe(EventName.SW_UPDATE_FOUND);
  });

  it('reports messageerror on window and on the container: origin only, never the data', () => {
    const { win, container, events } = setup();
    win.fire('messageerror', {
      origin: 'https://other.test',
      data: 'SECRET-DATA',
      source: {},
      ports: [{}],
    });
    container?.fire('messageerror', { origin: 'https://a.test/path?q=SECRET' });
    container?.fire('messageerror', { origin: '' });
    container?.fire('messageerror', { origin: 'null' });
    expect(events.map((e) => e.params)).toEqual([
      { target: 'window', origin: 'https://other.test' },
      { target: 'service_worker', origin: expect.stringContaining('https://a.test') },
      { target: 'service_worker' },
      { target: 'service_worker' },
    ]);
    expect(JSON.stringify(events)).not.toContain('SECRET');
    for (const e of events) {
      expect(eventParamProblems(e.name, e.params as never)).toEqual([]);
    }
  });

  it('never reads message data, source or ports', () => {
    const { win, events } = setup();
    const touched: string[] = [];
    const evt: Record<string, unknown> = { isTrusted: true, origin: 'https://x.test' };
    for (const k of ['data', 'source', 'ports']) {
      Object.defineProperty(evt, k, {
        get() {
          touched.push(k);
          return null;
        },
      });
    }
    win.listeners.get('messageerror')?.[0]?.fn(evt as never);
    expect(events).toHaveLength(1);
    expect(touched).toEqual([]);
  });

  it('ignores a script-dispatched (untrusted) messageerror', () => {
    const { win, events } = setup();
    win.fire('messageerror', { isTrusted: false, origin: 'https://x.test' });
    expect(events).toEqual([]);
  });

  it('the three sw_* events share one cap', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    const w = new FakeWorker('https://a.test/sw.js');
    reg.installing = w;
    c.registrations = [reg];
    const { events } = setup({ container: c });
    await flush();
    for (let i = 0; i < SERVICE_WORKER_EVENT_CAP; i++) c.fire('controllerchange');
    events.length = 0;
    reg.fire('updatefound');
    w.state = 'activated';
    w.fire('statechange');
    c.fire('controllerchange');
    expect(events).toEqual([]);
  });

  it('untrusted messageerror events do not use up the cap', () => {
    const { win, events } = setup();
    for (let i = 0; i < MESSAGE_ERROR_CAP; i++) win.fire('messageerror', { isTrusted: false });
    win.fire('messageerror', { origin: 'https://x.test' });
    expect(events.map((e) => e.params)).toEqual([{ target: 'window', origin: 'https://x.test' }]);
  });

  it('caps messageerror events and service-worker events per activation, then resets on reactivation', () => {
    const c = new FakeContainer();
    const { win, events, off, src } = setup({ container: c });
    for (let i = 0; i < MESSAGE_ERROR_CAP + 5; i++) win.fire('messageerror', {});
    expect(events).toHaveLength(MESSAGE_ERROR_CAP);
    events.length = 0;
    for (let i = 0; i < SERVICE_WORKER_EVENT_CAP + 5; i++) c.fire('controllerchange');
    expect(events).toHaveLength(SERVICE_WORKER_EVENT_CAP);
    off();
    events.length = 0;
    src.on('event', (e) => events.push(e));
    c.fire('controllerchange');
    expect(events).toHaveLength(1);
    win.fire('messageerror', {});
    expect(events).toHaveLength(2);
  });

  it('removes every listener on deactivate and ignores a scan that resolves afterwards', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    reg.installing = new FakeWorker('https://a.test/sw.js');
    c.registrations = [reg];
    const { win, container, off } = setup({ container: c });
    off();
    await flush();
    expect(reg.total()).toBe(0);
    expect(win.total()).toBe(0);
    expect(container?.total()).toBe(0);
  });

  it('re-attaches to the same registration and worker after a stop and restart', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    const w = new FakeWorker('https://a.test/sw.js');
    reg.installing = w;
    c.registrations = [reg];
    const { off, src } = setup({ container: c });
    await flush();
    off();
    const again: SystemEvent[] = [];
    src.on('event', (e) => again.push(e));
    await flush();
    expect(reg.count('updatefound')).toBe(1);
    expect(w.count('statechange')).toBe(1);
  });

  it('removes registration and worker listeners it attached', async () => {
    const c = new FakeContainer();
    const reg = new FakeRegistration();
    const w = new FakeWorker('https://a.test/sw.js');
    reg.installing = w;
    c.registrations = [reg];
    const { off } = setup({ container: c });
    await flush();
    expect(reg.total() + w.total()).toBe(2);
    off();
    expect(reg.total() + w.total()).toBe(0);
  });

  it('listens for window messageerror in the capture phase', () => {
    const { win } = setup();
    expect(win.listeners.get('messageerror')?.map((l) => l.capture)).toEqual([true]);
  });

  it('rescans on controllerchange and picks up a registration created after start', async () => {
    const c = new FakeContainer();
    const { events } = setup({ container: c });
    await flush();
    const reg = new FakeRegistration();
    c.registrations = [reg];
    c.fire('controllerchange');
    await flush();
    expect(reg.count('updatefound')).toBe(1);
    reg.installing = new FakeWorker('https://a.test/sw.js');
    reg.fire('updatefound');
    expect(events.at(-1)?.name).toBe(EventName.SW_UPDATE_FOUND);
  });

  it('reports a non-thenable getRegistrations result and a throwing listener registration without throwing', async () => {
    const errors: unknown[] = [];
    const c = new FakeContainer();
    c.getRegistrations = (() => ({
      // biome-ignore lint/suspicious/noThenProperty: the test needs a hostile thenable
      get then(): never {
        throw new Error('then');
      },
    })) as never;
    const { win } = setup({ container: c, onError: (e) => errors.push(e) });
    expect(errors.map((e) => (e as Error).message)).toEqual(['then']);
    expect(win.count('messageerror')).toBe(1);
    const c2 = new FakeContainer();
    c2.addEventListener = () => {
      throw new Error('add');
    };
    const e2: unknown[] = [];
    const w2 = setup({ container: c2, onError: (e) => e2.push(e) });
    expect(e2.length).toBeGreaterThan(0);
    // the window listener installed before the container's is still removed on stop
    w2.off();
    expect(w2.win.total()).toBe(0);
    await flush();
  });

  it('observes only window when there is no service worker container', () => {
    const { win, events } = setup({ noContainer: true });
    expect(win.count('messageerror')).toBe(1);
    win.fire('messageerror', { origin: 'https://x.test' });
    expect(events).toHaveLength(1);
  });

  it('does nothing without a window or a container, and reports no error', () => {
    const errors: unknown[] = [];
    const src = createServiceWorkerSource({
      window: undefined,
      container: undefined,
      onError: (e) => errors.push(e),
    });
    const events: SystemEvent[] = [];
    const off = src.on('event', (e) => events.push(e));
    off();
    expect(events).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('reads the container from window.navigator.serviceWorker by default', () => {
    const c = new FakeContainer();
    const win = Object.assign(new FakeTarget(), { navigator: { serviceWorker: c } });
    const src = createServiceWorkerSource({ window: win as never });
    src.on('event', () => undefined);
    expect(c.count('controllerchange')).toBe(1);
  });

  it('falls back to the host window when none is injected', () => {
    const listeners: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: (type: string) => listeners.push(type),
      removeEventListener: () => undefined,
    });
    try {
      const src = createServiceWorkerSource();
      const off = src.on('event', () => undefined);
      off();
      expect(listeners).toEqual(['messageerror']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports a rejected scan and a hostile registration without throwing into the app', async () => {
    const errors: unknown[] = [];
    const c = new FakeContainer();
    c.getRegistrations = vi.fn(() => Promise.reject(new Error('boom')));
    c.ready = Promise.reject(new Error('ready-boom'));
    setup({ container: c, onError: (e) => errors.push(e) });
    await flush();
    expect(errors.map((e) => (e as Error).message)).toEqual(['boom', 'ready-boom']);
  });

  it('reports a throwing attach and a throwing getRegistrations call', async () => {
    const errors: unknown[] = [];
    const c = new FakeContainer();
    const bad = new FakeRegistration();
    bad.addEventListener = () => {
      throw new Error('attach');
    };
    c.registrations = [bad];
    setup({ container: c, onError: (e) => errors.push(e) });
    await flush();
    expect(errors.map((e) => (e as Error).message)).toEqual(['attach']);
    const c2 = new FakeContainer();
    c2.getRegistrations = () => {
      throw new Error('sync');
    };
    setup({ container: c2, onError: (e) => errors.push(e) });
    expect(errors.map((e) => (e as Error).message)).toContain('sync');
  });

  it('reports a getRegistrations result that is not iterable', async () => {
    const errors: unknown[] = [];
    const c = new FakeContainer();
    c.getRegistrations = (() => Promise.resolve(5)) as never;
    setup({ container: c, onError: (e) => errors.push(e) });
    await flush();
    expect(errors).toHaveLength(1);
  });

  it('survives a throwing error reporter', async () => {
    const c = new FakeContainer();
    c.getRegistrations = () => Promise.reject(new Error('x'));
    setup({
      container: c,
      onError: () => {
        throw new Error('reporter');
      },
    });
    await expect(flush()).resolves.toBeUndefined();
  });

  it('reads hostile worker and event properties through the guard', () => {
    const errors: unknown[] = [];
    const c = new FakeContainer();
    const { win, events } = setup({ container: c, onError: (e) => errors.push(e) });
    c.controller = {
      get scriptURL(): string {
        throw new Error('url');
      },
    } as never;
    c.fire('controllerchange');
    expect(events[0]?.params).toEqual({});
    events.length = 0;
    win.listeners.get('messageerror')?.[0]?.fn({
      get isTrusted(): boolean {
        throw new Error('trusted');
      },
    } as never);
    expect(errors.map((e) => (e as Error).message)).toEqual(['url', 'trusted']);
    // an unreadable `isTrusted` is not `false`: the failure is still recorded, origin-less
    expect(events.map((e) => e.params)).toEqual([{ target: 'window' }]);
  });
});

describe('createServiceWorkerProvider', () => {
  const mk = () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const init: CaptureProviderInit = {
      operations: createOperationDispatcher(),
      captureAggregator: createCaptureAggregator(store),
    };
    const source: MultiKeyEmitter<{ event: SystemEvent }> = createMultiKeyEmitter();
    const drain = async () =>
      (await createCaptureExporter(store).drain()).get('events.system')?.map((e) => e.data);
    return { init, source, drain };
  };

  it('has its own name and is gated by captureSystemEvents', () => {
    const p = createServiceWorkerProvider(mk().source as never);
    expect(p.name).toBe('events.system.service-worker');
    expect(p.controllingOption).toBe(BugseeOption.CaptureSystemEvents);
  });

  it('captures source events as events.system entries, and stops on stop()', async () => {
    const { init, source, drain } = mk();
    const p = createServiceWorkerProvider(source as never, () => 7);
    p.init(init);
    p.start(createOptionsContainer());
    source.emit('event', { name: EventName.SW_UPDATE_FOUND });
    source.emit('event', { name: EventName.SW_STATE_CHANGED, params: { state: 'activated' } });
    p.stop();
    source.emit('event', { name: EventName.SW_UPDATE_FOUND });
    expect(await drain()).toEqual([
      { timestamp: 7, name: 'sw_update_found' },
      { timestamp: 7, name: 'sw_state_changed', params: { state: 'activated' } },
    ]);
  });

  it('stamps the wall clock by default', async () => {
    const { init, source, drain } = mk();
    const p = createServiceWorkerProvider(source as never);
    p.init(init);
    p.start(createOptionsContainer());
    const before = Date.now();
    source.emit('event', { name: EventName.SW_UPDATE_FOUND });
    const [entry] = (await drain()) as Array<{ timestamp: number }>;
    expect(entry?.timestamp).toBeGreaterThanOrEqual(before);
  });
});

describe('service-worker-source: quiet and contained failures', () => {
  it('a page without service worker support, or with a bare container, reports nothing to onError', async () => {
    const errors: unknown[] = [];
    const onError = (e: unknown) => errors.push(e);
    const none = setup({ noContainer: true, onError });
    none.win.fire('messageerror', {});
    const bare = new FakeContainer();
    (bare as { getRegistrations?: unknown }).getRegistrations = undefined;
    const withBare = setup({ container: bare, onError });
    withBare.container?.fire('controllerchange');
    const reg = new FakeRegistration();
    const c = new FakeContainer();
    c.registrations = [reg];
    const full = setup({ container: c, onError });
    await flush();
    (reg as { installing: unknown }).installing = undefined;
    reg.fire('updatefound');
    expect(errors).toEqual([]);
    expect(full.events.map((e) => e.name)).toEqual([EventName.SW_UPDATE_FOUND]);
  });

  it('a throwing event subscriber is reported to onError, and a throwing reporter is absorbed', () => {
    const errors: unknown[] = [];
    const w = new FakeTarget();
    const src = createServiceWorkerSource({
      window: w as never,
      container: undefined,
      onError: (e) => errors.push(e),
    });
    src.on('event', () => {
      throw new Error('subscriber');
    });
    w.fire('messageerror', {});
    expect(errors.map((e) => (e as Error).message)).toEqual(['subscriber']);
    const w2 = new FakeTarget();
    const src2 = createServiceWorkerSource({
      window: w2 as never,
      container: undefined,
      onError: () => {
        throw new Error('reporter');
      },
    });
    src2.on('event', () => {
      throw new Error('subscriber');
    });
    expect(() => w2.fire('messageerror', {})).not.toThrow();
  });

  it('a throwing removeEventListener does not keep the other listeners attached, and is reported', () => {
    const errors: unknown[] = [];
    const c = new FakeContainer();
    c.removeEventListener = () => {
      throw new Error('remove');
    };
    const { win, off } = setup({ container: c, onError: (e) => errors.push(e) });
    expect(() => off()).not.toThrow();
    expect(win.total()).toBe(0);
    expect(errors.length).toBeGreaterThan(0);
    expect((errors[0] as Error).message).toBe('remove');
  });

  it('an explicit undefined window means none, never the host global', () => {
    const listeners: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: (type: string) => listeners.push(type),
      removeEventListener: () => undefined,
      navigator: { serviceWorker: new FakeContainer() },
    });
    try {
      const src = createServiceWorkerSource({ window: undefined });
      src.on('event', () => undefined);
      expect(listeners).toEqual([]);
      // an explicit undefined container is "none", never window.navigator.serviceWorker
      const holder = new FakeContainer();
      const w = Object.assign(new FakeTarget(), { navigator: { serviceWorker: holder } });
      const src2 = createServiceWorkerSource({ window: w as never, container: undefined });
      src2.on('event', () => undefined);
      expect(holder.total()).toBe(0);
      expect(w.count('messageerror')).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
