import { describe, expect, it, vi } from 'vitest';
import {
  hookZoneUncaughtRejections,
  type ZoneHookOptions,
  type ZoneUncaught,
} from './rejection-origin-zone';

// A faithful model of zone.js's `ZoneAwarePromise` (0.8 - 0.16): `Promise` is NOT the engine's, `Zone.__symbol__` builds the key
// `uncaughtPromiseErrors` is stored under ON the Promise, and a rejection that nothing has handled yet makes zone.js build
// `new Error('Uncaught (in promise): ...')` AT THE CALL (so its stack holds the rejecting call site) and `push` it onto that list.
const KEY = '__zone_symbol__uncaughtPromiseErrors';

interface Fake {
  global: { Promise: FakePromise; Zone: { __symbol__(name: string): string } };
  list: ZoneUncaught[];
  drain(): ZoneUncaught[];
}
interface FakePromise {
  new (executor: (resolve: (v: unknown) => void, reject: (r: unknown) => void) => void): object;
  reject(reason: unknown): object;
  [key: string]: unknown;
}

function fakeZone(
  prefix = '__zone_symbol__',
  reshape?: (stack: string) => string,
  instrument?: (error: Error) => void,
): Fake {
  const list: ZoneUncaught[] = [];
  const settle = (promise: object, reason: unknown): void => {
    // Defined as a function of its own: its frame is "zone.js's resolvePromise" at a FIXED position, as in the real library.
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
  const onceWrapper = (fn: (v: unknown) => void) => (v: unknown) => fn(v);
  class ZoneAwarePromise {
    constructor(executor?: (resolve: (v: unknown) => void, reject: (r: unknown) => void) => void) {
      executor?.(
        onceWrapper(() => undefined),
        onceWrapper((r) => resolveRejected(this, r)),
      );
    }
    static reject(reason: unknown): object {
      return resolveRejected(new ZoneAwarePromise(), reason);
    }
  }
  // zone.js's `Zone` is a CLASS: a function with statics
  const Zone = Object.assign(function Zone() {}, {
    __symbol__: (name: string) => `${prefix}${name}`,
  });
  (ZoneAwarePromise as unknown as Record<string, unknown>)[
    Zone.__symbol__('uncaughtPromiseErrors')
  ] = list;
  return {
    global: { Promise: ZoneAwarePromise as unknown as FakePromise, Zone },
    list,
    drain: () => list.splice(0),
  };
}

const stackless = { hasFrames: (s: string) => /^\s*at\s|@\S+:\d+:\d+/m.test(s) };

const base = (fake: Fake): ZoneHookOptions => ({
  global: fake.global,
  Native: fake.global.Promise as unknown as PromiseConstructor,
  hasFrames: stackless.hasFrames,
  onUnhandled: () => undefined,
});

function hook(fake: Fake, extra: Partial<ZoneHookOptions> = {}) {
  const seen: Array<{ reason: unknown; promise: unknown; stack: string | undefined }> = [];
  const result = hookZoneUncaughtRejections({
    ...base(fake),
    ...extra,
    onUnhandled: (reason, promise, holder) => seen.push({ reason, promise, stack: holder.stack }),
  });
  return { result, seen };
}

// An app function, so a stack names a call site that is NOT zone's.
function appRejectsFromExecutor(P: FakePromise, reason: unknown): void {
  void new P(function appExecutor(_res, rej) {
    rej(reason);
  });
}
function appRejectsStatically(P: FakePromise, reason: unknown): void {
  void P.reject(reason);
}

describe('hookZoneUncaughtRejections', () => {
  it('reports an executor reject with the APP frame first (zone.js`s own frames are cut off)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    expect(result).toBeDefined();
    appRejectsFromExecutor(fake.global.Promise, 'x');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.reason).toBe('x');
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    expect(frames[0]).toMatch(/appExecutor/);
    // the constructor frame zone.js has BETWEEN the executor and its caller is cut too
    expect(frames[1]).toMatch(/appRejectsFromExecutor/);
    expect(seen[0]?.stack).not.toMatch(/ZoneAwarePromise/);
    expect(seen[0]?.stack).not.toMatch(/resolveRejected|settle|onceWrapper/);
    result?.stop();
  });

  it('reports a static Promise.reject the same way, and hands the promise over', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    appRejectsStatically(fake.global.Promise, null);
    expect(seen[0]?.reason).toBeNull();
    expect(typeof seen[0]?.promise).toBe('object');
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    expect(frames[0]).toMatch(/appRejectsStatically/);
    result?.stop();
  });

  it('does not report the install-time probe, and the probe never reaches the list zone.js drains', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    expect(seen).toEqual([]);
    expect(fake.list).toEqual([]);
    result?.stop();
  });

  it('keeps zone.js working: an entry is still pushed (and the push returns the new length), so zone.js reports it as before', () => {
    const fake = fakeZone();
    const { result } = hook(fake);
    appRejectsStatically(fake.global.Promise, 'y');
    expect(fake.list).toHaveLength(1);
    expect(fake.list[0]?.rejection).toBe('y');
    expect(fake.list.push({ rejection: 1 } as ZoneUncaught)).toBe(2);
    result?.stop();
  });

  it('does not replace Promise (Zone.assertZonePatched compares it) or touch its prototype', () => {
    const fake = fakeZone();
    const before = fake.global.Promise;
    const proto = Object.getOwnPropertyNames(before.prototype);
    const { result } = hook(fake);
    expect(fake.global.Promise).toBe(before);
    expect(Object.getOwnPropertyNames(before.prototype)).toEqual(proto);
    result?.stop();
  });

  it('honours a custom zone symbol prefix (Zone.__symbol__ is asked, not assumed)', () => {
    const fake = fakeZone('__Zone_custom_');
    const { result, seen } = hook(fake);
    expect(result).toBeDefined();
    appRejectsStatically(fake.global.Promise, 'z');
    expect(seen).toHaveLength(1);
    result?.stop();
  });

  it('stops: the original push is back, and nothing is reported afterwards', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    result?.stop();
    expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    appRejectsStatically(fake.global.Promise, 'after');
    expect(seen).toEqual([]);
    expect(fake.list).toHaveLength(1);
  });

  it('on stop leaves a push another patcher chained over it (and goes quiet)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    const ours = fake.list.push;
    const other = function (this: unknown, ...items: ZoneUncaught[]): number {
      return ours.apply(this as ZoneUncaught[], items);
    };
    fake.list.push = other;
    result?.stop();
    expect(fake.list.push).toBe(other);
    appRejectsStatically(fake.global.Promise, 'quiet');
    expect(seen).toEqual([]);
    expect(fake.list).toHaveLength(1);
  });

  it('chains over a push that is already an own property (a second copy of the SDK) and restores it', () => {
    const fake = fakeZone();
    const prior = vi.fn(function (this: ZoneUncaught[], ...items: ZoneUncaught[]) {
      return Array.prototype.push.apply(this, items);
    });
    fake.list.push = prior;
    const { result, seen } = hook(fake);
    appRejectsStatically(fake.global.Promise, 'chained');
    expect(seen).toHaveLength(1);
    expect(prior).toHaveBeenCalled();
    result?.stop();
    expect(fake.list.push).toBe(prior);
  });

  it('never breaks zone.js when the report callback throws: the entry is still pushed, the failure goes to onError', () => {
    const fake = fakeZone();
    const onError = vi.fn();
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onUnhandled: (reason) => {
        if (reason === 'boom') throw new Error('callback failed');
      },
      onError,
    });
    expect(result).toBeDefined();
    appRejectsStatically(fake.global.Promise, 'boom');
    expect(fake.list).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    result?.stop();
  });

  it('reads the stack lazily, once: nothing is formatted until the holder is asked, and never twice', () => {
    let reads = 0;
    let counting = false;
    const fake = fakeZone('__zone_symbol__', undefined, (error) => {
      if (!counting) return;
      const text = error.stack;
      Object.defineProperty(error, 'stack', {
        get: () => {
          reads++;
          return text;
        },
        configurable: true,
      });
    });
    let holder: { stack?: string } | undefined;
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onUnhandled: (_r, _p, h) => {
        holder = h;
      },
    });
    counting = true; // after the install probe
    appRejectsStatically(fake.global.Promise, 'lazy');
    expect(reads).toBe(0);
    expect(typeof holder?.stack).toBe('string');
    expect(typeof holder?.stack).toBe('string');
    expect(reads).toBe(1);
    result?.stop();
  });

  it('a stack that cannot be read is no stack (never a throw into the report)', () => {
    const fake = fakeZone();
    let broken = false;
    let holder: { stack?: string } | undefined;
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      hasFrames: (line) => {
        if (broken) throw new Error('hostile parser');
        return stackless.hasFrames(line);
      },
      onUnhandled: (_r, _p, h) => {
        holder = h;
      },
    });
    appRejectsStatically(fake.global.Promise, 'unreadable');
    broken = true;
    expect(holder?.stack).toBeUndefined();
    result?.stop();
  });

  it('answers the same stack on every read and lets the error go after the first', () => {
    const fake = fakeZone();
    let holder: { stack?: string } | undefined;
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onUnhandled: (_r, _p, h) => {
        holder = h;
      },
    });
    appRejectsStatically(fake.global.Promise, 'twice');
    const first = holder?.stack;
    expect(typeof first).toBe('string');
    (fake.list[0] as ZoneUncaught).stack = 'changed afterwards';
    expect(holder?.stack).toBe(first);
    result?.stop();
  });

  describe('stays out', () => {
    it('without a Zone global', () => {
      const fake = fakeZone();
      expect(
        hook({ ...fake, global: { Promise: fake.global.Promise } as never }).result,
      ).toBeUndefined();
    });

    it('when Zone has no __symbol__', () => {
      const fake = fakeZone();
      const global = { Promise: fake.global.Promise, Zone: {} };
      expect(hook({ ...fake, global } as never).result).toBeUndefined();
    });

    it('when Zone.__symbol__ does not answer a string key', () => {
      const fake = fakeZone();
      const global = { Promise: fake.global.Promise, Zone: { __symbol__: () => 42 } };
      expect(hook({ ...fake, global } as never).result).toBeUndefined();
    });

    it('when the Promise carries no list (a polyfill replaced zone`s Promise: not zone`s)', () => {
      const fake = fakeZone();
      delete (fake.global.Promise as unknown as Record<string, unknown>)[KEY];
      expect(hook(fake).result).toBeUndefined();
    });

    it('when the list is not an array', () => {
      const fake = fakeZone();
      (fake.global.Promise as unknown as Record<string, unknown>)[KEY] = {};
      expect(hook(fake).result).toBeUndefined();
    });

    it('when the probe yields no frames: zone.js`s own frames could not be told from the app`s (restoring the list)', () => {
      const fake = fakeZone();
      const result = hookZoneUncaughtRejections({
        ...base(fake),
        hasFrames: () => false,
        onUnhandled: () => undefined,
      });
      expect(result).toBeUndefined();
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });

    it('when zone.js never pushes the probe (a version that behaves differently), restoring the list', () => {
      const fake = fakeZone();
      const silent = class {
        constructor(executor?: (a: () => void, b: () => void) => void) {
          executor?.(
            () => undefined,
            () => undefined,
          );
        }
        static reject(): object {
          return {};
        }
      };
      Object.assign(silent, { [KEY]: fake.list });
      const result = hookZoneUncaughtRejections({
        global: fake.global,
        Native: silent as unknown as PromiseConstructor,
        hasFrames: stackless.hasFrames,
        onUnhandled: () => undefined,
      });
      expect(result).toBeUndefined();
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });

    it('a failing probe with no onError given is silent (the hook just stays out)', () => {
      const fake = fakeZone();
      const failing = class {
        constructor() {
          throw new Error('no construct');
        }
      };
      Object.assign(failing, { [KEY]: fake.list });
      expect(
        hookZoneUncaughtRejections({
          ...base(fake),
          Native: failing as unknown as PromiseConstructor,
        }),
      ).toBeUndefined();
    });

    it('when only the static probe can be read (the executor path pushes nothing)', () => {
      const fake = fakeZone();
      const half = class {
        constructor(executor?: (a: () => void, b: () => void) => void) {
          executor?.(
            () => undefined,
            () => undefined,
          );
        }
        static reject(reason: unknown): object {
          return fake.global.Promise.reject(reason);
        }
      };
      Object.assign(half, { [KEY]: fake.list });
      expect(
        hookZoneUncaughtRejections({
          ...base(fake),
          Native: half as unknown as PromiseConstructor,
        }),
      ).toBeUndefined();
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });

    it('when the probe throws, reporting through onError and restoring the list', () => {
      const fake = fakeZone();
      const failing = class extends (fake.global.Promise as unknown as new () => object) {
        constructor() {
          super();
          throw new Error('no construct');
        }
      };
      Object.assign(failing, { [KEY]: fake.list });
      const onError = vi.fn();
      const result = hookZoneUncaughtRejections({
        global: fake.global,
        Native: failing as unknown as PromiseConstructor,
        hasFrames: stackless.hasFrames,
        onUnhandled: () => undefined,
        onError,
      });
      expect(result).toBeUndefined();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });
  });

  it('cuts a V8 header of several lines (the message carries the reason`s own text) without taking a fake frame from it', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    const reason = { toString: () => 'text\n    at fake (evil.js:1:1)' };
    appRejectsStatically(fake.global.Promise, reason);
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    expect(frames[0]).toMatch(/appRejectsStatically/);
    expect(seen[0]?.stack).not.toContain('evil.js');
    result?.stop();
  });

  it('on an engine whose stack has no header (Firefox, Safari: `fn@url:line:col`) it cuts zone frames the same way', () => {
    const toFirefox = (stack: string): string =>
      stack
        .split('\n')
        .filter((l) => /^\s*at\s/.test(l))
        .map((l) => {
          const m = /^\s*at\s+(?:(.*?)\s+\()?(.*?)\)?$/.exec(l);
          return `${m?.[1] ?? ''}@${m?.[2] ?? ''}`;
        })
        .join('\n');
    const fake = fakeZone('__zone_symbol__', toFirefox);
    const { result, seen } = hook(fake, { currentStack: () => toFirefox(new Error().stack ?? '') });
    expect(result).toBeDefined();
    appRejectsStatically(fake.global.Promise, 'ff');
    const lines = (seen[0]?.stack ?? '').split('\n');
    expect(lines[0]).toMatch(/^appRejectsStatically@/);
    expect(seen[0]?.stack).not.toMatch(/resolveRejected|settle|onceWrapper/);
    result?.stop();
  });
});
