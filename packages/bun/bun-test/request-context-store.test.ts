// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`), not vitest. Round 19 (item 3): the request-context store's
// `setAttribute` threw on a hostile `attributes` value (frozen, a primitive, a revoked Proxy), and the adapters swallowed that throw
// BEFORE reporting the error. Bun's own AsyncLocalStorage and strict-mode semantics back the store here, so the root fix is pinned on Bun
// as well: the write never throws, and only a context that refuses the assignment drops it (told once through `onError`).
import { afterEach, expect, test } from 'bun:test';
import { createMemoryCaptureStore, type RequestContext } from '@bugsee/core';
import { RequestContextStoreToken, resetProcessTracker } from '@bugsee/node';
import { launch } from '../src/index';

const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  resetProcessTracker();
});

const boot = (onError: (error: unknown) => void) => {
  const client = launch('tok', {
    carrier: {},
    onError,
    endpoint: 'http://127.0.0.1:1',
    captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    captureNetwork: false,
    detectHangs: false,
    profiling: false,
    recover: false,
    instrumentIncomingRequests: false,
  } as never);
  stops.push(() => client.stop());
  return client.getService(RequestContextStoreToken);
};

const revoked = (): unknown => {
  const r = Proxy.revocable({}, {});
  r.revoke();
  return r.proxy;
};
const hostile: Array<[string, () => unknown, Record<string, unknown>]> = [
  ['frozen', () => Object.freeze({ tenant: 'acme' }), { tenant: 'acme' }],
  ['a number', () => 42, {}],
  ['a revoked Proxy', revoked, {}],
  ['a BigInt', () => 10n, {}],
  ['a Symbol', () => Symbol('s'), {}],
];

for (const [name, make, kept] of hostile) {
  test(`attributes ${name}: setAttribute never throws and the store installs its own map`, () => {
    const errors: unknown[] = [];
    const store = boot((e) => errors.push(e));
    const ctx = { contextId: 'c', attributes: make() } as unknown as RequestContext;
    store.run(ctx, () => {
      expect(() => store.setAttribute('http.route', '/orders/:id')).not.toThrow();
    });
    expect(ctx.attributes).toEqual({ ...kept, 'http.route': '/orders/:id' });
    expect(errors.filter((e) => e instanceof TypeError)).toEqual([]);
  });
}

test('a frozen context drops the write and tells onError once', () => {
  const errors: unknown[] = [];
  const store = boot((e) => errors.push(e));
  store.run(Object.freeze({ contextId: 'c' }) as RequestContext, () => {
    expect(() => store.setAttribute('a', 1)).not.toThrow();
    expect(() => store.setAttribute('b', 2)).not.toThrow();
  });
  expect(errors.filter((e) => e instanceof TypeError)).toHaveLength(1);
});
