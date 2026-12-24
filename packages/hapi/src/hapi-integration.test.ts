import { SchedulerToken } from '@bugsee/core';
import {
  type Bugsee,
  createNodeRequestContextStore,
  launch,
  type NodeRuntime,
  type RequestContextStore,
  RequestContextStoreToken,
} from '@bugsee/node';
import { wirePerformance } from '@bugsee/performance';
import { strFromU8, unzipSync } from '@bugsee/util';
import Hapi from '@hapi/hapi';
import { afterEach, describe, expect, it } from 'vitest';
import { setupHapi } from './index';

// End-to-end over a REAL Hapi server driven via server.inject (the full request lifecycle, in-process) +
// the REAL @bugsee/node SDK. Proves: a 5xx is reported with the context, a 404 (client Boom) is skipped,
// the response is preserved, and concurrent requests stay isolated (enterWith correlates across extensions).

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

function boot(): { server: Hapi.Server; client: Bugsee; bundles: Uint8Array[] } {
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
  const server = Hapi.server({ port: 0 });
  setupHapi(server, {
    user: (req) => {
      const u = (req.headers as Record<string, string | undefined>)['x-user'];
      return typeof u === 'string' ? u : undefined;
    },
  });
  server.route({
    method: 'GET',
    path: '/work',
    handler: async (req) => {
      const user = (req.headers as Record<string, string | undefined>)['x-user'];
      client.log(`processing ${user}`);
      await sleep(Number(req.query.d ?? 0) * 20);
      throw new Error(`work boom for ${user}`);
    },
  });
  server.route({
    method: 'GET',
    path: '/handler-error',
    handler: () => {
      throw new Error('handler boom');
    },
  });
  server.route({ method: 'GET', path: '/ok', handler: () => 'ok' });
  return { server, client, bundles };
}

describe('@bugsee/hapi — real Hapi server (e2e)', () => {
  it('reports a 5xx (http-error), skips a 404 + the ok route', async () => {
    const { server, client, bundles } = boot();
    await server.inject({ method: 'GET', url: '/handler-error' });
    await server.inject({ method: 'GET', url: '/missing' }); // 404 client Boom
    await server.inject({ method: 'GET', url: '/ok' });
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(1);
    expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
    expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
  });

  it('preserves the original response (404 stays 404, ok stays ok)', async () => {
    const { server, client } = boot();
    expect((await server.inject({ method: 'GET', url: '/missing' })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: '/ok' })).result).toBe('ok');
    expect(await client.flush(5000)).toBe(true);
  });

  it('attributes each CONCURRENT request to its own user + contextId with no bleed', async () => {
    const { server, client, bundles } = boot();
    const users = ['alice@x.com', 'bob@x.com', 'carol@x.com'];
    await Promise.all(
      users.map((user, i) =>
        server.inject({
          method: 'GET',
          url: `/work?d=${users.length - 1 - i}`,
          headers: { 'x-user': user },
        }),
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

// Round 19 (item 3): the app owns the request context and may leave a hostile `attributes` value on it. The
// onPreResponse `http.route` decoration used to throw on it inside the same try as the report AND the span
// finish, so the Boom was silently NOT reported and the transaction was left open. Both must happen whatever
// `attributes` holds, and even when the context store's own write throws.
describe('@bugsee/hapi — a broken context never costs the report or the span (round 19)', () => {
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

  const run = async (
    poison: () => unknown,
    requestContextStore?: RequestContextStore,
    hapiOptions?: Parameters<typeof setupHapi>[1],
    reports = 1,
  ) => {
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
    wirePerformance({
      client: client as never,
      monitoring: true,
      pageload: false,
      pageName: 'test',
      sampleRate: 1,
      flushIntervalMs: 60_000,
      scheduler: client.getService(SchedulerToken),
      send: () => Promise.resolve(),
    });
    // Watch every transaction the adapter starts, and whether it finishes.
    const perf = client.ext('performance') as unknown as {
      startTransaction: (...args: never[]) => { finish: (...args: never[]) => void };
    };
    const started: Array<{ finished: number }> = [];
    const original = perf.startTransaction.bind(perf);
    perf.startTransaction = ((...args: never[]) => {
      const txn = original(...args);
      const record = { finished: 0 };
      started.push(record);
      const finishOriginal = txn.finish.bind(txn);
      txn.finish = ((...f: never[]) => {
        record.finished += 1;
        return finishOriginal(...f);
      }) as typeof txn.finish;
      return txn;
    }) as typeof perf.startTransaction;

    const server = Hapi.server({ port: 0 });
    setupHapi(server, hapiOptions);
    server.route({
      method: 'GET',
      path: '/orders/{id}',
      handler: () => {
        const context = client.getService(RequestContextStoreToken).getCurrent();
        if (context !== undefined) {
          (context as { attributes?: unknown }).attributes = poison();
        }
        throw new Error('route boom');
      },
    });
    expect((await server.inject({ method: 'GET', url: '/orders/7' })).statusCode).toBe(500);
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(reports);
    for (const zip of bundles) {
      expect(parseBundle(zip).request.source.mechanism).toBe('http-error');
      expect(parseBundle(zip).crash.handled).toBe(false);
    }
    expect(started).toEqual([{ finished: 1 }]); // the span opened by onRequest finished, once
  };

  it('a throwing shouldReport skips the report but still finishes the span', async () => {
    await run(
      () => undefined,
      undefined,
      {
        shouldReport: () => {
          throw new Error('policy broke');
        },
      },
      0,
    );
  });

  it.each(
    hostile,
  )('attributes %s: the Boom is reported exactly once and the span finishes', async (_n, poison) => {
    await run(poison);
  });

  it('a context store whose setAttribute throws: the Boom is still reported once and the span finishes', async () => {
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
// string LOST the report (`logException` resolved `{ok:false}`, nothing told). Core now reads the context once, guarded: over a REAL
// listening server, the Boom is reported exactly once, without only the broken field, onError is told, and the span still finishes.
describe('@bugsee/hapi — a context field the app broke with an accessor never costs the report (round 20)', () => {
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
  )('%s: the Boom is reported exactly once, told, the span finishes', async (_name, poison, text, hasId) => {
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
    wirePerformance({
      client: client as never,
      monitoring: true,
      pageload: false,
      pageName: 'test',
      sampleRate: 1,
      flushIntervalMs: 60_000,
      scheduler: client.getService(SchedulerToken),
      send: () => Promise.resolve(),
    });
    const perf = client.ext('performance') as unknown as {
      startTransaction: (...args: never[]) => { finish: (...args: never[]) => void };
    };
    const started: Array<{ finished: number }> = [];
    const original = perf.startTransaction.bind(perf);
    perf.startTransaction = ((...args: never[]) => {
      const txn = original(...args);
      const record = { finished: 0 };
      started.push(record);
      const finishOriginal = txn.finish.bind(txn);
      txn.finish = ((...f: never[]) => {
        record.finished += 1;
        return finishOriginal(...f);
      }) as typeof txn.finish;
      return txn;
    }) as typeof perf.startTransaction;
    const server = Hapi.server({ port: 0, host: '127.0.0.1' });
    setupHapi(server);
    server.route({
      method: 'GET',
      path: '/orders/{id}',
      handler: () => {
        const context = client.getService(RequestContextStoreToken).getCurrent();
        if (context !== undefined) poison(context);
        throw new Error('route boom');
      },
    });
    await server.start();
    try {
      const res = await fetch(`${server.info.uri}/orders/7`, {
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
      expect(started.map((s) => s.finished)).toEqual(started.map(() => 1)); // every span finished, once
      expect(started.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });
});
