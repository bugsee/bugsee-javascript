import type { Bugsee } from '@bugsee/node';
import { Hono as Hono4 } from 'hono4';
import { describe, expect, it, vi } from 'vitest';
import { bugseeHono } from './middleware';

// Hono 4.0-4.7 has no `hono/route` export. Simulate the module being unresolvable: the adapter must still
// load and name routes through the legacy `req.routePath`; and on a context that has neither, fall back
// to the raw path.
vi.mock('hono/route', () => {
  throw new Error('ERR_PACKAGE_PATH_NOT_EXPORTED');
});

const setup = () => {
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

describe('hono/route unavailable', () => {
  it('still names real Hono 4 routes through req.routePath', async () => {
    const { client, setName } = setup();
    const app = new Hono4();
    app.use('*', bugseeHono({ getClient: () => client }) as never);
    app.get('/users/:id', (c) => c.text('ok'));
    expect((await app.request('/users/9')).status).toBe(200);
    expect(setName).toHaveBeenLastCalledWith('GET /users/:id');
  });

  it('falls back to the raw path for a context with no routePath at all', async () => {
    const { client, setName } = setup();
    const mw = bugseeHono({ getClient: () => client });
    const c = {
      req: { method: 'GET', path: '/raw/1', header: () => undefined },
      res: { status: 200 },
    };
    await mw(c as never, async () => {});
    expect(setName).toHaveBeenLastCalledWith('GET /raw/1');
  });
});
