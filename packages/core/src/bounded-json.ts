import { ArrayIsArray, NumberIsFinite, ObjectKeys } from '@bugsee/util';
// A JSON copy in BOUNDED work. `JSON.stringify` re-expands an object every time it is referenced, so a value that shares its
// parts (`suppressed: [e, e]` down a chain, `{ a: x, b: x }` 64 levels deep) is 2^64 nodes of JSON, and a getter that returns a fresh
// object on every read is an infinite tree: round 15 took a Node host down with "JavaScript heap out of memory" from an `after` handler
// that left `exception.suppressed = [exception, exception]`. Every copy of a value the application controls (a crash, a marker field,
// an attribute bag, a thrown object's rendering) goes through here instead, under a budget of nodes, characters and depth.
// Runtime-portable, pure.

/** The default budget of one copy: values visited, characters of strings and keys, nesting depth. */
export const JSON_LIMITS: Readonly<{ nodes: number; chars: number; depth: number }> = {
  nodes: 25_000,
  chars: 16 * 1024 * 1024,
  depth: 256,
};

/** The default depth of a {@link lenientJsonTree} (the recovery marker's, unchanged since it was 64). */
export const LENIENT_DEPTH = 64;

/** What a copy may still spend. Pass ONE to several copies to bound them together (the fields of one marker). */
export class JsonBudget {
  nodes: number;
  chars: number;
  readonly depth: number;
  constructor(limits: Partial<typeof JSON_LIMITS> = {}) {
    this.nodes = limits.nodes ?? JSON_LIMITS.nodes;
    this.chars = limits.chars ?? JSON_LIMITS.chars;
    this.depth = limits.depth ?? JSON_LIMITS.depth;
  }
}

/** A value over its budget: too many nodes, characters, or levels. */
export class JsonLimitError extends Error {
  override name = 'JsonLimitError';
}

/** What {@link lenientJsonTree} gives for a value JSON cannot hold: left out of an object, `null` in a list (as `JSON.stringify` does). */
export const OMIT: unique symbol = Symbol('omit');

const budgetOf = (limits: Partial<typeof JSON_LIMITS> | JsonBudget | undefined, depth: number) =>
  limits instanceof JsonBudget ? limits : new JsonBudget({ depth, ...limits });

interface Walk {
  readonly budget: JsonBudget;
  readonly strict: boolean;
  readonly ancestors: Set<object>;
}

/** Spend `nodes` and `chars`: over the budget, a throw (strict) or `false`. */
function charge(walk: Walk, nodes: number, chars: number): boolean {
  walk.budget.nodes -= nodes;
  walk.budget.chars -= chars;
  if (!exhausted(walk)) return true;
  if (walk.strict) throw new JsonLimitError('over the JSON budget');
  return false;
}

const exhausted = (walk: Walk): boolean => walk.budget.nodes < 0 || walk.budget.chars < 0;

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

/** A boxed primitive (`new Number(1)`) as JSON reads it; the value itself when it is not one. */
function unboxed(value: object): unknown {
  if (value instanceof Number) return Number(value);
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return value.valueOf();
  if (value instanceof BigInt) return value.valueOf();
  return value;
}

/**
 * One value as JSON holds it (JSON's SerializeJSONProperty), or OMIT. EVERY value visited costs a node (a hole of a sparse list too), so
 * the work is bounded by the budget whatever the value is. Strict: what JSON throws, throws.
 */
function node(walk: Walk, key: string, input: unknown, depth: number): unknown {
  if (!charge(walk, 1, 0)) return OMIT;
  let value = input;
  if (isObject(value) || typeof value === 'bigint') {
    try {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      // not one the page put on a prototype (#912): that would turn every array or object into its result
      if (
        typeof toJSON === 'function' &&
        toJSON !== (Object.prototype as { toJSON?: unknown }).toJSON &&
        toJSON !== (Array.prototype as unknown as { toJSON?: unknown }).toJSON
      )
        value = toJSON.call(value, key);
    } catch (error) {
      if (walk.strict) throw error;
      return OMIT; // a throwing toJSON leaves out its own value, nothing around it
    }
  }
  if (isObject(value)) value = unboxed(value);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return charge(walk, 0, value.length) ? value : OMIT;
  if (typeof value === 'number') return NumberIsFinite(value) ? value + 0 : null; // + 0: JSON writes -0 as 0
  if (typeof value === 'bigint') {
    if (walk.strict) throw new TypeError('Do not know how to serialize a BigInt');
    return OMIT;
  }
  if (!isObject(value)) return OMIT; // undefined, a function, a symbol
  // The object whose toJSON made `value` is an ancestor too: a toJSON that returns a fresh object holding its owner never ends.
  const own = isObject(input) && input !== value ? [value, input] : [value];
  if (own.some((o) => walk.ancestors.has(o))) {
    if (walk.strict) throw new TypeError('Converting circular structure to JSON');
    return OMIT;
  }
  if (depth > walk.budget.depth) {
    if (walk.strict) throw new JsonLimitError(`nested deeper than ${walk.budget.depth} levels`);
    return OMIT;
  }
  for (const o of own) walk.ancestors.add(o);
  try {
    return container(walk, value, depth);
  } catch (error) {
    if (walk.strict) throw error;
    return OMIT; // a throwing getter or Proxy trap: the object it is in is left out
  } finally {
    for (const o of own) walk.ancestors.delete(o);
  }
}

/** A list or a record, its entries through {@link node}. Once the budget is spent (lenient), the rest is left out. */
function container(walk: Walk, value: object, depth: number): unknown {
  if (ArrayIsArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = node(walk, String(i), (value as unknown[])[i], depth + 1);
      if (item === OMIT && exhausted(walk)) break;
      out.push(item === OMIT ? null : item);
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const key of ObjectKeys(value)) {
    if (!charge(walk, 0, key.length)) break; // spent (by this key or the value before it): the rest left out
    const item = node(walk, key, (value as Record<string, unknown>)[key], depth + 1);
    if (item !== OMIT) out[key] = item;
  }
  return out;
}

/**
 * `JSON.parse(JSON.stringify(value))`, built in bounded work: what JSON throws (a cycle, a BigInt, a throwing toJSON or getter) throws,
 * and so does a value over the budget ({@link JsonLimitError}: more than `nodes` values, `chars` characters of strings and keys, or
 * `depth` levels). `undefined`, a function or a symbol at the top is `null` (as `JSON.parse(JSON.stringify(v) ?? 'null')`).
 * @internal
 */
export function jsonTree(
  value: unknown,
  limits?: Partial<typeof JSON_LIMITS> | JsonBudget,
): unknown {
  const walk: Walk = {
    budget: budgetOf(limits, JSON_LIMITS.depth),
    strict: true,
    ancestors: new Set(),
  };
  const tree = node(walk, '', value, 0);
  return tree === OMIT ? null : tree;
}

/**
 * `value` as JSON holds it, NEVER throwing: what JSON cannot hold (a cycle, a BigInt, a function, a symbol, a value deeper than
 * `depth`, {@link LENIENT_DEPTH} by default) is left out where it sits, an object with a throwing getter or toJSON as a whole, and once the
 * budget is spent everything after it. {@link OMIT} when nothing of it is held.
 * @internal
 */
export function lenientJsonTree(
  value: unknown,
  limits?: Partial<typeof JSON_LIMITS> | JsonBudget,
): unknown {
  const walk: Walk = {
    budget: budgetOf(limits, LENIENT_DEPTH),
    strict: false,
    ancestors: new Set(),
  };
  return node(walk, '', value, 0); // lenient: every throw is caught where it sits
}
