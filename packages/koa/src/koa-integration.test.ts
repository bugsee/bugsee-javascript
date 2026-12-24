import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { type Bugsee, launch, type NodeRuntime, RequestContextStoreToken } from '@bugsee/node';
import { strFromU8, unzipSync } from '@bugsee/util';
import Koa from 'koa';
import { afterEach, describe, expect, it } from 'vitest';
import { type KoaApp, setupKoa } from './index';

// End-to-end over a REAL Koa app (a real http.Server via app.callback) + the REAL @bugsee/node SDK. Proves:
// a thrown error is reported with the context (http-error), a 4xx is skipped, the response is preserved,
// and concurrent requests stay isolated (store.run correlates across the middleware chain).

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const jsonBody = (o: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(o)));
const hdr = (v: string | string[] | undefined): string | undefined =>
  typeof v === 'string' ? v : undefined;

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

/** Whether a crash frame's `source` (relative to the working directory) is an SDK source file: `packages/<pkg>/src`, not a test. */
const isSdkSource = (source: string | undefined): boolean =>
  source !== undefined &&
  /(^|\/)packages\/[^/]+\/src\/(?!.*\.test\.ts)/.test(path.resolve(process.cwd(), source));

const clients: Bugsee[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) s.close();
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

/**
 * `fetch` with a deadline.
 *
 * Node's fetch has NO default timeout, so a request that stalls hangs until the test timeout fires and
 * reports only "Test timed out" — naming neither the request nor the phase. This test hung for the full
 * 30 s during a parallel `turbo run test:coverage` across 55 packages, while passing 5/5 in isolation,
 * which is exactly the shape a load-dependent stall takes.
 *
 * The deadline does not fix a stall; it makes the next one say what stalled, and fails in seconds
 * instead of occupying the runner.
 */
const get = async (url: string, headers?: Record<string, string>): Promise<string> => {
  try {
    const response = await fetch(url, {
      ...(headers ? { headers } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    return await response.text();
  } catch (error) {
    throw new Error(`request to ${url} did not complete within 10s`, { cause: error });
  }
};

async function boot(): Promise<{ url: string; client: Bugsee; bundles: Uint8Array[] }> {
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
  const app = new Koa();
  app.on('error', () => undefined); // silence Koa's default error logging
  setupKoa(app as unknown as KoaApp, { user: (ctx) => hdr(ctx.headers['x-user']) });
  app.use(async (ctx) => {
    if (ctx.path === '/work') {
      const user = hdr(ctx.headers['x-user']);
      client.log(`processing ${user}`);
      await sleep(Number(ctx.query.d ?? 0) * 20);
      throw new Error(`work boom for ${user}`);
    }
    if (ctx.path === '/handler-error') {
      throw new Error('handler boom');
    }
    if (ctx.path === '/client-error') {
      ctx.throw(400, 'bad request'); // a THROWN 4xx → expected control flow, must be skipped
    }
    if (ctx.path === '/ok') {
      ctx.body = 'ok';
    }
  });
  const server = http.createServer(app.callback()).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening'); // an explicit host binds asynchronously: `address()` is null until then
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, client, bundles };
}

describe('@bugsee/koa — real Koa server (e2e)', () => {
  it('reports a handler error (http-error), skips the ok + 404 routes', async () => {
    const { url, client, bundles } = await boot();
    await get(`${url}/handler-error`);
    await get(`${url}/missing`); // Koa default 404 (no throw)
    await get(`${url}/client-error`); // thrown 400 → skipped
    await get(`${url}/ok`);
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(1); // only the genuine handler error
    expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
    expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
  });

  it('preserves the original response (404 stays 404, ok stays ok)', async () => {
    const { url, client } = await boot();
    expect((await fetch(`${url}/missing`)).status).toBe(404);
    expect(await (await fetch(`${url}/ok`)).text()).toBe('ok');
    expect(await client.flush(5000)).toBe(true);
  });

  it('attributes each CONCURRENT request to its own user + contextId with no bleed', async () => {
    const { url, client, bundles } = await boot();
    const users = ['alice@x.com', 'bob@x.com', 'carol@x.com'];
    await Promise.all(
      users.map((user, i) => get(`${url}/work?d=${users.length - 1 - i}`, { 'x-user': user })),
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
describe('@bugsee/koa — a stack-stripped Error is located by its marker (round 17)', () => {
  it('leads every stripped-Error crash with the marker, never an SDK frame', async () => {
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
    const app = new Koa();
    app.on('error', () => undefined);
    setupKoa(app as unknown as KoaApp);
    app.use(async () => {
      const e = new Error('stripped boom');
      e.stack = '';
      throw e;
    });
    const server = http.createServer(app.callback()).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await get(`${url}/a`);
    await get(`${url}/b`);
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(2);
    for (const zip of bundles) {
      const files = unzipSync(zip) as Record<string, Uint8Array>;
      const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array));
      const frames = crash.exception.frames as Array<{ trace: string; data?: { source?: string } }>;
      expect(frames[0]?.trace).toBe('at stripped boom (<unknown>)');
      // No SDK source frame anywhere (the monorepo's SDK is `packages/<pkg>/src`; this file is a test). A frame's `source` is relative
      // to the working directory (`./src/middleware.ts` from the package, `./packages/koa/src/middleware.ts` from the root), so it is
      // resolved first: matched as written, this held only from the root (round 22: it was not flaky, it was vacuous per package).
      const sdk = frames.filter((f) => isSdkSource(f.data?.source));
      expect(sdk).toEqual([]);
    }
  });
});

// Round 20 (item 3): a context field the app turned into a throwing ACCESSOR (attributes, user, trace) or a contextId that is not a
// string LOST the report (`logException` resolved `{ok:false}`, nothing told). Core now reads the context once, guarded: the handler
// error is reported exactly once, without only the broken field, and onError is told.
describe('@bugsee/koa — a context field the app broke with an accessor never costs the report (round 20)', () => {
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
    const app = new Koa();
    app.on('error', () => undefined);
    setupKoa(app as unknown as KoaApp);
    app.use(async () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) poison(context);
      throw new Error('handler boom');
    });
    const server = http.createServer(app.callback()).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`, {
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
  });
});
