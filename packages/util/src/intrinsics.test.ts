import { describe, expect, it } from 'vitest';
import * as intrinsics from './intrinsics';

// One regression case PER aliased symbol. Each case runs a representative call through a function `f` — once with the alias, once
// with the host original — on FRESH inputs (mutating statics get a new object each time) and the results must be equal.
// Every call is made DETACHED (`.call(undefined)`): that is how an imported binding is invoked, and it is exactly what breaks for
// statics that read `this` (`Promise.resolve` does — which is why it is not aliased).
type Fn = (...args: never[]) => unknown;
type Case = (f: Fn) => unknown;
const call = (f: Fn, ...args: unknown[]): unknown =>
  (f as (...a: unknown[]) => unknown).call(undefined, ...args);
const callOn = (f: Fn, thisArg: unknown, ...args: unknown[]): unknown =>
  (f as (...a: unknown[]) => unknown).call(thisArg, ...args);
const sym = Symbol('s');
const sample = (): Record<PropertyKey, unknown> => ({ a: 1, b: 'two', [sym]: 3 });

const CASES: Record<string, { host: string; member: string; run: Case }> = {
  ObjectKeys: { host: 'Object', member: 'keys', run: (f) => call(f, sample()) },
  ObjectEntries: { host: 'Object', member: 'entries', run: (f) => call(f, sample()) },
  ObjectValues: { host: 'Object', member: 'values', run: (f) => call(f, sample()) },
  ObjectAssign: {
    host: 'Object',
    member: 'assign',
    run: (f) => call(f, { x: 1 }, { y: 2 }, null, { x: 3 }),
  },
  ObjectCreate: {
    host: 'Object',
    member: 'create',
    run: (f) => {
      const proto = { p: 1 };
      const o = call(f, proto, { own: { value: 2, enumerable: true } }) as {
        p: number;
        own: number;
      };
      return [Object.getPrototypeOf(o) === proto, o.p, o.own];
    },
  },
  ObjectFreeze: {
    host: 'Object',
    member: 'freeze',
    run: (f) => {
      const o = call(f, { a: 1 }) as object;
      return [Object.isFrozen(o), Object.isSealed(o)];
    },
  },
  ObjectSeal: {
    host: 'Object',
    member: 'seal',
    run: (f) => {
      const o = call(f, { a: 1 }) as object;
      return [Object.isSealed(o), Object.isFrozen(o)];
    },
  },
  ObjectIsFrozen: {
    host: 'Object',
    member: 'isFrozen',
    run: (f) => [call(f, Object.freeze({})), call(f, {})],
  },
  ObjectIsSealed: {
    host: 'Object',
    member: 'isSealed',
    run: (f) => [call(f, Object.seal({})), call(f, {})],
  },
  ObjectIsExtensible: {
    host: 'Object',
    member: 'isExtensible',
    run: (f) => [call(f, {}), call(f, Object.freeze({}))],
  },
  ObjectPreventExtensions: {
    host: 'Object',
    member: 'preventExtensions',
    run: (f) => Object.isExtensible(call(f, {}) as object),
  },
  ObjectDefineProperty: {
    host: 'Object',
    member: 'defineProperty',
    run: (f) => {
      const o = call(f, {}, 'k', { value: 1, enumerable: false }) as { k: number };
      return [o.k, Object.keys(o)];
    },
  },
  ObjectDefineProperties: {
    host: 'Object',
    member: 'defineProperties',
    run: (f) => {
      const o = call(f, {}, { a: { value: 1, enumerable: true }, b: { get: () => 2 } }) as {
        a: number;
        b: number;
      };
      return [o.a, o.b, Object.keys(o)];
    },
  },
  ObjectFromEntries: {
    host: 'Object',
    member: 'fromEntries',
    run: (f) =>
      call(f, [
        ['a', 1],
        ['b', 2],
      ]),
  },
  ObjectHasOwn: {
    host: 'Object',
    member: 'hasOwn',
    run: (f) => [
      call(f, { a: undefined }, 'a'),
      call(f, {}, 'toString'),
      call(f, Object.create({ a: 1 }), 'a'),
    ],
  },
  ObjectIs: {
    host: 'Object',
    member: 'is',
    run: (f) => [call(f, NaN, NaN), call(f, 0, -0), call(f, 'a', 'a')],
  },
  ObjectGetPrototypeOf: {
    host: 'Object',
    member: 'getPrototypeOf',
    run: (f) => [call(f, []) === Array.prototype, call(f, Object.create(null))],
  },
  ObjectSetPrototypeOf: {
    host: 'Object',
    member: 'setPrototypeOf',
    run: (f) => {
      const proto = { p: 1 };
      const o = call(f, {}, proto) as { p: number };
      return [o.p, Object.getPrototypeOf(o) === proto];
    },
  },
  ObjectGetOwnPropertyDescriptor: {
    host: 'Object',
    member: 'getOwnPropertyDescriptor',
    run: (f) => [call(f, { a: 1 }, 'a'), call(f, {}, 'missing')],
  },
  ObjectGetOwnPropertyDescriptors: {
    host: 'Object',
    member: 'getOwnPropertyDescriptors',
    run: (f) => call(f, sample()),
  },
  ObjectGetOwnPropertyNames: {
    host: 'Object',
    member: 'getOwnPropertyNames',
    run: (f) => [call(f, sample()), call(f, [1, 2])],
  },
  ObjectGetOwnPropertySymbols: {
    host: 'Object',
    member: 'getOwnPropertySymbols',
    run: (f) => [(call(f, sample()) as symbol[]).map(String), call(f, { a: 1 })],
  },
  ArrayIsArray: {
    host: 'Array',
    member: 'isArray',
    run: (f) => [
      call(f, []),
      call(f, new Proxy([], {})),
      call(f, { length: 0 }),
      call(f, 'abc'),
      call(f, new Uint8Array(1)),
    ],
  },
  ArrayBufferIsView: {
    host: 'ArrayBuffer',
    member: 'isView',
    run: (f) => [
      call(f, new Uint8Array(1)),
      call(f, new DataView(new ArrayBuffer(1))),
      call(f, new ArrayBuffer(1)),
      call(f, []),
      call(f, 'abc'),
    ],
  },
  // `this`-dependent prototype methods: called with an explicit receiver, as ReflectApply does.
  StringPrototypeStartsWith: {
    host: 'String.prototype',
    member: 'startsWith',
    run: (f) => [callOn(f, 'abc', 'ab'), callOn(f, 'abc', 'bc'), callOn(f, 'abc', 'bc', 1)],
  },
  StringPrototypeCharCodeAt: {
    host: 'String.prototype',
    member: 'charCodeAt',
    run: (f) => [callOn(f, 'abc', 0), callOn(f, 'abc', 2), callOn(f, 'abc', 9)],
  },
  StringPrototypeIncludes: {
    host: 'String.prototype',
    member: 'includes',
    run: (f) => [callOn(f, 'abc', 'b'), callOn(f, 'abc', 'x'), callOn(f, 'abc', 'a', 1)],
  },
  StringPrototypeSlice: {
    host: 'String.prototype',
    member: 'slice',
    run: (f) => [callOn(f, 'abcdef', 1, 3), callOn(f, 'abcdef', -2), callOn(f, 'abcdef')],
  },
  FunctionPrototypeBind: {
    host: 'Function.prototype',
    member: 'bind',
    run: (f) => [
      (
        callOn(
          f,
          function (this: unknown) {
            return this;
          },
          7,
        ) as () => unknown
      )(),
      (callOn(f, (a: number, b: number) => a + b, null, 1) as (b: number) => number)(2),
    ],
  },
  WeakMapPrototypeGet: {
    host: 'WeakMap.prototype',
    member: 'get',
    run: (f) => {
      const k = {};
      return [callOn(f, new WeakMap([[k, 1]]), k), callOn(f, new WeakMap(), k)];
    },
  },
  WeakMapPrototypeSet: {
    host: 'WeakMap.prototype',
    member: 'set',
    run: (f) => {
      const m = new WeakMap();
      const k = {};
      return [callOn(f, m, k, 5) === m, m.get(k)];
    },
  },
  WeakMapPrototypeDelete: {
    host: 'WeakMap.prototype',
    member: 'delete',
    run: (f) => {
      const k = {};
      const m = new WeakMap([[k, 1]]);
      return [callOn(f, m, k), callOn(f, m, k), m.has(k)];
    },
  },
  ObjectPrototypePropertyIsEnumerable: {
    host: 'Object.prototype',
    member: 'propertyIsEnumerable',
    run: (f) => [
      callOn(f, { a: 1 }, 'a'),
      callOn(f, { a: 1 }, 'b'),
      callOn(f, Object.defineProperty({}, 'h', { value: 1 }), 'h'),
    ],
  },
  ArrayFrom: {
    host: 'Array',
    member: 'from',
    run: (f) => [
      call(f, new Set([1, 2])),
      call(f, 'ab'),
      call(f, { length: 2 }, (_: unknown, i: number) => i * 2),
    ],
  },
  ArrayOf: { host: 'Array', member: 'of', run: (f) => call(f, 1, 'a', undefined) },
  ReflectApply: {
    host: 'Reflect',
    member: 'apply',
    run: (f) => call(f, Math.max, undefined, [1, 5, 2]),
  },
  ReflectConstruct: {
    host: 'Reflect',
    member: 'construct',
    run: (f) => {
      class A {
        constructor(public v: number) {}
      }
      class B {}
      const o = call(f, A, [7], B) as A;
      return [o.v, o instanceof B, o instanceof A];
    },
  },
  ReflectGet: {
    host: 'Reflect',
    member: 'get',
    run: (f) =>
      call(
        f,
        {
          get x() {
            return (this as { y: number }).y;
          },
        },
        'x',
        { y: 9 },
      ),
  },
  ReflectSet: {
    host: 'Reflect',
    member: 'set',
    run: (f) => {
      const o: Record<string, number> = {};
      return [call(f, o, 'a', 1), call(f, Object.freeze({ a: 1 }), 'a', 2), o];
    },
  },
  ReflectHas: {
    host: 'Reflect',
    member: 'has',
    run: (f) => [call(f, { a: 1 }, 'a'), call(f, {}, 'toString'), call(f, {}, 'zz')],
  },
  ReflectOwnKeys: {
    host: 'Reflect',
    member: 'ownKeys',
    run: (f) => (call(f, sample()) as PropertyKey[]).map(String),
  },
  ReflectDeleteProperty: {
    host: 'Reflect',
    member: 'deleteProperty',
    run: (f) => {
      const o: Record<string, number> = { a: 1 };
      return [call(f, o, 'a'), call(f, Object.freeze({ a: 1 }), 'a'), o];
    },
  },
  ReflectGetOwnPropertyDescriptor: {
    host: 'Reflect',
    member: 'getOwnPropertyDescriptor',
    run: (f) => [call(f, { a: 1 }, 'a'), call(f, {}, 'a')],
  },
  ReflectGetPrototypeOf: {
    host: 'Reflect',
    member: 'getPrototypeOf',
    run: (f) => call(f, []) === Array.prototype,
  },
  ReflectDefineProperty: {
    host: 'Reflect',
    member: 'defineProperty',
    run: (f) => [call(f, {}, 'a', { value: 1 }), call(f, Object.freeze({}), 'a', { value: 1 })],
  },
  NumberIsFinite: {
    host: 'Number',
    member: 'isFinite',
    run: (f) => [1, Infinity, NaN, '1', null, undefined, 1n].map((v) => call(f, v)),
  },
  NumberIsInteger: {
    host: 'Number',
    member: 'isInteger',
    run: (f) => [1, 1.5, 1e21, Infinity, '1', NaN].map((v) => call(f, v)),
  },
  NumberIsNaN: {
    host: 'Number',
    member: 'isNaN',
    run: (f) => [NaN, 'NaN', undefined, 0].map((v) => call(f, v)),
  },
  NumberIsSafeInteger: {
    host: 'Number',
    member: 'isSafeInteger',
    run: (f) => [2 ** 53 - 1, 2 ** 53, 1.5].map((v) => call(f, v)),
  },
  NumberParseInt: {
    host: 'Number',
    member: 'parseInt',
    run: (f) => [call(f, '42px'), call(f, 'ff', 16), call(f, 'x')],
  },
  NumberParseFloat: {
    host: 'Number',
    member: 'parseFloat',
    run: (f) => [call(f, '3.5e2x'), call(f, 'x')],
  },
  MathMax: {
    host: 'Math',
    member: 'max',
    run: (f) => [call(f, 1, 3, 2), call(f), call(f, 1, NaN)],
  },
  MathMin: {
    host: 'Math',
    member: 'min',
    run: (f) => [call(f, 1, 3, 2), call(f), call(f, 1, NaN)],
  },
  MathFloor: { host: 'Math', member: 'floor', run: (f) => [call(f, 1.9), call(f, -1.1)] },
  MathCeil: { host: 'Math', member: 'ceil', run: (f) => [call(f, 1.1), call(f, -1.9)] },
  MathRound: {
    host: 'Math',
    member: 'round',
    run: (f) => [call(f, 1.5), call(f, -1.5), call(f, 2.4)],
  },
  MathTrunc: { host: 'Math', member: 'trunc', run: (f) => [call(f, 1.9), call(f, -1.9)] },
  MathAbs: { host: 'Math', member: 'abs', run: (f) => [call(f, -3), call(f, 3)] },
  MathSign: { host: 'Math', member: 'sign', run: (f) => [call(f, -3), call(f, 0), call(f, 3)] },
  MathImul: {
    host: 'Math',
    member: 'imul',
    run: (f) => [call(f, 0xffffffff, 5), call(f, 2 ** 31, 2)],
  },
  MathPow: { host: 'Math', member: 'pow', run: (f) => [call(f, 2, 10), call(f, 2, -1)] },
  MathSqrt: { host: 'Math', member: 'sqrt', run: (f) => [call(f, 9), call(f, -1)] },
  MathLog: { host: 'Math', member: 'log', run: (f) => [call(f, 1), call(f, 0)] },
  MathExp: { host: 'Math', member: 'exp', run: (f) => [call(f, 0), call(f, 1)] },
  MathTan: { host: 'Math', member: 'tan', run: (f) => [call(f, 0), call(f, 1)] },
  JSONParse: {
    host: 'JSON',
    member: 'parse',
    run: (f) => [
      call(f, '{"a":[1,2]}'),
      call(f, '1', (_k: string, v: number) => v + 1),
      (() => {
        try {
          call(f, '{');
          return 'no-throw';
        } catch (e) {
          return (e as Error).name;
        }
      })(),
    ],
  },
  JSONStringify: {
    host: 'JSON',
    member: 'stringify',
    run: (f) => [
      call(f, { a: [1, undefined, () => 0] }),
      call(f, { a: 1 }, null, 2),
      call(f, undefined),
      call(f, { toJSON: () => 'j' }),
    ],
  },
  // Prototype methods read `this`, so they are called ON a receiver (`.call(value)`), as the serializer does; a wrong receiver must throw alike.
  StringPrototypeValueOf: {
    host: 'String.prototype',
    member: 'valueOf',
    run: (f) => [
      callOn(f, new String('ab')),
      callOn(f, 'cd'),
      (() => {
        try {
          return callOn(f, {});
        } catch (e) {
          return (e as Error).constructor.name;
        }
      })(),
    ],
  },
  NumberPrototypeValueOf: {
    host: 'Number.prototype',
    member: 'valueOf',
    run: (f) => [
      callOn(f, new Number(3)),
      callOn(f, 4),
      (() => {
        try {
          return callOn(f, {});
        } catch (e) {
          return (e as Error).constructor.name;
        }
      })(),
    ],
  },
  BooleanPrototypeValueOf: {
    host: 'Boolean.prototype',
    member: 'valueOf',
    run: (f) => [
      callOn(f, new Boolean(false)),
      callOn(f, true),
      (() => {
        try {
          return callOn(f, {});
        } catch (e) {
          return (e as Error).constructor.name;
        }
      })(),
    ],
  },
  BigIntPrototypeValueOf: {
    host: 'BigInt.prototype',
    member: 'valueOf',
    run: (f) => [
      callOn(f, Object(5n)),
      callOn(f, 7n),
      (() => {
        try {
          return callOn(f, {});
        } catch (e) {
          return (e as Error).constructor.name;
        }
      })(),
    ],
  },
  StringFromCharCode: {
    host: 'String',
    member: 'fromCharCode',
    run: (f) => [call(f, 72, 105), call(f), call(f, 0x1f600)],
  },
  StringFromCodePoint: {
    host: 'String',
    member: 'fromCodePoint',
    run: (f) => [call(f, 0x1f600), call(f, 72, 105)],
  },
};

const hostOf = (host: string): Record<string, Fn> =>
  host
    .split('.')
    .reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], globalThis) as Record<string, Fn>;
const capital = (w: string): string => w[0]!.toUpperCase() + w.slice(1);
const exported = intrinsics as unknown as Record<string, Fn>;

describe('intrinsics (per-symbol regression)', () => {
  it('has a case for every export and an export for every case', () => {
    // (`withoutPageToJSON` is no alias: it is what `JSONStringify` is made with, #912)
    const aliases = Object.keys(exported).filter((name) => name !== 'withoutPageToJSON');
    expect(aliases.sort()).toEqual(Object.keys(CASES).sort());
  });

  // `JSONStringify` is a wrapper (#912: it ignores a `toJSON` put on `Object.prototype` / `Array.prototype`); every other alias is the host's own.
  const HOST_OWN = Object.entries(CASES).filter(([name]) => name !== 'JSONStringify');

  it.each(HOST_OWN)('%s is exactly the host function', (name, { host, member }) => {
    expect(typeof hostOf(host)[member]).toBe('function');
    expect(exported[name]).toBe(hostOf(host)[member]);
  });

  it.each(Object.entries(CASES))('%s behaves like the host when called detached', (name, {
    host,
    member,
    run,
  }) => {
    expect(name).toBe(host.split('.').map(capital).join('') + capital(member)); // naming convention <Host><Member>
    expect(run(exported[name]!)).toEqual(run(hostOf(host)[member]!));
  });

  it.each(HOST_OWN)('%s keeps the host arity (no wrapper in between)', (name, { host, member }) => {
    expect(exported[name]!.length).toBe(hostOf(host)[member]!.length);
    expect(exported[name]!.name).toBe(member);
  });

  // Sanity-check the harness itself: a `this`-dependent static (the reason Promise.* is excluded) really does fail detached,
  // so the detached comparison above would catch such an alias if one were ever added.
  it('the detached harness detects a this-dependent static', () => {
    expect(() => call(Promise.resolve as Fn, 1)).toThrow(TypeError);
  });
});

describe('ObjectHasOwn on an engine without Object.hasOwn (Safari before 15.4, Chrome before 93)', () => {
  it('falls back to the spec definition, with the same results and the same TypeError', async () => {
    const original = Object.hasOwn;
    // @ts-expect-error simulating the old engine
    Object.hasOwn = undefined;
    try {
      const { vi } = await import('vitest');
      vi.resetModules();
      const fresh = await import('./intrinsics');
      expect(fresh.ObjectHasOwn).not.toBe(original);
      expect(fresh.ObjectHasOwn({ a: undefined }, 'a')).toBe(true);
      expect(fresh.ObjectHasOwn({}, 'toString')).toBe(false);
      expect(fresh.ObjectHasOwn(Object.create({ a: 1 }), 'a')).toBe(false);
      expect(fresh.ObjectHasOwn(Object.assign(Object.create(null), { z: 1 }), 'z')).toBe(true);
      expect(fresh.ObjectHasOwn('abc' as unknown as object, 'length')).toBe(true);
      expect(fresh.ObjectHasOwn({ [sym]: 1 }, sym)).toBe(true);
      expect(() => fresh.ObjectHasOwn(null as unknown as object, 'a')).toThrow(TypeError);
      expect(() => fresh.ObjectHasOwn(undefined as unknown as object, 'a')).toThrow(TypeError);
    } finally {
      Object.hasOwn = original;
    }
  });

  it('is the host function itself where it exists', () => {
    expect(intrinsics.ObjectHasOwn).toBe(Object.hasOwn);
  });
});
