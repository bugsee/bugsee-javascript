import { describe, expect, it } from 'vitest';
import { cpuNowMs } from './cpu-clock.test-helper';
import {
  jsonSafeStringify,
  MAX_STRINGIFY_ARRAY_ITEMS,
  MAX_STRINGIFY_CHARS,
  MAX_STRINGIFY_DEPTH,
  MAX_STRINGIFY_KEYS,
  MAX_STRINGIFY_OBJECTS,
  MAX_STRINGIFY_STRING,
} from './json-safe-stringify';

// This package carries no node typings (it is runtime-portable); the test reaches `node:vm` through the process global, as the tests run on node.
const runInNewContext = (code: string): unknown =>
  (
    globalThis as unknown as {
      process: { getBuiltinModule: (id: string) => { runInNewContext: (c: string) => unknown } };
    }
  ).process
    .getBuiltinModule('node:vm')
    .runInNewContext(code);

describe('jsonSafeStringify', () => {
  it('stringifies plain values like JSON.stringify', () => {
    expect(jsonSafeStringify({ a: 1, b: 'x', c: [true, null] })).toBe(
      '{"a":1,"b":"x","c":[true,null]}',
    );
  });

  it('serializes BigInt as its decimal string', () => {
    expect(jsonSafeStringify({ n: 10n })).toBe('{"n":"10"}');
  });

  it('replaces circular references with "[Circular]"', () => {
    const o: Record<string, unknown> = { a: 1 };
    o.self = o;
    expect(jsonSafeStringify(o)).toBe('{"a":1,"self":"[Circular]"}');
  });

  it('detects a cycle back to an ancestor at depth', () => {
    const a: Record<string, unknown> = { b: {} };
    (a.b as Record<string, unknown>).parent = a;
    expect(jsonSafeStringify(a)).toBe('{"b":{"parent":"[Circular]"}}');
  });

  it('keeps explicit null values', () => {
    expect(jsonSafeStringify({ a: null })).toBe('{"a":null}');
  });

  it('returns "null" for top-level undefined', () => {
    expect(jsonSafeStringify(undefined)).toBe('null');
  });

  it('returns "null" for a top-level function', () => {
    expect(jsonSafeStringify(() => 1)).toBe('null');
  });

  it('honors the space argument for pretty printing', () => {
    expect(jsonSafeStringify({ a: 1 }, 2)).toBe('{\n  "a": 1\n}');
  });

  it('reports repeated (non-circular) references as "[Circular]" (documented limitation)', () => {
    const shared = { v: 1 };
    expect(jsonSafeStringify({ a: shared, b: shared })).toBe('{"a":{"v":1},"b":"[Circular]"}');
  });

  it('serializes a top-level BigInt as its decimal string', () => {
    expect(jsonSafeStringify(10n)).toBe('"10"');
  });

  it('omits nested undefined and function values (standard JSON behavior)', () => {
    expect(jsonSafeStringify({ a: undefined, b: () => 1, c: 2 })).toBe('{"c":2}');
  });

  describe('mapValue hook', () => {
    it('maps every nested value (a replaced value is serialized in its place), the root included', () => {
      const seenKeysFree: unknown[] = [];
      const out = jsonSafeStringify({ a: 'x', n: { b: 'y' }, l: ['z', 1] }, undefined, (v) => {
        seenKeysFree.push(v);
        return typeof v === 'string' ? v.toUpperCase() : v;
      });
      expect(out).toBe('{"a":"X","n":{"b":"Y"},"l":["Z",1]}');
      expect(seenKeysFree[0]).toEqual({ a: 'x', n: { b: 'y' }, l: ['z', 1] });
    });

    it('can replace an object (an Error, which JSON would print as {}) by a string, which is then not walked', () => {
      const err = new Error('boom');
      const out = jsonSafeStringify({ err }, undefined, (v) => (v instanceof Error ? 'E!' : v));
      expect(out).toBe('{"err":"E!"}');
    });

    it('keeps the cycle guard working with a hook that changes nothing', () => {
      const o: Record<string, unknown> = { a: 1 };
      o.self = o;
      expect(jsonSafeStringify(o, undefined, (v) => v)).toBe('{"a":1,"self":"[Circular]"}');
    });

    it('is optional: no hook, no change', () => {
      expect(jsonSafeStringify({ a: 'x' }, undefined, undefined)).toBe('{"a":"x"}');
    });

    it('a throwing hook still never throws out of jsonSafeStringify', () => {
      expect(
        jsonSafeStringify({ a: 1 }, undefined, () => {
          throw new Error('x');
        }),
      ).toBe('"[Unserializable]"');
    });
  });

  describe('size and depth bounds', () => {
    const nest = (levels: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < levels; i++) node = { n: node };
      return node;
    };

    it('leaves a value exactly at the depth bound untouched (byte-identical to JSON.stringify)', () => {
      const v = nest(MAX_STRINGIFY_DEPTH - 1);
      expect(jsonSafeStringify(v)).toBe(JSON.stringify(v));
    });

    it('replaces an object past the depth bound by "[Object]" and an array by "[Array]"', () => {
      const out = JSON.parse(jsonSafeStringify(nest(MAX_STRINGIFY_DEPTH + 5)));
      let node = out;
      for (let i = 0; i < MAX_STRINGIFY_DEPTH - 1; i++) node = node.n;
      expect(node).toEqual({ n: '[Object]' });
      const arr: unknown[] = [];
      let cur: unknown[] = arr;
      for (let i = 0; i < MAX_STRINGIFY_DEPTH + 2; i++) {
        const next: unknown[] = [];
        cur.push(next);
        cur = next;
      }
      expect(jsonSafeStringify(arr)).toContain('"[Array]"');
    });

    it('survives a 100k-deep graph without recursion overflow and without walking it', () => {
      let reads = 0;
      const head: Record<string, unknown> = {};
      let node = head;
      for (let i = 0; i < 100_000; i++) {
        const next = {};
        Object.defineProperty(node, 'n', {
          enumerable: true,
          get() {
            reads++;
            return next;
          },
        });
        node = next;
      }
      jsonSafeStringify(head);
      expect(reads).toBeLessThanOrEqual(MAX_STRINGIFY_DEPTH);
    });

    it('keeps the first MAX keys of a wider object, adds a marker, and reads no further key', () => {
      const o: Record<string, unknown> = {};
      let reads = 0;
      for (let i = 0; i < MAX_STRINGIFY_KEYS + 50; i++) {
        Object.defineProperty(o, `k${i}`, {
          enumerable: true,
          get() {
            reads++;
            return i;
          },
        });
      }
      const out = JSON.parse(jsonSafeStringify(o));
      const keys = Object.keys(out);
      expect(keys.slice(0, MAX_STRINGIFY_KEYS)).toEqual(
        Array.from({ length: MAX_STRINGIFY_KEYS }, (_, i) => `k${i}`),
      );
      expect(out[`k${MAX_STRINGIFY_KEYS - 1}`]).toBe(MAX_STRINGIFY_KEYS - 1);
      expect(out['[Truncated]']).toBe(true);
      expect(keys).toHaveLength(MAX_STRINGIFY_KEYS + 1);
      // each getter runs exactly once, none beyond the bound
      expect(reads).toBe(MAX_STRINGIFY_KEYS);
    });

    it('runs a getter of a narrow object exactly once (the width check reads no values)', () => {
      let reads = 0;
      const o = {
        get a() {
          reads++;
          return 1;
        },
      };
      expect(jsonSafeStringify(o)).toBe('{"a":1}');
      expect(reads).toBe(1);
    });

    it('keeps an own "__proto__" key of a wide object as an entry', () => {
      const o = JSON.parse(
        `{"__proto__":{"x":1},${Array.from({ length: MAX_STRINGIFY_KEYS + 1 }, (_, i) => `"k${i}":${i}`).join(',')}}`,
      );
      expect(jsonSafeStringify(o).startsWith('{"__proto__":{"x":1},"k0":0')).toBe(true);
    });

    it('does not truncate an object of exactly MAX keys', () => {
      const o = Object.fromEntries(
        Array.from({ length: MAX_STRINGIFY_KEYS }, (_, i) => [`k${i}`, i]),
      );
      expect(jsonSafeStringify(o)).toBe(JSON.stringify(o));
    });

    it('ignores inherited keys when counting and copying a wide object', () => {
      const proto = { inherited: 1 };
      const o = Object.create(proto) as Record<string, unknown>;
      for (let i = 0; i < MAX_STRINGIFY_KEYS + 3; i++) o[`k${i}`] = i;
      const out = JSON.parse(jsonSafeStringify(o));
      expect(out.inherited).toBeUndefined();
      expect(Object.keys(out)).toHaveLength(MAX_STRINGIFY_KEYS + 1);
    });

    it('does not count inherited keys: MAX own keys plus an inherited one is not truncated', () => {
      const o = Object.create({ inherited: 1 }) as Record<string, unknown>;
      for (let i = 0; i < MAX_STRINGIFY_KEYS; i++) o[`k${i}`] = i;
      const out = JSON.parse(jsonSafeStringify(o));
      expect(out['[Truncated]']).toBeUndefined();
      expect(Object.keys(out)).toHaveLength(MAX_STRINGIFY_KEYS);
    });

    describe('boxed primitives', () => {
      const same = (v: unknown) => expect(jsonSafeStringify(v)).toBe(JSON.stringify(v));

      it('a long String wrapper prints as its string, cut at the string bound', () => {
        expect(jsonSafeStringify(new String('x'.repeat(150)))).toBe(
          JSON.stringify('x'.repeat(150)),
        );
        const big = JSON.parse(
          jsonSafeStringify({ a: new String('y'.repeat(MAX_STRINGIFY_STRING + 5)) }),
        );
        expect(big.a).toBe(`${'y'.repeat(MAX_STRINGIFY_STRING)}…[Truncated]`);
      });

      it('a String wrapper from another realm is told by its brand, not its prototype', () => {
        const foreign = runInNewContext('new String("x".repeat(150))');
        expect(foreign instanceof String).toBe(false);
        expect(jsonSafeStringify(foreign)).toBe(JSON.stringify('x'.repeat(150)));
        const cut = JSON.parse(
          jsonSafeStringify([
            runInNewContext(`new String("z".repeat(${MAX_STRINGIFY_STRING + 1}))`),
          ]),
        );
        expect(cut[0]).toBe(`${'z'.repeat(MAX_STRINGIFY_STRING)}…[Truncated]`);
      });

      it('a String wrapper prints as its ToString, as JSON does', () => {
        const s = new String('a'.repeat(150));
        (s as unknown as { toString: () => string }).toString = () => 'b';
        expect(jsonSafeStringify(s)).toBe('"b"');
        expect(JSON.stringify(s)).toBe('"b"');
      });

      it('leaves Number and Boolean wrappers to JSON, whatever valueOf says', () => {
        same({ a: new Number(5), b: new Boolean(false) });
        const b = new Boolean(true);
        (b as unknown as { valueOf: () => unknown }).valueOf = () => 'x';
        same({ b });
        const n = new Number(1);
        (n as unknown as { valueOf: () => unknown }).valueOf = () => ({ x: 1 });
        same({ n });
        const t = new Boolean(true);
        (t as unknown as { valueOf: () => unknown }).valueOf = () => {
          throw new Error('no');
        };
        same({ k: t });
      });

      it('an object that only inherits from a wrapper prototype is an ordinary object', () => {
        same({ a: Object.create(String.prototype), b: 1 });
        same([Object.create(Number.prototype)]);
        const wide = Object.create(String.prototype);
        for (let i = 0; i < MAX_STRINGIFY_KEYS + 2; i++) wide[`k${i}`] = i;
        expect(JSON.parse(jsonSafeStringify(wide))['[Truncated]']).toBe(true);
      });

      it('a Proxy is an ordinary object, whatever it wraps or its traps do', () => {
        same({ p: new Proxy(new String('ab'), {}) });
        same({
          p: new Proxy(
            { x: 1 },
            {
              getPrototypeOf: () => {
                throw new Error('t');
              },
            },
          ),
        });
      });

      it('a wide Number or Boolean wrapper stays a primitive and runs none of its getters', () => {
        for (const make of [() => new Number(5), () => new Boolean(true)]) {
          let reads = 0;
          const w = make() as unknown as Record<string, unknown>;
          for (let i = 0; i < MAX_STRINGIFY_KEYS + 20; i++) {
            Object.defineProperty(w, `k${i}`, { enumerable: true, get: () => (reads++, i) });
          }
          expect(jsonSafeStringify({ w })).toBe(JSON.stringify({ w }));
          expect(reads).toBe(0);
        }
      });

      it('a Number or Boolean wrapper is told apart and left whole wherever a bound would act on it (depth, object count, repeat)', () => {
        let deep: unknown = new Number(7);
        for (let i = 0; i < MAX_STRINGIFY_DEPTH - 1; i++) deep = { o: deep };
        same(deep);
        let deepS: unknown = new String('s');
        for (let i = 0; i < MAX_STRINGIFY_DEPTH - 1; i++) deepS = { o: deepS };
        same(deepS);
        // 1 root + 5 groups + 495 wrappers = 501 objects: the last wrapper is over the object bound and is told by brand, then printed whole
        const many = Array.from({ length: 5 }, () =>
          Array.from({ length: 99 }, () => new Number(1)),
        );
        same(many);
        same(Array.from({ length: 5 }, () => Array.from({ length: 99 }, () => new Boolean(false))));
        // one past the depth bound: the wrapper is a leaf there, its parents are within the bound
        let past: unknown = new Number(7);
        for (let i = 0; i < MAX_STRINGIFY_DEPTH; i++) past = { o: past };
        same(past);
        // a repeated wrapper is the same number again, not [Circular]
        const rep = new Number(3);
        same([rep, rep]);
        const repB = new Boolean(true);
        same({ a: repB, b: repB });
      });

      it('wrappers from another realm are told by brand as well', () => {
        same({ n: runInNewContext('new Number(3)'), b: runInNewContext('new Boolean(true)') });
        expect(jsonSafeStringify(runInNewContext('Object(12n)'))).toBe('"12"');
        const wideNumber = runInNewContext(
          `(() => { const n = new Number(9); for (let i = 0; i < ${MAX_STRINGIFY_KEYS + 5}; i++) n['k' + i] = i; return n; })()`,
        );
        expect(jsonSafeStringify({ n: wideNumber })).toBe('{"n":9}');
      });

      it('a huge String wrapper is never expanded into its index keys', () => {
        const start = cpuNowMs();
        const out = jsonSafeStringify({ s: new String('q'.repeat(20_000_000)) });
        // Object.keys of 20M indices takes seconds and over a gigabyte
        expect(cpuNowMs() - start).toBeLessThan(1500);
        expect(JSON.parse(out).s).toBe(`${'q'.repeat(MAX_STRINGIFY_STRING)}…[Truncated]`);
      });

      it('a wrapper is still seen as itself when repeated (no [Circular])', () => {
        const n = new Number(3);
        const s = new String('z');
        same([n, n, s, s]);
      });

      it('brand checks fire no Proxy trap of their own', () => {
        const count = (run: (v: unknown) => unknown): Record<string, number> => {
          const traps: Record<string, number> = {};
          const handler: ProxyHandler<object> = {};
          for (const name of [
            'get',
            'getPrototypeOf',
            'ownKeys',
            'getOwnPropertyDescriptor',
            'has',
          ]) {
            (handler as Record<string, unknown>)[name] = (...a: unknown[]) => {
              traps[name] = (traps[name] ?? 0) + 1;
              return (Reflect as unknown as Record<string, (...x: unknown[]) => unknown>)[name]?.(
                ...a,
              );
            };
          }
          run({ p: new Proxy({ x: 1, y: 2 }, handler) });
          return traps;
        };
        const ours = count(jsonSafeStringify);
        const native = count((v) => JSON.stringify(v));
        // the width check lists the own keys once more (documented); the brand checks add no `getPrototypeOf` / `has` / `get`
        expect(ours.get).toBe(native.get);
        expect(ours.getPrototypeOf).toBeUndefined();
        expect(ours.has).toBeUndefined();
        expect(ours.ownKeys).toBe((native.ownKeys ?? 0) + 1);
      });

      it('a BigInt, primitive or wrapped, is bounded like any other string', () => {
        const huge = 10n ** 9000n;
        expect(JSON.parse(jsonSafeStringify({ n: huge })).n).toBe(
          `${huge.toString().slice(0, MAX_STRINGIFY_STRING)}…[Truncated]`,
        );
        expect(JSON.parse(jsonSafeStringify({ n: Object(huge) })).n).toBe(
          `${huge.toString().slice(0, MAX_STRINGIFY_STRING)}…[Truncated]`,
        );
        const out = jsonSafeStringify(Array.from({ length: 100 }, () => 10n ** 1000n));
        expect(out.length).toBeLessThan(MAX_STRINGIFY_CHARS + 100 * 4 + 100);
      });

      it('a narrow String wrapper whose toString is long is bounded too', () => {
        const s = new String('a');
        (s as unknown as { toString: () => string }).toString = () => 'x'.repeat(9000);
        expect(JSON.parse(jsonSafeStringify({ s })).s).toBe(
          `${'x'.repeat(MAX_STRINGIFY_STRING)}…[Truncated]`,
        );
      });

      it('a keyless BigInt wrapper is a string wherever a bound would act on it: repeated, too deep, over the object count', () => {
        const b = Object(5n);
        expect(jsonSafeStringify([b, b])).toBe('["5","5"]');
        let deep: unknown = Object(7n);
        for (let i = 0; i < MAX_STRINGIFY_DEPTH; i++) deep = { o: deep };
        expect(jsonSafeStringify(deep)).toContain('"7"');
        expect(jsonSafeStringify(deep)).not.toContain('[Object]');
        // 1 root + 5 groups + 490 + 4 = 500 counted objects: the two BigInt wrappers come after the bound
        const groups = Array.from({ length: 5 }, () => Array.from({ length: 98 }, () => ({})));
        const out = jsonSafeStringify([...groups, {}, {}, {}, {}, Object(9n), Object(8n)]);
        expect(out).toContain('"9"');
        expect(out).toContain('"8"');
        expect(out).not.toContain('[Truncated]');
      });

      it('a BigInt wrapper with more than MAX own keys is its decimal string and runs no getter', () => {
        let reads = 0;
        const w = Object(12n) as unknown as Record<string, unknown>;
        for (let i = 0; i < MAX_STRINGIFY_KEYS + 5; i++) {
          Object.defineProperty(w, `k${i}`, { enumerable: true, get: () => (reads++, i) });
        }
        expect(jsonSafeStringify({ w })).toBe('{"w":"12"}');
        expect(reads).toBe(0);
      });

      it('a BigInt wrapper prints as its decimal string', () => {
        expect(jsonSafeStringify({ a: Object(1n), b: 2 })).toBe('{"a":"1","b":2}');
        expect(jsonSafeStringify(Object(12345678901234567890n))).toBe('"12345678901234567890"');
      });
    });

    it('reads no more than the first MAX items of a longer array', () => {
      let reads = 0;
      const a = new Array(MAX_STRINGIFY_ARRAY_ITEMS + 50);
      for (let i = 0; i < a.length; i++) {
        Object.defineProperty(a, i, { enumerable: true, get: () => (reads++, i) });
      }
      jsonSafeStringify(a);
      expect(reads).toBe(MAX_STRINGIFY_ARRAY_ITEMS);
    });

    it('still reports a cycle through a too-wide object or too-long array', () => {
      const wide: Record<string, unknown> = {};
      for (let i = 0; i < MAX_STRINGIFY_KEYS + 5; i++) wide[`k${i}`] = i;
      wide.k1 = wide;
      expect(jsonSafeStringify(wide)).toContain('"k1":"[Circular]"');
      const long: unknown[] = Array.from({ length: MAX_STRINGIFY_ARRAY_ITEMS + 5 }, (_, i) => i);
      long[2] = long;
      expect(JSON.parse(jsonSafeStringify(long))[2]).toBe('[Circular]');
    });

    it('does not spend the object budget on cycle or over-depth placeholders', () => {
      const shared: unknown[] = [];
      const groups = Array.from({ length: 5 }, () => Array.from({ length: 97 }, () => ({})));
      const tail = Array.from({ length: 8 }, () => ({}));
      // counted: 1 root + 5 groups + 485 + 1 shared + 8 tail = MAX; the two repeats of `shared` are "[Circular]" and cost nothing
      const out = jsonSafeStringify([...groups, shared, shared, shared, ...tail]);
      expect(out).not.toContain('[Truncated]');
      expect(out.match(/\[Circular\]/g)).toHaveLength(2);
    });

    it('keeps the first MAX items of a longer array and ends it with the marker', () => {
      const a = Array.from({ length: MAX_STRINGIFY_ARRAY_ITEMS + 40 }, (_, i) => i);
      const out = JSON.parse(jsonSafeStringify(a));
      expect(out).toHaveLength(MAX_STRINGIFY_ARRAY_ITEMS + 1);
      expect(out.slice(0, MAX_STRINGIFY_ARRAY_ITEMS)).toEqual(
        a.slice(0, MAX_STRINGIFY_ARRAY_ITEMS),
      );
      expect(out[MAX_STRINGIFY_ARRAY_ITEMS]).toBe('[Truncated]');
    });

    it('does not truncate an array of exactly MAX items, and keeps holes as null', () => {
      const a = new Array(MAX_STRINGIFY_ARRAY_ITEMS).fill(1);
      expect(jsonSafeStringify(a)).toBe(JSON.stringify(a));
      expect(jsonSafeStringify(new Array(2))).toBe('[null,null]');
    });

    it('stops after MAX objects in total: later objects become "[Truncated]"', () => {
      const wide = Array.from({ length: MAX_STRINGIFY_ARRAY_ITEMS }, (_, i) => ({
        a: Array.from({ length: 10 }, () => ({ i })),
      }));
      const out = jsonSafeStringify(wide);
      expect(out).toContain('"[Truncated]"');
      expect(out.match(/\{"i"/g)?.length ?? 0).toBeLessThan(MAX_STRINGIFY_OBJECTS);
    });

    it('truncates at MAX+1 keys, dropping exactly the extra one', () => {
      const o = Object.fromEntries(
        Array.from({ length: MAX_STRINGIFY_KEYS + 1 }, (_, i) => [`k${i}`, i]),
      );
      const out = JSON.parse(jsonSafeStringify(o));
      expect(out[`k${MAX_STRINGIFY_KEYS}`]).toBeUndefined();
      expect(out['[Truncated]']).toBe(true);
    });

    it('counts objects exactly: MAX are all kept, the next one is cut', () => {
      const tree = (total: number): unknown[] => {
        // 1 root + 100 arrays + (total - 101) leaf objects spread over them
        const groups: unknown[][] = Array.from({ length: 100 }, () => []);
        for (let i = 0; i < total - 101; i++) groups[i % 100]?.push({ i });
        return groups;
      };
      expect(jsonSafeStringify(tree(MAX_STRINGIFY_OBJECTS))).not.toContain('[Truncated]');
      const over = jsonSafeStringify(tree(MAX_STRINGIFY_OBJECTS + 1));
      expect(over.match(/\[Truncated\]/g)).toHaveLength(1);
    });

    it('the marker of a truncated array is never cut or emptied by the string budget', () => {
      const spent = Array.from({ length: 9 }, () => 'z'.repeat(MAX_STRINGIFY_STRING));
      const ids = Array.from({ length: MAX_STRINGIFY_ARRAY_ITEMS + 50 }, (_, i) => String(i));
      const out = JSON.parse(jsonSafeStringify({ logs: spent, ids })) as { ids: string[] };
      expect(out.ids).toHaveLength(MAX_STRINGIFY_ARRAY_ITEMS + 1);
      expect(out.ids[MAX_STRINGIFY_ARRAY_ITEMS]).toBe('[Truncated]');
      // and a user mapValue does not see, or rewrite, the marker
      const mapped = JSON.parse(
        jsonSafeStringify({ ids }, undefined, (v) => (v === '[Truncated]' ? 'REWRITTEN' : v)),
      ) as { ids: string[] };
      expect(mapped.ids[MAX_STRINGIFY_ARRAY_ITEMS]).toBe('[Truncated]');
    });

    it('an own key "100" is no marker: an object holding one is unchanged and still goes through mapValue', () => {
      const seen: unknown[] = [];
      const hook = (v: unknown): unknown => (seen.push(v), v);
      expect(jsonSafeStringify({ o: { '100': 'x' } }, undefined, hook)).toBe('{"o":{"100":"x"}}');
      expect(seen).toContain('x');
      expect(jsonSafeStringify({ o: { '100': { deep: 1 } } })).toBe('{"o":{"100":{"deep":1}}}');
      // a copied, too-wide object may hold the key too: it is an entry like any other
      const wide: Record<string, unknown> = {};
      for (let i = 0; i < MAX_STRINGIFY_KEYS + 5; i++) wide[`k${i}`] = i;
      wide['100'] = 'kept?';
      const out = JSON.parse(jsonSafeStringify({ wide })) as { wide: Record<string, unknown> };
      expect(out.wide['100']).toBe('kept?');
    });

    it('keeps the depth bound beneath a too-wide object (the copy carries the depth)', () => {
      const wide: Record<string, unknown> = { k0: nest(30) };
      for (let i = 1; i <= MAX_STRINGIFY_KEYS; i++) wide[`k${i}`] = i;
      const out = jsonSafeStringify(wide);
      expect(out).toContain('"[Object]"');
      expect(out.match(/"n":/g)).toHaveLength(MAX_STRINGIFY_DEPTH - 1);
    });

    it('leaves a string of exactly the string bound whole, and cuts a longer one with the marker', () => {
      const exact = 'x'.repeat(MAX_STRINGIFY_STRING);
      expect(jsonSafeStringify({ a: exact })).toBe(JSON.stringify({ a: exact }));
      const cut = JSON.parse(jsonSafeStringify({ a: `${exact}y` })).a;
      expect(cut).toBe(`${exact}…[Truncated]`);
    });

    it('bounds all strings of a call together by the character bound', () => {
      const chunk = 'z'.repeat(MAX_STRINGIFY_STRING);
      const n = MAX_STRINGIFY_CHARS / MAX_STRINGIFY_STRING;
      const whole = Array.from({ length: n }, () => chunk);
      expect(jsonSafeStringify(whole)).toBe(JSON.stringify(whole));
      const over = JSON.parse(jsonSafeStringify([...whole, 'tail', 'more'])) as string[];
      expect(over[n]).toBe('…[Truncated]');
      expect(over[n + 1]).toBe('');
      const partial = JSON.parse(
        jsonSafeStringify([...whole.slice(1), 'a'.repeat(MAX_STRINGIFY_STRING), 'q'.repeat(10)]),
      ) as string[];
      expect(partial[n - 1]).toBe('a'.repeat(MAX_STRINGIFY_STRING));
      expect(partial[n]).toBe('…[Truncated]');
    });

    it('a value after a budget filled EXACTLY is marked, not silently emptied', () => {
      const cutFirst = 'a'.repeat(MAX_STRINGIFY_STRING + 1); // costs 8192 + 12
      const room = MAX_STRINGIFY_CHARS - (MAX_STRINGIFY_STRING + '…[Truncated]'.length);
      const fill: string[] = [];
      for (let left = room; left > 0; left -= Math.min(left, MAX_STRINGIFY_STRING)) {
        fill.push('b'.repeat(Math.min(left, MAX_STRINGIFY_STRING)));
      }
      const out = JSON.parse(jsonSafeStringify([cutFirst, ...fill, 'LOST', 'LOST2'])) as string[];
      expect(out[out.length - 2]).toBe('…[Truncated]');
      expect(out[out.length - 1]).toBe('');
    });

    it('a cut that lands exactly on the character bound carries the marker, and later strings are empty (no second marker)', () => {
      const fill: string[] = [];
      for (
        let left = MAX_STRINGIFY_CHARS - (MAX_STRINGIFY_STRING + '…[Truncated]'.length);
        left > 0;
      ) {
        const n = Math.min(left, MAX_STRINGIFY_STRING);
        fill.push('b'.repeat(n));
        left -= n;
      }
      // the fill takes 65,536 - 8,204; then a 9,000-char string keeps 8,192 and its marker takes the last 12
      const out = JSON.parse(
        jsonSafeStringify([...fill, 'c'.repeat(9000), 'after', 'after2']),
      ) as string[];
      expect(out.slice(-3)).toEqual([`${'c'.repeat(MAX_STRINGIFY_STRING)}…[Truncated]`, '', '']);
    });

    describe('Error.stackTraceLimit around the brand checks', () => {
      const E = Error as unknown as { stackTraceLimit: unknown };
      const withLimit = (value: unknown, run: () => void): void => {
        const saved = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
        try {
          Object.defineProperty(Error, 'stackTraceLimit', {
            value,
            writable: true,
            configurable: true,
            enumerable: true,
          });
          run();
        } finally {
          if (saved) Object.defineProperty(Error, 'stackTraceLimit', saved);
          else delete (Error as unknown as Record<string, unknown>).stackTraceLimit;
        }
      };

      it.each([7, Number.POSITIVE_INFINITY, 0])('restores the limit %s after a call', (limit) => {
        withLimit(limit, () => {
          jsonSafeStringify({ a: { b: [1, { c: 2 }] }, s: new String('x') });
          expect(E.stackTraceLimit).toBe(limit);
        });
      });

      it('restores the limit when serializing throws partway', () => {
        withLimit(5, () => {
          const bad = {
            get x(): unknown {
              throw new Error('boom');
            },
          };
          expect(jsonSafeStringify({ a: {}, bad })).toBe('"[Unserializable]"');
          expect(E.stackTraceLimit).toBe(5);
        });
      });

      it('survives an application getter that makes the limit read-only mid-serialization', () => {
        const saved = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
        try {
          Object.defineProperty(Error, 'stackTraceLimit', {
            value: 4,
            writable: true,
            configurable: true,
          });
          const freezer = {
            get f(): number {
              Object.defineProperty(Error, 'stackTraceLimit', { writable: false });
              return 1;
            },
          };
          expect(jsonSafeStringify({ freezer, o: { a: 1 }, s: new String('z') })).toBe(
            '{"freezer":{"f":1},"o":{"a":1},"s":"z"}',
          );
          expect(E.stackTraceLimit).toBe(4);
        } finally {
          if (saved) Object.defineProperty(Error, 'stackTraceLimit', saved);
        }
      });

      it('leaves a non-writable limit alone and still serializes', () => {
        const saved = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
        try {
          Object.defineProperty(Error, 'stackTraceLimit', {
            value: 9,
            writable: false,
            configurable: true,
          });
          expect(jsonSafeStringify({ a: { b: 1 }, n: new Number(2) })).toBe('{"a":{"b":1},"n":2}');
          expect(E.stackTraceLimit).toBe(9);
        } finally {
          if (saved) Object.defineProperty(Error, 'stackTraceLimit', saved);
        }
      });

      it('works where the property does not exist (Firefox)', () => {
        const saved = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
        try {
          delete (Error as unknown as Record<string, unknown>).stackTraceLimit;
          expect(jsonSafeStringify({ a: { b: 1 }, s: new String('z') })).toBe(
            '{"a":{"b":1},"s":"z"}',
          );
          expect('stackTraceLimit' in Error).toBe(false);
        } finally {
          if (saved) Object.defineProperty(Error, 'stackTraceLimit', saved);
        }
      });
    });

    it('counts a cut string together with its marker against the character bound', () => {
      const out = JSON.parse(
        jsonSafeStringify(Array.from({ length: 9 }, () => 'q'.repeat(9000))),
      ) as string[];
      const marker = '…[Truncated]'.length;
      expect(out[6]).toBe(`${'q'.repeat(MAX_STRINGIFY_STRING)}…[Truncated]`);
      // 7 cut strings cost 7 * (8192 + 12); the 8th keeps only what is left of 65,536
      expect(out[7]).toBe(
        `${'q'.repeat(MAX_STRINGIFY_CHARS - 7 * (MAX_STRINGIFY_STRING + marker))}…[Truncated]`,
      );
      expect(out[8]).toBe('');
    });

    it('a graph of 10,000 strings stays near the character bound, not a marker per string', () => {
      const graph = Array.from({ length: 100 }, () =>
        Array.from({ length: 100 }, () => 'z'.repeat(700)),
      );
      const out = jsonSafeStringify(graph);
      expect(out.length).toBeLessThan(MAX_STRINGIFY_CHARS + 10_000 * 4);
      expect(out.length).toBeLessThan(110_000);
      expect(out.match(/…\[Truncated\]/g)).toHaveLength(1);
    });

    it('a megabyte string and a wide graph of long strings stay bounded in output size', () => {
      expect(jsonSafeStringify({ a: 'x'.repeat(5_000_000) }).length).toBeLessThan(
        MAX_STRINGIFY_STRING + 100,
      );
      const graph = Array.from({ length: 100 }, () => ({ s: 'y'.repeat(1000) }));
      expect(jsonSafeStringify(graph).length).toBeLessThan(MAX_STRINGIFY_CHARS + 5000);
    });

    it('applies the bounds to what mapValue returns (a described Error)', () => {
      const big = Object.fromEntries(
        Array.from({ length: MAX_STRINGIFY_KEYS + 5 }, (_, i) => [`k${i}`, i]),
      );
      const out = JSON.parse(jsonSafeStringify({ e: 1 }, undefined, (v) => (v === 1 ? big : v)));
      expect(out.e['[Truncated]']).toBe(true);
    });

    it('still reports a cycle as "[Circular]" and keeps the space argument', () => {
      const a: Record<string, unknown> = {};
      a.self = a;
      expect(jsonSafeStringify(a)).toBe('{"self":"[Circular]"}');
      expect(jsonSafeStringify({ a: 1 }, 2)).toBe('{\n  "a": 1\n}');
    });
  });
});
