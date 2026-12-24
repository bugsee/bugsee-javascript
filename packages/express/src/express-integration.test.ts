import { once } from 'node:events';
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
import { JSONParse, strFromU8, unzipSync } from '@bugsee/util';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { errorHandler, requestHandler, setupExpress } from './index';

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

// End-to-end integration over a REAL express server + the REAL @bugsee/node SDK + real AsyncLocalStorage.
// The headline this proves (the whole point of the foundation): under CONCURRENT, interleaved requests on
// one process + one SDK, each error report carries ITS OWN user + contextId, and the capture entries
// recorded during a request are tagged with that request's contextId — no cross-request bleed.

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const jsonBody = (o: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(o)));

// A fake process so launch installs no real signal/uncaught handlers on the test runner.
const fakeProcess = (): NodeRuntime => {
  const proc: NodeRuntime = {
    on: () => proc,
    off: () => proc,
    exit: () => undefined,
  };
  return proc;
};

// A transport that satisfies session → issue → signed PUT and records each uploaded bundle (the zip).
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
  request: { email?: string; context_id?: string; type: string; source: { mechanism: string } };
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
    logs: logsFile !== undefined ? JSON.parse(strFromU8(logsFile)) : [], // a route may log nothing
  };
};

const clients: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('express adapter — real-server concurrency isolation (e2e)', () => {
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

    const app = express();
    app.use(
      requestHandler({
        user: (req) => {
          const u = req.headers['x-user'];
          return typeof u === 'string' ? u : undefined;
        },
      }),
    );
    app.get('/work', async (req: Request, _res: Response, next: NextFunction) => {
      try {
        const user = req.headers['x-user'];
        // A capture entry recorded INSIDE the request — must be tagged with this request's contextId.
        client.log(`processing for ${user}`);
        // Stagger so the requests finish OUT OF ORDER (forces real interleaving on the event loop).
        await sleep(Number(req.query.d ?? 0) * 25);
        throw new Error(`boom for ${user}`);
      } catch (err) {
        next(err);
      }
    });
    app.use(errorHandler());
    // The app's own final error handler (sends the response).
    app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ ok: false });
    });

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening'); // an explicit host binds asynchronously: `address()` is null until then
    try {
      const port = (server.address() as AddressInfo).port;
      const users = ['alice@x.com', 'bob@x.com', 'carol@x.com'];
      await Promise.all(
        users.map((user, i) =>
          // Reversed delays: carol finishes first, alice last — interleaved.
          fetchWithDeadline(`http://127.0.0.1:${port}/work?d=${users.length - 1 - i}`, {
            headers: { 'x-user': user },
          }).then((r) => r.text()),
        ),
      );
      expect(await client.flush(5000)).toBe(true);

      const parsed = bundles.map(parseBundle);
      expect(parsed).toHaveLength(3);

      // Every report is a programmatic error carrying a distinct context_id.
      const ids = parsed.map((p) => p.request.context_id);
      expect(new Set(ids).size).toBe(3);
      expect([...new Set(parsed.map((p) => p.request.email))].sort()).toEqual([...users].sort());

      // THE isolation proof: for each report, the log entry tagged with its OWN context_id is THIS
      // request's line — a leaked context would put the wrong user's line under the report's context_id.
      for (const p of parsed) {
        expect(p.request.source.mechanism).toBe('http-error');
        expect(p.crash.handled).toBe(false);
        const ownLine = p.logs.find((l) => l.context_id === p.request.context_id);
        expect(ownLine?.message).toBe(`processing for ${p.request.email}`);
      }
    } finally {
      server.close();
    }
  });

  it('setupExpress(app) installs both middlewares — the auto error handler catches a route error', async () => {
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

    const app = express();
    // The whole setup is a single call — the error handler is auto-appended after the routes.
    setupExpress(app, {
      user: (req) => {
        const u = req.headers['x-user'];
        return typeof u === 'string' ? u : undefined;
      },
    });
    app.get('/boom', async (_req: Request, _res: Response, next: NextFunction) => {
      try {
        throw new Error('kaboom');
      } catch (err) {
        next(err);
      }
    });

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening'); // an explicit host binds asynchronously: `address()` is null until then
    try {
      const port = (server.address() as AddressInfo).port;
      // The FIRST request must already be covered by the auto-appended error handler.
      const res = await fetchWithDeadline(`http://127.0.0.1:${port}/boom`, {
        headers: { 'x-user': 'dave@x.com' },
      });
      await res.text();
      expect(await client.flush(5000)).toBe(true);

      expect(bundles).toHaveLength(1);
      const bundle = parseBundle(bundles[0] as Uint8Array);
      expect(bundle.request.source.mechanism).toBe('http-error');
      expect(bundle.crash.handled).toBe(false);
      expect(bundle.request.email).toBe('dave@x.com');
      expect(bundle.request.context_id).toBeDefined();
    } finally {
      server.close();
    }
  });

  // Flood control of the request errors an adapter reports (PR: detected-report flood bypass): the failing route is hit 30 times; the
  // adapter's `http-error` is a DETECTED report, so only the per-signature budget (5) is uploaded, the drop is told once through
  // `onError`, and the next report (another error) says how many were not sent. The application's own `client.logException` is not capped.
  it('30 failing requests of one route upload 5 reports, say what was dropped, and leave logException uncapped', async () => {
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
      onError: (e) => told.push(String(e)),
    });
    clients.push(client);
    const app = express();
    setupExpress(app);
    app.get('/boom', (_req: Request, _res: Response, next: NextFunction) => {
      next(new Error('the same failing route'));
    });
    app.get('/other', (_req: Request, _res: Response, next: NextFunction) => {
      next(new RangeError('a different failure'));
    });
    app.get('/explicit', (_req: Request, res: Response) => {
      void client.logException(new Error('the application logged this itself'));
      res.send('ok');
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = (server.address() as AddressInfo).port;
      for (let i = 0; i < 30; i += 1) {
        await (await fetchWithDeadline(`http://127.0.0.1:${port}/boom`)).text();
      }
      await (await fetchWithDeadline(`http://127.0.0.1:${port}/other`)).text();
      for (let i = 0; i < 8; i += 1) {
        await (await fetchWithDeadline(`http://127.0.0.1:${port}/explicit`)).text();
      }
      expect(await client.flush(5000)).toBe(true);
      const parsed = bundles.map((zip) => {
        const wire = JSONParse(
          strFromU8((unzipSync(zip) as Record<string, Uint8Array>)['request.json'] as Uint8Array),
        ) as { summary?: string; description?: string };
        return { ...parseBundle(zip), summary: wire.summary, description: wire.description };
      });
      const boom = parsed.filter((p) => p.summary === 'the same failing route');
      expect(boom).toHaveLength(5);
      expect(boom.every((p) => p.request.source.mechanism === 'http-error')).toBe(true);
      expect(parsed.filter((p) => p.summary === 'the application logged this itself')).toHaveLength(
        8,
      ); // explicit: the application's data, uncapped
      const other = parsed.find((p) => p.summary === 'a different failure');
      expect(other?.description ?? '').toMatch(
        /Not sent \(flood control\): 25 detected reports since the previous detected report sent/,
      );
      expect(told.filter((t) => /flood control/.test(t))).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  // Round 13 (async-origin-capture.md §15): a scrubbing `before` that returns something BROKEN never sends what it scrubbed, on the
  // adapter path too (an `http-error` report built by the error middleware). Each route's error carries the secret; the scrubber
  // replaces every field holding it and breaks one more field. The secret must be in no file of any bundle.
  it('a scrubbing `before` that returns something broken: every route error is sent, and the secret is in no bundle file', async () => {
    const SECRET = 'SECRET-PII-4111';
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
      onError: (e) => told.push(String(e)),
    });
    clients.push(client);
    type Report = Record<string, unknown> & { crash?: { exception?: object } };
    const redacted = (crash: Report['crash']) =>
      crash && { ...crash, exception: { ...crash.exception, reason: '[R]', frames: [] } };
    client.setReportHandler({
      before: (request) => {
        const report = request.report as unknown as Report;
        const which = String(report.summary);
        const scrubbed = { summary: '[R]', description: '[R]', crash: redacted(report.crash) };
        if (which.includes('copy-bad-field')) {
          return { ...request, report: { ...report, ...scrubbed, signatures: 5 } } as never;
        }
        if (which.includes('in-place-bad-types')) {
          report.summary = 0;
          report.crash = '[REDACTED]' as never;
          report.description = '[R]';
          return request;
        }
        const { attributes: _dropped, ...rest } = report;
        return { ...request, report: { ...rest, ...scrubbed } } as never;
      },
    });

    const app = express();
    setupExpress(app);
    app.get('/:which', (req: Request, _res: Response, next: NextFunction) => {
      next(new Error(`${String(req.params.which)}: card ${SECRET}`));
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = (server.address() as AddressInfo).port;
      for (const which of ['copy-bad-field', 'in-place-bad-types', 'copy-no-attributes']) {
        await (await fetchWithDeadline(`http://127.0.0.1:${port}/${which}`)).text();
      }
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(3);
      for (const zip of bundles) {
        const files = unzipSync(zip) as Record<string, Uint8Array>;
        for (const [name, bytes] of Object.entries(files)) {
          expect(strFromU8(bytes).includes(SECRET), `${SECRET} in ${name}`).toBe(false);
        }
        expect(parseBundle(zip).request.source.mechanism).toBe('http-error');
        expect(parseBundle(zip).crash.handled).toBe(false);
      }
      // Told once per broken result: the copy with a bad field and the in-place wrong types. A copy without its
      // attributes is not broken (round 14: attributes are optional; removing them sends none).
      expect(told.filter((t) => t.includes('ReportHandler.before must return'))).toHaveLength(2);
    } finally {
      server.close();
    }
  });
});

// Round 17 (item 2): an Error whose stack was stripped, reported through the REAL adapter. The adapter hands
// the SDK its call site, so the message-keyed marker LEADS (the fault's own location is unknown) and neither
// the SDK's nor the framework's frames become the crash location; two routes throwing the same stripped
// message share that leading frame.
describe('express adapter — a stack-stripped Error is located by its marker (round 17)', () => {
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
    const app = express();
    setupExpress(app);
    const stripped = (): Error => {
      const e = new Error('stripped boom');
      e.stack = '';
      return e;
    };
    app.get('/a', () => {
      throw stripped();
    });
    app.get('/b', () => {
      throw stripped();
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = (server.address() as AddressInfo).port;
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
      server.close();
    }
  });
});

// Round 19 (item 3): the app owns the request context and may leave a hostile `attributes` value on it. The
// adapter's `http.route` decoration used to throw on it inside the same try as the report, so the route error
// was silently NOT reported. The error must be reported exactly once whatever `attributes` holds, and even
// when the context store's own write throws.
describe('express adapter — a broken context never costs the report (round 19)', () => {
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

  const boot = (requestContextStore?: RequestContextStore) => {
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
    return { client, bundles };
  };

  const serve = async (
    client: Bugsee,
    poison: () => unknown,
  ): Promise<{ status: number; close: () => void }> => {
    const app = express();
    setupExpress(app);
    app.get('/orders/:id', () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) {
        (context as { attributes?: unknown }).attributes = poison();
      }
      throw new Error('route boom');
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const res = await fetchWithDeadline(`http://127.0.0.1:${port}/orders/7`);
    await res.text();
    return { status: res.status, close: () => server.close() };
  };

  it.each(
    hostile,
  )('attributes %s: the route error is reported exactly once', async (_n, poison) => {
    const { client, bundles } = boot();
    const { status, close } = await serve(client, poison);
    try {
      expect(status).toBe(500);
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(1);
      expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
      expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
    } finally {
      close();
    }
  });

  it('a context store whose setAttribute throws: the route error is still reported exactly once', async () => {
    const real = createNodeRequestContextStore();
    const throwing: RequestContextStore = {
      ...real,
      setAttribute: () => {
        throw new Error('store write refused');
      },
    };
    const { client, bundles } = boot(throwing);
    const { status, close } = await serve(client, () => undefined);
    try {
      expect(status).toBe(500);
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(1);
      expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
      expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
    } finally {
      close();
    }
  });
});

// Round 20 (item 3): a context field the app turned into a throwing ACCESSOR (attributes, user, trace) or a contextId that is not a
// string LOST the report on every adapter (`logException` resolved `{ok:false}`, nothing told). Core now reads the context once,
// guarded: the route error is reported exactly once, without only the broken field, and onError is told.
describe('express adapter — a context field the app broke with an accessor never costs the report (round 20)', () => {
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
    const app = express();
    setupExpress(app);
    app.get('/orders/:id', () => {
      const context = client.getService(RequestContextStoreToken).getCurrent();
      if (context !== undefined) poison(context);
      throw new Error('route boom');
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = (server.address() as AddressInfo).port;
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
      server.close();
    }
  });
});
