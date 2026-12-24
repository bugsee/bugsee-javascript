import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SchedulerToken } from '@bugsee/core';
import {
  type Bugsee,
  createNodeRequestContextStore,
  launch,
  type NodeRuntime,
  type RequestContextStore,
  RequestContextStoreToken,
  resetProcessTracker,
} from '@bugsee/node';
import { wirePerformance } from '@bugsee/performance';
import { strFromU8, unzipSync } from '@bugsee/util';
import { Elysia } from 'elysia';
import { afterEach, describe, expect, it } from 'vitest';
import { setupElysia } from './index';

// End-to-end over a REAL Elysia app driven via app.handle (Elysia's .listen is unsupported on Node, so the
// fetch-handler entry runs the full pipeline in-process) + the REAL @bugsee/node SDK. Proves: a genuine
// error is reported with the context, framework control flow (404) is skipped, the response is preserved,
// and concurrent requests stay isolated (enterWith correlates across Elysia's hooks).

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
  resetProcessTracker(); // the shared per-process tracker merges seams across launches
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

function boot(monitoring = false): { app: Elysia; client: Bugsee; bundles: Uint8Array[] } {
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
  // APM is an EXTENSION (the umbrella wires it; bare @bugsee/node does not), so without this there are no
  // transactions at all — which is the reason the 404 leak was invisible to this suite.
  if (monitoring) {
    wirePerformance({
      client: client as never,
      monitoring: true,
      pageload: false,
      pageName: 'test',
      sampleRate: 1,
      flushIntervalMs: 60_000,
      scheduler: client.getService(SchedulerToken),
      send: () => Promise.resolve(), // the continuous /v2 uploader is irrelevant here — we assert lifecycle
    });
  }
  const app = new Elysia();
  setupElysia(app, {
    user: (c) => c.request.headers.get('x-user') ?? undefined,
  });
  app
    .get('/work', async (c) => {
      const user = c.request.headers.get('x-user');
      client.log(`processing ${user}`);
      await sleep(Number(new URL(c.request.url).searchParams.get('d') ?? 0) * 20);
      throw new Error(`work boom for ${user}`);
    })
    .get('/handler-error', () => {
      throw new Error('handler boom');
    })
    .get('/ok', () => 'ok');
  return { app, client, bundles };
}

describe('@bugsee/elysia — real Elysia app (e2e)', () => {
  it('reports a genuine error (http-error), skips a 404 + the ok route', async () => {
    const { app, client, bundles } = boot();
    await app.handle(new Request('http://localhost/handler-error')).then((r) => r.text());
    await app.handle(new Request('http://localhost/missing')).then((r) => r.text()); // 404 NOT_FOUND
    await app.handle(new Request('http://localhost/ok')).then((r) => r.text());
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(1);
    expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
    expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
  });

  it('preserves the original response (404 stays 404, ok stays ok)', async () => {
    const { app, client } = boot();
    expect((await app.handle(new Request('http://localhost/missing'))).status).toBe(404);
    expect(await (await app.handle(new Request('http://localhost/ok'))).text()).toBe('ok');
    expect(await client.flush(5000)).toBe(true);
  });

  it('attributes each CONCURRENT request to its own user + contextId with no bleed', async () => {
    const { app, client, bundles } = boot();
    const users = ['alice@x.com', 'bob@x.com', 'carol@x.com'];
    await Promise.all(
      users.map((user, i) =>
        app
          .handle(
            new Request(`http://localhost/work?d=${users.length - 1 - i}`, {
              headers: { 'x-user': user },
            }),
          )
          .then((r) => r.text()),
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

// WAVE 6.8 — the 404 transaction, asserted through the REAL framework.
//
// The unit suite missed this because it called `mapResponse` by hand; real Elysia short-circuits a
// NOT_FOUND and never calls it. So the assertion has to come from `app.handle` driving the real pipeline.
describe('@bugsee/elysia — a 404 finishes its transaction', () => {
  /** Count transactions started vs finished by watching the performance extension. */
  const countingClient = (client: Bugsee) => {
    const perf = client.ext('performance') as unknown as {
      startTransaction: (...args: never[]) => { finish: (...args: never[]) => void };
    };
    const started: Array<{ finished: boolean }> = [];
    const original = perf.startTransaction.bind(perf);
    perf.startTransaction = ((...args: never[]) => {
      const txn = original(...args);
      const record = { finished: false };
      started.push(record);
      const finishOriginal = txn.finish.bind(txn);
      txn.finish = ((...f: never[]) => {
        record.finished = true;
        return finishOriginal(...f);
      }) as typeof txn.finish;
      return txn;
    }) as typeof perf.startTransaction;
    return {
      unfinished: () => started.filter((s) => !s.finished).length,
      total: () => started.length,
    };
  };

  it('leaves NO unfinished transaction after a burst of 404s', async () => {
    const { app, client } = boot(true);
    const counter = countingClient(client);
    for (let i = 0; i < 10; i += 1) {
      await app.handle(new Request(`http://localhost/missing-${i}`)).then((r) => r.text());
    }
    expect(counter.total()).toBe(10); // the 404s ARE instrumented…
    expect(counter.unfinished()).toBe(0); // …and every one of them finished
  });

  it('a wrong-METHOD 404 finishes too — it is the same NOT_FOUND code', async () => {
    const { app, client } = boot(true);
    const counter = countingClient(client);
    await app
      .handle(new Request('http://localhost/ok', { method: 'DELETE' }))
      .then((r) => r.text());
    expect(counter.unfinished()).toBe(0);
  });

  it('matched routes and thrown errors still finish exactly once', async () => {
    // The canary: the NOT_FOUND finish must not double-finish anything that already reached mapResponse.
    const { app, client } = boot(true);
    const counter = countingClient(client);
    await app.handle(new Request('http://localhost/ok')).then((r) => r.text());
    await app.handle(new Request('http://localhost/handler-error')).then((r) => r.text());
    expect(counter.total()).toBe(2);
    expect(counter.unfinished()).toBe(0);
  });
});

// Round 19 (item 3): the app owns the request context and may leave a hostile `attributes` value on it. The
// onError `http.route` decoration used to throw on it inside the same try as the report, so the error was
// silently NOT reported. It must be reported exactly once whatever `attributes` holds, and even when the
// context store's own write throws.
describe('@bugsee/elysia — a broken context never costs the report (round 19)', () => {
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

  const bootWith = (
    poison: () => unknown,
    requestContextStore?: RequestContextStore,
    elysiaOptions: Parameters<typeof setupElysia>[1] = {},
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
    const app = new Elysia();
    setupElysia(app, elysiaOptions);
    app.get('/orders/:id', () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) {
        (context as { attributes?: unknown }).attributes = poison();
      }
      throw new Error('route boom');
    });
    return { app, client, bundles };
  };

  const expectOneReport = async (client: Bugsee, bundles: Uint8Array[]): Promise<void> => {
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(1);
    expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
    expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
  };

  it.each(
    hostile,
  )('attributes %s: the route error is reported exactly once', async (_n, poison) => {
    const { app, client, bundles } = bootWith(poison);
    const res = await app.handle(new Request('http://localhost/orders/7'));
    await res.text();
    expect(res.status).toBe(500);
    await expectOneReport(client, bundles);
  });

  it('a context store whose setAttribute throws: the route error is still reported exactly once', async () => {
    const throwing: RequestContextStore = {
      ...createNodeRequestContextStore(),
      setAttribute: () => {
        throw new Error('store write refused');
      },
    };
    const { app, client, bundles } = bootWith(() => undefined, throwing);
    await app.handle(new Request('http://localhost/orders/7')).then((r) => r.text());
    await expectOneReport(client, bundles);
  });

  it('a throwing shouldReport on a 404 still finishes its transaction', async () => {
    const { app, client } = bootWith(() => undefined, undefined, {
      shouldReport: () => {
        throw new Error('policy broke');
      },
    });
    const perf = client.ext('performance') as unknown as {
      startTransaction: (...args: never[]) => { finish: (...args: never[]) => void };
    };
    let finished = 0;
    const original = perf.startTransaction.bind(perf);
    perf.startTransaction = ((...args: never[]) => {
      const txn = original(...args);
      const finishOriginal = txn.finish.bind(txn);
      txn.finish = ((...f: never[]) => {
        finished += 1;
        return finishOriginal(...f);
      }) as typeof txn.finish;
      return txn;
    }) as typeof perf.startTransaction;
    expect((await app.handle(new Request('http://localhost/missing'))).status).toBe(404);
    expect(finished).toBe(1);
  });
});

// Round 20 (item 3): a context field the app turned into a throwing ACCESSOR (attributes, user, trace) or a contextId that is not a
// string LOST the report (`logException` resolved `{ok:false}`, nothing told). Core now reads the context once, guarded. Served by a
// REAL node:http server (Elysia's own `listen` is Bun's; the Bun run is pinned in @bugsee/bun's bun-test): the route error is reported
// exactly once, without only the broken field, and onError is told.
describe('@bugsee/elysia — a context field the app broke with an accessor never costs the report (round 20)', () => {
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
    const app = new Elysia();
    setupElysia(app);
    app.get('/orders/:id', () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) poison(context);
      throw new Error('route boom');
    });
    const server = createServer(async (req, res) => {
      const response = await app.handle(new Request(`http://localhost${req.url}`));
      res.statusCode = response.status;
      res.end(await response.text());
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/orders/7`, {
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
