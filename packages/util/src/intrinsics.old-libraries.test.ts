import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSONStringify, withoutPageToJSON } from './intrinsics';

// Stand-ins for what Prototype.js and MooTools do to built-ins (no third-party code here).
type Holder = Record<string, unknown>;
const realFrom = Array.from;
const realApply = Reflect.apply;
type Fn = (...args: unknown[]) => unknown;
const restores: (() => void)[] = [];
/** The stand-ins in place, and what each took the place of. */
const replaced: [object, string, unknown][] = [];
const builtIns = new WeakMap<Fn, Fn>();
const replace = (host: object, member: string, value: unknown): void => {
  const before = Object.getOwnPropertyDescriptor(host, member);
  Object.defineProperty(host, member, { configurable: true, writable: true, value });
  replaced.push([host, member, value]);
  if (typeof value === 'function' && typeof before?.value === 'function') {
    builtIns.set(value as Fn, before.value as Fn);
  }
  restores.push(() => {
    if (before === undefined) delete (host as Holder)[member];
    else Object.defineProperty(host, member, before);
  });
};

/** V8's stack API (this package has no Node types: it is portable). */
const V8Error = Error as unknown as {
  prepareStackTrace?: unknown;
  captureStackTrace: (target: object, below: Fn) => void;
};
type CallSite = { getScriptNameOrSourceURL: () => string | null };
/** Whether the function that called `below` is of the test runner or of Node, not of this package. */
const calledByRunner = (below: Fn): boolean => {
  const prepare = V8Error.prepareStackTrace;
  V8Error.prepareStackTrace = (_error: unknown, sites: CallSite[]) =>
    sites[0]?.getScriptNameOrSourceURL();
  const at: { stack?: unknown } = {};
  V8Error.captureStackTrace(at, below);
  const file = String(at.stack);
  V8Error.prepareStackTrace = prepare;
  return file.indexOf('/node_modules/') !== -1 || file.indexOf('node:') === 0;
};
const guards = new WeakMap<Fn, Fn>();
/**
 * What a stand-in is once a module is loaded against it: the stand-in for this package's code, the built-in for the runner.
 * The runner runs while the test does: Vitest's `sendTasksUpdate` calls `Array.from` from a timer while an import is awaited,
 * and between the end of a test and its `afterEach`, where a stand-in that throws failed the test just passed (CI).
 */
const guardOf = (standIn: unknown): Fn => {
  let guard = guards.get(standIn as Fn);
  if (guard === undefined) {
    const builtIn = builtIns.get(standIn as Fn) as Fn;
    guard = function guarded(this: unknown, ...args: unknown[]): unknown {
      return realApply(calledByRunner(guarded) ? builtIn : (standIn as Fn), this, args);
    };
    guards.set(standIn as Fn, guard);
  }
  return guard;
};
/** A fresh `./intrinsics`, evaluated against the stand-ins in place, which stay guarded until `afterEach` takes them away. */
const load = async () => {
  for (const [host, member, value] of replaced) {
    // not one a test put where nothing was, nor one that is no function
    if (!builtIns.has(value as Fn) || (host as Holder)[member] !== value) continue;
    Object.defineProperty(host, member, {
      configurable: true,
      writable: true,
      value: guardOf(value),
    });
  }
  vi.resetModules();
  return import('./intrinsics');
};
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  replaced.length = 0;
  vi.resetModules();
});

/** `$A`: array-likes only, so an iterable without `length` gives nothing and a mapper is ignored. */
const oldFrom = (source: ArrayLike<unknown> | null): unknown[] => {
  const out: unknown[] = [];
  for (let i = 0; i < (source?.length ?? 0); i += 1) out[i] = source?.[i];
  return out;
};
/** Prototype's `Object.keys` / `values`: for-in with no own-property check. */
const oldKeys = (o: object): string[] => {
  const out: string[] = [];
  for (const k in o) out.push(k);
  return out;
};
const oldValues = (o: Holder): unknown[] => oldKeys(o).map((k) => o[k]);

const loadWithOld = async () => {
  replace(Array, 'from', oldFrom);
  replace(Object, 'keys', oldKeys);
  replace(Object, 'values', oldValues);
  return load();
};

describe('intrinsics when an old library replaced the built-in before load', () => {
  it('the stand-ins answer this package and not the runner', async () => {
    const thrown = (): never => {
      throw new TypeError('no');
    };
    replace(Array, 'from', thrown);
    Object.defineProperty(Array, 'from', {
      configurable: true,
      writable: true,
      value: guardOf(thrown),
    });
    // the same call, from a file of a dependency
    const runner = new Function(
      'list',
      'return Array.from(list);\n//# sourceURL=/work/node_modules/runner/index.js',
    ) as (list: Set<number>) => number[];
    expect(runner(new Set([1]))).toEqual([1]);
    expect(() => Array.from(new Set([1]))).toThrow('no');
  });

  it('the module under test finds the stand-ins, and the runner does not, until the test is over', async () => {
    replace(Array, 'from', oldFrom);
    const { ArrayFrom } = await load();
    expect(ArrayFrom).not.toBe(guardOf(oldFrom));
    expect(ArrayFrom(new Set([1]))).toEqual([1]);
    expect(Array.from).toBe(guardOf(oldFrom));
    const runner = new Function(
      'list',
      'return Array.from(list);\n//# sourceURL=/work/node_modules/runner/index.js',
    ) as (list: Set<number>) => number[];
    expect(runner(new Set([1]))).toEqual([1]);
    expect(Array.from(new Set([1]) as unknown as ArrayLike<number>)).toEqual([]);
  });

  it('Array.from: iterables, mappers, array-likes and no source', async () => {
    const { ArrayFrom } = await loadWithOld();
    expect(ArrayFrom(new Set([1, 2]))).toEqual([1, 2]);
    expect(ArrayFrom(new Map([[1, 2]]).values())).toEqual([2]);
    expect(ArrayFrom('ab')).toEqual(['a', 'b']);
    expect(ArrayFrom([3, 4], (x, i) => [x, i])).toEqual([
      [3, 0],
      [4, 1],
    ]);
    expect(ArrayFrom({ length: 2, 0: 'x', 1: 'y' })).toEqual(['x', 'y']);
    expect(ArrayFrom({ length: 2 }, (_x, i) => i)).toEqual([0, 1]);
    expect(
      ArrayFrom(
        [1],
        function (this: { k: number }, x) {
          return x + this.k;
        },
        { k: 1 },
      ),
    ).toEqual([2]);
    expect(() => ArrayFrom([1], 'no' as never)).toThrow(TypeError);
    expect(() => ArrayFrom(null as unknown as [])).toThrow(TypeError);
    expect(() => ArrayFrom(undefined as unknown as [])).toThrow(TypeError);
  });

  it('keys and values are the own enumerable ones', async () => {
    const { ObjectKeys, ObjectValues } = await loadWithOld();
    const child = Object.create({ inherited: 1 }) as Holder;
    child.own = 2;
    Object.defineProperty(child, 'hidden', { value: 3 });
    expect(ObjectKeys(child)).toEqual(['own']);
    expect(ObjectValues(child)).toEqual([2]);
    expect(ObjectKeys([7, 8])).toEqual(['0', '1']);
    expect(ObjectValues([7, 8])).toEqual([7, 8]);
  });

  it('are the built-ins themselves on an ordinary page', async () => {
    const fresh = await load();
    expect(fresh.ArrayFrom).toBe(Array.from);
    expect(fresh.ObjectKeys).toBe(Object.keys);
    expect(fresh.ObjectValues).toBe(Object.values);
    expect(fresh.FunctionPrototypeBind).toBe(Function.prototype.bind);
    expect(fresh.StringPrototypeStartsWith).toBe(String.prototype.startsWith);
  });

  it('are the host replacements while those answer as the built-ins do (core-js, zone.js)', async () => {
    const from = Array.from;
    const keys = Object.keys;
    const values = Object.values;
    const wrappedFrom = (...args: Parameters<typeof from>) => from(...args);
    const wrappedKeys = (o: object) => keys(o);
    const wrappedValues = (o: object) => values(o);
    replace(Array, 'from', wrappedFrom);
    replace(Object, 'keys', wrappedKeys);
    replace(Object, 'values', wrappedValues);
    const fresh = await load();
    expect(fresh.ArrayFrom).toBe(guardOf(wrappedFrom));
    expect(fresh.ObjectKeys).toBe(guardOf(wrappedKeys));
    expect(fresh.ObjectValues).toBe(guardOf(wrappedValues));
  });

  it.each([
    ['puts an iterable into a list as one member (MooTools)', (x: unknown) => [x]],
    [
      'gives nothing for a Set, and is right for arrays',
      (x: unknown, ...rest: unknown[]) =>
        Array.isArray(x) ? Reflect.apply(realFrom, Array, [x, ...rest]) : [],
    ],
    [
      'ignores the mapper',
      (x: Iterable<unknown>) => {
        const out: unknown[] = [];
        for (const v of x) out.push(v);
        return out;
      },
    ],
    [
      'throws on an iterable',
      () => {
        throw new TypeError('no');
      },
    ],
  ])('Array.from that %s is not taken', async (_name, broken) => {
    replace(Array, 'from', broken);
    const { ArrayFrom } = await load();
    expect(ArrayFrom(new Set([1, 2]))).toEqual([1, 2]);
  });
});

/** Prototype 1.6: `startsWith` asks `this.indexOf` and takes no position. */
function oldStartsWith(this: string, pattern: string): boolean {
  return this.indexOf(pattern) === 0;
}
/** Prototype / MooTools: `bind` hands the call to whatever `apply` the method shows when it runs. */
function oldBind(this: (...a: unknown[]) => unknown, receiver: unknown): () => unknown {
  return (...args: unknown[]) => this.apply(receiver, args);
}

describe('the definitions of our own, against what a page does after load', () => {
  it('write their lists past an index setter on Array.prototype', async () => {
    replace(Array, 'from', oldFrom);
    replace(Object, 'keys', oldKeys);
    replace(Object, 'values', oldValues);
    replace(Function.prototype, 'bind', oldBind);
    const { ArrayFrom, ObjectKeys, ObjectValues, FunctionPrototypeBind } = await load();
    const set = new Set(['row']);
    const object = { a: 'row' };
    let got: unknown;
    const sink = (row: unknown): void => {
      got = row;
    };
    const bound = FunctionPrototypeBind.call(sink, null) as (row: string) => void;
    const taken: unknown[] = [];
    Object.defineProperty(Array.prototype, '0', {
      configurable: true,
      set: (value: unknown) => {
        taken.push(value);
      },
    });
    let results: unknown[][];
    try {
      bound('secret');
      results = [ArrayFrom(set), ObjectKeys(object), ObjectValues(object)];
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
    expect(taken).toEqual([]);
    expect(got).toBe('secret');
    expect(results).toEqual([['row'], ['a'], ['row']]);
  });

  it('asks the descriptor what is enumerable, not `propertyIsEnumerable` (Chromium says no for a NodeList)', async () => {
    replace(Object, 'keys', oldKeys);
    replace(Object.prototype, 'propertyIsEnumerable', () => false);
    const { ObjectKeys } = await load();
    expect(ObjectKeys({ a: 1 })).toEqual(['a']);
  });
});

/** MooTools 1.4+: `call` when there is nothing to pass, the method's `apply` otherwise. */
function shortcutBind(
  this: (...a: unknown[]) => unknown,
  receiver: unknown,
): (...a: unknown[]) => unknown {
  return (...args: unknown[]) =>
    args.length === 0 ? this.call(receiver) : this.apply(receiver, args);
}

describe('intrinsics when an old library replaced a prototype method before load', () => {
  it('a `bind` that takes `call` only when there is nothing to pass is not taken', async () => {
    replace(Function.prototype, 'bind', shortcutBind);
    const { FunctionPrototypeBind: bind } = await load();
    expect(bind).not.toBe(guardOf(shortcutBind));
  });

  it('a `bind` that goes through the method`s `call` is not taken either', async () => {
    const callBind = function (this: (...a: unknown[]) => unknown, receiver: unknown) {
      return (...args: unknown[]) => this.call(receiver, ...args);
    };
    replace(Function.prototype, 'bind', callBind);
    const { FunctionPrototypeBind: bind } = await load();
    expect(bind).not.toBe(guardOf(callBind));
  });

  it('the `startsWith` of our own asks no string method the page can replace after load', async () => {
    replace(String.prototype, 'startsWith', oldStartsWith);
    const { StringPrototypeStartsWith: startsWith } = await load();
    const seen: unknown[] = [];
    const record = function (this: unknown): number {
      seen.push(String(this));
      return 0;
    };
    let got: boolean;
    for (const member of ['slice', 'substring', 'substr', 'indexOf', 'lastIndexOf']) {
      replace(String.prototype, member, record);
    }
    try {
      got = startsWith.call('secret', 'cr', 2);
    } finally {
      for (const restore of restores.splice(-5).reverse()) restore();
    }
    expect(seen).toEqual([]);
    expect(got).toBe(true);
  });

  it('startsWith takes the position', async () => {
    replace(String.prototype, 'startsWith', oldStartsWith);
    const { StringPrototypeStartsWith: startsWith } = await load();
    const at = (text: string, needle: string, position?: number): unknown =>
      startsWith.call(text, needle, position);
    expect(at('abc', 'bc', 1)).toBe(true);
    expect(at('abc', 'ab', 1)).toBe(false);
    expect(at('abc', 'ab')).toBe(true);
    expect(at('abc', 'bc')).toBe(false);
    expect(at('abc', 'ab', -4)).toBe(true);
    expect(at('abc', 'b', 1.7)).toBe(true);
    expect(at('abc', '', 9)).toBe(true);
    expect(at('abc', 'c', 9)).toBe(false);
  });

  it('bind never asks the method for its `apply`', async () => {
    replace(Function.prototype, 'bind', oldBind);
    const { FunctionPrototypeBind: bind } = await load();
    const seen: unknown[] = [];
    function send(this: { id: number }, ...args: unknown[]): number {
      seen.push([this.id, ...args]);
      return args.length;
    }
    send.apply = () => {
      throw new Error('the page saw the arguments');
    };
    const bound = bind.call(send, { id: 7 }, 'a') as (...a: unknown[]) => number;
    expect(bound('b', 'c')).toBe(3);
    expect((bind.call(send, { id: 8 }) as () => number)()).toBe(0);
    expect(seen).toEqual([[7, 'a', 'b', 'c'], [8]]);
  });

  it('keeps a `bind` and a `startsWith` that answer as the built-ins do', async () => {
    const bind = Function.prototype.bind;
    const startsWith = String.prototype.startsWith;
    const wrappedBind = function (this: unknown, ...args: unknown[]): unknown {
      return Reflect.apply(bind, this as () => void, args as [unknown]);
    };
    const wrappedStartsWith = function (this: string, needle: string, position?: number): boolean {
      return Reflect.apply(startsWith, this, [needle, position]) as boolean;
    };
    replace(Function.prototype, 'bind', wrappedBind);
    replace(String.prototype, 'startsWith', wrappedStartsWith);
    const fresh = await load();
    expect(fresh.FunctionPrototypeBind).toBe(guardOf(wrappedBind));
    expect(fresh.StringPrototypeStartsWith).toBe(guardOf(wrappedStartsWith));
  });
});

// Prototype's `toJSON` answers a value's JSON TEXT, recurses into the whole value, throws on some shapes and overflows on a cycle, and
// JSON calls it before any replacer. The stand-ins answer the value they are asked about, and throw if they are run on anything else.
const ran = (): never => {
  throw new Error('the page toJSON ran');
};
const libraryObject = function (this: object): string {
  return Object.keys(this).length === 0 ? '{}' : ran();
};
const libraryArray = function (this: unknown[]): string {
  return this.length === 1 && this[0] === 1 ? '[1]' : ran();
};
const libraryString = function (this: { valueOf: () => unknown }): string {
  return String(this.valueOf()) === 'a' ? '"a"' : ran();
};
const libraryNumber = function (this: { valueOf: () => unknown }): string {
  return Number(this.valueOf()) === 5 ? '5' : ran();
};
const libraryDate = function (this: Date): string {
  return `"${this.toISOString().slice(0, 19)}Z"`;
};

const PROTOTYPES: [string, object, unknown][] = [
  ['Object', Object.prototype, libraryObject],
  ['Array', Array.prototype, libraryArray],
  ['String', String.prototype, libraryString],
  ['Number', Number.prototype, libraryNumber],
];

describe('JSONStringify on a page where a library put a toJSON on a prototype (#912)', () => {
  const value = () => ({
    list: [1, 2, { deep: ['a'] }],
    when: new Date(123),
    never: new Date(Number.NaN),
    boxed: [new String('bb'), new Number(7), true],
    own: { toJSON: () => 'mine' },
    fn() {},
    n: null,
    s: 'x',
  });
  const clean = JSON.stringify(value());

  it.each(PROTOTYPES)('never runs the one on %s.prototype, and puts it back', (_n, proto, lib) => {
    replace(proto, 'toJSON', lib);
    expect(JSONStringify(value())).toBe(clean);
    expect(Object.getOwnPropertyDescriptor(proto, 'toJSON')?.value).toBe(lib);
  });

  it('writes dates as JSON does where the library quotes them, and puts its function back', () => {
    replace(Date.prototype, 'toJSON', libraryDate);
    expect(JSONStringify(value())).toBe(clean);
    expect(Date.prototype.toJSON).toBe(libraryDate);
  });

  it('asks a function what it answers only once', () => {
    let calls = 0;
    replace(Array.prototype, 'toJSON', () => {
      calls += 1;
      return ['kept'];
    });
    JSONStringify([1]);
    JSONStringify([1]);
    expect(calls).toBe(3); // once to ask, once for each list serialized
  });

  const OWN: [string, object, unknown][] = [
    ['Object', Object.prototype, () => 'PAGE'],
    ['Array', Array.prototype, () => ['replaced']],
    ['String', String.prototype, () => 'PAGE'],
    ['Number', Number.prototype, () => 0],
    ['Date', Date.prototype, () => 'local time'],
    [
      'Array, one that throws when asked',
      Array.prototype,
      function (this: { length: number }) {
        if (this.length === 1) throw new Error('not for this list');
        return 'other';
      },
    ],
  ];

  it.each(OWN)('leaves a toJSON of the page in effect: %s', (_name, proto, own) => {
    replace(proto, 'toJSON', own);
    const sample = [new Date(0), new String('z'), new Number(1), { a: [1, 2] }];
    expect(JSONStringify(sample)).toBe(JSON.stringify(sample));
  });

  it('leaves a BigInt toJSON of the page in effect beside a library', () => {
    replace(Array.prototype, 'toJSON', libraryArray);
    replace(BigInt.prototype, 'toJSON', function (this: bigint) {
      return `${this}n`;
    });
    expect(JSONStringify([2n])).toBe('["2n"]');
  });

  it('is put back with the exact descriptor when serializing throws', () => {
    Object.defineProperty(Array.prototype, 'toJSON', {
      configurable: true,
      enumerable: true,
      writable: false,
      value: libraryArray,
    });
    try {
      const cycle: unknown[] = [];
      cycle.push(cycle);
      expect(() => JSONStringify(cycle)).toThrow(/circular|cyclic/i);
      expect(Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON')).toEqual({
        configurable: true,
        enumerable: true,
        writable: false,
        value: libraryArray,
      });
    } finally {
      delete (Array.prototype as unknown as Holder).toJSON;
    }
  });

  it('leaves it working for code of the page that runs inside, which calls it with no argument', () => {
    // Prototype's `Hash#toJSON` calls `toJSON()` on what it holds; JSON calls with the key
    replace(Array.prototype, 'toJSON', libraryArray);
    replace(String.prototype, 'toJSON', libraryString);
    replace(Date.prototype, 'toJSON', libraryDate);
    const hash = {
      toJSON: () =>
        [
          ([1] as unknown as { toJSON: () => string }).toJSON(),
          ('a' as unknown as { toJSON: () => string }).toJSON(),
          (new Date(0) as unknown as { toJSON: () => string }).toJSON(),
        ].join(),
    };
    const own = '[1],"a","1970-01-01T00:00:00Z"'; // the library's own answers, as on any page that has it
    expect(JSONStringify({ hash })).toBe(`{"hash":${JSON.stringify(own)}}`);
    expect(JSONStringify([hash, [2], new Date(0)])).toBe(
      `[${JSON.stringify(own)},[2],"1970-01-01T00:00:00.000Z"]`,
    );
  });

  it('holds through a nested call, and puts the functions of the page back', () => {
    replace(Array.prototype, 'toJSON', libraryArray);
    const out = JSONStringify({
      get first() {
        return JSONStringify([2]); // the SDK serializing again from inside its own call
      },
      second: [3],
    });
    expect(out).toBe('{"first":"[2]","second":[3]}');
    expect((Array.prototype as unknown as Holder).toJSON).toBe(libraryArray);
  });

  it('asks nothing again from inside its own serialization, nor after it', () => {
    let calls = 0;
    replace(Array.prototype, 'toJSON', function (this: unknown[]): string {
      calls += 1;
      return libraryArray.call(this);
    });
    JSONStringify({
      get a() {
        return [JSONStringify([2]), withoutPageToJSON(() => JSONStringify([3]))];
      },
    });
    expect(JSONStringify([4])).toBe('[4]');
    expect(calls).toBe(1);
  });

  it('asks again a function that ran out of stack when asked', () => {
    let deep = true;
    replace(Array.prototype, 'toJSON', function (this: unknown[]): string {
      if (deep) throw new RangeError('Maximum call stack size exceeded');
      return libraryArray.call(this);
    });
    expect(() => JSONStringify([2])).toThrow(RangeError);
    deep = false;
    expect(JSONStringify([2])).toBe('[2]');
  });

  it('asks a function put in place of a library one afresh', () => {
    replace(Array.prototype, 'toJSON', libraryArray);
    JSONStringify([2]);
    const mine = function (this: unknown[]): string {
      if (this.length === 1 && this[0] === 1) throw new Error('not for this list');
      return 'mine';
    };
    replace(Array.prototype, 'toJSON', mine);
    expect(JSONStringify([2])).toBe('"mine"');
  });

  it('leaves what the page put there, or took away, while it was serializing', () => {
    const mine = (): string => 'mine';
    replace(Array.prototype, 'toJSON', libraryArray);
    replace(String.prototype, 'toJSON', libraryString);
    JSONStringify({
      get now() {
        delete (Array.prototype as unknown as Holder).toJSON;
        (String.prototype as unknown as Holder).toJSON = mine;
        return 1;
      },
    });
    expect('toJSON' in Array.prototype).toBe(false);
    expect((String.prototype as unknown as Holder).toJSON).toBe(mine);
  });

  it('is not disturbed by a get the page put on Object.prototype', () => {
    replace(Array.prototype, 'toJSON', libraryArray);
    const object = Object.prototype as unknown as Holder;
    let out: string;
    object.get = () => undefined;
    try {
      out = JSONStringify([2]);
    } finally {
      delete object.get;
    }
    expect(out).toBe('[2]');
    expect(Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON')?.value).toBe(libraryArray);
  });

  it.each([
    ['taken away', undefined],
    ['null', null],
    ['one that throws', ran],
    ['no function', 1],
  ])('serializes as JSON does when Date.prototype.toJSON is %s', (_what, put) => {
    replace(Date.prototype, 'toJSON', put);
    expect(JSONStringify({ a: 1 })).toBe('{"a":1}');
    expect(withoutPageToJSON(() => 2)).toBe(2);
  });

  it('keeps replacers, indent and allowlists those of JSON', () => {
    replace(Array.prototype, 'toJSON', libraryArray);
    const doubled = (_k: string, v: unknown): unknown => (typeof v === 'number' ? v * 2 : v);
    expect(JSONStringify({ a: [1] }, doubled)).toBe('{"a":[2]}');
    expect(JSONStringify({ a: [1] }, null, 1)).toBe('{\n "a": [\n  1\n ]\n}');
    expect(JSONStringify({ a: [1], b: 2 }, ['a'])).toBe('{"a":[1]}');
  });

  it('leaves a getter of the page as it is', () => {
    const get = (): unknown => libraryNumber;
    Object.defineProperty(Number.prototype, 'toJSON', { configurable: true, get });
    try {
      expect(() => JSONStringify([new Number(6)])).toThrow('the page toJSON ran');
      expect(Object.getOwnPropertyDescriptor(Number.prototype, 'toJSON')?.get).toBe(get);
    } finally {
      delete (Number.prototype as unknown as Holder).toJSON;
    }
  });

  it('ignores a toJSON that is no function, as JSON does', () => {
    replace(Array.prototype, 'toJSON', 'text');
    expect(JSONStringify([1])).toBe('[1]');
  });

  it('redefines nothing on a page without such a library', async () => {
    const define = vi.spyOn(Object, 'defineProperty');
    const fresh = await load();
    define.mockClear();
    fresh.JSONStringify(value());
    fresh.withoutPageToJSON(() => 1);
    expect(define.mock.calls.filter((call) => call[1] === 'toJSON')).toEqual([]);
  });

  it('runs what it is given, and answers the built-in result', () => {
    expect(withoutPageToJSON(() => 'ran')).toBe('ran');
    expect(JSONStringify(value())).toBe(clean);
    expect(JSONStringify(undefined)).toBeUndefined();
  });
});

describe('JSONStringify where a built-in toJSON is a getter that throws', () => {
  const native = JSON.stringify;
  /** `run` with `Date.prototype.toJSON` read through a getter that throws, put back before anything is asserted. */
  function withThrowingGetter<T>(run: () => T): T {
    const held = Object.getOwnPropertyDescriptor(Date.prototype, 'toJSON') as PropertyDescriptor;
    Object.defineProperty(Date.prototype, 'toJSON', {
      configurable: true,
      get: () => {
        throw new Error('no toJSON here');
      },
    });
    try {
      return run();
    } finally {
      Object.defineProperty(Date.prototype, 'toJSON', held);
    }
  }
  const outcome = (serialize: () => string): string => {
    try {
      return serialize();
    } catch (error) {
      return `threw ${(error as Error).message}`;
    }
  };

  it('gives the native result for a value that never reads it', () => {
    const [ours, theirs] = withThrowingGetter(() => [
      outcome(() => JSONStringify({ ok: 1 })),
      outcome(() => native({ ok: 1 })),
    ]);
    expect(theirs).toBe('{"ok":1}');
    expect(ours).toBe(theirs);
  });

  it('throws what native throws where the getter is on the value', () => {
    const [ours, theirs] = withThrowingGetter(() => [
      outcome(() => JSONStringify({ at: new Date(0) })),
      outcome(() => native({ at: new Date(0) })),
    ]);
    expect(theirs).toBe('threw no toJSON here');
    expect(ours).toBe(theirs);
  });
});

/** Each definition of our own, loaded with the built-in it stands in for replaced. */
describe('the lists of our own, as the built-ins make them', () => {
  const sources: [string, () => unknown][] = [
    ['holes', () => ({ length: 3, 1: 'b' })],
    ['a length that is a string', () => ({ length: '2', 0: 'a', 1: 'b' })],
    ['a fraction of a length', () => ({ length: 1.5, 0: 'a', 1: 'b' })],
    ['a negative length', () => ({ length: -1, 0: 'a' })],
    ['no length', () => ({ 0: 'a' })],
    ['a null iterator', () => ({ [Symbol.iterator]: null, length: 1, 0: 'n' })],
    ['astral characters', () => 'a\u{1F600}'],
    ['a number', () => 5],
  ];

  it.each(sources)('ArrayFrom of %s', async (_name, make) => {
    const { ArrayFrom } = await loadWithOld();
    const got = ArrayFrom(make() as ArrayLike<unknown>);
    expect(got).toStrictEqual(realFrom(make() as ArrayLike<unknown>));
    expect(Object.getPrototypeOf(got)).toBe(Array.prototype);
  });

  it('ArrayFrom refuses an iterator that is no function', async () => {
    const { ArrayFrom } = await loadWithOld();
    const source = { [Symbol.iterator]: 1, length: 1 } as unknown as Set<number>;
    expect(() => ArrayFrom(source)).toThrow(TypeError);
  });

  it('ArrayFrom reads the length once, and closes the iterator when the mapper throws', async () => {
    const { ArrayFrom } = await loadWithOld();
    const growing = { length: 1, 0: 'a' };
    expect(
      ArrayFrom(growing, (x) => {
        growing.length = 3;
        return x;
      }),
    ).toEqual(['a']);
    let closed = 0;
    const endless = {
      [Symbol.iterator]: () => ({
        next: () => ({ done: false, value: 1 }),
        return: () => {
          closed += 1;
          return { done: true, value: undefined };
        },
      }),
    };
    expect(() =>
      ArrayFrom(endless, () => {
        throw new Error('stop');
      }),
    ).toThrow('stop');
    expect(closed).toBe(1);
  });

  it('ArrayFrom converts `length` once, as the built-in does', async () => {
    const { ArrayFrom } = await loadWithOld();
    let conversions = 0;
    const length = {
      valueOf() {
        conversions += 1;
        return 2;
      },
    };
    const source = { length: length as unknown as number, 0: 'a', 1: 'b' };
    expect(ArrayFrom(source)).toEqual(['a', 'b']);
    expect(conversions).toBe(1);
  });

  it.each([
    [3n, TypeError],
    [Number.POSITIVE_INFINITY, RangeError],
    [2 ** 32, RangeError],
  ])('ArrayFrom refuses a `length` of %s, as the built-in does', async (length, error) => {
    const { ArrayFrom } = await loadWithOld();
    // the mapper bounds a list that is not refused
    const stop = (): never => {
      throw new Error('not refused');
    };
    const source = { length: length as number, 0: 'a' };
    expect(() => ArrayFrom(source, stop)).toThrow(error);
  });

  it('a mapper is handed the value and the index, and nothing else', async () => {
    const { ArrayFrom } = await loadWithOld();
    const map = (...args: unknown[]): unknown => args;
    expect(ArrayFrom(new Set(['a', 'b']), map)).toStrictEqual([
      ['a', 0],
      ['b', 1],
    ]);
    const withThis = function (this: { k: number }, ...args: unknown[]): unknown {
      return [this.k, ...args];
    };
    expect(ArrayFrom(['a', 'b'], withThis, { k: 7 })).toStrictEqual([
      [7, 'a', 0],
      [7, 'b', 1],
    ]);
  });

  it.each([null, 0, ''])('a mapper gets the `thisArg` %j as it is', async (thisArg) => {
    const { ArrayFrom } = await loadWithOld();
    const map = function (this: unknown): unknown {
      return this;
    };
    expect(ArrayFrom(['a'], map, thisArg)).toStrictEqual([thisArg]);
  });

  describe.each([
    ['Array', Array.prototype],
    ['Object', Object.prototype],
  ] as const)('with an index taken on %s.prototype', (_name, host) => {
    const taken: unknown[] = [];
    const takeIndex = (kind: 'setter' | 'read-only'): void => {
      Object.defineProperty(
        host,
        '1',
        kind === 'setter'
          ? { configurable: true, set: (value: unknown) => taken.push(value) }
          : { configurable: true, writable: false, value: 'theirs' },
      );
      restores.push(() => {
        delete (host as unknown as Holder)['1'];
      });
    };

    it.each([
      'setter',
      'read-only',
    ] as const)('a %s does not get or keep any value of ours', async (kind) => {
      replace(Function.prototype, 'bind', oldBind);
      const { ArrayFrom, ObjectKeys, ObjectValues, FunctionPrototypeBind } = await loadWithOld();
      const seen: unknown[] = [];
      const send = (...args: unknown[]): void => {
        seen.push(args);
      };
      const bound = FunctionPrototypeBind.call(send, null, 'first') as (x: string) => void;
      const set = new Set(['x', 'y']);
      const object = { a: 'x', b: 'y' };
      taken.length = 0;
      takeIndex(kind);
      const results = [ArrayFrom(set), ObjectKeys(object), ObjectValues(object)];
      bound('second');
      const own = results.map((list) => Object.getOwnPropertyDescriptor(list, 1)?.value);
      const argument = Object.getOwnPropertyDescriptor(seen[0] as object, 1)?.value;
      for (const restore of restores.splice(-1)) restore();
      expect(own).toEqual(['y', 'b', 'y']);
      expect(argument).toBe('second');
      expect(taken).toEqual([]);
    });

    it('also one the mapper installs on the way', async () => {
      const { ArrayFrom } = await loadWithOld();
      taken.length = 0;
      const got = ArrayFrom(new Set(['x', 'y']), (value, index) => {
        if (index === 0) takeIndex('setter');
        return value;
      });
      const second = Object.getOwnPropertyDescriptor(got, 1)?.value;
      for (const restore of restores.splice(-1)) restore();
      expect(second).toBe('y');
      expect(taken).toEqual([]);
    });
  });

  it('keys and values are plain arrays', async () => {
    const { ObjectKeys, ObjectValues } = await loadWithOld();
    expect(Object.getPrototypeOf(ObjectKeys({ a: 1 }))).toBe(Array.prototype);
    expect(Object.getPrototypeOf(ObjectValues({ a: 1 }))).toBe(Array.prototype);
  });

  it('a bound method with nothing in front gets the arguments of the call', async () => {
    replace(Function.prototype, 'bind', oldBind);
    const { FunctionPrototypeBind: bind } = await load();
    function send(this: { id: number }, ...args: unknown[]): unknown[] {
      return [this.id, ...args];
    }
    const bound = bind.call(send, { id: 3 }) as (...a: unknown[]) => unknown[];
    expect(bound('b', undefined)).toStrictEqual([3, 'b', undefined]);
    expect(bound()).toStrictEqual([3]);
  });
});
