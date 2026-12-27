import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSONStringify } from './intrinsics';

// Stand-ins for what Prototype.js and MooTools do to built-ins (no third-party code here).
type Holder = Record<string, unknown>;
const realFrom = Array.from;
const restores: (() => void)[] = [];
const replace = (host: object, member: string, value: unknown): void => {
  const before = Object.getOwnPropertyDescriptor(host, member);
  Object.defineProperty(host, member, { configurable: true, writable: true, value });
  restores.push(() => {
    if (before === undefined) delete (host as Holder)[member];
    else Object.defineProperty(host, member, before);
  });
};
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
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
  vi.resetModules();
  return import('./intrinsics');
};

describe('intrinsics when an old library replaced the built-in before load', () => {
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
    vi.resetModules();
    const fresh = await import('./intrinsics');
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
    vi.resetModules();
    const fresh = await import('./intrinsics');
    expect(fresh.ArrayFrom).toBe(wrappedFrom);
    expect(fresh.ObjectKeys).toBe(wrappedKeys);
    expect(fresh.ObjectValues).toBe(wrappedValues);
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
    vi.resetModules();
    const { ArrayFrom } = await import('./intrinsics');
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
    vi.resetModules();
    const { ArrayFrom, ObjectKeys, ObjectValues, FunctionPrototypeBind } = await import(
      './intrinsics'
    );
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
    vi.resetModules();
    const { ObjectKeys } = await import('./intrinsics');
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
    vi.resetModules();
    const { FunctionPrototypeBind: bind } = await import('./intrinsics');
    expect(bind).not.toBe(shortcutBind);
  });

  it('a `bind` that goes through the method`s `call` is not taken either', async () => {
    const callBind = function (this: (...a: unknown[]) => unknown, receiver: unknown) {
      return (...args: unknown[]) => this.call(receiver, ...args);
    };
    replace(Function.prototype, 'bind', callBind);
    vi.resetModules();
    const { FunctionPrototypeBind: bind } = await import('./intrinsics');
    expect(bind).not.toBe(callBind);
  });

  it('the `startsWith` of our own asks no string method the page can replace after load', async () => {
    replace(String.prototype, 'startsWith', oldStartsWith);
    vi.resetModules();
    const { StringPrototypeStartsWith: startsWith } = await import('./intrinsics');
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
    vi.resetModules();
    const { StringPrototypeStartsWith: startsWith } = await import('./intrinsics');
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
    vi.resetModules();
    const { FunctionPrototypeBind: bind } = await import('./intrinsics');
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
    vi.resetModules();
    const fresh = await import('./intrinsics');
    expect(fresh.FunctionPrototypeBind).toBe(wrappedBind);
    expect(fresh.StringPrototypeStartsWith).toBe(wrappedStartsWith);
  });
});

describe('JSONStringify with a toJSON on a prototype (#912)', () => {
  const value = () => ({
    list: [1, { deep: ['a'] }],
    when: new Date(0),
    own: { toJSON: () => 'mine' },
    n: null,
    s: 'x',
  });
  const clean = JSON.stringify(value());

  it.each([
    ['Array', Array.prototype],
    ['Object', Object.prototype],
  ])('ignores one on %s.prototype, keeping own and class toJSON', (_name, proto) => {
    replace(proto, 'toJSON', () => 'PAGE');
    expect(JSONStringify(value())).toBe(clean);
    expect(JSONStringify([1, 2])).toBe('[1,2]');
  });

  it('runs a replacer of the caller on the value itself, and takes indent and allowlists as ever', () => {
    replace(Array.prototype, 'toJSON', () => 'PAGE');
    const doubled = (_k: string, v: unknown): unknown => (typeof v === 'number' ? v * 2 : v);
    expect(JSONStringify({ a: [1] }, doubled)).toBe('{"a":[2]}');
    expect(JSONStringify({ a: [1] }, null, 1)).toBe('{\n "a": [\n  1\n ]\n}');
    expect(JSONStringify({ a: 1, b: 2 }, ['a'])).toBe('{"a":1}');
  });

  it('ignores two different ones, one on each prototype', () => {
    replace(Object.prototype, 'toJSON', () => 'OBJECT');
    replace(Array.prototype, 'toJSON', () => 'ARRAY');
    expect(JSONStringify(value())).toBe(clean);
  });

  it('is the built-in result when there is none', () => {
    expect(JSONStringify(value())).toBe(clean);
    expect(JSONStringify(undefined)).toBeUndefined();
  });
});
