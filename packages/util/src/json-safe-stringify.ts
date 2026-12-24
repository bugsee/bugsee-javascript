import {
  ArrayIsArray,
  BigIntPrototypeValueOf,
  BooleanPrototypeValueOf,
  JSONStringify,
  MathMin,
  NumberPrototypeValueOf,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  ObjectKeys,
  ReflectApply,
  StringPrototypeValueOf,
} from './intrinsics';

/**
 * Bounds on what ONE call serializes (#734), so a logged object graph (an axios/undici-style error holding `config`, `request`, `response`)
 * cannot produce an unbounded number of nodes, string characters, or a deep walk on the application's own `console` call. Chosen by the SDK: neither the Android SDK (it logs
 * strings, it has no object serializer) nor bugsee/specs bounds a logged object's size. A value within every bound is serialized exactly as
 * `JSON.stringify` would.
 *
 * - depth: an object or array nested deeper than this (the root is depth 1; 12 keeps the console interceptor's own 5-deep Error chain, which an AggregateError spends two levels per link on, whole) becomes `"[Object]"` / `"[Array]"`, and is not entered.
 * - keys: an object with more own enumerable keys keeps the first ones and gains a `"[Truncated]": true` entry; the rest are never read.
 * - array items: a longer array keeps the first ones and ends with a `"[Truncated]"` element; the rest are never read.
 * - strings: no string value is longer than the string bound, and all of them together fit the character bound (see below).
 * - objects: after this many objects and arrays in total, every further one becomes `"[Truncated]"` and is not entered.
 * Not bounded: the length of a property NAME (a key is source text, not data; only a copied too-wide object is rewritten).
 *
 * What is bounded, in total: the output is about the character bound (the string text, markers of a cut string included) plus small per-value constants that sit
 * OUTSIDE that budget: a string past the bound prints as `""` (about 3 characters with its comma), the `"[Truncated]"` element of a cut array (about 14), the
 * `"[Truncated]": true` entry of a copied object, and the `"[Object]"` / `"[Array]"` / `"[Truncated]"` placeholders. Each is paid at most once per value, and the
 * number of values is itself bounded by the object bound (500 objects and arrays) and the key and item bounds (100 each).
 */
export const MAX_STRINGIFY_DEPTH = 12;
export const MAX_STRINGIFY_KEYS = 100;
export const MAX_STRINGIFY_ARRAY_ITEMS = 100;
export const MAX_STRINGIFY_OBJECTS = 500;
/** A string longer than this is cut and ends with `"…[Truncated]"`; and all strings of one call share the total below (a later string gets what remains). */
export const MAX_STRINGIFY_STRING = 8192;
export const MAX_STRINGIFY_CHARS = 65_536;
const TRUNCATED = '[Truncated]';
const CUT = `…${TRUNCATED}`;
/** The index of the marker element in a truncated array (as a replacer key). */
const ARRAY_MARKER_KEY = String(MAX_STRINGIFY_ARRAY_ITEMS);

type Brand = (this: object) => unknown;
/** Each brand check throws unless the value really is that kind of wrapper (in any realm), which `instanceof` cannot tell. */
const STRING_BRANDS: readonly Brand[] = [StringPrototypeValueOf];
const BIGINT_BRANDS: readonly Brand[] = [BigIntPrototypeValueOf];
const NUMBER_BRANDS: readonly Brand[] = [NumberPrototypeValueOf, BooleanPrototypeValueOf];

/** Captured at load, like the intrinsics: a later replacement of the global does not redirect the stack-limit handling. */
const ErrorClass = Error as unknown as { stackTraceLimit: unknown };

/** Puts the stack limit back. Never throws: were it made read-only meanwhile, a redefinition is tried, and failing that it stays as it is. */
function restoreLimit(value: unknown): void {
  try {
    ErrorClass.stackTraceLimit = value;
  } catch {
    try {
      ObjectDefineProperty(ErrorClass, 'stackTraceLimit', { value });
    } catch {
      // not restorable; the next check sees it is not writable and does not silence again
    }
  }
}

/**
 * What a boxed primitive of one of `brands` holds (`new String('a')`, `Object(1n)`), or `undefined` when `value` is none. Reads no property and fires no
 * Proxy trap or getter (a Proxy is never a wrapper, it has no internal slot).
 *
 * A failed check throws and is caught, and V8 captures a stack trace for every error it throws, at a cost that grows with `Error.stackTraceLimit` and the
 * stack depth (11 ms for 500 objects at limit Infinity on a 200-deep stack). So where `Error.stackTraceLimit` is, RIGHT NOW, a writable data property
 * (assigning it runs no setter; absent on Firefox, an accessor or read-only elsewhere) the limit is 0 while the checks run and restored after. It is looked
 * up on every call because an application getter, run between two checks, may redefine it; nothing but these built-in `valueOf` calls (taken by
 * `ReflectApply`, so a patched `Function.prototype.call` is not run) runs between the set and the restore, so no user code can observe the change.
 */
function unboxed(value: object, brands: readonly Brand[]): unknown {
  const limit = ObjectGetOwnPropertyDescriptor(ErrorClass, 'stackTraceLimit');
  const silence = limit !== undefined && limit.writable === true;
  if (silence) {
    ErrorClass.stackTraceLimit = 0;
  }
  try {
    // An index loop: `for…of` would run the application-patchable array iterator while the limit is 0.
    for (let i = 0; i < brands.length; i++) {
      try {
        return ReflectApply(brands[i] as Brand, value, []);
      } catch {
        // not this kind of wrapper
      }
    }
    return undefined;
  } finally {
    if (silence) {
      restoreLimit(limit.value);
    }
  }
}

/** `value` itself when it is within the key / item bound, else a copy of its first entries plus the marker (reading only the first bound entries). */
function boundWidth(
  value: object,
  truncatedArrays: WeakSet<object>,
  isNumberWrapper: (value: object) => boolean,
  bigintText: (value: object) => string | undefined,
): object | string {
  if (ArrayIsArray(value)) {
    if (value.length <= MAX_STRINGIFY_ARRAY_ITEMS) {
      return value;
    }
    const items: unknown[] = [];
    for (let i = 0; i < MAX_STRINGIFY_ARRAY_ITEMS; i++) {
      items.push(value[i]);
    }
    items.push(TRUNCATED);
    // The replacer recognises the marker by its holder and index, so the string bounds (and a `mapValue`) never touch it
    truncatedArrays.add(items);
    return items;
  }
  const source = value as Record<string, unknown>;
  // The own-key list, as JSON.stringify builds it (no value is read here, so a getter runs no more often than JSON.stringify alone would run it).
  // `for…in` would also walk every inherited key, which JSON.stringify never pays for.
  const keys = ObjectKeys(source);
  if (keys.length === 0) {
    // A BigInt wrapper has no own keys (JSON.stringify would throw on it, so it must be told here); an object with keys is not asked.
    return bigintText(value) ?? value;
  }
  if (keys.length <= MAX_STRINGIFY_KEYS) {
    return value;
  }
  // Too wide to keep whole: but a Number / Boolean wrapper is a number or boolean to JSON, and a BigInt wrapper a decimal string, whatever keys they carry
  if (isNumberWrapper(value)) {
    return value;
  }
  const big = bigintText(value);
  if (big !== undefined) {
    return big;
  }
  // Only a too-wide object is copied, reading exactly its first keys.
  // No prototype: an own `__proto__` key must stay a plain entry, not re-parent the copy.
  const copy = ObjectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < MAX_STRINGIFY_KEYS; i++) {
    const key = keys[i] as string;
    copy[key] = source[key];
  }
  copy[TRUNCATED] = true;
  return copy;
}

/** What a value that cannot be serialized at all becomes. Valid JSON, so the result always parses. */
const UNSERIALIZABLE = '"[Unserializable]"';

/**
 * `JSON.stringify` that NEVER throws, for serializing arbitrary captured data. Circular references
 * become `"[Circular]"`; BigInt becomes its decimal string. Values JSON omits at the top level
 * (undefined, functions, symbols) yield `"null"`. Anything that cannot be serialized at all yields
 * `"[Unserializable]"`.
 *
 * Totality is the contract, not a bonus. This runs inside the console interceptor's patched
 * `console.log`, so a throw does not merely lose one captured value — it surfaces inside the
 * APPLICATION's own call, which the SDK must never do. Circular references and BigInt were handled
 * explicitly; everything else was not, and "everything else" is reachable with ordinary application
 * objects:
 *   - a getter that throws (ORM row proxies, MobX/Vue reactives read outside their scope, detached
 *     DOM nodes) — `JSON.stringify` invokes it and propagates;
 *   - a `toJSON()` that throws, same;
 *   - a Proxy whose traps throw;
 *   - a deeply nested object, which overflows the recursion `JSON.stringify` does internally.
 *
 * Note: repeated (non-circular) references to the same object are also reported as `"[Circular]"`
 * — a deliberate simplification to keep this non-throwing and allocation-light.
 *
 * `mapValue` (optional) sees every value the serializer visits (the root included, after `toJSON`) and returns the value to serialize in its
 * place; a string it returns is not walked (it is cut at the string bounds like any other). It is how a caller rewrites nested data (the console interceptor scrubs stacks)
 * without a second walk. A hook that throws yields the `"[Unserializable]"` placeholder, never a throw.
 */
export function jsonSafeStringify(
  value: unknown,
  space?: string | number,
  mapValue?: (value: unknown) => unknown,
): string {
  const seen = new WeakSet<object>();
  try {
    return stringify(value, seen, space, mapValue);
  } catch {
    // Deliberately swallowed: there is no safe way to report it from here (this is the app's call
    // stack), and the placeholder tells whoever reads the capture exactly what happened.
    return UNSERIALIZABLE;
  }
}

function stringify(
  value: unknown,
  seen: WeakSet<object>,
  space: string | number | undefined,
  mapValue: ((value: unknown) => unknown) | undefined,
): string {
  // Depth of every object handed to JSON.stringify, so the holder (`this`) of a visited value tells its depth; the root's holder is not in it.
  const depths = new WeakMap<object, number>();
  let objects = 0;
  let chars = 0;
  let exhausted = false;
  const truncatedArrays = new WeakSet<object>();
  const bigintText = (candidate: object): string | undefined => {
    const inner = unboxed(candidate, BIGINT_BRANDS);
    return inner === undefined ? undefined : (inner as bigint).toString();
  };
  const isNumberWrapper = (candidate: object): boolean =>
    unboxed(candidate, NUMBER_BRANDS) !== undefined;
  // A string within both bounds is returned as it is. Over one, it keeps what still fits and ends with the marker (counted); once the character
  // bound is spent (its OWN flag: a string cut at the string bound does not stand for it), the first string after it is the bare marker and every later one is empty, so the output does not grow by a marker per string.
  const boundString = (text: string): string => {
    if (text.length <= MAX_STRINGIFY_STRING && chars + text.length <= MAX_STRINGIFY_CHARS) {
      chars += text.length;
      return text;
    }
    if (chars >= MAX_STRINGIFY_CHARS) {
      const marker = exhausted ? '' : CUT;
      exhausted = true;
      return marker;
    }
    const kept = MathMin(text.length, MAX_STRINGIFY_STRING, MAX_STRINGIFY_CHARS - chars);
    chars += kept + CUT.length;
    // A cut that used up the budget carries its marker: the strings after it need no second one
    exhausted = chars >= MAX_STRINGIFY_CHARS;
    return text.slice(0, kept) + CUT;
  };
  const result = JSONStringify(
    value,
    function (this: unknown, key: string, mapped: unknown): unknown {
      if (key === ARRAY_MARKER_KEY && truncatedArrays.has(this as object)) {
        return TRUNCATED;
      }
      const val = mapValue === undefined ? mapped : mapValue(mapped);
      if (typeof val === 'bigint') {
        return boundString(val.toString());
      }
      if (typeof val === 'string') {
        return boundString(val);
      }
      if (typeof val === 'object' && val !== null) {
        // A boxed primitive is a primitive to JSON, and to this. String: its text, bounded, told up front (its keys are one per character). BigInt: its decimal string
        // (JSON.stringify would throw), told where the key list is empty. Number and Boolean wrappers within every bound are just returned whole, as any object is, and
        // JSON.stringify prints the number or boolean; only where a bound would act on them (repeated, too deep, over the object count, too wide) are they told
        // apart, and then left whole to JSON.stringify as leaves.
        const isArray = ArrayIsArray(val);
        if (!isArray) {
          // A String's keys are one per character, so it is told before any key is listed
          if (unboxed(val, STRING_BRANDS) !== undefined) {
            return boundString(String(val));
          }
        }
        const depth = (depths.get(this as object) ?? 0) + 1;
        if (seen.has(val) || depth > MAX_STRINGIFY_DEPTH || objects >= MAX_STRINGIFY_OBJECTS) {
          if (!isArray) {
            const big = bigintText(val);
            if (big !== undefined) {
              return boundString(big);
            }
            if (isNumberWrapper(val)) {
              return val;
            }
          }
          if (seen.has(val)) {
            return '[Circular]';
          }
          if (depth > MAX_STRINGIFY_DEPTH) {
            return isArray ? '[Array]' : '[Object]';
          }
          return TRUNCATED;
        }
        objects++;
        seen.add(val);
        const bounded = boundWidth(val, truncatedArrays, isNumberWrapper, bigintText);
        if (typeof bounded === 'string') {
          return boundString(bounded);
        }
        depths.set(bounded, depth);
        return bounded;
      }
      return val;
    },
    space,
  );
  return result ?? 'null';
}
