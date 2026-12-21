import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import type { BugseeClient } from '@bugsee/core';
import type { Transaction } from '@bugsee/performance';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpServerInterceptor, type HttpServerInterceptor } from './http-server-interceptor';
import { createNodeRequestContextStore, type RequestContextStore } from './request-context-store';
import { getActiveServerSpan } from './server-instrument';

// Integration: the REAL node:http Server, instrumented via the REAL http.Server.prototype.emit patch (no
// injected target — exercises the production wiring). Proves context is active in the handler, the txn
// finishes on the response, concurrent + keep-alive requests stay isolated (run-scoping), a client abort
// is CANCELLED, and uninstall restores the pristine prototype.

const fakeTxn = (): Transaction =>
  ({
    getTraceId: () => 'trace-1',
    getSpanId: () => 'span-1',
    isSampled: () => true,
    isFinished: vi.fn(() => false),
    setName: vi.fn(),
    setAttribute: vi.fn(),
    setDescription: vi.fn(),
    setStatus: vi.fn(),
    startChildSpan: vi.fn(),
    recordChildSpan: vi.fn(),
    getStatus: () => 'OK' as const,
    getOperation: () => 'http.server',
    getDescription: () => undefined,
    getName: () => 'name',
    // Required so server-instrument's manual-rename check (transaction.getAttributes()) runs for
    // real instead of degrading via a defensive catch — see server-instrument.ts's `manuallyRenamed` read.
    getAttributes: vi.fn(() => ({})),
    finish: vi.fn(),
  }) satisfies Transaction;

const finishedWith = (t: Transaction | undefined, outcome: string): boolean =>
  t !== undefined &&
  (t.finish as unknown as { mock: { calls: unknown[][] } }).mock.calls.some(
    (c) => c[0] === outcome,
  );

const until = async (pred: () => boolean, timeoutMs = 2000): Promise<void> => {
  for (let waited = 0; !pred(); waited += 10) {
    if (waited > timeoutMs) {
      throw new Error('until() timed out');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
};

let store: RequestContextStore;
let txns: Transaction[];
let interceptor: HttpServerInterceptor;
let client: BugseeClient;
const servers: http.Server[] = [];

beforeEach(() => {
  store = createNodeRequestContextStore();
  txns = [];
  const startTransaction = vi.fn(() => {
    const t = fakeTxn();
    txns.push(t);
    return t;
  });
  client = {
    getServiceProvider: () => ({ getImmediate: () => store }),
    ext: () => ({ startTransaction }),
    logException: vi.fn(() => Promise.resolve()),
  } as unknown as BugseeClient;
  interceptor = createHttpServerInterceptor({ getClient: () => client });
  interceptor.install();
});

afterEach(async () => {
  interceptor.uninstall();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

const serve = async (
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<number> => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

const get = (
  port: number,
  path: string,
  agent?: http.Agent,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> =>
  new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, ...(agent ? { agent } : {}) }, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
  });

// Round 22: the patched emit read the request (`headers`, `method`, `url`) and, on 'close', the response (`writableFinished`,
// `statusCode`) unguarded. A server built with its own IncomingMessage / ServerResponse classes (`createServer({ IncomingMessage })`)
// whose getter throws made `server.emit('request')` throw — the application's handler never ran — or threw out of `res.emit('close')`.
describe('http-server-interceptor (real node:http): hostile request / response classes', () => {
  const serveWith = async (
    options: http.ServerOptions,
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<number> => {
    const server = http.createServer(options, handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  };

  // (`method` is not among them: node itself reads it, building the ServerResponse, before any 'request' emit.)
  it.each([
    'url',
    'headers',
  ] as const)('a request whose %s getter throws is served UNinstrumented: the handler runs, no throw', async (field) => {
    class Hostile extends http.IncomingMessage {}
    const values = new WeakMap<object, unknown>();
    // Node 22 serves `headers` from a lazy accessor of its own (parsed from rawHeaders on first read): keep it as the
    // source of the real value, where there is one.
    const native = Object.getOwnPropertyDescriptor(http.IncomingMessage.prototype, field);
    const real = (self: object): unknown =>
      native?.get !== undefined ? native.get.call(self) : values.get(self);
    Object.defineProperty(Hostile.prototype, field, {
      configurable: true,
      set(this: object, value: unknown) {
        if (native?.set !== undefined) native.set.call(this, value);
        else values.set(this, value); // node assigns it while parsing
      },
      get(this: object): unknown {
        if (handled) return real(this); // the handler may read it
        // node's OWN read is answered (Node 22's parserOnIncoming reads `headers` before any 'request' emit): the
        // hostility is aimed at the reads above it, the SDK's emit patch included. The caller is frame 2 of the stack.
        if (/\bparserOnIncoming\b/.test(new Error().stack?.split('\n')[2] ?? '')) {
          return real(this);
        }
        throw new Error(`${field} getter`);
      },
    });
    let handled = false;
    const port = await serveWith({ IncomingMessage: Hostile }, (_req, res) => {
      handled = true;
      res.end('served');
    });
    const r = await get(port, '/x');
    expect(r.body).toBe('served');
    expect(txns).toHaveLength(0); // not instrumented: the SDK could not read the request
  });

  it("a response whose statusCode getter throws on 'close': no throw out of the emit, the txn is cancelled", async () => {
    let throwing = false;
    class Hostile extends http.ServerResponse {}
    const statuses = new WeakMap<object, number>();
    Object.defineProperty(Hostile.prototype, 'statusCode', {
      configurable: true,
      get(this: object): number {
        if (throwing) throw new Error('statusCode getter');
        return statuses.get(this) ?? 200;
      },
      set(this: object, value: number) {
        statuses.set(this, value); // node assigns it in the constructor
      },
    });
    const closeSeen: boolean[] = [];
    const port = await serveWith({ ServerResponse: Hostile as never }, (_req, res) => {
      res.on('close', () => closeSeen.push(true)); // the application's, after the SDK's
      res.end('served');
      throwing = true;
    });
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('uncaughtException', onUncaught);
    try {
      const r = await get(port, '/x');
      expect(r.body).toBe('served');
      await until(() => closeSeen.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(uncaught).toEqual([]);
    expect(txns[0]?.finish).toHaveBeenCalledWith('CANCELLED');
  });
});

describe('http-server-interceptor (real node:http)', () => {
  it('instruments a real request: context active in the handler, txn finishes OK', async () => {
    let ctxId: string | undefined;
    const port = await serve((_req, res) => {
      ctxId = store.getCurrent()?.contextId;
      res.statusCode = 201;
      res.end('ok');
    });
    const r = await get(port, '/widgets/42?q=1');
    expect(r.body).toBe('ok');
    expect(r.status).toBe(201);
    expect(ctxId).toBeDefined(); // context was active inside the handler
    await until(() => finishedWith(txns[0], 'OK'));
    expect(txns).toHaveLength(1); // exactly one txn — txns[0] IS this request's
    expect(txns[0]?.setName).toHaveBeenCalledWith('GET /widgets/42'); // query stripped
    expect(txns[0]?.setAttribute).toHaveBeenCalledWith('http.status_code', 201);
  });

  it('finishes a real 5xx response as ERROR', async () => {
    const port = await serve((_req, res) => {
      res.statusCode = 500;
      res.end('boom');
    });
    await get(port, '/fail');
    await until(() => finishedWith(txns[0], 'ERROR'));
    expect(txns).toHaveLength(1);
    expect(txns[0]?.setAttribute).toHaveBeenCalledWith('http.status_code', 500);
  });

  it("a refiner's route set on 'finish' lands in the txn name (owner finishes on 'close', after)", async () => {
    const port = await serve((_req, res) => {
      // a dedicated adapter would refine the route on res 'finish' — which fires BEFORE the owner's 'close'.
      res.on('finish', () =>
        getActiveServerSpan({ getClient: () => client })?.setRoute('/widgets/:id'),
      );
      res.end('ok');
    });
    await get(port, '/widgets/42');
    await until(() => finishedWith(txns[0], 'OK'));
    expect(txns).toHaveLength(1);
    expect(txns[0]?.setName).toHaveBeenCalledWith('GET /widgets/:id'); // refined route in the finished name
  });

  it('isolates concurrent in-flight requests — distinct contexts, each stable across an await', async () => {
    const seen: Array<{ before?: string; after?: string }> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const port = await serve(async (_req, res) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const before = store.getCurrent()?.contextId;
      await new Promise((r) => setTimeout(r, 40));
      const after = store.getCurrent()?.contextId;
      inFlight -= 1;
      seen.push({ before, after });
      res.end('ok');
    });
    await Promise.all([get(port, '/a'), get(port, '/b')]);
    expect(maxInFlight).toBe(2); // the two requests were genuinely in-flight at the same time
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.before).toBeDefined();
      expect(s.before).toBe(s.after); // context survives the await within a request
    }
    expect(seen[0]?.before).not.toBe(seen[1]?.before); // the two requests had distinct contexts
  });

  it('does not leak context across keep-alive requests on one socket', async () => {
    const ids: Array<string | undefined> = [];
    let connections = 0;
    const server = http.createServer((_req, res) => {
      ids.push(store.getCurrent()?.contextId);
      res.end('ok');
    });
    server.on('connection', () => {
      connections += 1;
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    await get(port, '/1', agent);
    await get(port, '/2', agent);
    agent.destroy();
    expect(connections).toBe(1); // both requests reused ONE socket — the leak-test is meaningful
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBeDefined();
    expect(ids[0]).not.toBe(ids[1]); // distinct per request on the reused socket (run-scoping reverts)
  });

  it('marks a client-aborted request CANCELLED', async () => {
    const port = await serve(() => {
      // never respond — hold the request open so the client can abort it
    });
    const req = http.get({ host: '127.0.0.1', port, path: '/slow' });
    req.on('error', () => {}); // swallow the abort error
    await until(() => txns.length > 0); // server received the request + opened a txn
    req.destroy(); // client abort
    await until(() => finishedWith(txns[0], 'CANCELLED'));
    expect(txns).toHaveLength(1); // one txn — txns[0] IS the aborted request's
    expect(finishedWith(txns[0], 'CANCELLED')).toBe(true);
    expect(finishedWith(txns[0], 'OK')).toBe(false);
  });

  it('writes the BE→FE return headers onto a REAL response when traceResponse is opted in', async () => {
    // Swap the default interceptor for one with traceResponse on (afterEach uninstalls whatever `interceptor` is).
    interceptor.uninstall();
    interceptor = createHttpServerInterceptor({
      getClient: () => client,
      traceResponse: {
        traceresponse: true,
        serverTiming: true,
        // also emit the CORS-exposure headers so a cross-origin FE can READ the two above.
        timingAllowOrigin: '*',
        exposeTraceresponse: true,
      },
    });
    interceptor.install();
    const port = await serve((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    const { headers } = await get(port, '/x');
    // The real http.Server.prototype.emit patch wrote them before the handler flushed the response.
    expect(headers.traceresponse).toBe('00-trace-1-span-1-01');
    expect(headers['server-timing']).toBe('traceparent;desc="00-trace-1-span-1-01"');
    // cross-origin exposure on a REAL response.
    expect(headers['timing-allow-origin']).toBe('*');
    expect(headers['access-control-expose-headers']).toBe('traceresponse');
  });

  describe('same-origin return headers are ON by default (#573)', () => {
    const CTX = '00-trace-1-span-1-01';

    it('a plain response carries traceresponse + Server-Timing with NO configuration, and no cross-origin headers', async () => {
      const port = await serve((_req, res) => {
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers.traceresponse).toBe(CTX);
      expect(headers['server-timing']).toBe(`traceparent;desc="${CTX}"`);
      expect(headers['timing-allow-origin']).toBeUndefined();
      expect(headers['access-control-expose-headers']).toBeUndefined();
    });

    it('traceResponse:false opts out of every header', async () => {
      interceptor.uninstall();
      interceptor = createHttpServerInterceptor({ getClient: () => client, traceResponse: false });
      interceptor.install();
      const port = await serve((_req, res) => {
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers.traceresponse).toBeUndefined();
      expect(headers['server-timing']).toBeUndefined();
    });

    it('an app Server-Timing added with appendHeader coexists with ours (both entries are sent)', async () => {
      const port = await serve((_req, res) => {
        res.appendHeader('Server-Timing', 'db;dur=5');
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['server-timing']).toBe(`db;dur=5, traceparent;desc="${CTX}"`);
    });

    it('an app that REPLACES Server-Timing keeps its own entry; ours is added next to it (written at head time)', async () => {
      const port = await serve((_req, res) => {
        res.setHeader('Server-Timing', 'db;dur=5');
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['server-timing']).toBe(`db;dur=5, traceparent;desc="${CTX}"`);
      expect(headers.traceresponse).toBe(CTX);
    });

    // The SDK must not change how node handles the app's own `writeHead(status, headers)` argument.
    const rawHead = (port: number, path: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
        });
        let data = '';
        sock.on('data', (c) => {
          data += c;
        });
        sock.on('end', () => resolve(data.split('\r\n\r\n')[0] ?? ''));
        sock.on('error', reject);
      });

    it('an app traceresponse set with setHeader (e.g. forwarded from upstream) is kept', async () => {
      const port = await serve((_req, res) => {
        res.setHeader('traceresponse', 'APP-UPSTREAM');
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers.traceresponse).toBe('APP-UPSTREAM');
    });

    it('setHeader + a writeHead argument that names Server-Timing: both entries reach the client', async () => {
      const port = await serve((_req, res) => {
        res.setHeader('X-Powered-By', 'Express');
        res.writeHead(200, { 'Server-Timing': 'app;dur=2' });
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['server-timing']).toBe(`app;dur=2, traceparent;desc="${CTX}"`);
      expect(headers['x-powered-by']).toBe('Express');
      expect(headers.traceresponse).toBe(CTX);
    });

    it('writeHead with a flat array keeps EVERY repeated header (Set-Cookie) and adds ours', async () => {
      const port = await serve((_req, res) => {
        res.writeHead(200, ['Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'x-app', 'y']);
        res.end('ok');
      });
      const head = await rawHead(port, '/x');
      expect(head).toContain('Set-Cookie: a=1');
      expect(head).toContain('Set-Cookie: b=2');
      expect(head).toContain('x-app: y');
      expect(head).toContain(`traceresponse: ${CTX}`);
      expect(head).toContain(`Server-Timing: traceparent;desc="${CTX}"`);
    });

    it('a failed headerless writeHead the app retries WITH an array argument keeps node semantics (repeated Set-Cookie intact)', async () => {
      const port = await serve((_req, res) => {
        try {
          res.writeHead(1000);
        } catch {
          // the app recovers
        }
        res.writeHead(200, [
          ['Set-Cookie', 'a=1'],
          ['Set-Cookie', 'b=2'],
        ] as unknown as string[]);
        res.end('ok');
      });
      const head = await rawHead(port, '/x');
      expect(head).toContain('Set-Cookie: a=1');
      expect(head).toContain('Set-Cookie: b=2');
      expect(head).toContain(`traceresponse: ${CTX}`);
    });

    it('writeHead(status, headersObject, null): node applies the object (obj ??= reason), ours is added to it', async () => {
      const port = await serve((_req, res) => {
        res.writeHead(200, { 'x-app': '1' } as never, null as never);
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['x-app']).toBe('1');
      expect(headers.traceresponse).toBe(CTX);
    });

    it('an app header set first, a bad head caught and retried: each of our headers is written exactly once', async () => {
      const port = await serve((_req, res) => {
        res.setHeader('Server-Timing', 'app');
        try {
          res.writeHead(1000);
        } catch {
          // the app recovers
        }
        res.writeHead(200);
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['server-timing']).toBe(`app, traceparent;desc="${CTX}"`);
    });

    it('a library that REASSIGNS res.writeHead afterwards (on-headers style) keeps working and keeps our headers', async () => {
      const port = await serve((_req, res) => {
        const wrapped = res.writeHead;
        res.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
          this.setHeader('x-lib', 'y');
          return (wrapped as (...a: unknown[]) => unknown).apply(this, args);
        } as never;
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['x-lib']).toBe('y');
      expect(headers.traceresponse).toBe(CTX);
    });

    it('writeHead with an array of pairs does not throw and carries ours', async () => {
      const port = await serve((_req, res) => {
        res.writeHead(200, [
          ['x-a', '1'],
          ['x-b', '2'],
        ] as unknown as string[]);
        res.end('ok');
      });
      const head = await rawHead(port, '/x');
      expect(head).toContain('x-a: 1');
      expect(head).toContain('x-b: 2');
      expect(head).toContain(`traceresponse: ${CTX}`);
    });

    it('writeHead with two spellings of one name sends both values, as without the SDK', async () => {
      const port = await serve((_req, res) => {
        res.writeHead(200, { 'X-A': '1', 'x-a': '2' });
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['x-a']).toBe('1, 2');
      expect(headers.traceresponse).toBe(CTX);
    });

    it("an app Server-Timing / traceresponse inside the writeHead argument: Server-Timing gets ours too, the singleton stays the app's", async () => {
      const port = await serve((_req, res) => {
        res.writeHead(200, 'OK', { 'server-timing': 'db;dur=5', TraceResponse: 'app-own' });
        res.end('ok');
      });
      const { headers } = await get(port, '/x');
      expect(headers['server-timing']).toBe(`db;dur=5, traceparent;desc="${CTX}"`);
      expect(headers.traceresponse).toBe('app-own');
    });

    it("the app's writeHead headers object is not mutated", async () => {
      const mine = { 'x-a': '1' };
      const port = await serve((_req, res) => {
        res.writeHead(200, mine);
        res.end('ok');
      });
      await get(port, '/x');
      expect(mine).toEqual({ 'x-a': '1' });
    });

    it("a response that calls writeHead twice behaves as before (second call is node's own error)", async () => {
      let second: unknown;
      const port = await serve((_req, res) => {
        res.writeHead(200);
        try {
          res.writeHead(200);
        } catch (e) {
          second = e;
        }
        res.end('ok');
      });
      await get(port, '/x');
      expect(String((second as Error)?.message ?? second)).toMatch(/headers|sent/i);
    });

    it('a response whose headers were flushed before the patch ran is left alone', async () => {
      const port = await serve((_req, res) => {
        res.end('ok');
      });
      // Pre-flush at the emit boundary: a listener registered BEFORE the patch cannot exist, so flush via a
      // wrapping emit installed on top of the patched one.
      const server = servers[servers.length - 1] as http.Server;
      const patchedEmit = server.emit.bind(server);
      server.emit = ((event: string | symbol, ...args: unknown[]) => {
        if (event === 'request') {
          (args[1] as http.ServerResponse).flushHeaders();
        }
        return patchedEmit(event as string, ...args);
      }) as typeof server.emit;
      const { headers, body } = await get(port, '/x');
      expect(body).toBe('ok');
      expect(headers.traceresponse).toBeUndefined();
      expect(headers['server-timing']).toBeUndefined();
    });

    it('a chunked streaming response and an SSE stream are delivered intact with the headers', async () => {
      const port = await serve((req, res) => {
        if (req.url === '/sse') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write('data: one\n\n');
          setTimeout(() => {
            res.write('data: two\n\n');
            res.end();
          }, 20);
          return;
        }
        res.write('part1,');
        setTimeout(() => {
          res.write('part2');
          res.end();
        }, 20);
      });
      const stream = await get(port, '/stream');
      expect(stream.body).toBe('part1,part2');
      expect(stream.headers['transfer-encoding']).toBe('chunked');
      expect(stream.headers.traceresponse).toBe(CTX);
      const sse = await get(port, '/sse');
      expect(sse.body).toBe('data: one\n\ndata: two\n\n');
      expect(sse.headers['content-type']).toBe('text/event-stream');
      expect(sse.headers['server-timing']).toBe(`traceparent;desc="${CTX}"`);
    });
  });

  it('uninstall restores the pristine http.Server.prototype (no own emit)', () => {
    expect(Object.hasOwn(http.Server.prototype, 'emit')).toBe(true); // patched in beforeEach
    interceptor.uninstall();
    expect(Object.hasOwn(http.Server.prototype, 'emit')).toBe(false); // deleted → inherited
    expect(Object.hasOwn(https.Server.prototype, 'emit')).toBe(false); // https too
    interceptor.install(); // re-install so afterEach's uninstall is balanced
  });
});
