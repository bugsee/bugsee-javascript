import { describe, expect, it } from 'vitest';
import { jsonSafeStringify } from './json-safe-stringify';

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
});
