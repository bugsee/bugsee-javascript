import type { Bugsee } from '@bugsee/browser';
import { BUGSEE_SDK_VERSION, setCarrierClient, setCarrierPendingLaunch } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectsWindowRejections,
  getPerformanceApi,
  hasClientOrPendingLaunch,
  isObtainableViewName,
  reportError,
  resolveClient,
  runWithClient,
  setRouteName,
  setViewName,
} from './adapter';

function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: {
        mechanism?: string;
        unhandled?: boolean;
        labels?: string[];
        callSiteStack?: string;
        extraDescription?: string;
        displayContext?: Error;
      },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  const setRouteNameSpy = vi.fn();
  const ext = vi.fn((name: string) => {
    if (name === 'performance') return { setRouteName: setRouteNameSpy };
    throw new Error(`extension ${name} not registered`);
  });
  return {
    client: { logException, ext } as unknown as Bugsee,
    logException,
    setRouteName: setRouteNameSpy,
  };
}

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

/**
 * Let the adapter's deferred delivery (`setTimeout(deliver, 0)`, armed in a microtask AFTER the caller's own await begins)
 * run. A fixed 10 ms sleep raced that timer on a loaded machine (#307). Timers of equal duration fire in creation order, so
 * a timer created AFTER the first one has fired is guaranteed to fire after `deliver`: two turns are enough, no clock involved.
 */
const turn = () => new Promise<void>((r) => setTimeout(r, 0));
const drainDeliveries = async () => {
  await turn();
  await turn();
};

describe('resolveClient', () => {
  it('returns the injected client', () => {
    const { client } = fakeClient();
    expect(resolveClient(() => client)).toBe(client);
  });

  it('falls back to the carrier client when no resolver is given', () => {
    const { client } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    expect(resolveClient()).toBe(client);
  });

  it('returns undefined when nothing is resolvable', () => {
    expect(resolveClient()).toBeUndefined();
    expect(resolveClient(() => undefined)).toBeUndefined();
  });
});

describe('reportError', () => {
  it('reports via logException with the default `uncaught` mechanism', () => {
    const { client, logException } = fakeClient();
    const err = new Error('boom');
    reportError(err, { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('uncaught');
  });

  it('threads a mechanism override and labels through', () => {
    const { client, logException } = fakeClient();
    reportError(new Error('x'), {
      getClient: () => client,
      mechanism: 'programmatic',
      labels: ['a', 'b'],
    });
    const opts = logException.mock.calls[0]?.[1];
    expect(opts?.mechanism).toBe('programmatic');
    expect(opts?.labels).toEqual(['a', 'b']);
  });

  it('is UNHANDLED by default: the internal `unhandled` flag is set (an error report with handled: false)', () => {
    const { client, logException } = fakeClient();
    reportError(new Error('x'), { getClient: () => client, mechanism: 'angular.error_handler' });
    const opts = logException.mock.calls[0]?.[1];
    expect(opts?.unhandled).toBe(true);
    expect(opts?.mechanism).toBe('angular.error_handler');
  });

  it('`handled: true` reports a handled error: no `unhandled` flag, the mechanism kept, `uncaught` (flood-controlled) when none was given', () => {
    const { client, logException } = fakeClient();
    reportError(new Error('x'), {
      getClient: () => client,
      handled: true,
      mechanism: 'react.error_boundary',
    });
    reportError(new Error('y'), { getClient: () => client, handled: true });
    const [first, second] = logException.mock.calls.map((call) => call[1]);
    expect(first?.mechanism).toBe('react.error_boundary');
    expect('unhandled' in (first ?? {})).toBe(false);
    expect(second?.mechanism).toBe('uncaught');
    expect('unhandled' in (second ?? {})).toBe(false);
  });

  it('`handled: false` is unhandled explicitly', () => {
    const { client, logException } = fakeClient();
    reportError(new Error('x'), { getClient: () => client, handled: false });
    expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
  });

  it('a rejection is never filed as an uncaught crash: the client decides its handled flag', () => {
    const { client, logException } = fakeClient();
    reportError(new Error('x'), { getClient: () => client, mechanism: 'unhandledrejection' });
    const opts = logException.mock.calls[0]?.[1];
    expect(opts?.mechanism).toBe('unhandledrejection');
    expect('unhandled' in (opts ?? {})).toBe(false);
  });

  it('omits the labels key entirely when no labels are given', () => {
    const { client, logException } = fakeClient();
    reportError(new Error('x'), { getClient: () => client });
    expect('labels' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
  });

  it('is a no-op when no client is resolvable', () => {
    // `not.toThrow()` alone cannot fail: `neverThrow` guarantees it whether or not the guard exists.
    // Deleting `if (client === undefined) return` calls `logException` on undefined, which throws INTO
    // neverThrow and reports an SDK-internal error for the ordinary "SDK not launched" case. `onError`
    // staying silent is what distinguishes a real no-op from a swallowed TypeError.
    const onError = vi.fn();
    expect(() =>
      reportError(new Error('x'), { getClient: () => undefined, onError }),
    ).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('getPerformanceApi', () => {
  it('returns the client`s performance extension', () => {
    const perfApi = { getActiveSpan: () => undefined };
    const client = {
      ext: (name: string) => {
        if (name === 'performance') return perfApi;
        throw new Error('nope');
      },
    } as unknown as Bugsee;
    expect(getPerformanceApi(() => client)).toBe(perfApi);
  });

  it('returns undefined when no client / the ext is not registered', () => {
    // NOTE, for anyone doing a teeth check here: `getPerformanceApi`'s own `client === undefined` guard is
    // a PROVEN EQUIVALENT MUTANT, like `setRouteName`'s — `tryGetPerf`'s internal `catch` absorbs the
    // undefined access and returns undefined either way. So there are FOUR no-client guards in this
    // package with TWO equivalent survivors, not three with one; a commit message of mine said otherwise,
    // and also named the wrong one of the pair. The two that DO have teeth are `reportError`'s and
    // `recordRenderSpan`'s, both pinned by `expect(onError).not.toHaveBeenCalled()`.
    expect(getPerformanceApi(() => undefined)).toBeUndefined();
    const noPerf = {
      ext: () => {
        throw new Error('not registered');
      },
    } as unknown as Bugsee;
    expect(getPerformanceApi(() => noPerf)).toBeUndefined();
  });
});

describe('setRouteName', () => {
  it('refines the active transaction via ext(performance).setRouteName', () => {
    const { client, setRouteName: spy } = fakeClient();
    setRouteName('/users/:id', { getClient: () => client });
    expect(spy).toHaveBeenCalledWith('/users/:id');
  });

  it('is a no-op when no client is resolvable', () => {
    // Same assertion as reportError's, for the same reason — though here the guard is provably EQUIVALENT
    // to no guard (`tryGetPerf`'s own catch absorbs the undefined access), so this pins the no-op contract
    // rather than the guard. Recorded so a future reader does not mistake it for a teeth check.
    const onError = vi.fn();
    expect(() => setRouteName('/x', { getClient: () => undefined, onError })).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('is a no-op when the performance extension is not registered (ext throws)', () => {
    // `not.toThrow()` alone cannot fail here either — `neverThrow` guarantees it. What has teeth is
    // `onError`: without `tryGetPerf(client)?.` the undefined perf API is called, which throws INTO
    // `neverThrow` and reports an SDK-internal error every time an app runs with `performanceMonitoring`
    // off. A real no-op reports nothing. (This assertion was missing; the `?.` mutant survived.)
    const client = {
      ext: () => {
        throw new Error('not registered');
      },
    } as unknown as Bugsee;
    const onError = vi.fn();
    expect(() => setRouteName('/x', { getClient: () => client, onError })).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('falls back to the carrier client when no getClient is injected', () => {
    const { client, setRouteName: spy } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    setRouteName('/dash');
    expect(spy).toHaveBeenCalledWith('/dash');
  });
});

describe('setRouteName: the route trace feed', () => {
  const withRoute = () => {
    const setRoute = vi.fn();
    const base = fakeClient();
    return {
      ...base,
      setRoute,
      client: { ...(base.client as object), setRoute } as unknown as Bugsee,
    };
  };

  it('feeds client.setRoute with the pattern, as well as the performance naming seam', () => {
    const { client, setRoute, setRouteName: perf } = withRoute();
    setRouteName('/users/:id', { getClient: () => client });
    expect(setRoute).toHaveBeenCalledExactlyOnceWith('/users/:id');
    expect(perf).toHaveBeenCalledWith('/users/:id');
  });

  it('feeds setRoute even without the performance extension (performanceMonitoring off)', () => {
    const setRoute = vi.fn();
    const onError = vi.fn();
    const client = {
      setRoute,
      ext: () => {
        throw new Error('not registered');
      },
    } as unknown as Bugsee;
    setRouteName('/a', { getClient: () => client, onError });
    expect(setRoute).toHaveBeenCalledWith('/a');
    expect(onError).not.toHaveBeenCalled();
  });

  it('a throwing setRoute is reported and does not stop the performance feed', () => {
    const { client: base, setRouteName: perf } = fakeClient();
    const boom = new Error('boom');
    const client = {
      ...(base as object),
      setRoute: () => {
        throw boom;
      },
    } as unknown as Bugsee;
    const onError = vi.fn();
    setRouteName('/a', { getClient: () => client, onError });
    expect(onError).toHaveBeenCalledExactlyOnceWith(boom);
    expect(perf).toHaveBeenCalledWith('/a');
  });

  it('a throwing performance feed does not stop setRoute', () => {
    const setRoute = vi.fn();
    const client = {
      setRoute,
      ext: () => ({
        setRouteName: () => {
          throw new Error('perf');
        },
      }),
    } as unknown as Bugsee;
    const onError = vi.fn();
    setRouteName('/a', { getClient: () => client, onError });
    expect(setRoute).toHaveBeenCalledWith('/a');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('an older client without setRoute is not an error', () => {
    const { client } = fakeClient(); // no setRoute
    const onError = vi.fn();
    setRouteName('/a', { getClient: () => client, onError });
    expect(onError).not.toHaveBeenCalled();
  });

  it('a setRoute that is not a function (a foreign client shape) is ignored, not reported', () => {
    const client = {
      setRoute: 'nope',
      ext: () => {
        throw new Error('x');
      },
    } as unknown as Bugsee;
    const onError = vi.fn();
    setRouteName('/a', { getClient: () => client, onError });
    expect(onError).not.toHaveBeenCalled();
  });

  it('does nothing without a client', () => {
    const onError = vi.fn();
    setRouteName('/a', { getClient: () => undefined, onError });
    expect(onError).not.toHaveBeenCalled();
  });

  it('calls setRoute as a method of the client (this is kept)', () => {
    let self: unknown;
    const client = {
      ext: () => {
        throw new Error('x');
      },
      setRoute(this: unknown) {
        self = this;
      },
    } as unknown as Bugsee;
    setRouteName('/a', { getClient: () => client });
    expect(self).toBe(client);
  });
});

describe('isObtainableViewName', () => {
  it.each([
    ['OrderDetail', true],
    ['Cart', true],
    ['abc', true],
    ['  abc  ', true],
    ['ab', false],
    ['a', false],
    ['', false],
    ['   ', false],
    [' a ', false],
    [undefined, false],
    [null, false],
    [5, false],
    [{}, false],
  ])('%j -> %s', (name, expected) => {
    expect(isObtainableViewName(name)).toBe(expected);
  });
});

describe('setViewName: the best-effort view trace feed', () => {
  it('feeds client.setView with {name, type} (the adapter id)', () => {
    const setView = vi.fn();
    const client = { setView } as unknown as Bugsee;
    setViewName('  OrderDetail ', 'react', { getClient: () => client });
    expect(setView).toHaveBeenCalledExactlyOnceWith({ name: 'OrderDetail', type: 'react' });
  });

  it('writes nothing for an unobtainable (empty, minified, non-string) name', () => {
    const setView = vi.fn();
    const client = { setView } as unknown as Bugsee;
    for (const bad of ['', 'e', 'ab', undefined, null, 7, {}]) {
      setViewName(bad, 'vue', { getClient: () => client });
    }
    expect(setView).not.toHaveBeenCalled();
  });

  it('a throwing setView is reported, never rethrown', () => {
    const boom = new Error('boom');
    const client = {
      setView: () => {
        throw boom;
      },
    } as unknown as Bugsee;
    const onError = vi.fn();
    expect(() => setViewName('Detail', 'vue', { getClient: () => client, onError })).not.toThrow();
    expect(onError).toHaveBeenCalledExactlyOnceWith(boom);
  });

  it('is silent without a client or with an older client that has no setView', () => {
    const onError = vi.fn();
    setViewName('Detail', 'vue', { getClient: () => undefined, onError });
    setViewName('Detail', 'vue', { getClient: () => ({}) as unknown as Bugsee, onError });
    expect(onError).not.toHaveBeenCalled();
  });

  it('calls setView as a method of the client, and falls back to the carrier client', () => {
    let self: unknown;
    const client = {
      setView(this: unknown) {
        self = this;
      },
    } as unknown as Bugsee;
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    setViewName('Detail', 'solid');
    expect(self).toBe(client);
  });
});

describe('setRouteName: one client resolution per call', () => {
  it('calls getClient once for both feeds', () => {
    const setRoute = vi.fn();
    const { client: base, setRouteName: perf } = fakeClient();
    const client = { ...(base as object), setRoute } as unknown as Bugsee;
    const getClient = vi.fn(() => client);
    setRouteName('/a', { getClient });
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(setRoute).toHaveBeenCalledWith('/a');
    expect(perf).toHaveBeenCalledWith('/a');
  });

  it('a throwing getClient is reported once, not once per feed', () => {
    const boom = new Error('boom');
    const onError = vi.fn();
    setRouteName('/a', {
      getClient: () => {
        throw boom;
      },
      onError,
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith(boom);
  });
});

describe('isObtainableViewName: wrapper names are not view names', () => {
  it.each([
    'wrap', // solid-js lazy()
    'AsyncComponentWrapper', // vue defineAsyncComponent
    'Navigate',
    'RequireAuth',
    'Outlet',
    'Suspense',
    'Fragment',
    'ProtectedRoute',
    'PrivateRoute',
    'AuthGuard',
    'RouteGuard',
    'Layout',
    'anonymous',
    'Anonymous',
    '  wrap ',
  ])('%s is rejected', (name) => {
    expect(isObtainableViewName(name)).toBe(false);
  });

  it('keeps a real name that merely contains one', () => {
    expect(isObtainableViewName('RequireAuthPage')).toBe(true);
    expect(isObtainableViewName('Wrapped')).toBe(true);
    expect(isObtainableViewName('NavigateButton')).toBe(true);
  });

  it('setViewName writes nothing for a wrapper name', () => {
    const setView = vi.fn();
    setViewName('wrap', 'solid', { getClient: () => ({ setView }) as unknown as Bugsee });
    expect(setView).not.toHaveBeenCalled();
  });
});

describe('reportError: the call site of a value that has no stack of its own', () => {
  it('captures the application call site for a non-Error, without the adapter frames', () => {
    const { client, logException } = fakeClient();
    function applicationCode(): void {
      reportError('payment declined', { getClient: () => client });
    }
    applicationCode();
    const stack = logException.mock.calls[0]?.[1]?.callSiteStack ?? '';
    expect(stack).toContain('applicationCode');
    expect(stack).not.toMatch(/at reportError /);
  });

  it('captures one for an Error too (round 17: a stripped one is located by it, never by this SDK function)', () => {
    const { client, logException } = fakeClient();
    function applicationCode(): void {
      reportError(new Error('x'), { getClient: () => client });
    }
    applicationCode();
    const stack = logException.mock.calls[0]?.[1]?.callSiteStack ?? '';
    expect(stack).toContain('applicationCode');
    expect(stack).not.toMatch(/at reportError /);
  });

  it('drops the frames of an adapter entry that names itself as the boundary', () => {
    const { client, logException } = fakeClient();
    function adapterEntry(): void {
      reportError({ code: 1 }, { getClient: () => client, callSiteBoundary: adapterEntry });
    }
    function applicationCode(): void {
      adapterEntry();
    }
    applicationCode();
    const stack = logException.mock.calls[0]?.[1]?.callSiteStack ?? '';
    expect(stack).toContain('applicationCode');
    expect(stack).not.toMatch(/at adapterEntry /);
  });

  it('keeps the call site of a report HELD across a launch in flight', async () => {
    const { client, logException } = fakeClient();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = () => {
        setCarrierClient(client, globalThis as unknown as object);
        resolve();
      };
    });
    setCarrierPendingLaunch(pending, globalThis as unknown as object);
    function appStartup(): void {
      reportError('first render failed');
    }
    appStartup();
    finish();
    await drainDeliveries();
    setCarrierPendingLaunch(undefined, globalThis as unknown as object);
    setCarrierClient(undefined, globalThis as unknown as object);
    expect(logException.mock.calls[0]?.[1]?.callSiteStack).toContain('appStartup');
  });

  it('threads an extra description through', () => {
    const { client, logException } = fakeClient();
    reportError('x', {
      getClient: () => client,
      extraDescription: 'React component stack:\n  at App',
    });
    expect(logException.mock.calls[0]?.[1]?.extraDescription).toBe(
      'React component stack:\n  at App',
    );
    reportError('y', { getClient: () => client });
    expect('extraDescription' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false);
  });

  it("threads this report's display-only context through (the same object), and nothing when none is given", () => {
    const { client, logException } = fakeClient();
    const context = new Error('React component stack:\n    in App');
    reportError(new Error('x'), { getClient: () => client, displayContext: context });
    expect(logException.mock.calls[0]?.[1]?.displayContext).toBe(context);
    reportError(new Error('y'), { getClient: () => client });
    expect('displayContext' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false);
  });
});

describe('pre-launch buffering (issue #253)', () => {
  const carrierOf = () => globalThis as unknown as object;
  const launching = () => {
    let finish!: (client?: Bugsee) => void;
    const pending = new Promise<void>((resolve) => {
      finish = (client) => {
        if (client !== undefined) setCarrierClient(client, carrierOf());
        resolve();
      };
    });
    setCarrierPendingLaunch(pending, carrierOf());
    return finish;
  };
  afterEach(() => {
    setCarrierPendingLaunch(undefined, carrierOf());
  });

  it('holds an error reported while the launch is pending and delivers it once the client exists', async () => {
    const { client, logException } = fakeClient();
    const finish = launching();
    const err = new Error('first render');
    reportError(err, { labels: ['App'] });
    expect(logException).not.toHaveBeenCalled();
    finish(client);
    await drainDeliveries();
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(logException.mock.calls[0]?.[1]).toEqual({
      mechanism: 'uncaught',
      unhandled: true,
      detected: true,
      labels: ['App'],
      callSiteStack: expect.any(String),
    });
  });

  it('keeps order and drops what the launch never produced a client for', async () => {
    const { client, logException } = fakeClient();
    const finish = launching();
    reportError('a');
    reportError('b');
    finish(client);
    await drainDeliveries();
    expect(logException.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);

    const onError = vi.fn();
    setCarrierClient(undefined, carrierOf());
    const failed = launching();
    reportError('c', { onError });
    failed(); // launch settled without a client (disabled / failed)
    await drainDeliveries();
    expect(onError).not.toHaveBeenCalled(); // nothing was attempted, so nothing failed
    expect(logException).toHaveBeenCalledTimes(2); // and nothing more reached the earlier client
  });

  it('bounds the backlog', async () => {
    const { client, logException } = fakeClient();
    const finish = launching();
    for (let i = 0; i < 200; i++) reportError(i);
    finish(client);
    await drainDeliveries();
    expect(logException).toHaveBeenCalledTimes(50);
    // the budget is released, so a later launch can buffer again
    setCarrierClient(undefined, carrierOf());
    const again = launching();
    reportError('later');
    again(client);
    await drainDeliveries();
    expect(logException).toHaveBeenCalledTimes(51);
  });

  it('does nothing without a pending launch, and never buffers for an injected resolver', async () => {
    const { client, logException } = fakeClient();
    reportError('x');
    const finish = launching();
    reportError('y', { getClient: () => undefined });
    finish(client);
    await drainDeliveries();
    expect(logException).not.toHaveBeenCalled();
  });

  it('contains a failure inside the deferred delivery', async () => {
    const onError = vi.fn();
    const boom = new Error('sdk bug');
    const finish = launching();
    reportError('z', { onError });
    finish({
      logException: () => {
        throw boom;
      },
    } as unknown as Bugsee);
    await drainDeliveries();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('delivers a route and a view named before the client existed', async () => {
    const setRoute = vi.fn();
    const setView = vi.fn();
    const finish = launching();
    setRouteName('/users/:id');
    setViewName('UsersPage', 'react');
    finish({
      setRoute,
      setView,
      ext: () => {
        throw new Error('none');
      },
    } as unknown as Bugsee);
    await drainDeliveries();
    expect(setRoute).toHaveBeenCalledWith('/users/:id');
    expect(setView).toHaveBeenCalledWith({ name: 'UsersPage', type: 'react' });
  });

  it('a held route or view never overwrites a newer one set directly meanwhile', async () => {
    const setRoute = vi.fn();
    const setView = vi.fn();
    const finish = launching();
    setRouteName('/old');
    setViewName('OldPage', 'react');
    const client = { setRoute, setView } as unknown as Bugsee;
    finish(client);
    setRouteName('/new', { getClient: () => client });
    setViewName('NewPage', 'react', { getClient: () => client });
    await drainDeliveries();
    expect(setRoute.mock.calls).toEqual([['/new']]);
    expect(setView.mock.calls).toEqual([[{ name: 'NewPage', type: 'react' }]]);
  });

  it('delivers after the umbrella had its turn to register the performance extension', async () => {
    const perfSetRoute = vi.fn();
    const registered: { perf?: unknown } = {};
    const finish = launching();
    setRouteName('/late');
    finish({
      ext: () => {
        if (registered.perf === undefined) throw new Error('not registered');
        return registered.perf;
      },
    } as unknown as Bugsee);
    for (let i = 0; i < 5; i++) await Promise.resolve(); // the umbrella wires it in the microtasks after launch() resolves
    registered.perf = { setRouteName: perfSetRoute };
    await drainDeliveries();
    expect(perfSetRoute).toHaveBeenCalledWith('/late');
  });

  it('also delivers when the pending launch promise rejects, and releases its budget', async () => {
    const { client, logException } = fakeClient();
    let fail!: () => void;
    setCarrierPendingLaunch(
      new Promise<void>((_, reject) => {
        fail = () => {
          setCarrierClient(client, carrierOf());
          reject(new Error('launch failed late'));
        };
      }),
      carrierOf(),
    );
    reportError('r');
    fail();
    await drainDeliveries();
    expect(logException).toHaveBeenCalledTimes(1);
    setCarrierClient(undefined, carrierOf());
    for (let i = 0; i < 50; i++) reportError(i);
    expect(logException).toHaveBeenCalledTimes(1);
    await drainDeliveries(); // let the held ones drain so no budget leaks into the next test
  });

  it('a route call that is dropped (backlog full) does not cancel an earlier held route', async () => {
    const setRoute = vi.fn();
    const finish = launching();
    setRouteName('/home');
    for (let i = 0; i < 60; i++) reportError(i); // fills the shared backlog
    setRouteName('/landing'); // dropped by the cap
    setRouteName('/injected', { getClient: () => undefined }); // dropped: injected resolver, no client
    finish({ setRoute, logException: () => undefined } as unknown as Bugsee);
    await drainDeliveries();
    expect(setRoute.mock.calls).toEqual([['/home']]);
  });

  it('a call made after the launch settled still runs AFTER the calls held before it (order is kept)', async () => {
    const { client, logException } = fakeClient();
    const finish = launching();
    reportError('E1'); // held
    finish(client);
    await Promise.resolve();
    await Promise.resolve(); // settled: the client exists, E1 is still waiting for its macrotask
    setCarrierPendingLaunch(undefined, carrierOf());
    reportError('E2');
    expect(logException).not.toHaveBeenCalled();
    await drainDeliveries();
    expect(logException.mock.calls.map((c) => c[0])).toEqual(['E1', 'E2']);
    // once drained, calls run synchronously again
    reportError('E3');
    expect(logException.mock.calls.map((c) => c[0])).toEqual(['E1', 'E2', 'E3']);
  });

  it('with the client present, a full backlog neither drops nor overtakes: the new call queues last', async () => {
    const { client, logException } = fakeClient();
    const finish = launching();
    for (let i = 0; i < 50; i++) reportError(i);
    finish(client);
    await Promise.resolve();
    await Promise.resolve();
    setCarrierPendingLaunch(undefined, carrierOf());
    reportError('after-cap');
    await drainDeliveries();
    expect(logException).toHaveBeenCalledTimes(51);
    expect(logException.mock.calls.map((c) => c[0])).toEqual([
      ...Array.from({ length: 50 }, (_, i) => i),
      'after-cap',
    ]); // FIFO even at the cap
  });

  it('a call made while the settled launch is still registered queues behind the held ones', async () => {
    const { client, logException } = fakeClient();
    const finish = launching();
    reportError('E1');
    // The real order inside the launch: the carrier client is set FIRST, the pending launch settles a few microtasks later.
    setCarrierClient(client, carrierOf());
    reportError('E2');
    finish();
    await drainDeliveries();
    expect(logException.mock.calls.map((c) => c[0])).toEqual(['E1', 'E2']);
  });

  it('latest wins also across the settle boundary: a route queued behind a held one supersedes it', async () => {
    const setRoute = vi.fn();
    const finish = launching();
    setRouteName('/old');
    const client = { setRoute } as unknown as Bugsee;
    finish(client);
    setRouteName('/new');
    await drainDeliveries();
    expect(setRoute.mock.calls).toEqual([['/new']]);
  });

  // A caller that did pre-work for the task at CALL time (React links a component stack to the error) must be able to undo it when
  // the task will never run: `onDropped` is told exactly then, once, and never when the task runs.
  describe('runWithClient tells `onDropped` when the task will never run', () => {
    const run = (
      options: { getClient?: () => Bugsee | undefined; onError?: (e: unknown) => void },
      key?: string,
    ) => {
      const task = vi.fn();
      const onDropped = vi.fn();
      runWithClient(options, task, key, onDropped);
      return { task, onDropped };
    };

    it('not when it runs now, nor when it is held and delivered', async () => {
      const { client } = fakeClient();
      const now = run({ getClient: () => client });
      expect(now.task).toHaveBeenCalledWith(client);
      expect(now.onDropped).not.toHaveBeenCalled();
      const finish = launching();
      const held = run({});
      finish(client);
      await drainDeliveries();
      expect(held.task).toHaveBeenCalledWith(client);
      expect(held.onDropped).not.toHaveBeenCalled();
    });

    it('the backlog is full: told at once', async () => {
      const finish = launching();
      for (let i = 0; i < 50; i++) reportError(i);
      const dropped = run({});
      expect(dropped.onDropped).toHaveBeenCalledTimes(1);
      finish(fakeClient().client);
      await drainDeliveries();
      expect(dropped.task).not.toHaveBeenCalled();
      expect(dropped.onDropped).toHaveBeenCalledTimes(1);
    });

    it('the launch settles without a client: told when it settles', async () => {
      const finish = launching();
      const held = run({});
      expect(held.onDropped).not.toHaveBeenCalled();
      finish();
      await drainDeliveries();
      expect(held.task).not.toHaveBeenCalled();
      expect(held.onDropped).toHaveBeenCalledTimes(1);
    });

    it('no client and no launch in flight, or an injected resolver without a client: told at once', () => {
      const none = run({});
      launching();
      const injected = run({ getClient: () => undefined });
      for (const { task, onDropped } of [none, injected]) {
        expect(task).not.toHaveBeenCalled();
        expect(onDropped).toHaveBeenCalledTimes(1);
      }
    });

    it('a held "latest wins" call superseded by a newer one: told when it would have run', async () => {
      const finish = launching();
      const old = run({}, 'feed');
      const newer = run({}, 'feed');
      finish(fakeClient().client);
      await drainDeliveries();
      expect(old.task).not.toHaveBeenCalled();
      expect(old.onDropped).toHaveBeenCalledTimes(1);
      expect(newer.task).toHaveBeenCalledTimes(1);
      expect(newer.onDropped).not.toHaveBeenCalled();
    });

    it('a throwing `onDropped` is contained and told to onError', () => {
      const onError = vi.fn();
      const boom = new Error('undo');
      expect(() =>
        runWithClient({ onError }, vi.fn(), undefined, () => {
          throw boom;
        }),
      ).not.toThrow();
      expect(onError).toHaveBeenCalledWith(boom);
    });
  });

  it('hasClientOrPendingLaunch: client, or a launch in flight on the default resolver only', () => {
    expect(hasClientOrPendingLaunch()).toBe(false);
    const { client } = fakeClient();
    expect(hasClientOrPendingLaunch({ getClient: () => client })).toBe(true);
    expect(hasClientOrPendingLaunch({ getClient: () => undefined })).toBe(false);
    launching();
    expect(hasClientOrPendingLaunch()).toBe(true);
    expect(hasClientOrPendingLaunch({ getClient: () => undefined })).toBe(false); // injected: never held
    setCarrierClient(client, carrierOf());
    setCarrierPendingLaunch(undefined, carrierOf());
    expect(hasClientOrPendingLaunch()).toBe(true);
  });
});

describe('detectsWindowRejections: will the window `unhandledrejection` path file a rejection for this client?', () => {
  const KEY = 'com.bugsee.option.detect.crash';
  const withOptions = (view: Record<string, unknown> | (() => never)) =>
    ({
      getLaunchOptions: typeof view === 'function' ? view : () => view,
    }) as unknown as Bugsee;

  it('yes by default and when detectCrashes is on', () => {
    expect(detectsWindowRejections(() => withOptions({}))).toBe(true);
    expect(detectsWindowRejections(() => withOptions({ [KEY]: true }))).toBe(true);
  });

  it('no when detectCrashes is off: nothing listens, so nothing would be filed', () => {
    expect(detectsWindowRejections(() => withOptions({ [KEY]: false }))).toBe(false);
  });

  it('no when there is no client (nothing is launched to file it)', () => {
    expect(detectsWindowRejections(() => undefined)).toBe(false);
  });

  it('no when the options cannot be read: the caller then reports itself (never lost)', () => {
    expect(
      detectsWindowRejections(() =>
        withOptions(() => {
          throw new Error('hostile');
        }),
      ),
    ).toBe(false);
    expect(detectsWindowRejections(() => ({}) as unknown as Bugsee)).toBe(false); // an older client without getLaunchOptions
  });

  it('yes while a launch is in flight on the default resolver (its early buffer replays the window event), no for an injected resolver', () => {
    const pending = new Promise<void>(() => {});
    setCarrierPendingLaunch(pending, globalThis as unknown as object);
    try {
      expect(detectsWindowRejections()).toBe(true);
      expect(detectsWindowRejections(() => undefined)).toBe(false);
    } finally {
      setCarrierPendingLaunch(undefined, globalThis as unknown as object);
    }
    expect(detectsWindowRejections()).toBe(false);
  });

  it('uses the carrier client when no resolver is given', () => {
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = {
      [BUGSEE_SDK_VERSION]: { client: withOptions({ [KEY]: false }) },
    };
    expect(detectsWindowRejections()).toBe(false);
  });
});
