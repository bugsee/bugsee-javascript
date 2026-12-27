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

export const ObjectKeys = Object.keys;
export const ObjectEntries = Object.entries;
export const ObjectValues = Object.values;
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
export const ArrayFrom = Array.from;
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
export const JSONStringify = JSON.stringify;
export const StringFromCharCode = String.fromCharCode;
export const StringFromCodePoint = String.fromCodePoint;

// The one exception to the rule above (`this`-dependent): prototype methods, pinned at load for the places that hold secrets or page-derived data with a secret in it
// (the WebView held rows, the nonces, the late-port token). A page that replaces e.g. `String.prototype.startsWith` AFTER the bundle loaded would otherwise receive
// the text as `this` (#859). They are only ever called through `ReflectApply(StringPrototypeX, text, args)`, never as `text.x()`.
export const StringPrototypeStartsWith = String.prototype.startsWith;
export const StringPrototypeCharCodeAt = String.prototype.charCodeAt;
export const StringPrototypeIncludes = String.prototype.includes;
export const StringPrototypeSlice = String.prototype.slice;
export const FunctionPrototypeBind = Function.prototype.bind;
export const WeakMapPrototypeGet = WeakMap.prototype.get;
export const WeakMapPrototypeSet = WeakMap.prototype.set;
export const WeakMapPrototypeDelete = WeakMap.prototype.delete;
export const ObjectPrototypePropertyIsEnumerable = Object.prototype.propertyIsEnumerable;
