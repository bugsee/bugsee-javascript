import type { Interceptor } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  createXhrInterceptor,
  type XhrInterceptorOptions,
  type XhrTarget,
} from './xhr-interceptor';

// A fresh fake XMLHttpRequest CLASS per call, so prototype-patching in one test never leaks to another.
function makeXhr() {
  return class FakeXhr {
    status = 0;
    statusText = '';
    responseHeaders = '';
    responseType = '';
    responseText = '';
    response: unknown = undefined;
    readonly opened: Array<{ method: string; url: string }> = [];
    readonly sent: unknown[] = [];
    readonly reqHeaders: Record<string, string> = {};
    readonly #listeners = new Map<string, Array<() => void>>();
    open(method: string, url: string): void {
      this.opened.push({ method, url });
    }
    send(body?: unknown): void {
      this.sent.push(body);
    }
    setRequestHeader(name: string, value: string): void {
      this.reqHeaders[name] = value;
    }
    addEventListener(type: string, listener: () => void): void {
      const arr = this.#listeners.get(type) ?? [];
      arr.push(listener);
      this.#listeners.set(type, arr);
    }
    getAllResponseHeaders(): string {
      return this.responseHeaders;
    }
    fire(type: string): void {
      for (const listener of this.#listeners.get(type) ?? []) {
        listener();
      }
    }
  };
}

function setup(opts: Partial<XhrInterceptorOptions> = {}) {
  const Xhr = makeXhr();
  const target: XhrTarget = { get: () => Xhr };
  const ic: Interceptor<Record<NetworkStage, NetworkEvent>> = createXhrInterceptor({
    now: () => 100,
    newId: () => 'x1',
    target,
    ...opts,
  });
  const events: Array<[NetworkStage, NetworkEvent]> = [];
  ic.onAny((stage, event) => events.push([stage, event])); // activate → patches Xhr.prototype
  return { Xhr, ic, events };
}

// Round 22: the send wrapper read the body (`instanceof URLSearchParams`, `String(body)`) before calling the real send, and the 'load'
// listener read the response unguarded: a body whose toString throws made `xhr.send()` throw from SDK code (the request never went),
// and an unreadable response threw out of the listener (on a real XHR: a crash the SDK would report as the application's).
describe('createXhrInterceptor — hostile application values (round 22)', () => {
  it('a body the SDK cannot read is still SENT; the capture says cant_read_data', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('post', 'https://api/x');
    // capture's tsconfig carries no DOM types: the runtime's URLSearchParams, typed here
    const { URLSearchParams: Params } = globalThis as unknown as {
      URLSearchParams: new (init: string) => object;
    };
    const body = Object.defineProperty(new Params('a=1'), 'toString', {
      value: () => {
        throw new Error('toString');
      },
    });
    expect(() => xhr.send(body)).not.toThrow();
    expect(xhr.sent).toEqual([body]);
    expect(events[0]?.[1].custom).toMatchObject({ no_body_reason: 'cant_read_data' });
  });

  it('a response the SDK cannot read: the load listener never throws, the request is uncaptured', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('get', 'https://api/x');
    xhr.send();
    Object.defineProperty(xhr, 'responseText', {
      get() {
        throw new Error('responseText getter');
      },
    });
    expect(() => xhr.fire('load')).not.toThrow();
    expect(events.map(([s]) => s)).toEqual(['before']);
  });
});

describe('createXhrInterceptor — capture', () => {
  it('coerces a non-string header value, and still sends the caller’s own value', () => {
    // `setRequestHeader('X-Count', 42)` is ordinary JS — the browser coerces it. This interceptor stored it
    // RAW where its fetch and node:http siblings both String()-coerce, so a number reached the sanitizer,
    // `redactShapes` threw on `.replace`, the emitter swallowed the throw, and the entry's whole `before`
    // stage — request headers and request body — disappeared from the report with no diagnostic.
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('post', 'https://api/x');
    (xhr as unknown as { setRequestHeader: (n: string, v: unknown) => void }).setRequestHeader(
      'X-Count',
      42,
    );
    xhr.send('payload');
    const captured = events[0]?.[1] as { custom?: { headers?: Record<string, unknown> } };
    expect(captured.custom?.headers?.['X-Count']).toBe('42');
    // Passthrough is untouched: an interceptor must not alter what the application actually sent.
    expect(xhr.reqHeaders['X-Count']).toBe(42);
  });

  it('emits before then complete on load (method upcased, req+resp headers, passthrough)', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('get', 'https://api/x');
    xhr.setRequestHeader('authorization', 'secret');
    xhr.send('payload');
    xhr.status = 200;
    xhr.statusText = 'OK';
    xhr.responseHeaders = 'content-type: application/json\r\nx-a: b\r\n';
    xhr.responseText = '{"ok":true}';
    xhr.fire('load');
    expect(events.map(([s]) => s)).toEqual(['before', 'complete']);
    expect(events[0]?.[1]).toMatchObject({
      id: 'x1',
      sequence: 'x1',
      mechanism: 'xhr',
      url: 'https://api/x',
      method: 'GET',
      type: 'before',
    });
    // request body captured + implied Content-Type synthesized (caller set none)
    expect(events[0]?.[1].custom?.headers).toEqual({
      authorization: 'secret',
      'content-type': 'text/plain;charset=UTF-8',
    });
    expect(events[0]?.[1].custom?.body).toBe('payload');
    expect(events[1]?.[1]).toMatchObject({ type: 'complete', status: 200, statusText: 'OK' });
    expect(events[1]?.[1].custom?.headers).toEqual({
      'content-type': 'application/json',
      'x-a': 'b',
    });
    expect(events[1]?.[1].custom?.body).toBe('{"ok":true}'); // response body captured (responseText)
    // original methods were called through
    expect(xhr.opened).toEqual([{ method: 'get', url: 'https://api/x' }]);
    expect(xhr.sent).toEqual(['payload']);
    expect(xhr.reqHeaders).toEqual({ authorization: 'secret' });
  });

  it('emits error on a network error, timeout, and a separate abort stage', () => {
    const error = setup();
    const e1 = new error.Xhr();
    e1.open('GET', 'u');
    e1.send();
    e1.fire('error');
    expect(error.events.map(([s]) => s)).toEqual(['before', 'error']);
    expect(error.events[1]?.[1]).toMatchObject({ type: 'error', customError: 'network error' });

    const timeout = setup();
    const e2 = new timeout.Xhr();
    e2.open('GET', 'u');
    e2.send();
    e2.fire('timeout');
    expect(timeout.events[1]?.[1]).toMatchObject({ type: 'error', customError: 'timeout' });

    const abort = setup();
    const e3 = new abort.Xhr();
    e3.open('GET', 'u');
    e3.send();
    e3.fire('abort');
    expect(abort.events.map(([s]) => s)).toEqual(['before', 'abort']);
    expect(abort.events[1]?.[1]).toMatchObject({ type: 'abort', customError: 'aborted' });
  });

  it('shares one id+sequence across a request and increments per request (default counter)', () => {
    const { Xhr, events } = setup({ newId: undefined });
    const a = new Xhr();
    a.open('GET', 'a');
    a.send();
    a.fire('load');
    const b = new Xhr();
    b.open('GET', 'b');
    b.send();
    b.fire('load');
    expect(events.map(([, e]) => e.id)).toEqual(['x1', 'x1', 'x2', 'x2']);
  });

  it('uses the default clock (Date.now) when none is injected', () => {
    const { Xhr, events } = setup({ now: undefined });
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.fire('load');
    expect(events[1]?.[1].timestamp).toBeGreaterThan(0); // Date.now() was used
  });

  it('parses response headers, skipping blank/malformed lines', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseHeaders = 'content-type: text/plain\r\nmalformed-no-colon\r\n\r\n';
    xhr.fire('load');
    expect(events[1]?.[1].custom?.headers).toEqual({ 'content-type': 'text/plain' });
  });
});

describe('createXhrInterceptor — body capture', () => {
  const before = (events: Array<[NetworkStage, NetworkEvent]>) => events[0]?.[1].custom ?? {};
  const complete = (events: Array<[NetworkStage, NetworkEvent]>) =>
    events.find(([s]) => s === 'complete')?.[1].custom ?? {};

  it('captures a URLSearchParams request body + synthesizes the form Content-Type', () => {
    const USP = (
      globalThis as unknown as { URLSearchParams: new (i: Record<string, string>) => object }
    ).URLSearchParams;
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('POST', 'u');
    xhr.send(new USP({ a: '1', b: '2' }));
    expect(before(events).body).toBe('a=1&b=2');
    expect(before(events).headers).toEqual({
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
    });
  });

  it('does not override a Content-Type the caller already set', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('POST', 'u');
    xhr.setRequestHeader('Content-Type', 'app/custom');
    xhr.send('x');
    expect(before(events).headers).toEqual({ 'Content-Type': 'app/custom' });
    expect(before(events).body).toBe('x');
  });

  it('omits the request body keys when there is no body', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    expect('body' in before(events)).toBe(false);
    expect('no_body_reason' in before(events)).toBe(false);
  });

  it('records cant_read_data for a non-sync-readable request body', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('POST', 'u');
    xhr.send(new Uint8Array([1, 2, 3]));
    expect(before(events).no_body_reason).toBe('cant_read_data');
    expect('body' in before(events)).toBe(false);
  });

  it('captures a text response body (responseType "text")', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseType = 'text';
    xhr.responseText = 'hello world';
    xhr.fire('load');
    expect(complete(events).body).toBe('hello world');
    expect('no_body_reason' in complete(events)).toBe(false);
  });

  it('captures a json response body by re-serializing the parsed response', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseType = 'json';
    xhr.response = { a: 1, b: 'x' };
    xhr.fire('load');
    expect(complete(events).body).toBe('{"a":1,"b":"x"}');
  });

  it('records cant_read_data for a json response that is not serializable (circular)', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseType = 'json';
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    xhr.response = circular;
    xhr.fire('load');
    expect(complete(events).no_body_reason).toBe('cant_read_data');
  });

  it('records cant_read_data for a json response of undefined', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseType = 'json';
    xhr.response = undefined;
    xhr.fire('load');
    expect(complete(events).no_body_reason).toBe('cant_read_data');
  });

  it('records cant_read_data for a binary/document responseType (arraybuffer)', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseType = 'arraybuffer';
    xhr.fire('load');
    expect(complete(events).no_body_reason).toBe('cant_read_data');
    expect('body' in complete(events)).toBe(false);
  });

  it('drops an over-cap response body as size_too_large', () => {
    const { Xhr, events } = setup({ maxBodyBytes: 5 });
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseText = 'way too long';
    xhr.fire('load');
    expect(complete(events).no_body_reason).toBe('size_too_large');
    expect('body' in complete(events)).toBe(false);
  });

  it('does not read the response body when captureBodies is off', () => {
    const { Xhr, events } = setup({ captureBodies: false });
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.send();
    xhr.responseText = 'secret response';
    xhr.fire('load');
    expect('body' in complete(events)).toBe(false);
    expect('no_body_reason' in complete(events)).toBe(false);
  });
});

describe('createXhrInterceptor — self-isolation & edges', () => {
  it('skips the SDK own requests (X-Bugsee-Internal) but still sends', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.open('GET', 'u');
    xhr.setRequestHeader('X-Bugsee-Internal', '1');
    xhr.send('b');
    expect(xhr.sent).toEqual(['b']); // original send still called
    xhr.fire('load'); // no capture listeners attached
    expect(events).toEqual([]);
  });

  it('send without a prior open just calls through (no before)', () => {
    const { Xhr, events } = setup();
    const xhr = new Xhr();
    xhr.send('b');
    expect(events).toEqual([]);
    expect(xhr.sent).toEqual(['b']);
  });

  it('setRequestHeader without a prior open just calls through', () => {
    const { Xhr } = setup();
    const xhr = new Xhr();
    xhr.setRequestHeader('a', 'b');
    expect(xhr.reqHeaders).toEqual({ a: 'b' });
  });
});

describe('createXhrInterceptor — activation', () => {
  it('patches the prototype on activate and restores it on the last unsubscribe', () => {
    const Xhr = makeXhr();
    const origOpen = Xhr.prototype.open;
    const origSend = Xhr.prototype.send;
    const ic = createXhrInterceptor({ target: { get: () => Xhr } });
    const off = ic.onAny(() => {});
    expect(Xhr.prototype.open).not.toBe(origOpen);
    expect(Xhr.prototype.send).not.toBe(origSend);
    off();
    expect(Xhr.prototype.open).toBe(origOpen);
    expect(Xhr.prototype.send).toBe(origSend);
  });

  it('is a safe no-op when the target has no XMLHttpRequest', () => {
    const ic = createXhrInterceptor({ target: { get: () => undefined } });
    const off = ic.onAny(() => {});
    expect(() => off()).not.toThrow(); // activate + deactivate both safe with no ctor
  });

  it('defaults to the global XMLHttpRequest target (a no-op in a runtime without XHR)', () => {
    const ic = createXhrInterceptor(); // default globalXhrTarget → undefined in Node
    const off = ic.onAny(() => {});
    expect(() => off()).not.toThrow();
  });
});

describe('createXhrInterceptor — request decorators (the transformer seam)', () => {
  const setupD = () => {
    const Xhr = makeXhr();
    const target: XhrTarget = { get: () => Xhr };
    const ic = createXhrInterceptor({ now: () => 100, newId: () => 'x1', target });
    const events: Array<[NetworkStage, NetworkEvent]> = [];
    ic.onAny((stage, event) => events.push([stage, event])); // activate → patches the prototype
    return { Xhr, ic, events };
  };

  it('does NOT touch the outgoing request when no decorator is registered', () => {
    const { Xhr, events } = setupD();
    const xhr = new Xhr();
    xhr.open('get', 'https://api/x');
    xhr.setRequestHeader('authorization', 's');
    xhr.send();
    expect(xhr.reqHeaders).toEqual({ authorization: 's' }); // only the app header on the real request
    expect(events[0]?.[1].custom?.headers).toEqual({ authorization: 's' });
  });

  it('applies a decorator: sets the header on the real request AND the captured event (truthful capture)', () => {
    const { Xhr, ic, events } = setupD();
    ic.addRequestDecorator((req) => ({ traceparent: `00-${req.method}` }));
    const xhr = new Xhr();
    xhr.open('post', 'https://api/x');
    xhr.setRequestHeader('authorization', 's');
    xhr.send();
    expect(xhr.reqHeaders).toEqual({ authorization: 's', traceparent: '00-POST' }); // on the WIRE
    expect(events[0]?.[1].custom?.headers).toEqual({ authorization: 's', traceparent: '00-POST' }); // captured matches
  });

  it("a THROWING decorator never fails the app's send(): the request goes out untouched", () => {
    const { Xhr, ic, events } = setupD();
    ic.addRequestDecorator(() => {
      throw new Error('decorator bug');
    });
    const xhr = new Xhr();
    xhr.open('get', 'https://api/x');
    xhr.setRequestHeader('authorization', 's');
    expect(() => xhr.send()).not.toThrow();
    expect(xhr.reqHeaders).toEqual({ authorization: 's' });
    expect(events[0]?.[1].custom?.headers).toEqual({ authorization: 's' });
  });

  it('passes the request url/method/headers to the decorator', () => {
    const { Xhr, ic } = setupD();
    const seen: unknown[] = [];
    ic.addRequestDecorator((req) => {
      seen.push({ url: req.url, method: req.method, headers: { ...req.headers } });
      return undefined;
    });
    const xhr = new Xhr();
    xhr.open('put', 'https://api/y');
    xhr.setRequestHeader('x', '1');
    xhr.send();
    expect(seen[0]).toEqual({ url: 'https://api/y', method: 'PUT', headers: { x: '1' } });
  });

  it('does NOT decorate the SDK’s own internal requests (X-Bugsee-Internal)', () => {
    const { Xhr, ic, events } = setupD();
    ic.addRequestDecorator(() => ({ traceparent: 'X' }));
    const xhr = new Xhr();
    xhr.open('get', 'https://api/x');
    xhr.setRequestHeader('x-bugsee-internal', '1');
    xhr.send();
    expect(xhr.reqHeaders).toEqual({ 'x-bugsee-internal': '1' }); // untouched (no traceparent)
    expect(events).toEqual([]); // internal → not captured
  });

  it('stops applying a decorator after unsubscribe', () => {
    const { Xhr, ic } = setupD();
    const off = ic.addRequestDecorator(() => ({ traceparent: 'X' }));
    off();
    const xhr = new Xhr();
    xhr.open('get', 'https://api/x');
    xhr.send();
    expect(xhr.reqHeaders).toEqual({}); // no traceparent
  });
});

describe('createXhrInterceptor — a page library that wrapped over ours (#757)', () => {
  type Proto = Record<'open' | 'send' | 'setRequestHeader', (...a: never[]) => unknown>;
  // A page library wraps each prototype method AFTER the SDK did, delegating to the one it found.
  const pageWraps = (Xhr: ReturnType<typeof makeXhr>, calls: string[]) => {
    const proto = Xhr.prototype as unknown as Proto;
    const wrapped = {} as Record<string, unknown>;
    for (const name of ['open', 'send', 'setRequestHeader'] as const) {
      const ours = proto[name] as (...a: unknown[]) => unknown;
      const page = function (this: unknown, ...a: unknown[]) {
        calls.push(name);
        return ours.apply(this, a);
      };
      (proto as Record<string, unknown>)[name] = page;
      wrapped[name] = page;
    }
    return wrapped;
  };
  const native = (Xhr: ReturnType<typeof makeXhr>) => {
    const p = Xhr.prototype;
    return { open: p.open, send: p.send, setRequestHeader: p.setRequestHeader };
  };

  it('a release leaves every page wrapper installed and the page library keeps working', () => {
    const Xhr = makeXhr();
    const before = native(Xhr);
    const ic = createXhrInterceptor({ target: { get: () => Xhr } });
    const off = ic.onAny(() => undefined);
    const calls: string[] = [];
    const page = pageWraps(Xhr, calls);
    off();
    expect(Xhr.prototype.open).toBe(page.open);
    expect(Xhr.prototype.send).toBe(page.send);
    expect(Xhr.prototype.setRequestHeader).toBe(page.setRequestHeader);
    const xhr = new Xhr();
    xhr.open('GET', 'https://api/x');
    xhr.setRequestHeader('a', 'b');
    xhr.send();
    expect(calls).toEqual(['open', 'setRequestHeader', 'send']);
    expect(xhr.opened).toEqual([{ method: 'GET', url: 'https://api/x' }]); // reached the native method
    expect(before.open).not.toBe(Xhr.prototype.open);
  });

  it('what stays installed is inert: nothing is captured, no decorator runs and no state is kept while released', () => {
    const Xhr = makeXhr();
    const ic = createXhrInterceptor({ newId: () => 'x', target: { get: () => Xhr } });
    let decorated = 0;
    ic.addRequestDecorator(() => {
      decorated++;
      return { 'x-added': '1' };
    });
    const events: string[] = [];
    const off = ic.onAny((stage) => events.push(stage));
    pageWraps(Xhr, []);
    off();
    decorated = 0;
    const xhr = new Xhr();
    xhr.open('POST', 'https://api/x');
    xhr.send('body');
    xhr.fire('load');
    expect(decorated).toBe(0);
    expect(xhr.reqHeaders).toEqual({});
    expect(events).toEqual([]);
    // and nothing was recorded for this request: the next activation does not mistake it for one in flight
    const events2: string[] = [];
    ic.onAny((stage) => events2.push(stage));
    xhr.fire('load');
    expect(events2).toEqual([]);
  });

  it('the next activation re-adopts: one request is captured once, and the page wrappers stay installed', () => {
    const Xhr = makeXhr();
    const ic = createXhrInterceptor({ newId: () => 'x', now: () => 1, target: { get: () => Xhr } });
    const off = ic.onAny(() => undefined);
    const calls: string[] = [];
    const page = pageWraps(Xhr, calls);
    off();
    const events: string[] = [];
    const off2 = ic.onAny((stage) => events.push(stage));
    expect(Xhr.prototype.open).toBe(page.open);
    expect(Xhr.prototype.send).toBe(page.send);
    const xhr = new Xhr();
    xhr.open('GET', 'https://api/x');
    xhr.send();
    xhr.fire('load');
    expect(events).toEqual(['before', 'complete']);
    off2();
    expect(Xhr.prototype.open).toBe(page.open);
  });

  it('only the methods the page wrapped are left in place; the others are restored', () => {
    const Xhr = makeXhr();
    const before = native(Xhr);
    const ic = createXhrInterceptor({ target: { get: () => Xhr } });
    const off = ic.onAny(() => undefined);
    const proto = Xhr.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    const ours = proto.send as (...a: unknown[]) => unknown;
    const pageSend = function (this: unknown, ...a: unknown[]) {
      return ours.apply(this, a);
    };
    proto.send = pageSend;
    off();
    expect(Xhr.prototype.send).toBe(pageSend);
    expect(Xhr.prototype.open).toBe(before.open);
    expect(Xhr.prototype.setRequestHeader).toBe(before.setRequestHeader);
  });

  it('a plain off/on/off cycle restores the native methods every time', () => {
    const Xhr = makeXhr();
    const before = native(Xhr);
    const ic = createXhrInterceptor({ target: { get: () => Xhr } });
    for (let i = 0; i < 3; i++) {
      const off = ic.onAny(() => undefined);
      expect(Xhr.prototype.open).not.toBe(before.open);
      off();
      expect(native(Xhr)).toEqual(before);
    }
  });

  it('a runtime without XMLHttpRequest stays a no-op across cycles', () => {
    const ic = createXhrInterceptor({ target: { get: () => undefined } });
    ic.onAny(() => undefined)();
    ic.onAny(() => undefined)();
  });

  // Each inert wrapper is pinned on its own: the state of a request that was opened while the interceptor was live, or opened while
  // it was released, must not leak into what the next activation captures.
  const released = (events: string[], onBefore?: (e: NetworkEvent) => void) => {
    const Xhr = makeXhr();
    const ic = createXhrInterceptor({ newId: () => 'x', now: () => 1, target: { get: () => Xhr } });
    let decorated = 0;
    ic.addRequestDecorator(() => {
      decorated++;
      return { 'x-added': '1' };
    });
    const listener = (stage: NetworkStage, e: NetworkEvent) => {
      events.push(stage);
      if (stage === 'before') onBefore?.(e);
    };
    const off = ic.onAny(listener);
    const live = new Xhr();
    live.open('GET', 'https://api/live'); // opened while the interceptor is live
    pageWraps(Xhr, []);
    off();
    decorated = 0;
    const reactivate = () => ic.onAny(listener);
    return { Xhr, live, reactivate, decorated: () => decorated };
  };

  it('open() while released records nothing: the request is not captured after the next activation', () => {
    const events: string[] = [];
    const { Xhr, reactivate } = released(events);
    const xhr = new Xhr();
    xhr.open('GET', 'https://api/released'); // inert
    reactivate();
    xhr.send();
    expect(events).toEqual([]);
  });

  it('setRequestHeader() while released does not add to the captured headers', () => {
    const events: string[] = [];
    const headers: Array<Record<string, string> | undefined> = [];
    const { live, reactivate } = released(events, (e) => headers.push(e.custom?.headers));
    live.setRequestHeader('x-secret', 'v'); // inert
    reactivate();
    live.send();
    expect(events).toEqual(['before']);
    expect(headers[0]).not.toHaveProperty('x-secret');
    expect(live.reqHeaders['x-secret']).toBe('v'); // and the page's call still reached the native method
  });

  it('send() while released runs no decorator and captures nothing', () => {
    const events: string[] = [];
    const { live, reactivate, decorated } = released(events);
    live.send(); // inert
    live.fire('load');
    expect(decorated()).toBe(0);
    expect(live.reqHeaders).toEqual({});
    reactivate();
    live.fire('load');
    expect(events).toEqual([]);
  });

  it('an XHR object that is re-opened while released is not captured with the URL of its earlier open()', () => {
    const events: Array<[NetworkStage, NetworkEvent]> = [];
    const Xhr = makeXhr();
    const ic = createXhrInterceptor({ newId: () => 'x', now: () => 1, target: { get: () => Xhr } });
    const listener = (stage: NetworkStage, e: NetworkEvent) => events.push([stage, e]);
    const off = ic.onAny(listener);
    const xhr = new Xhr();
    xhr.open('GET', 'https://a.test/A'); // live: recorded
    pageWraps(Xhr, []);
    off();
    xhr.open('POST', 'https://a.test/B'); // released: the request is re-opened, nothing is recorded for it
    ic.onAny(listener);
    xhr.send();
    expect(xhr.opened.map((o) => o.url)).toEqual(['https://a.test/A', 'https://a.test/B']);
    expect(events).toEqual([]); // not a 'before' for A's URL and method
  });

  it('a decorator header added on a send that is wrapped afresh goes through the NATIVE setRequestHeader, not a page wrapper over it', () => {
    const Xhr = makeXhr();
    const ic = createXhrInterceptor({ newId: () => 'x', now: () => 1, target: { get: () => Xhr } });
    ic.addRequestDecorator(() => ({ 'x-added': '1' }));
    const off = ic.onAny(() => undefined);
    const proto = Xhr.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    const ours = proto.setRequestHeader as (...a: unknown[]) => unknown;
    const viaPage: string[] = [];
    proto.setRequestHeader = function pageSetHeader(this: unknown, ...a: unknown[]) {
      viaPage.push(String(a[0]));
      return ours.apply(this, a);
    };
    const pageSetHeader = proto.setRequestHeader;
    off(); // setRequestHeader stays (page wrapper over ours); open and send are restored
    const off2 = ic.onAny(() => undefined); // open and send are wrapped afresh over the natives
    expect(proto.setRequestHeader).toBe(pageSetHeader);
    const xhr = new Xhr();
    xhr.open('GET', 'https://a.test/x');
    xhr.send();
    expect(xhr.reqHeaders['x-added']).toBe('1'); // the decorator's header reached the request
    expect(viaPage).toEqual([]); // via the native setRequestHeader, which neither the page nor the SDK records again
    off2();
  });
});
