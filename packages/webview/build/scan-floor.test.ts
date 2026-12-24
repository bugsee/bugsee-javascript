import { describe, expect, it } from 'vitest';
import { scanFloor } from './scan-floor';

const kinds = (source: string): string[] => scanFloor(source).map((f) => f.kind);

describe('scanFloor: syntax the floor engines cannot parse', () => {
  it('accepts a script that is inside the floor', () => {
    expect(
      scanFloor(
        'var a = (class { #p = 1; static s = 2; get p() { return this.#p; } }); try { a?.x ?? 1; } catch { }',
      ),
    ).toEqual([]);
  });

  it('reports a script that does not parse at all', () => {
    expect(kinds('var = ;')).toEqual(['parse']);
  });

  it('reports a lookbehind and a negative lookbehind in a regex literal', () => {
    expect(kinds('var r = /(?<=a)b/;')).toEqual(['lookbehind']);
    expect(kinds('var r = /(?<!a)b/g;')).toEqual(['lookbehind']);
  });

  it('does not take an escaped paren for a lookbehind', () => {
    expect(kinds('var r = /\\(\\?<=a/;')).toEqual([]);
    expect(kinds('var r = /\\(?<=a/;')).toEqual([]); // an optional `(`, then the text `<=a`
  });

  it('reports a lookbehind in a RegExp built from a string, and anywhere in a string constant', () => {
    expect(kinds('var r = new RegExp("(?<=a)b", "g");')).toEqual(['lookbehind']);
    expect(kinds('var r = RegExp("(?<!a)b");')).toEqual(['lookbehind']);
    expect(kinds('var s = "x(?<=y)";')).toEqual(['lookbehind']);
  });

  it('does not take a named group for a lookbehind', () => {
    expect(kinds('var r = /(?<year>\\d+)/;')).toEqual([]);
    expect(kinds('var r = new RegExp("(?<year>\\\\d+)");')).toEqual([]);
  });

  it('reports the `d` regex flag, the `v` flag (the parser refuses it), and class static blocks', () => {
    expect(kinds('var r = /a/d;')).toEqual(['regex-flag']);
    expect(kinds('var r = /[a--b]/v;')).toEqual(['parse']);
    expect(kinds('class A { static { A.x = 1; } }')).toEqual(['static-block']);
  });
});

describe('scanFloor: builtins newer than the floor', () => {
  it.each([
    ['Array.prototype.at', 'var x = a.at(-1);', 'at'],
    ['findLast', 'var x = a.findLast(f);', 'findLast'],
    ['findLastIndex', 'var x = a.findLastIndex(f);', 'findLastIndex'],
    ['toSorted', 'var x = a.toSorted();', 'toSorted'],
    ['structuredClone', 'var x = structuredClone(a);', 'structuredClone'],
    ['Object.groupBy', 'var x = Object.groupBy(a, f);', 'groupBy'],
    ['Promise.withResolvers', 'var x = Promise.withResolvers();', 'withResolvers'],
    ['AbortSignal.timeout', 'var x = AbortSignal.timeout(5);', 'timeout'],
    ['isWellFormed', 'var x = s.isWellFormed();', 'isWellFormed'],
    ['Object.hasOwn used bare', 'var h = Object.hasOwn;', 'hasOwn'],
    ['Object.hasOwn called', 'var h = Object.hasOwn(a, "b");', 'hasOwn'],
  ])('reports %s', (_name, source, member) => {
    const found = scanFloor(source);
    expect(found.map((f) => f.kind)).toEqual(['builtin']);
    expect(found[0]?.detail).toContain(member);
  });

  it('reads `at`, `any` and `timeout` as builtins only when CALLED (they are common property names)', () => {
    expect(scanFloor('var f = o.at; var t = x.timeout; var a = y.any;')).toEqual([]);
    expect(kinds('x.any(1);')).toEqual(['builtin']);
  });

  it('accepts Object.hasOwn only as the left side of a `??` fallback (the guarded form)', () => {
    expect(scanFloor('var h = Object.hasOwn ?? function (a, b) { return !!b; };')).toEqual([]);
    expect(kinds('var h = (Object.hasOwn || function () {});')).toEqual(['builtin']);
    expect(kinds('var h = f ?? Object.hasOwn;')).toEqual(['builtin']); // on the right it is the unguarded read
  });

  it('accepts a call guarded by an optional chain on the same name (crypto.randomUUID)', () => {
    expect(scanFloor('var id = c?.randomUUID ? c.randomUUID() : "x";')).toEqual([]);
    expect(kinds('var id = c.randomUUID();')).toEqual(['builtin']);
  });

  it('reports each occurrence with its position', () => {
    const found = scanFloor('a.at(0);\nb.at(1);');
    expect(found.map((f) => f.line)).toEqual([1, 2]);
  });

  it('does not take an inherited Object.prototype name for a listed builtin', () => {
    expect(
      scanFloor('o.toString(); o.hasOwnProperty("a"); o.valueOf(); o.constructor; o.__proto__;'),
    ).toEqual([]);
  });

  it('does not take an unrelated property for a builtin (an object key, a local named `at`)', () => {
    expect(scanFloor('var o = { at: 1 }; var at = 2; o.attr = at;')).toEqual([]);
  });
});
