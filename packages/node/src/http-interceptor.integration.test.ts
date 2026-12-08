import { Buffer } from 'node:buffer';
import http, { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import process from 'node:process';
import { inspect } from 'node:util';
import type { NetworkEvent } from '@bugsee/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeHttpInterceptor as createInterceptorUntracked } from './http-interceptor';

// Every interceptor made here is fully deactivated after each test: `stop()` alone leaves one ACTIVE while its `onAny` subscriber
// is attached (subscriber presence), which left a test's wrap of the real node:http installed for the next test (round 22: a second
// SDK 'error' listener on every later request).
const made: ReturnType<typeof createInterceptorUntracked>[] = [];
const createNodeHttpInterceptor: typeof createInterceptorUntracked = (options) => {
  const interceptor = createInterceptorUntracked(options);
  made.push(interceptor);
  return interceptor;
};
afterEach(() => {
  for (const interceptor of made.splice(0)) {
    interceptor.removeAllListeners();
    interceptor.stop();
  }
});

// Real node:http integration for the interceptor. The unit tests use a fake target whose `get` is an
// independent fn, so they cannot exercise the real-world subtlety the impl relies on: node's
// http.get calls its lexically-scoped request (NOT the patched exports.request), so wrapping BOTH
// request and get must not double-capture. This drives a genuine http.get against a loopback server
// and asserts exactly one before + one complete.

describe('createNodeHttpInterceptor — real node:http', () => {
  let server: Server;
  let origin: string;

  beforeEach(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('captures a real http.get exactly once (wrapping request + get never double-captures)', async () => {
    const interceptor = createNodeHttpInterceptor(); // default target = the real node:http/https
    const events: NetworkEvent[] = [];
    interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
    interceptor.start(); // patches the real node:http request + get

    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`${origin}/x`, (res) => {
          res.on('data', () => {});
          res.on('end', () => resolve());
        });
        req.on('error', reject);
      });
      await new Promise((resolve) => setImmediate(resolve)); // let the 'response' listener settle
    } finally {
      interceptor.stop(); // restore the real node:http
    }

    // Exactly one metadata before + one metadata complete (the `ok` response body adds a `complete`
    // OVERRIDE amendment — that is the F.4b body capture, not a double-capture of the request).
    expect(events.filter((e) => e.type === 'before' && !e.override)).toHaveLength(1);
    expect(events.filter((e) => e.type === 'complete' && !e.override)).toHaveLength(1);
    const before = events.find((e) => e.type === 'before');
    expect(before?.mechanism).toBe('http');
    expect(before?.method).toBe('GET');
    expect(before?.url).toBe(`${origin}/x`);
    expect(events.find((e) => e.type === 'complete' && !e.override)?.status).toBe(200);
    expect(events.find((e) => e.override && e.type === 'complete')?.custom?.body).toBe('ok');
  });

  it('captures a real POST request body via write/end patching (override amendment, passthrough)', async () => {
    const received: string[] = [];
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      req.on('data', (c) => received.push(String(c))); // the server still receives the full body
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
      });
    });
    const interceptor = createNodeHttpInterceptor({ newId: () => 'h1' });
    const events: NetworkEvent[] = [];
    interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
    interceptor.start();
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          `${origin}/x`,
          { method: 'POST', headers: { 'content-type': 'text/plain' } },
          (res) => {
            res.on('data', () => {});
            res.on('end', () => resolve());
          },
        );
        req.on('error', reject);
        req.write('hello ');
        req.end('world');
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      interceptor.stop();
    }
    // the SDK captured the request body as an override amendment...
    const amendment = events.find((e) => e.override === true);
    expect(amendment?.type).toBe('before');
    expect(amendment?.custom?.body).toBe('hello world');
    // ...and the server still received the unaltered body (pass-through, no app-behavior change)
    expect(received.join('')).toBe('hello world');
  });

  it('captures a real response body via push observation (client still receives it via on(data))', async () => {
    server.removeAllListeners('request');
    server.on('request', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('response-payload');
    });
    const interceptor = createNodeHttpInterceptor();
    const events: NetworkEvent[] = [];
    interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
    interceptor.start();
    let clientBody = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`${origin}/x`, (res) => {
          res.setEncoding('utf8');
          res.on('data', (c) => {
            clientBody += c;
          });
          res.on('end', () => resolve());
        });
        req.on('error', reject);
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      interceptor.stop();
    }
    const amendment = events.find((e) => e.override === true && e.type === 'complete');
    expect(amendment?.custom?.body).toBe('response-payload'); // SDK observed it via push
    expect(clientBody).toBe('response-payload'); // the app still received the full body
  });

  it('does not break a paused-mode async-iterating response consumer (the flowing-mode hazard)', async () => {
    server.removeAllListeners('request');
    // A LARGE body + a delay before iterating: a naive res.on('data') observer forces flowing mode at
    // 'response' time, so the body drains into the void before the delayed `for await` starts and the
    // app loses bytes. The push observer never changes the mode, so the app receives all of it.
    const big = 'x'.repeat(100_000);
    server.on('request', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(big);
    });
    const interceptor = createNodeHttpInterceptor({ maxBodyBytes: 200_000 });
    const events: NetworkEvent[] = [];
    interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
    interceptor.start();
    let clientBody = '';
    try {
      const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        const req = http.get(`${origin}/x`, resolve);
        req.on('error', reject);
      });
      // Delay so a (hypothetical) flowing-mode observer would have already drained+lost the body.
      await new Promise((resolve) => setTimeout(resolve, 30));
      // Consume in PAUSED mode via async iteration — the push observer must not have stolen these chunks.
      for await (const chunk of res) {
        clientBody += String(chunk);
      }
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      interceptor.stop();
    }
    expect(clientBody).toBe(big); // app's async iteration received the FULL body (no flow-mode theft)
    const amendment = events.find((e) => e.override === true && e.type === 'complete');
    expect(amendment?.custom?.body).toBe(big); // and the SDK still captured it
  });

  // Round 22: the SDK's 'error' listener is installed when the request is made, so it runs BEFORE the application's own. A read of the
  // error that throws (a `message` / `name` / `code` getter, a revoked Proxy) threw out of `req.emit('error')`: the application's
  // listener never ran and the throw reached the caller. And the message was copied whole into the captured event (a 50 MB one too).
  describe('a hostile error value on a real ClientRequest', () => {
    const withMessageGetter = (): Error => {
      const error = new Error('x');
      Object.defineProperty(error, 'message', {
        get() {
          throw new Error('message getter');
        },
      });
      return error;
    };
    const withNameAndCodeGetters = (): Error => {
      const error = new Error('named');
      for (const key of ['name', 'code']) {
        Object.defineProperty(error, key, {
          get() {
            throw new Error(`${key} getter`);
          },
        });
      }
      return error;
    };
    const revoked = (): unknown => {
      const r = Proxy.revocable(new Error('r'), {});
      r.revoke();
      return r.proxy;
    };

    // Emits `hostile` as the request's error while the request is in flight, the application listening; returns what it saw.
    const emitOnRealRequest = async (
      hostile: unknown,
    ): Promise<{ appSaw: unknown[]; threw: unknown; events: NetworkEvent[] }> => {
      server.removeAllListeners('request');
      server.on('request', (_req, res) => setTimeout(() => res.end('late'), 200));
      const interceptor = createNodeHttpInterceptor();
      const events: NetworkEvent[] = [];
      interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
      interceptor.start();
      const appSaw: unknown[] = [];
      let threw: unknown;
      try {
        const req = http.request(`${origin}/x`);
        req.on('error', (e) => appSaw.push(e));
        req.end();
        await new Promise((resolve) => setTimeout(resolve, 20));
        try {
          req.emit('error', hostile);
        } catch (error) {
          threw = error;
        }
        req.destroy();
      } finally {
        interceptor.stop();
      }
      return { appSaw, threw, events };
    };

    it.each([
      ['a throwing message getter', withMessageGetter, 'unknown error'],
      ['throwing name and code getters', withNameAndCodeGetters, 'named'],
      ['a revoked Proxy', revoked, 'unknown error'],
    ])('never throws into the emit for %s: the application listener gets the very value, the event a safe text', async (_label, make, text) => {
      const hostile = make();
      const { appSaw, threw, events } = await emitOnRealRequest(hostile);
      expect(threw).toBeUndefined();
      expect(appSaw).toHaveLength(1);
      expect(appSaw[0]).toBe(hostile);
      const failed = events.find((e) => e.type === 'error');
      expect(failed?.customError).toBe(text);
      expect(failed?.custom?.error).toBe(text);
    });

    it('bounds a 50 MB message to 1,024 characters in the event', async () => {
      const { appSaw, events } = await emitOnRealRequest(new Error('M'.repeat(50 * 1024 * 1024)));
      expect(appSaw).toHaveLength(1);
      const failed = events.find((e) => e.type === 'error');
      expect(failed?.customError).toHaveLength(1024);
      expect(failed?.customError?.startsWith('MMMM')).toBe(true);
      expect(failed?.customError?.endsWith('… [truncated]')).toBe(true);
      expect(failed?.custom?.error).toBe(failed?.customError);
    });

    it('still re-raises the ORIGINAL hostile value when it is the only listener (transparency)', () => {
      const interceptor = createNodeHttpInterceptor();
      const events: NetworkEvent[] = [];
      interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
      const hostile = withMessageGetter();
      let threw: unknown;
      const req = http.request(`${origin}/x`);
      expect(req.listenerCount('error')).toBe(0); // round 23: the SDK adds no listener (it observes the emit)
      try {
        req.emit('error', hostile);
      } catch (error) {
        threw = error;
      }
      req.on('error', () => {});
      req.destroy();
      expect(threw === hostile).toBe(true); // identity, compared without formatting the hostile value
      expect(events.find((e) => e.type === 'error')?.customError).toBe('unknown error');
    });
  });

  // Round 22 sweep: the SDK's 'response' listener is transparent too.
  describe("the SDK's 'response' listener", () => {
    // node dumps (drains) a response nobody listens for: `if (!req.emit('response', res)) res._dump()`. The SDK's listener made that
    // emit return true, so a fire-and-forget request's response was never read and its socket never freed.
    it('a request the application does not listen to the response of: the response is still drained', async () => {
      server.removeAllListeners('request');
      server.on('request', (_req, res) => res.end('z'.repeat(1024 * 1024)));
      const interceptor = createNodeHttpInterceptor();
      const events: NetworkEvent[] = [];
      interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
      const req = http.request(`${origin}/x`);
      req.end();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const res = (req as unknown as { res?: import('node:http').IncomingMessage }).res;
      expect(res?.complete).toBe(true); // read to its end, as node does it uninstrumented
      expect(events.find((e) => e.type === 'complete' && !e.override)?.status).toBe(200);
    });

    it('a response the application listens to is left to it (never drained under it)', async () => {
      server.removeAllListeners('request');
      server.on('request', (_req, res) => res.end('z'.repeat(1024 * 1024)));
      const interceptor = createNodeHttpInterceptor();
      interceptor.onAny(() => {});
      const req = http.request(`${origin}/x`);
      const got = new Promise<import('node:http').IncomingMessage>((resolve) =>
        req.on('response', resolve),
      );
      req.end();
      const res = await got;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(res.complete).toBe(false); // paused at its high-water mark: the application has not read it
      let body = 0;
      for await (const chunk of res) body += (chunk as Buffer).length;
      expect(body).toBe(1024 * 1024);
    });

    it('a hostile response value never throws into the emit: the application listener still runs', () => {
      const interceptor = createNodeHttpInterceptor();
      const events: NetworkEvent[] = [];
      interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
      const req = http.request(`${origin}/x`);
      req.on('error', () => {});
      const appSaw: unknown[] = [];
      req.on('response', (r) => appSaw.push(r));
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      const hostile = Object.defineProperty({}, 'headers', {
        get() {
          throw new Error('headers getter');
        },
      });
      expect(() => req.emit('response', revocable.proxy)).not.toThrow();
      expect(() => req.emit('response', hostile)).not.toThrow();
      req.destroy();
      expect(appSaw).toHaveLength(2);
      expect(appSaw[1]).toBe(hostile);
      // with ours the only listener, it drains what it was given: an unreadable value is not drained, and nothing throws
      const alone = http.request(`${origin}/x`);
      alone.on('error', () => {});
      expect(() => alone.emit('response', revocable.proxy)).not.toThrow();
      alone.destroy();
    });

    it('request options the SDK cannot read the second time are passed through uncaptured, never thrown', () => {
      const interceptor = createNodeHttpInterceptor();
      const events: NetworkEvent[] = [];
      interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
      const { hostname, port } = new URL(origin);
      let reads = 0;
      const options = {
        hostname,
        port,
        path: '/x',
        get headers(): Record<string, string> {
          reads += 1;
          if (reads > 1) throw new Error('read twice');
          return {};
        },
      };
      let req: import('node:http').ClientRequest | undefined;
      expect(() => {
        req = http.request(options);
      }).not.toThrow();
      expect(req).toBeInstanceOf(http.ClientRequest);
      req?.on('error', () => {});
      req?.destroy();
      expect(reads).toBe(2); // node's read, then the SDK's
      expect(events).toEqual([]);
    });
  });

  // Round 23: the SDK decided "the application does not listen" from a listener count read INSIDE its own listener. An application
  // listener added with `prependOnceListener` runs first and removes itself, so the SDK counted itself alone: it DRAINED a response the
  // application was reading (100,000 bytes arrived as 0) and RE-RAISED an error the application had handled (an uncaught exception).
  // The SDK now observes the request's own `emit` and adds no listener, so node decides both exactly as it does uninstrumented.
  describe('the decisions node makes on the request (round 23)', () => {
    const BODY = Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 31 + 7) % 256));
    const serveBody = (): void => {
      server.removeAllListeners('request');
      server.on('request', (_req, res) => res.end(BODY));
    };
    const capture = () => {
      const interceptor = createNodeHttpInterceptor();
      const events: NetworkEvent[] = [];
      interceptor.onAny((_stage, event) => events.push(event as NetworkEvent));
      return events;
    };
    const readAll = (res: import('node:http').IncomingMessage): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });

    type Subscribe = (
      req: import('node:http').ClientRequest,
      listener: (res: import('node:http').IncomingMessage) => void,
    ) => void;
    it.each<[string, Subscribe]>([
      ['prependOnceListener', (req, l) => req.prependOnceListener('response', l)],
      ['prependListener', (req, l) => req.prependListener('response', l)],
      ['on', (req, l) => req.on('response', l)],
      ['once', (req, l) => req.once('response', l)],
    ])('a response listener added with %s gets the body byte-identical', async (_label, subscribe) => {
      serveBody();
      const events = capture();
      const req = http.request(`${origin}/x`);
      const body = new Promise<Buffer>((resolve, reject) => {
        subscribe(req, (res) => readAll(res).then(resolve, reject));
        req.on('error', reject);
      });
      req.end();
      expect((await body).equals(BODY)).toBe(true);
      expect(events.find((e) => e.type === 'complete' && !e.override)?.status).toBe(200);
    });

    it('a consumer that starts reading later still gets the whole body', async () => {
      serveBody();
      capture();
      const body = await new Promise<Buffer>((resolve, reject) => {
        const req = http.get(`${origin}/x`, (res) => {
          setTimeout(() => readAll(res).then(resolve, reject), 50);
        });
        req.on('error', reject);
      });
      expect(body.equals(BODY)).toBe(true);
    });

    it('fire-and-forget responses are still drained: a one-socket agent is not starved', async () => {
      serveBody();
      const events = capture();
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const port = new URL(origin).port;
      try {
        for (let i = 0; i < 3; i++) http.get({ host: '127.0.0.1', port, path: '/x', agent });
        const body = await new Promise<Buffer | 'starved'>((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: '/x', agent }, (res) =>
            readAll(res).then(resolve, reject),
          );
          setTimeout(() => resolve('starved'), 3000);
        });
        expect(body).not.toBe('starved');
        expect((body as Buffer).equals(BODY)).toBe(true);
        expect(events.filter((e) => e.type === 'complete' && !e.override)).toHaveLength(4);
      } finally {
        agent.destroy();
      }
    });

    it("emit('response') returns what node's own emit returns: false with no application listener, true with one", async () => {
      serveBody();
      const events = capture();
      const observe = (req: import('node:http').ClientRequest): Promise<boolean> =>
        new Promise((resolve) => {
          const own = req.emit.bind(req);
          req.emit = ((event: string, ...args: unknown[]) => {
            const returned = own(event, ...args);
            if (event === 'response') resolve(returned);
            return returned;
          }) as typeof req.emit;
        });
      const alone = http.request(`${origin}/x`);
      const aloneReturned = observe(alone);
      alone.end();
      expect(await aloneReturned).toBe(false);
      const listened = http.request(`${origin}/x`);
      const listenedReturned = observe(listened);
      listened.on('response', (res) => res.resume());
      listened.end();
      expect(await listenedReturned).toBe(true);
      expect(events.filter((e) => e.type === 'complete' && !e.override)).toHaveLength(2);
    });

    // Round 24: the per-instance wrappers (`emit`, and with body capture `write` / `end` and the response's `push`) were own
    // ENUMERABLE properties, so `Object.keys(req)` and `util.inspect(req)` listed them where an uninstrumented request does not.
    it('Object.keys and util.inspect of a real request and its response equal an uninstrumented one', async () => {
      serveBody();
      const plain = http.request(`${origin}/x`, { agent: false }); // made before the SDK patches node:http
      const events = capture();
      const traced = http.request(`${origin}/x`, { agent: false });
      expect(Object.hasOwn(traced, 'emit')).toBe(true); // instrumented: the comparison is not vacuous
      expect(Object.hasOwn(traced, 'write')).toBe(true);
      expect(Object.hasOwn(plain, 'emit')).toBe(false);
      expect(Object.keys(traced)).toEqual(Object.keys(plain));
      expect(inspect(traced, { depth: 2 })).toBe(inspect(plain, { depth: 2 }));
      const responseOf = (req: import('node:http').ClientRequest) =>
        new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
          req.on('response', resolve);
          req.on('error', reject);
          req.end();
        });
      const [tracedRes, plainRes] = await Promise.all([responseOf(traced), responseOf(plain)]);
      expect(Object.hasOwn(tracedRes, 'push')).toBe(true);
      expect(Object.keys(tracedRes)).toEqual(Object.keys(plainRes));
      const [a, b] = await Promise.all([readAll(tracedRes), readAll(plainRes)]);
      expect(a.equals(BODY) && b.equals(BODY)).toBe(true);
      expect(events.filter((e) => e.type === 'complete').map((e) => e.override === true)).toEqual([
        false,
        true,
      ]);
    });

    it('adds no listener of its own to the request', () => {
      capture();
      const req = http.request(`${origin}/x`);
      expect(req.listenerCount('response')).toBe(0);
      expect(req.listenerCount('error')).toBe(0);
      req.on('error', () => {});
      req.destroy();
    });

    it.each<[string, (req: import('node:http').ClientRequest, l: (e: unknown) => void) => void]>([
      ['prependOnceListener', (req, l) => req.prependOnceListener('error', l)],
      ['prependListener', (req, l) => req.prependListener('error', l)],
      ['on', (req, l) => req.on('error', l)],
      ['once', (req, l) => req.once('error', l)],
    ])('an error the application handles with %s is never re-raised, and is still captured', (_label, subscribe) => {
      const events = capture();
      const req = http.request(`${origin}/x`);
      const appSaw: unknown[] = [];
      subscribe(req, (e) => appSaw.push(e));
      const err = new Error('handled');
      let returned: unknown;
      expect(() => {
        returned = req.emit('error', err);
      }).not.toThrow();
      expect(returned).toBe(true);
      expect(appSaw).toEqual([err]);
      expect(events.find((e) => e.type === 'error')?.customError).toBe('handled');
      req.on('error', () => {});
      req.destroy();
    });

    it('an error nobody handles still throws exactly as node throws it (the same object), and is captured first', () => {
      const events = capture();
      const req = http.request(`${origin}/x`);
      const err = new Error('unhandled');
      let threw: unknown;
      try {
        req.emit('error', err);
      } catch (error) {
        threw = error;
      }
      expect(threw).toBe(err);
      expect(events.find((e) => e.type === 'error')?.customError).toBe('unhandled');
      req.on('error', () => {});
      req.destroy();
    });

    it('a REAL connection error handled with prependOnceListener does not crash the process', async () => {
      const events = capture();
      const uncaught: unknown[] = [];
      const onUncaught = (e: unknown): void => {
        uncaught.push(e);
      };
      const vitestListeners = process.listeners('uncaughtException');
      process.removeAllListeners('uncaughtException');
      process.on('uncaughtException', onUncaught);
      try {
        const handled = await new Promise<unknown>((resolve) => {
          const req = http.get('http://127.0.0.1:1/');
          req.prependOnceListener('error', resolve);
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect((handled as { code?: unknown }).code).toBe('ECONNREFUSED');
        expect(uncaught).toEqual([]);
        expect(events.find((e) => e.type === 'error')?.customError).toContain('ECONNREFUSED');
      } finally {
        process.removeListener('uncaughtException', onUncaught);
        for (const l of vitestListeners) process.on('uncaughtException', l);
      }
    });
  });
});
