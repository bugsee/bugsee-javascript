import { checkOrSetAlreadyCaught, setCarrierClient } from '@bugsee/core';
import {
  type Bugsee,
  createEdgeRequestContextStore,
  EdgeContextStoreToken,
} from '@bugsee/vercel-edge';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { honoOnError } from './hono';
import * as cfLaunch from './launch';
import { withBugsee } from './with-bugsee';

function fakeClient() {
  const store = createEdgeRequestContextStore();
  const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
  const flush = vi.fn(() => Promise.resolve(true));
  const client = {
    logException,
    flush,
    getService: (token: unknown) => (token === EdgeContextStoreToken ? store : undefined),
  } as unknown as Bugsee;
  return { client, store, logException };
}
const ctxStub = () => ({ waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} });

afterEach(() => vi.restoreAllMocks());

describe('honoOnError', () => {
  it('reports a thrown route error that Hono turned into a response (issue #251)', async () => {
    const { client, store, logException } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(honoOnError({ client }));
    const worker = withBugsee('tok', app);
    let contextId: string | undefined;
    logException.mockImplementation(() => {
      contextId = store.getCurrent()?.contextId; // must fire INSIDE the invocation context
      return Promise.resolve({ ok: true });
    });
    const res = await worker.fetch(new Request('https://x.test/boom'), {}, ctxStub());
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');
    expect(logException).toHaveBeenCalledTimes(1);
    expect((logException.mock.calls[0]?.[0] as Error).message).toBe('route failed');
    expect(logException.mock.calls[0]?.[1]).toEqual({
      mechanism: 'uncaught',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(typeof contextId).toBe('string');
  });

  it('does not report an HTTPException and returns its response', async () => {
    const { client, logException } = fakeClient();
    const app = new Hono();
    app.get('/nope', () => {
      throw new HTTPException(404, { message: 'missing' });
    });
    app.onError(honoOnError({ client }));
    const res = await app.request('/nope');
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('missing');
    expect(logException).not.toHaveBeenCalled();
  });

  it('delegates to the app handler, whose response wins, and reports', async () => {
    const { client, logException } = fakeClient();
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    const handler = vi.fn((_e: Error, c: { text(t: string, s: 503): Response }) =>
      c.text('custom', 503),
    );
    app.onError(honoOnError({ client, handler: handler as never }));
    const res = await app.request('/boom');
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('custom');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('still answers the 500 when the SDK itself fails', async () => {
    const client = {
      logException: () => {
        throw new Error('sdk down');
      },
    } as unknown as Bugsee;
    const onError = vi.fn();
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(honoOnError({ client, onError }));
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('works with no options: no launched client is a silent no-op returning the 500', async () => {
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(honoOnError());
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
  });
});

// Round 23 (item 3): the options were read raw on EVERY error (`options.client`, `.carrier`, `.onError`, `.handler`), inside Hono's own
// error path, so a revoked Proxy or a throwing getter replaced the app's 500 with a throw out of `app.onError`. Read once, guarded, at
// creation now: a hostile argument counts as no options, a throwing getter loses only its own key.
describe('honoOnError with a hostile options argument (round 23)', () => {
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  const allTrapsThrow = (): object =>
    new Proxy(
      {},
      {
        get(_t, key) {
          if (key === 'then') return undefined;
          throw new Error(`getter boom ${String(key)}`);
        },
        ownKeys() {
          throw new Error('keys boom');
        },
        getOwnPropertyDescriptor() {
          throw new Error('desc boom');
        },
      },
    );
  it.each([
    ['null', () => null],
    ['a revoked Proxy', revoked],
    ['a Proxy whose every trap throws', allTrapsThrow],
  ])('with %s: builds the handler, which answers the default 500 and never throws', async (_n, make) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    let handler: ReturnType<typeof honoOnError> | undefined;
    expect(() => {
      handler = honoOnError(make() as never);
    }).not.toThrow();
    app.onError(handler as never);
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');
  });

  it('a throwing getter loses only its own key: the client and the app handler it CAN read still run, onError told once', async () => {
    const { client, logException } = fakeClient();
    const onError = vi.fn();
    const appHandler = vi.fn((_e: Error, c: { text(t: string, s: 500): Response }) =>
      c.text('custom', 500),
    );
    const options = Object.defineProperty({ client, handler: appHandler, onError }, 'carrier', {
      enumerable: true,
      get() {
        throw new Error('hostile carrier');
      },
    });
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(honoOnError(options as never));
    const res = await app.request('/boom');
    expect(await res.text()).toBe('custom');
    expect(logException).toHaveBeenCalledTimes(1);
    expect(appHandler).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String((onError.mock.calls[0]?.[0] as Error).message)).toBe(
      'honoOnError: ignoring options that cannot be read: `carrier`',
    );
  });

  it('reads its options ONCE, at creation (not again per error)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let reads = 0;
    const options = {
      get handler() {
        reads++;
        return undefined;
      },
    };
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(honoOnError(options));
    await app.request('/boom');
    await app.request('/boom');
    expect(reads).toBe(1);
  });
});

describe('honoOnError fidelity with Hono default', () => {
  it('keeps headers middleware set when answering an HTTPException', async () => {
    const { client } = fakeClient();
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.header('Access-Control-Allow-Origin', '*');
      await next();
    });
    app.get('/nope', () => {
      throw new HTTPException(401, { message: 'no' });
    });
    app.onError(honoOnError({ client }));
    const res = await app.request('/nope');
    expect(res.status).toBe(401);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('passes an HTTPException to the app handler without reporting it', async () => {
    const { client, logException } = fakeClient();
    const app = new Hono();
    app.get('/nope', () => {
      throw new HTTPException(401, { message: 'no' });
    });
    const seen = vi.fn((e: Error, c: { text(t: string, s: 500): Response }) =>
      e instanceof HTTPException ? new Response('json-401', { status: 401 }) : c.text('x', 500),
    );
    app.onError(honoOnError({ client, handler: seen as never }));
    const res = await app.request('/nope');
    expect(await res.text()).toBe('json-401');
    expect(seen).toHaveBeenCalledTimes(1);
    expect(logException).not.toHaveBeenCalled();
  });

  it('logs the error to the console like Hono default', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = new Hono();
    const error = new Error('route failed');
    app.get('/boom', () => {
      throw error;
    });
    app.onError(honoOnError());
    await app.request('/boom');
    expect(spy).toHaveBeenCalledWith(error);
  });

  it('reports AFTER the app handler settles (the verdict decides the flag, #684)', async () => {
    const order: string[] = [];
    const client = {
      logException: () => {
        order.push('report');
        return Promise.resolve({ ok: true });
      },
    } as unknown as Bugsee;
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('x');
    });
    app.onError(
      honoOnError({
        client,
        handler: ((_e: Error, c: { text(t: string, s: 500): Response }) => {
          order.push('handler');
          return c.text('h', 500);
        }) as never,
      }),
    );
    await app.request('/boom');
    expect(order).toEqual(['handler', 'report']);
  });
});

describe('honoOnError recovery classification (#684)', () => {
  const flagsOf = (logException: { mock: { calls: unknown[][] } }) =>
    logException.mock.calls.map((c) => ({
      msg: (c[0] as Error).message,
      unhandled: (c[1] as { unhandled?: boolean }).unhandled,
    }));
  const run = async (handler: unknown, error = new Error('orig')) => {
    const { client, logException } = fakeClient();
    const onErrorHandler = honoOnError({ client, handler: handler as never });
    const c = {
      text: (t: string, s: number) => new Response(t, { status: s }),
      newResponse: vi.fn(),
    };
    let out: unknown;
    let thrown: unknown;
    try {
      out = await onErrorHandler(error, c as never);
    } catch (e) {
      thrown = e;
    }
    return { logException, out, thrown };
  };

  it('files HANDLED when a sync handler returns a response', async () => {
    const { logException, out } = await run(
      (_e: Error, c: { text: (t: string, s: number) => Response }) => c.text('ok', 500),
    );
    expect(await (out as Response).text()).toBe('ok');
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: undefined }]);
  });

  it('files HANDLED when an async handler resolves', async () => {
    const { logException, out } = await run(() => Promise.resolve(new Response('ok')));
    expect(await (out as Response).text()).toBe('ok');
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: undefined }]);
  });

  it('files UNHANDLED and rethrows when a sync handler throws', async () => {
    const boom = new Error('again');
    const { logException, thrown } = await run(() => {
      throw boom;
    });
    expect(thrown).toBe(boom);
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: true }]);
  });

  it('files UNHANDLED and rejects when an async handler rejects', async () => {
    const boom = new Error('again');
    const { logException, thrown } = await run(() => Promise.reject(boom));
    expect(thrown).toBe(boom);
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: true }]);
  });

  it('files UNHANDLED for the original error when the handler throws a DIFFERENT error', async () => {
    const { logException, thrown } = await run(() => {
      throw new Error('different');
    });
    expect((thrown as Error).message).toBe('different');
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: true }]);
  });

  it('keeps the hook call-site stack for a stack-less throw filed after an ASYNC handler settles', async () => {
    const { client, logException } = fakeClient();
    const handler = honoOnError({
      client,
      // settles from a timer: the continuation then has NO async frames of the hook on its stack
      handler: (() => new Promise((r) => setTimeout(() => r(new Response('ok')), 0))) as never,
    });
    const c = { text: vi.fn(), newResponse: vi.fn() };
    const frameFromHonoHook = () => handler('plain string' as never, c as never);
    await frameFromHonoHook();
    const opts = logException.mock.calls[0]?.[1] as { callSiteStack?: string };
    expect(opts.callSiteStack).toContain('frameFromHonoHook');
  });

  it('files UNHANDLED when the handler returns an object whose then getter throws', () => {
    const hostile = Object.defineProperty({}, 'then', {
      get(): never {
        throw new Error('getter');
      },
    });
    const { client, logException } = fakeClient();
    const c = { text: vi.fn(), newResponse: vi.fn() };
    const out = honoOnError({ client, handler: (() => hostile) as never })(
      new Error('orig'),
      c as never,
    );
    expect(out).toBe(hostile);
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: true }]);
  });

  it("files UNHANDLED when the returned thenable's then THROWS when called", () => {
    const hostile = Object.defineProperty({}, 'then', {
      value: (): never => {
        throw new Error('then');
      },
    });
    const { client, logException } = fakeClient();
    const c = { text: vi.fn(), newResponse: vi.fn() };
    const out = honoOnError({ client, handler: (() => hostile) as never })(
      new Error('orig'),
      c as never,
    );
    expect(out).toBe(hostile);
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: true }]);
  });

  it('reads then ONCE: a getter that works the first time and throws the second still files HANDLED', async () => {
    let reads = 0;
    const res = new Response('ok');
    const flaky = Object.defineProperty({}, 'then', {
      get() {
        reads += 1;
        if (reads > 1) throw new Error('second read');
        return (onOk: (r: Response) => unknown) => Promise.resolve(onOk(res));
      },
    });
    const { client, logException } = fakeClient();
    const c = { text: vi.fn(), newResponse: vi.fn() };
    const out = honoOnError({ client, handler: (() => flaky) as never })(
      new Error('orig'),
      c as never,
    );
    await out;
    expect(reads).toBe(1);
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: undefined }]);
  });

  it('files UNHANDLED immediately when there is no app handler', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { client, logException } = fakeClient();
    const c = {
      text: (t: string, s: number) => new Response(t, { status: s }),
      newResponse: vi.fn(),
    };
    await honoOnError({ client })(new Error('orig'), c as never);
    expect(flagsOf(logException)).toEqual([{ msg: 'orig', unhandled: true }]);
  });

  it('files nothing for an HTTPException routed to the handler, whether it returns, throws or rejects', async () => {
    const http = new HTTPException(401);
    expect((await run(() => new Response('a'), http as never)).logException).not.toHaveBeenCalled();
    expect(
      (
        await run(() => {
          throw new Error('t');
        }, http as never)
      ).logException,
    ).not.toHaveBeenCalled();
    expect(
      (await run(() => Promise.reject(new Error('r')), http as never)).logException,
    ).not.toHaveBeenCalled();
  });

  it('end to end through withBugsee: a handler that rethrows the SAME error is only ever filed unhandled', async () => {
    const { client, logException } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(
      honoOnError({
        client,
        handler: (e: Error) => {
          throw e;
        },
      }),
    );
    const worker = withBugsee('tok', app);
    await Promise.resolve(worker.fetch(new Request('https://x.test/boom'), {}, ctxStub())).catch(
      () => undefined,
    );
    expect(
      logException.mock.calls.every((c) => (c[1] as { unhandled?: boolean }).unhandled === true),
    ).toBe(true);
    expect(logException.mock.calls.length).toBeGreaterThanOrEqual(1); // fakeClient has no core dedup; the real client drops the 2nd call (client.ts instance dedup)
  });
});

describe('honoOnError console and dedup', () => {
  it('does not console.error an HTTPException, nor when an app handler owns the response', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = new Hono();
    app.get('/nope', () => {
      throw new HTTPException(401);
    });
    app.onError(honoOnError());
    await app.request('/nope');
    const app2 = new Hono();
    app2.get('/boom', () => {
      throw new Error('x');
    });
    app2.onError(
      honoOnError({
        handler: ((_e: Error, c: { text(t: string): Response }) => c.text('own')) as never,
      }),
    );
    await app2.request('/boom');
    expect(spy).not.toHaveBeenCalled();
  });

  it('a handler that rethrows is reported once, not again by withBugsee (instance dedup)', async () => {
    const { client, logException } = fakeClient();
    const reported = new Set<unknown>();
    logException.mockImplementation((e: unknown) => {
      if (!checkOrSetAlreadyCaught(e)) reported.add(e);
      return Promise.resolve({ ok: true });
    });
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('x');
    });
    app.onError(
      honoOnError({
        client,
        handler: ((e: Error) => {
          throw e;
        }) as never,
      }),
    );
    const worker = withBugsee('tok', app);
    await expect(worker.fetch(new Request('https://x.test/boom'), {}, ctxStub())).rejects.toThrow(
      'x',
    );
    expect(logException).toHaveBeenCalledTimes(2); // both capture sites ran...
    expect(reported.size).toBe(1); // ...but the shared instance dedup collapses them to one report
  });
});

describe('honoOnError HTTPException detection', () => {
  it('treats an error whose getResponse is not a function as an ordinary error', async () => {
    const { client, logException } = fakeClient();
    const app = new Hono();
    const error = Object.assign(new Error('odd'), { getResponse: 'x' });
    app.get('/odd', () => {
      throw error;
    });
    app.onError(honoOnError({ client }));
    const res = await app.request('/odd');
    expect(res.status).toBe(500);
    expect(logException).toHaveBeenCalledWith(error, {
      mechanism: 'uncaught',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
  });
});

// Round 22: `getResponse` was read unguarded: an error with a throwing getter made Hono's onError throw (the app's handler skipped).
describe('honoOnError on an unreadable error (round 22)', () => {
  it('an error whose getResponse getter throws is an ordinary error: reported, 500, the handler runs', async () => {
    const { client, logException } = fakeClient();
    const app = new Hono();
    const error = Object.defineProperty(new Error('odd'), 'getResponse', {
      get() {
        throw new Error('getResponse getter');
      },
    });
    app.get('/odd', () => {
      throw error;
    });
    const handler = vi.fn((_e: unknown, c: { text: (t: string, s: number) => Response }) =>
      c.text('mine', 503),
    );
    app.onError(honoOnError({ client, handler: handler as never }));
    const res = await app.request('/odd');
    expect(res.status).toBe(503);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('honoOnError carrier', () => {
  it('resolves the client from the given carrier host', async () => {
    const { client, logException } = fakeClient();
    const carrier = {};
    setCarrierClient(client, carrier);
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(honoOnError({ carrier }));
    expect((await app.request('/boom')).status).toBe(500);
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('withBugsee typing for Hono apps (issue #251)', () => {
  it('accepts the app itself and a { fetch: app.fetch } object', async () => {
    const { client } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const app = new Hono();
    app.get('/', (c) => c.text('hi'));
    const direct = withBugsee('tok', app);
    // @ts-expect-error the returned value carries only the handler methods, not the Hono app's other members
    void direct.route;
    const viaObject = withBugsee('tok', { fetch: app.fetch });
    for (const worker of [direct, viaObject]) {
      const res = await worker.fetch(new Request('https://x.test/'), {}, ctxStub());
      expect(await res.text()).toBe('hi');
    }
  });
});

describe('withBugsee inline handler typing', () => {
  it('keeps env unknown and ctx an ExecutionContext for an inline handler', () => {
    withBugsee('tok', {
      fetch: async (_req, _env, ctx) => {
        // env is `any` by default (so `(env) => env.TOKEN` compiles)
        // @ts-expect-error ctx is the structural ExecutionContext
        ctx.notAMethod();
        return new Response('ok');
      },
    });
    expect(true).toBe(true);
  });
});
