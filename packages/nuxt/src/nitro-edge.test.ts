import { setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Mock the edge SDK: control the launched client + capture the promise handed to waitUntil.
const { launchEdge, resolveWaitUntil, rememberEdgeLaunch } = vi.hoisted(() => ({
  rememberEdgeLaunch: vi.fn(),
  launchEdge: vi.fn(),
  resolveWaitUntil: vi.fn(),
}));
vi.mock('@bugsee/vercel-edge/relaunch-edge', () => ({
  rememberEdgeLaunch,
  relaunchEdge: vi.fn(),
}));
vi.mock('@bugsee/vercel-edge', () => ({
  launchEdge,
  resolveWaitUntil,
  DEFERRED_FLUSH_TIMEOUT_MS: 10_000, // the real value; this module shares the edge tier's deadline
}));

import { DEFERRED_FLUSH_TIMEOUT_MS } from '@bugsee/vercel-edge';
import {
  type EdgeNitroAppLike,
  type EdgeNitroErrorContext,
  installBugseeNitroEdge,
} from './nitro-edge';

function fakeNitro() {
  let errorHandler: ((error: unknown, context?: EdgeNitroErrorContext) => void) | undefined;
  let responseHandler: ((response: never, context?: never) => void) | undefined;
  const nitroApp: EdgeNitroAppLike = {
    hooks: {
      hook(event, handler) {
        if (event === 'error') errorHandler = handler as typeof errorHandler;
        if (event === 'render:response') responseHandler = handler as typeof responseHandler;
      },
    },
  };
  return {
    nitroApp,
    fireError: (e: unknown, ctx?: EdgeNitroErrorContext) => errorHandler?.(e, ctx),
    hasResponseHook: () => responseHandler !== undefined,
    fireResponse: (r: unknown, ctx?: unknown) => responseHandler?.(r as never, ctx as never),
  };
}

function fakeClient() {
  return {
    logException: vi.fn(async () => ({ ok: true }) as const),
    flush: vi.fn(async () => {}),
  };
}

/** Capture the promise passed to the (mocked) waitUntil, so a test can await the incident work. */
function captureWaitUntil() {
  let captured: Promise<unknown> | undefined;
  const waitUntil = vi.fn((p: Promise<unknown>) => {
    captured = p;
  });
  resolveWaitUntil.mockReturnValue(waitUntil);
  return { waitUntil, drain: () => captured };
}

describe('installBugseeNitroEdge: handled by provenance (#689)', () => {
  it.each([
    [['request'], true],
    [['request', 'response'], true],
    [['response'], true],
    [['unhandledRejection'], true],
    [['uncaughtException'], true],
    [['ssr', 'error-page'], true],
    [['plugin'], true],
    [undefined, true], // Nitro 3 tags nothing for h3's request error: cannot be told from an app's own captureError
    [[], true],
    [['ssr', 'async-data'], false], // surfaced to the app through asyncData.error
    [['cache'], false], // Nitro logs it and carries on
  ] as const)('tags %j files unhandled=%s', async (tags, unhandled) => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => client as never });
    fireError(new Error('x'), tags === undefined ? undefined : { tags: [...tags] });
    await wu.drain();
    const options = (client.logException.mock.calls[0] as unknown as [unknown, unknown])[1] as {
      unhandled?: boolean;
    };
    expect(options.unhandled === true).toBe(unhandled);
    expect('unhandled' in options).toBe(unhandled);
  });
});

describe('installBugseeNitroEdge', () => {
  it('reports and flushes through the CURRENT carrier client after a relaunch', async () => {
    const carrier = {};
    const first = fakeClient();
    const second = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, {
      appToken: 'tok',
      carrier,
      launch: () => {
        setCarrierClient(first, carrier);
        return first as never;
      },
    });
    setCarrierClient(second, carrier); // what relaunch() does

    const err = new Error('after relaunch');
    fireError(err, { tags: ['request'] });
    await wu.drain();
    expect(second.logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(second.flush).toHaveBeenCalledTimes(1);
    expect(first.logException).not.toHaveBeenCalled();
    expect(first.flush).not.toHaveBeenCalled();
  });

  it('falls back to the launched client while the carrier slot is empty', async () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, {
      appToken: 'tok',
      carrier: {},
      launch: () => client as never,
    });
    fireError(new Error('x'));
    await wu.drain();
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  // Round 22: `error.statusCode` and the context's event were read unguarded: a throwing getter threw out of Nitro's `error` hook.
  it('an unreadable error / context never throws out of the hook: the error is reported', async () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, {
      appToken: 'tok',
      carrier: {},
      launch: () => client as never,
    });
    const err = Object.defineProperty(new Error('hostile'), 'statusCode', {
      get() {
        throw new Error('statusCode getter');
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(() => fireError(err, { event: revocable.proxy } as never)).not.toThrow();
    await wu.drain();
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  it('remembers the install-time launch on its carrier for a plain relaunch', () => {
    const launch = () => fakeClient() as never;
    const carrier = {};
    installBugseeNitroEdge(fakeNitro().nitroApp, { appToken: 'tok', carrier, launch });
    expect(rememberEdgeLaunch).toHaveBeenCalledWith(launch, carrier);
  });

  afterEach(() => {
    launchEdge.mockReset();
    rememberEdgeLaunch.mockReset();
    resolveWaitUntil.mockReset();
  });

  it('launches the edge SDK with the appToken + forwarded options, returns the client', () => {
    const client = fakeClient();
    const launch = vi.fn(() => client as never);
    const { nitroApp } = fakeNitro();

    const result = installBugseeNitroEdge(nitroApp, {
      appToken: 'tok',
      platformType: 'workers',
      launch,
    });

    expect(launch).toHaveBeenCalledWith('tok', { platformType: 'workers' }); // appToken/launch stripped
    expect(result).toBe(client);
  });

  it('reports a 5xx error via logException + flush, held past the Response by waitUntil', async () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => client as never });

    const err = new Error('edge boom');
    fireError(err, { tags: ['request'] });

    expect(wu.waitUntil).toHaveBeenCalledTimes(1);
    await wu.drain(); // run the incident work the isolate was kept alive for
    expect(client.logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(client.flush).toHaveBeenCalledTimes(1);
  });

  it('resolves waitUntil from the Cloudflare ExecutionContext on the event', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    const cfCtx = { waitUntil: vi.fn() };
    fireError(new Error('x'), { event: { context: { cloudflare: { context: cfCtx } } } });

    expect(resolveWaitUntil).toHaveBeenCalledWith(cfCtx); // Cloudflare path
  });

  // Nitro v3 (h3 v2): the ExecutionContext is NOT on `event.context`; the request carries `waitUntil` (`req.waitUntil`) and
  // the platform bag is `event.runtime.cloudflare`.
  it('Nitro v3: resolves waitUntil from `event.req.waitUntil`, bound to the request', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    const seen: Array<{ self: unknown; promise: unknown }> = [];
    const req = {
      waitUntil(this: unknown, promise: unknown) {
        seen.push({ self: this, promise });
      },
    };
    fireError(new Error('x'), { event: { req } } as never);

    const ctx = resolveWaitUntil.mock.calls.at(-1)?.[0] as { waitUntil: (p: unknown) => void };
    const p = Promise.resolve();
    ctx.waitUntil(p);
    expect(seen).toEqual([{ self: req, promise: p }]);
  });

  it('Nitro v3: falls back to `event.runtime.cloudflare.context`', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    const cfCtx = { waitUntil: vi.fn() };
    fireError(new Error('x'), { event: { runtime: { cloudflare: { context: cfCtx } } } } as never);

    expect(resolveWaitUntil).toHaveBeenCalledWith(cfCtx);
  });

  it('Nitro v3: a `req` WITHOUT waitUntil does not shadow `event.runtime.cloudflare.context`', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    const cfCtx = { waitUntil: vi.fn() };
    fireError(new Error('x'), {
      event: { req: {}, runtime: { cloudflare: { context: cfCtx } } },
    } as never);

    expect(resolveWaitUntil).toHaveBeenCalledWith(cfCtx);
  });

  it('Nitro v3: `req.waitUntil` wins over `event.runtime.cloudflare.context` when both exist', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    const reqWait = vi.fn();
    const cfCtx = { waitUntil: vi.fn() };
    fireError(new Error('x'), {
      event: { req: { waitUntil: reqWait }, runtime: { cloudflare: { context: cfCtx } } },
    } as never);

    const ctx = resolveWaitUntil.mock.calls.at(-1)?.[0] as { waitUntil: (p: unknown) => void };
    expect(ctx).not.toBe(cfCtx);
    ctx.waitUntil(Promise.resolve());
    expect(reqWait).toHaveBeenCalledTimes(1);
    expect(cfCtx.waitUntil).not.toHaveBeenCalled();
  });

  it('Nitro v3: a `waitUntil` getter that throws on its SECOND read cannot break the error hook', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    let reads = 0;
    const fn = vi.fn();
    const req = {
      get waitUntil() {
        if (++reads > 1) throw new Error('hostile');
        return fn;
      },
    };
    fireError(new Error('x'), { event: { req } } as never);

    const ctx = resolveWaitUntil.mock.calls.at(-1)?.[0] as { waitUntil: (p: unknown) => void };
    expect(() => ctx.waitUntil(Promise.resolve())).not.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('prefers the Nitro v2 `event.context.cloudflare.context` when both exist', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    const cfCtx = { waitUntil: vi.fn() };
    fireError(new Error('x'), {
      event: { context: { cloudflare: { context: cfCtx } }, req: { waitUntil: vi.fn() } },
    } as never);

    expect(resolveWaitUntil).toHaveBeenCalledWith(cfCtx);
  });

  it('resolves waitUntil with no ctx on Vercel Edge (falls back to the global symbol)', () => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    fireError(new Error('x')); // no cloudflare on the event
    expect(resolveWaitUntil).toHaveBeenCalledWith(undefined);
  });

  // The ExecutionContext lives five levels deep in a structure Nitro owns, and which level exists depends on
  // the preset AND the Nitro version. Every partial shape must degrade to "no ctx" — a throw here happens
  // inside Nitro's own error handling, i.e. Bugsee replacing the app's error with its own.
  it.each([
    ['an empty context', {}],
    ['no event', { tags: ['request'] }],
    ['an event with no context bag', { event: { path: '/p' } }],
    ['an event context with no cloudflare', { event: { context: {} } }],
    ['a cloudflare bag with no ctx', { event: { context: { cloudflare: {} } } }],
  ])('degrades to no ctx (and never throws) for %s', (_label, context) => {
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    expect(() => fireError(new Error('x'), context as never)).not.toThrow();
    expect(resolveWaitUntil).toHaveBeenCalledWith(undefined);
  });

  it('does NOT report an expected H3 client error (statusCode < 500)', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => client as never });

    fireError({ statusCode: 404, message: 'Not Found' });

    expect(resolveWaitUntil).not.toHaveBeenCalled();
    expect(client.logException).not.toHaveBeenCalled();
  });

  it('DOES report a 5xx H3 error (statusCode >= 500 is a real crash)', async () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => client as never });

    fireError({ statusCode: 500, message: 'boom' }); // exercises the < 500 boundary (500 is NOT skipped)

    expect(wu.waitUntil).toHaveBeenCalledTimes(1);
    await wu.drain();
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  it('is best-effort — a failing logException never breaks the edge response', async () => {
    const client = fakeClient();
    client.logException.mockRejectedValueOnce(new Error('report failed'));
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => client as never });

    fireError(new Error('boom'));
    await expect(wu.drain()).resolves.toBeUndefined(); // the incident promise swallows the failure
  });
});

describe('installBugseeNitroEdge — the flush deadline', () => {
  it('BOUNDS the flush, so a stuck upload cannot outlive the platform budget', async () => {
    // Held past the Response by waitUntil, which is finite: a bundle's retry ladder is 10s + 20s + 40s in
    // createIssue and again in the signed PUT, so an unbounded flush asks the isolate to stay alive ~140 s
    // and is killed mid-flight instead. The fake resolves unconditionally and the assertion does the
    // work, so a bare `flush()` fails in milliseconds rather than by a 30s test timeout.
    const client = {
      logException: vi.fn(async () => ({ ok: true }) as const),
      flush: vi.fn(async (_t?: number) => true),
    };
    launchEdge.mockReturnValue(client);
    const { drain } = captureWaitUntil();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok' });
    fireError(Object.assign(new Error('boom'), { statusCode: 500 }));
    await drain();
    expect(client.flush).toHaveBeenCalledWith(expect.any(Number));
  });

  it('REPORTS a flush that ran out of time rather than dropping it silently', async () => {
    const onError = vi.fn();
    const client = {
      logException: vi.fn(async () => ({ ok: true }) as const),
      flush: vi.fn(async () => false), // abandoned on the deadline
    };
    launchEdge.mockReturnValue(client);
    const { drain } = captureWaitUntil();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', onError });
    fireError(Object.assign(new Error('boom'), { statusCode: 500 }));
    await drain();
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('an abandoned flush with no deadline says so instead of printing undefinedms', async () => {
    const onError = vi.fn();
    launchEdge.mockReturnValue({
      logException: vi.fn(async () => ({ ok: true }) as const),
      flush: vi.fn(async () => false),
    });
    const { drain } = captureWaitUntil();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitroEdge(nitroApp, {
      appToken: 'tok',
      onError,
      flushTimeoutMs: Number.POSITIVE_INFINITY,
    });
    fireError(Object.assign(new Error('boom'), { statusCode: 500 }));
    await drain();
    const message = (onError.mock.calls[0]?.[0] as Error).message;
    expect(message).toContain('no flush deadline was set');
    expect(message).not.toContain('undefined');
  });

  it('the abandoned-flush report told to an onError that REJECTS leaves no rejection unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      let told = 0;
      // a plain async function: a `vi.fn` would attach its own handlers to the promise it returns
      const onError = async (): Promise<void> => {
        told++;
        throw new Error('sink rejects');
      };
      const client = {
        logException: vi.fn(async () => ({ ok: true }) as const),
        flush: vi.fn(async () => false), // abandoned on the deadline
      };
      launchEdge.mockReturnValue(client);
      const { drain } = captureWaitUntil();
      const { nitroApp, fireError } = fakeNitro();
      installBugseeNitroEdge(nitroApp, { appToken: 'tok', onError });
      fireError(Object.assign(new Error('boom'), { statusCode: 500 }));
      await drain();
      await new Promise((r) => setTimeout(r, 20));
      expect(told).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('lets the caller choose the deadline via flushTimeoutMs', async () => {
    const client = fakeClient();
    launchEdge.mockReturnValue(client);
    const { drain } = captureWaitUntil();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', flushTimeoutMs: 2222 });
    fireError(Object.assign(new Error('boom'), { statusCode: 500 }));
    await drain();
    expect(client.flush).toHaveBeenCalledWith(2222);
  });
});

describe('installBugseeNitroEdge — flushTimeoutMs validation', () => {
  const run = async (flushTimeoutMs?: unknown) => {
    const client = fakeClient();
    launchEdge.mockReturnValue(client);
    const onError = vi.fn();
    const { drain } = captureWaitUntil();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitroEdge(nitroApp, {
      appToken: 'tok',
      onError,
      ...(flushTimeoutMs !== undefined ? { flushTimeoutMs } : {}),
    } as never);
    fireError(Object.assign(new Error('boom'), { statusCode: 500 }));
    fireError(Object.assign(new Error('boom2'), { statusCode: 500 }));
    await drain();
    return { client, onError };
  };

  it.each([
    [Number.NaN],
    [-1],
    [Number.NEGATIVE_INFINITY],
    ['5000'],
    [null],
  ])('an invalid %s falls back to the default and is reported ONCE (not per error)', async (bad) => {
    const { client, onError } = await run(bad);
    expect(client.flush).toHaveBeenCalledWith(DEFERRED_FLUSH_TIMEOUT_MS);
    expect(client.flush).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('flushTimeoutMs');
  });

  it.each([
    [Number.POSITIVE_INFINITY],
    [2 ** 31 - 1],
    [2 ** 31],
  ])('%s is unbounded and not reported', async (value) => {
    const { client, onError } = await run(value);
    expect(client.flush).toHaveBeenCalledWith(undefined);
    expect(onError).not.toHaveBeenCalled();
  });

  it('unset keeps the default silently; a normal value is used', async () => {
    const unset = await run();
    expect(unset.client.flush).toHaveBeenCalledWith(DEFERRED_FLUSH_TIMEOUT_MS);
    expect(unset.onError).not.toHaveBeenCalled();
    expect((await run(3000)).client.flush).toHaveBeenCalledWith(3000);
  });
});

describe('installBugseeNitroEdge — a thrown string', () => {
  it('is reported with the application call site, not the hook or the SDK frames', async () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    const wu = captureWaitUntil();
    installBugseeNitroEdge(nitroApp, { appToken: 'tok', launch: () => client as never });
    function nitroRequestHandler(): void {
      fireError('thrown string', { tags: ['request'] });
    }
    nitroRequestHandler();
    await wu.drain();
    const options = (client.logException.mock.calls[0] as unknown as [unknown, unknown])[1] as {
      callSiteStack?: string;
      mechanism?: string;
      unhandled?: boolean;
    };
    expect(options.mechanism).toBe('http-error');
    expect(options.unhandled).toBe(true);
    expect(options.callSiteStack).toContain('nitroRequestHandler');
    expect(options.callSiteStack).not.toContain('onNitroError');
  });
});

describe('installBugseeNitroEdge: jsProfilingDocumentPolicy', () => {
  const install = (value: unknown, onError = vi.fn()) => {
    launchEdge.mockReturnValue(fakeClient());
    const nitro = fakeNitro();
    installBugseeNitroEdge(nitro.nitroApp, {
      appToken: 'tok',
      onError,
      ...(value === undefined ? {} : { jsProfilingDocumentPolicy: value as never }),
    });
    return { ...nitro, onError };
  };

  it('is OFF by default and is not passed on to the edge launch', () => {
    const { hasResponseHook } = install(undefined);
    expect(hasResponseHook()).toBe(false);
    install(true);
    expect(launchEdge.mock.lastCall?.[1]).not.toHaveProperty('jsProfilingDocumentPolicy');
  });

  it('adds the header to an HTML response, merging a policy set on the event', () => {
    const { fireResponse } = install(true);
    const response = { headers: { 'content-type': 'text/html' } as Record<string, string> };
    fireResponse(response, { event: { res: { headers: { get: () => 'a' } } } });
    expect(response.headers['Document-Policy']).toBe('a, js-profiling');
    const json = { headers: { 'content-type': 'application/json' } as Record<string, string> };
    fireResponse(json);
    expect(json.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('an invalid value stays OFF and is reported', () => {
    const { hasResponseHook, onError } = install('yes');
    expect(hasResponseHook()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
