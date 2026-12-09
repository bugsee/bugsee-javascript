import { describe, expect, it, vi } from 'vitest';
import { installBugseeErrorHandler, reportVueError } from './error';
import { createBugseeVueRenderMixin } from './render-mixin';
import { instrumentVueRouter } from './router';

// Round 20 audit (item 14): the error seam read its OPTIONS argument raw — `reportVueError` read `options.instance` first, and the
// installed handler read `options.onError` on EVERY error — so `null` or a revoked Proxy threw into Vue's error pipeline and skipped the
// app's own handler. Read ONCE, guarded now (`readCallerOptions`): a hostile argument is ignored, and what of it cannot be read is told
// once, naming the entry, to the onError that can be read.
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

describe('a hostile options argument (round 20)', () => {
  it.each(HOSTILE)('reportVueError with %s: never throws', (_n, make) => {
    expect(() => reportVueError(new Error('x'), make() as never)).not.toThrow();
  });

  it('reportVueError with a throwing getter: ignored, told ONCE naming it', () => {
    const onError = vi.fn();
    reportVueError(new Error('x'), throwingGetter(onError));
    expect(messages(onError)).toEqual([
      'reportVueError: ignoring options that cannot be read: `extra`',
    ]);
  });

  it.each(
    HOSTILE,
  )('installBugseeErrorHandler with %s: the handler never throws, the app keeps its own', (_n, make) => {
    const previous = vi.fn();
    const app = { config: { errorHandler: previous as unknown } };
    expect(() => installBugseeErrorHandler(app as never, make() as never)).not.toThrow();
    const err = new Error('x');
    expect(() =>
      (app.config.errorHandler as (e: unknown, i: unknown, n: string) => void)(
        err,
        undefined,
        'setup',
      ),
    ).not.toThrow();
    expect(previous).toHaveBeenCalledWith(err, undefined, 'setup');
  });

  it('installBugseeErrorHandler with a throwing getter: told ONCE at install, never again per error', () => {
    const onError = vi.fn();
    const previous = vi.fn();
    const app = { config: { errorHandler: previous as unknown } };
    installBugseeErrorHandler(app as never, throwingGetter(onError));
    const handler = app.config.errorHandler as (e: unknown, i: unknown, n: string) => void;
    handler(new Error('a'), undefined, 'setup');
    handler(new Error('b'), undefined, 'setup');
    expect(previous).toHaveBeenCalledTimes(2);
    expect(messages(onError)).toEqual([
      'installBugseeErrorHandler: ignoring options that cannot be read: `extra`',
    ]);
  });

  const router = () => ({ afterEach: vi.fn(), currentRoute: { value: { matched: [] } } });
  it.each(HOSTILE)('instrumentVueRouter with %s: never throws, still subscribes', (_n, make) => {
    const r = router();
    expect(() => instrumentVueRouter(r as never, make() as never)).not.toThrow();
    expect(r.afterEach).toHaveBeenCalledTimes(1);
  });

  it('instrumentVueRouter with a throwing getter: ignored, told ONCE naming it', () => {
    const onError = vi.fn();
    instrumentVueRouter(router() as never, throwingGetter(onError));
    expect(messages(onError)).toEqual([
      'instrumentVueRouter: ignoring options that cannot be read: `extra`',
    ]);
  });
});

// Round 23 (item 3): `createBugseeVueRenderMixin` read its options raw (`options.now`, `options.minDurationMs` at setup, `options.getClient`
// on EVERY render), so a revoked Proxy or a throwing getter threw out of `app.mixin(…)`. Read once, guarded, at creation now.
describe('createBugseeVueRenderMixin with a hostile options argument (round 23)', () => {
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
  const component = () => ({ $options: { name: 'UserCard' } });

  it.each([
    ...HOSTILE,
    ['a Proxy whose every trap throws', allTrapsThrow] as const,
  ])('with %s: never throws, at setup or through a render', (_n, make) => {
    let mixin: ReturnType<typeof createBugseeVueRenderMixin> | undefined;
    expect(() => {
      mixin = createBugseeVueRenderMixin(make() as never);
    }).not.toThrow();
    const i = component();
    expect(() => {
      mixin?.beforeMount.call(i);
      mixin?.mounted.call(i);
    }).not.toThrow();
  });

  it('a throwing getter loses only its own key: the clock, threshold and client it CAN read still record', () => {
    const { client, recordChildSpan } = activeClient();
    const ticks = [100, 130, 200, 201];
    const options = Object.defineProperty(
      { getClient: () => client, now: () => ticks.shift() as number, minDurationMs: 5 },
      'extra',
      {
        enumerable: true,
        get() {
          throw new Error('hostile extra');
        },
      },
    );
    const mixin = createBugseeVueRenderMixin(options as never);
    const i = component();
    mixin.beforeMount.call(i);
    mixin.mounted.call(i); // 30 ms: recorded
    mixin.beforeUpdate.call(i);
    mixin.updated.call(i); // 1 ms: below the 5 ms threshold
    expect(recordChildSpan).toHaveBeenCalledTimes(1);
    expect(recordChildSpan.mock.calls[0]?.[1]).toMatchObject({
      startTimestampMs: 100,
      endTimestampMs: 130,
      description: 'UserCard',
    });
  });

  it('reads getClient ONCE, at creation (not again per render)', () => {
    let reads = 0;
    const { client, recordChildSpan } = activeClient();
    const options = {
      now: () => 1,
      get getClient() {
        reads++;
        return () => client;
      },
    };
    const mixin = createBugseeVueRenderMixin(options);
    const i = component();
    mixin.beforeMount.call(i);
    mixin.mounted.call(i);
    mixin.beforeUpdate.call(i);
    mixin.updated.call(i);
    expect(reads).toBe(1);
    expect(recordChildSpan).toHaveBeenCalledTimes(2);
  });

  it('hands its own onError on to the recorder: a throwing getClient is told, never thrown out of a render', () => {
    const onError = vi.fn();
    const boom = new Error('getClient boom');
    const mixin = createBugseeVueRenderMixin({
      now: () => 1,
      getClient: () => {
        throw boom;
      },
      onError,
    });
    const i = component();
    mixin.beforeMount.call(i);
    expect(() => mixin.mounted.call(i)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
