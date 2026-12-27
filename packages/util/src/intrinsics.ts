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
const define = Object.defineProperty;
/** Adds to a list by defining the index: an assignment would hand the value to an index setter the page put on `Array.prototype`. */
const append = <T>(list: T[], value: T): void => {
  define(list, list.length, {
    __proto__: null,
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  } as PropertyDescriptor);
};
const ownKeys = (target: object): string[] => {
  const names = ownNames(target);
  const keys: string[] = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i] as string;
    // not `propertyIsEnumerable`: Chromium answers false for the indexes of a NodeList
    if (describeOwn(target, name)?.enumerable) append(keys, name);
  }
  return keys;
};
const ownValues = (target: object): unknown[] => {
  const keys = ownKeys(target);
  const values: unknown[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    append(values, (target as Record<string, unknown>)[keys[i] as string]);
  }
  return values;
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
  const out: unknown[] = [];
  const add = (value: unknown): void => {
    append(out, map === undefined ? value : nativeReflectApply(map, thisArg, [value, out.length]));
  };
  if (typeof (source as Partial<Iterable<unknown>>)[Symbol.iterator] === 'function') {
    for (const value of source as Iterable<unknown>) add(value);
  } else {
    const list = source as ArrayLike<unknown>;
    for (let i = 0; i < list.length; i += 1) add(list[i]);
  }
  return out;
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
// `JSON.stringify` that ignores a `toJSON` put on `Object.prototype` or `Array.prototype` (Prototype.js 1.5 and 1.6 turn every array into a string
// that way); a value's own or class `toJSON` (Date, URL) applies as always. Without such a `toJSON` it is the built-in, captured at load.
const nativeStringify = JSON.stringify;
type Holder = Record<string, unknown>;
type Replacer = (this: unknown, key: string, value: unknown) => unknown;
export const JSONStringify = ((
  value: unknown,
  replacer?: Replacer | (string | number)[] | null,
  space?: string | number,
): string => {
  const ofObject = (Object.prototype as unknown as Holder).toJSON;
  const ofArray = (Array.prototype as unknown as Holder).toJSON;
  if ((ofObject === undefined && ofArray === undefined) || ArrayIsArray(replacer)) {
    return nativeStringify(value, replacer as Replacer, space);
  }
  return nativeStringify(
    value,
    function (this: Holder, key: string, mapped: unknown): unknown {
      const raw = this[key];
      let out = mapped;
      if (typeof raw === 'object' && raw !== null) {
        const toJSON = (raw as Holder).toJSON;
        if (toJSON !== undefined && (toJSON === ofObject || toJSON === ofArray)) out = raw;
      }
      return typeof replacer === 'function' ? replacer.call(this, key, out) : out;
    },
    space,
  );
}) as typeof JSON.stringify;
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
    const args: unknown[] = [];
    for (let i = 0; i < first.length; i += 1) append(args, first[i]);
    for (let i = 0; i < rest.length; i += 1) append(args, rest[i]);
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
