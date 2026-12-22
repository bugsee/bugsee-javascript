// A faithful model of zone.js's `ZoneAwarePromise` (0.8 - 0.16) for the unit tests of the rejection-origin hook. It lives in a FILE OF ITS
// OWN on purpose: zone.js's frames are in one file and the application's in another, as on a real page. `Promise` is NOT the engine's,
// `Zone.__symbol__` builds the key `uncaughtPromiseErrors` is stored under ON the Promise, and a rejection that nothing has handled yet
// makes zone.js build `new Error('Uncaught (in promise): ...')` AT THE CALL (its stack holds the rejecting call site) and `push` it.
import type { ZoneUncaught } from './rejection-origin-zone';

export const KEY = '__zone_symbol__uncaughtPromiseErrors';

export interface FakePromise {
  new (executor: (resolve: (v: unknown) => void, reject: (r: unknown) => void) => void): object;
  reject(reason: unknown): object;
  [key: string]: unknown;
}
export interface Fake {
  global: { Promise: FakePromise; Zone: { __symbol__(name: string): string } };
  list: ZoneUncaught[];
  /** A rejection raised from zone.js's OWN drain (a derived chain link, a `throw` in a `then` callback): no application frame. */
  drainReject(reason: unknown): Promise<object>;
}

export function fakeZone(
  prefix = '__zone_symbol__',
  reshape?: (stack: string) => string,
  instrument?: (error: Error) => void,
): Fake {
  const list: ZoneUncaught[] = [];
  const settle = (promise: object, reason: unknown): void => {
    const error = new Error(`Uncaught (in promise): ${String(reason)}`) as Error & ZoneUncaught;
    if (reshape) error.stack = reshape(error.stack ?? '');
    instrument?.(error);
    error.rejection = reason;
    error.promise = promise;
    list.push(error);
  };
  function resolveRejected(promise: object, reason: unknown): object {
    settle(promise, reason);
    return promise;
  }
  // As zone.js's `once` wrapper: ONE location, named by V8 after how it was called (`reject`, `Object.reject`, ...).
  const onceWrapper = (fn: (v: unknown) => void) =>
    function wrappedFunction(this: unknown, v: unknown): void {
      fn.apply(this, [v]);
    };
  class ZoneAwarePromise {
    constructor(executor?: (resolve: (v: unknown) => void, reject: (r: unknown) => void) => void) {
      try {
        executor?.(
          onceWrapper(() => undefined),
          onceWrapper((r) => resolveRejected(this, r)),
        );
      } catch (error) {
        resolveRejected(this, error);
      }
    }
    static reject(reason: unknown): object {
      return resolveRejected(new ZoneAwarePromise(), reason);
    }
  }
  // zone.js's `Zone` is a CLASS: a function with statics
  // biome-ignore lint/suspicious/noEmptyBlockStatements: a stand-in for the class; it is only ever read for its statics
  /* v8 ignore next -- the stand-in `Zone` constructor is never called, only its statics are read */
  const Zone = Object.assign(function Zone() {}, {
    __symbol__: (name: string) => `${prefix}${name}`,
  });
  (ZoneAwarePromise as unknown as Record<string, unknown>)[
    Zone.__symbol__('uncaughtPromiseErrors')
  ] = list;
  return {
    global: { Promise: ZoneAwarePromise as unknown as FakePromise, Zone },
    list,
    // from a microtask, as zone.js's own drain: no application frame below
    drainReject: (reason) => Promise.resolve().then(() => resolveRejected({}, reason)),
  };
}

/** This file's own path as the engine prints it in a stack (the "zone.js file" of the model). */
export const FIXTURE_FILE = ((): string => {
  const line =
    (new Error().stack ?? '').split('\n').find((l) => l.includes('fake-zone.test-helper')) ?? '';
  return (/([^\s()@]+fake-zone\.test-helper\.[a-z]+):\d+:\d+/.exec(line) ?? [])[1] ?? '';
})();
