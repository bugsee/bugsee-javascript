import type { Bugsee } from '@bugsee/node';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { Hono as Hono4 } from 'hono4';
import { HTTPException as HTTPException4 } from 'hono4/http-exception';
import { describe, expect, it, vi } from 'vitest';
import { bugseeHono } from './middleware';

// Review finding (verification audit): a real-Hono suite existed but passed 3/3 with the guard removed —
// the "APP-OK became 500" regression had no real-framework test. This is that test.
const brokenClient = () =>
  ({
    getServiceProvider: () => ({
      getImmediate: () => {
        throw new Error('SDK-INTERNAL-BOOM');
      },
    }),
  }) as never;

describe('@bugsee/hono against real hono', () => {
  it('returns the app’s 200 when the SDK engine throws', async () => {
    const app = new Hono();
    app.use('*', bugseeHono({ getClient: brokenClient }) as never);
    app.get('/', (c) => c.text('APP-OK'));
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('APP-OK');
  });

  it('returns the app’s 200 when the app-supplied `user` extractor throws', async () => {
    const app = new Hono();
    app.use(
      '*',
      bugseeHono({
        getClient: () => undefined,
        user: () => {
          throw new TypeError('cannot read split of undefined');
        },
      }) as never,
    );
    app.get('/', (c) => c.text('APP-OK'));
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('APP-OK');
  });

  it('leaves the app’s own onError owning a genuine app error', async () => {
    const app = new Hono();
    const seen: string[] = [];
    app.use('*', bugseeHono({ getClient: brokenClient }) as never);
    app.get('/', () => {
      throw new Error('APP-ERROR');
    });
    app.onError((err, c) => {
      seen.push(err.message);
      return c.text('APP-ONERROR', 500);
    });
    const res = await app.request('/');
    expect(seen).toEqual(['APP-ERROR']); // not the SDK's internal error
    expect(await res.text()).toBe('APP-ONERROR');
  });
});

// Compat watch (#339): Hono 5 removed `req.routePath`; the route pattern is read structurally from the request.
// Run against BOTH the real v5 (`hono`) and the real v4 (`hono4` alias) so neither line regresses.
const clientWithTxn = (): { client: Bugsee; setName: ReturnType<typeof vi.fn> } => {
  const setName = vi.fn();
  const txn = {
    getTraceId: () => 't',
    getSpanId: () => 's',
    isSampled: () => true,
    isFinished: () => false,
    setName,
    setDescription: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    getAttributes: () => ({}),
    finish: vi.fn(),
  };
  const store = {
    getCurrent: vi.fn(),
    run: (_c: unknown, fn: () => unknown) => fn(),
    enterWith: vi.fn(),
    setAttribute: vi.fn(),
    setTrace: vi.fn(),
  };
  const client = {
    getServiceProvider: () => ({ getImmediate: () => store }),
    ext: () => ({ startTransaction: () => txn }),
    logException: vi.fn(() => Promise.resolve()),
  } as unknown as Bugsee;
  return { client, setName };
};

// The two Hono majors have incompatible generic signatures; a loose structural app type is all the tests need.
interface LooseApp {
  use(path: string, mw: never): void;
  get(path: string, h: (c: never) => unknown): void;
  onError(h: (e: unknown, c: never) => unknown): void;
  request(path: string): Promise<Response>;
}
type LooseHono = new () => LooseApp;
describe.each([
  ['hono 5', Hono as unknown as LooseHono, HTTPException],
  ['hono 4', Hono4 as unknown as LooseHono, HTTPException4],
] as const)('route-parametrized transaction name on real %s', (_label, H, HttpExc) => {
  it('does not report a Hono HTTPException (deliberate control flow)', async () => {
    const { client } = clientWithTxn();
    const app = new H();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.get('/nope', () => {
      throw new HttpExc(404, { message: 'missing' });
    });
    expect((await app.request('/nope')).status).toBe(404);
    expect(client.logException).not.toHaveBeenCalled();
  });

  it('names the route for two bugseeHono middlewares on one request (outer + sub-app / path-scoped)', async () => {
    const { client, setName } = clientWithTxn();
    const app = new H();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.use('/api/*', bugseeHono({ getClient: () => client }) as never);
    app.get('/api/users/:id', (c) =>
      (c as unknown as { text: (s: string) => Response }).text('ok'),
    );
    expect((await app.request('/api/users/1')).status).toBe(200);
    expect(setName).toHaveBeenLastCalledWith('GET /api/users/:id');

    const sub = new H();
    sub.use('*', bugseeHono({ getClient: () => client }) as never);
    sub.get('/users/:id', (c) => (c as unknown as { text: (s: string) => Response }).text('ok'));
    const outer = new H() as LooseApp & { route(p: string, a: unknown): void };
    outer.use('*', bugseeHono({ getClient: () => client }) as never);
    outer.route('/api', sub);
    expect((await outer.request('/api/users/1')).status).toBe(200);
    expect(setName).toHaveBeenLastCalledWith('GET /api/users/:id');
  });

  it('names the transaction by the matched route pattern, not the concrete path', async () => {
    const { client, setName } = clientWithTxn();
    const app = new H();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.get('/users/:id', (c) => (c as unknown as { text: (s: string) => Response }).text('ok'));
    const res = await app.request('/users/42');
    expect(res.status).toBe(200);
    expect(setName).toHaveBeenLastCalledWith('GET /users/:id');
  });

  it('names the handler route even when a trailing catch-all also matches', async () => {
    const { client, setName } = clientWithTxn();
    const app = new H();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.get('/api/users/:id', (c) =>
      (c as unknown as { text: (s: string) => Response }).text('api'),
    );
    app.get('*', (c) => (c as unknown as { text: (s: string) => Response }).text('spa'));
    expect(await (await app.request('/api/users/42')).text()).toBe('api');
    expect(setName).toHaveBeenLastCalledWith('GET /api/users/:id');
  });

  it('names an early-answering middleware, not a handler that never ran', async () => {
    const { client, setName } = clientWithTxn();
    const app = new H();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.use('/admin/*', ((c: { text: (s: string, n: number) => Response }) =>
      c.text('denied', 401)) as never);
    app.get('/admin/:id', (c) => (c as unknown as { text: (s: string) => Response }).text('ok'));
    expect((await app.request('/admin/1')).status).toBe(401);
    expect(setName).toHaveBeenLastCalledWith('GET /admin/*');
  });

  it('falls back to the wildcard pattern when nothing else matches', async () => {
    const { client, setName } = clientWithTxn();
    const app = new H();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    expect((await app.request('/nothing')).status).toBe(404);
    expect(setName).toHaveBeenLastCalledWith('GET /*');
  });

  it('reports a handled error thrown by the handler', async () => {
    const { client } = clientWithTxn();
    const app = new H();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.get('/boom', () => {
      throw new Error('E');
    });
    app.onError((_e, c) =>
      (c as unknown as { text: (s: string, n: number) => Response }).text('x', 500),
    );
    expect((await app.request('/boom')).status).toBe(500);
    expect((client.logException as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBeInstanceOf(
      Error,
    );
  });
});

describe('non-Error throw on real hono 5', () => {
  it('is wrapped by Hono into an Error and therefore observed via c.error', async () => {
    const { client } = clientWithTxn();
    const app = new (Hono as unknown as LooseHono)();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.get('/s', () => {
      throw 'a string'; // eslint-disable-line no-throw-literal
    });
    app.onError((_e, c) =>
      (c as unknown as { text: (s: string, n: number) => Response }).text('x', 500),
    );
    await app.request('/s');
    expect((client.logException as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBeInstanceOf(
      Error,
    );
  });
});

describe('two loaded copies of the adapter (dual-package hazard)', () => {
  it('share one deepest-route tracker per request on real Hono 5', async () => {
    const first = await import('./middleware');
    vi.resetModules();
    const second = await import('./middleware');
    expect(second.bugseeHono).not.toBe(first.bugseeHono); // really two copies
    const outer = clientWithTxn();
    const inner = clientWithTxn();
    const app = new (Hono as unknown as LooseHono)();
    app.use('*', first.bugseeHono({ getClient: () => outer.client }) as never);
    app.use('/api/*', second.bugseeHono({ getClient: () => inner.client }) as never);
    app.get('/api/users/:id', (c) =>
      (c as unknown as { text: (s: string) => Response }).text('ok'),
    );
    expect((await app.request('/api/users/1')).status).toBe(200);
    expect(outer.setName).toHaveBeenLastCalledWith('GET /api/users/:id');
    expect(inner.setName).toHaveBeenLastCalledWith('GET /api/users/:id');
  });
});
