import { afterEach, describe, expect, it, vi } from 'vitest';

// The brand checks run with `Error.stackTraceLimit` at 0 (a throw is then cheap). That is only observable INSIDE a check, so the four `valueOf`
// intrinsics are replaced by ones that record the limit they run under, then call the real method.
const seen = vi.hoisted(() => ({
  limits: [] as unknown[],
  brands: [] as string[],
  // run inside every brand check, i.e. inside the silenced region
  onCheck: undefined as (() => void) | undefined,
  // the real Error, taken before any test replaces `globalThis.Error`
  RealError: Error as unknown as { stackTraceLimit: unknown },
}));
vi.mock('./intrinsics', async (importOriginal) => {
  const real = await importOriginal<typeof import('./intrinsics')>();
  const spy = (brand: string, original: (this: object) => unknown) =>
    function (this: object): unknown {
      seen.limits.push(seen.RealError.stackTraceLimit);
      seen.brands.push(brand);
      seen.onCheck?.();
      return Reflect.apply(original, this, []);
    };
  return {
    ...real,
    StringPrototypeValueOf: spy('String', real.StringPrototypeValueOf),
    NumberPrototypeValueOf: spy('Number', real.NumberPrototypeValueOf),
    BooleanPrototypeValueOf: spy('Boolean', real.BooleanPrototypeValueOf),
    BigIntPrototypeValueOf: spy('BigInt', real.BigIntPrototypeValueOf),
  };
});

import { jsonSafeStringify } from './json-safe-stringify';

const E = Error as unknown as { stackTraceLimit: unknown };
const original = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
const restore = (): void => {
  delete (Error as unknown as Record<string, unknown>).stackTraceLimit;
  if (original) Object.defineProperty(Error, 'stackTraceLimit', original);
  seen.limits.length = 0;
  seen.brands.length = 0;
};
const define = (d: PropertyDescriptor): void => {
  delete (Error as unknown as Record<string, unknown>).stackTraceLimit;
  Object.defineProperty(Error, 'stackTraceLimit', d);
  seen.limits.length = 0;
  seen.brands.length = 0;
};
const data = (value: unknown): PropertyDescriptor => ({
  value,
  writable: true,
  configurable: true,
  enumerable: true,
});
/** A value that makes every brand check run: a plain object, an empty one, and a wide Number wrapper (String check, BigInt check, Number / Boolean checks). */
const everyCheck = (): unknown => {
  const wide = new Number(1) as unknown as Record<string, unknown>;
  for (let i = 0; i < 105; i++) wide[`k${i}`] = i;
  return { plain: { a: 1 }, empty: {}, wide, s: new String('x') };
};

describe('Error.stackTraceLimit around the brand checks', () => {
  afterEach(() => {
    seen.onCheck = undefined;
    restore();
  });

  it.each([
    10,
    7,
    Number.POSITIVE_INFINITY,
  ])('a check runs under limit 0 and the original %s comes back', (limit) => {
    define(data(limit));
    jsonSafeStringify(everyCheck());
    expect(seen.limits.length).toBeGreaterThan(3);
    expect(new Set(seen.limits)).toEqual(new Set([0]));
    expect(E.stackTraceLimit).toBe(limit);
  });

  it('every one of the four brand checks runs silenced', () => {
    define(data(10));
    const repeated = new Boolean(true);
    const wide = new Number(1) as unknown as Record<string, unknown>;
    for (let i = 0; i < 105; i++) wide[`k${i}`] = i;
    // a plain object (String), an empty one (String, BigInt), a repeated Boolean and a wide Number wrapper (Number, Boolean)
    jsonSafeStringify({ plain: { a: 1 }, empty: {}, r1: repeated, r2: repeated, wide });
    expect(new Set(seen.brands)).toEqual(new Set(['String', 'BigInt', 'Number', 'Boolean']));
    expect(seen.limits).toHaveLength(seen.brands.length);
    expect(new Set(seen.limits)).toEqual(new Set([0]));
    expect(E.stackTraceLimit).toBe(10);
  });

  it('a plain object costs one failing brand check, an empty one two', () => {
    define(data(10));
    jsonSafeStringify({ a: { b: 1 }, c: [{ d: 2 }, { e: 3 }] });
    // the root, `a`, and the two array items (the array itself is not asked)
    expect(seen.brands).toEqual(['String', 'String', 'String', 'String']);
    seen.brands.length = 0;
    jsonSafeStringify([{}]);
    expect(seen.brands).toEqual(['String', 'BigInt']);
  });

  it('a keyed BigInt wrapper stays unserializable, as JSON.stringify throws on it', () => {
    expect(() => JSON.stringify(Object.assign(Object(1n), { x: 1 }))).toThrow(TypeError);
    expect(jsonSafeStringify({ a: Object.assign(Object(1n), { x: 1 }), b: 2 })).toBe(
      '"[Unserializable]"',
    );
  });

  it('a repeated BigInt wrapper is bounded like a string', () => {
    const w = Object(10n ** 9000n);
    const out = JSON.parse(jsonSafeStringify([w, w])) as string[];
    expect(out[0]?.endsWith('…[Truncated]')).toBe(true);
    expect(out[1]?.endsWith('…[Truncated]')).toBe(true);
    expect(out[1]?.length).toBeLessThan(9000);
  });

  it('the Error taken at load is used: a replaced global Error is never touched', () => {
    define(data(10));
    const traps: string[] = [];
    const Replacement = new Proxy(seen.RealError as unknown as object, {
      get: (t, k, r) => (traps.push(`get ${String(k)}`), Reflect.get(t, k, r)),
      set: (t, k, v, r) => (traps.push(`set ${String(k)}`), Reflect.set(t, k, v, r)),
      getOwnPropertyDescriptor: (t, k) => (
        traps.push(`gopd ${String(k)}`), Reflect.getOwnPropertyDescriptor(t, k)
      ),
    });
    const globals = globalThis as unknown as { Error: unknown };
    const RealError = globals.Error;
    globals.Error = Replacement;
    try {
      jsonSafeStringify({ plain: { a: 1 }, s: new String('z') });
    } finally {
      globals.Error = RealError;
    }
    expect(traps).toEqual([]);
    expect(new Set(seen.limits)).toEqual(new Set([0]));
  });

  describe('with the array iterator patched by the application', () => {
    type Next = (this: Iterator<unknown>) => IteratorResult<unknown>;
    const iteratorProto = Object.getPrototypeOf([][Symbol.iterator]()) as { next: Next };
    const arrayProto = Array.prototype as unknown as Record<symbol, unknown>;

    it('no patchable iterator runs while the limit is 0', () => {
      define(data(10));
      const insideRegion: string[] = [];
      const realIterator = arrayProto[Symbol.iterator] as () => Iterator<unknown>;
      const realNext = iteratorProto.next;
      arrayProto[Symbol.iterator] = function (this: unknown[]) {
        if (seen.RealError.stackTraceLimit === 0) insideRegion.push('iterator');
        return realIterator.call(this);
      };
      iteratorProto.next = function (this: Iterator<unknown>) {
        if (seen.RealError.stackTraceLimit === 0) insideRegion.push('next');
        return realNext.call(this);
      };
      try {
        jsonSafeStringify({
          plain: { a: 1 },
          empty: {},
          s: new String('z'),
          r: [new Number(1), new Number(1)],
        });
      } finally {
        arrayProto[Symbol.iterator] = realIterator;
        iteratorProto.next = realNext;
      }
      expect(seen.limits.length).toBeGreaterThan(3);
      expect(insideRegion).toEqual([]);
    });

    it('an ordinary run leaves the limit as it was and the output unchanged under a patched iterator', () => {
      define(data(10));
      expect(jsonSafeStringify({ plain: { a: 1 }, s: new String('z') })).toBe(
        '{"plain":{"a":1},"s":"z"}',
      );
      expect(E.stackTraceLimit).toBe(10);
    });
  });

  it.each([
    undefined,
    null,
    'abc',
    -1,
    Number.NaN,
  ])('a %s original is restored exactly', (value) => {
    define(data(value));
    jsonSafeStringify({ o: { a: 1 }, s: new String('z') });
    expect(Object.is(E.stackTraceLimit, value)).toBe(true);
    expect(new Set(seen.limits)).toEqual(new Set([0]));
  });

  it('a read-only limit is left alone (the checks run under it, unchanged)', () => {
    define({ value: 9, writable: false, configurable: true });
    expect(jsonSafeStringify({ o: { a: 1 }, s: new String('z') })).toBe('{"o":{"a":1},"s":"z"}');
    expect(new Set(seen.limits)).toEqual(new Set([9]));
    expect(E.stackTraceLimit).toBe(9);
  });

  it('an accessor limit is never read, written or replaced', () => {
    const calls: string[] = [];
    define({
      configurable: true,
      get: () => (calls.push('get'), 10),
      set: (v: unknown) => void calls.push(`set ${String(v)}`),
    });
    expect(jsonSafeStringify({ o: { a: 1 }, s: new String('z') })).toBe('{"o":{"a":1},"s":"z"}');
    // only the test's own recording read (one per check) touched it: the serializer never read or wrote it
    expect(calls.filter((c) => c !== 'get')).toEqual([]);
    expect(calls).toHaveLength(seen.limits.length);
    expect(Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')?.get).toBeDefined();
  });

  it('a limit that user code makes read-only inside the region is restored, not left at 0, and throws nothing', () => {
    define(data(10));
    seen.onCheck = () => {
      if (seen.RealError.stackTraceLimit === 0) {
        Object.defineProperty(Error, 'stackTraceLimit', { writable: false });
      }
    };
    expect(jsonSafeStringify({ plain: { a: 1 }, s: new String('z') })).toBe(
      '{"plain":{"a":1},"s":"z"}',
    );
    expect(E.stackTraceLimit).toBe(10);
    // the redefinition changed only the value: the property is still read-only, and nothing else about it moved
    expect(Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')).toEqual({
      value: 10,
      writable: false,
      enumerable: true,
      configurable: true,
    });
  });

  it('a limit that user code deletes inside the region comes back in the native shape (a plain writable, configurable, enumerable property)', () => {
    define(data(10));
    seen.onCheck = () => {
      delete (Error as unknown as Record<string, unknown>).stackTraceLimit;
    };
    expect(jsonSafeStringify({ plain: { a: 1 }, s: new String('z') })).toBe(
      '{"plain":{"a":1},"s":"z"}',
    );
    expect(Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')).toEqual({
      value: 10,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  it('a limit that is absent stays absent', () => {
    delete (Error as unknown as Record<string, unknown>).stackTraceLimit;
    seen.limits.length = 0;
    expect(jsonSafeStringify({ o: { a: 1 }, s: new String('z') })).toBe('{"o":{"a":1},"s":"z"}');
    expect(Object.hasOwn(Error, 'stackTraceLimit')).toBe(false);
  });

  it('an accessor installed mid-walk by an application getter is not invoked afterwards', () => {
    define(data(10));
    const calls: string[] = [];
    const installer = {
      get f(): number {
        Object.defineProperty(Error, 'stackTraceLimit', {
          configurable: true,
          get: () => (calls.push('get'), 10),
          set: (v: unknown) => void calls.push(`set ${String(v)}`),
        });
        return 1;
      },
    };
    const mark = seen.limits.length;
    expect(
      jsonSafeStringify({
        installer,
        o: { a: 1 },
        s: new String('z'),
        n: [new Number(1), new Number(1)],
      }),
    ).toBe('{"installer":{"f":1},"o":{"a":1},"s":"z","n":[1,1]}');
    expect(seen.limits.length).toBeGreaterThan(mark);
    // the checks after the install saw the accessor's value through the mock's own read only: the serializer itself never touched it
    expect(calls.filter((c) => c.startsWith('set'))).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')?.set).toBeDefined();
  });

  it('a limit deleted mid-walk is not recreated', () => {
    define(data(10));
    const deleter = {
      get f(): number {
        delete (Error as unknown as Record<string, unknown>).stackTraceLimit;
        return 1;
      },
    };
    expect(jsonSafeStringify({ deleter, o: { a: 1 }, s: new String('z') })).toBe(
      '{"deleter":{"f":1},"o":{"a":1},"s":"z"}',
    );
    expect(Object.hasOwn(Error, 'stackTraceLimit')).toBe(false);
  });

  it('a patched Function.prototype.call is not run by the brand checks', () => {
    define(data(10));
    const realCall = Function.prototype.call;
    let patchedCalls = 0;
    Function.prototype.call = function (this: (...a: unknown[]) => unknown, ...args: unknown[]) {
      patchedCalls++;
      return Reflect.apply(realCall, this, args);
    };
    try {
      jsonSafeStringify({ o: { a: 1 }, s: new String('z') });
    } finally {
      Function.prototype.call = realCall;
    }
    expect(patchedCalls).toBe(0);
  });
});
