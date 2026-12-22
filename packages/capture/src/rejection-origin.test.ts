import { buildCrashJson, type CrashJson, parseV8Stack } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AsyncOrigin, AsyncOriginRecorder } from './async-origin';
import { fakeZone } from './fake-zone.test-helper';
import {
  installRejectionOrigins,
  mergeOriginRecorders,
  type RejectionOriginOptions,
} from './rejection-origin';

const Native = Promise;
interface NodeProc {
  on(e: string, f: (r: unknown) => void): void;
  off(e: string, f: (r: unknown) => void): void;
  listeners(e: string): Array<(r: unknown) => void>;
  removeAllListeners(e: string): void;
}
type G = { Promise: PromiseConstructor; Error: ErrorConstructor };
const fakeGlobal = (): G => ({ Promise: Native, Error });
const swallow = (p: Promise<unknown>): void => {
  p.catch(() => undefined);
};

const installed: Array<{ stop(): void }> = [];
function install(options: RejectionOriginOptions = {}, global: G = fakeGlobal()) {
  const recorder = installRejectionOrigins({ global, ...options });
  if (recorder !== undefined) installed.push(recorder);
  return { recorder, global };
}
afterEach(() => {
  for (const r of installed.splice(0)) r.stop();
});

const stackOfOrigin = (origin: { holder: { stack?: string } } | undefined): string =>
  origin?.holder.stack ?? '';

describe('installRejectionOrigins — installation', () => {
  it('replaces the global Promise with a wrapper that shares the native prototype', () => {
    const { recorder, global } = install();
    expect(recorder).toBeDefined();
    expect(global.Promise).not.toBe(Native);
    expect(global.Promise.prototype).toBe(Native.prototype);
    expect(Native.resolve(1) instanceof global.Promise).toBe(true);
    expect(new global.Promise(() => undefined) instanceof Native).toBe(true);
    expect(global.Promise.name).toBe('Promise');
    expect(global.Promise.length).toBe(Native.length);
    expect(recorder?.installed).toEqual(['Promise', 'Promise.reject', 'Promise.withResolvers']);
  });

  it('does not install over a replaced Promise that is not zone.js (Bluebird, core-js): its prototype is not the intrinsic one', () => {
    class Zone extends (Native as unknown as new () => object) {}
    const global = { Promise: Zone as unknown as PromiseConstructor, Error };
    const onError = vi.fn();
    expect(installRejectionOrigins({ global, onError })).toBeUndefined();
    expect(global.Promise).toBe(Zone);
    expect(onError).not.toHaveBeenCalled(); // a skip is not a failure
  });

  it('does not install when the engine`s own promise prototype cannot be found', () => {
    const global = fakeGlobal();
    expect(
      installRejectionOrigins({ global, intrinsicPromisePrototype: () => undefined }),
    ).toBeUndefined();
    expect(global.Promise).toBe(Native);
  });

  it('does not install when there is no Promise, or the property cannot be replaced', () => {
    expect(installRejectionOrigins({ global: {} })).toBeUndefined();
    const frozen = Object.freeze({ Promise: Native, Error });
    expect(installRejectionOrigins({ global: frozen })).toBeUndefined();
  });

  it('does not install when the assignment is silently ignored', () => {
    const global = {} as { Promise: PromiseConstructor };
    Object.defineProperty(global, 'Promise', { get: () => Native, set: () => undefined });
    expect(installRejectionOrigins({ global })).toBeUndefined();
  });

  it('on an engine without withResolvers it wraps the rest and lists no withResolvers', () => {
    const noResolvers = new Proxy(Native, {
      get: (t, k, r) => (k === 'withResolvers' ? undefined : Reflect.get(t, k, r)),
    });
    const global = { Promise: noResolvers, Error };
    const recorder = installRejectionOrigins({ global });
    installed.push(recorder as { stop(): void });
    expect(recorder?.installed).toEqual(['Promise', 'Promise.reject']);
    expect(
      (global.Promise as unknown as { withResolvers?: unknown }).withResolvers,
    ).toBeUndefined();
  });

  it('installs once: a second install over our own wrapper is a no-op', () => {
    const { global } = install();
    const wrapper = global.Promise;
    expect(installRejectionOrigins({ global })).toBeUndefined();
    expect(global.Promise).toBe(wrapper);
  });

  it('stop restores the native Promise, and leaves a Promise someone else wrapped on top', () => {
    const a = install();
    a.recorder?.stop();
    expect(a.global.Promise).toBe(Native);
    const b = install();
    const other = function Other() {} as unknown as PromiseConstructor;
    b.global.Promise = other;
    b.recorder?.stop();
    expect(b.global.Promise).toBe(other);
  });

  it('after stop the wrapper records nothing', () => {
    const { recorder, global } = install();
    const wrapper = global.Promise;
    recorder?.stop();
    const p = wrapper.reject('late');
    swallow(p);
    expect(recorder?.originOf('late')).toBeUndefined();
  });
});

describe('installRejectionOrigins — the wrapper behaves like Promise', () => {
  it('constructs, resolves and rejects like the native', async () => {
    const { global } = install();
    await expect(new global.Promise((resolve) => resolve(7))).resolves.toBe(7);
    await expect(new global.Promise((_r, reject) => reject(new Error('x')))).rejects.toThrow('x');
    await expect(
      new global.Promise(() => {
        throw new TypeError('executor threw');
      }),
    ).rejects.toThrow('executor threw');
  });

  it('keeps native errors for a bad executor and for a call without new', () => {
    const { global } = install();
    expect(() => new global.Promise(5 as never)).toThrow(TypeError);
    expect(() => (global.Promise as unknown as () => void)()).toThrow(TypeError);
  });

  it('passes the executor the native resolve and calls it with no `this`', () => {
    const { global } = install();
    let seenThis: unknown = 'unset';
    new global.Promise(function (this: unknown) {
      seenThis = this;
    });
    expect(seenThis).toBeUndefined();
  });

  it('forwards the statics with the right receiver (identity of Promise.resolve(promise) is kept)', async () => {
    const { global } = install();
    const p = Native.resolve(1);
    expect(global.Promise.resolve(p)).toBe(p);
    await expect(global.Promise.all([1, Native.resolve(2)])).resolves.toEqual([1, 2]);
    await expect(global.Promise.race([Native.resolve(3)])).resolves.toBe(3);
    const settled = await global.Promise.allSettled([Native.reject(new Error('e'))]);
    expect(settled[0]?.status).toBe('rejected');
    await expect(global.Promise.any([Native.resolve(4)])).resolves.toBe(4);
    expect(global.Promise[Symbol.species]).toBe(global.Promise);
  });

  it('works for a subclass (new.target is honoured; statics keep the subclass)', async () => {
    const { global } = install();
    class Mine extends global.Promise<number> {}
    const made = new Mine((resolve) => resolve(1));
    expect(made).toBeInstanceOf(Mine);
    expect(Mine.resolve(2)).toBeInstanceOf(Mine);
    await expect(made).resolves.toBe(1);
    const rejected = Mine.reject(new Error('sub'));
    expect(rejected).toBeInstanceOf(Mine);
    swallow(rejected);
  });

  it('attaches no reaction to the promise it hands back (unhandledrejection must still fire)', async () => {
    const { global } = install();
    const seen: unknown[] = [];
    const listener = (reason: unknown): void => {
      seen.push(reason);
    };
    const proc = (globalThis as unknown as { process: NodeProc }).process;
    const saved = proc.listeners('unhandledRejection');
    proc.removeAllListeners('unhandledRejection');
    proc.on('unhandledRejection', listener);
    try {
      void global.Promise.reject('unhandled static');
      void new global.Promise((_r, reject) => reject('unhandled executor'));
      await new Promise((resolve) =>
        (globalThis as unknown as { setTimeout(f: () => void, ms: number): void }).setTimeout(
          () => resolve(undefined),
          20,
        ),
      );
    } finally {
      proc.off('unhandledRejection', listener);
      for (const f of saved) proc.on('unhandledRejection', f);
    }
    expect(seen).toEqual(['unhandled static', 'unhandled executor']);
  });
});

describe('installRejectionOrigins — recording', () => {
  it('Promise.reject(string): the origin is the caller, without the wrapper frame', () => {
    const { recorder, global } = install();
    function theCaller(): Promise<never> {
      return global.Promise.reject('Object Not Found Matching Id:2');
    }
    const p = theCaller();
    swallow(p);
    const origin = recorder?.originOf('Object Not Found Matching Id:2');
    expect(origin?.api).toBe('Promise.reject');
    expect(stackOfOrigin(origin)).toContain('theCaller');
    expect(stackOfOrigin(origin).split('\n')[1]).toContain('theCaller'); // the first frame is the caller, no SDK frame above it
    expect(recorder?.originOfPromise(p)).toBe(origin);
  });

  it('new Promise executor reject(string), synchronously and later', async () => {
    const { recorder, global } = install();
    function syncCaller(): Promise<never> {
      return new global.Promise((_resolve, reject) => reject('sync reason'));
    }
    swallow(syncCaller());
    const syncStack = stackOfOrigin(recorder?.originOf('sync reason'));
    expect(syncStack).toContain('syncCaller');
    expect(syncStack).not.toContain('rejectExecutor'); // the executor's own arrow is the first frame: nothing of the SDK above it
    expect(syncStack.split('\n')[1]).not.toMatch(/Proxy|rejectExecutor/);
    expect(recorder?.originOf('sync reason')?.api).toBe('Promise');
    let later!: (reason: unknown) => void;
    const p = new global.Promise((_resolve, reject) => {
      later = reject;
    });
    swallow(p);
    function asyncCaller(): void {
      later('later reason');
    }
    asyncCaller();
    expect(stackOfOrigin(recorder?.originOf('later reason')).split('\n')[1]).toContain(
      'asyncCaller',
    );
    expect(recorder?.originOfPromise(p)).toBe(recorder?.originOf('later reason'));
  });

  it("a native executor the APPLICATION passes (a bound function) is instrumented: only the engine's own constructions are skipped", () => {
    const { recorder, global } = install();
    function appRejects(_resolve: unknown, reject: (r: unknown) => void): void {
      reject('bound reason');
    }
    swallow(new global.Promise(appRejects.bind(null) as never));
    expect(recorder?.originOf('bound reason')).toBeDefined();
  });

  it('withResolvers().reject records too', () => {
    const { recorder, global } = install();
    const withResolvers = (
      global.Promise as unknown as {
        withResolvers?: () => { promise: Promise<unknown>; reject(r: unknown): void };
      }
    ).withResolvers;
    expect(withResolvers).toBeDefined();
    const r = (withResolvers as NonNullable<typeof withResolvers>).call(global.Promise);
    swallow(r.promise);
    function resolverCaller(): void {
      r.reject('from resolvers');
    }
    resolverCaller();
    expect(stackOfOrigin(recorder?.originOf('from resolvers')).split('\n')[1]).toContain(
      'resolverCaller',
    );
    expect(recorder?.originOfPromise(r.promise)).toBe(recorder?.originOf('from resolvers'));
  });

  it('keys an OBJECT reason by identity, first origin wins, and finds it through `cause`', () => {
    const { recorder, global } = install();
    const reason = { code: 1 };
    swallow(global.Promise.reject(reason));
    const first = recorder?.originOf(reason);
    expect(first).toBeDefined();
    swallow(global.Promise.reject(reason));
    expect(recorder?.originOf(reason)).toBe(first);
    expect(recorder?.originOf({ cause: reason })).toBe(first);
    expect(recorder?.originOf({ code: 1 })).toBeUndefined(); // a different object
  });

  it('records an error-like (not an Error of this realm) only when it has no frames of its own', () => {
    const { recorder, global } = install();
    const withFrames = new Error('has frames');
    swallow(global.Promise.reject(withFrames));
    expect(recorder?.originOf(withFrames)).toBeUndefined();
    const stackless = { name: 'Error', message: 'no frames', stack: 'Error: no frames' };
    swallow(global.Promise.reject(stackless));
    expect(recorder?.originOf(stackless)).toBeDefined();
    const hostile = {
      get stack(): string {
        throw new Error('hostile');
      },
    };
    swallow(global.Promise.reject(hostile));
    expect(recorder?.originOf(hostile)).toBeDefined(); // an unreadable stack is no stack
  });

  it('uses the supplied hasFrames to decide', () => {
    const { recorder, global } = install({ hasFrames: () => false });
    const withFrames = { name: 'E', message: 'm', stack: 'E: m\n    at f (a.js:1:1)' };
    swallow(global.Promise.reject(withFrames));
    expect(recorder?.originOf(withFrames)).toBeDefined();
  });

  it('never throws, and never loses the rejection, when capturing fails', async () => {
    const { global } = install({
      captureStackTrace: () => {
        throw new Error('capture failed');
      },
    });
    await expect(global.Promise.reject('still rejects')).rejects.toBe('still rejects');
    await expect(new global.Promise((_r, reject) => reject('also'))).rejects.toBe('also');
  });

  it('without captureStackTrace, drops the wrapper frames by count', () => {
    const { recorder, global } = install({ captureStackTrace: null });
    function theCaller(): Promise<never> {
      return global.Promise.reject('fallback');
    }
    swallow(theCaller());
    const origin = recorder?.originOf('fallback');
    expect(origin?.skip).toBe(2);
    const frames = stackOfOrigin(origin)
      .split('\n')
      .slice(1 + (origin?.skip ?? 0));
    expect(frames[0]).toContain('theCaller');
  });
});

describe('installRejectionOrigins — primitive reasons', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };

  it('keys by type and value: 5 and "5" are different reasons', () => {
    const { recorder, global } = install();
    swallow(global.Promise.reject(5));
    expect(recorder?.originOf(5)).toBeDefined();
    expect(recorder?.originOf('5')).toBeUndefined();
    swallow(global.Promise.reject(undefined));
    expect(recorder?.originOf(undefined)).toBeDefined();
    swallow(global.Promise.reject(null));
    expect(recorder?.originOf(null)).toBeDefined();
    swallow(global.Promise.reject(false));
    expect(recorder?.originOf(false)).toBeDefined();
  });

  it('forgets a primitive after the TTL', () => {
    const c = clock();
    const { recorder, global } = install({ now: c.now, ringTtlMs: 10_000 });
    swallow(global.Promise.reject('soon gone'));
    c.advance(9_999);
    expect(recorder?.originOf('soon gone')).toBeDefined();
    c.advance(2);
    expect(recorder?.originOf('soon gone')).toBeUndefined();
  });

  it('keeps at most `ringSize` primitives, evicting the oldest', () => {
    const { recorder, global } = install({ ringSize: 3 });
    for (const reason of ['a', 'b', 'c', 'd']) swallow(global.Promise.reject(reason));
    expect(recorder?.originOf('a')).toBeUndefined();
    expect(recorder?.originOf('b')).toBeDefined();
    expect(recorder?.originOf('d')).toBeDefined();
  });

  it('a repeated reason refreshes its entry (the newest call site wins)', () => {
    const { recorder, global } = install();
    function first(): void {
      swallow(global.Promise.reject('same'));
    }
    function second(): void {
      swallow(global.Promise.reject('same'));
    }
    first();
    second();
    expect(stackOfOrigin(recorder?.originOf('same'))).toContain('second');
  });

  it('keys by the first 256 characters', () => {
    const { recorder, global } = install();
    const long = 'x'.repeat(400);
    swallow(global.Promise.reject(long));
    expect(recorder?.originOf('x'.repeat(256))).toBeDefined();
    expect(recorder?.originOf('x'.repeat(255))).toBeUndefined();
  });

  it('a symbol or an unprintable reason does not throw', () => {
    const { recorder, global } = install();
    swallow(global.Promise.reject(Symbol('s')));
    expect(() => recorder?.originOf(Symbol('s'))).not.toThrow();
    const noPrint = Object.create(null) as object;
    swallow(global.Promise.reject(noPrint));
    expect(recorder?.originOf(noPrint)).toBeDefined(); // an object: keyed by identity, never printed
  });
});

describe('installRejectionOrigins — adoptPromise and budget', () => {
  it('links the origin recorded for a promise to the reason the promise surfaced with', () => {
    const { recorder, global } = install();
    const p = global.Promise.reject('root reason');
    swallow(p);
    const derived = { error: 'wrapped later' };
    recorder?.adoptPromise(derived, p);
    expect(recorder?.originOf(derived)).toBe(recorder?.originOfPromise(p));
    recorder?.adoptPromise('other string', p);
    expect(recorder?.originOf('other string')).toBe(recorder?.originOfPromise(p));
    expect(() => recorder?.adoptPromise('x', undefined)).not.toThrow();
    expect(() => recorder?.adoptPromise(derived, {})).not.toThrow();
  });

  // No per-minute budget: past one, a site's rejections were located by a marker frame instead, so one bug signed two ways and flood
  // control let a burst of each through. An origin lives in a WeakMap tied to its reason or promise, so a flood holds no extra memory.
  it('records EVERY rejection however many arrive in a minute: one site always signs one way', () => {
    const { recorder, global } = install({ now: () => 0 });
    const reasons = Array.from({ length: 1000 }, (_, i) => ({ i }));
    for (const reason of reasons) swallow(global.Promise.reject(reason));
    expect(reasons.every((reason) => recorder?.originOf(reason) !== undefined)).toBe(true);
    const sites = new Set(
      reasons.map((reason) => stackOfOrigin(recorder?.originOf(reason)).split('\n')[1]),
    );
    expect(sites.size).toBe(1);
  });

  it('arm() and probeStack exist for the recorder contract and do nothing', () => {
    const { recorder } = install();
    expect(() => recorder?.arm()).not.toThrow();
    expect(recorder?.probeStack).toBeUndefined();
  });

  it('originOf and originOfPromise tolerate anything', () => {
    const { recorder } = install();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(() => recorder?.originOf(revoked.proxy)).not.toThrow();
    expect(recorder?.originOfPromise(5)).toBeUndefined();
  });
});

describe('installRejectionOrigins — boundaries', () => {
  it('a primitive is remembered through exactly the TTL', () => {
    let t = 0;
    const { recorder, global } = install({ now: () => t, ringTtlMs: 10 });
    swallow(global.Promise.reject('edge'));
    t = 10;
    expect(recorder?.originOf('edge')).toBeDefined();
    t = 11;
    expect(recorder?.originOf('edge')).toBeUndefined();
  });

  it('a repeated primitive moves to the back of the eviction order', () => {
    const { recorder, global } = install({ ringSize: 2 });
    for (const r of ['a', 'b', 'a', 'c']) swallow(global.Promise.reject(r));
    expect(recorder?.originOf('a')).toBeDefined();
    expect(recorder?.originOf('b')).toBeUndefined();
  });

  it('adoptPromise keeps an OBJECT reason first origin, but for a text reason the promise wins over the text ring', () => {
    const { recorder, global } = install();
    const obj = { code: 1 };
    swallow(global.Promise.reject(obj));
    const own = recorder?.originOf(obj);
    const other = global.Promise.reject('other');
    swallow(other);
    recorder?.adoptPromise(obj, other);
    expect(recorder?.originOf(obj)).toBe(own);
    // text: an older record with the same text belongs to ANOTHER rejection; the event's own promise is the truth
    swallow(global.Promise.reject('dup'));
    const mine = recorder?.originOf('dup');
    recorder?.adoptPromise('dup', other);
    expect(recorder?.originOf('dup')).toBe(recorder?.originOfPromise(other));
    expect(recorder?.originOf('dup')).not.toBe(mine);
  });

  it('a text reason whose event promise is NOT one we recorded keeps the text-ring origin (async function, .then derivative)', async () => {
    const { recorder, global } = install();
    async function loadRecord(): Promise<never> {
      return global.Promise.reject('Object Not Found Matching Id:2');
    }
    const outer = loadRecord(); // the event's promise is this one, not the inner reject
    swallow(outer);
    const inner = recorder?.originOf('Object Not Found Matching Id:2');
    expect(inner).toBeDefined();
    expect(recorder?.originOfPromise(outer)).toBeUndefined();
    recorder?.adoptPromise('Object Not Found Matching Id:2', outer);
    expect(recorder?.originOf('Object Not Found Matching Id:2')).toBe(inner);

    const derived = global.Promise.reject('derived text').then((v: unknown) => v);
    swallow(derived);
    const before = recorder?.originOf('derived text');
    recorder?.adoptPromise('derived text', derived);
    expect(before).toBeDefined();
    expect(recorder?.originOf('derived text')).toBe(before);
  });

  it('a synchronous executor reject links the returned promise to its origin', () => {
    const { recorder, global } = install();
    const p = new global.Promise((_r, reject) => reject('sync link'));
    swallow(p);
    expect(recorder?.originOfPromise(p)).toBe(recorder?.originOf('sync link'));
    expect(recorder?.originOfPromise(p)).toBeDefined();
  });

  it('a ring size of 0 still keeps one', () => {
    const { recorder, global } = install({ ringSize: 0 });
    swallow(global.Promise.reject('one'));
    expect(recorder?.originOf('one')).toBeDefined();
  });
});

describe('mergeOriginRecorders', () => {
  const origin = (api: string): AsyncOrigin => ({ api, target: undefined, holder: {}, skip: 0 });
  const fake = (over: Partial<AsyncOriginRecorder> = {}): AsyncOriginRecorder => ({
    originOf: () => undefined,
    originOfPromise: () => undefined,
    adoptPromise: vi.fn(),
    arm: vi.fn(),
    installed: [],
    stop: vi.fn(),
    ...over,
  });

  it('returns the only recorder as it is, and undefined for none', () => {
    const only = fake();
    expect(mergeOriginRecorders([only, undefined])).toBe(only);
    expect(mergeOriginRecorders([undefined, undefined])).toBeUndefined();
    expect(mergeOriginRecorders([])).toBeUndefined();
  });

  it('asks in order and takes the first answer', () => {
    const a = origin('a');
    const b = origin('b');
    const first = fake({
      originOf: (r) => (r === 'x' ? a : undefined),
      originOfPromise: (p) => (p === 1 ? a : undefined),
    });
    const second = fake({ originOf: () => b, originOfPromise: () => b });
    const merged = mergeOriginRecorders([first, second]);
    expect(merged?.originOf('x')).toBe(a);
    expect(merged?.originOf('y')).toBe(b);
    expect(merged?.originOfPromise(1)).toBe(a);
    expect(merged?.originOfPromise(2)).toBe(b);
  });

  it('answers undefined when none knows the reason', () => {
    const merged = mergeOriginRecorders([fake(), fake()]);
    expect(merged?.originOf('nobody')).toBeUndefined();
    expect(merged?.originOfPromise('nobody')).toBeUndefined();
    expect(merged?.probeStack).toBeUndefined();
  });

  it('forwards adoptPromise, arm and stop to all, lists what is installed, and exposes the first probe stack', () => {
    const first = fake({ installed: ['A.a'], probeStack: 'probe' });
    const second = fake({ installed: ['B.b'] });
    const merged = mergeOriginRecorders([first, second]);
    merged?.adoptPromise('r', 'p');
    merged?.arm();
    merged?.stop();
    for (const r of [first, second]) {
      expect(r.adoptPromise).toHaveBeenCalledWith('r', 'p');
      expect(r.arm).toHaveBeenCalledTimes(1);
      expect(r.stop).toHaveBeenCalledTimes(1);
    }
    expect(merged?.installed).toEqual(['A.a', 'B.b']);
    expect(merged?.probeStack).toBe('probe');
  });

  it('one recorder failing does not stop the others', () => {
    const boom = fake({
      originOf: () => {
        throw new Error('x');
      },
      originOfPromise: () => {
        throw new Error('x');
      },
      adoptPromise: () => {
        throw new Error('x');
      },
      arm: () => {
        throw new Error('x');
      },
      stop: () => {
        throw new Error('x');
      },
    });
    const good = fake({ originOf: () => origin('g'), originOfPromise: () => origin('gp') });
    const merged = mergeOriginRecorders([boom, good]);
    expect(merged?.originOf('z')?.api).toBe('g');
    expect(merged?.originOfPromise(1)?.api).toBe('gp');
    expect(() => merged?.adoptPromise('r', 'p')).not.toThrow();
    expect(() => merged?.arm()).not.toThrow();
    expect(() => merged?.stop()).not.toThrow();
    expect(good.adoptPromise).toHaveBeenCalled();
    expect(good.arm).toHaveBeenCalled();
    expect(good.stop).toHaveBeenCalled();
  });
});

describe('installRejectionOrigins — review hardening', () => {
  // A stand-in for Promise whose statics are OWN properties, so freezing it makes them read-only and non-configurable, as under SES.
  const lockable = () => {
    const P = class extends (Native as unknown as new (e: unknown) => object) {};
    for (const key of ['resolve', 'reject', 'all'] as const) {
      Object.defineProperty(P, key, { value: Native[key], writable: true, configurable: true });
    }
    return P as unknown as PromiseConstructor;
  };

  it('stays out when Promise is frozen at install (SES / lockdown): no hook is better than a broken one', () => {
    const P = lockable();
    Object.freeze(P);
    const global = { Promise: P, Error };
    expect(
      installRejectionOrigins({ global, intrinsicPromisePrototype: () => P.prototype }),
    ).toBeUndefined();
    expect(global.Promise).toBe(P);
  });

  it('keeps working when Promise is frozen AFTER install (the get trap may not lie about a read-only property)', () => {
    const P = lockable();
    const global = { Promise: P, Error };
    const { global: g } = install({ intrinsicPromisePrototype: () => P.prototype }, global);
    Object.freeze(g.Promise);
    expect(() => g.Promise.resolve(1)).not.toThrow();
    expect(() => swallow(g.Promise.reject('x'))).not.toThrow();
    expect(() => swallow(g.Promise.all([1]))).not.toThrow();
  });

  it('respects an app that replaced Promise.reject after install (and a spy on it)', () => {
    const P = lockable();
    const { global } = install(
      { intrinsicPromisePrototype: () => P.prototype },
      { Promise: P, Error },
    );
    const custom = vi.fn((r: unknown) => Native.reject(r));
    (global.Promise as unknown as { reject: unknown }).reject = custom;
    swallow(global.Promise.reject('mine') as Promise<unknown>);
    expect(custom).toHaveBeenCalledWith('mine');
  });

  it('a subclass reject is recorded ONCE, at the application call site, not at the SDK wrapper', () => {
    const { recorder, global } = install();
    class Mine extends global.Promise<number> {}
    function appSite(): Promise<never> {
      return Mine.reject('subclass reason');
    }
    swallow(appSite());
    const stack = stackOfOrigin(recorder?.originOf('subclass reason'));
    expect(stack.split('\n')[1]).toContain('appSite');
    expect(stack).not.toContain('rejectWithOrigin');
  });

  it('a second copy of the module does not stack a second proxy', () => {
    const { global } = install();
    const wrapper = global.Promise;
    // a different module instance has a different WeakSet; the marker on the proxy itself is what both see
    expect(
      (wrapper as unknown as Record<symbol, unknown>)[Symbol.for('bugsee.rejectionOrigins')],
    ).toBe(true);
  });

  it('does not read `.stack` of a native Error (V8 formats it lazily; reading it on every rejected Error is the cost)', () => {
    const { recorder, global } = install();
    let reads = 0;
    const err = new Error('lazy');
    Object.defineProperty(err, 'stack', {
      get() {
        reads++;
        return 'Error: lazy\n    at f (a.js:1:1)';
      },
    });
    swallow(global.Promise.reject(err));
    expect(reads).toBe(0);
    expect(recorder?.originOf(err)).toBeUndefined();
  });

  it('still decides by frames for an error-like that is not an Error of this realm', () => {
    const { recorder, global } = install();
    const foreignNoFrames = { name: 'E', message: 'm', stack: 'E: m' };
    swallow(global.Promise.reject(foreignNoFrames));
    expect(recorder?.originOf(foreignNoFrames)).toBeDefined();
    const foreignFrames = { name: 'E', message: 'm', stack: 'E: m\n    at f (a.js:1:1)' };
    swallow(global.Promise.reject(foreignFrames));
    expect(recorder?.originOf(foreignFrames)).toBeUndefined();
  });

  it('reports a failing capture and a frozen global through onError', () => {
    const boom = new Error('capture failed');
    const onError = vi.fn();
    const { global } = install({
      captureStackTrace: () => {
        throw boom;
      },
      onError,
    });
    swallow(global.Promise.reject('x'));
    expect(onError).toHaveBeenCalledWith(boom);
  });
});

describe('installRejectionOrigins — cause chain and statics cache', () => {
  it('walks the cause chain three levels to an OBJECT cause that was recorded', () => {
    const { recorder, global } = install();
    const deep = { code: 'DEEP' };
    swallow(global.Promise.reject(deep));
    const origin = recorder?.originOf(deep);
    expect(origin).toBeDefined();
    expect(recorder?.originOf({ cause: deep })).toBe(origin);
    expect(recorder?.originOf({ cause: { cause: { cause: deep } } })).toBe(origin);
    expect(recorder?.originOf({ cause: { cause: { cause: { cause: deep } } } })).toBeUndefined();
  });

  it('a PRIMITIVE cause ends the walk: equal text is not the same rejection (it would borrow an unrelated call site)', () => {
    const { recorder, global } = install();
    swallow(global.Promise.reject('timeout'));
    swallow(global.Promise.reject(0));
    swallow(global.Promise.reject(false));
    // The rejections themselves are still located by their own reason.
    expect(recorder?.originOf('timeout')).toBeDefined();
    expect(recorder?.originOf(0)).toBeDefined();
    const stripped = new Error('x', { cause: 'timeout' });
    stripped.stack = '';
    for (const value of [
      { message: 'x', cause: 'timeout' },
      stripped,
      { cause: 0 },
      { cause: false },
      { cause: { cause: 'timeout' } },
    ]) {
      expect(recorder?.originOf(value)).toBeUndefined();
    }
  });

  it('a value with NO cause never borrows the origin of a recorded `reject(undefined)` / `reject(null)`', () => {
    const { recorder, global } = install();
    swallow(global.Promise.reject(undefined));
    swallow(global.Promise.reject(null));
    // The rejection whose reason IS undefined / null is still located (its own key).
    expect(recorder?.originOf(undefined)).toBeDefined();
    expect(recorder?.originOf(null)).toBeDefined();
    // Unrelated stackless values: an object without a cause, a TimeoutError-like, an Error, a function, a chain that ends without a cause.
    expect(recorder?.originOf({})).toBeUndefined();
    expect(recorder?.originOf({ name: 'TimeoutError', message: 'timed out' })).toBeUndefined();
    expect(recorder?.originOf(new Error('x'))).toBeUndefined();
    expect(recorder?.originOf(() => undefined)).toBeUndefined();
    expect(recorder?.originOf({ cause: {} })).toBeUndefined();
    // An explicit nullish cause is "no cause" (`new Error(m, { cause: undefined })`), not a reference to the recorded value.
    expect(recorder?.originOf({ cause: undefined })).toBeUndefined();
    expect(recorder?.originOf({ cause: null })).toBeUndefined();
    expect(recorder?.originOf(new Error('x', { cause: undefined }))).toBeUndefined();
  });

  it('a wrapper whose cause IS a recorded OBJECT reason resolves to it', () => {
    const { recorder, global } = install();
    const inner = { code: 'E' };
    swallow(global.Promise.reject(inner));
    expect(recorder?.originOf(new Error('wrapped', { cause: inner }))).toBe(
      recorder?.originOf(inner),
    );
  });

  it('hands out the same forwarded static every time', () => {
    const { global } = install();
    expect(global.Promise.all).toBe(global.Promise.all);
  });
});

describe('installRejectionOrigins — subclasses and engine-made promises', () => {
  it('chaining on a subclass promise does not overwrite the call site with an engine-made record', async () => {
    const { recorder, global } = install();
    class MyP extends global.Promise<unknown> {}
    function appSite(): Promise<unknown> {
      return MyP.reject('chain-x')
        .then((v) => v)
        .then((v) => v);
    }
    const tail = appSite();
    swallow(tail);
    for (let i = 0; i < 10; i++) await Promise.resolve(); // let the chain's microtasks run
    const stack = stackOfOrigin(recorder?.originOf('chain-x'));
    expect(stack).toContain('appSite');
    expect(recorder?.originOfPromise(tail)).toBeUndefined(); // an engine-made promise has no recorded origin of its own
  });

  it('a subclass withResolvers().reject records once, at the app', () => {
    const { recorder, global } = install();
    class MyP extends global.Promise<unknown> {}
    const withResolvers = (
      MyP as unknown as {
        withResolvers: () => { promise: Promise<unknown>; reject(r: unknown): void };
      }
    ).withResolvers;
    expect(withResolvers).toBeDefined();
    const r = withResolvers.call(MyP);
    swallow(r.promise);
    function appSite(): void {
      r.reject('sub-resolvers');
    }
    appSite();
    const stack = stackOfOrigin(recorder?.originOf('sub-resolvers'));
    expect(stack.split('\n')[1]).toContain('appSite');
    expect(stack).not.toContain('rejectResolver');
  });

  it('a subclass constructor that rejects through Promise.reject does not put an engine frame first', () => {
    const { recorder, global } = install();
    class Nested extends global.Promise<unknown> {
      constructor(executor: (a: (v: unknown) => void, b: (r: unknown) => void) => void) {
        super(executor);
        swallow(global.Promise.reject('inner-text'));
      }
    }
    function appSite(): Promise<never> {
      return Nested.reject('outer-text');
    }
    swallow(appSite());
    expect(stackOfOrigin(recorder?.originOf('outer-text')).split('\n')[1]).toContain('appSite');
  });

  it('the forwarded statics keep the name and length of the native ones', () => {
    const { global } = install();
    expect(global.Promise.all.name).toBe('all');
    expect(global.Promise.all.length).toBe(Native.all.length);
    expect(global.Promise.reject.name).toBe('reject');
  });
});

// The hook's construct trap and its executor wrapper sit on the stack of everything an application does inside `new Promise(...)`.
// Bundled into one file with the application, no path tells them apart, so the hook registers its own frame LOCATIONS at install
// (a probe through its own proxy) and a crash frame there is never the user's, never the grouping location.
describe("installRejectionOrigins — the hook's own frames are never the user's", () => {
  const firstUserOf = (error: unknown): string | undefined =>
    (buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson).exception.frames.find(
      (f) => f.user,
    )?.data?.member;

  const memberUser = (error: unknown) =>
    (buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson).exception.frames.map((f) => [
      f.data?.member,
      f.user,
    ]);

  it('an executor the engine cannot call (a class): the TypeError is raised in the hook, the first user frame is the caller', () => {
    const { global } = install();
    class NotCallable {}
    let caught: unknown;
    function appPassesAClass(): void {
      const p = new global.Promise(NotCallable as unknown as () => void);
      p.catch((e: unknown) => {
        caught = e;
      });
    }
    appPassesAClass();
    return Promise.resolve().then(() => {
      expect(caught).toBeInstanceOf(TypeError);
      expect(firstUserOf(caught)).toBe('appPassesAClass');
      const hook = memberUser(caught).filter(
        ([m]) => m === 'instrumented' || m === 'Object.construct',
      );
      expect(hook.length).toBeGreaterThan(0);
      expect(hook.every(([, user]) => user === false)).toBe(true);
    });
  });

  it('an executor that is not a function (new Promise(5)): the native constructor refuses it through the trap, never the user frame', () => {
    const { global } = install();
    let caught: unknown;
    function appPassesANumber(): void {
      try {
        new global.Promise(5 as unknown as () => void);
      } catch (error) {
        caught = error;
      }
    }
    appPassesANumber();
    expect(caught).toBeInstanceOf(TypeError);
    // Never vacuous: the trap's own frame IS on the stack, between the engine's constructor and the application.
    const trap = memberUser(caught).filter(([m]) => m === 'Object.construct');
    expect(trap.length).toBe(1);
    expect(trap.every(([, user]) => user === false)).toBe(true);
    expect(firstUserOf(caught)).toBe('appPassesANumber');
  });

  // The statics the hook forwards (all / allSettled / any / race / resolve / try) and its own `reject` call the native one from one
  // place each: the native refusal of a bad argument is raised right there, above the application's call.
  describe('the forwarded statics and reject', () => {
    function appCallsAll(P: PromiseConstructor): Promise<unknown> {
      return P.all(undefined as never);
    }
    function appCallsRace(P: PromiseConstructor): Promise<unknown> {
      return P.race(5 as never);
    }
    function appCallsAllSettled(P: PromiseConstructor): Promise<unknown> {
      return P.allSettled(null as never);
    }
    function appCallsAny(P: PromiseConstructor): Promise<unknown> {
      return P.any(7 as never);
    }

    it.each([
      ['Promise.all(undefined)', appCallsAll],
      ['Promise.race(5)', appCallsRace],
      ['Promise.allSettled(null)', appCallsAllSettled],
      ['Promise.any(7)', appCallsAny],
    ])('%s: the first user frame is the application call, never the forwarding wrapper', async (_label, call) => {
      const { global } = install();
      const error = await call(global.Promise).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      expect(memberUser(error)).toContainEqual([expect.stringMatching(/all|race|any/i), false]); // the wrapper IS on the stack
      expect(firstUserOf(error)).toBe(call.name);
    });

    it('Promise.reject called without a receiver: the TypeError is raised in the wrapper, the first user frame is the caller', () => {
      const { global } = install();
      let caught: unknown;
      function appCallsRejectUnbound(): void {
        try {
          Reflect.apply(global.Promise.reject, undefined, [new Error('x')]);
        } catch (error) {
          caught = error;
        }
      }
      appCallsRejectUnbound();
      expect(caught).toBeInstanceOf(TypeError);
      expect(firstUserOf(caught)).toBe('appCallsRejectUnbound');
    });

    it('Promise.withResolvers called on a non-constructor: the TypeError is raised in the wrapper, the first user frame is the caller', () => {
      const { global } = install();
      let caught: unknown;
      function appCallsWithResolversUnbound(): void {
        try {
          Reflect.apply(
            (global.Promise as unknown as { withResolvers: () => unknown }).withResolvers,
            5,
            [],
          );
        } catch (error) {
          caught = error;
        }
      }
      appCallsWithResolversUnbound();
      expect(caught).toBeInstanceOf(TypeError);
      expect(firstUserOf(caught)).toBe('appCallsWithResolversUnbound');
    });

    it("a withResolvers reject whose native function throws: the resolver wrapper is never the user's frame", () => {
      // The engine's own resolver never throws; one that does (an exhausted stack, an engine quirk) is raised in the wrapper.
      function withResolvers(this: PromiseConstructor) {
        const resolvers = (
          Native as unknown as {
            withResolvers(this: unknown): { promise: Promise<unknown>; resolve(v: unknown): void };
          }
        ).withResolvers.call(this);
        return {
          promise: resolvers.promise,
          resolve: resolvers.resolve,
          reject: () => {
            throw new RangeError('resolver refused');
          },
        };
      }
      const throwing = new Proxy(Native, {
        get: (t, k, r) => (k === 'withResolvers' ? withResolvers : Reflect.get(t, k, r)),
      });
      const { global } = install({}, { Promise: throwing, Error });
      const r = (
        global.Promise as unknown as { withResolvers: () => { reject(e: unknown): void } }
      ).withResolvers();
      let caught: unknown;
      function appRejectsAResolver(): void {
        try {
          r.reject(new Error('x'));
        } catch (error) {
          caught = error;
        }
      }
      appRejectsAResolver();
      expect(caught).toBeInstanceOf(RangeError);
      const members = memberUser(caught);
      expect(members).toContainEqual([expect.stringMatching(/rejectResolver/), false]);
      expect(members).toContainEqual(['appRejectsAResolver', true]);
    });

    it("p.catch(Promise.reject): the engine calls the wrapper; no frame of the hook is the user's", async () => {
      const { global } = install();
      const error = await global.Promise.reject(new Error('first'))
        .catch(global.Promise.reject)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      const frames = (buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson).exception
        .frames;
      const hook = frames.filter((f) => /rejection-origin\.ts/.test(f.trace));
      expect(hook.length, JSON.stringify(frames)).toBeGreaterThan(0); // never vacuous: the wrapper IS on the stack
      expect(
        hook.every((f) => f.user === false),
        JSON.stringify(frames),
      ).toBe(true);
    });
  });

  it('an error thrown in the application executor: the executor stays the first user frame', () => {
    const { global } = install();
    let caught: unknown;
    function appExecutor(): void {
      throw new Error('in executor');
    }
    new global.Promise(appExecutor).catch((e: unknown) => {
      caught = e;
    });
    return Promise.resolve().then(() => {
      expect(firstUserOf(caught)).toBe('appExecutor');
    });
  });

  it("an Error made in an ordinary executor of the GLOBAL Promise is the user's all the way: only the hook's locations are registered", () => {
    install();
    let made: unknown;
    function appMakes(): void {
      new Promise<void>((resolve) => {
        made = new Error('x');
        resolve();
      });
    }
    appMakes();
    const frames = memberUser(made);
    expect(frames[0]?.[1]).toBe(true); // the executor itself
    expect(frames).toContainEqual(['appMakes', true]);
  });
});

// Under zone.js the global Promise is ZoneAwarePromise: it cannot be wrapped (`Zone.assertZonePatched()` compares it), so the call site
// is read from zone.js's own record of an unhandled rejection (the Error it builds at the rejecting call; issue #634).
describe('installRejectionOrigins — a wrapped Promise`s origin does not claim to lead framework frames', () => {
  it('stackless is unset (an adapter`s or logException`s own frames keep leading)', () => {
    const { recorder, global } = install();
    swallow(global.Promise.reject('stackless text'));
    expect(recorder?.originOf('stackless text')?.stackless).toBeUndefined();
  });
});

describe('installRejectionOrigins — under zone.js', () => {
  const zoneGlobal = () => {
    const fake = fakeZone();
    const global = fake.global as unknown as { Promise: PromiseConstructor; Zone: object };
    return { ...fake, global };
  };
  const appRejects = (P: typeof Promise, reason: unknown): object =>
    P.reject(reason) as unknown as object;
  const frames = (origin: { holder: { stack?: string } } | undefined): string[] =>
    (origin?.holder.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));

  it('installs without replacing the Promise, and says so', () => {
    const { global } = zoneGlobal();
    const before = global.Promise;
    const onError = vi.fn();
    const recorder = installRejectionOrigins({ global, onError });
    expect(recorder).toBeDefined();
    installed.push(recorder as { stop(): void });
    expect(global.Promise).toBe(before);
    expect(recorder?.installed).toEqual(['Promise (zone.js)']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('locates a primitive reason at the app call, and the promise it was raised on', () => {
    const { global } = zoneGlobal();
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const promise = appRejects(global.Promise, 'zone string');
    const origin = recorder.originOf('zone string');
    expect(origin?.api).toBe('Promise');
    expect(origin?.skip).toBe(0);
    expect(origin?.stackless).toBeUndefined(); // until zone.js drains it (below)
    expect(frames(origin)[0]).toMatch(/appRejects/);
    expect(recorder.originOfPromise(promise)).toBe(origin);
    expect(recorder.originOf('another string')).toBeUndefined();
  });

  it('leads framework frames only once zone.js DRAINED the rejection; a handled one never does', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    appRejects(fake.global.Promise, 'drained-text');
    appRejects(fake.global.Promise, 'handled-text');
    // a handler was attached meanwhile: zone.js removes the entry (splice) and never drains it
    fake.list.splice(1, 1);
    expect(recorder.originOf('drained-text')?.stackless).toBeUndefined();
    fake.list.shift();
    expect(recorder.originOf('drained-text')?.stackless).toBe(true);
    expect(recorder.originOf('handled-text')?.stackless).toBeUndefined();
  });

  it('draining an entry of a promise it lent an origin to marks that origin (the object reason, by promise)', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const reason = { code: 3 };
    appRejects(fake.global.Promise, reason);
    fake.list.shift();
    expect(recorder.originOf(reason)?.stackless).toBe(true);
  });

  it('draining marks the origin OF THAT PROMISE, not whatever the same text was last recorded at', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const a = appRejects(fake.global.Promise, 'same');
    appRejects(fake.global.Promise, 'same'); // the newest site of the text
    fake.list.shift(); // the first entry
    expect(recorder.originOfPromise(a)?.stackless).toBe(true);
    expect(recorder.originOf('same')?.stackless).toBeUndefined();
  });

  it('a chain whose first link was handled: draining its LAST link (no promise of ours) confirms the reason`s origin', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    appRejects(fake.global.Promise, 'chain-text');
    fake.list.splice(0, 1); // the first link got a `.then`: zone.js removed it
    return fake.drainReject('chain-text').then(() => {
      fake.list.shift();
      expect(recorder.originOf('chain-text')?.stackless).toBe(true);
    });
  });

  it('an entry with no promise of ours still confirms the reason`s origin (lookup by reason)', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    appRejects(fake.global.Promise, 'by-reason');
    fake.list.splice(0, 1);
    fake.list.push({ rejection: 'by-reason', promise: undefined, stack: '' } as never);
    fake.list.shift();
    expect(recorder.originOf('by-reason')?.stackless).toBe(true);
  });

  it('draining something nobody recorded is harmless', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    fake.list.push({ rejection: 'unrecorded', promise: undefined, stack: '' } as never);
    expect(() => fake.list.shift()).not.toThrow();
    expect(recorder.originOf('unrecorded')).toBeUndefined();
  });

  it('locates an object reason by identity, and a primitive null', () => {
    const { global } = zoneGlobal();
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const reason = { code: 7 };
    appRejects(global.Promise, reason);
    appRejects(global.Promise, null);
    expect(frames(recorder.originOf(reason))[0]).toMatch(/appRejects/);
    expect(frames(recorder.originOf(null))[0]).toMatch(/appRejects/);
    expect(recorder.originOf({ code: 7 })).toBeUndefined();
  });

  it('a later link of a chain (zone.js`s own drain, no app frame) does not replace the application`s record', () => {
    const fake = zoneGlobal();
    const { global } = fake;
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const first = appRejects(global.Promise, 'chained');
    const before = recorder.originOf('chained');
    return fake.drainReject('chained').then((derived) => {
      expect(recorder.originOf('chained')).toBe(before);
      expect(recorder.originOfPromise(derived)).toBe(before);
      expect(recorder.originOfPromise(first)).toBe(before);
    });
  });

  it('a derived link of an OBJECT reason is no new record either', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const reason = { a: 1 };
    appRejects(fake.global.Promise, reason);
    const before = recorder.originOf(reason);
    return fake.drainReject(reason).then(() => {
      expect(recorder.originOf(reason)).toBe(before);
    });
  });

  it('a stack with no call site leaves a repeated primitive`s record alone', () => {
    const fake = zoneGlobal();
    const recorder = installRejectionOrigins({ global: fake.global }) as AsyncOriginRecorder;
    installed.push(recorder);
    return fake.drainReject('nothing').then(() => {
      expect(recorder.originOf('nothing')).toBeUndefined();
    });
  });

  it('the NEWEST call site of a repeated primitive wins (as on a wrapped Promise)', () => {
    const { global } = zoneGlobal();
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    installed.push(recorder);
    function siteA(): void {
      appRejects(global.Promise, null);
    }
    function siteB(): void {
      appRejects(global.Promise, null);
    }
    siteA();
    siteB();
    expect(frames(recorder.originOf(null)).join('\n')).toMatch(/siteB/);
  });

  it('a primitive`s stack is read at once (the ring is not weak, the zone.js Error must not be kept)', () => {
    const { global, list } = zoneGlobal();
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    installed.push(recorder);
    appRejects(global.Promise, 'eager');
    (list[0] as { stack?: string }).stack = 'changed after the rejection';
    expect(recorder.originOf('eager')?.holder.stack).toMatch(/appRejects/);
  });

  it('does not record a reason that already carries its own frames', () => {
    const { global } = zoneGlobal();
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const withStack = { stack: 'Error\n    at somewhere (app.js:1:1)' };
    appRejects(global.Promise, withStack);
    appRejects(global.Promise, new Error('real error'));
    expect(recorder.originOf(withStack)).toBeUndefined();
  });

  it('adoptPromise links an event`s promise origin to its reason, as for a wrapped Promise', () => {
    const { global } = zoneGlobal();
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    installed.push(recorder);
    const promise = appRejects(global.Promise, 'adopted');
    const other = { code: 1 };
    recorder.adoptPromise(other, promise);
    expect(recorder.originOf(other)).toBe(recorder.originOfPromise(promise));
  });

  it('stop() hands zone.js its array back untouched and records nothing afterwards', () => {
    const { global, list } = zoneGlobal();
    const recorder = installRejectionOrigins({ global }) as AsyncOriginRecorder;
    recorder.stop();
    expect(Object.hasOwn(list, 'push')).toBe(false);
    appRejects(global.Promise, 'late');
    expect(recorder.originOf('late')).toBeUndefined();
    expect(list).toHaveLength(1);
  });

  it('stays out when Zone has no record on the Promise (not zone.js`s own Promise)', () => {
    const { global } = zoneGlobal();
    delete (global.Promise as unknown as Record<string, unknown>)
      .__zone_symbol__uncaughtPromiseErrors;
    expect(installRejectionOrigins({ global })).toBeUndefined();
  });
});
