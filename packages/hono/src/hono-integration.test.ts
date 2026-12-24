import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Bugsee, launch, type NodeRuntime, RequestContextStoreToken } from '@bugsee/node';
import { strFromU8, unzipSync } from '@bugsee/util';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, it } from 'vitest';
import { setupHono } from './index';

// End-to-end over a REAL Hono app (driven via app.request — the full middleware/handler/onError pipeline,
// in-process) + the REAL @bugsee/node SDK. Proves: a handled error is reported with the context (mechanism
// http-error), HTTPExceptions are skipped, the response is preserved, and concurrent requests stay isolated.

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const jsonBody = (o: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(o)));

const fakeProcess = (): NodeRuntime => {
  const proc: NodeRuntime = { on: () => proc, off: () => proc, exit: () => undefined };
  return proc;
};

function recordingTransport() {
  const bundles: Uint8Array[] = [];
  let issue = 0;
  const transport = async (url: string, options: { body?: Uint8Array } = {}) => {
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'a' }) };
    }
    if (url.endsWith('/v2/issues')) {
      issue += 1;
      return {
        status: 200,
        headers: {},
        body: jsonBody({
          endpoint: `https://put.test/${issue}`,
          issueId: `i${issue}`,
          recordingId: `r${issue}`,
        }),
      };
    }
    if (url.startsWith('https://put.test/')) {
      if (options.body !== undefined) bundles.push(options.body);
      return { status: 200, headers: {}, body: new Uint8Array() };
    }
    return { status: 200, headers: {}, body: new Uint8Array() };
  };
  return { transport, bundles };
}

interface ParsedBundle {
  request: { email?: string; context_id?: string; source: { mechanism: string } };
  logs: Array<{ message: string; context_id?: string }>;
  /** `crash.json`: a request error the app did not recover from is `handled: false`, never a crash (#689). */
  crash: { handled: boolean };
}
const parseBundle = (zip: Uint8Array): ParsedBundle => {
  const files = unzipSync(zip) as Record<string, Uint8Array>;
  const logsFile = files['logs.json'];
  return {
    request: JSON.parse(strFromU8(files['request.json'] as Uint8Array)),
    crash: JSON.parse(strFromU8(files['crash.json'] as Uint8Array)),
    logs: logsFile !== undefined ? JSON.parse(strFromU8(logsFile)) : [],
  };
};

const clients: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

function boot(): { app: Hono; client: Bugsee; bundles: Uint8Array[] } {
  const { transport, bundles } = recordingTransport();
  const client = launch('tok', {
    endpoint: 'https://api.test',
    transport: transport as never,
    process: fakeProcess(),
    detectHangs: false,
    captureNetwork: false,
    capturedDataStore: 'memory',
    recover: false,
  });
  clients.push(client);
  const app = new Hono();
  setupHono(app, { user: (c) => c.req.header('x-user') });
  app.get('/work', async (c) => {
    const user = c.req.header('x-user');
    client.log(`processing ${user}`);
    await sleep(Number(c.req.query('d') ?? 0) * 20); // stagger → real interleaving
    throw new Error(`work boom for ${user}`);
  });
  app.get('/handler-error', () => {
    throw new Error('handler boom');
  });
  app.get('/http-404', () => {
    throw new HTTPException(404, { message: 'nope' });
  });
  app.get('/ok', (c) => c.text('ok'));
  return { app, client, bundles };
}

describe('@bugsee/hono — real Hono app (e2e)', () => {
  it('reports a handler error (mechanism http-error), skips the HTTPException + ok route', async () => {
    const { app, client, bundles } = boot();
    for (const path of ['/handler-error', '/http-404', '/ok']) {
      await app.request(path);
    }
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(1);
    expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
    expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
  });

  it('preserves the original response (404 stays 404, ok stays ok)', async () => {
    const { app, client } = boot();
    expect((await app.request('/http-404')).status).toBe(404);
    expect(await (await app.request('/ok')).text()).toBe('ok');
    expect(await client.flush(5000)).toBe(true);
  });

  it('attributes each CONCURRENT request to its own user + contextId with no bleed', async () => {
    const { app, client, bundles } = boot();
    const users = ['alice@x.com', 'bob@x.com', 'carol@x.com'];
    await Promise.all(
      // reversed delays: carol finishes first, alice last — interleaved
      users.map((user, i) =>
        app.request(`/work?d=${users.length - 1 - i}`, { headers: { 'x-user': user } }),
      ),
    );
    expect(await client.flush(5000)).toBe(true);

    const parsed = bundles.map(parseBundle);
    expect(parsed).toHaveLength(3);
    expect(new Set(parsed.map((p) => p.request.context_id)).size).toBe(3);
    expect([...new Set(parsed.map((p) => p.request.email))].sort()).toEqual([...users].sort());
    for (const p of parsed) {
      const own = p.logs.find((l) => l.context_id === p.request.context_id);
      expect(own?.message).toBe(`processing ${p.request.email}`);
    }
  });
});

// Round 17 (item 2): an Error whose stack was stripped, reported through the REAL adapter. The adapter hands
// the SDK its call site, so the message-keyed marker LEADS (the fault's own location is unknown) and the
// SDK's own frames never become the crash location.
describe('@bugsee/hono — a stack-stripped Error is located by its marker (round 17)', () => {
  it('leads every stripped-Error crash with the marker, never an SDK frame', async () => {
    const { app, client, bundles } = boot();
    app.get('/stripped', () => {
      const e = new Error('stripped boom');
      e.stack = '';
      throw e;
    });
    expect((await app.request('/stripped')).status).toBe(500);
    expect((await app.request('/stripped')).status).toBe(500);
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(2);
    for (const zip of bundles) {
      const files = unzipSync(zip) as Record<string, Uint8Array>;
      const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array));
      const frames = crash.exception.frames as Array<{ trace: string; data?: { source?: string } }>;
      // The marker is the location. Hono reports from inside its own middleware, so that middleware's frames
      // follow as CONTEXT (as for a thrown non-Error); they never lead.
      expect(frames[0]?.trace).toBe('at stripped boom (<unknown>)');
      expect(frames[0]?.data?.source).toBeUndefined();
    }
  });
});

// Round 20 (item 3): a context field the app turned into a throwing ACCESSOR (attributes, user, trace) or a contextId that is not a
// string LOST the report (`logException` resolved `{ok:false}`, nothing told). Core now reads the context once, guarded. Served by a
// REAL node:http server (whose incoming-request instrumentation opens the context): the handler error is reported exactly once,
// without only the broken field, and onError is told.
describe('@bugsee/hono — a context field the app broke with an accessor never costs the report (round 20)', () => {
  const accessor =
    (name: string) =>
    (context: object): void => {
      Object.defineProperty(context, name, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`${name} getter`);
        },
      });
    };
  const poisons: Array<[string, (context: object) => void, string, boolean]> = [
    ['attributes', accessor('attributes'), 'Request context attributes cannot be read', true],
    ['user', accessor('user'), 'Request context user cannot be read', true],
    ['trace', accessor('trace'), 'Request context trace cannot be read', true],
    [
      'contextId (not a string)',
      (context) => Object.assign(context, { contextId: { id: 1 } }),
      'Request context contextId is not a string',
      false,
    ],
  ];

  it.each(
    poisons,
  )('%s: the handler error is reported exactly once, told', async (_name, poison, text, hasId) => {
    const { transport, bundles } = recordingTransport();
    const told: string[] = [];
    const client = launch('tok', {
      endpoint: 'https://api.test',
      transport: transport as never,
      process: fakeProcess(),
      detectHangs: false,
      captureNetwork: false,
      capturedDataStore: 'memory',
      recover: false,
      onError: (error: unknown) => told.push(String((error as Error)?.message ?? error)),
    });
    clients.push(client);
    const app = new Hono();
    setupHono(app);
    app.get('/x', () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) poison(context);
      throw new Error('handler boom');
    });
    const server = createServer(async (req, res) => {
      const response = await app.fetch(new Request(`http://localhost${req.url}`));
      res.statusCode = response.status;
      res.end(await response.text());
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/x`, {
        signal: AbortSignal.timeout(10_000),
      });
      await res.text();
      expect(res.status).toBe(500);
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(1);
      const { request } = parseBundle(bundles[0] as Uint8Array);
      expect(request.source.mechanism).toBe('http-error');
      expect(typeof request.context_id === 'string').toBe(hasId);
      expect(told.filter((t) => t.includes(text))).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});
