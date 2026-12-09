import {
  BugseeStatus,
  getCarrier,
  getCarrierClient,
  type HttpResponse,
  type HttpTransport,
  setCarrierClient,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureEdgeError } from './capture-error';
import { DEFERRED_FLUSH_TIMEOUT_MS, runInEdgeContext } from './edge-context';
import { requestAttributes, withBugseeFetch } from './fetch-handler';
import {
  type Bugsee,
  type BugseeEdgeLaunchOptions,
  EdgeContextStoreToken,
  launchEdge,
} from './launch';
import { relaunch } from './relaunch';
import { relaunchEdge, rememberEdgeLaunch } from './relaunch-edge';
import { createEdgeRequestContextStore } from './request-context-store';
import { resolveWaitUntil } from './wait-until';

// Review round 19, item 6: a public call never throws into the host because of a hostile ARGUMENT (`null`, a revoked Proxy, a
// throwing getter, a Symbol, a number). A bad options argument is ignored (the call goes on with its defaults), what of it cannot be
// read is told to its own `onError` once, and the incident is still reported / the client still launches / the request still runs.

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const allGettersThrow = (): object =>
  new Proxy(
    {},
    {
      get() {
        throw new Error('hostile getter');
      },
      has() {
        throw new Error('hostile has');
      },
      ownKeys() {
        throw new Error('hostile ownKeys');
      },
    },
  );

const HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['undefined', () => undefined],
  ['a revoked Proxy', revoked],
  ['an object whose every getter throws', allGettersThrow],
  ['a Symbol', () => Symbol('options')],
  ['a number', () => 42],
  // Round 20: an own `__proto__` key (JSON.parse makes one) that is a revoked Proxy REPLACED the read options' prototype.
  [
    'an own `__proto__` that is a revoked Proxy',
    () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
  ],
];

/** `base` plus an enumerable `key` whose getter throws. */
const withThrowingKey = <T extends object>(base: T, key: string): T =>
  Object.defineProperty(base, key, {
    enumerable: true,
    get() {
      throw new Error(`hostile ${key}`);
    },
  });

const okTransport = (): HttpTransport =>
  vi.fn(
    async (): Promise<HttpResponse> => ({
      status: 200,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
    }),
  );
const opts = (carrier: object): BugseeEdgeLaunchOptions => ({
  transport: okTransport(),
  carrier,
  detectCrashes: false,
});

// A fake launched edge client: a real edge context store, spied logException + flush.
function fakeClient() {
  const store = createEdgeRequestContextStore();
  const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
  const flush = vi.fn((_timeoutMs?: number) => Promise.resolve(true));
  const client = {
    logException,
    flush,
    getService: (token: unknown) => (token === EdgeContextStoreToken ? store : undefined),
  } as unknown as Bugsee;
  return { client, store, logException, flush };
}

type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};
const proc = (globalThis as unknown as { process: UnhandledHost }).process;
const unhandled: unknown[] = [];
const listen = (reason: unknown): void => void unhandled.push(reason);
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

const live: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((client) => client.stop(0)));
  setCarrierClient(undefined as never);
  proc.off('unhandledRejection', listen);
  unhandled.length = 0;
});

describe('launchEdge: a hostile options argument', () => {
  it.each(HOSTILE)('%s: no throw, the client launches with the defaults', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    let client: Bugsee | undefined;
    expect(() => {
      client = launchEdge('tok', make() as never);
    }).not.toThrow();
    if (client !== undefined) live.push(client);
    expect(client?.getStatus()).toBe(BugseeStatus.Launched);
    expect(getCarrierClient()).toBe(client);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('a throwing getter: that option is ignored, onError is told ONCE naming it, the rest applies', () => {
    const carrier = {};
    const onError = vi.fn();
    const client = launchEdge('tok', withThrowingKey({ ...opts(carrier), onError }, 'endpoint'));
    live.push(client);
    expect(getCarrierClient(carrier)).toBe(client);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'launch: ignoring options that cannot be read: `endpoint`',
    );
  });

  it('each option is read ONCE', () => {
    const reads = new Map<string | symbol, number>();
    const options = new Proxy(
      { ...opts({}), sdkVersion: '1.2.3' },
      {
        get(target, key, receiver) {
          reads.set(key, (reads.get(key) ?? 0) + 1);
          return Reflect.get(target, key, receiver);
        },
      },
    );
    live.push(launchEdge('tok', options));
    expect(reads.get('sdkVersion')).toBe(1);
    expect(reads.get('carrier')).toBe(1);
  });

  // Round 20 (item 5b): options read with `for…in` lost a class instance's getters (non-enumerable, on its prototype) and a
  // non-enumerable own option, where a plain `options.carrier` worked.
  it('an options CLASS instance: its #private-backed getters are read (the carrier and onError apply)', () => {
    const carrier = {};
    const onError = vi.fn();
    class Config {
      readonly #carrier = carrier;
      readonly #onError = onError;
      readonly transport = okTransport();
      get carrier(): object {
        return this.#carrier;
      }
      get onError(): (error: unknown) => void {
        return this.#onError;
      }
    }
    const client = launchEdge('tok', new Config() as never);
    live.push(client);
    expect(getCarrierClient(carrier)).toBe(client);
    launchEdge('tok', new Config() as never); // a repeat launch on the same carrier: told to THIS onError
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      expect.stringContaining('more than once'),
    ]);
  });

  it('a non-enumerable own option is read', () => {
    const carrier = {};
    const options = Object.defineProperty({ transport: okTransport() }, 'carrier', {
      value: carrier,
      enumerable: false,
    });
    const client = launchEdge('tok', options as never);
    live.push(client);
    expect(getCarrierClient(carrier)).toBe(client);
  });
});

describe('relaunch / relaunchEdge / rememberEdgeLaunch: a hostile argument', () => {
  it.each(
    HOSTILE,
  )('relaunch(%s): no throw, the relaunch comes up with the defaults', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    const carrier = {};
    const first = launchEdge('tok', opts(carrier));
    live.push(first);
    let pending: Promise<Bugsee> | undefined;
    expect(() => {
      pending = relaunch(make() as never);
    }).not.toThrow();
    const second = await (pending as Promise<Bugsee>);
    live.push(second);
    expect(second).not.toBe(first);
    expect(getCarrierClient(carrier)).toBe(second);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('relaunch with a throwing getter: told ONCE, naming it; the readable carrier applies', async () => {
    const carrier = {};
    const first = launchEdge('tok', opts(carrier));
    live.push(first);
    const other = {};
    const elsewhere = launchEdge('tok', opts(other)); // the host remembered last
    live.push(elsewhere);
    const onError = vi.fn();
    const second = await relaunch(withThrowingKey({ carrier, onError }, 'endpoint'));
    live.push(second);
    expect(getCarrierClient(carrier)).toBe(second);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(getCarrierClient(other)).toBe(elsewhere);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'relaunch: ignoring options that cannot be read: `endpoint`',
    );
  });

  it.each(
    HOSTILE,
  )('relaunchEdge(%s): no rejection, the relaunch comes up with the defaults', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    const carrier = {};
    live.push(launchEdge('tok', opts(carrier)));
    const second = await relaunchEdge(make() as never);
    live.push(second);
    expect(getCarrierClient(carrier)).toBe(second);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('relaunchEdge with a throwing getter: told ONCE; the readable launch seam and carrier apply', async () => {
    const carrier = {};
    live.push(launchEdge('tok', opts(carrier)));
    const onError = vi.fn();
    const launch = vi.fn((token: string, options: BugseeEdgeLaunchOptions) => {
      const client = launchEdge(token, options);
      live.push(client);
      return client;
    });
    const second = await relaunchEdge(withThrowingKey({ carrier, onError, launch }, 'endpoint'));
    expect(launch).toHaveBeenCalledTimes(1);
    expect(getCarrierClient(carrier)).toBe(second);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'relaunchEdge: ignoring options that cannot be read: `endpoint`',
    );
  });

  it.each(HOSTILE)('rememberEdgeLaunch with a hostile carrier (%s): no throw', (name, make) => {
    const carrier = make();
    expect(() => rememberEdgeLaunch(launchEdge, carrier as never)).not.toThrow();
    if (name === 'undefined') expect(getCarrier().edgeLaunch).toBe(launchEdge); // absent: the global host
  });
});

describe('captureEdgeError: a hostile options argument', () => {
  it.each(HOSTILE)('%s: no throw; reported through the isolate singleton', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    const { client, logException } = fakeClient();
    setCarrierClient(client);
    const error = new Error('app');
    expect(() => captureEdgeError(error, make() as never)).not.toThrow();
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(error);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it.each([
    'client',
    'carrier',
  ])('a throwing `%s` getter: ignored, told ONCE, still reported', (key) => {
    const { client, logException } = fakeClient();
    setCarrierClient(client);
    const onError = vi.fn();
    captureEdgeError(new Error('app'), withThrowingKey({ onError }, key));
    expect(logException).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      `captureEdgeError: ignoring options that cannot be read: \`${key}\``,
    );
  });

  it('a carrier VALUE that is itself hostile (a revoked Proxy) is contained and told', () => {
    const onError = vi.fn();
    expect(() => captureEdgeError(new Error('app'), { carrier: revoked(), onError })).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('runInEdgeContext / withBugseeFetch: a hostile argument', () => {
  it.each(
    HOSTILE,
  )('runInEdgeContext(%s options): fn still runs in a context; its error is reported + rethrown; flushed', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    const { client, store, logException, flush } = fakeClient();
    const boom = new Error('handler');
    let inContext = false;
    await expect(
      runInEdgeContext(client, make() as never, () => {
        inContext = store.getCurrent() !== undefined;
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(inContext).toBe(true);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(boom);
    await settle();
    expect(flush).toHaveBeenCalledWith(DEFERRED_FLUSH_TIMEOUT_MS);
    expect(unhandled).toEqual([]);
  });

  it('runInEdgeContext with a throwing getter: told ONCE, the readable options apply', async () => {
    const { client, flush } = fakeClient();
    const onError = vi.fn();
    const waitUntil = vi.fn();
    await expect(
      runInEdgeContext(
        client,
        withThrowingKey({ onError, ctx: { waitUntil }, flushTimeoutMs: 1234 }, 'attributes'),
        () => 'ok',
      ),
    ).resolves.toBe('ok');
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith(1234);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'runInEdgeContext: ignoring options that cannot be read: `attributes`',
    );
  });

  it.each(
    HOSTILE,
  )('withBugseeFetch with a hostile REQUEST (%s): no sync throw, the handler runs', async (_n, make) => {
    const { client } = fakeClient();
    const handler = vi.fn(async () => new Response('ok'));
    const wrapped = withBugseeFetch(client, handler);
    let pending: Promise<Response> | undefined;
    expect(() => {
      pending = wrapped(make() as never);
    }).not.toThrow();
    await expect(pending).resolves.toBeInstanceOf(Response);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(HOSTILE)('requestAttributes(%s): no throw, no attributes', (_n, make) => {
    let attributes: unknown;
    expect(() => {
      attributes = requestAttributes(make() as never);
    }).not.toThrow();
    expect(attributes).toEqual({});
  });

  it('requestAttributes reads each field once and keeps the readable one', () => {
    const reads = new Map<string | symbol, number>();
    const request = new Proxy(
      { method: 'GET', url: 'https://x.test/a/b?token=secret' },
      {
        get(target, key, receiver) {
          reads.set(key, (reads.get(key) ?? 0) + 1);
          return Reflect.get(target, key, receiver);
        },
      },
    );
    expect(requestAttributes(request as never)).toEqual({
      'http.method': 'GET',
      'http.url': '/a/b',
    });
    expect(reads.get('method')).toBe(1);
    expect(reads.get('url')).toBe(1);
    expect(
      requestAttributes(withThrowingKey({ url: 'https://x.test/p' }, 'method') as never),
    ).toEqual({ 'http.url': '/p' });
  });

  it.each(HOSTILE)('resolveWaitUntil(%s): no throw, a no-op', (_n, make) => {
    let waitUntil: ((p: Promise<unknown>) => void) | undefined;
    expect(() => {
      waitUntil = resolveWaitUntil(make() as never);
    }).not.toThrow();
    expect(() => waitUntil?.(Promise.resolve())).not.toThrow();
  });
});

describe('createEdgeRequestContextStore: a hostile options argument', () => {
  it.each(HOSTILE)('%s: no throw, a working store', (_n, make) => {
    let store: ReturnType<typeof createEdgeRequestContextStore> | undefined;
    expect(() => {
      store = createEdgeRequestContextStore(make() as never);
    }).not.toThrow();
    const seen = store?.run({ contextId: 'c1' }, () => store?.getCurrent()?.contextId);
    expect(seen).toBe('c1');
  });
});
