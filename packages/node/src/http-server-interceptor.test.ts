import type { BugseeClient } from '@bugsee/core';
import type { Transaction } from '@bugsee/performance';
import { describe, expect, it, vi } from 'vitest';
import { createHttpServerInterceptor, type HttpServerTarget } from './http-server-interceptor';
import { createNodeRequestContextStore, type RequestContextStore } from './request-context-store';

// Fully conforming — deliberately NOT cast (`as unknown as Transaction`/`as Transaction`). Left as a
// bare object literal assigned to a `Transaction`-typed const, tsc's excess/missing-property check on a
// fresh object literal rejects this double at authoring time (a CI gate) the moment `Transaction` grows a
// member this doesn't implement.
const fakeTxn = (over: Partial<Transaction> = {}): Transaction => {
  const txn: Transaction = {
    getTraceId: () => 'trace-1',
    getSpanId: () => 'span-1',
    isSampled: () => true,
    isFinished: vi.fn(() => false),
    setName: vi.fn(() => txn),
    setDescription: vi.fn(() => txn),
    setAttribute: vi.fn(() => txn),
    setStatus: vi.fn(() => txn),
    startChildSpan: vi.fn(() => txn),
    recordChildSpan: vi.fn(),
    getStatus: () => 'OK',
    getOperation: () => 'http.server',
    getDescription: () => undefined,
    // Required so finishWith's manual-rename check (transaction.getAttributes()) runs for real
    // instead of falling through a defensive catch — see server-instrument.ts's `manuallyRenamed` read.
    getAttributes: vi.fn(() => ({})),
    getName: () => 'name',
    finish: vi.fn(),
    ...over,
  };
  return txn;
};

const fakeClient = (opts: {
  store?: RequestContextStore;
  perf?: { startTransaction: ReturnType<typeof vi.fn> };
}): BugseeClient =>
  ({
    getServiceProvider: () => ({ getImmediate: () => opts.store ?? undefined }),
    ext: () => {
      if (!opts.perf) throw new Error('no performance extension');
      return opts.perf;
    },
    logException: vi.fn(() => Promise.resolve()),
  }) as unknown as BugseeClient;

// A fake EventEmitter whose `emit('request', …)` dispatches to a per-instance handler and records `this`.
// `FakeHttp/HttpsServer.prototype.emit` is INHERITED (no own property) — mirrors a real node Server.
class FakeEmitter {
  requestHandler?: (req: unknown, res: unknown) => void;
  lastThis: unknown;
  emit(this: FakeEmitter, event: string | symbol, ...args: unknown[]): boolean {
    this.lastThis = this;
    if (event === 'request' && this.requestHandler) {
      this.requestHandler(args[0], args[1]);
      return true; // "had listeners"
    }
    return false;
  }
}
class FakeHttpServer extends FakeEmitter {}
class FakeHttpsServer extends FakeEmitter {}

const makeTarget = () => ({ http: { Server: FakeHttpServer }, https: { Server: FakeHttpsServer } });
const asTarget = (t: ReturnType<typeof makeTarget>): HttpServerTarget =>
  t as unknown as HttpServerTarget;

interface FakeRes {
  statusCode: number;
  writableFinished: boolean;
  headersSent: boolean;
  /** Headers the patch set via setHeader (the BE→FE return-path assertion channel). */
  headers: Record<string, string>;
  setHeader(name: string, value: string | string[]): void;
  getHeader?(name: string): unknown;
  getHeaderNames?(): string[];
  writeHead?: (...args: unknown[]) => unknown;
  once(event: string, listener: () => void): void;
  fire(event: string): void;
}
const makeRes = (
  opts: { statusCode?: number; writableFinished?: boolean; headersSent?: boolean } = {},
): FakeRes => {
  const listeners = new Map<string, () => void>();
  const headers: Record<string, string> = {};
  return {
    statusCode: opts.statusCode ?? 200,
    writableFinished: opts.writableFinished ?? false,
    headersSent: opts.headersSent ?? false,
    headers,
    setHeader(name, value) {
      headers[name] = value as string;
    },
    once(event, listener) {
      listeners.set(event, listener);
    },
    fire(event) {
      listeners.get(event)?.();
    },
  };
};

const launchedClient = () => {
  const store = createNodeRequestContextStore();
  const txn = fakeTxn();
  const startTransaction = vi.fn(() => txn);
  const client = fakeClient({ store, perf: { startTransaction } });
  return { store, txn, startTransaction, client };
};

describe('createHttpServerInterceptor', () => {
  it('instruments a request: context active in the handler, dispatches to the original, finishes on response', () => {
    const { store, txn, startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      newContextId: () => 'cid',
    });
    ic.install();
    const server = new target.http.Server();
    let ctxId: string | undefined;
    let handlerThis: unknown;
    server.requestHandler = function (this: unknown) {
      ctxId = store.getCurrent()?.contextId;
      handlerThis = this;
    };
    const res = makeRes({ statusCode: 204 });
    const req = {
      method: 'POST',
      url: '/o/7?x=1',
      headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
    };
    const ret = server.emit('request', req, res);
    ic.uninstall();

    expect(ctxId).toBe('cid'); // context active during the app handler
    expect(handlerThis).toBe(server); // `this` preserved through the patch
    expect(ret).toBe(true); // the original emit's boolean (had listeners) is preserved
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'POST /o/7', // query stripped for the name
        operation: 'http.server',
        continuation: {
          traceId: '0af7651916cd43dd8448eb211c80319c',
          parentSpanId: 'b7ad6b7169203331',
          sampled: true,
        },
      }),
    );
    res.writableFinished = true;
    res.fire('close'); // the owner finishes on 'close' (after any refiner's 'finish' setRoute)
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 204);
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('cancels (CANCELLED) when the response closes before finishing (client abort)', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes({ writableFinished: false });
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    res.fire('close'); // closed without finishing
    ic.uninstall();
    expect(txn.finish).toHaveBeenCalledWith('CANCELLED');
  });

  // Round 22: a response the SDK cannot subscribe to (no `once`: a mock handed to `server.emit('request', req, mockRes)`) threw after
  // the request was opened — the handler never ran and the throw reached the emitter. Now: cancelled, the handler runs.
  it('a response without `once`: the handler still runs, nothing throws, the txn is CANCELLED', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    let ran = false;
    server.requestHandler = () => {
      ran = true;
    };
    const { once: _none, ...res } = makeRes();
    expect(() =>
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res),
    ).not.toThrow();
    ic.uninstall();
    expect(ran).toBe(true);
    expect(txn.finish).toHaveBeenCalledWith('CANCELLED');
  });

  it('does NOT cancel when the response closes AFTER finishing (writableFinished)', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes({ statusCode: 200, writableFinished: false });
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    res.fire('finish'); // normal finish first
    res.writableFinished = true; // response fully written
    res.fire('close'); // then close — must NOT cancel
    ic.uninstall();
    expect(txn.finish).toHaveBeenCalledTimes(1);
    expect(txn.finish).toHaveBeenCalledWith('OK');
    expect(txn.finish).not.toHaveBeenCalledWith('CANCELLED');
  });

  it('writes the BE→FE return headers (traceResponse) at request-open, before the handler runs', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      traceResponse: { traceresponse: true, serverTiming: true },
    });
    ic.install();
    const server = new target.http.Server();
    let headersAtHandler: Record<string, string> | undefined;
    const res = makeRes();
    server.requestHandler = () => {
      // The headers are present DURING the handler (set at open) → they survive a streaming response.
      headersAtHandler = { ...res.headers };
    };
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    ic.uninstall();
    expect(headersAtHandler).toEqual({
      traceresponse: `00-${txn.getTraceId()}-${txn.getSpanId()}-01`,
      'Server-Timing': `traceparent;desc="00-${txn.getTraceId()}-${txn.getSpanId()}-01"`,
    });
  });

  it('writes both return headers by default (traceResponse unset, #573)', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes();
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    ic.uninstall();
    const ctx = `00-${txn.getTraceId()}-${txn.getSpanId()}-01`;
    expect(res.headers).toEqual({
      traceresponse: ctx,
      'Server-Timing': `traceparent;desc="${ctx}"`,
    });
  });

  it('APPENDS to an app Server-Timing already on the response (string, array, number), never overwrites it', () => {
    for (const existing of ['db;dur=5', ['db;dur=5', 'cache;dur=1'], 7] as const) {
      const { txn, client } = launchedClient();
      const target = makeTarget();
      const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
      ic.install();
      const server = new target.http.Server();
      server.requestHandler = () => {};
      const res = makeRes();
      res.getHeader = (name) => (name === 'Server-Timing' ? existing : undefined);
      const written: Record<string, unknown> = {};
      res.setHeader = (name, value) => {
        written[name] = value;
      };
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      ic.uninstall();
      const ours = `traceparent;desc="00-${txn.getTraceId()}-${txn.getSpanId()}-01"`;
      // a string/number becomes ONE joined comma-list string (getHeader keeps returning a string); an array stays an array
      expect(written['Server-Timing']).toEqual(
        Array.isArray(existing) ? [...existing, ours] : `${existing}, ${ours}`,
      );
    }
  });

  it('an empty/absent existing Server-Timing is simply set (no blank entry)', () => {
    const { client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes();
    res.getHeader = () => '';
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    ic.uninstall();
    expect(res.headers['Server-Timing']).toMatch(/^traceparent;desc="00-/);
  });

  it('an EMPTY existing array, and existing cross-origin list headers, are handled (no blank entry; coexist)', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      traceResponse: { timingAllowOrigin: 'https://a.test', exposeTraceresponse: true },
    });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes();
    const existing: Record<string, unknown> = {
      'Server-Timing': [],
      'Timing-Allow-Origin': 'https://b.test',
      'Access-Control-Expose-Headers': 'x-app',
      traceresponse: 'app-value',
    };
    res.getHeader = (name) => existing[name];
    const written: Record<string, unknown> = {};
    res.setHeader = (name, value) => {
      written[name] = value;
    };
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    ic.uninstall();
    expect(written['Server-Timing']).toBe(
      `traceparent;desc="00-${txn.getTraceId()}-${txn.getSpanId()}-01"`,
    );
    expect(written['Timing-Allow-Origin']).toBe('https://b.test, https://a.test');
    expect(written['Access-Control-Expose-Headers']).toBe('x-app, traceresponse');
    // the singleton the app already set is kept (never replaced, never turned into a duplicate list)
    expect(written).not.toHaveProperty('traceresponse');
  });

  describe('writeHead wrapping (fake response with a writeHead)', () => {
    const run = (setup: (res: FakeRes) => void, call: (res: FakeRes) => void) => {
      const { txn, client } = launchedClient();
      const target = makeTarget();
      const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
      ic.install();
      const server = new target.http.Server();
      const res = makeRes();
      const seen: unknown[][] = [];
      res.writeHead = (...args: unknown[]) => {
        seen.push(args);
        return res;
      };
      setup(res);
      server.requestHandler = () => {
        call(res);
      };
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      ic.uninstall();
      return { seen, ctx: `00-${txn.getTraceId()}-${txn.getSpanId()}-01`, res };
    };

    it('a flat-array headers argument that already has traceresponse keeps the app value; list headers still get ours', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, ['TraceResponse', 'app', 'Server-Timing', 'db']);
        },
      );
      expect(seen[0]).toEqual([
        200,
        ['TraceResponse', 'app', 'Server-Timing', `db, traceparent;desc="${ctx}"`],
      ]);
      // (merged into the app's entry, not appended as a same-named one: node 18/20 would replace the app's)
    });

    it('a repeated list header in a flat array / pairs: ours is merged into the LAST entry only', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, ['Server-Timing', 'a', 'x-k', 'v', 'server-timing', 'b']);
          res.writeHead?.(200, [
            ['Server-Timing', 'a'],
            ['server-timing', 'b'],
          ]);
        },
      );
      expect(seen[0]?.[1]).toEqual([
        'Server-Timing',
        'a',
        'x-k',
        'v',
        'server-timing',
        `b, traceparent;desc="${ctx}"`,
        'traceresponse',
        ctx,
      ]);
      // second call is the one-shot wrapper passing through untouched
      expect(seen[1]?.[1]).toEqual([
        ['Server-Timing', 'a'],
        ['server-timing', 'b'],
      ]);
    });

    it('pairs: ours is merged into the app pair (a copy; the app pair is not mutated)', () => {
      const pair = ['Server-Timing', 'a'];
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, [pair]);
        },
      );
      expect(pair).toEqual(['Server-Timing', 'a']);
      expect(seen[0]?.[1]).toEqual([
        ['Server-Timing', `a, traceparent;desc="${ctx}"`],
        ['traceresponse', ctx],
      ]);
    });

    it('an array-of-pairs argument gets pairs appended', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, [['x-a', '1']]);
        },
      );
      expect(seen[0]).toEqual([
        200,
        [
          ['x-a', '1'],
          ['traceresponse', ctx],
          ['Server-Timing', `traceparent;desc="${ctx}"`],
        ],
      ]);
    });

    it('a progressive header already set routes through setHeader (the argument is passed untouched)', () => {
      const { seen, res, ctx } = run(
        (r) => {
          r.getHeaderNames = () => ['x-set'];
        },
        (r) => {
          r.writeHead?.(200, { 'x-a': '1' });
        },
      );
      expect(seen[0]).toEqual([200, { 'x-a': '1' }]);
      expect(res.headers.traceresponse).toBe(ctx);
    });

    it('the app array argument is copied, not mutated; a second writeHead call is passed through untouched', () => {
      const mine = ['x-a', '1'];
      const { seen } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, mine);
          res.writeHead?.(200, mine);
        },
      );
      expect(mine).toEqual(['x-a', '1']);
      expect((seen[0]?.[1] as unknown[]).length).toBeGreaterThan(2);
      expect(seen[1]).toEqual([200, ['x-a', '1']]);
    });

    it('progressive headers set AND a headers argument naming Server-Timing: ours is folded into the argument, the rest via setHeader', () => {
      const { seen, res, ctx } = run(
        (r) => {
          r.getHeaderNames = () => ['x-powered-by'];
        },
        (r) => {
          r.writeHead?.(200, { 'Server-Timing': 'app;dur=2' });
        },
      );
      expect(seen[0]).toEqual([200, { 'Server-Timing': `app;dur=2, traceparent;desc="${ctx}"` }]);
      expect(res.headers.traceresponse).toBe(ctx);
      expect(res.headers['Server-Timing']).toBeUndefined();
    });

    it('an app traceresponse already set progressively is kept (singleton)', () => {
      const { res } = run(
        (r) => {
          r.getHeader = (n) => (n === 'traceresponse' ? 'app-upstream' : undefined);
          r.getHeaderNames = () => ['traceresponse'];
        },
        (r) => {
          r.writeHead?.(200);
        },
      );
      expect(res.headers.traceresponse).toBeUndefined();
      expect(res.headers['Server-Timing']).toMatch(/^traceparent/);
    });

    it('an app value node itself rejects (undefined / non-string entries) is left untouched so node throws as before', () => {
      const { seen } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, { 'Server-Timing': undefined });
          res.writeHead?.(200, ['Server-Timing', undefined]);
        },
      );
      expect((seen[0]?.[1] as Record<string, unknown>)['Server-Timing']).toBeUndefined();
      expect((seen[1]?.[1] as unknown[])[1]).toBeUndefined();
    });

    it('an array of app Server-Timing strings keeps them as an array with ours added', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, { 'Server-Timing': ['a', 'b'] });
        },
      );
      expect(seen[0]?.[1]).toEqual({
        'Server-Timing': ['a', 'b', `traceparent;desc="${ctx}"`],
        traceresponse: ctx,
      });
    });

    it('an app array holding a non-string entry is left untouched (node rejects it itself)', () => {
      const { seen } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, { 'Server-Timing': ['a', undefined] });
        },
      );
      expect((seen[0]?.[1] as Record<string, unknown>)['Server-Timing']).toEqual(['a', undefined]);
    });

    it('a numeric app Server-Timing in the argument is merged; a header VALUE named like ours does not suppress ours', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, { 'Server-Timing': 5 });
          res.writeHead?.(200, ['Access-Control-Expose-Headers', 'traceresponse']);
        },
      );
      expect((seen[0]?.[1] as Record<string, unknown>)['Server-Timing']).toBe(
        `5, traceparent;desc="${ctx}"`,
      );
      // the second call is the spent one-shot: nothing injected; covered below with a fresh response
      expect(seen[1]?.[1]).toEqual(['Access-Control-Expose-Headers', 'traceresponse']);
    });

    it('a flat array whose VALUE is the text "traceresponse" still gets our traceresponse name entry', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, ['Access-Control-Expose-Headers', 'traceresponse']);
        },
      );
      expect(seen[0]?.[1]).toEqual([
        'Access-Control-Expose-Headers',
        'traceresponse',
        'traceresponse',
        ctx,
        'Server-Timing',
        `traceparent;desc="${ctx}"`,
      ]);
    });

    it('merging into a flat array looks at NAME slots only (a value spelled like the header is not an entry)', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, ['Server-Timing', 'a', 'x-k', 'Server-Timing']);
        },
      );
      expect(seen[0]?.[1]).toEqual([
        'Server-Timing',
        `a, traceparent;desc="${ctx}"`,
        'x-k',
        'Server-Timing',
        'traceresponse',
        ctx,
      ]);
    });

    it('writeHead(status, objA, objB): node uses the LAST object, so ours is folded into it', () => {
      const { seen, ctx } = run(
        () => {},
        (res) => {
          res.writeHead?.(200, { 'x-a': '1' }, { 'x-b': '2' });
        },
      );
      expect(seen[0]?.[1]).toEqual({ 'x-a': '1' });
      expect(seen[0]?.[2]).toEqual({
        'x-b': '2',
        traceresponse: ctx,
        'Server-Timing': `traceparent;desc="${ctx}"`,
      });
    });

    it('a retried writeHead (first call throws) after the MIXED path does not write setHeader entries twice', () => {
      const { txn, client } = launchedClient();
      const target = makeTarget();
      const ic = createHttpServerInterceptor({
        target: asTarget(target),
        getClient: () => client,
        traceResponse: { timingAllowOrigin: '*' },
      });
      ic.install();
      const server = new target.http.Server();
      const res = makeRes();
      res.getHeaderNames = () => ['x-set'];
      const writes: Array<[string, unknown]> = [];
      res.setHeader = (name, value) => {
        writes.push([name, value]);
      };
      const seen: unknown[][] = [];
      let first = true;
      res.writeHead = (...args: unknown[]) => {
        seen.push(args);
        if (first) {
          first = false;
          throw new RangeError('invalid status');
        }
        return res;
      };
      server.requestHandler = () => {
        expect(() => res.writeHead?.(99, { 'Server-Timing': 'app' })).toThrow();
        res.writeHead?.(200, { 'Server-Timing': 'app' });
      };
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      ic.uninstall();
      const ctx = `00-${txn.getTraceId()}-${txn.getSpanId()}-01`;
      // the setHeader-written entries (traceresponse, Timing-Allow-Origin) were written exactly once
      expect(writes.map(([n]) => n)).toEqual(['traceresponse', 'Timing-Allow-Origin']);
      // and the retry still carries our Server-Timing, folded into the app's argument
      expect(seen[1]?.[1]).toEqual({ 'Server-Timing': `app, traceparent;desc="${ctx}"` });
    });

    it('writeHead with NO headers argument gets one added (no setHeader), with or without a status message', () => {
      const { seen, res, ctx } = run(
        () => {},
        (r) => {
          r.writeHead?.(200);
        },
      );
      expect(seen[0]).toEqual([
        200,
        { traceresponse: ctx, 'Server-Timing': `traceparent;desc="${ctx}"` },
      ]);
      expect(res.headers).toEqual({}); // nothing went through setHeader
      const withMessage = run(
        () => {},
        (r) => {
          r.writeHead?.(200, 'OK');
        },
      );
      expect(withMessage.seen[0]).toEqual([
        200,
        'OK',
        {
          traceresponse: withMessage.ctx,
          'Server-Timing': `traceparent;desc="${withMessage.ctx}"`,
        },
      ]);
    });

    it('the wrapper is a NON-enumerable own property (the response object keeps its own-key shape)', () => {
      const { res } = run(
        () => {},
        () => {},
      );
      expect(Object.keys(res)).not.toContain('writeHead');
      expect(typeof res.writeHead).toBe('function');
    });

    it('per-header tracking: a retry after a head that carried only SOME of our headers still writes the missing one', () => {
      const { txn, client } = launchedClient();
      const target = makeTarget();
      const ic = createHttpServerInterceptor({
        target: asTarget(target),
        getClient: () => client,
        traceResponse: { traceresponse: false },
      });
      ic.install();
      const server = new target.http.Server();
      const res = makeRes();
      res.getHeaderNames = () => ['x-app'];
      let first = true;
      res.writeHead = () => {
        if (first) {
          first = false;
          throw new RangeError('invalid status');
        }
        return res;
      };
      server.requestHandler = () => {
        expect(() => res.writeHead?.(99, { 'Server-Timing': 'app' })).toThrow();
        res.writeHead?.(200);
      };
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      ic.uninstall();
      expect(res.headers['Server-Timing']).toBe(
        `traceparent;desc="00-${txn.getTraceId()}-${txn.getSpanId()}-01"`,
      );
    });

    it('a header whose setHeader threw is written on the app retry (recorded only after it succeeded)', () => {
      const { txn, client } = launchedClient();
      const target = makeTarget();
      const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
      ic.install();
      const server = new target.http.Server();
      const res = makeRes();
      res.getHeaderNames = () => ['x-app'];
      let failServerTiming = true;
      res.setHeader = (name, value) => {
        if (name === 'Server-Timing' && failServerTiming) {
          failServerTiming = false;
          throw new Error('transient');
        }
        res.headers[name] = value as string;
      };
      let first = true;
      res.writeHead = () => {
        if (first) {
          first = false;
          throw new RangeError('invalid status');
        }
        return res;
      };
      server.requestHandler = () => {
        expect(() => res.writeHead?.(99)).toThrow();
        res.writeHead?.(200);
      };
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      ic.uninstall();
      const ctx = `00-${txn.getTraceId()}-${txn.getSpanId()}-01`;
      expect(res.headers.traceresponse).toBe(ctx);
      expect(res.headers['Server-Timing']).toBe(`traceparent;desc="${ctx}"`);
    });

    it('traceResponse:false leaves the response completely untouched (no writeHead wrapper installed)', () => {
      const { client } = launchedClient();
      const target = makeTarget();
      const ic = createHttpServerInterceptor({
        target: asTarget(target),
        getClient: () => client,
        traceResponse: false,
      });
      ic.install();
      const server = new target.http.Server();
      const res = makeRes();
      const original = (): void => {};
      res.writeHead = original;
      server.requestHandler = () => {};
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      ic.uninstall();
      expect(res.writeHead).toBe(original);
    });

    it('a first writeHead that throws before the head is written (retried by the app) still gets our headers on the retry', () => {
      const { txn, client } = launchedClient();
      const target = makeTarget();
      const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
      ic.install();
      const server = new target.http.Server();
      const res = makeRes();
      const seen: unknown[][] = [];
      let first = true;
      res.writeHead = (...args: unknown[]) => {
        seen.push(args);
        if (first) {
          first = false;
          throw new RangeError('invalid status');
        }
        return res;
      };
      server.requestHandler = () => {
        expect(() => res.writeHead?.(1000, { 'x-e': '1' })).toThrow('invalid status');
        res.writeHead?.(500, { 'x-e': '1' });
      };
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      ic.uninstall();
      const ctx = `00-${txn.getTraceId()}-${txn.getSpanId()}-01`;
      expect((seen[1]?.[1] as Record<string, unknown>).traceresponse).toBe(ctx);
    });

    it("a throwing getHeaderNames never breaks writeHead: the original runs with the app's own arguments", () => {
      const { seen } = run(
        (r) => {
          r.getHeaderNames = () => {
            throw new Error('hostile');
          };
        },
        (r) => {
          r.writeHead?.(200, { 'x-a': '1' });
        },
      );
      expect(seen[0]).toEqual([200, { 'x-a': '1' }]);
    });
  });

  it('writes NO return headers when traceResponse is false', () => {
    const { client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      traceResponse: false,
    });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes();
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    ic.uninstall();
    expect(res.headers).toEqual({});
  });

  it('skips the return headers when the response has already flushed (headersSent)', () => {
    const { client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      traceResponse: { traceresponse: true },
    });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes({ headersSent: true });
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    ic.uninstall();
    expect(res.headers).toEqual({}); // never call setHeader after flush
  });

  it('a throwing setHeader never breaks the request — emit does not throw, the handler still dispatches', () => {
    const { client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      traceResponse: { traceresponse: true },
    });
    ic.install();
    const server = new target.http.Server();
    let dispatched = false;
    server.requestHandler = () => {
      dispatched = true;
    };
    const res = makeRes();
    res.setHeader = () => {
      throw new Error('hostile setHeader');
    };
    expect(() =>
      server.emit('request', { method: 'GET', url: '/x', headers: {} }, res),
    ).not.toThrow();
    ic.uninstall();
    expect(dispatched).toBe(true); // the guard swallowed the throw and the app handler still ran
  });

  it('passes a non-request event straight through (no context, no transaction)', () => {
    const { startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    const ret = server.emit('connection', { sock: true });
    ic.uninstall();
    expect(ret).toBe(false); // original ran (no 'connection' listener → false)
    expect(server.lastThis).toBe(server); // dispatched to the original with correct `this`
    expect(startTransaction).not.toHaveBeenCalled();
  });

  it('self-isolates an inbound x-bugsee-internal request (pass through, no transaction)', () => {
    const { store, startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    let ctxDuring: unknown;
    server.requestHandler = () => {
      ctxDuring = store.getCurrent();
    };
    server.emit(
      'request',
      { method: 'GET', url: '/x', headers: { 'x-bugsee-internal': '1' } },
      makeRes(),
    );
    ic.uninstall();
    expect(startTransaction).not.toHaveBeenCalled(); // skipped
    expect(ctxDuring).toBeUndefined(); // no context opened for SDK's own traffic
  });

  it('honors a custom isInternal predicate', () => {
    const { startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      isInternal: (h) => h['x-skip'] === 'yes',
    });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    server.emit('request', { method: 'GET', url: '/x', headers: { 'x-skip': 'yes' } }, makeRes());
    ic.uninstall();
    expect(startTransaction).not.toHaveBeenCalled();
  });

  it('also patches https.Server.prototype.emit', () => {
    const { startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.https.Server();
    server.requestHandler = () => {};
    server.emit('request', { method: 'GET', url: '/secure', headers: {} }, makeRes());
    ic.uninstall();
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'GET /secure', operation: 'http.server' }),
    );
  });

  it('restores an INHERITED emit by delete (prototype returns to its pristine shape) and stops instrumenting', () => {
    const { startTransaction, client } = launchedClient();
    const target = makeTarget();
    const proto = target.http.Server.prototype;
    expect(Object.hasOwn(proto, 'emit')).toBe(false);
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    expect(Object.hasOwn(proto, 'emit')).toBe(true); // own override added
    ic.uninstall();
    expect(Object.hasOwn(proto, 'emit')).toBe(false); // deleted → inherited again

    const server = new target.http.Server();
    server.requestHandler = () => {};
    const ret = server.emit('request', { method: 'GET', url: '/x', headers: {} }, makeRes());
    expect(ret).toBe(true); // inherited emit still works
    expect(startTransaction).not.toHaveBeenCalled(); // no longer instrumented
  });

  it('restores an OWN emit by reassignment (not delete)', () => {
    const original = vi.fn(function (this: unknown) {
      return true;
    });
    const httpProto = { emit: original };
    const httpsProto = { emit: vi.fn(() => true) };
    const target = {
      http: { Server: { prototype: httpProto } },
      https: { Server: { prototype: httpsProto } },
    } as unknown as HttpServerTarget;
    const ic = createHttpServerInterceptor({ target });
    ic.install();
    expect(httpProto.emit).not.toBe(original); // patched
    ic.uninstall();
    expect(httpProto.emit).toBe(original); // restored by assignment
    expect(Object.hasOwn(httpProto, 'emit')).toBe(true);
  });

  it('install is idempotent — a second install does not double-wrap', () => {
    const target = makeTarget();
    const proto = target.http.Server.prototype;
    const ic = createHttpServerInterceptor({ target: asTarget(target) });
    ic.install();
    const afterFirst = proto.emit;
    ic.install(); // no-op
    expect(proto.emit).toBe(afterFirst); // not re-wrapped
    ic.uninstall(); // single uninstall fully restores
    expect(Object.hasOwn(proto, 'emit')).toBe(false);
  });

  it('uninstall before install is a safe no-op', () => {
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target) });
    expect(() => ic.uninstall()).not.toThrow();
    expect(Object.hasOwn(target.http.Server.prototype, 'emit')).toBe(false);
  });

  it('without a launched client: passes through, returns the boolean, opens no transaction', () => {
    const target = makeTarget();
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => undefined,
    });
    ic.install();
    const server = new target.http.Server();
    let ran = false;
    server.requestHandler = () => {
      ran = true;
    };
    const ret = server.emit('request', { method: 'GET', url: '/x', headers: {} }, makeRes());
    ic.uninstall();
    expect(ran).toBe(true); // the app handler still ran
    expect(ret).toBe(true);
  });

  it('passes through a malformed request emit with no req/res (guard)', () => {
    const { startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    const ret = server.emit('request'); // no req/res
    ic.uninstall();
    expect(ret).toBe(false); // original ran (no handler)
    expect(startTransaction).not.toHaveBeenCalled(); // guard skipped instrumentation
  });

  it('falls back to GET + empty path when method/url are absent on the request', () => {
    const { startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    server.emit('request', { headers: {} }, makeRes()); // no method / url
    ic.uninstall();
    expect(startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'GET ', operation: 'http.server' }),
    );
  });

  it('returns the original false when a request has no listener but still opens+finishes the txn', () => {
    const { txn, startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server(); // no requestHandler
    const res = makeRes({ statusCode: 200 });
    const ret = server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    res.writableFinished = true;
    res.fire('close');
    ic.uninstall();
    expect(ret).toBe(false); // original emit had no 'request' listener
    expect(startTransaction).toHaveBeenCalledTimes(1); // txn still opened
    expect(txn.finish).toHaveBeenCalledWith('OK');
  });

  it('flows the real response statusCode to finish — a 5xx finishes as ERROR', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes({ statusCode: 503 });
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    res.writableFinished = true;
    res.fire('close');
    ic.uninstall();
    expect(txn.setAttribute).toHaveBeenCalledWith('http.status_code', 503);
    expect(txn.finish).toHaveBeenCalledWith('ERROR');
  });

  it('does not finish the txn until the response closes', () => {
    const { txn, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = () => {};
    const res = makeRes({ statusCode: 200 });
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    res.fire('finish'); // 'finish' alone does NOT finish the span (the owner waits for 'close')
    expect(txn.finish).not.toHaveBeenCalled(); // still in-flight
    res.writableFinished = true;
    res.fire('close');
    expect(txn.finish).toHaveBeenCalledWith('OK'); // finished only on 'close'
    ic.uninstall();
  });

  it('forwards a non-string (symbol) event verbatim through the original', () => {
    const { startTransaction, client } = launchedClient();
    const target = makeTarget();
    const ic = createHttpServerInterceptor({ target: asTarget(target), getClient: () => client });
    ic.install();
    const server = new target.http.Server();
    const ret = server.emit(Symbol('custom'), 1, 2);
    ic.uninstall();
    expect(ret).toBe(false); // original ran (no listener for the symbol event)
    expect(server.lastThis).toBe(server); // `this` preserved
    expect(startTransaction).not.toHaveBeenCalled(); // not a 'request' → not instrumented
  });
});

describe('createHttpServerInterceptor — uninstall order with a foreign patch (issue #338)', () => {
  const setup = () => {
    const { client, startTransaction } = launchedClient();
    // Fresh classes: a foreign own-property `emit` must not leak into the shared module-level fakes.
    class FreshHttp extends FakeEmitter {}
    class FreshHttps extends FakeEmitter {}
    const target = { http: { Server: FreshHttp }, https: { Server: FreshHttps } };
    const ic = createHttpServerInterceptor({
      target: asTarget(target),
      getClient: () => client,
      newContextId: () => 'cid',
    });
    return { target, ic, startTransaction };
  };
  // A foreign library wrapping whatever emit is current on the prototype (inherited shape).
  const foreignWrap = (proto: { emit: unknown }, calls: string[]) => {
    const prev = proto.emit as (this: unknown, ...a: unknown[]) => boolean;
    const wrapped = function (this: unknown, ...a: unknown[]): boolean {
      calls.push('foreign');
      return prev.apply(this, a);
    };
    proto.emit = wrapped;
    return wrapped;
  };

  it('does not clobber a foreign patch layered on top, and goes inert', () => {
    const { target, ic, startTransaction } = setup();
    ic.install();
    const calls: string[] = [];
    const foreign = foreignWrap(target.http.Server.prototype, calls);
    ic.uninstall();
    // The foreign layer survives (restoring the pre-install emit would have dropped it).
    expect(target.http.Server.prototype.emit).toBe(foreign);
    const server = new target.http.Server();
    const seen = vi.fn();
    server.requestHandler = seen;
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, makeRes());
    expect(calls).toEqual(['foreign']);
    expect(seen).toHaveBeenCalledTimes(1);
    // Our leftover layer is a pure pass-through: no instrumentation after uninstall.
    expect(startTransaction).not.toHaveBeenCalled();
  });

  it('still restores the pristine shape when nothing was layered on top', () => {
    const { target, ic } = setup();
    ic.install();
    ic.uninstall();
    expect(Object.hasOwn(target.http.Server.prototype, 'emit')).toBe(false);
    expect(Object.hasOwn(target.https.Server.prototype, 'emit')).toBe(false);
  });

  it('leaves a foreign patch on one prototype alone while restoring the other', () => {
    const { target, ic } = setup();
    ic.install();
    const foreign = foreignWrap(target.https.Server.prototype, []);
    ic.uninstall();
    expect(target.https.Server.prototype.emit).toBe(foreign);
    expect(Object.hasOwn(target.http.Server.prototype, 'emit')).toBe(false);
  });

  it('a reinstall after a skipped restore instruments exactly once: the stale layer stays inert', () => {
    const { target, ic, startTransaction } = setup();
    ic.install();
    foreignWrap(target.http.Server.prototype, []);
    ic.uninstall();
    ic.install();
    const server = new target.http.Server();
    server.requestHandler = vi.fn();
    const res = makeRes();
    const once = vi.spyOn(res, 'once');
    server.emit('request', { method: 'GET', url: '/x', headers: {} }, res);
    expect(startTransaction).toHaveBeenCalledTimes(1);
    // First-owner-wins re-entrancy hides a second live layer from startTransaction, but every live layer still subscribes to
    // 'close': exactly one subscription means exactly one live layer.
    expect(once).toHaveBeenCalledTimes(1);
    ic.uninstall();
  });
});
