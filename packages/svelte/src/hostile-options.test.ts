import { describe, expect, it, vi } from 'vitest';
import { handleErrorWithBugsee, reportSvelteError } from './error';
import { startSvelteRenderSpan } from './render-span';

// Round 20 audit (item 14): the error seam read its OPTIONS argument raw — `options.routeId` first, and `options.onError` as the
// guards' own sink on EVERY error in the built hook — so `null` or a revoked Proxy threw out of SvelteKit's `handleError` and skipped
// the app's own handler (what SvelteKit renders from). Read ONCE, guarded now (`readCallerOptions`): a hostile argument is ignored, and
// what of it cannot be read is told once, naming the entry, to the onError that can be read.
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
const throwingGetter = (onError: () => void): never =>
  Object.defineProperty({ onError, getClient: () => undefined }, 'extra', {
    enumerable: true,
    get() {
      throw new Error('hostile extra');
    },
  }) as never;
const messages = (onError: { mock: { calls: unknown[][] } }): string[] =>
  onError.mock.calls.map(([e]) => String((e as Error).message));
const input = () =>
  ({ error: new Error('x'), event: { route: { id: '/a' } }, status: 500, message: 'x' }) as never;

describe('a hostile options argument (round 20)', () => {
  it.each(HOSTILE)('reportSvelteError with %s: never throws', (_n, make) => {
    expect(() => reportSvelteError(new Error('x'), make() as never)).not.toThrow();
  });

  it('reportSvelteError with a throwing getter: ignored, told ONCE naming it', () => {
    const onError = vi.fn();
    reportSvelteError(new Error('x'), throwingGetter(onError));
    expect(messages(onError)).toEqual([
      'reportSvelteError: ignoring options that cannot be read: `extra`',
    ]);
  });

  it.each(
    HOSTILE,
  )('handleErrorWithBugsee with %s: the hook never throws, the app handler still answers', (_n, make) => {
    const appHandler = vi.fn(() => ({ message: 'app' }));
    let hook: ReturnType<typeof handleErrorWithBugsee> | undefined;
    expect(() => {
      hook = handleErrorWithBugsee(appHandler, make() as never);
    }).not.toThrow();
    expect(hook?.(input())).toEqual({ message: 'app' });
    expect(appHandler).toHaveBeenCalledTimes(1);
  });

  it('handleErrorWithBugsee with a throwing getter: told ONCE at build, never again per error', () => {
    const onError = vi.fn();
    const hook = handleErrorWithBugsee(undefined, throwingGetter(onError));
    hook(input());
    hook(input());
    expect(messages(onError)).toEqual([
      'handleErrorWithBugsee: ignoring options that cannot be read: `extra`',
    ]);
  });
});

// Round 23 (item 3): `startSvelteRenderSpan` (injected into EVERY component's init by the preprocessor) read its options raw, so a
// revoked Proxy or a throwing getter threw out of the component's script. Read once, guarded now.
describe('startSvelteRenderSpan with a hostile options argument (round 23)', () => {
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
  ])('with %s: never throws, at init or at mount', (_n, make) => {
    let mounted: (() => void) | undefined;
    expect(() => {
      mounted = startSvelteRenderSpan('Card', make() as never);
    }).not.toThrow();
    expect(() => mounted?.()).not.toThrow();
  });

  it('a throwing getter loses only its own key: the clock and client it CAN read still record the span', () => {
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
    startSvelteRenderSpan('Card', options as never)();
    expect(recordChildSpan).toHaveBeenCalledTimes(1);
    expect(recordChildSpan.mock.calls[0]?.[1]).toMatchObject({
      startTimestampMs: 100,
      endTimestampMs: 130,
      description: 'Card',
    });
  });

  it('reads its options ONCE, at init', () => {
    let reads = 0;
    const options = {
      get now() {
        reads++;
        return () => 1;
      },
    };
    startSvelteRenderSpan('Card', options)();
    expect(reads).toBe(1);
  });

  it('hands its own onError on to the recorder: a throwing getClient is told, never thrown at mount', () => {
    const onError = vi.fn();
    const boom = new Error('getClient boom');
    const mounted = startSvelteRenderSpan('Card', {
      now: () => 1,
      getClient: () => {
        throw boom;
      },
      onError,
    });
    expect(() => mounted()).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
