import type { Bugsee } from '@bugsee/browser';
import { setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getPerformanceApi,
  hasClientOrPendingLaunch,
  reportError,
  resolveClient,
  runWithClient,
  setRouteName,
  setViewName,
} from './adapter';
import { recordRenderSpan } from './render-span';

// Review round 19, item 6: every public entry of the shared adapter plumbing runs inside a host seam (a framework error handler, a
// router subscription, a render hook), so a hostile ARGUMENT must not throw into the host either: `reportError(err, null)` used to
// throw synchronously, and so did an options object that is a revoked Proxy or has a throwing getter. A bad options argument is
// ignored (the call goes on with its defaults), its unreadable keys are told to its own `onError` once, and the report is still sent.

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

/** The hostile-argument table: every value a caller can hand where an options object is expected. */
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

/** An options object whose `onError` is readable while `key`'s getter throws. */
const withThrowingKey = (key: string, onError: (error: unknown) => void): object =>
  Object.defineProperty({ onError }, key, {
    enumerable: true,
    get() {
      throw new Error(`hostile ${key}`);
    },
  });

function launchedClient() {
  const logException = vi.fn((_error: unknown, _options?: unknown) =>
    Promise.resolve({ ok: true }),
  );
  const setRoute = vi.fn();
  const setView = vi.fn();
  const perfSetRouteName = vi.fn();
  const recordChildSpan = vi.fn();
  const perf = { setRouteName: perfSetRouteName, getActiveSpan: () => ({ recordChildSpan }) };
  const client = {
    logException,
    setRoute,
    setView,
    ext: (name: string) => {
      if (name === 'performance') return perf;
      throw new Error('not registered');
    },
  } as unknown as Bugsee;
  setCarrierClient(client);
  return { client, logException, setRoute, setView, perf, perfSetRouteName, recordChildSpan };
}

const host = globalThis as unknown as {
  process: {
    on(e: string, l: (reason: unknown) => void): void;
    off(e: string, l: (reason: unknown) => void): void;
  };
};
let unhandled: ReturnType<typeof vi.fn<(reason: unknown) => void>>;

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

afterEach(async () => {
  await settle();
  if (unhandled !== undefined) host.process.off('unhandledRejection', unhandled);
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const watchRejections = () => {
  unhandled = vi.fn<(reason: unknown) => void>();
  host.process.on('unhandledRejection', unhandled);
};

describe('reportError: a hostile options argument', () => {
  it.each(
    HOSTILE,
  )('%s: no throw, no unhandled rejection, the report is still sent', async (_n, make) => {
    watchRejections();
    const { logException } = launchedClient();
    const error = new Error('customer error');
    expect(() => reportError(error, make() as never)).not.toThrow();
    await settle();
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(error);
    expect(logException.mock.calls[0]?.[1]).toMatchObject({ mechanism: 'uncaught' });
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each([
    'callSiteStack',
    'callSiteBoundary',
    'mechanism',
    'labels',
    'extraDescription',
    'displayContext',
    'getClient',
  ])('a throwing `%s` getter: that option is ignored, onError is told ONCE naming it, the report is sent', (key) => {
    const { logException } = launchedClient();
    const onError = vi.fn();
    const error = new Error('customer error');
    expect(() => reportError(error, withThrowingKey(key, onError) as never)).not.toThrow();
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(error);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      `reportError: ignoring options that cannot be read: \`${key}\``,
    );
  });

  it('the readable options still apply next to an unreadable one', () => {
    const { logException } = launchedClient();
    const onError = vi.fn();
    const options = Object.assign(withThrowingKey('callSiteStack', onError), {
      mechanism: 'vue',
      labels: ['a'],
      extraDescription: 'more',
    });
    reportError(new Error('e'), options as never);
    expect(logException.mock.calls[0]?.[1]).toMatchObject({
      mechanism: 'vue',
      labels: ['a'],
      extraDescription: 'more',
    });
  });

  it('each option is read ONCE', () => {
    launchedClient();
    const reads = new Map<string | symbol, number>();
    const options = new Proxy(
      { mechanism: 'vue', labels: ['a'] },
      {
        get(target, key, receiver) {
          reads.set(key, (reads.get(key) ?? 0) + 1);
          return Reflect.get(target, key, receiver);
        },
      },
    );
    reportError(new Error('e'), options as never);
    for (const [key, count] of reads) expect([key, count]).toEqual([key, 1]);
    expect(reads.get('mechanism')).toBe(1);
  });
});

describe('setRouteName / setViewName: a hostile options argument', () => {
  it.each(HOSTILE)('setRouteName, %s: no throw, both feeds still run', async (_n, make) => {
    watchRejections();
    const { setRoute, perfSetRouteName } = launchedClient();
    expect(() => setRouteName('/users/:id', make() as never)).not.toThrow();
    expect(setRoute).toHaveBeenCalledWith('/users/:id');
    expect(perfSetRouteName).toHaveBeenCalledWith('/users/:id');
    await settle();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each(HOSTILE)('setViewName, %s: no throw, the view is still written', async (_n, make) => {
    watchRejections();
    const { setView } = launchedClient();
    expect(() => setViewName('UserProfile', 'react', make() as never)).not.toThrow();
    expect(setView).toHaveBeenCalledWith({ name: 'UserProfile', type: 'react' });
    await settle();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('a throwing getter is told once (setRouteName and setViewName)', () => {
    const { setRoute, setView } = launchedClient();
    const onError = vi.fn();
    setRouteName('/a', withThrowingKey('getClient', onError) as never);
    expect(setRoute).toHaveBeenCalledWith('/a');
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'setRouteName: ignoring options that cannot be read: `getClient`',
    );
    const onViewError = vi.fn();
    setViewName('UserProfile', 'vue', withThrowingKey('getClient', onViewError) as never);
    expect(setView).toHaveBeenCalledWith({ name: 'UserProfile', type: 'vue' });
    expect(onViewError).toHaveBeenCalledTimes(1);
    expect((onViewError.mock.calls[0]?.[0] as Error).message).toBe(
      'setViewName: ignoring options that cannot be read: `getClient`',
    );
  });
});

describe('recordRenderSpan: a hostile options argument', () => {
  const span = { name: 'List', startTimestampMs: 10, endTimestampMs: 25 };

  it.each(HOSTILE)('%s: no throw, the span is still recorded', (_n, make) => {
    const { recordChildSpan } = launchedClient();
    expect(() => recordRenderSpan(span, make() as never)).not.toThrow();
    expect(recordChildSpan).toHaveBeenCalledTimes(1);
    expect(recordChildSpan.mock.calls[0]?.[1]).toMatchObject({ description: 'List' });
  });

  it('a throwing getter is told once, and the span is still recorded', () => {
    const { recordChildSpan } = launchedClient();
    const onError = vi.fn();
    recordRenderSpan(span, withThrowingKey('getClient', onError) as never);
    expect(recordChildSpan).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'recordRenderSpan: ignoring options that cannot be read: `getClient`',
    );
  });

  it('a resolver option that throws is told to onError (not swallowed), never rethrown', () => {
    const { recordChildSpan } = launchedClient();
    const onError = vi.fn();
    const boom = new Error('resolver');
    expect(() =>
      recordRenderSpan(span, {
        getClient: () => {
          throw boom;
        },
        onError,
      }),
    ).not.toThrow();
    expect(recordChildSpan).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it.each(HOSTILE)('a hostile SPAN (%s): no throw', (_n, make) => {
    launchedClient();
    expect(() => recordRenderSpan(make() as never, { onError: vi.fn() })).not.toThrow();
  });
});

describe('runWithClient / hasClientOrPendingLaunch: a hostile options argument', () => {
  it.each(
    HOSTILE,
  )('runWithClient, %s: no throw, the task still runs with the client', (_n, make) => {
    const { client } = launchedClient();
    const task = vi.fn();
    expect(() => runWithClient(make() as never, task)).not.toThrow();
    expect(task).toHaveBeenCalledWith(client);
  });

  it('runWithClient with a throwing getter: told once, the task still runs', () => {
    const { client } = launchedClient();
    const onError = vi.fn();
    const task = vi.fn();
    runWithClient(withThrowingKey('getClient', onError) as never, task);
    expect(task).toHaveBeenCalledWith(client);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'runWithClient: ignoring options that cannot be read: `getClient`',
    );
  });

  it.each(
    HOSTILE,
  )('runWithClient with a hostile TASK (%s): no throw, told to onError once', (_n, make) => {
    launchedClient();
    const onError = vi.fn();
    expect(() => runWithClient({ onError }, make() as never)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('runWithClient: a throwing task is told to onError once, never rethrown', () => {
    launchedClient();
    const onError = vi.fn();
    const boom = new Error('task');
    expect(() =>
      runWithClient({ onError }, () => {
        throw boom;
      }),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('runWithClient: a throwing resolver is told to onError once, the task is dropped (onDropped told), never rethrown', () => {
    const onError = vi.fn();
    const onDropped = vi.fn();
    const task = vi.fn();
    const boom = new Error('resolver');
    expect(() =>
      runWithClient(
        {
          getClient: () => {
            throw boom;
          },
          onError,
        },
        task,
        undefined,
        onDropped,
      ),
    ).not.toThrow();
    expect(task).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(onDropped).toHaveBeenCalledTimes(1);
  });

  it.each(
    HOSTILE,
  )('hasClientOrPendingLaunch, %s: no throw, answers for the carrier', (_n, make) => {
    launchedClient();
    expect(hasClientOrPendingLaunch(make() as never)).toBe(true);
  });

  it('hasClientOrPendingLaunch with no client: false for a hostile argument too', () => {
    expect(hasClientOrPendingLaunch(revoked() as never)).toBe(false);
  });

  it('hasClientOrPendingLaunch: a throwing resolver answers false, never throws', () => {
    launchedClient();
    expect(
      hasClientOrPendingLaunch({
        getClient: () => {
          throw new Error('resolver');
        },
      }),
    ).toBe(false);
  });

  it('hasClientOrPendingLaunch with a throwing getter: told once, answers for the carrier', () => {
    launchedClient();
    const onError = vi.fn();
    expect(hasClientOrPendingLaunch(withThrowingKey('getClient', onError) as never)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'hasClientOrPendingLaunch: ignoring options that cannot be read: `getClient`',
    );
  });
});

describe('resolveClient / getPerformanceApi: a hostile resolver argument', () => {
  const HOSTILE_RESOLVERS: ReadonlyArray<readonly [string, () => unknown]> = [
    ...HOSTILE,
    [
      'a revoked function Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable(() => undefined, {});
        revoke();
        return proxy;
      },
    ],
  ];

  it.each(HOSTILE_RESOLVERS)('resolveClient(%s): no throw', (name, make) => {
    const { client } = launchedClient();
    let resolved: unknown;
    expect(() => {
      resolved = resolveClient(make() as never);
    }).not.toThrow();
    // A value that is not a function is ignored (the carrier answers); a function that cannot be called resolves nothing.
    expect(resolved).toBe(name === 'a revoked function Proxy' ? undefined : client);
  });

  it.each(HOSTILE_RESOLVERS)('getPerformanceApi(%s): no throw', (name, make) => {
    const { perf } = launchedClient();
    let resolved: unknown;
    expect(() => {
      resolved = getPerformanceApi(make() as never);
    }).not.toThrow();
    expect(resolved).toBe(name === 'a revoked function Proxy' ? undefined : perf);
  });

  it('a resolver that throws resolves nothing, never throws', () => {
    launchedClient();
    const throwing = () => {
      throw new Error('resolver');
    };
    expect(resolveClient(throwing)).toBeUndefined();
    expect(getPerformanceApi(throwing)).toBeUndefined();
  });
});
