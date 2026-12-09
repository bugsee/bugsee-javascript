import { describe, expect, it, vi } from 'vitest';
import { createAngularErrorHandler, reportAngularError } from './error';
import { createBugseeRenderTracker } from './render-tracker';
import { setRouteNameFromRouter } from './router';

// Round 20 audit (item 14): the error seam read its OPTIONS argument raw — `options.onError` as the guard's own sink, on EVERY error in
// the built handler — so `null` or a revoked Proxy threw into Angular's error pipeline and skipped the chained delegate. Read ONCE,
// guarded now (`readCallerOptions`): a hostile argument is ignored, and what of it cannot be read is told once, naming the entry, to
// the onError that can be read.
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
const throwingGetter = (readable: Record<string, unknown>): never =>
  Object.defineProperty({ getClient: () => undefined, ...readable }, 'extra', {
    enumerable: true,
    get() {
      throw new Error('hostile extra');
    },
  }) as never;
const messages = (onError: { mock: { calls: unknown[][] } }): string[] =>
  onError.mock.calls.map(([e]) => String((e as Error).message));

describe('a hostile options argument (round 20)', () => {
  it.each(HOSTILE)('reportAngularError with %s: never throws', (_n, make) => {
    expect(() => reportAngularError(new Error('x'), make() as never)).not.toThrow();
  });

  it('reportAngularError with a throwing getter: ignored, told ONCE naming it', () => {
    const onError = vi.fn();
    reportAngularError(new Error('x'), throwingGetter({ onError }));
    expect(messages(onError)).toEqual([
      'reportAngularError: ignoring options that cannot be read: `extra`',
    ]);
  });

  it.each(HOSTILE)('createAngularErrorHandler with %s: handleError never throws', (_n, make) => {
    let handler: ReturnType<typeof createAngularErrorHandler> | undefined;
    expect(() => {
      handler = createAngularErrorHandler(make() as never);
    }).not.toThrow();
    expect(() => handler?.handleError(new Error('x'))).not.toThrow();
  });

  it('createAngularErrorHandler with a throwing getter: told ONCE at build; the delegate it CAN read runs every time', () => {
    const onError = vi.fn();
    const delegate = { handleError: vi.fn() };
    const handler = createAngularErrorHandler(throwingGetter({ onError, delegate }));
    handler.handleError(new Error('a'));
    handler.handleError(new Error('b'));
    expect(delegate.handleError).toHaveBeenCalledTimes(2);
    expect(messages(onError)).toEqual([
      'createAngularErrorHandler: ignoring options that cannot be read: `extra`',
    ]);
  });

  const router = () => ({ routerState: { snapshot: { root: { firstChild: null } } } });
  it.each(HOSTILE)('setRouteNameFromRouter with %s: never throws', (_n, make) => {
    expect(() => setRouteNameFromRouter(router() as never, make() as never)).not.toThrow();
  });

  it('setRouteNameFromRouter with a throwing getter: ignored, told ONCE naming it', () => {
    const onError = vi.fn();
    setRouteNameFromRouter(router() as never, throwingGetter({ onError }));
    expect(messages(onError)).toEqual([
      'setRouteNameFromRouter: ignoring options that cannot be read: `extra`',
    ]);
  });
});

// Round 23 (item 3): `createBugseeRenderTracker` read its options raw (`options.now` at creation, `options.getClient` at `end()`), so a
// revoked Proxy or a throwing getter threw out of the component's field initialiser. Read once, guarded, at creation now.
describe('createBugseeRenderTracker with a hostile options argument (round 23)', () => {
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
  const activeClient = () => {
    const recordChildSpan = vi.fn();
    const client = {
      ext: (name: string) =>
        name === 'performance' ? { getActiveSpan: () => ({ recordChildSpan }) } : undefined,
    };
    return { client: client as never, recordChildSpan };
  };

  it.each([
    ...HOSTILE,
    ['a Proxy whose every trap throws', allTrapsThrow] as const,
  ])('with %s: never throws, at creation, start() or end()', (_n, make) => {
    let tracker: ReturnType<typeof createBugseeRenderTracker> | undefined;
    expect(() => {
      tracker = createBugseeRenderTracker('Profile', make() as never);
    }).not.toThrow();
    expect(() => {
      tracker?.start();
      tracker?.end();
    }).not.toThrow();
  });

  it('a throwing getter loses only its own key: the clock and client it CAN read still record', () => {
    const { client, recordChildSpan } = activeClient();
    const ticks = [100, 130];
    const options = Object.defineProperty(
      { getClient: () => client, now: () => ticks.shift() as number },
      'extra',
      {
        enumerable: true,
        get() {
          throw new Error('hostile extra');
        },
      },
    );
    const tracker = createBugseeRenderTracker('Profile', options as never);
    tracker.start();
    tracker.end();
    expect(recordChildSpan).toHaveBeenCalledTimes(1);
    expect(recordChildSpan.mock.calls[0]?.[1]).toMatchObject({
      startTimestampMs: 100,
      endTimestampMs: 130,
      description: 'Profile',
    });
  });

  it('reads getClient ONCE, at creation (not again per end())', () => {
    let reads = 0;
    const { client, recordChildSpan } = activeClient();
    const options = {
      now: () => 1,
      get getClient() {
        reads++;
        return () => client;
      },
    };
    const tracker = createBugseeRenderTracker('Profile', options);
    tracker.start();
    tracker.end();
    tracker.start();
    tracker.end();
    expect(reads).toBe(1);
    expect(recordChildSpan).toHaveBeenCalledTimes(2);
  });

  it('hands its own onError on to the recorder: a throwing getClient is told, never thrown out of end()', () => {
    const onError = vi.fn();
    const boom = new Error('getClient boom');
    const tracker = createBugseeRenderTracker('Profile', {
      now: () => 1,
      getClient: () => {
        throw boom;
      },
      onError,
    });
    tracker.start();
    expect(() => tracker.end()).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
