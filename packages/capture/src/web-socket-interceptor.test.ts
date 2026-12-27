import { buildCrashJson, deferSdkProbes, type Interceptor } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  createWebSocketInterceptor,
  type WebSocketInterceptorOptions,
  type WebSocketTarget,
} from './web-socket-interceptor';

type WSCtor = new (url: string, protocols?: unknown) => unknown;

// A fresh fake WebSocket CLASS per call. Instances record sent frames + registered listeners; fire()
// dispatches an event. The interceptor subclasses this and wraps each instance's send.
function makeWS() {
  return class FakeWS {
    url: string;
    readonly sent: unknown[] = [];
    readonly #listeners = new Map<string, Array<(e: unknown) => void>>();
    constructor(url: string, _protocols?: unknown) {
      this.url = url;
    }
    send(data: unknown): void {
      this.sent.push(data);
    }
    addEventListener(type: string, listener: (e: unknown) => void): void {
      const arr = this.#listeners.get(type) ?? [];
      arr.push(listener);
      this.#listeners.set(type, arr);
    }
    fire(type: string, event?: unknown): void {
      for (const listener of this.#listeners.get(type) ?? []) {
        listener(event);
      }
    }
  };
}
type FakeWSInstance = InstanceType<ReturnType<typeof makeWS>>;

function setup(opts: Partial<WebSocketInterceptorOptions> = {}) {
  let current: WSCtor = makeWS() as unknown as WSCtor;
  const target: WebSocketTarget = {
    get: () => current as never,
    set: (ctor) => {
      current = ctor as unknown as WSCtor;
    },
  };
  const ic: Interceptor<Record<NetworkStage, NetworkEvent>> = createWebSocketInterceptor({
    now: () => 100,
    newId: () => 'w1',
    target,
    ...opts,
  });
  const events: Array<[NetworkStage, NetworkEvent]> = [];
  ic.onAny((stage, event) => events.push([stage, event])); // activate → replaces the ctor with the subclass
  const open = (url: string) => new current(url) as unknown as FakeWSInstance;
  return { target, events, open, ic };
}

describe('createWebSocketInterceptor — capture', () => {
  it('emits the full connection lifecycle: before → open → message(out/in) → close', () => {
    const { events, open } = setup();
    const ws = open('wss://x/');
    expect(events[0]?.[1]).toMatchObject({
      id: 'w1',
      sequence: 'w1',
      mechanism: 'ws',
      url: 'wss://x/',
      method: 'GET',
      type: 'before',
    });
    ws.fire('open');
    ws.send('hello'); // outbound
    ws.fire('message', { data: 'hi' }); // inbound
    ws.fire('close', { code: 1000, reason: 'bye' });
    expect(events.map(([s]) => s)).toEqual(['before', 'open', 'message', 'message', 'close']);
    expect(events[2]?.[1]).toMatchObject({ type: 'message', direction: 'out' });
    expect(events[3]?.[1]).toMatchObject({ type: 'message', direction: 'in' });
    expect(events[4]?.[1]).toMatchObject({ type: 'close', code: 1000, reason: 'bye' });
    expect(ws.sent).toEqual(['hello']); // send passed through to the original
  });

  it('emits an error event', () => {
    const { events, open } = setup();
    const ws = open('wss://x/');
    ws.fire('error');
    expect(events.map(([s]) => s)).toEqual(['before', 'error']);
    expect(events[1]?.[1]).toMatchObject({ type: 'error', customError: 'websocket error' });
  });

  it('omits code/reason on a close event that has none', () => {
    const { events, open } = setup();
    const ws = open('wss://x/');
    ws.fire('close', {});
    const close = events[1]?.[1];
    expect(close?.type).toBe('close');
    expect(close?.code).toBeUndefined();
    expect(close?.reason).toBeUndefined();
  });

  it('shares one id per connection and increments per connection (default counter)', () => {
    const { events, open } = setup({ newId: undefined });
    const a = open('wss://a/');
    a.send('1');
    const b = open('wss://b/');
    b.send('2');
    expect(events.map(([, e]) => e.id)).toEqual(['w1', 'w1', 'w2', 'w2']);
  });

  it('uses the default clock (Date.now) when none is injected', () => {
    const { events, open } = setup({ now: undefined });
    open('wss://x/');
    expect(events[0]?.[1].timestamp).toBeGreaterThan(0);
  });
});

describe('createWebSocketInterceptor — activation', () => {
  it('replaces the constructor on activate and restores it on the last unsubscribe', () => {
    let current: WSCtor = makeWS() as unknown as WSCtor;
    const original = current;
    const target: WebSocketTarget = {
      get: () => current as never,
      set: (ctor) => {
        current = ctor as unknown as WSCtor;
      },
    };
    const ic = createWebSocketInterceptor({ target });
    const off = ic.onAny(() => {});
    expect(current).not.toBe(original); // replaced with the wrapping subclass
    off();
    expect(current).toBe(original); // restored
  });

  it('is a safe no-op when the target has no WebSocket', () => {
    const ic = createWebSocketInterceptor({ target: { get: () => undefined, set: () => {} } });
    const off = ic.onAny(() => {});
    expect(() => off()).not.toThrow();
  });

  it('defaults to the global WebSocket target (no-op in a runtime without WebSocket)', () => {
    const slot = globalThis as unknown as { WebSocket?: unknown };
    const real = slot.WebSocket;
    slot.WebSocket = undefined;
    try {
      const ic = createWebSocketInterceptor();
      const off = ic.onAny(() => {});
      expect(() => off()).not.toThrow();
    } finally {
      slot.WebSocket = real;
    }
  });

  it('wraps and restores the global WebSocket when no target is given', () => {
    const slot = globalThis as unknown as { WebSocket?: unknown };
    const real = slot.WebSocket;
    const FakeWS = makeWS();
    slot.WebSocket = FakeWS;
    try {
      const ic = createWebSocketInterceptor();
      const off = ic.onAny(() => {}); // activate → globalWsTarget.set(wrapped)
      expect(slot.WebSocket).not.toBe(FakeWS); // global replaced
      off(); // deactivate → globalWsTarget.set(original)
      expect(slot.WebSocket).toBe(FakeWS); // restored
    } finally {
      slot.WebSocket = real;
    }
  });
});

// WAVE 5.2 — outbound WebSocket frames rendered as INCOMING.
//
// Android encodes the WebSocket sub-type in its own field and the viewer reads THAT, not our `direction`:
//
//     serializer.putKeyValue("event", webSocketEventType.getValue(), true);
//     enum WebSocketEventType { Create("create"), Open("open"), Send("send"),
//                               Message("message"), Close("close"), Error("error") }
//
// `Send` is an outbound frame and `Message` an inbound one — the direction IS the event name. This SDK
// emitted no `event` field at all, so every frame arrived indistinguishable and outbound traffic rendered
// as inbound. `direction` stays (it is the more explicit form and the JS side reads it); `event` is what
// makes the wire match every other Bugsee SDK.
describe('WebSocket frames carry Android’s `event` sub-type', () => {
  const frameOf = (events: Array<[NetworkStage, NetworkEvent]>, dir: string) =>
    events
      .filter(([st]) => st === 'message')
      .map(([, e]) => e)
      .find((e) => e.direction === dir);

  it('an OUTBOUND frame is `send`, not `message`', () => {
    const { events, open } = setup();
    const ws = open('wss://h/s');
    ws.send('hello');
    const frame = frameOf(events, 'out');
    expect(frame?.event).toBe('send');
  });

  it('an INBOUND frame is `message`', () => {
    const { events, open } = setup();
    const ws = open('wss://h/s');
    ws.fire('message');
    const frame = frameOf(events, 'in');
    expect(frame?.event).toBe('message');
  });

  it.each([
    ['open', 'open'],
    ['close', 'close'],
    ['error', 'error'],
  ])('the %s lifecycle event carries event=%s', (fire, expected) => {
    const { events, open } = setup();
    const ws = open('wss://h/s');
    ws.fire(fire, fire === 'close' ? { code: 1000, reason: 'bye' } : undefined);
    const e = events.find(([st]) => st === fire)?.[1];
    expect(e?.event).toBe(expected);
  });

  it('uses ONLY Android’s vocabulary', () => {
    // A value outside create|open|send|message|close|error is one the viewer cannot render.
    const ANDROID = new Set(['create', 'open', 'send', 'message', 'close', 'error']);
    const { events, open } = setup();
    const ws = open('wss://h/s');
    ws.fire('open');
    ws.send('x');
    ws.fire('message');
    ws.fire('close', { code: 1000, reason: 'bye' });
    for (const [, e] of events) {
      if (e.event !== undefined) expect(ANDROID.has(e.event)).toBe(true);
    }
  });
});

describe('createWebSocketInterceptor — a page library that wrapped over ours (#757)', () => {
  const make = () => {
    const Native = makeWS();
    let current: WSCtor = Native as unknown as WSCtor;
    const target: WebSocketTarget = {
      get: () => current as never,
      set: (ctor) => {
        current = ctor as unknown as WSCtor;
      },
    };
    const work = { ids: 0 };
    const ic = createWebSocketInterceptor({
      now: () => 1,
      newId: () => {
        work.ids++;
        return 'w';
      },
      target,
    });
    // A page library subclasses the installed constructor AFTER the SDK did.
    const pageWraps = () => {
      const Ours = current as unknown as new (url: string) => object;
      class Page extends Ours {}
      current = Page as unknown as WSCtor;
      return current;
    };
    const open = (url: string) => new current(url) as unknown as FakeWSInstance;
    const install = (ctor: WSCtor) => {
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
    (created as unknown as { fire(t: string): void }).fire('open');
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

describe('WebSocket: a wrapper probe taken later (#922)', () => {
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
