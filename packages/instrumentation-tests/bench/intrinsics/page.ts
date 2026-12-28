// What runs in the page: each definition of our own against the built-in it stands in for. `broken.ts` has run before.
import {
  ArrayFrom,
  FunctionPrototypeBind,
  ObjectHasOwn,
  ObjectKeys,
  ObjectValues,
  StringPrototypeStartsWith,
} from '../../../util/src/intrinsics';
import type { Broken } from './broken';

const { native, restore } = (globalThis as unknown as { __broken: Broken }).__broken;

restore();

/** One case: how many items one call handles, and the call with the built-in and with ours. Both give the same answer. */
interface Case {
  name: string;
  items: number;
  native: () => unknown;
  own: () => unknown;
}

export interface Sample {
  name: string;
  native: number;
  own: number;
}

const cases = (): Case[] => {
  const out: Case[] = [];
  const add = (name: string, items: number, a: () => unknown, b: () => unknown): void => {
    out.push({ name, items, native: a, own: b });
  };
  const plusOne = (x: number): number => x + 1;
  // called without `Array` as `this`, as the alias `ArrayFrom` calls it
  const from = native.from;
  for (const size of [10, 1000, 20_000]) {
    const array = native.from({ length: size }, (_x, i) => i);
    const like: Record<number, number> & { length: number } = { length: size };
    for (let i = 0; i < size; i += 1) like[i] = i;
    for (const [kind, source] of [
      ['Set', new Set(array)],
      ['array', array],
      ['array-like', like],
    ] as const) {
      add(
        `Array.from ${kind} ${size}`,
        size,
        () => from(source as ArrayLike<number>),
        () => ArrayFrom(source as ArrayLike<number>),
      );
      add(
        `Array.from ${kind} ${size}, mapper`,
        size,
        () => from(source as ArrayLike<number>, plusOne),
        () => ArrayFrom(source as ArrayLike<number>, plusOne),
      );
    }
  }
  for (const size of [3, 30, 1000]) {
    const object: Record<string, number> = {};
    for (let i = 0; i < size; i += 1) object[`k${i}`] = i;
    add(
      `Object.keys ${size}`,
      size,
      () => native.keys(object),
      () => ObjectKeys(object),
    );
    add(
      `Object.values ${size}`,
      size,
      () => native.values(object),
      () => ObjectValues(object),
    );
  }
  const text = 'x'.repeat(2000);
  add(
    'startsWith',
    1,
    () => Reflect.apply(native.startsWith, text, ['xxxxxxxx', 1]),
    () => Reflect.apply(StringPrototypeStartsWith, text, ['xxxxxxxx', 1]),
  );
  const target = (a: number, b: number): number => a + b;
  for (const bound of [0, 1]) {
    const front = bound === 0 ? [null] : [null, 1];
    const theirs = Reflect.apply(native.bind, target, front) as (a: number, b?: number) => number;
    const ours = Reflect.apply(FunctionPrototypeBind, target, front) as typeof theirs;
    add(
      `bound call, ${bound} bound argument`,
      1,
      () => theirs(1, 2),
      () => ours(1, 2),
    );
  }
  const holder = { a: 1 };
  add(
    'Object.hasOwn',
    1,
    () => native.hasOwn(holder, 'a'),
    () => ObjectHasOwn(holder, 'a'),
  );
  return out;
};

/** ns per item over at least 40 ms of calls (JavaScriptCore's clock is coarse). */
const time = (call: () => unknown, items: number): number => {
  let calls = 1;
  for (;;) {
    let kept: unknown;
    const start = performance.now();
    for (let i = 0; i < calls; i += 1) kept = call();
    const took = performance.now() - start;
    (globalThis as { kept?: unknown }).kept = kept;
    if (took >= 40) return (took * 1e6) / calls / items;
    calls *= took < 4 ? 8 : 2;
  }
};

const bench = {
  /** The run is worth nothing unless every definition measured is ours and answers as the built-in does. */
  invalid(): string[] {
    const problems: string[] = [];
    const taken = {
      'Array.from': ArrayFrom === native.from,
      'Object.keys': ObjectKeys === native.keys,
      'Object.values': ObjectValues === native.values,
      'Function.prototype.bind': FunctionPrototypeBind === native.bind,
      'String.prototype.startsWith': StringPrototypeStartsWith === native.startsWith,
      'Object.hasOwn': ObjectHasOwn === native.hasOwn,
    };
    for (const [name, isNative] of native.keys(taken).map((k) => [k, taken[k as 'Array.from']])) {
      if (isNative) problems.push(`${name}: the built-in was measured, not ours`);
    }
    for (const c of cases()) {
      if (JSON.stringify(c.own()) !== JSON.stringify(c.native()))
        problems.push(`${c.name}: differs`);
    }
    return problems;
  },
  /** One sample of every case, the two sides taking turns at going first. */
  sample(round: number): Sample[] {
    return cases().map((c) => {
      time(c.native, c.items);
      time(c.own, c.items);
      if (round % 2 === 0) {
        const a = time(c.native, c.items);
        return { name: c.name, native: a, own: time(c.own, c.items) };
      }
      const b = time(c.own, c.items);
      return { name: c.name, native: time(c.native, c.items), own: b };
    });
  },
};

(globalThis as unknown as { __bench: typeof bench }).__bench = bench;
