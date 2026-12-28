// Static intrinsics, re-declared as module-level bindings.
//
// WHY: `Object.keys(x)` can never be minified — the host (`Object`) and the member (`keys`) are both property
// names that must survive. A binding such as `ObjectKeys` is an ordinary identifier, so the bundler/minifier shortens
// it to 1–3 characters and reuses it across the whole bundle. Call sites import these instead of spelling the long form.
//
// RULES for what belongs here:
//  - only statics that do NOT depend on `this` (a detached `Promise.resolve` throws; `Object.keys` does not);
//  - nothing a test or host legitimately swaps at runtime — `Date.now` (fake timers), `Math.random` (spies) and
//    `Promise.*` (patched by zone.js and by this SDK's own rejection-origin probe) are deliberately NOT aliased.
// Bonus: the reference is captured at load, so a later monkey-patch of `Object.keys` by the host cannot reach us.
//
// A library already on the page at load may have replaced a built-in with something that answers differently (Prototype.js, MooTools). The five they do
// that to are asked once, by behaviour, and replaced by our own definition when the answer is wrong; a correct replacement (core-js, zone.js) is kept.
// Not by source text: `toString` can be patched, and a correct replacement is not native code.
const nativeReflectApply = Reflect.apply;
const answers = (probe: () => boolean): boolean => {
  try {
    return probe();
  } catch {
    return false;
  }
};

/** A replaced `keys` / `values` walks with for-in and no own-property check. */
const isOwnOnly = (list: (o: object) => unknown[]): boolean =>
  answers(() => list(Object.create({ inherited: 1 }) as object).length === 0);
const ownNames = Object.getOwnPropertyNames;
const describeOwn = Object.getOwnPropertyDescriptor;
const setPrototype = Object.setPrototypeOf;
const arrayPrototype = /* @__PURE__ */ Object.getPrototypeOf([]) as object;
// Our own definitions fill a list by index while it has no prototype: nothing the page put on `Array.prototype` or `Object.prototype` (an index
// setter, a read-only index) takes a value. A list gets its prototype back before anyone is handed it.
const opened = <T>(): T[] => {
  const list: T[] = [];
  setPrototype(list, null);
  return list;
};
const closed = <T>(list: T[]): T[] => {
  setPrototype(list, arrayPrototype);
  return list;
};
const ownKeys = (target: object): string[] => {
  const names = ownNames(target);
  const keys = opened<string>();
  let count = 0;
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i] as string;
    // not `propertyIsEnumerable`: Chromium answers false for the indexes of a NodeList
    if (describeOwn(target, name)?.enumerable) keys[count++] = name;
  }
  return closed(keys);
};
const ownValues = (target: object): unknown[] => {
  const keys = ownKeys(target);
  const values = opened<unknown>();
  for (let i = 0; i < keys.length; i += 1) {
    values[i] = (target as Record<string, unknown>)[keys[i] as string];
  }
  return closed(values);
};

/** A replaced `Array.from` gives nothing, or the iterable itself, for a `Set` or a `Map`'s keys, and drops the mapper. */
const listFrom = (
  source: Iterable<unknown> | ArrayLike<unknown>,
  map?: (value: unknown, index: number) => unknown,
  thisArg?: unknown,
): unknown[] => {
  if (source === null || source === undefined) {
    throw new TypeError('Array.from requires an array-like object');
  }
  if (map !== undefined && typeof map !== 'function') {
    throw new TypeError('Array.from: the mapper is not a function');
  }
  const out = opened<unknown>();
  let count = 0;
  const add = (value: unknown): void => {
    // called directly where it may be: much faster in JavaScriptCore than `Reflect.apply` or a bound copy
    out[count] =
      map === undefined
        ? value
        : thisArg === undefined
          ? map(value, count)
          : nativeReflectApply(map, thisArg, [value, count]);
    count += 1;
  };
  const iterator = (source as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (iterator !== undefined && iterator !== null) {
    // `for…of` reads the method again: a wrapper that hands it the one read here costs the engine's fast path (twice the time
    // for 10 items). It throws, as the built-in does, for one that is no function.
    for (const value of source as Iterable<unknown>) add(value);
  } else {
    const list = source as ArrayLike<unknown>;
    // converted once, and refused above the longest array, as the built-in does
    const length = +list.length;
    if (length > 4294967295) throw new RangeError('Invalid array length');
    // not `i < length`: a fraction of an index is none
    for (let i = 0; i + 1 <= length; i += 1) add(list[i]);
  }
  return closed(out);
};

export const ObjectKeys: typeof Object.keys = /* @__PURE__ */ isOwnOnly(Object.keys)
  ? Object.keys
  : (ownKeys as typeof Object.keys);
export const ObjectEntries = Object.entries;
export const ObjectValues: typeof Object.values = /* @__PURE__ */ isOwnOnly(Object.values)
  ? Object.values
  : (ownValues as typeof Object.values);
export const ObjectAssign = Object.assign;
export const ObjectCreate = Object.create;
export const ObjectFreeze = Object.freeze;
export const ObjectSeal = Object.seal;
export const ObjectIsFrozen = Object.isFrozen;
export const ObjectIsSealed = Object.isSealed;
export const ObjectIsExtensible = Object.isExtensible;
export const ObjectPreventExtensions = Object.preventExtensions;
export const ObjectDefineProperty = Object.defineProperty;
export const ObjectDefineProperties = Object.defineProperties;
export const ObjectFromEntries = Object.fromEntries;
// `Object.hasOwn` is Safari 15.4 / Chrome 93; the injectable WebView bundle runs from Safari 15.0 / Chrome 91 (its engine floor), where
// the alias would be `undefined` and every call would throw. The fallback is the spec's own definition (the own-property check through `hasOwnProperty`),
// including its TypeError for null and undefined as the target.
const nativeHasOwnProperty = Object.prototype.hasOwnProperty;
export const ObjectHasOwn: (target: object, key: PropertyKey) => boolean =
  Object.hasOwn ??
  ((target: object, key: PropertyKey): boolean => nativeHasOwnProperty.call(target, key));
export const ObjectIs = Object.is;
export const ObjectGetPrototypeOf = Object.getPrototypeOf;
export const ObjectSetPrototypeOf = Object.setPrototypeOf;
export const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
export const ObjectGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
export const ObjectGetOwnPropertyNames = Object.getOwnPropertyNames;
export const ObjectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
export const ArrayIsArray = Array.isArray;
export const ArrayFrom: typeof Array.from = /* @__PURE__ */ answers(
  () => Array.from(new Set([1]), (x) => x + 1)[0] === 2,
)
  ? Array.from
  : (listFrom as typeof Array.from);
export const ArrayBufferIsView = ArrayBuffer.isView;
export const ArrayOf = Array.of;
export const ReflectApply = Reflect.apply;
export const ReflectConstruct = Reflect.construct;
export const ReflectGet = Reflect.get;
export const ReflectSet = Reflect.set;
export const ReflectHas = Reflect.has;
export const ReflectOwnKeys = Reflect.ownKeys;
export const ReflectDeleteProperty = Reflect.deleteProperty;
export const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
export const ReflectGetPrototypeOf = Reflect.getPrototypeOf;
export const ReflectDefineProperty = Reflect.defineProperty;
export const NumberIsFinite = Number.isFinite;
export const NumberIsInteger = Number.isInteger;
export const NumberIsNaN = Number.isNaN;
export const NumberIsSafeInteger = Number.isSafeInteger;
export const NumberParseInt = Number.parseInt;
export const NumberParseFloat = Number.parseFloat;
export const MathMax = Math.max;
export const MathMin = Math.min;
// Brand checks: `.call(value)` throws unless `value` really is that wrapper (any realm), which `instanceof` cannot tell.
export const NumberPrototypeValueOf = Number.prototype.valueOf;
export const BooleanPrototypeValueOf = Boolean.prototype.valueOf;
export const StringPrototypeValueOf = String.prototype.valueOf;
export const BigIntPrototypeValueOf = BigInt.prototype.valueOf;
export const MathFloor = Math.floor;
export const MathCeil = Math.ceil;
export const MathRound = Math.round;
export const MathTrunc = Math.trunc;
export const MathAbs = Math.abs;
export const MathSign = Math.sign;
export const MathImul = Math.imul;
export const MathPow = Math.pow;
export const MathSqrt = Math.sqrt;
export const MathLog = Math.log;
export const MathExp = Math.exp;
export const MathTan = Math.tan;
export const JSONParse = JSON.parse;
// Prototype.js 1.5 and 1.6 put a `toJSON` on `Object`, `Array`, `String` and `Number.prototype`, and replace `Date`'s with one that quotes its own
// result. JSON calls it BEFORE any replacer, and it recurses, throws and overflows on a cycle, so it must not be there while we serialize (#912).
type Holder = Record<string, unknown>;
// A library's `toJSON` is told by what it answers: the JSON TEXT of the value, where one of the page's own answers something else and stays in
// effect. Object, Array, String, Number, Date, in this order: the prototype, a value of its kind, and that value's text (a Date's: any quoted).
// (made by a pure call, so that a bundle that needs none of this drops it: property reads alone would keep it)
const BUILTINS: readonly object[] = /* @__PURE__ */ (() => [
  Object.prototype,
  Array.prototype,
  String.prototype,
  Number.prototype,
  Date.prototype,
])();
const PROBES: readonly unknown[] = [{}, [1], 'a', 5, /* @__PURE__ */ new Date(0)];
const TEXTS: readonly string[] = ['{}', '[1]', '"a"', '5', '"'];
const asked: unknown[] = [];
const wrong: boolean[] = [];
function isLibraryToJSON(kind: number): boolean {
  let toJSON: unknown;
  try {
    toJSON = (BUILTINS[kind] as Holder).toJSON;
  } catch {
    return false; // a getter that throws is no library's: native decides
  }
  if (toJSON === undefined) return false;
  if (toJSON !== asked[kind]) {
    asked[kind] = toJSON; // before asking: it is page code, which may make us serialize again
    wrong[kind] = false;
    try {
      const answer = (toJSON as (this: unknown) => unknown).call(PROBES[kind]);
      const text = TEXTS[kind] as string;
      wrong[kind] =
        text === '"' ? typeof answer === 'string' && answer[0] === text : answer === text;
    } catch (error) {
      // no function, or one of the page's that needs its own data: it stays. Out of stack says nothing about it: asked again next time.
      if (error instanceof RangeError) asked[kind] = undefined;
    }
  }
  return wrong[kind] as boolean;
}
const pageHasToJSON = (): boolean => {
  let found = false;
  for (let kind = 0; kind < BUILTINS.length; kind += 1) {
    if (isLibraryToJSON(kind)) found = true;
  }
  return found;
};

// What stands in for a library's `toJSON` while we serialize. JSON calls a `toJSON` with the key, the libraries call their own with no
// argument (Prototype's `Hash#toJSON` does, on what it holds): the call with a key answers the value itself (a Date: its ISO text), so that JSON
// reads it; the call without one is the page's, and goes to the library's as before.
function standIn(kind: number, library: (this: unknown) => unknown): unknown {
  return function (this: unknown, ...key: unknown[]): unknown {
    if (key.length === 0) return ReflectApply(library, this, []);
    if (BUILTINS[kind] !== Date.prototype) return this;
    return NumberIsFinite((this as Date).valueOf()) ? (this as Date).toISOString() : null;
  };
}

/** Set while the stand-ins are in place: a call made from inside finds nothing left to do. */
let standing = false;

/**
 * `run` with every library's `toJSON` on the built-in prototypes stood in for, and put back as it was, also when `run` throws. Every other
 * `toJSON` applies as always (a value's own, a class's, the page's own on a prototype). A getter, or a property that can be neither written
 * nor redefined, stays.
 */
export function withoutPageToJSON<T>(run: () => T): T {
  if (standing || !pageHasToJSON()) return run();
  const aside: [object, PropertyDescriptor, unknown][] = [];
  try {
    for (let kind = 0; kind < BUILTINS.length; kind += 1) {
      const proto = BUILTINS[kind] as object;
      const held = isLibraryToJSON(kind)
        ? ObjectGetOwnPropertyDescriptor(proto, 'toJSON')
        : undefined;
      if (held?.value !== undefined && (held.writable || held.configurable)) {
        const stand = standIn(kind, held.value as (this: unknown) => unknown);
        // (no prototype: a `get` or `set` on `Object.prototype` must not be read into the descriptor)
        ObjectDefineProperty(proto, 'toJSON', {
          __proto__: null,
          value: stand,
        } as PropertyDescriptor);
        aside[aside.length] = [proto, held, stand];
      }
    }
    standing = true;
    return run();
  } finally {
    standing = false;
    for (let index = 0; index < aside.length; index += 1) {
      const [proto, held, stand] = aside[index] as [object, PropertyDescriptor, unknown];
      // only where our stand-in still is: what the page put there, or took away, meanwhile is the page's
      if (ObjectGetOwnPropertyDescriptor(proto, 'toJSON')?.value === stand) {
        ObjectDefineProperty(proto, 'toJSON', {
          __proto__: null,
          value: held.value,
        } as PropertyDescriptor);
      }
    }
  }
}

const nativeStringify = JSON.stringify;
export const JSONStringify = ((
  value: unknown,
  replacer?: never,
  space?: string | number,
): string =>
  !standing && pageHasToJSON()
    ? withoutPageToJSON(() => nativeStringify(value, replacer, space))
    : nativeStringify(value, replacer, space)) as typeof JSON.stringify;
export const StringFromCharCode = String.fromCharCode;
export const StringFromCodePoint = String.fromCodePoint;

// The one exception to the rule above (`this`-dependent): prototype methods, pinned at load for the places that hold secrets or page-derived data with a secret in it
// (the WebView held rows, the nonces, the late-port token). A page that replaces e.g. `String.prototype.startsWith` AFTER the bundle loaded would otherwise receive
// the text as `this` (#859). They are only ever called through `ReflectApply(StringPrototypeX, text, args)`, never as `text.x()`.
const nativeSlice = String.prototype.slice;
/** Prototype 1.6's takes no position, and asks the text's own `indexOf`, which the page can replace later. */
function startsWithAt(this: string, needle: string, position = 0): boolean {
  const from = position > 0 ? position : 0;
  return nativeReflectApply(nativeSlice, this, [from, from + needle.length]) === needle;
}
export const StringPrototypeStartsWith: typeof String.prototype.startsWith =
  /* @__PURE__ */ answers(() => 'ab'.startsWith('b', 1))
    ? String.prototype.startsWith
    : startsWithAt;
export const StringPrototypeCharCodeAt = String.prototype.charCodeAt;
export const StringPrototypeIncludes = String.prototype.includes;
export const StringPrototypeSlice = String.prototype.slice;
const nativeBind = Function.prototype.bind;
/** Prototype's and MooTools' call the method's `apply` at CALL time, so a page replacing that later is handed the arguments. */
function bindTo(
  this: (...args: unknown[]) => unknown,
  receiver: unknown,
  ...first: unknown[]
): (...args: unknown[]) => unknown {
  return (...rest: unknown[]) => {
    // nothing in front: the rest array is the argument list
    if (first.length === 0) return nativeReflectApply(this, receiver, rest);
    // never handed out, so it needs no prototype back: `apply` reads its length and its indexes
    const args = opened<unknown>();
    let count = 0;
    for (let i = 0; i < first.length; i += 1) args[count++] = first[i];
    for (let i = 0; i < rest.length; i += 1) args[count++] = rest[i];
    return nativeReflectApply(this, receiver, args);
  };
}
export const FunctionPrototypeBind: typeof Function.prototype.bind = /* @__PURE__ */ answers(() => {
  // with an argument: MooTools 1.4+ takes `call` for none and `apply` otherwise
  const probe = Object.assign((_arg: number) => 1, { apply: () => 0, call: () => 0 });
  return (nativeReflectApply(nativeBind, probe, [null]) as (arg: number) => number)(0) === 1;
})
  ? nativeBind
  : (bindTo as typeof Function.prototype.bind);
export const WeakMapPrototypeGet = WeakMap.prototype.get;
export const WeakMapPrototypeSet = WeakMap.prototype.set;
export const WeakMapPrototypeDelete = WeakMap.prototype.delete;
export const ObjectPrototypePropertyIsEnumerable = Object.prototype.propertyIsEnumerable;
