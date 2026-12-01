import { afterEach, describe, expect, it, vi } from 'vitest';
import { instrumentDurableObject } from './instrument-durable-object';
import { getLaunchedClient } from './launch';
import { withBugsee } from './with-bugsee';

// The reported setup: `withBugsee` on the Worker AND `instrumentDurableObject` on a class, one isolate, REAL
// launch. Before the fix this reported "launch() called more than once in this isolate", and a Durable Object
// error that propagated through the Worker's fetch produced two issues.
const transport = () =>
  vi.fn(async (..._args: unknown[]) => ({
    status: 200,
    headers: {},
    body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
  }));

afterEach(async () => {
  await getLaunchedClient()?.stop(0);
});

describe('withBugsee + instrumentDurableObject in one isolate', () => {
  const setup = () => {
    const onError = vi.fn();
    const requests = transport();
    const config = { appToken: 'tok', onError, transport: requests, detectCrashes: false };
    class Room {
      constructor(
        readonly _state: unknown,
        readonly _env: unknown,
      ) {}
      async fetch(_request: Request): Promise<Response> {
        throw new Error('room exploded');
      }
    }
    const InstrumentedRoom = instrumentDurableObject(config, Room);
    const room = new InstrumentedRoom({ waitUntil: () => {}, id: { toString: () => 'r1' } }, {});
    const worker = withBugsee(config, {
      // workerd re-creates an exception thrown by a remote Durable Object as a NEW object tagged `remote`
      fetch: (request: Request, _env: unknown, _ctx: unknown) =>
        room.fetch(request).catch((error: Error) => {
          throw Object.assign(new Error(error.message), { remote: true });
        }),
    });
    return { onError, worker, requests };
  };

  it('launches once: no "called more than once" report from either wrapper', async () => {
    const { onError, worker } = setup();
    await worker
      .fetch?.(new Request('https://x.test/'), {}, { waitUntil: () => {} })
      .catch(() => undefined);
    expect(onError.mock.calls.map((c) => String((c[0] as Error)?.message))).not.toContainEqual(
      expect.stringMatching(/more than once/),
    );
  });

  it('reports a Durable Object error that propagates through the Worker exactly once', async () => {
    const { worker, requests } = setup();
    await expect(
      worker.fetch?.(new Request('https://x.test/'), {}, { waitUntil: () => {} }),
    ).rejects.toThrow('room exploded');
    await getLaunchedClient()?.flush();
    const issuesCreated = requests.mock.calls.filter((call) =>
      String(call[0]).endsWith('/v2/issues'),
    );
    expect(issuesCreated).toHaveLength(1); // one issue, not one per wrapper layer
  });
});
