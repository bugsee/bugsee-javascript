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
    expect(logException.mock.calls[0]?.[1]).toEqual({ mechanism: 'uncaught' });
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

  it('reports then delegates to the app handler, whose response wins', async () => {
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

  it('reports BEFORE the app handler runs', async () => {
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
    expect(order).toEqual(['report', 'handler']);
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
    expect(logException).toHaveBeenCalledWith(error, { mechanism: 'uncaught' });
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
      fetch: async (_req, env, ctx) => {
        // @ts-expect-error env is unknown, not any
        void env.anything;
        // @ts-expect-error ctx is the structural ExecutionContext
        ctx.notAMethod();
        return new Response('ok');
      },
    });
    expect(true).toBe(true);
  });
});
