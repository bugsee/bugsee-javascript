import { EdgeContextStoreToken } from '@bugsee/vercel-edge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLaunchedClient } from './launch';
import { withBugsee } from './with-bugsee';

// Round 20 (item 4): the edge request-context store Cloudflare re-exports threw "object is not extensible" INTO THE APP from
// `setAttribute` when the context's attributes were frozen. Pinned through the REAL `withBugsee` launch: the store never throws, the
// handler's error is still reported once, and a write the context itself refuses is told once through the configured onError.
const transport = () =>
  vi.fn(async (..._args: unknown[]) => ({
    status: 200,
    headers: {},
    body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
  }));

afterEach(async () => {
  await getLaunchedClient()?.stop(0);
});

describe('@bugsee/cloudflare — the request-context store never throws into the handler (round 20)', () => {
  const setup = (poison: (context: { attributes?: unknown }) => void) => {
    const onError = vi.fn();
    const requests = transport();
    const seen: unknown[] = [];
    const worker = withBugsee(
      { appToken: 'tok', onError, transport: requests, detectCrashes: false },
      {
        fetch: (_request: Request, _env: unknown, _ctx: unknown) => {
          const store = getLaunchedClient()?.getService(EdgeContextStoreToken);
          const context = store?.getCurrent() as { attributes?: unknown } | undefined;
          if (context !== undefined) poison(context);
          try {
            store?.setAttribute('tenant', 'acme');
          } catch (error) {
            seen.push(error); // what the APP would see
          }
          seen.push(store?.getCurrent()?.attributes);
          throw new Error('handler boom');
        },
      },
    );
    return { onError, requests, worker, seen };
  };
  const issues = (requests: ReturnType<typeof transport>) =>
    requests.mock.calls.filter((call) => String(call[0]).endsWith('/v2/issues'));

  it('frozen attributes: the write lands on the store’s own map, nothing thrown, the error reported once', async () => {
    const { onError, requests, worker, seen } = setup((context) => {
      context.attributes = Object.freeze({ ...(context.attributes as object) });
    });
    await expect(
      worker.fetch?.(new Request('https://x.test/p'), {}, { waitUntil: () => {} }),
    ).rejects.toThrow('handler boom');
    await getLaunchedClient()?.flush();
    expect(seen).toHaveLength(1); // no throw recorded, only the attributes
    expect(seen[0]).toMatchObject({ tenant: 'acme', 'http.url': '/p' });
    expect(issues(requests)).toHaveLength(1);
    expect(onError.mock.calls.filter(([e]) => e instanceof TypeError)).toEqual([]);
  });

  it('a frozen context: the write is dropped, told once, nothing thrown, the error reported once', async () => {
    const { onError, requests, worker, seen } = setup((context) => {
      context.attributes = Object.freeze({ ...(context.attributes as object) });
      Object.freeze(context);
    });
    await expect(
      worker.fetch?.(new Request('https://x.test/p'), {}, { waitUntil: () => {} }),
    ).rejects.toThrow('handler boom');
    await getLaunchedClient()?.flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty('tenant');
    expect(issues(requests)).toHaveLength(1);
    expect(onError.mock.calls.filter(([e]) => e instanceof TypeError)).toHaveLength(1);
  });
});
