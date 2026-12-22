import {
  type Bugsee,
  createEdgeRequestContextStore,
  EdgeContextStoreToken,
} from '@bugsee/vercel-edge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExportedHandler } from './cloudflare-types';
import { instrumentDurableObject } from './instrument-durable-object';
import * as cfLaunch from './launch';
import { withBugsee } from './with-bugsee';

// #614: every handler `withBugsee` wraps hands the Worker's `onError` to the edge core, so SDK-internal problems of a Worker invocation
// (an invalid `flushTimeoutMs`, an abandoned flush) reach the integrator, once per message per sink.

function fakeClient(delivered = true) {
  const store = createEdgeRequestContextStore();
  const flush = vi.fn((_timeoutMs?: number) => Promise.resolve(delivered));
  const client = {
    logException: vi.fn(() => Promise.resolve({ ok: true })),
    flush,
    getService: (token: unknown) => (token === EdgeContextStoreToken ? store : undefined),
  } as unknown as Bugsee;
  return { client, flush };
}

/** A ctx whose waitUntil promises can be awaited, so a deferred flush's report has been made. */
const ctxStub = () => {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: vi.fn((p: Promise<unknown>) => {
      pending.push(p);
    }),
    settled: () => Promise.all(pending),
  };
};

afterEach(async () => {
  vi.restoreAllMocks();
  await cfLaunch.getLaunchedClient()?.stop(0);
});

const handlers: ExportedHandler = {
  fetch: async () => new Response('ok'),
  scheduled: async () => {},
  queue: async () => {},
  email: async () => {},
  tail: async () => {},
};

type Invoker = (wrapped: ExportedHandler, ctx: ReturnType<typeof ctxStub>) => Promise<unknown>;
// biome-ignore lint/suspicious/noExplicitAny: the handlers' arguments are irrelevant here (attribute builders read them defensively).
const call = (name: keyof ExportedHandler, ...args: any[]): Invoker => {
  return async (wrapped, ctx) => (wrapped[name] as (...a: unknown[]) => unknown)(...args, {}, ctx);
};
const invokers: Array<[string, Invoker]> = [
  ['fetch', call('fetch', new Request('https://x.test/'))],
  ['scheduled', call('scheduled', { cron: '* * * * *', scheduledTime: 0, noRetry() {} })],
  ['queue', call('queue', { queue: 'q', messages: [], ackAll() {}, retryAll() {} })],
  ['email', call('email', {})],
  ['tail', call('tail', [])],
];

const messagesOf = (m: ReturnType<typeof vi.fn>, text: string) =>
  m.mock.calls.filter((c) => {
    const message = String((c[0] as Error).message);
    // 'flushTimeoutMs' means the invalid-value report; the abandoned-flush message only advises raising it.
    return text === 'flushTimeoutMs'
      ? message.includes(text) && !message.includes('abandoned')
      : message.includes(text);
  });

describe.each(invokers)('withBugsee %s handler: onError', (_name, invoke) => {
  it('an invalid flushTimeoutMs reaches the config onError exactly once, across invocations', async () => {
    const { client, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const onError = vi.fn();
    const wrapped = withBugsee({ appToken: 'tok', onError, flushTimeoutMs: Number.NaN }, handlers);
    const ctx = ctxStub();
    await invoke(wrapped, ctx);
    await invoke(wrapped, ctx);
    await ctx.settled();
    expect(messagesOf(onError, 'flushTimeoutMs')).toHaveLength(1);
    expect(flush).toHaveBeenCalledTimes(2);
    expect(flush).toHaveBeenCalledWith(15_000); // fell back to the deferred default
  });

  it('an abandoned flush reaches the config onError exactly once', async () => {
    const { client } = fakeClient(false);
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const onError = vi.fn();
    const wrapped = withBugsee({ appToken: 'tok', onError }, handlers);
    const ctx = ctxStub();
    await invoke(wrapped, ctx);
    await ctx.settled();
    expect(messagesOf(onError, 'abandoned')).toHaveLength(1);
  });

  it('a valid flushTimeoutMs is forwarded and reports nothing', async () => {
    const { client, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const onError = vi.fn();
    const wrapped = withBugsee({ appToken: 'tok', onError, flushTimeoutMs: 7_000 }, handlers);
    const ctx = ctxStub();
    await invoke(wrapped, ctx);
    await ctx.settled();
    expect(flush).toHaveBeenCalledWith(7_000);
    expect(onError).not.toHaveBeenCalled();
  });

  it('flushTimeoutMs is not handed to launch', async () => {
    const { client } = fakeClient();
    const launch = vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const wrapped = withBugsee({ appToken: 'tok', flushTimeoutMs: 7_000 }, handlers);
    await invoke(wrapped, ctxStub());
    expect(launch.mock.calls[0]?.[1]).not.toHaveProperty('flushTimeoutMs');
  });

  it('a throwing onError is called and never breaks the invocation', async () => {
    const { client } = fakeClient(false);
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const onError = vi.fn(() => {
      throw new Error('sink');
    });
    const wrapped = withBugsee({ appToken: 'tok', flushTimeoutMs: Number.NaN, onError }, handlers);
    const ctx = ctxStub();
    await invoke(wrapped, ctx);
    await ctx.settled(); // would reject if a sink's throw escaped the flush
    expect(messagesOf(onError, 'flushTimeoutMs')).toHaveLength(1);
    expect(messagesOf(onError, 'abandoned')).toHaveLength(1);
  });

  it('a config without onError falls back to the one the isolate client was launched with', async () => {
    const isolateOnError = vi.fn();
    cfLaunch.launch('tok', {
      onError: isolateOnError,
      detectCrashes: false,
      transport: vi.fn(async () => ({
        status: 200,
        headers: {},
        body: new TextEncoder().encode('{"access_token":"a"}'),
      })),
    });
    const wrapped = withBugsee({ appToken: 'tok', flushTimeoutMs: Number.NaN }, handlers);
    await invoke(wrapped, ctxStub());
    expect(messagesOf(isolateOnError, 'flushTimeoutMs')).toHaveLength(1);
  });

  it('without any onError the invocation and its flush still complete', async () => {
    const { client } = fakeClient(false);
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const wrapped = withBugsee({ appToken: 'tok', flushTimeoutMs: Number.NaN }, handlers);
    const ctx = ctxStub();
    await invoke(wrapped, ctx);
    await ctx.settled(); // would reject if a sink's throw escaped the flush
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });
});

describe('withBugsee WorkerEntrypoint class: onError', () => {
  class Entry {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
    async fetch(_r: Request) {
      return new Response('ok');
    }
    async scheduled() {}
    async queue() {}
    async email() {}
    async tail() {}
  }
  const methods: Array<[string, unknown[]]> = [
    ['fetch', [new Request('https://x.test/')]],
    ['scheduled', [{ cron: '* * * * *', scheduledTime: 0 }]],
    ['queue', [{ queue: 'q', messages: [] }]],
    ['email', [{}]],
    ['tail', [[]]],
  ];
  it.each(
    methods,
  )('%s: an invalid flushTimeoutMs is told once, an abandoned flush per invocation', async (name, args) => {
    const { client } = fakeClient(false);
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const onError = vi.fn();
    const Wrapped = withBugsee({ appToken: 'tok', onError, flushTimeoutMs: Number.NaN }, Entry);
    const ctx = ctxStub();
    const instance = new Wrapped(ctx, {}) as unknown as Record<
      string,
      (...a: unknown[]) => unknown
    >;
    await instance[name]?.(...args);
    await instance[name]?.(...args);
    await ctx.settled();
    expect(messagesOf(onError, 'flushTimeoutMs')).toHaveLength(1);
    expect(messagesOf(onError, 'abandoned')).toHaveLength(2); // one per abandoned flush: each invocation lost its own incident
  });
});

describe('instrumentDurableObject: the launch config flushTimeoutMs', () => {
  class MyDO {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
    async fetch(_r: Request) {
      return new Response('ok');
    }
  }
  const run = async (config: Parameters<typeof instrumentDurableObject>[0], own?: number) => {
    const { client, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const I = instrumentDurableObject(
      config,
      MyDO,
      own === undefined ? {} : { flushTimeoutMs: own },
    );
    await new (I as unknown as new (c: unknown, e: unknown) => MyDO)(ctxStub(), {}).fetch(
      new Request('https://x.test/'),
    );
    return flush;
  };
  // The config's value is the Worker's background-flush deadline; a Durable Object's flush holds the response open, so it must never
  // inherit a (possibly huge or Infinity) Worker value.
  it('is NOT inherited: a Durable Object uses its own option, else its 3 s default', async () => {
    expect(await run({ appToken: 'tok', flushTimeoutMs: 9_000 })).toHaveBeenCalledWith(3_000);
    expect(
      await run({ appToken: 'tok', flushTimeoutMs: Number.POSITIVE_INFINITY }),
    ).toHaveBeenCalledWith(3_000);
    expect(await run({ appToken: 'tok', flushTimeoutMs: 9_000 }, 4_000)).toHaveBeenCalledWith(
      4_000,
    );
  });
  it('a null class option is invalid (told to onError), not a missing one', async () => {
    const onError = vi.fn();
    const flush = await run({ appToken: 'tok', onError }, null as unknown as number);
    expect(flush).toHaveBeenCalledWith(3_000);
    expect(messagesOf(onError, 'flushTimeoutMs')).toHaveLength(1);
  });
});
