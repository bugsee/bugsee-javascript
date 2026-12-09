import { describe, expect, it, vi } from 'vitest';
import { createOnRouterTransitionStart, reportNextError } from './client';
import { createOnRequestError } from './on-request-error';
import { registerServer } from './server';

// Round 20 audit (item 14): `registerServer` DESTRUCTURED its options raw and `createOnRequestError` read `options.getClient` raw, so
// `null` or a revoked Proxy threw out of `register()` (the app's startup) or out of building Next's error hook. Read ONCE, guarded now
// (`readCallerOptions`): a hostile argument is ignored, and what of it cannot be read is told once, naming the entry, to the onError.
const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['a revoked Proxy', revoked],
  [
    'an own `__proto__` that is a revoked Proxy',
    () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
  ],
  ['a Symbol', () => Symbol('options')],
];
const throwingGetter = (name: string, readable: Record<string, unknown>): never =>
  Object.defineProperty({ ...readable }, name, {
    enumerable: true,
    get() {
      throw new Error(`hostile ${name}`);
    },
  }) as never;
const messages = (onError: { mock: { calls: unknown[][] } }): string[] =>
  onError.mock.calls.map(([e]) => String((e as Error).message));

describe('a hostile options argument (round 20)', () => {
  it.each(
    HOSTILE,
  )('registerServer with %s: never throws, returns the disabled client', async (_n, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let client: ReturnType<typeof registerServer> | undefined;
      expect(() => {
        client = registerServer('', make() as never);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(false);
      await client?.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('registerServer with a throwing getter: ignored, told ONCE naming it, then the missing token', async () => {
    const onError = vi.fn();
    const client = registerServer('', throwingGetter('onSpanProcessor', { onError, carrier: {} }));
    expect(messages(onError)).toEqual([
      'registerServer: ignoring options that cannot be read: `onSpanProcessor`',
      expect.stringMatching(/app token is missing/),
    ]);
    await client.stop();
  });

  it.each(
    HOSTILE,
  )('createOnRequestError with %s: builds the hook, which never throws', (_n, make) => {
    let hook: ReturnType<typeof createOnRequestError> | undefined;
    expect(() => {
      hook = createOnRequestError(make() as never);
    }).not.toThrow();
    expect(() =>
      hook?.(
        new Error('boom'),
        { path: '/x', method: 'GET', headers: {} },
        { routerKind: 'App Router', routePath: '/x', routeType: 'route' },
      ),
    ).not.toThrow();
  });

  it('createOnRequestError with a throwing getter reports through the resolver it CAN read', () => {
    const logException = vi.fn();
    const hook = createOnRequestError(
      throwingGetter('extra', { getClient: () => ({ logException }) as never }),
    );
    hook(
      new Error('boom'),
      { path: '/x', method: 'GET', headers: {} },
      { routerKind: 'App Router', routePath: '/x', routeType: 'route' },
    );
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

/** A Proxy whose every trap throws: a read, a key listing and a descriptor read all throw. */
const allTrapsThrow = (): object =>
  new Proxy(
    {},
    {
      get() {
        throw new Error('getter boom');
      },
      ownKeys() {
        throw new Error('keys boom');
      },
      getOwnPropertyDescriptor() {
        throw new Error('desc boom');
      },
    },
  );
const CLIENT_HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ...HOSTILE,
  ['a Proxy whose every trap throws', allTrapsThrow],
];

// Round 23 (item 3): two app-facing CLIENT helpers read their options raw. `reportNextError` (documented "never rejects") rejected on a
// revoked Proxy or a throwing getter, and `createOnRouterTransitionStart` threw at `instrumentation-client` load. Both read once now.
describe('the client helpers with a hostile options argument (round 23)', () => {
  it.each(CLIENT_HOSTILE)('reportNextError with %s: never rejects', async (_n, make) => {
    await expect(reportNextError(new Error('x'), make() as never)).resolves.toBeUndefined();
  });

  it('reportNextError with a throwing getter: still reports through the resolver it CAN read, told ONCE naming it', async () => {
    const onError = vi.fn();
    const logException = vi.fn((_e: unknown) => Promise.resolve({ ok: true }));
    const err = new Error('boundary');
    await reportNextError(
      err,
      throwingGetter('extra', { onError, getClient: () => ({ logException }) as never }),
    );
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(messages(onError)).toEqual([
      'reportNextError: ignoring options that cannot be read: `extra`',
    ]);
  });

  it('reportNextError reads its options ONCE (a counting getter is read a single time)', async () => {
    let reads = 0;
    const logException = vi.fn((_e: unknown) => Promise.resolve({ ok: true }));
    const options = Object.defineProperty(
      { getClient: () => ({ logException }) as never },
      'callSiteBoundary',
      {
        enumerable: true,
        get() {
          reads++;
          return undefined;
        },
      },
    );
    await reportNextError(new Error('x'), options as never);
    expect(reads).toBe(1);
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it.each(
    CLIENT_HOSTILE,
  )('createOnRouterTransitionStart with %s: builds the hook, which never throws', (_n, make) => {
    let hook: ReturnType<typeof createOnRouterTransitionStart> | undefined;
    expect(() => {
      hook = createOnRouterTransitionStart(make() as never);
    }).not.toThrow();
    expect(typeof hook).toBe('function');
    expect(() => hook?.('/next', 'push')).not.toThrow();
  });

  it('createOnRouterTransitionStart with a throwing getter elsewhere still records through the getClient it CAN read', () => {
    const addBreadcrumb = vi.fn();
    const hook = createOnRouterTransitionStart(
      throwingGetter('extra', { getClient: () => ({ addBreadcrumb }) as never }),
    );
    hook('/next', 'push');
    expect(addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(addBreadcrumb.mock.calls[0]?.[0]).toMatchObject({ message: '/next' });
  });

  it('createOnRouterTransitionStart reads getClient ONCE, at build time', () => {
    let reads = 0;
    const addBreadcrumb = vi.fn();
    const options = {
      get getClient() {
        reads++;
        return () => ({ addBreadcrumb }) as never;
      },
    };
    const hook = createOnRouterTransitionStart(options);
    hook('/a', 'push');
    hook('/b', 'push');
    expect(reads).toBe(1);
    expect(addBreadcrumb).toHaveBeenCalledTimes(2);
  });
});
