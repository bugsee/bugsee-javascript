import { describe, expect, it, vi } from 'vitest';
import { createBugseeErrorHandlers } from './handlers';
import { recordReactRenderSpan } from './profiler';
import { reportReactError, reportRouteError } from './report';
import { instrumentReactRouter } from './router';

// Round 20 audit (item 14): the report entries read their OPTIONS argument raw (`options.onError` as the guard's own sink, a spread of
// the argument), so `null` or a revoked Proxy threw synchronously into React's error path: the one place whose purpose is to make an
// error survivable. Read ONCE, guarded now (`readCallerOptions`): a hostile argument is ignored, and what of it cannot be read is told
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
const ENTRIES = [
  ['reportReactError', reportReactError],
  ['reportRouteError', reportRouteError],
] as const;

describe('a hostile options argument (round 20)', () => {
  for (const [name, entry] of ENTRIES) {
    it.each(HOSTILE)(`${name} with %s: never throws into React's error path`, (_n, make) => {
      expect(() => entry(new Error('render failed'), make() as never)).not.toThrow();
    });

    it(`${name} with a throwing getter: ignored, told ONCE naming it`, () => {
      const onError = vi.fn();
      entry(new Error('render failed'), throwingGetter(onError));
      expect(messages(onError)).toEqual([
        `${name}: ignoring options that cannot be read: \`extra\``,
      ]);
    });
  }

  const router = () => ({ state: { matches: [] }, subscribe: vi.fn(() => () => {}) });
  it.each(
    HOSTILE,
  )('instrumentReactRouter with %s: never throws, still subscribes, returns a callable cleanup', (_n, make) => {
    const r = router();
    let cleanup: unknown;
    expect(() => {
      cleanup = instrumentReactRouter(r, make() as never);
    }).not.toThrow();
    expect(r.subscribe).toHaveBeenCalledTimes(1);
    expect(typeof cleanup).toBe('function');
  });

  it('instrumentReactRouter with a throwing getter: ignored, told ONCE naming it', () => {
    const onError = vi.fn();
    instrumentReactRouter(router(), throwingGetter(onError));
    expect(messages(onError)).toEqual([
      'instrumentReactRouter: ignoring options that cannot be read: `extra`',
    ]);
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
const MORE_HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ...HOSTILE,
  ['a Proxy whose every trap throws', allTrapsThrow],
];

// A fake client whose performance extension has an active span recording child spans.
const activeClient = () => {
  const recordChildSpan = vi.fn();
  const client = {
    ext: (name: string) =>
      name === 'performance' ? { getActiveSpan: () => ({ recordChildSpan }) } : undefined,
  };
  return { client: client as never, recordChildSpan };
};
const PROFILE = {
  id: 'Dashboard',
  phase: 'update',
  actualDuration: 12.5,
  baseDuration: 30,
  startTime: 100,
  commitTime: 118,
};

// Round 23 (item 3): `createBugseeErrorHandlers` spread its options OUTSIDE `reportReactError`'s guard, on every error, so a revoked Proxy
// threw into React's root error handler; `recordReactRenderSpan` read its options (and the profile) raw in React's commit path.
describe('the root handlers and the render span with a hostile argument (round 23)', () => {
  it.each(
    MORE_HOSTILE,
  )('createBugseeErrorHandlers with %s: both handlers never throw', (_n, make) => {
    let handlers: ReturnType<typeof createBugseeErrorHandlers> | undefined;
    expect(() => {
      handlers = createBugseeErrorHandlers(make() as never);
    }).not.toThrow();
    expect(() => handlers?.onCaughtError(new Error('x'), { componentStack: '' })).not.toThrow();
    expect(() => handlers?.onUncaughtError(new Error('x'), { componentStack: '' })).not.toThrow();
  });

  it('createBugseeErrorHandlers with a throwing getter: still reports through the resolver it CAN read, told ONCE at creation', async () => {
    const onError = vi.fn();
    const logException = vi.fn((_e: unknown) => Promise.resolve({ ok: true }));
    const handlers = createBugseeErrorHandlers(
      throwingGetterWith({ onError, getClient: () => ({ logException }) as never }),
    );
    const err = new Error('caught');
    handlers.onCaughtError(err, { componentStack: '' });
    handlers.onUncaughtError(new Error('uncaught'), { componentStack: '' });
    await Promise.resolve();
    expect(logException).toHaveBeenCalledTimes(2);
    expect(logException.mock.calls.map((call) => call[0])).toContain(err); // the caught one is filed a microtask after the uncaught one
    expect(messages(onError)).toEqual([
      'createBugseeErrorHandlers: ignoring options that cannot be read: `extra`',
    ]);
  });

  it('createBugseeErrorHandlers reads its options ONCE, at creation (not again per error)', async () => {
    let reads = 0;
    const logException = vi.fn((_e: unknown) => Promise.resolve({ ok: true }));
    const options = {
      get getClient() {
        reads++;
        return () => ({ logException }) as never;
      },
    };
    const handlers = createBugseeErrorHandlers(options);
    handlers.onCaughtError(new Error('a'), { componentStack: '' });
    handlers.onCaughtError(new Error('b'), { componentStack: '' });
    await Promise.resolve();
    expect(reads).toBe(1);
    expect(logException).toHaveBeenCalledTimes(2);
  });

  it.each(MORE_HOSTILE)('recordReactRenderSpan with %s options: never throws', (_n, make) => {
    expect(() => recordReactRenderSpan(PROFILE, make() as never)).not.toThrow();
  });

  it.each(
    MORE_HOSTILE,
  )('recordReactRenderSpan with %s as the PROFILE: never throws, records nothing', (_n, make) => {
    const { client, recordChildSpan } = activeClient();
    expect(() => recordReactRenderSpan(make() as never, { getClient: () => client })).not.toThrow();
    expect(recordChildSpan).not.toHaveBeenCalled();
  });

  it('recordReactRenderSpan with a throwing getter elsewhere still records through the options it CAN read', () => {
    const { client, recordChildSpan } = activeClient();
    recordReactRenderSpan(
      PROFILE,
      throwingGetterWith({ getClient: () => client, timeOrigin: 1000, source: 'fallback' }),
    );
    expect(recordChildSpan).toHaveBeenCalledTimes(1);
    expect(recordChildSpan.mock.calls[0]?.[1]).toMatchObject({
      startTimestampMs: 1100,
      endTimestampMs: 1118,
      description: 'Dashboard',
      attributes: { 'ui.render_source': 'fallback', 'ui.render_duration_ms': 12.5 },
    });
  });

  it('recordReactRenderSpan hands its own onError on to the recorder (a throwing getClient is told, not thrown)', () => {
    const onError = vi.fn();
    const boom = new Error('getClient boom');
    recordReactRenderSpan(PROFILE, {
      getClient: () => {
        throw boom;
      },
      onError,
    });
    expect(onError).toHaveBeenCalledWith(boom);
  });
});

function throwingGetterWith(readable: Record<string, unknown>): never {
  return Object.defineProperty({ ...readable }, 'extra', {
    enumerable: true,
    get() {
      throw new Error('hostile extra');
    },
  }) as never;
}
