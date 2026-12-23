import {
  BugseeErrorBoundary as RealBugseeErrorBoundary,
  withBugseeErrorBoundary as realWithBugseeErrorBoundary,
} from '@bugsee/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Mock the browser umbrella launch (tested in @bugsee/browser). Spy @bugsee/react's reportReactError while
// keeping the rest of @bugsee/react REAL (so the `export *` re-export is genuinely exercised).
const { launch } = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock('@bugsee/bugsee', () => ({ launch }));
const { reportReactError } = vi.hoisted(() => ({ reportReactError: vi.fn() }));
vi.mock('@bugsee/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/react')>();
  return { ...actual, reportReactError };
});

import * as clientEntry from './client';
import { bugseeOnError, captureRemixErrorBoundaryError, registerClient } from './client';

describe('registerClient', () => {
  afterEach(() => {
    launch.mockReset();
    reportReactError.mockReset();
  });

  it('launches the batteries-included browser SDK with the appToken + options', async () => {
    const sentinel = { id: 'browser-client' };
    launch.mockReturnValue(sentinel);
    const result = await registerClient('tok', { captureLogs: false });
    expect(launch).toHaveBeenCalledWith('tok', { captureLogs: false });
    expect(result).toBe(sentinel);
  });

  it('defaults the options to an empty object', async () => {
    launch.mockReturnValue({});
    await registerClient('tok');
    expect(launch).toHaveBeenCalledWith('tok', {});
  });
});

describe('bugseeOnError (RR7 <HydratedRouter onError>)', () => {
  afterEach(() => reportReactError.mockReset());

  it('reports the React error WITH the component stack when errorInfo is present', () => {
    const err = new Error('render boom');
    bugseeOnError(err, { componentStack: '\n  at Widget\n  at App' });
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
      componentStack: '\n  at Widget\n  at App',
    });
  });

  it('reports without a component stack when errorInfo is absent', () => {
    const err = new Error('boom');
    bugseeOnError(err);
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it('omits the component stack when errorInfo carries none', () => {
    const err = new Error('boom');
    bugseeOnError(err, {});
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it("reads the component stack from React Router's `{ location, params, pattern, errorInfo }` info (RR7.x/8)", () => {
    const err = new Error('render boom');
    bugseeOnError(err, {
      location: { pathname: '/x' },
      params: {},
      pattern: '/x',
      errorInfo: { componentStack: '\n  at Route' },
    });
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
      componentStack: '\n  at Route',
    });
  });

  it('prefers the nested `errorInfo` stack over a top-level one, and omits a null nested stack', () => {
    const err = new Error('boom');
    bugseeOnError(err, {
      componentStack: '\n  at Top',
      errorInfo: { componentStack: '\n  at Nested' },
    });
    expect(reportReactError).toHaveBeenLastCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
      componentStack: '\n  at Nested',
    });
    bugseeOnError(err, { pattern: '/x', errorInfo: { componentStack: null } });
    expect(reportReactError).toHaveBeenLastCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it('skips expected control flow: route error responses and thrown Responses', () => {
    bugseeOnError({ status: 404, statusText: 'Not Found', data: 'x' }, { pattern: '/x' });
    bugseeOnError(new Response(null, { status: 404 }));
    expect(reportReactError).not.toHaveBeenCalled();
  });

  it('omits the component stack when React passes null (componentStack is string | null)', () => {
    const err = new Error('boom');
    bugseeOnError(err, { componentStack: null });
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
    }); // null must NOT leak as a bogus stack
  });
});

describe('captureRemixErrorBoundaryError (Remix v2 root ErrorBoundary)', () => {
  afterEach(() => reportReactError.mockReset());

  // Round 23 (item 3): the options were read raw (`options.getClient`) in the root ErrorBoundary's render, so a revoked Proxy or a
  // throwing getter threw there. Read once, guarded now: a hostile argument counts as no options; the error is still reported.
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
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
  it.each([
    ['null', () => null],
    ['a revoked Proxy', revoked],
    ['a Proxy whose every trap throws', allTrapsThrow],
    [
      'a throwing getClient getter',
      () =>
        Object.defineProperty({}, 'getClient', {
          enumerable: true,
          get() {
            throw new Error('hostile getClient');
          },
        }),
    ],
  ])('with %s as the options: never throws, still reports the error with no options', (_n, make) => {
    const err = new Error('render crash');
    expect(() => captureRemixErrorBoundaryError(err, make() as never)).not.toThrow();
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
    });
    // no `getClient` key at all (an own `undefined` would be read downstream as "the caller said none")
    expect(reportReactError.mock.calls[0]?.[1]).toStrictEqual({
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it('reads getClient ONCE', () => {
    let reads = 0;
    const getClient = () => undefined;
    captureRemixErrorBoundaryError(new Error('x'), {
      get getClient() {
        reads++;
        return getClient;
      },
    });
    expect(reads).toBe(1);
    expect(reportReactError).toHaveBeenCalledWith(expect.any(Error), {
      mechanism: 'react.error_boundary',
      handled: true,
      getClient,
    });
  });

  it.each([
    ['a revoked Proxy', revoked],
    ['a Proxy whose every trap throws', allTrapsThrow],
  ])('with %s as the thrown value: never throws, reports it (not taken for a route-error-response)', (_n, make) => {
    const thrown = make();
    expect(() => captureRemixErrorBoundaryError(thrown)).not.toThrow();
    // identity only: an equality matcher would read the hostile value itself
    expect(reportReactError).toHaveBeenCalledTimes(1);
    expect(reportReactError.mock.calls[0]?.[0] === thrown).toBe(true);
  });

  it('reports a real Error (a render crash) thrown to the boundary', () => {
    const err = new Error('render crash');
    captureRemixErrorBoundaryError(err);
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it('SKIPS a route-error-response (404/redirect — expected control flow, not a crash)', () => {
    // v2 `useRouteError()` yields a { status, statusText, data } route-error-response for 404s/redirects.
    captureRemixErrorBoundaryError({ status: 404, statusText: 'Not Found', data: 'x' });
    expect(reportReactError).not.toHaveBeenCalled();
  });

  it('reports a non-Error thrown value (still a crash, not a route-error-response)', () => {
    captureRemixErrorBoundaryError('a thrown string');
    expect(reportReactError).toHaveBeenCalledWith('a thrown string', {
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it('reports an object lacking a numeric `status` (not the route-error-response shape)', () => {
    const err = { statusText: 'x', data: 'y' }; // missing `status` → a real thrown object, report it
    captureRemixErrorBoundaryError(err);
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it('reports a thrown `null` without throwing (the `in` operator would blow up on null)', () => {
    // `typeof null === 'object'`, so the route-error-response probe MUST rule null out before reaching
    // `'status' in error` — otherwise the boundary helper throws a TypeError *inside React's error path*,
    // replacing the app's error with the SDK's.
    expect(() => captureRemixErrorBoundaryError(null)).not.toThrow();
    expect(reportReactError).toHaveBeenCalledWith(null, {
      mechanism: 'react.error_boundary',
      handled: true,
    });
  });

  it('forwards a custom getClient', () => {
    const err = new Error('x');
    const getClient = () => undefined;
    captureRemixErrorBoundaryError(err, { getClient });
    expect(reportReactError).toHaveBeenCalledWith(err, {
      mechanism: 'react.error_boundary',
      handled: true,
      getClient,
    });
  });
});

describe('client entry surface', () => {
  it('re-exports the REAL @bugsee/react boundaries (one-import DX)', () => {
    expect(clientEntry.BugseeErrorBoundary).toBe(RealBugseeErrorBoundary);
    expect(clientEntry.withBugseeErrorBoundary).toBe(realWithBugseeErrorBoundary);
  });
});
