import 'reflect-metadata';
import {
  type Bugsee,
  createNodeRequestContextStore,
  launch,
  type NodeRuntime,
  type RequestContextStore,
  RequestContextStoreToken,
} from '@bugsee/node';
import { strFromU8, unzipSync } from '@bugsee/util';
import type { CanActivate, INestApplication } from '@nestjs/common';
import {
  Catch,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BugseeExceptionCaptured,
  createBugseeMiddleware,
  type SetupNestOptions,
  setupNest,
} from './index';

/**
 * Wait for the expected number of bundles, rather than for `flush()` to return.
 *
 * `flush()` awaits reports that have already been SUBMITTED, and a report is submitted on the error path
 * AFTER the response the `fetch` above already resolved on. On a fast machine the two happen close enough
 * together that flush catches them; under the parallel `turbo run test:coverage` across 55 packages it
 * does not, and the assertion sees zero. That is the same race the AppHang e2e hit, one layer up.
 *
 * The ceiling is generous because it is a ceiling: the happy path returns as soon as the count is reached.
 */
const waitForBundles = async (
  bundles: readonly unknown[],
  expected: number,
  timeoutMs = 10_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (bundles.length < expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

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

// End-to-end over a REAL NestJS app (express platform) + the REAL @bugsee/node SDK. This is the
// empirical proof of the seam design: which lifecycle phases each
// seam captures, the 4xx-skip policy, cross-seam dedup, and per-request context isolation under
// concurrency. Mirrors the express/fastify integration tests.

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const jsonBody = (o: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(o)));
const hdr = (req: { headers: Record<string, unknown> }, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
};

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

// The active launched client, referenced by the controller (defined before any client exists).
let activeClient: Bugsee | undefined;
// What `/poisoned/:id` leaves in the context's `attributes` (round 19).
let activePoison: (() => unknown) | undefined;
// What `/poisoned/:id` does to the context object itself (round 20).
let activeContextPoison: ((context: object) => void) | undefined;

// ── Throwers in each NestJS lifecycle phase ──
@Injectable()
class ThrowingGuard implements CanActivate {
  canActivate(): boolean {
    throw new Error('guard boom');
  }
}
@Injectable()
class AuthGuard implements CanActivate {
  canActivate(): boolean {
    throw new ForbiddenException('forbidden'); // an EXPECTED 4xx (control flow)
  }
}
@Injectable()
class WorkService {
  fail(): never {
    throw new Error('service boom');
  }
}

@Controller()
class AppController {
  constructor(private readonly svc: WorkService) {}

  @Get('/handler-error')
  handlerError(): string {
    throw new Error('handler boom');
  }
  @Get('/guard-error')
  @UseGuards(ThrowingGuard)
  guardError(): string {
    return 'unreached';
  }
  @Get('/guard-forbidden')
  @UseGuards(AuthGuard)
  guardForbidden(): string {
    return 'unreached';
  }
  @Get('/service-error')
  serviceError(): string {
    return this.svc.fail();
  }
  @Get('/not-found')
  notFound(): string {
    throw new NotFoundException('nope'); // expected 4xx
  }
  @Get('/ok')
  ok(): string {
    return 'ok';
  }
  @Get('/poisoned/:id')
  poisoned(): string {
    // Round 19: the app leaves a hostile `attributes` value on its own request context, then throws.
    const context = activeClient?.getService(RequestContextStoreToken).getCurrent();
    if (context !== undefined && activePoison !== undefined) {
      (context as { attributes?: unknown }).attributes = activePoison();
    }
    // Round 20: or turns one of its fields into a throwing accessor / a contextId that is not a string.
    if (context !== undefined) activeContextPoison?.(context);
    throw new Error('poisoned boom');
  }
  @Get('/work')
  async work(): Promise<string> {
    // logged INSIDE the request → must carry this request's contextId
    const user = activeClient ? 'logged' : 'no-client';
    activeClient?.log(`processing ${user}`);
    throw new Error('work boom');
  }
  @Post('/post-work')
  async postWork(): Promise<string> {
    // A POST WITH A BODY: on Fastify the body is parsed before the handler — the async boundary that a
    // `run()`-wrapped middleware loses the context across. enterWith must keep the correlation here.
    activeClient?.log('processing post');
    throw new Error('post work boom');
  }
}

@Module({ controllers: [AppController], providers: [WorkService] })
class AppModule {}

const apps: INestApplication[] = [];
const clients: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  activeClient = undefined;
  activePoison = undefined;
  activeContextPoison = undefined;
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

async function boot(
  setup: SetupNestOptions,
  requestContextStore?: RequestContextStore,
  onError?: (error: unknown) => void,
  wire?: (app: INestApplication) => void,
): Promise<{ url: string; bundles: Uint8Array[]; client: Bugsee }> {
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
    ...(onError !== undefined ? { onError } : {}),
  });
  clients.push(client);
  activeClient = client;
  const app = await NestFactory.create(AppModule, { logger: false });
  apps.push(app);
  if (wire !== undefined) wire(app);
  else setupNest(app, { user: (req) => hdr(req as never, 'x-user'), ...setup });
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  return { url, bundles, client };
}

describe('@bugsee/nestjs — real Nest app (e2e)', () => {
  it('interceptor (default) reports handler / service errors, skips HttpExceptions', async () => {
    const { url, bundles, client } = await boot({});
    for (const path of ['/handler-error', '/service-error', '/not-found', '/ok']) {
      await fetchWithDeadline(url + path).then((r) => r.text());
    }
    expect(await client.flush(5000)).toBe(true);
    // 2 genuine errors reported; the 404 + the ok route produced nothing.
    await waitForBundles(bundles, 2);
    expect(bundles).toHaveLength(2);
    for (const b of bundles.map(parseBundle)) {
      expect(b.request.source.mechanism).toBe('http-error');
      expect(b.crash.handled).toBe(false);
    }
  });

  it('interceptor (default) does NOT see guard-thrown errors (the documented gap)', async () => {
    const { url, bundles, client } = await boot({ errorCapture: 'interceptor' });
    await fetchWithDeadline(`${url}/guard-error`).then((r) => r.text());
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(0); // interceptor is subscribed AFTER guards run
  });

  it("the global filter ('filter') DOES capture a guard-thrown error", async () => {
    const { url, bundles, client } = await boot({ errorCapture: 'filter' });
    await fetchWithDeadline(`${url}/guard-error`).then((r) => r.text());
    expect(await client.flush(5000)).toBe(true);
    await waitForBundles(bundles, 1);
    expect(bundles).toHaveLength(1);
    expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
    expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
  });

  it("'both' captures guard + handler errors and reports a handler error ONCE (dedup)", async () => {
    const { url, bundles, client } = await boot({ errorCapture: 'both' });
    await fetchWithDeadline(`${url}/guard-error`).then((r) => r.text());
    await fetchWithDeadline(`${url}/handler-error`).then((r) => r.text());
    expect(await client.flush(5000)).toBe(true);
    // guard (filter only) + handler (seen by both, deduped to one) = 2 — NOT 3.
    await waitForBundles(bundles, 2);
    expect(bundles).toHaveLength(2);
  });

  it("'both' still skips an expected 4xx (NotFound + a guard ForbiddenException)", async () => {
    const { url, bundles, client } = await boot({ errorCapture: 'both' });
    await fetchWithDeadline(`${url}/not-found`).then((r) => r.text());
    await fetchWithDeadline(`${url}/guard-forbidden`).then((r) => r.text());
    expect(await client.flush(5000)).toBe(true);
    expect(bundles).toHaveLength(0);
  });

  it('preserves the original HTTP response (status + body) while reporting', async () => {
    const { url, client } = await boot({ errorCapture: 'both' });
    const notFound = await fetchWithDeadline(`${url}/not-found`);
    expect(notFound.status).toBe(404); // Nest still maps the HttpException
    const okRes = await fetchWithDeadline(`${url}/ok`);
    expect(await okRes.text()).toBe('ok'); // success unaffected
    expect(await client.flush(5000)).toBe(true);
  });

  it('attributes each CONCURRENT request to its own user + contextId with no bleed', async () => {
    const { url, bundles, client } = await boot({});
    const users = ['alice@x.com', 'bob@x.com', 'carol@x.com'];
    await Promise.all(
      users.map(async (user, i) => {
        // stagger so they finish out of order (real interleaving)
        await sleep(i * 5);
        return fetchWithDeadline(`${url}/work`, { headers: { 'x-user': user } }).then((r) =>
          r.text(),
        );
      }),
    );
    expect(await client.flush(5000)).toBe(true);

    const parsed = bundles.map(parseBundle);
    expect(parsed).toHaveLength(3);
    // each report has a distinct context_id + its own user
    expect(new Set(parsed.map((p) => p.request.context_id)).size).toBe(3);
    expect([...new Set(parsed.map((p) => p.request.email))].sort()).toEqual([...users].sort());
    // the log line tagged with a report's OWN context_id is THIS request's line (no cross-bleed)
    for (const p of parsed) {
      const own = p.logs.find((l) => l.context_id === p.request.context_id);
      expect(own?.message).toBe('processing logged');
    }
  });
});

// The Fastify platform is where `store.run(() => next())` would silently lose the ALS context for body
// requests (nodejs/node#41285). This proves the enterWith middleware keeps the correlation on Fastify.
describe('@bugsee/nestjs — real Nest app on the FASTIFY platform (e2e)', () => {
  async function bootFastify(): Promise<{ url: string; bundles: Uint8Array[]; client: Bugsee }> {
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
    activeClient = client;
    const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), {
      logger: false,
    });
    apps.push(app);
    setupNest(app, { user: (req) => hdr(req as never, 'x-user') });
    await app.listen(0, '127.0.0.1');
    const url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    return { url, bundles, client };
  }

  it('correlates a POST-with-body request to its context (enterWith survives body parsing)', async () => {
    const { url, bundles, client } = await bootFastify();
    await fetchWithDeadline(`${url}/post-work`, {
      method: 'POST',
      headers: { 'x-user': 'fast@x.com', 'content-type': 'application/json' },
      body: JSON.stringify({ some: 'payload' }),
    }).then((r) => r.text());
    expect(await client.flush(5000)).toBe(true);

    await waitForBundles(bundles, 1);
    expect(bundles).toHaveLength(1);
    const p = parseBundle(bundles[0] as Uint8Array);
    expect(p.request.email).toBe('fast@x.com');
    expect(p.request.context_id).toBeDefined();
    // THE proof: the log line emitted inside the body request carries this request's contextId — it would
    // be UNcorrelated (no matching log) if run() had been used and the context were lost across body parse.
    const own = p.logs.find((l) => l.context_id === p.request.context_id);
    expect(own?.message).toBe('processing post');
  });

  it('isolates two CONCURRENT body requests with no context bleed', async () => {
    const { url, bundles, client } = await bootFastify();
    const users = ['p1@x.com', 'p2@x.com'];
    await Promise.all(
      users.map(async (user, i) => {
        await sleep(i * 5);
        return fetchWithDeadline(`${url}/post-work`, {
          method: 'POST',
          headers: { 'x-user': user, 'content-type': 'application/json' },
          body: JSON.stringify({ i }),
        }).then((r) => r.text());
      }),
    );
    expect(await client.flush(5000)).toBe(true);

    const parsed = bundles.map(parseBundle);
    expect(parsed).toHaveLength(2);
    expect(new Set(parsed.map((p) => p.request.context_id)).size).toBe(2);
    expect([...new Set(parsed.map((p) => p.request.email))].sort()).toEqual([...users].sort());
    for (const p of parsed) {
      const own = p.logs.find((l) => l.context_id === p.request.context_id);
      expect(own?.message).toBe('processing post');
    }
  });
});

// Round 19 (item 3): the `http.route` decoration in reportErrorOnce used to throw on a hostile `attributes`
// value AFTER the error was added to the `both`-seam dedup set, so neither seam reported it. The error must be
// reported exactly once in every capture mode, whatever `attributes` holds and even when the store's own
// write throws.
describe('@bugsee/nestjs — a broken context never costs the report (round 19)', () => {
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
  const modes = ['interceptor', 'filter', 'both'] as const;
  const cases = modes.flatMap((mode) =>
    hostile.map(([name, poison]) => [mode, name, poison] as const),
  );

  const expectOneReport = async (url: string, bundles: Uint8Array[], client: Bugsee) => {
    expect((await fetchWithDeadline(`${url}/poisoned/7`)).status).toBe(500);
    expect(await client.flush(5000)).toBe(true);
    await waitForBundles(bundles, 1);
    expect(bundles).toHaveLength(1);
    expect(parseBundle(bundles[0] as Uint8Array).request.source.mechanism).toBe('http-error');
    expect(parseBundle(bundles[0] as Uint8Array).crash.handled).toBe(false);
  };

  it.each(
    cases,
  )('%s, attributes %s: the error is reported exactly once', async (mode, _n, poison) => {
    activePoison = poison;
    const { url, bundles, client } = await boot({ errorCapture: mode });
    await expectOneReport(url, bundles, client);
  });

  it.each(
    modes,
  )('%s, a store whose setAttribute throws: the error is reported exactly once', async (mode) => {
    const throwing: RequestContextStore = {
      ...createNodeRequestContextStore(),
      setAttribute: () => {
        throw new Error('store write refused');
      },
    };
    const { url, bundles, client } = await boot({ errorCapture: mode }, throwing);
    await expectOneReport(url, bundles, client);
  });
});

// Round 20 (item 3): a context field the app turned into a throwing ACCESSOR (attributes, user, trace) or a contextId that is not a
// string LOST the report (`logException` resolved `{ok:false}`, nothing told). Core now reads the context once, guarded: in every
// capture mode the error is reported exactly once, without only the broken field, and onError is told.
describe('@bugsee/nestjs — a context field the app broke with an accessor never costs the report (round 20)', () => {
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
  const cases = (['interceptor', 'filter', 'both'] as const).flatMap((mode) =>
    poisons.map(([name, poison, text, hasId]) => [mode, name, poison, text, hasId] as const),
  );

  it.each(
    cases,
  )('%s, %s: the error is reported exactly once, told', async (mode, _name, poison, text, hasId) => {
    activeContextPoison = poison;
    const told: string[] = [];
    const { url, bundles, client } = await boot({ errorCapture: mode }, undefined, (error) =>
      told.push(String((error as Error)?.message ?? error)),
    );
    expect((await fetchWithDeadline(`${url}/poisoned/7`)).status).toBe(500);
    expect(await client.flush(5000)).toBe(true);
    await waitForBundles(bundles, 1);
    expect(bundles).toHaveLength(1);
    const { request } = parseBundle(bundles[0] as Uint8Array);
    expect(request.source.mechanism).toBe('http-error');
    expect(typeof request.context_id === 'string').toBe(hasId);
    expect(told.filter((t) => t.includes(text))).toHaveLength(1);
  });
});

// #689: an exception filter the APP owns is a recovery path the SDK can see through `BugseeExceptionCaptured`: the report waits for
// the filter's verdict. Wired by hand (no interceptor), because the interceptor files first and the client keeps one report per error.
@Catch()
class AppOwnedFilter {
  @BugseeExceptionCaptured()
  catch(
    exception: unknown,
    host: { switchToHttp(): { getResponse(): { status(n: number): { json(b: unknown): void } } } },
  ): void {
    host
      .switchToHttp()
      .getResponse()
      .status(500)
      .json({ recoveredBy: 'app-filter', message: (exception as Error).message });
  }
}

describe('@bugsee/nestjs — app-owned ExceptionFilter (real Nest app, #689)', () => {
  it('files HANDLED when the app filter answered the request, and the app response is untouched', async () => {
    const { url, bundles, client } = await boot({}, undefined, undefined, (app) => {
      app.use(createBugseeMiddleware({}));
      app.useGlobalFilters(new AppOwnedFilter());
    });
    const res = await fetchWithDeadline(`${url}/handler-error`);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ recoveredBy: 'app-filter', message: 'handler boom' });
    expect(await client.flush(5000)).toBe(true);
    await waitForBundles(bundles, 1);
    expect(bundles).toHaveLength(1);
    const bundle = parseBundle(bundles[0] as Uint8Array);
    expect(bundle.request.source.mechanism).toBe('http-error');
    expect(bundle.crash.handled).toBe(true);
  });
});
