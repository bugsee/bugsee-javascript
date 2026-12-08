import 'fake-indexeddb/auto';
import {
  BugseeStatus,
  getCarrierClient,
  type HttpResponse,
  type HttpTransport,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ExtendableEventLike, withBugseeEvent } from './event';
import { type Bugsee, type BugseeWorkerLaunchOptions, launch } from './launch';
import { relaunch } from './relaunch';

// Review round 19, item 6: a public call never throws into the host because of a hostile ARGUMENT. `launch(token, null)`, a revoked
// Proxy or a throwing getter threw out of `launch`, `relaunch` and `withBugseeEvent` synchronously. A bad options argument is now
// ignored (the call goes on with its defaults), what of it cannot be read is told to its own `onError` once, and the client still
// launches / the incident is still reported.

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
  proc.off('unhandledRejection', listen);
  unhandled.length = 0;
});

describe('launch: a hostile options argument', () => {
  it.each(HOSTILE)('%s: no throw, the client launches with the defaults', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    let client: Bugsee | undefined;
    expect(() => {
      client = launch('tok', make() as never);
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
    const client = launch(
      'tok',
      withThrowingKey<BugseeWorkerLaunchOptions>(
        { carrier, onError, transport: okTransport(), detectCrashes: false },
        'endpoint',
      ),
    );
    live.push(client);
    expect(client.getStatus()).toBe(BugseeStatus.Launched);
    expect(getCarrierClient(carrier)).toBe(client); // the readable `carrier` applied
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'launch: ignoring options that cannot be read: `endpoint`',
    );
  });

  it('each option is read ONCE', () => {
    const reads = new Map<string | symbol, number>();
    const options = new Proxy(
      { carrier: {}, transport: okTransport(), detectCrashes: false, sdkVersion: '1.2.3' },
      {
        get(target, key, receiver) {
          reads.set(key, (reads.get(key) ?? 0) + 1);
          return Reflect.get(target, key, receiver);
        },
      },
    );
    live.push(launch('tok', options));
    expect(reads.get('sdkVersion')).toBe(1);
    expect(reads.get('carrier')).toBe(1);
  });
});

describe('relaunch: a hostile options argument', () => {
  it.each(HOSTILE)('%s: no throw, the relaunch comes up with the defaults', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    const carrier = {};
    const first = launch('tok', { carrier, transport: okTransport(), detectCrashes: false });
    live.push(first);
    let pending: Promise<Bugsee> | undefined;
    expect(() => {
      pending = relaunch(make() as never);
    }).not.toThrow();
    const second = await (pending as Promise<Bugsee>);
    live.push(second);
    expect(second).not.toBe(first);
    expect(second.getStatus()).toBe(BugseeStatus.Launched);
    expect(getCarrierClient(carrier)).toBe(second); // the kept carrier
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('a throwing getter: told ONCE, naming it; the readable options apply', async () => {
    const carrier = {};
    const first = launch('tok', { carrier, transport: okTransport(), detectCrashes: false });
    live.push(first);
    // a later launch on ANOTHER host is the one remembered: only the readable `carrier` points the relaunch back at the first
    const other = {};
    const elsewhere = launch('tok', {
      carrier: other,
      transport: okTransport(),
      detectCrashes: false,
    });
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
});

describe('withBugseeEvent: a hostile options argument', () => {
  const fakeClient = () => {
    const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
    const flush = vi.fn((_timeout?: number) => Promise.resolve(true));
    return { client: { logException, flush } as unknown as Bugsee, logException, flush };
  };
  const fakeEvent = () => {
    const waited: Promise<unknown>[] = [];
    const event: ExtendableEventLike = { waitUntil: (p) => void waited.push(p) };
    return { event, settle: () => Promise.all(waited) };
  };

  it.each(
    HOSTILE,
  )('%s: no throw; the handler error is still reported + rethrown, the flush bounded by the default', async (_n, make) => {
    proc.on('unhandledRejection', listen);
    const { client, logException, flush } = fakeClient();
    const { event, settle: settleEvent } = fakeEvent();
    const boom = new Error('sw boom');
    let wrapped: ((event: ExtendableEventLike) => void) | undefined;
    expect(() => {
      wrapped = withBugseeEvent(
        client,
        () => {
          throw boom;
        },
        make() as never,
      );
    }).not.toThrow();
    expect(() => wrapped?.(event)).toThrow(boom);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(boom);
    await settleEvent();
    expect(flush).toHaveBeenCalledWith(10_000);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('only its own options are read: a throwing unrelated key is never touched; the readable flushTimeoutMs applies', async () => {
    const { client, flush } = fakeClient();
    const { event, settle: settleEvent } = fakeEvent();
    const onError = vi.fn();
    withBugseeEvent(
      client,
      () => undefined,
      withThrowingKey({ onError, flushTimeoutMs: 1234 }, 'unrelated'),
    )(event);
    await settleEvent();
    expect(flush).toHaveBeenCalledWith(1234);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a throwing `flushTimeoutMs` getter: the default deadline, told once', async () => {
    const { client, flush } = fakeClient();
    const { event, settle: settleEvent } = fakeEvent();
    const onError = vi.fn();
    withBugseeEvent(client, () => undefined, withThrowingKey({ onError }, 'flushTimeoutMs'))(event);
    await settleEvent();
    expect(flush).toHaveBeenCalledWith(10_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'withBugseeEvent: ignoring options that cannot be read: `flushTimeoutMs`',
    );
  });
});
