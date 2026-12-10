import {
  type Bugsee,
  createEdgeRequestContextStore,
  EdgeContextStoreToken,
} from '@bugsee/vercel-edge';
import { Hono as Hono5 } from 'hono';
import { HTTPException as HTTPException5 } from 'hono/http-exception';
import { Hono as Hono4 } from 'hono4';
import { HTTPException as HTTPException4 } from 'hono4/http-exception';
import { describe, expect, it, vi } from 'vitest';
import { honoOnError } from './hono';

// `honoOnError` against BOTH real Hono majors (the main hono.test.ts runs on the devDependency `hono`,
// now 5.x). Hono 5 also wraps a non-Error throw into an Error before `app.onError`.
const fakeClient = () => {
  const store = createEdgeRequestContextStore();
  const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
  const client = {
    logException,
    flush: vi.fn(() => Promise.resolve(true)),
    getService: (token: unknown) => (token === EdgeContextStoreToken ? store : undefined),
  } as unknown as Bugsee;
  return { client, logException };
};

interface LooseApp {
  get(path: string, h: () => unknown): void;
  onError(h: never): void;
  request(path: string): Promise<Response>;
}
type LooseHono = new () => LooseApp;

describe.each([
  ['hono 5', Hono5 as unknown as LooseHono, HTTPException5],
  ['hono 4', Hono4 as unknown as LooseHono, HTTPException4],
] as const)('honoOnError on real %s', (_label, H, HttpExc) => {
  it('does not report an HTTPException and returns its response', async () => {
    const { client, logException } = fakeClient();
    const app = new H();
    app.get('/nope', () => {
      throw new HttpExc(404, { message: 'missing' });
    });
    app.onError(honoOnError({ client }) as never);
    const res = await app.request('/nope');
    expect(res.status).toBe(404);
    expect(logException).not.toHaveBeenCalled();
  });

  it('reports a thrown Error and returns Hono’s 500', async () => {
    const { client, logException } = fakeClient();
    const app = new H();
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    app.onError(honoOnError({ client }) as never);
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    expect((logException.mock.calls[0]?.[0] as Error).message).toBe('route failed');
  });
});

describe('honoOnError on a non-Error throw', () => {
  it('Hono 5 wraps it into an Error before onError, so it is reported as an Error', async () => {
    const { client, logException } = fakeClient();
    const app = new (Hono5 as unknown as LooseHono)();
    app.get('/s', () => {
      throw 'plain string'; // deliberate non-Error throw
    });
    app.onError(honoOnError({ client }) as never);
    expect((await app.request('/s')).status).toBe(500);
    const reported = logException.mock.calls[0]?.[0];
    expect(reported).toBeInstanceOf(Error);
    expect((reported as Error).cause).toBe('plain string');
  });
});
