import type { AddressInfo } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import {
  type Bugsee,
  createNodeRequestContextStore,
  launch,
  type NodeRuntime,
  type RequestContextStore,
  RequestContextStoreToken,
} from '@bugsee/node';
import { strFromU8, unzipSync } from '@bugsee/util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { setupFastify } from './index';

/**
 * Whether a crash frame's `source` is an SDK source file (`packages/<pkg>/src`, not a test). It is relative to the working directory
 * (`./src/x.ts` from the package, `./packages/<pkg>/src/x.ts` from the root): resolved first, or the check holds only from the root
 * (round 22: matched as written it was vacuous in the per-package run, the CI gate).
 */
const isSdkSource = (source: string | undefined): boolean =>
  source !== undefined &&
  /(^|\/)packages\/[^/]+\/src\/(?!.*\.test\.ts)/.test(path.resolve(process.cwd(), source));

/**
 * `fetch` with a deadline.
 *
 * Node's fetch has NO default timeout, so a request that stalls hangs until the test timeout fires and
 * reports only "Test timed out" — naming neither the request nor the phase. A `@bugsee/koa` integration
 * test did exactly that during a parallel `turbo run test:coverage` across 55 packages while passing 5/5
 * in isolation, which is the shape a load-dependent stall takes. The deadline does not prevent a stall;
 * it makes the next one fail in seconds and say which URL it was waiting on.
 */
// Typed off `fetch` itself rather than naming `Response`/`RequestInit`: a framework's own `Response`
// type shadows the global one in these files (express's, notably), and this stays correct regardless.
const fetchWithDeadline = (
  url: string,
  init?: Parameters<typeof fetch>[1],
): ReturnType<typeof fetch> => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });

// End-to-end over a REAL Fastify server + the REAL @bugsee/node SDK. Proves the foundation reuses across
// the Fastify HOOK model (not middleware): the context opened with store.enterWith() in onRequest both
// (a) propagates to the route handler (so a log there is tagged with the request's contextId) and (b)
// stays ISOLATED across concurrent, interleaved requests — each error report carries its own user +
// contextId, no bleed.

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
      if (options.body !== undefined) {
        bundles.push(options.body);
      }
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

describe('fastify adapter — real-server concurrency isolation (e2e)', () => {
  it('attributes each concurrent request to its own user + contextId with no bleed', async () => {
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

    const app = Fastify({ logger: false });
    // One call at the top — the hooks cover every route.
    setupFastify(app, {
      user: (req) => {
        const u = req.headers['x-user'];
        return typeof u === 'string' ? u : undefined;
      },
    });
    app.get('/work', async (req) => {
      const user = req.headers['x-user'];
      // Runs in the route handler — must inherit the context enterWith() set in onRequest.
      client.log(`processing for ${user}`);
      await sleep(Number((req.query as { d?: string }).d ?? 0) * 25);
      throw new Error(`boom for ${user}`);
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const port = (app.server.address() as AddressInfo).port;
      const users = ['alice@x.com', 'bob@x.com', 'carol@x.com'];
      await Promise.all(
        users.map((user, i) =>
          fetchWithDeadline(`http://127.0.0.1:${port}/work?d=${users.length - 1 - i}`, {
            headers: { 'x-user': user },
          }).then((r) => r.text()),
        ),
      );
      expect(await client.flush(5000)).toBe(true);

      const parsed = bundles.map(parseBundle);
      expect(parsed).toHaveLength(3);

      const ids = parsed.map((p) => p.request.context_id);
      expect(new Set(ids).size).toBe(3); // distinct context per request
      expect([...new Set(parsed.map((p) => p.request.email))].sort()).toEqual([...users].sort());

      // The isolation proof: each report's own log line (matched by context_id) is THIS request's user.
      for (const p of parsed) {
        expect(p.request.source.mechanism).toBe('http-error');
        expect(p.crash.handled).toBe(false);
        const ownLine = p.logs.find((l) => l.context_id === p.request.context_id);
        expect(ownLine?.message).toBe(`processing for ${p.request.email}`);
      }
    } finally {
      await app.close();
    }
  });
});

describe('fastify adapter: shouldReport against REAL Fastify Ajv schema validation (e2e)', () => {
  it('does not report a genuine Fastify schema-validation 400, but does report a thrown 500', async () => {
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

    const app = Fastify({ logger: false });
    setupFastify(app); // default shouldReport — no override
    app.post(
      '/metrics',
      {
        schema: {
          body: {
            type: 'object',
            required: ['value'],
            properties: { name: { type: 'string' }, value: { type: 'number' } },
          },
        },
      },
      async () => ({ ok: true }),
    );
    app.get('/boom', async () => {
      throw new Error('genuine failure');
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const port = (app.server.address() as AddressInfo).port;
      // Missing the required `value` field: real fastify@5's own Ajv-compiled validator raises
      // FST_ERR_VALIDATION (statusCode 400) BEFORE the handler runs — not a structural fake's behavior.
      const validationRes = await fetchWithDeadline(`http://127.0.0.1:${port}/metrics`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x' }),
      });
      expect(validationRes.status).toBe(400);

      const boomRes = await fetchWithDeadline(`http://127.0.0.1:${port}/boom`);
      expect(boomRes.status).toBe(500);

      expect(await client.flush(5000)).toBe(true);
      const parsed = bundles.map(parseBundle);
      // ONLY the genuine throw produced an incident — the schema-validation 400 did not.
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.request.source.mechanism).toBe('http-error');
      expect(parsed[0]?.crash.handled).toBe(false);
    } finally {
      await app.close();
    }
  });
});

// Round 17 (item 2): an Error whose stack was stripped, reported through the REAL adapter. The adapter hands
// the SDK its call site, so the message-keyed marker LEADS (the fault's own location is unknown) and the
// SDK's own frames never become the crash location.
describe('fastify adapter — a stack-stripped Error is located by its marker (round 17)', () => {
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
    const app = Fastify({ logger: false });
    setupFastify(app);
    const stripped = (): Error => {
      const e = new Error('stripped boom');
      e.stack = '';
      return e;
    };
    app.get('/a', async () => {
      throw stripped();
    });
    app.get('/b', async () => {
      throw stripped();
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const port = (app.server.address() as AddressInfo).port;
      expect((await fetchWithDeadline(`http://127.0.0.1:${port}/a`)).status).toBe(500);
      expect((await fetchWithDeadline(`http://127.0.0.1:${port}/b`)).status).toBe(500);
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(2);
      for (const zip of bundles) {
        const files = unzipSync(zip) as Record<string, Uint8Array>;
        const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array));
        const frames = crash.exception.frames as Array<{
          trace: string;
          data?: { source?: string };
        }>;
        expect(frames[0]?.trace).toBe('at stripped boom (<unknown>)');
        // No SDK source frame anywhere (the monorepo's SDK is `packages/<pkg>/src`; this file is a test).
        const sdk = frames.filter((f) => isSdkSource(f.data?.source));
        expect(sdk).toEqual([]);
      }
    } finally {
      await app.close();
    }
  });
});

// Round 19 (item 3): the app owns the request context and may leave a hostile `attributes` value on it. The
// onError hook's `http.route` decoration used to throw on it inside the same try as the report, so the route
// error was silently NOT reported. It must be reported exactly once whatever `attributes` holds, and even when
// the context store's own write throws.
describe('fastify adapter — a broken context never costs the report (round 19)', () => {
  const revoked = (): unknown => {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
  };
  const hostile: Array<[string, () => unknown]> = [
    ['frozen', () => Object.freeze({ tenant: 'acme' })],
    ['a number', () => 42],
    ['a revoked Proxy', revoked],
    ['a BigInt', () => 10n],
    ['a Symbol', () => Symbol('s')],
  ];

  const run = async (poison: () => unknown, requestContextStore?: RequestContextStore) => {
    const { transport, bundles } = recordingTransport();
    const client = launch('tok', {
      endpoint: 'https://api.test',
      transport: transport as never,
      process: fakeProcess(),
      detectHangs: false,
      captureNetwork: false,
      capturedDataStore: 'memory',
      recover: false,
      ...(requestContextStore !== undefined ? { requestContextStore } : {}),
    });
    clients.push(client);
    const app = Fastify({ logger: false });
    setupFastify(app);
    app.get('/orders/:id', async () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) {
        (context as { attributes?: unknown }).attributes = poison();
      }
      throw new Error('route boom');
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const port = (app.server.address() as AddressInfo).port;
      const res = await fetchWithDeadline(`http://127.0.0.1:${port}/orders/7`);
      await res.text();
      expect(res.status).toBe(500);
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(1);
      expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
      expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
    } finally {
      await app.close();
    }
  };

  it.each(
    hostile,
  )('attributes %s: the route error is reported exactly once', async (_n, poison) => {
    await run(poison);
  });

  it('a context store whose setAttribute throws: the route error is still reported exactly once', async () => {
    const throwing: RequestContextStore = {
      ...createNodeRequestContextStore(),
      setAttribute: () => {
        throw new Error('store write refused');
      },
    };
    await run(() => undefined, throwing);
  });
});

// Round 20 (item 3): a context field the app turned into a throwing ACCESSOR (attributes, user, trace) or a contextId that is not a
// string LOST the report (`logException` resolved `{ok:false}`, nothing told). Core now reads the context once, guarded: the route
// error is reported exactly once, without only the broken field, and onError is told.
describe('fastify adapter — a context field the app broke with an accessor never costs the report (round 20)', () => {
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
  )('%s: the route error is reported exactly once, told', async (_name, poison, text, hasId) => {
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
    const app = Fastify({ logger: false });
    setupFastify(app);
    app.get('/orders/:id', async () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) poison(context);
      throw new Error('route boom');
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const port = (app.server.address() as AddressInfo).port;
      const res = await fetchWithDeadline(`http://127.0.0.1:${port}/orders/7`);
      await res.text();
      expect(res.status).toBe(500);
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(1);
      const { request } = parseBundle(bundles[0] as Uint8Array);
      expect(request.source.mechanism).toBe('http-error');
      expect(typeof request.context_id === 'string').toBe(hasId);
      expect(told.filter((t) => t.includes(text))).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

// #689: the app's own `setErrorHandler` is a recovery path the SDK can see through `request.server.errorHandler`, and the default is not.
describe('fastify adapter: handled by recovery path (real Fastify, #689)', () => {
  const run = async (install: (app: FastifyInstance) => void) => {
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
    const app = Fastify({ logger: false });
    setupFastify(app);
    install(app);
    app.get('/boom', async () => {
      throw new Error('route boom');
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const port = (app.server.address() as AddressInfo).port;
      const res = await fetchWithDeadline(`http://127.0.0.1:${port}/boom`);
      const body = await res.text();
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(1);
      return { status: res.status, body, bundle: parseBundle(bundles[0] as Uint8Array) };
    } finally {
      await app.close();
    }
  };

  it("Fastify's default handler: UNHANDLED (handled:false, http-error)", async () => {
    const { status, bundle } = await run(() => {});
    expect(status).toBe(500);
    expect(bundle.request.source.mechanism).toBe('http-error');
    expect(bundle.crash.handled).toBe(false);
  });

  it("the app's own setErrorHandler answered: HANDLED, and its response is untouched", async () => {
    const { status, body, bundle } = await run((app) => {
      app.setErrorHandler((_error, _request, reply) => {
        reply.status(503).send('app recovered');
      });
    });
    expect(status).toBe(503);
    expect(body).toBe('app recovered');
    expect(bundle.request.source.mechanism).toBe('http-error');
    expect(bundle.crash.handled).toBe(true);
  });
});
