import {
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  ObjectGetOwnPropertyNames,
  ObjectGetPrototypeOf,
  ObjectHasOwn,
  ReflectOwnKeys,
} from './intrinsics';
import { reportGuarded } from './report-guarded';

/**
 * How many objects of a prototype chain are listed for option names: the options object and up to 63 prototypes (`Object.prototype`
 * not counted). A class hierarchy is a handful of levels; a chain deeper than this, or one that comes back to an object it already
 * passed (a Proxy's `getPrototypeOf` can answer anything, itself included), cannot be listed (round 21: the walk had no bound and hung).
 */
const MAX_OPTION_LEVELS = 64;

/** This realm's `Object.prototype`, captured at load: the walk stops at it by IDENTITY, never by a key it happens to carry. */
const OBJECT_PROTOTYPE: object = Object.prototype;
const getOwnDescriptor = ObjectGetOwnPropertyDescriptor;

/** Whether `level` has an own data `constructor` that is a function whose own `prototype` is `level`: a constructor's prototype. */
function isConstructorPrototype(level: object): boolean {
  const maker: unknown = getOwnDescriptor(level, 'constructor')?.value;
  return typeof maker === 'function' && getOwnDescriptor(maker, 'prototype')?.value === level;
}

/** Whether `level`'s own data property `key` is a function whose own `name` is `name`. */
function ownFunctionNamed(level: object, key: string, name: string): boolean {
  const value: unknown = getOwnDescriptor(level, key)?.value;
  return typeof value === 'function' && getOwnDescriptor(value, 'name')?.value === name;
}

/**
 * Whether `level` (whose prototype is `parent`) is an `Object.prototype`, where the walk stops (round 22). This realm's by identity;
 * ANOTHER realm's (an iframe's, a `node:vm` context's: a plain object made there inherits from it) by its shape: no prototype of its
 * own, own `hasOwnProperty` / `isPrototypeOf` / `toString` / `valueOf` functions of those names, and an own `constructor` named
 * `Object` whose `prototype` it is. Round 21 tested `parent === null && hasOwn(level, 'isPrototypeOf')`, so a null-prototype OPTIONS
 * object carrying an `isPrototypeOf` key was taken for one and read as no options. Round 22 required the `__proto__` accessor, which a
 * hardened runtime removes (`node --disable-proto=delete`, an SES lockdown): that realm's `toString`, `valueOf`, `__defineGetter__` …
 * were then read as options (round 23). Throws when a descriptor cannot be read (a throwing trap): the caller's guard handles it.
 */
function isObjectPrototype(level: object, parent: object | null): boolean {
  if (level === OBJECT_PROTOTYPE) return true;
  return (
    parent === null &&
    isConstructorPrototype(level) &&
    ownFunctionNamed(level, 'constructor', 'Object') &&
    ['hasOwnProperty', 'isPrototypeOf', 'toString', 'valueOf'].every((name) =>
      ownFunctionNamed(level, name, name),
    )
  );
}

/** The names a plain read of `source` would see, and which of them are its OWN; `undefined` when the chain cannot be walked. */
interface OptionNames {
  readonly names: readonly string[];
  readonly own: ReadonlySet<string>;
}

/**
 * Every string key a plain read of `source` would see (round 20): its own names, enumerable or not, then those of each prototype up to
 * (not including) an `Object.prototype` of any realm ({@link isObjectPrototype}), nearest first, each once; never `constructor`.
 * `for…in` saw only ENUMERABLE keys, so an options class instance (its accessors live, non-enumerable, on the prototype) and a
 * non-enumerable own option read as absent. `undefined` when the chain is circular or longer than {@link MAX_OPTION_LEVELS} (round 21).
 * Throws when the keys or the prototype chain cannot be read (a revoked Proxy, a throwing trap).
 */
function optionNames(source: object): OptionNames | undefined {
  const names = new Set<string>();
  const visited = new Set<object>();
  let own: ReadonlySet<string> | undefined;
  let level: object | null = source;
  while (level !== null) {
    const parent: object | null = ObjectGetPrototypeOf(level);
    if (isObjectPrototype(level, parent)) {
      break; // an Object.prototype: where the walk stops
    }
    if (visited.has(level) || visited.size === MAX_OPTION_LEVELS) {
      return undefined;
    }
    visited.add(level);
    const levelNames = ObjectGetOwnPropertyNames(level);
    own ??= new Set(levelNames);
    for (const name of levelNames) {
      if (name !== 'constructor') names.add(name);
    }
    level = parent;
  }
  return { names: [...names], own: own ?? new Set() };
}

const bind = Function.prototype.bind;
const functionSource = Function.prototype.toString;

/** The own keys a plain function carries: a class method has `length` and `name`; a `function` also `prototype` (sloppy: `arguments`, `caller`). */
const PLAIN_FUNCTION_KEYS: ReadonlySet<PropertyKey> = new Set([
  'length',
  'name',
  'prototype',
  'arguments',
  'caller',
]);

/**
 * Whether `value`, read as `source[name]` and NOT an own property of `source`, is a METHOD: the value of a DATA property of a prototype
 * below `Object.prototype` that is a constructor's prototype ({@link isConstructorPrototype}: a class's, or an ES5 constructor
 * function's) — as opposed to what a GETTER answered (made with the instance as receiver already), and to a function an
 * `Object.create(proto)` prototype merely holds (round 23: its identity is the application's). Throws when the chain or a descriptor
 * cannot be read.
 */
function isPrototypeMethod(source: object, name: string, value: object): boolean {
  const visited = new Set<object>();
  let level: object | null = ObjectGetPrototypeOf(source);
  while (level !== null && !visited.has(level) && visited.size < MAX_OPTION_LEVELS) {
    const parent: object | null = ObjectGetPrototypeOf(level);
    if (isObjectPrototype(level, parent)) return false;
    visited.add(level);
    const descriptor = getOwnDescriptor(level, name);
    if (descriptor !== undefined) {
      return (
        ObjectHasOwn(descriptor, 'value') &&
        descriptor.value === value &&
        isConstructorPrototype(level)
      );
    }
    level = parent;
  }
  return false;
}

/** Per application object, per key: the method last bound, and its bound form, so every read of it hands on the SAME function. */
const BOUND = new WeakMap<
  object,
  Map<string, { readonly method: unknown; readonly bound: unknown }>
>();

/**
 * `method` bound to `source`, the same function for every read of the same method on the same object (round 22), carrying the
 * method's own keys beyond a plain function's ({@link PLAIN_FUNCTION_KEYS}), as their descriptors (nothing is called): a transport
 * method's `acceptsBundleBody` says it can stream (round 23: such a method was handed on UNBOUND, and its `this.#field` threw). They
 * are copied when it is bound. Throws when the binding or a key cannot be read.
 */
function boundMethod(source: object, name: string, method: object): unknown {
  let byName = BOUND.get(source);
  const cached = byName?.get(name);
  if (cached !== undefined && cached.method === method) return cached.bound;
  const bound = bind.call(method as (...args: never[]) => unknown, source);
  for (const key of ReflectOwnKeys(method)) {
    const descriptor = getOwnDescriptor(method, key);
    if (descriptor !== undefined && !PLAIN_FUNCTION_KEYS.has(key)) {
      ObjectDefineProperty(bound, key, descriptor);
    }
  }
  if (byName === undefined) {
    byName = new Map();
    BOUND.set(source, byName);
  }
  byName.set(name, { method, bound });
  return bound;
}

/** What {@link readOption} answers: the value, and whether its own-ness (or its being a method) could not be checked. */
interface ReadOption {
  readonly value: unknown;
  readonly unchecked: boolean;
}

/**
 * `source[name]`, read once with `source` as the receiver. A class METHOD is bound to `source` (round 21): the result is a copy, so
 * unbound it ran with the copy (or nothing) as `this`, and a method using `this.#field` threw. "Method" is what a class declares: the
 * value of a DATA property of a constructor's prototype ({@link isPrototypeMethod}), not itself a class (round 23: bound, a class
 * lost its `prototype`). The bound form carries the method's own flags ({@link boundMethod}: `acceptsBundleBody`). Everything else
 * is handed on as it is: a function an `Object.create(proto)` prototype holds (round 23: it lost its identity), what a getter answered,
 * and an OWN function (its identity is the application's: the SDK's guarded-sink cache and a caller's `===` rely on it; the SDK calls a
 * sink detached either way). The bound form is cached, so every read hands on ONE function. When the own-ness check or the chain walk throws
 * (a throwing descriptor trap), the plain read is KEPT, unbound, and `unchecked` says so (round 22: it was lost, and with it an own
 * `onError` that could have been told). Throws when the read, the function's own keys (a revoked callable Proxy) or the binding does.
 */
function readOption(source: object, name: string, own: boolean | undefined): ReadOption {
  const value = (source as Record<string, unknown>)[name];
  if (typeof value !== 'function' || own === true) {
    return { value, unchecked: false };
  }
  let method: boolean;
  try {
    method =
      (own === false || !ObjectHasOwn(source, name)) && isPrototypeMethod(source, name, value);
  } catch {
    return { value, unchecked: true };
  }
  // A class kept on a prototype is a constructor, not a method: bound, it would lose its `prototype` (round 23).
  const bindIt = method && !/^class\b/.test(functionSource.call(value));
  return { value: bindIt ? boundMethod(source, name, value) : value, unchecked: false };
}

/**
 * The options a PUBLIC call was handed, read ONCE and guarded, so the call can never throw into the host because of them.
 *
 * Anything that is not an object (`null`, a Symbol, a number, a function) counts as no options. With `keys`, each of them is read;
 * without, every key a plain property read would see ({@link optionNames}: own and inherited, enumerable or not, up to `Object.prototype`;
 * a class instance's getters are read with the instance as receiver). `__proto__` is never an option and never becomes the result's
 * prototype (round 20). A prototype chain that is circular or deeper than {@link MAX_OPTION_LEVELS} counts as no options, and the
 * options' own `onError`, when it can be read, is told so (round 21). A key whose read throws (a throwing getter, a revoked Proxy) is
 * left out, and the options' own `onError`, when it could be read, is told ONCE, naming those keys (the wording `@bugsee/core`'s
 * `logException` uses for the same case).
 *
 * An OWN key whose value is `undefined` is kept, as an own `undefined` (round 21: it is the caller saying "none" — `relaunch({ onError:
 * undefined })` clears a kept seam, as the raw spread it replaced did); an inherited `undefined` and an absent key are left out. A
 * class method is bound to the application's object, the same bound function on every read; every other function is handed on as it
 * is ({@link readOption}). A function whose own-ness cannot be checked is kept as it is, and the options' `onError` told once. The
 * result is a plain object, built with `defineProperty` (no setter of its prototype can run): the caller reads it as often as it likes,
 * nothing of the application's object is read again.
 *
 * WHICH methods are bound (round 24; pinned both ways in `read-options.es5.test.ts`): a function on a prototype is a method when that
 * prototype has an own DATA `constructor` that is a function whose own `prototype` is that very object, and the function's source does
 * not start with `class`. So these are bound: class methods (own and inherited, also of an instance of a Proxy-wrapped class, and
 * through a Proxy-wrapped instance); an ES5 constructor's prototype extended in place (`A.prototype.m = function…`); TypeScript's ES5
 * output (`__extends` gives the child prototype an own `constructor`; checked with TS 5.9 `target: ES5`) and Babel's (`_inherits` /
 * `_inheritsLoose` both set it; checked with Babel 7.26 `@babel/preset-env`, IE 11 target, spec and loose); Node's `util.inherits`
 * (re-parents the prototype in place); a replaced prototype that sets `constructor`. These are NOT bound, handed on as they are (a
 * detached call then runs without the instance as `this`): the OWN methods of a child made with `Object.create(Base.prototype)` that
 * never resets `constructor` (the base's methods still are); a prototype replaced by an object literal without `constructor`
 * (`B.prototype = { m() {} }`); a prototype whose `constructor` is inherited or an accessor (never called); a prototype that is a
 * Proxy. Trade-off: any looser test also binds the plain functions an `Object.create(proto)` prototype holds, whose identity is the
 * application's (round 23). And the class test reads source text, which a Proxy or native code hides: a Proxy-wrapped class or a
 * native constructor (`Map`) kept as an option on a class prototype IS bound and loses its `prototype` (testing for a non-writable own
 * `prototype` instead would also stop binding every frozen / hardened ES5 method).
 */
export function readCallerOptions<T extends object>(
  method: string,
  options: unknown,
  keys?: readonly (keyof T & string)[],
): Partial<T> {
  const read: Record<string, unknown> = {};
  if (typeof options !== 'object' || options === null) {
    return read as Partial<T>;
  }
  const source = options as Record<string, unknown>;
  let names: readonly string[];
  let own: ReadonlySet<string> | undefined;
  if (keys !== undefined) {
    names = keys;
  } else {
    let listed: OptionNames | undefined;
    try {
      listed = optionNames(source);
    } catch {
      return read as Partial<T>; // keys that cannot be listed (a revoked Proxy): nothing can be read, and no sink to tell
    }
    if (listed === undefined) {
      let onError: unknown;
      try {
        // One guarded read: a [[Get]] follows the objects' real chain, not the trap's answers, and a get trap that recurses throws.
        onError = readOption(source, 'onError', undefined).value;
      } catch {
        /* no sink to tell */
      }
      reportGuarded(
        onError as ((error: unknown) => unknown) | undefined,
        new Error(
          `${method}: ignoring options whose prototype chain cannot be walked (circular, or deeper than ${MAX_OPTION_LEVELS} levels)`,
        ),
      );
      return read as Partial<T>;
    }
    ({ names, own } = listed);
  }
  const unreadable: string[] = [];
  const unchecked: string[] = [];
  for (const name of names) {
    // Never an option, and ASSIGNING it would replace the result's prototype (round 20: JSON.parse makes an own `__proto__` key).
    if (name === '__proto__') continue;
    try {
      // Read with the application's object as the receiver: a class getter backed by a #private field works.
      const isOwn = own?.has(name);
      const option = readOption(source, name, isOwn);
      const value = option.value;
      if (option.unchecked) unchecked.push(name);
      if (value !== undefined || (isOwn ?? ObjectHasOwn(source, name))) {
        // Defined, never assigned: no setter of the result's prototype can run.
        ObjectDefineProperty(read, name, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    } catch {
      unreadable.push(name);
    }
  }
  if (unreadable.length > 0) {
    reportGuarded(
      read.onError as ((error: unknown) => unknown) | undefined,
      new Error(
        `${method}: ignoring options that cannot be read: ${unreadable.map((name) => `\`${name}\``).join(', ')}`,
      ),
    );
  }
  if (unchecked.length > 0) {
    reportGuarded(
      read.onError as ((error: unknown) => unknown) | undefined,
      new Error(
        `${method}: using as given options whose own-ness cannot be checked: ${unchecked.map((name) => `\`${name}\``).join(', ')}`,
      ),
    );
  }
  return read as Partial<T>;
}
