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

  it('reports the `v` flag of a RegExp call (a literal with it does not parse at ES2022) and class static blocks', () => {
    expect(kinds('var r = /[a--b]/v;')).toEqual(['parse']);
    expect(kinds('var r = new RegExp("[a--b]", "v");')).toEqual(['regex-flag']);
    expect(kinds('var r = RegExp("a", "gv");')).toEqual(['regex-flag']);
    expect(kinds('class A { static { A.x = 1; } }')).toEqual(['static-block']);
  });

  it('accepts the `d` flag (Chrome 90, Safari 15: inside the floor) and unrelated RegExp calls', () => {
    expect(
      scanFloor(
        'var a = /x/d; var b = new RegExp("x", "d"); var c = new RegExp("x"); var d = Foo("a", "v");',
      ),
    ).toEqual([]);
  });

  it('reports a script the floor cannot parse, at the line of the error', () => {
    const found = scanFloor('var a = 1;\nvar b = ;');
    expect(found.map((f) => [f.kind, f.line])).toEqual([['parse', 2]]);
    expect(kinds('import a from "b";')).toEqual(['parse']); // a script, not a module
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

  it('reads `any` and `timeout` as builtins on AbortSignal or when CALLED, never as plain property names', () => {
    expect(scanFloor('var t = x.timeout; var a = y.any; var o = { timeout: 1 };')).toEqual([]);
    expect(scanFloor('var m = n.at <= 1; var { at } = n; var p = { at: Date.now() };')).toEqual([]); // `{ at: t }` is a timestamp, not a builtin
    expect(scanFloor('var s = (0, f, a.at); var u = (0, a.at).x;')).toEqual([]);
    expect(kinds('x.any(1);')).toEqual(['builtin']);
    expect(kinds('var t = AbortSignal.timeout;')).toEqual(['builtin']);
    expect(kinds('a.at(-1);')).toEqual(['builtin']);
    expect(kinds('a.at.call(b, 0);')).toEqual(['builtin']);
    expect(kinds('(0, a.at)(-1);')).toEqual(['builtin']);
    expect(scanFloor('(0, a.at, f)(-1);')).toEqual([]); // not the called one
    expect(scanFloor('g((0, a.at));')).toEqual([]); // a sequence handed over, not called
  });

  it.each([
    ['.apply', 'a.at.apply(b, [-1]);'],
    ['.bind', 'var f = a.at.bind(b);'],
    ['an alias read of another name', 'var f = a.findLast; f.call(b, g);'],
    ['a comma-expression call', '(0, a.at)(-1);'],
    ['.call', 'a.at.call(b, -1);'],
    ['a computed string', 'a["at"](-1);'],
    ['a computed hasOwn', 'Object["hasOwn"](a, b);'],
    ['a destructured, renamed read', 'var { findLast: f } = a;'],
    ['an assignment pattern', '({ findLast: f } = a);'],
  ])('does not miss %s', (_name, source) => {
    expect(kinds(source)).toEqual(['builtin']);
  });

  it('does not take a destructured option name (`timeout`, `any`) or an object literal key for a builtin', () => {
    expect(scanFloor('var { timeout, any } = o; var p = { at: 1, findLast: 2 };')).toEqual([]);
  });

  it('reads structuredClone as a reference, not as a property name or a key', () => {
    expect(kinds('var f = structuredClone;')).toEqual(['builtin']);
    expect(kinds('structuredClone.length;')).toEqual(['builtin']);
    expect(kinds('var o = { structuredClone };')).toEqual(['builtin']);
    expect(scanFloor('var o = { structuredClone: 1 };')).toEqual([]);
    expect(kinds('globalThis.structuredClone(a);')).toEqual(['builtin']);
  });

  it('accepts Object.hasOwn only as the left side of a `??` fallback (the guarded form)', () => {
    expect(scanFloor('var h = Object.hasOwn ?? function (a, b) { return !!b; };')).toEqual([]);
    expect(kinds('var h = (Object.hasOwn || function () {});')).toEqual(['builtin']);
    expect(kinds('var h = f ?? Object.hasOwn;')).toEqual(['builtin']); // on the right it is the unguarded read
  });

  it('accepts crypto.randomUUID only behind a probe of the same name in the same guard', () => {
    expect(scanFloor('var id = c?.randomUUID ? c.randomUUID() : "x";')).toEqual([]);
    expect(
      scanFloor('function f(){ if (c?.randomUUID) return c.randomUUID(); return "x"; }'),
    ).toEqual([]);
    expect(scanFloor('var id = c && c.randomUUID && c.randomUUID();')).toEqual([]);
    expect(kinds('var id = c.randomUUID();')).toEqual(['builtin']);
    // a probe somewhere else in the file guards nothing
    expect(kinds('var p = c?.randomUUID; var id = c.randomUUID();')).toEqual([
      'builtin',
      'builtin',
    ]);
    expect(kinds('if (a) { c.randomUUID(); }')).toEqual(['builtin']);
    expect(kinds('if (c?.randomUUID) {} else { c.randomUUID(); }')).toEqual(['builtin']);
    expect(kinds('var id = c?.other ? c.randomUUID() : "x";')).toEqual(['builtin']);
    expect(kinds('var id = a && c.randomUUID();')).toEqual(['builtin']);
    // the probe may sit inside a call's arguments or behind a computed key
    expect(scanFloor('var id = f(c?.randomUUID) && c.randomUUID();')).toEqual([]);
    expect(scanFloor('var id = c["randomUUID"] ? c.randomUUID() : 1;')).toEqual([]);
    expect(scanFloor('var n = a[0] ? b : c;')).toEqual([]);
    expect(kinds('var id = c?.randomUUID || c.randomUUID();')).toEqual(['builtin', 'builtin']); // `||` runs the right side when the probe FAILS
    expect(scanFloor('var { [findLast]: x } = a;')).toEqual([]); // a computed key is a variable, not the builtin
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
