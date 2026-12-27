import { buildCrashJson, deferSdkProbes, type Interceptor } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  createWebTransportInterceptor,
  type WebTransportInterceptorOptions,
  type WebTransportTarget,
} from './web-transport-interceptor';

type WTCtor = new (url: string, options?: unknown) => unknown;

// A fresh fake WebTransport class per call, with ready/closed promises the test resolves or rejects.
function makeWT() {
  return class FakeWT {
    url: string;
    readonly ready: Promise<void>;
    readonly closed: Promise<void>;
    resolveReady!: () => void;
    rejectReady!: (reason?: unknown) => void;
    resolveClosed!: () => void;
    rejectClosed!: (reason?: unknown) => void;
    constructor(url: string, _options?: unknown) {
      this.url = url;
      this.ready = new Promise<void>((res, rej) => {
        this.resolveReady = res;
        this.rejectReady = rej;
      });
      this.closed = new Promise<void>((res, rej) => {
        this.resolveClosed = res;
        this.rejectClosed = rej;
      });
    }
  };
}
type FakeWTInstance = InstanceType<ReturnType<typeof makeWT>>;

function setup(opts: Partial<WebTransportInterceptorOptions> = {}) {
  let current: WTCtor = makeWT() as unknown as WTCtor;
  const target: WebTransportTarget = {
    get: () => current as never,
    set: (ctor) => {
      current = ctor as unknown as WTCtor;
    },
  };
  const ic: Interceptor<Record<NetworkStage, NetworkEvent>> = createWebTransportInterceptor({
    now: () => 100,
    newId: () => 't1',
    target,
    ...opts,
  });
  const events: Array<[NetworkStage, NetworkEvent]> = [];
  ic.onAny((stage, event) => events.push([stage, event]));
  const open = (url: string) => new current(url) as unknown as FakeWTInstance;
  return { events, open };
}

describe('createWebTransportInterceptor — capture', () => {
  it('emits before on construct and open when ready resolves', async () => {
    const { events, open } = setup();
    const wt = open('https://wt/');
    expect(events.map(([s]) => s)).toEqual(['before']);
    expect(events[0]?.[1]).toMatchObject({
      id: 't1',
      mechanism: 'webtransport',
      url: 'https://wt/',
      method: 'CONNECT',
      type: 'before',
    });
    wt.resolveReady();
    await wt.ready;
    expect(events.map(([s]) => s)).toEqual(['before', 'open']);
  });

  it('emits error when ready rejects', async () => {
    const { events, open } = setup();
    const wt = open('https://wt/');
    wt.rejectReady(new Error('fail'));
    await wt.ready.catch(() => {});
    expect(events.map(([s]) => s)).toEqual(['before', 'error']);
    expect(events[1]?.[1]).toMatchObject({ type: 'error', customError: 'webtransport failed' });
  });

  it('emits close when closed resolves', async () => {
    const { events, open } = setup();
    const wt = open('https://wt/');
    wt.resolveClosed();
    await wt.closed;
    expect(events.map(([s]) => s)).toEqual(['before', 'close']);
    expect(events[1]?.[1]).toMatchObject({ type: 'close' });
    expect(events[1]?.[1].reason).toBeUndefined();
  });

  it('emits close with a reason when closed rejects', async () => {
    const { events, open } = setup();
    const wt = open('https://wt/');
    wt.rejectClosed(new Error('boom'));
    await wt.closed.catch(() => {});
    expect(events.map(([s]) => s)).toEqual(['before', 'close']);
    expect(events[1]?.[1]).toMatchObject({ type: 'close', reason: 'error' });
  });

  it('shares one id per session and increments per session (default counter)', async () => {
    const { events, open } = setup({ newId: undefined });
    const a = open('https://a/');
    a.resolveReady();
    await a.ready;
    a.resolveClosed();
    await a.closed;
    const b = open('https://b/');
    b.resolveReady();
    await b.ready;
    expect(events.map(([, e]) => e.id)).toEqual(['t1', 't1', 't1', 't2', 't2']);
  });

  it('uses the default clock (Date.now) when none is injected', () => {
    const { events, open } = setup({ now: undefined });
    open('https://wt/');
    expect(events[0]?.[1].timestamp).toBeGreaterThan(0);
  });
});

describe('createWebTransportInterceptor — activation', () => {
  it('is a safe no-op when the target has no WebTransport', () => {
    const ic = createWebTransportInterceptor({ target: { get: () => undefined, set: () => {} } });
    const off = ic.onAny(() => {});
    expect(() => off()).not.toThrow();
  });

  it('wraps and restores the global WebTransport when no target is given', () => {
    const slot = globalThis as unknown as { WebTransport?: unknown };
    const real = slot.WebTransport;
    const FakeWT = makeWT();
    slot.WebTransport = FakeWT;
    try {
      const ic = createWebTransportInterceptor();
      const off = ic.onAny(() => {});
      expect(slot.WebTransport).not.toBe(FakeWT);
      off();
      expect(slot.WebTransport).toBe(FakeWT);
    } finally {
      slot.WebTransport = real;
    }
  });
});

describe('createWebTransportInterceptor — a page library that wrapped over ours (#757)', () => {
  const make = () => {
    const Native = makeWT();
    let current: WTCtor = Native as unknown as WTCtor;
    const target: WebTransportTarget = {
      get: () => current as never,
      set: (ctor) => {
        current = ctor as unknown as WTCtor;
      },
    };
    const work = { ids: 0 };
    const ic = createWebTransportInterceptor({
      now: () => 1,
      newId: () => {
        work.ids++;
        return 't';
      },
      target,
    });
    // A page library subclasses the installed constructor AFTER the SDK did.
    const pageWraps = () => {
      const Ours = current as unknown as new (url: string) => object;
      class Page extends Ours {}
      current = Page as unknown as WTCtor;
      return current;
    };
    const open = (url: string) => new current(url) as unknown as FakeWTInstance;
    const install = (ctor: WTCtor) => {
      current = ctor;
    };
    return { Native, ic, pageWraps, open, install, work, installed: () => current };
  };

  it('a release leaves the page constructor installed, and the page library keeps working', () => {
    const { Native, ic, pageWraps, open, installed } = make();
    const off = ic.onAny(() => undefined);
    const Page = pageWraps();
    off();
    expect(installed()).toBe(Page);
    expect(open('https://x/') instanceof Native).toBe(true);
  });

  it('what stays installed is inert: a connection made while released is not instrumented, not even after the next activation', () => {
    const { ic, pageWraps, open, work } = make();
    const off = ic.onAny(() => undefined);
    pageWraps();
    off();
    work.ids = 0;
    const created = open('https://x/released');
    expect(work.ids).toBe(0); // no id minted
    const events: string[] = [];
    ic.onAny((stage) => events.push(stage));
    (created as unknown as { resolveReady(): void }).resolveReady();
    expect(events).toEqual([]); // no listener was attached to it
  });

  it('the next activation re-adopts: one connection is captured once, and the page constructor stays installed', () => {
    const { ic, pageWraps, open, installed, work } = make();
    const off = ic.onAny(() => undefined);
    const Page = pageWraps();
    off();
    const events: string[] = [];
    const off2 = ic.onAny((stage) => events.push(stage));
    expect(installed()).toBe(Page); // not wrapped a second time
    work.ids = 0;
    const connection = open('https://x/');
    expect(work.ids).toBe(1); // instrumented exactly once
    expect(events).toEqual(['before']);
    void connection;
    off2();
    expect(installed()).toBe(Page);
  });

  it('a plain off/on/off cycle restores the native constructor every time', () => {
    const { Native, ic, installed } = make();
    for (let i = 0; i < 3; i++) {
      const off = ic.onAny(() => undefined);
      expect(installed()).not.toBe(Native);
      off();
      expect(installed()).toBe(Native);
    }
  });

  it('when the page unwraps itself the next release restores the native constructor', () => {
    const { Native, ic, pageWraps, install, installed } = make();
    const off = ic.onAny(() => undefined);
    const ours = installed();
    pageWraps();
    off();
    install(ours); // the page library removed its wrapper again
    const off2 = ic.onAny(() => undefined);
    expect(installed()).toBe(ours);
    off2();
    expect(installed()).toBe(Native);
  });
});

describe('WebTransport: a wrapper probe taken later (#922)', () => {
  it("emits nothing when whoever builds a crash takes it: the phantom call is not the application's", () => {
    let events: unknown[];
    deferSdkProbes();
    try {
      events = setup().events;
    } finally {
      deferSdkProbes(false);
    }
    buildCrashJson(new Error('x'));
    expect(events).toEqual([]);
  });
});
