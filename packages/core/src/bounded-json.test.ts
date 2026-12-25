import { describe, expect, it } from 'vitest';
import {
  JSON_LIMITS,
  JsonBudget,
  JsonLimitError,
  jsonTree,
  LENIENT_DEPTH,
  lenientJsonTree,
  OMIT,
} from './bounded-json';
import { cpuNowMs } from './cpu-clock.test-helper';

/** A DAG of `depth` levels where every node holds the next one `fanOut` times: JSON of it is fanOut^depth nodes. */
const fanned = (depth: number, fanOut: number): unknown => {
  let node: unknown = { leaf: true };
  for (let i = 0; i < depth; i += 1) node = { kids: Array.from({ length: fanOut }, () => node) };
  return node;
};

/** An object whose getters return a FRESH object of the same kind on every read: an infinite generated tree. */
const generated = (): object => ({
  get a() {
    return generated();
  },
  get b() {
    return generated();
  },
});

// Each input below is effectively unbounded (an infinite tree, 2^32-1 holes, 100 GB of strings): copied without the budget it never
// ends, so a generous bound still tells the two apart. 200 ms flaked under the parallel coverage run (234 ms measured, round 15).
const BOUNDED_MS = 2_000;
const timed = (run: () => unknown): number => {
  const started = cpuNowMs();
  try {
    run();
  } catch {
    // the time is the point
  }
  return cpuNowMs() - started;
};

describe('jsonTree (strict): what JSON.parse(JSON.stringify(value)) gives, or a throw, in bounded work', () => {
  const same = (value: unknown) =>
    expect(jsonTree(value)).toEqual(JSON.parse(JSON.stringify(value) ?? 'null'));

  it('matches JSON for every kind of value', () => {
    same({ a: 1, b: 'x', c: true, d: null, e: [1, 'y', null] });
    same({ f: () => 1, s: Symbol('s'), u: undefined, n: Number.NaN, i: Infinity });
    same([() => 1, Symbol('s'), undefined, Number.NEGATIVE_INFINITY]);
    same({ date: new Date(0), boxed: [new Number(2), new String('s'), new Boolean(false)] });
    same({ toJSON: (key: string) => ({ key }) });
    same({ nested: { toJSON: (key: string) => `k:${key}` } });
    same({ list: [{ toJSON: (key: string) => `i:${key}` }] });
    same({ shared: [{ a: 1 }, { a: 1 }] });
    same(new Map([[1, 2]]));
    same({ inherited: Object.create({ hidden: 1 }) });
    expect(jsonTree('s')).toBe('s');
    expect(jsonTree(undefined)).toBe(null);
    expect(jsonTree(() => 1)).toBe(null);
    expect(jsonTree(-0)).toBe(0);
  });

  it('keeps an object key order and leaves a shared object expanded where it sits (as JSON does)', () => {
    const shared = { x: 1 };
    expect(JSON.stringify(jsonTree({ b: shared, a: shared }))).toBe('{"b":{"x":1},"a":{"x":1}}');
  });

  it('throws what JSON throws: a cycle, a BigInt, a throwing toJSON or getter', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => jsonTree(cycle)).toThrow('Converting circular structure to JSON');
    expect(() => jsonTree([1n])).toThrow('Do not know how to serialize a BigInt');
    expect(() => jsonTree({ boxed: Object(1n) })).toThrow('Do not know how to serialize a BigInt');
    const boom = new Error('boom');
    expect(() =>
      jsonTree({
        toJSON() {
          throw boom;
        },
      }),
    ).toThrow(boom);
    expect(() =>
      jsonTree({
        get g() {
          throw boom;
        },
      }),
    ).toThrow(boom);
  });

  it('a BigInt with its own toJSON is what toJSON returns (as JSON does)', () => {
    expect(jsonTree({ big: Object.assign(Object(5n), { toJSON: () => '5' }) })).toEqual({
      big: '5',
    });
    // a PRIMITIVE BigInt reads toJSON from BigInt.prototype (the usual polyfill), as JSON does
    const proto = BigInt.prototype as unknown as { toJSON?: () => string };
    proto.toJSON = function (this: bigint) {
      return `${this}n`;
    };
    try {
      expect(jsonTree({ big: 7n })).toEqual(JSON.parse(JSON.stringify({ big: 7n })));
      expect(jsonTree({ big: 7n })).toEqual({ big: '7n' });
    } finally {
      delete proto.toJSON;
    }
  });

  it('throws JsonLimitError past the node, character or depth budget', () => {
    expect(() =>
      jsonTree(
        Array.from({ length: 11 }, () => 0),
        { nodes: 10 },
      ),
    ).toThrow(JsonLimitError);
    expect(
      jsonTree(
        Array.from({ length: 9 }, () => 0),
        { nodes: 10 },
      ),
    ).toHaveLength(9);
    expect(() => jsonTree({ k: 'x'.repeat(20) }, { chars: 20 })).toThrow(JsonLimitError);
    expect(jsonTree({ k: 'x'.repeat(19) }, { chars: 20 })).toEqual({ k: 'x'.repeat(19) });
    expect(() => jsonTree({ ['x'.repeat(21)]: 1 }, { chars: 20 })).toThrow(JsonLimitError);
    let deep: unknown = 0;
    for (let i = 0; i < 6; i += 1) deep = [deep];
    expect(() => jsonTree(deep, { depth: 4 })).toThrow(JsonLimitError);
    expect(jsonTree([[[[[0]]]]], { depth: 4 })).toEqual([[[[[0]]]]]);
    expect(new JsonLimitError('x').name).toBe('JsonLimitError');
  });

  it('defaults to JSON_LIMITS', () => {
    expect(JSON_LIMITS).toEqual({ nodes: 25_000, chars: 16 * 1024 * 1024, depth: 256 });
    expect(() => jsonTree(Array.from({ length: JSON_LIMITS.nodes }, () => 0))).toThrow(
      JsonLimitError,
    );
    expect(jsonTree(Array.from({ length: JSON_LIMITS.nodes - 1 }, () => 0))).toHaveLength(
      JSON_LIMITS.nodes - 1,
    );
  });

  it.each([
    ['a fan-out 2 DAG 64 deep', () => fanned(64, 2)],
    ['a fan-out 3 DAG 64 deep', () => fanned(64, 3)],
    [
      'a chain 1M deep',
      () => {
        let node: unknown = 0;
        for (let i = 0; i < 1_000_000; i += 1) node = { next: node };
        return node;
      },
    ],
    [
      'a sparse list of length 2^32-1',
      () => {
        const list: unknown[] = [];
        list.length = 2 ** 32 - 1;
        return list;
      },
    ],
    ['an infinite generated tree', generated],
    [
      'a 1 MB string referenced 100k times',
      () => Array.from({ length: 100_000 }, () => 'x'.repeat(1 << 20)),
    ],
    [
      // A Proxy whose every read is a FRESH Proxy of the same kind: an infinite generated tree, 16 wide. (Its key list is the
      // application's own: `Object.keys` asks the trap for every key it reports, a cost no walker can cut.)
      'a Proxy that makes a fresh Proxy on every read',
      () => {
        const keys = Array.from({ length: 16 }, (_, i) => `k${i}`);
        const descriptor = { value: 0, enumerable: true, configurable: true };
        const make = (): object =>
          new Proxy(
            {},
            { ownKeys: () => keys, getOwnPropertyDescriptor: () => descriptor, get: make },
          );
        return make();
      },
    ],
  ])('bounded: %s', (_name, make) => {
    const value = make();
    expect(timed(() => jsonTree(value))).toBeLessThan(BOUNDED_MS);
    expect(timed(() => lenientJsonTree(value))).toBeLessThan(BOUNDED_MS);
  });

  // The 1M list in WORK, not time: an unbounded copy of it also finishes inside a wall-clock bound loose enough for a loaded machine.
  it('a list of 1M entries: either walk reads at most the node budget of its entries', () => {
    let reads = 0;
    const list = new Proxy(
      Array.from({ length: 1_000_000 }, () => ({})),
      {
        get: (target, key, receiver) => {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    expect(() => jsonTree(list)).toThrow(JsonLimitError);
    expect(reads).toBeLessThanOrEqual(JSON_LIMITS.nodes);
    reads = 0;
    expect(lenientJsonTree(list)).toHaveLength(JSON_LIMITS.nodes - 1);
    expect(reads).toBeLessThanOrEqual(JSON_LIMITS.nodes);
  });
});

describe('lenientJsonTree: never throws, leaves out what JSON cannot hold where it sits', () => {
  it('is JSON for what JSON holds', () => {
    const value = { a: [1, 'x', null, { b: true }], d: new Date(0), n: Number.NaN };
    expect(lenientJsonTree(value)).toEqual(JSON.parse(JSON.stringify(value)));
  });

  it('a cycle, a BigInt, a function or a symbol: left out of an object, null in a list', () => {
    const cycle: Record<string, unknown> = { keep: 1 };
    cycle.self = cycle;
    expect(lenientJsonTree(cycle)).toEqual({ keep: 1 });
    expect(lenientJsonTree([1n, () => 1, Symbol('s'), cycle])).toEqual([
      null,
      null,
      null,
      { keep: 1 },
    ]);
    expect(lenientJsonTree(1n)).toBe(OMIT);
    expect(lenientJsonTree(undefined)).toBe(OMIT);
  });

  it('a throwing toJSON or getter leaves out the object it is in', () => {
    const value = {
      keep: 1,
      bad: {
        x: 1,
        get g() {
          throw new Error('boom');
        },
      },
      worse: {
        toJSON() {
          throw new Error('boom');
        },
      },
    };
    expect(lenientJsonTree(value)).toEqual({ keep: 1 });
  });

  it('a throwing toJSON at the top: nothing held', () => {
    expect(
      lenientJsonTree({
        toJSON() {
          throw new Error('boom');
        },
      }),
    ).toBe(OMIT);
  });

  it('a toJSON result is followed, and a cycle back through it is left out', () => {
    const outer: Record<string, unknown> = {};
    outer.toJSON = () => ({ back: outer, ok: 1 });
    expect(lenientJsonTree({ v: outer })).toEqual({ v: { ok: 1 } });
  });

  it('past the depth budget (64 by default): left out where it sits', () => {
    let deep: unknown = 'bottom';
    for (let i = 0; i < 70; i += 1) deep = { d: deep };
    let kept = lenientJsonTree(deep) as Record<string, unknown>;
    let levels = 0;
    while (typeof kept === 'object' && kept !== null && 'd' in kept) {
      kept = kept.d as Record<string, unknown>;
      levels += 1;
    }
    expect(levels).toBe(LENIENT_DEPTH);
    expect(LENIENT_DEPTH).toBe(64);
    expect(lenientJsonTree([[[0]]], { depth: 1 })).toEqual([[null]]);
  });

  it('past the node or character budget: the rest left out (a list cut short), the part before it kept', () => {
    expect(lenientJsonTree([1, 2, 3, 4, 5], { nodes: 4 })).toEqual([1, 2, 3]);
    expect(lenientJsonTree({ a: 'xx', b: 'yy', c: 'zz' }, { chars: 7 })).toEqual({
      a: 'xx',
      b: 'yy',
    });
  });

  it('a shared budget spans calls: what one call spent, the next cannot', () => {
    const budget = new JsonBudget({ nodes: 5 });
    expect(budget.chars).toBe(JSON_LIMITS.chars);
    expect(lenientJsonTree([1, 2, 3], budget)).toEqual([1, 2, 3]);
    expect(lenientJsonTree([4, 5, 6], budget)).toEqual([]);
    expect(lenientJsonTree(7, budget)).toBe(OMIT);
    const strict = new JsonBudget({ nodes: 3 });
    jsonTree([1], strict);
    expect(() => jsonTree([2], strict)).toThrow(JsonLimitError);
  });
});
