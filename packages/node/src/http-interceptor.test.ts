import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import { buildCrashJson, type CrashJson, parseV8Stack } from '@bugsee/core';
import type { NetworkEvent } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  createNodeHttpInterceptor,
  type HttpModule,
  type NodeHttpInterceptorOptions,
  type NodeHttpTarget,
} from './http-interceptor';

// A fake ClientRequest: a real EventEmitter (the test fires 'response'/'error' through its `emit`, which the interceptor wraps,
// with node's own semantics: an 'error' nobody listens for throws) and the write/end body-writing calls that reach the ORIGINAL
// methods (to verify pass-through).
class FakeReq extends EventEmitter {
  readonly writes: unknown[][] = [];
  readonly ends: unknown[][] = [];
  write(...args: unknown[]): boolean {
    this.writes.push(args);
    return true;
  }
  end(...args: unknown[]): this {
    this.ends.push(args);
    return this;
  }
  fire(event: string, arg?: unknown): void {
    this.emit(event, arg);
  }
}

// A fake { http, https } target. Each request/get is an INDEPENDENT fn that mints its own FakeReq
// (mirrors node: http.get does NOT route through the patched exports.request — lexical scope), so
// wrapping both never double-captures. `last` is the most-recently-created FakeReq.
function makeTarget(): { target: NodeHttpTarget; reqs: FakeReq[]; last: () => FakeReq } {
  const reqs: FakeReq[] = [];
  const mk =
    (): HttpModule['request'] =>
    (..._args: unknown[]) => {
      const r = new FakeReq();
      reqs.push(r);
      return r as unknown;
    };
  const target: NodeHttpTarget = {
    http: { request: mk(), get: mk() },
    https: { request: mk(), get: mk() },
  };
  return { target, reqs, last: () => reqs[reqs.length - 1] as FakeReq };
}

// Start a fresh interceptor over a fake target, collecting every emitted NetworkEvent via onAny.
function harness(extra: Omit<NodeHttpInterceptorOptions, 'target'> = {}) {
  const { target, last } = makeTarget();
  const interceptor = createNodeHttpInterceptor({ target, ...extra });
  const events: NetworkEvent[] = [];
  interceptor.onAny((_stage, payload) => events.push(payload as NetworkEvent));
  interceptor.start();
  return { interceptor, target, last, events };
}

// A fresh fake IncomingMessage per use (the interceptor patches its `push` per-instance to observe the
// response body, so a shared object would leak the patch across tests). `pushed` records what reached
// the ORIGINAL push (pass-through). Fire chunks with `res.push('chunk')` then `res.push(null)` (EOF).
class FakeRes {
  statusCode = 200;
  statusMessage = 'OK';
  headers: Record<string, unknown> = { 'content-type': 'text/html' };
  readonly pushed: unknown[] = [];
  push(chunk: unknown, enc?: unknown): boolean {
    this.pushed.push([chunk, enc]);
    return true;
  }
}
const mkRes = (
  over: Partial<Pick<FakeRes, 'statusCode' | 'statusMessage' | 'headers'>> = {},
): FakeRes => Object.assign(new FakeRes(), over);

// Run fn and return the value it throws (or a unique sentinel if it doesn't), so tests can assert
// the IDENTITY of a re-raised error, not merely that something threw.
const DID_NOT_THROW = Symbol('did-not-throw');
const caught = (fn: () => void): unknown => {
  try {
    fn();
    return DID_NOT_THROW;
  } catch (error) {
    return error;
  }
};

describe('createNodeHttpInterceptor', () => {
  it('emits before then complete for an http.request(string url), sharing id/sequence', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    last().fire('response', mkRes());

    expect(events.map((e) => e.type)).toEqual(['before', 'complete']);
    const [before, complete] = events;
    expect(before).toMatchObject({
      mechanism: 'http',
      url: 'http://api.test/x',
      method: 'GET',
      type: 'before',
    });
    expect(before?.id).toBe('h1'); // default newId counter
    expect(complete).toMatchObject({
      id: 'h1',
      sequence: 'h1',
      mechanism: 'http',
      type: 'complete',
      status: 200,
      statusText: 'OK',
    });
    expect(complete?.custom?.headers).toEqual({ 'content-type': 'text/html' });
    expect(typeof before?.timestamp).toBe('number'); // default now = Date.now
  });

  it('stamps before/complete timestamps and the duration from the injected clock', () => {
    let t = 1000;
    const { target, last, events } = harness({ now: () => t });
    target.http.request('http://api.test/x');
    t = 1750;
    last().fire('response', mkRes());
    expect(events[0]?.timestamp).toBe(1000); // before, stamped at request start
    expect(events[1]?.timestamp).toBe(1750); // complete, stamped at response
    expect(events[1]?.custom?.timings).toEqual({ duration: 750 });
  });

  it('wraps https.get and builds the url from an options object (default https protocol)', () => {
    const { target, events } = harness();
    target.https.get({
      hostname: 'h.test',
      port: 8443,
      path: '/p',
      method: 'post',
      headers: { 'X-A': '1' },
    });
    expect(events[0]).toMatchObject({
      mechanism: 'http',
      url: 'https://h.test:8443/p',
      method: 'POST', // uppercased
    });
    expect(events[0]?.custom?.headers).toEqual({ 'X-A': '1' });
  });

  it('builds the url from minimal options: protocol from options, host fallback, default path', () => {
    const { target, events } = harness();
    target.http.request({ protocol: 'http:', host: 'only-host.test' });
    expect(events[0]?.url).toBe('http://only-host.test/');
  });

  it('omits an explicit port 0 from the built url (0 = "any", not a real target)', () => {
    const { target, events } = harness();
    target.http.request({ host: 'h.test', port: 0, path: '/p' });
    expect(events[0]?.url).toBe('http://h.test/p');
  });

  it('falls back to localhost and http when options carry neither host nor protocol', () => {
    const { target, events } = harness();
    target.http.request({ method: 'GET' });
    expect(events[0]?.url).toBe('http://localhost/');
  });

  it('reads the url from a URL object (href) and options from the second arg', () => {
    const { target, events } = harness();
    target.http.request({ href: 'http://u.test/p' }, { method: 'put', headers: {} });
    expect(events[0]).toMatchObject({ url: 'http://u.test/p', method: 'PUT' });
  });

  it('reads options from the second arg when the first is a url string', () => {
    const { target, events } = harness();
    target.http.request('http://api.test/y', { method: 'delete' });
    expect(events[0]).toMatchObject({ url: 'http://api.test/y', method: 'DELETE' });
  });

  it('joins array-valued headers with a comma (request and response)', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/z', { headers: { 'x-multi': ['a', 'b'] } });
    last().fire(
      'response',
      mkRes({
        statusCode: 204,
        statusMessage: 'No Content',
        headers: { 'set-cookie': ['c1=1', 'c2=2'] },
      }),
    );
    expect(events[0]?.custom?.headers).toEqual({ 'x-multi': 'a, b' });
    expect(events[1]?.custom?.headers).toEqual({ 'set-cookie': 'c1=1, c2=2' });
  });

  it('emits an error event (with timestamp) and re-raises the ORIGINAL error when sole listener', () => {
    const { target, last, events } = harness({ now: () => 4242 });
    target.http.request('http://api.test/e');
    // The app installed no 'error' listener, so node would throw — capturing must preserve that,
    // re-raising the SAME object (not a re-wrap, which would lose its type/.code/.stack).
    const err = new Error('boom');
    expect(caught(() => last().fire('error', err))).toBe(err);
    expect(events.map((e) => e.type)).toEqual(['before', 'error']); // captured before re-raising
    expect(events[1]).toMatchObject({ type: 'error', customError: 'boom', timestamp: 4242 });
    expect(events[1]?.custom?.error).toBe('boom');
  });

  it.each([
    ['AbortError by name', Object.assign(new Error('aborted'), { name: 'AbortError' })],
    [
      'ABORT_ERR by code',
      Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' }),
    ],
  ])('emits an ABORT stage (not error) for %s, still re-raising it', (_label, err) => {
    const { target, last, events } = harness({ now: () => 7 });
    target.http.request('http://api.test/e');
    expect(caught(() => last().fire('error', err))).toBe(err);
    expect(events.map((e) => e.type)).toEqual(['before', 'abort']);
    expect(events[1]).toMatchObject({ type: 'abort', timestamp: 7 });
  });

  it('keeps a reset / refused connection on the error stage', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/e');
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    caught(() => last().fire('error', err));
    expect(events.map((e) => e.type)).toEqual(['before', 'error']);
  });

  it("a non-Error error value nobody handles throws what node's own emit throws (round 23: no SDK rethrow)", () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/e');
    const thrown = caught(() => last().fire('error', 'kaput'));
    expect((thrown as { code?: unknown }).code).toBe('ERR_UNHANDLED_ERROR'); // node's, exactly as uninstrumented
    expect(events[1]?.customError).toBe('kaput');
  });

  it('an observer that throws never reaches the emit, and a request whose emit cannot be wrapped is left uncaptured', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/e');
    const appSaw: unknown[] = [];
    last().on('response', (r) => appSaw.push(r));
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(() => last().fire('response', revoked.proxy)).not.toThrow();
    expect(appSaw).toHaveLength(1);
    expect(appSaw[0] === revoked.proxy).toBe(true); // identity, compared without walking the revoked proxy
    expect(events.map((e) => e.type)).toEqual(['before']); // the unreadable response is left uncaptured
    // emit not a function / a read-only emit: no throw out of http.request, nothing captured past `before`
    const frozen = Object.defineProperty(new FakeReq(), 'emit', {
      value: EventEmitter.prototype.emit,
      writable: false,
    });
    const odd = { write() {}, end() {}, emit: 42 };
    const t2: NodeHttpTarget = {
      http: { request: () => frozen, get: () => odd },
      https: { request: () => frozen, get: () => frozen },
    };
    const ic = createNodeHttpInterceptor({ target: t2 });
    const seen: NetworkEvent[] = [];
    ic.onAny((_s, e) => seen.push(e as NetworkEvent));
    ic.start();
    expect(t2.http.request('http://a.test/')).toBe(frozen);
    expect(t2.http.get('http://a.test/')).toBe(odd);
    expect(odd.emit).toBe(42);
    expect(frozen.emit).toBe(EventEmitter.prototype.emit); // unwrapped
    frozen.emit('response', mkRes());
    ic.stop();
    expect(seen.filter((e) => e.type === 'complete')).toEqual([]);
  });

  it('the emit wrapper keeps the receiver and every argument, and returns what the original returns', () => {
    const { target, last } = harness();
    target.http.request('http://api.test/e');
    const req = last();
    const seen: unknown[][] = [];
    req.on('custom', (...a: unknown[]) => seen.push(a));
    expect(req.emit('custom', 1, 2, 3)).toBe(true);
    expect(req.emit('nobody')).toBe(false);
    expect(seen).toEqual([[1, 2, 3]]);
    expect(Object.hasOwn(req, 'emit')).toBe(true);
  });

  it('the emit wrapper passes on the receiver it is CALLED with, not the request it was installed on', () => {
    const receivers: unknown[] = [];
    class RecordingReq extends FakeReq {
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        receivers.push(this);
        return super.emit(event, ...args);
      }
    }
    const { target } = makeTarget();
    target.http.request = (() => new RecordingReq()) as never;
    createNodeHttpInterceptor({ target }).start();
    const req = target.http.request('http://api.test/e') as RecordingReq;
    const other = new FakeReq();
    // An object built on the request (a subclass instance, an `Object.create(req)` wrapper) or a borrowed emit: `this` is the caller's.
    req.emit.call(other, 'custom');
    const derived = Object.create(req) as RecordingReq;
    derived.emit('custom');
    req.emit('custom');
    expect(receivers).toHaveLength(3);
    expect(receivers[0]).toBe(other);
    expect(receivers[1]).toBe(derived);
    expect(receivers[2]).toBe(req);
  });

  it("the emit wrapper calls the original through Reflect.apply, never the original's own (or a patched) `apply`", () => {
    const original = EventEmitter.prototype.emit;
    const shadowed = function emit(this: EventEmitter, ...args: unknown[]): boolean {
      return Reflect.apply(original, this, args);
    };
    for (const key of ['apply', 'call']) {
      Object.defineProperty(shadowed, key, {
        value: () => {
          throw new Error(`the original's own ${key} was used`);
        },
      });
    }
    const { target } = makeTarget();
    target.http.request = (() => {
      const r = new FakeReq();
      r.emit = shadowed as never;
      return r;
    }) as never;
    createNodeHttpInterceptor({ target }).start();
    const req = target.http.request('http://api.test/e') as FakeReq;
    const seen: unknown[] = [];
    req.on('custom', (v) => seen.push(v));
    expect(req.emit('custom', 1)).toBe(true);
    expect(seen).toEqual([1]);
  });

  describe("the SDK's per-instance wrappers are invisible to enumeration (round 24)", () => {
    // An uninstrumented request has no own `emit` / `write` / `end` (they are the prototype's), nor a response an own `push`, so
    // `Object.keys`, a spread, `JSON.stringify` and `util.inspect` never list one; the SDK's own wrappers must not add them.
    const instrumented = (
      make: () => FakeReq,
      extra: Omit<NodeHttpInterceptorOptions, 'target'> = {},
    ) => {
      const { target } = makeTarget();
      target.http.request = make as never;
      const ic = createNodeHttpInterceptor({ target, ...extra });
      const seen: NetworkEvent[] = [];
      ic.onAny((_s, e) => seen.push(e as NetworkEvent));
      ic.start();
      return { req: target.http.request('http://api.test/e') as FakeReq, seen };
    };
    const WRAPPED = ['emit', 'write', 'end'] as const;

    it('Object.keys, a spread, JSON and util.inspect equal an uninstrumented request (and response)', () => {
      const { req } = instrumented(() => new FakeReq());
      const plain = new FakeReq();
      for (const key of WRAPPED) expect(Object.hasOwn(req, key), key).toBe(true); // wrapped: not vacuous
      expect(Object.keys(req)).toEqual(Object.keys(plain));
      expect(Object.keys({ ...req })).toEqual(Object.keys({ ...plain }));
      expect(JSON.stringify(req)).toBe(JSON.stringify(plain));
      expect(inspect(req, { depth: 2 })).toBe(inspect(plain, { depth: 2 }));
      const res = mkRes();
      req.emit('response', res);
      expect(Object.hasOwn(res, 'push')).toBe(true); // the body observer is on
      expect(Object.keys(res)).toEqual(Object.keys(mkRes()));
      expect(inspect(res, { depth: 2 })).toBe(inspect(mkRes(), { depth: 2 }));
    });

    it('each own wrapper is writable and configurable: the application can still replace or delete it', () => {
      const { req } = instrumented(() => new FakeReq());
      const res = mkRes();
      req.emit('response', res);
      const at: Array<[object, string, unknown]> = [
        [req, 'emit', EventEmitter.prototype.emit],
        [req, 'write', FakeReq.prototype.write],
        [req, 'end', FakeReq.prototype.end],
        [res, 'push', FakeRes.prototype.push],
      ];
      for (const [owner, key, inherited] of at) {
        expect(Object.getOwnPropertyDescriptor(owner, key), key).toMatchObject({
          enumerable: false,
          writable: true,
          configurable: true,
        });
        const replacement = (): boolean => true;
        (owner as Record<string, unknown>)[key] = replacement;
        expect((owner as Record<string, unknown>)[key]).toBe(replacement);
        expect(Object.keys(owner), key).not.toContain(key); // assignment keeps the attributes
        expect(delete (owner as Record<string, unknown>)[key]).toBe(true);
        expect((owner as Record<string, unknown>)[key]).toBe(inherited);
      }
    });

    it('a request that already has its OWN emit / write / end keeps each property as it was (enumerable stays enumerable)', () => {
      const own = (): FakeReq => {
        const r = new FakeReq();
        // an application or library wrap: own, enumerable data properties
        r.emit = EventEmitter.prototype.emit.bind(r) as never;
        r.write = FakeReq.prototype.write.bind(r);
        r.end = FakeReq.prototype.end.bind(r) as never;
        return r;
      };
      const { req } = instrumented(own);
      const plain = own();
      expect(Object.keys(req)).toEqual(Object.keys(plain));
      for (const key of WRAPPED) {
        expect(Object.getOwnPropertyDescriptor(req, key), key).toMatchObject({
          enumerable: true,
          writable: true,
          configurable: true,
        });
        expect(req[key], key).not.toBe(plain[key]); // wrapped all the same
      }
    });

    it('a request that cannot take a new property (preventExtensions) is passed through uncaptured: http.request never throws', () => {
      const sealed = Object.preventExtensions(new FakeReq());
      const { req, seen } = instrumented(() => sealed);
      expect(req).toBe(sealed);
      for (const key of WRAPPED) expect(Object.hasOwn(sealed, key), key).toBe(false);
      sealed.write('a');
      sealed.end('b');
      expect(sealed.writes).toEqual([['a']]);
      expect(sealed.ends).toEqual([['b']]);
      sealed.emit('response', mkRes());
      expect(seen.map((e) => e.type)).toEqual(['before']);
    });

    it('a response that cannot take a new property: complete is captured, the body is not, nothing throws', () => {
      const { req, seen } = instrumented(() => new FakeReq());
      const res = Object.preventExtensions(mkRes());
      expect(() => req.emit('response', res)).not.toThrow();
      expect(Object.hasOwn(res, 'push')).toBe(false);
      res.push('x');
      res.push(null);
      expect(res.pushed).toEqual([
        ['x', undefined],
        [null, undefined],
      ]);
      expect(seen.map((e) => e.type)).toEqual(['before', 'complete']);
    });
  });

  it('does NOT re-raise when the request has its own error listener (app handles it)', () => {
    const { target, events } = harness();
    const req = target.http.request('http://api.test/e') as FakeReq;
    const appErrors: unknown[] = [];
    req.on('error', (e) => appErrors.push(e)); // the app's handler → no longer the sole listener
    const err = new Error('handled');
    expect(() => req.fire('error', err)).not.toThrow(); // capture, but leave the app's handling intact
    expect(events[1]).toMatchObject({ type: 'error', customError: 'handled' });
    expect(appErrors).toEqual([err]); // the app's listener still ran
  });

  it('skips SDK self-traffic via the default X-Bugsee-Internal header', () => {
    const { target, last, events } = harness();
    target.http.request('http://ingest.test', { headers: { 'X-Bugsee-Internal': '1' } });
    last().fire('response', mkRes()); // listeners were never attached
    expect(events).toEqual([]);
  });

  it('honours a custom isInternal predicate (by url)', () => {
    const { target, events } = harness({ isInternal: (url) => url.includes('skip-me') });
    target.http.request('http://skip-me.test/a');
    target.http.request('http://keep.test/b');
    expect(events.map((e) => e.url)).toEqual(['http://keep.test/b']);
  });

  it('numbers requests with the default counter across calls', () => {
    const { target, events } = harness();
    target.http.request('http://api.test/1');
    target.https.request('http://api.test/2');
    expect(events.map((e) => e.id)).toEqual(['h1', 'h2']);
  });

  it('uses an injected newId', () => {
    const { target, events } = harness({ newId: () => 'fixed' });
    target.http.request('http://api.test/x');
    expect(events[0]?.id).toBe('fixed');
  });

  it('restores request and get on both modules when stopped', () => {
    const { target } = makeTarget();
    const origs = {
      hr: target.http.request,
      hg: target.http.get,
      sr: target.https.request,
      sg: target.https.get,
    };
    const interceptor = createNodeHttpInterceptor({ target });
    interceptor.start();
    expect(target.http.request).not.toBe(origs.hr);
    expect(target.https.get).not.toBe(origs.sg);
    interceptor.stop();
    expect(target.http.request).toBe(origs.hr);
    expect(target.http.get).toBe(origs.hg);
    expect(target.https.request).toBe(origs.sr);
    expect(target.https.get).toBe(origs.sg);
  });

  it('patches only while a subscriber is present (subscriber-presence)', () => {
    const { target } = makeTarget();
    const orig = target.http.request;
    const interceptor = createNodeHttpInterceptor({ target });
    expect(target.http.request).toBe(orig); // idle: not patched
    const off = interceptor.onAny(() => {});
    expect(target.http.request).not.toBe(orig); // subscriber present: patched
    off();
    expect(target.http.request).toBe(orig); // last subscriber gone: restored
  });

  it('falls back to a localhost url when the first arg is absent or null (no usable url/options)', () => {
    const { target, events } = harness();
    target.http.request(); // first === undefined → not string, not object
    target.http.request(null); // first === null → fails the `!== null` guard
    expect(events.map((e) => e.url)).toEqual(['http://localhost/', 'http://localhost/']);
  });

  it('defaults the target to the real node:http/https modules when none is supplied', () => {
    // Construct only (never started) so the real modules are left unpatched; this exercises the
    // `?? { http, https }` default-target fallback.
    expect(createNodeHttpInterceptor().name).toBe('node-http');
  });
});

describe('createNodeHttpInterceptor — request body', () => {
  const override = (events: NetworkEvent[]) => events.find((e) => e.override === true);

  it('captures a body written via write()+end() as an override before amendment (passthrough)', () => {
    const { target, last, events } = harness({ newId: () => 'h1' });
    const req = target.http.request('http://api.test/x') as FakeReq;
    req.write('hello ');
    req.write('world');
    req.end();
    last().fire('response', mkRes());
    // before (metadata) → before (override, with body) → complete
    expect(events.map((e) => `${e.type}${e.override ? ':o' : ''}`)).toEqual([
      'before',
      'before:o',
      'complete',
    ]);
    expect(override(events)).toMatchObject({ id: 'h1', type: 'before', override: true });
    expect(override(events)?.custom?.body).toBe('hello world');
    // the original write/end were called through unchanged
    expect(req.writes).toEqual([['hello '], ['world']]);
    expect(req.ends).toEqual([[]]);
  });

  it('captures a body passed to end() and includes the request headers (for the gate)', () => {
    const { target, last, events } = harness();
    target.http.request({ host: 'api.test', headers: { 'content-type': 'application/json' } });
    (last() as FakeReq).end('{"a":1}');
    expect(override(events)?.custom?.body).toBe('{"a":1}');
    expect(override(events)?.custom?.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('captures a Buffer chunk (node bodies are usually Buffers)', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    (last() as FakeReq).end(Buffer.from('buffer-body'));
    expect(override(events)?.custom?.body).toBe('buffer-body');
  });

  it('captures a Uint8Array chunk by its raw bytes (not its String() form)', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    (last() as FakeReq).end(new Uint8Array([104, 105])); // 'hi' — String() would give "104,105"
    expect(override(events)?.custom?.body).toBe('hi');
  });

  it('emits no amendment for a body-less request (end with no chunk)', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    (last() as FakeReq).end();
    last().fire('response', mkRes());
    expect(events.some((e) => e.override)).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['before', 'complete']);
  });

  it('treats end(callback) as a body-less request (first arg is a function)', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    (last() as FakeReq).end(() => {});
    expect(events.some((e) => e.override)).toBe(false);
  });

  describe('setBodyPolicy (the process singleton takes the CURRENT launch policy, #839)', () => {
    type Policy = { setBodyPolicy(p: { captureBodies?: boolean; maxBodyBytes?: number }): void };
    const resOverride = (events: NetworkEvent[]) =>
      events.find((e) => e.override === true && e.type === 'complete');
    const policyOf = (i: unknown): Policy['setBodyPolicy'] => (i as Policy).setBodyPolicy.bind(i);

    it('turns request-body capture off for the next request (on -> off)', () => {
      const { interceptor, target, last, events } = harness();
      policyOf(interceptor)({ captureBodies: false });
      target.http.request('http://api.test/x');
      (last() as FakeReq).end('secret');
      expect(override(events)).toBeUndefined();
    });

    it('turns request-body capture on for the next request (off -> on)', () => {
      const { interceptor, target, last, events } = harness({ captureBodies: false });
      policyOf(interceptor)({ captureBodies: true });
      target.http.request('http://api.test/x');
      (last() as FakeReq).end('now seen');
      expect(override(events)?.custom?.body).toBe('now seen');
    });

    it('turns response-body capture off / on', () => {
      const off = harness();
      policyOf(off.interceptor)({ captureBodies: false });
      const res = mkRes();
      off.target.http.request('http://api.test/x');
      off.last().fire('response', res);
      res.push(Buffer.from('payload'));
      res.push(null);
      expect(resOverride(off.events)).toBeUndefined();

      const on = harness({ captureBodies: false });
      policyOf(on.interceptor)({ captureBodies: true });
      const res2 = mkRes();
      on.target.http.request('http://api.test/x');
      on.last().fire('response', res2);
      res2.push(Buffer.from('payload'));
      res2.push(null);
      expect(resOverride(on.events)?.custom?.body).toBe('payload');
    });

    it('applies the byte cap to the next request, both ways', () => {
      const { interceptor, target, last, events } = harness({ maxBodyBytes: 1000 });
      policyOf(interceptor)({ maxBodyBytes: 5 });
      target.http.request('http://api.test/x');
      (last() as FakeReq).end('way too long');
      expect(override(events)?.custom?.no_body_reason).toBe('size_too_large');
      events.length = 0;
      policyOf(interceptor)({ maxBodyBytes: 1000 });
      target.http.request('http://api.test/y');
      (last() as FakeReq).end('way too long');
      expect(override(events)?.custom?.body).toBe('way too long');
    });

    it('the default byte cap is exactly 20480: that many bytes are kept, one more is dropped', () => {
      const { interceptor, target, last, events } = harness({ maxBodyBytes: 5 });
      policyOf(interceptor)({});
      target.http.request('http://api.test/x');
      (last() as FakeReq).end('a'.repeat(20480));
      expect(override(events)?.custom?.body).toBe('a'.repeat(20480));
      events.length = 0;
      target.http.request('http://api.test/y');
      (last() as FakeReq).end('a'.repeat(20481));
      expect(override(events)?.custom?.no_body_reason).toBe('size_too_large');
    });

    it('an omitted field means the DEFAULT (on, 20480), never the previous policy', () => {
      const { interceptor, target, last, events } = harness({
        captureBodies: false,
        maxBodyBytes: 5,
      });
      policyOf(interceptor)({});
      target.http.request('http://api.test/x');
      (last() as FakeReq).end('a body longer than five');
      expect(override(events)?.custom?.body).toBe('a body longer than five');
    });
  });

  it('drops an over-cap request body as size_too_large', () => {
    const { target, last, events } = harness({ maxBodyBytes: 5 });
    target.http.request('http://api.test/x');
    (last() as FakeReq).end('way too long');
    expect(override(events)?.custom?.no_body_reason).toBe('size_too_large');
    expect('body' in (override(events)?.custom ?? {})).toBe(false);
  });

  it('keeps a request body exactly at the byte cap', () => {
    const { target, last, events } = harness({ maxBodyBytes: 5 });
    target.http.request('http://api.test/x');
    (last() as FakeReq).end('12345'); // exactly 5 bytes
    expect(override(events)?.custom?.body).toBe('12345');
  });

  it('accumulates across multiple write() calls and a final end(chunk)', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    const req = last() as FakeReq;
    req.write('a');
    req.write('b');
    req.end('c');
    expect(override(events)?.custom?.body).toBe('abc');
  });

  it('decodes a written chunk using its declared encoding (base64)', () => {
    // 'aGVsbG8=' is 'hello' base64-encoded; honoring the encoding yields 'hello' (vs the literal).
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    (last() as FakeReq).write('aGVsbG8=', 'base64');
    (last() as FakeReq).end();
    expect(override(events)?.custom?.body).toBe('hello');
  });

  it('emits the request-body amendment only once even if end() is called twice', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    const req = last() as FakeReq;
    req.end('first');
    req.end('second'); // re-entrant finalize is guarded
    expect(events.filter((e) => e.override).length).toBe(1);
    expect(override(events)?.custom?.body).toBe('first');
  });

  it('does not patch write/end when captureBodies is off (no amendment, still passes through)', () => {
    const { target, events } = harness({ captureBodies: false });
    const req = target.http.request('http://api.test/x') as FakeReq;
    req.end('a body');
    expect(events.some((e) => e.override)).toBe(false);
    expect(req.ends).toEqual([['a body']]); // original end still called
  });

  it('ignores a null chunk (write(null)) — treated as no body', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    (last() as FakeReq).write(null);
    (last() as FakeReq).end();
    expect(events.some((e) => e.override)).toBe(false); // null is not captured as the literal "null"
  });

  it('captures a Uint8Array SUBVIEW by its bytes (respects byteOffset/length)', () => {
    const { target, last, events } = harness();
    target.http.request('http://api.test/x');
    (last() as FakeReq).end(new Uint8Array([97, 98, 99, 100]).subarray(1, 3)); // bytes 98,99 = 'bc'
    expect(override(events)?.custom?.body).toBe('bc');
  });

  it('does not capture the body of a self-isolated (X-Bugsee-Internal) request', () => {
    const { target, last, events } = harness();
    target.http.request({ host: 'api.test', headers: { 'X-Bugsee-Internal': '1' } });
    (last() as FakeReq).end('internal body');
    expect(events).toEqual([]); // skipped entirely — no before, no amendment
  });
});

describe('createNodeHttpInterceptor — response body', () => {
  // The response-body amendment is a `complete` override (distinct from a request-body `before` override).
  const resOverride = (events: NetworkEvent[]) =>
    events.find((e) => e.override === true && e.type === 'complete');

  it('captures a response body by passively observing push (complete override, passthrough)', () => {
    const { target, last, events } = harness({ newId: () => 'h1', now: () => 4242 });
    const res = mkRes();
    target.http.request('http://api.test/x');
    last().fire('response', res); // interceptor patches res.push
    res.push(Buffer.from('part1'));
    res.push(Buffer.from('part2'));
    res.push(null); // EOF → finalize
    // full correlation identity on the amendment (id/sequence/mechanism/url/method + timestamp)
    expect(resOverride(events)).toMatchObject({
      id: 'h1',
      sequence: 'h1',
      mechanism: 'http',
      url: 'http://api.test/x',
      method: 'GET',
      type: 'complete',
      override: true,
      timestamp: 4242,
    });
    expect(resOverride(events)?.custom?.body).toBe('part1part2');
    expect('no_body_reason' in (resOverride(events)?.custom ?? {})).toBe(false); // body XOR reason
    expect(resOverride(events)?.custom?.headers).toEqual({ 'content-type': 'text/html' });
    // every chunk (incl. the null EOF) reached the original push — the stream is unaltered
    expect(res.pushed).toEqual([
      [Buffer.from('part1'), undefined],
      [Buffer.from('part2'), undefined],
      [null, undefined],
    ]);
  });

  it('emits no amendment for a body-less response (push(null) with no chunks)', () => {
    const { target, last, events } = harness();
    const res = mkRes();
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(null);
    expect(resOverride(events)).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(['before', 'complete']);
  });

  it('drops an over-cap response body as size_too_large', () => {
    const { target, last, events } = harness({ maxBodyBytes: 5 });
    const res = mkRes();
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(Buffer.from('way too long'));
    res.push(null);
    expect(resOverride(events)?.custom?.no_body_reason).toBe('size_too_large');
    expect('body' in (resOverride(events)?.custom ?? {})).toBe(false);
  });

  it('does not read a Content-Encoding-compressed body (gzip → cant_read_data, push not observed)', () => {
    const { target, last, events } = harness();
    const res = mkRes({
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    });
    target.http.request('http://api.test/x');
    last().fire('response', res); // cant_read_data emitted synchronously, push left unpatched
    expect(resOverride(events)?.custom?.no_body_reason).toBe('cant_read_data');
    expect('body' in (resOverride(events)?.custom ?? {})).toBe(false);
    res.push(Buffer.from('compressed-bytes')); // not observed (push was never patched)
    res.push(null);
    expect(events.filter((e) => e.override).length).toBe(1); // still just the cant_read_data one
  });

  it('treats content-encoding "identity" as readable (not compressed)', () => {
    const { target, last, events } = harness();
    const res = mkRes({
      headers: { 'content-type': 'text/plain', 'content-encoding': 'identity' },
    });
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(Buffer.from('plain'));
    res.push(null);
    expect(resOverride(events)?.custom?.body).toBe('plain');
  });

  it('does not observe the response body when captureBodies is off', () => {
    const { target, last, events } = harness({ captureBodies: false });
    const res = mkRes();
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(Buffer.from('secret response'));
    res.push(null);
    expect(events.some((e) => e.override)).toBe(false);
  });

  it('treats a padded/uppercase content-encoding "identity" as readable (trim + lowercase)', () => {
    const { target, last, events } = harness();
    const res = mkRes({
      headers: { 'content-type': 'text/plain', 'content-encoding': ' IDENTITY ' },
    });
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(Buffer.from('plain'));
    res.push(null);
    expect(resOverride(events)?.custom?.body).toBe('plain');
  });

  it('emits the response-body amendment only once even if push(null) fires twice', () => {
    const { target, last, events } = harness();
    const res = mkRes();
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(Buffer.from('once'));
    res.push(null);
    res.push(null); // re-entrant EOF is guarded
    expect(events.filter((e) => e.override && e.type === 'complete').length).toBe(1);
  });

  it('treats an empty content-encoding as readable', () => {
    const { target, last, events } = harness();
    const res = mkRes({ headers: { 'content-type': 'text/plain', 'content-encoding': '' } });
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(Buffer.from('plain'));
    res.push(null);
    expect(resOverride(events)?.custom?.body).toBe('plain');
  });

  it('emits the response-body amendment on the complete channel (not before)', () => {
    const { target, last } = makeTarget();
    const ic = createNodeHttpInterceptor({ target, newId: () => 'h1' });
    const completeBodies: Array<string | null | undefined> = [];
    ic.on('complete', (e) => completeBodies.push((e as NetworkEvent).custom?.body));
    ic.start();
    const res = mkRes();
    target.http.request('http://api.test/x');
    last().fire('response', res);
    res.push(Buffer.from('chan-body'));
    res.push(null);
    expect(completeBodies).toContain('chan-body'); // arrived on the 'complete' channel
  });
});

// The wrappers call the originals from ONE place each: what node throws for the application's arguments (`http.request('not a url')`:
// ERR_INVALID_URL; `req.write(5)`: ERR_INVALID_ARG_TYPE) is raised right there, above the application's call. That place is the
// SDK's (when the SDK is bundled with the application, no path tells them apart), never the grouping location.
describe('createNodeHttpInterceptor: the wrappers are never the user frame', () => {
  const nodeRefusal = (code: string): never => {
    const error = new TypeError(code);
    (error as { code?: string }).code = code;
    throw error;
  };
  const check = (caughtError: unknown, appFunction: string) => {
    const frames = (buildCrashJson(caughtError, { parseStack: parseV8Stack }) as CrashJson)
      .exception.frames;
    const shown = JSON.stringify(frames);
    const wrapper = frames.findIndex((f) => /http-interceptor\.ts/.test(f.trace));
    expect(wrapper, shown).toBeGreaterThan(0); // never vacuous: the wrapper IS on the stack, under the original
    expect(frames[wrapper]?.user, shown).toBe(false);
    expect(frames.slice(wrapper).find((f) => f.user === true)?.data?.member, shown).toBe(
      appFunction,
    );
  };

  it('http.request refusing its URL; the probe emits nothing', () => {
    const { target } = makeTarget();
    target.http.request = function nativeRequest(): never {
      return nodeRefusal('ERR_INVALID_URL');
    } as never;
    const interceptor = createNodeHttpInterceptor({ target });
    const events: NetworkEvent[] = [];
    interceptor.onAny((_stage, payload) => events.push(payload as NetworkEvent));
    interceptor.start();
    let thrown: unknown;
    function appRequests(): void {
      try {
        target.http.request('not a url');
      } catch (error) {
        thrown = error;
      }
    }
    appRequests();
    expect((thrown as { code?: string }).code).toBe('ERR_INVALID_URL');
    expect(events).toEqual([]); // neither the probe nor the refused call
    check(thrown, 'appRequests');
  });

  it('req.write / req.end refusing their chunk: the body wrappers are not the user frame either', () => {
    class RefusingReq extends FakeReq {
      override write(...args: unknown[]): boolean {
        if (typeof args[0] === 'number') nodeRefusal('ERR_INVALID_ARG_TYPE');
        return super.write(...args);
      }
      override end(...args: unknown[]): this {
        if (typeof args[0] === 'number') nodeRefusal('ERR_INVALID_ARG_TYPE');
        return super.end(...args);
      }
    }
    const { target } = makeTarget();
    target.http.request = (() => new RefusingReq()) as never;
    const interceptor = createNodeHttpInterceptor({ target });
    const events: NetworkEvent[] = [];
    interceptor.onAny((_stage, payload) => events.push(payload as NetworkEvent));
    interceptor.start();
    const req = target.http.request('http://example.test/', { method: 'POST' }) as RefusingReq;
    expect(events.map((e) => e.type)).toEqual(['before']); // the application's request, and nothing of the probes
    let wrote: unknown;
    let ended: unknown;
    function appWrites(): void {
      try {
        req.write(5);
      } catch (error) {
        wrote = error;
      }
    }
    function appEnds(): void {
      try {
        req.end(5);
      } catch (error) {
        ended = error;
      }
    }
    appWrites();
    appEnds();
    expect((wrote as { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
    expect((ended as { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
    check(wrote, 'appWrites');
    check(ended, 'appEnds');
  });

  // The emit wrapper calls node's own `emit`: what that emit throws carries the wrapper's frame right under node's. The registration
  // (`markSdkWrapper` over `#observeEmit` in onActivate) is what keeps that frame from being the first user frame.
  describe("the emit wrapper: what node's emit throws never has the SDK's frame as the user frame", () => {
    const instrumentedRequest = (): FakeReq => {
      const { target, last } = makeTarget();
      createNodeHttpInterceptor({ target }).start();
      target.http.request('http://api.test/e');
      return last();
    };

    it("a non-Error 'error' nobody handles: node's ERR_UNHANDLED_ERROR, made inside emit (its stack starts there)", () => {
      const req = instrumentedRequest();
      let thrown: unknown;
      function appEmitsAnError(): void {
        try {
          req.emit('error', 'kaput');
        } catch (error) {
          thrown = error;
        }
      }
      appEmitsAnError();
      expect((thrown as { code?: string }).code).toBe('ERR_UNHANDLED_ERROR');
      check(thrown, 'appEmitsAnError');
    });

    it("an application 'response' / 'error' listener that throws: the wrapper frame under it is never the user's", () => {
      const req = instrumentedRequest();
      function onResponse(): never {
        throw new Error('listener threw');
      }
      req.on('response', onResponse);
      req.on('error', onResponse);
      const thrownBy = (event: string, arg: unknown): unknown => {
        let thrown: unknown;
        function appEmits(): void {
          try {
            req.emit(event, arg);
          } catch (error) {
            thrown = error;
          }
        }
        appEmits();
        return thrown;
      };
      for (const thrown of [thrownBy('response', mkRes()), thrownBy('error', new Error('x'))]) {
        expect((thrown as Error).message).toBe('listener threw');
        const frames = (buildCrashJson(thrown, { parseStack: parseV8Stack }) as CrashJson).exception
          .frames;
        const shown = JSON.stringify(frames);
        expect(frames.find((f) => f.user === true)?.data?.member, shown).toBe('FakeReq.onResponse');
        const wrapper = frames.findIndex((f) => /http-interceptor\.ts/.test(f.trace));
        expect(wrapper, shown).toBeGreaterThan(0);
        expect(frames[wrapper]?.user, shown).toBe(false);
        expect(frames.slice(wrapper).find((f) => f.user === true)?.data?.member, shown).toBe(
          'appEmits',
        );
      }
    });
  });
});
