// Test support (#859): what a hostile page can do to `Array.prototype` (and `Function.prototype.bind`) to read what a plain array would
// hold. Every hook only RECORDS what it is handed (through null-prototype state and string tests, never an array), and calls on to the original,
// so the code under test behaves as it would without the page. `leaks()` is how many times a hook was handed a value `isLeak` accepts.
//
// Never use an array, `for...of`, or an array method between `install` and `restore` in the test body: they would reach these hooks.

type Obj = Record<PropertyKey, unknown>;

export interface ArrayTraps {
  /** How many times a hook saw a value `isLeak` accepts. */
  leaks(): number;
  /** How many times any hook ran at all (diagnostics; the control test needs it to be > 0). */
  calls(): number;
  restore(): void;
}

const INDEXES = 300;
const METHODS =
  'push pop shift unshift splice slice filter map forEach find findIndex findLast findLastIndex indexOf lastIndexOf includes concat join reduce reduceRight some every flat flatMap at fill copyWithin'.split(
    ' ',
  );

export function installArrayTraps(
  isLeak: (text: string) => boolean,
  options: { bind?: boolean; objectPrototype?: boolean } = {},
): ArrayTraps {
  const proto = Array.prototype as unknown as Obj;
  const state = Object.create(null) as { leaks: number; calls: number };
  state.leaks = 0;
  state.calls = 0;
  const stringify = JSON.stringify;
  const look = (value: unknown): void => {
    state.calls += 1;
    try {
      const text = typeof value === 'string' ? value : stringify(value);
      if (typeof text === 'string' && isLeak(text)) {
        state.leaks += 1;
      }
    } catch {
      // unreadable (a cycle, a Proxy): nothing was leaked through it
    }
  };
  const lookAll = (values: ArrayLike<unknown>): void => {
    for (let i = 0; i < values.length; i += 1) {
      look(values[i]);
    }
  };

  const saved = Object.create(null) as Record<string, PropertyDescriptor | undefined>;
  const own = (key: PropertyKey): PropertyDescriptor | undefined =>
    Object.getOwnPropertyDescriptor(Array.prototype, key);
  // Key lists are null-prototype records with a counter, never arrays: a `push` here would itself run into the hooks being installed.
  const keys = Object.create(null) as Record<number, string> & { n?: number };
  keys.n = 0;
  const keep = (key: string): void => {
    saved[key] = own(key);
    keys[keys.n as number] = key;
    keys.n = (keys.n as number) + 1;
  };

  // 1. index setters/getters on 0..N: a write past the end of any array walks the prototype chain into these.
  for (let i = 0; i < INDEXES; i += 1) {
    const key = String(i);
    keep(key);
    Object.defineProperty(Array.prototype, key, {
      configurable: true,
      get: () => undefined,
      set: (value: unknown) => look(value),
    });
  }
  // 2. replaced methods: record the receiver and the arguments, then call the original.
  for (const name of METHODS) {
    const original = proto[name] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof original !== 'function') {
      continue;
    }
    keep(name);
    Object.defineProperty(Array.prototype, name, {
      configurable: true,
      writable: true,
      value: function (this: unknown, ...args: unknown[]): unknown {
        look(this);
        lookAll(args);
        return Reflect.apply(original, this, args);
      },
    });
  }
  // 3. the iterator.
  const originalIterator = (Array.prototype as unknown as Obj)[Symbol.iterator] as () => unknown;
  keep(Symbol.iterator as unknown as string);
  Object.defineProperty(Array.prototype, Symbol.iterator, {
    configurable: true,
    writable: true,
    value: function (this: unknown): unknown {
      look(this);
      return Reflect.apply(originalIterator, this, []);
    },
  });
  // 4. species: `splice`/`filter`/`slice` build their result through `constructor[Symbol.species]`.
  keep('constructor');
  function Species(): unknown {
    return new Proxy([], {
      set(target, key, value): boolean {
        look(value);
        return Reflect.set(target, key, value);
      },
      defineProperty(target, key, descriptor): boolean {
        look(descriptor.value);
        return Reflect.defineProperty(target, key, descriptor);
      },
    });
  }
  function Trap(): void {}
  Object.defineProperty(Trap, Symbol.species, { value: Species });
  Object.defineProperty(Array.prototype, 'constructor', {
    configurable: true,
    writable: true,
    value: Trap,
  });
  // 5. `Function.prototype.bind`: the wrapper it returns would be handed every row sent through a sink bound with it.
  let originalBind: PropertyDescriptor | undefined;
  if (options.bind === true) {
    originalBind = Object.getOwnPropertyDescriptor(Function.prototype, 'bind');
    const bind = Function.prototype.bind;
    Object.defineProperty(Function.prototype, 'bind', {
      configurable: true,
      writable: true,
      value: function (this: (...a: unknown[]) => unknown, receiver: unknown): unknown {
        return (...args: unknown[]): unknown => {
          lookAll(args);
          return Reflect.apply(
            bind.call(this, receiver) as (...a: unknown[]) => unknown,
            undefined,
            args,
          );
        };
      },
    });
  }

  // 6. `Object.prototype`: an index setter (a null-prototype store is the only thing that stops a write past the end from reaching it) and
  // getters for names an options bag may LACK (they run with `this` = the bag, and read the nonce off it).
  const objectKeys = Object.create(null) as Record<number, string> & { n?: number };
  objectKeys.n = 0;
  const objectSaved = Object.create(null) as Record<string, PropertyDescriptor | undefined>;
  if (options.objectPrototype === true) {
    const hook = (key: string, descriptor: PropertyDescriptor): void => {
      objectSaved[key] = Object.getOwnPropertyDescriptor(Object.prototype, key);
      objectKeys[objectKeys.n as number] = key;
      objectKeys.n = (objectKeys.n as number) + 1;
      Object.defineProperty(Object.prototype, key, { configurable: true, ...descriptor });
    };
    for (let i = 0; i < INDEXES; i += 1) {
      hook(String(i), { get: () => undefined, set: (value: unknown) => look(value) });
    }
    const names = 'now onError transport setTimeout global ring maxBuffer nonce'.split(' ');
    for (let i = 0; i < names.length; i += 1) {
      hook(names[i] as string, {
        get(this: unknown): unknown {
          // Only a bag that holds a nonce is of interest (`this` may be `globalThis` or anything else that lacks the name).
          if (typeof this === 'object' && this !== null && Object.hasOwn(this, 'nonce')) {
            look((this as { nonce: unknown }).nonce);
          }
          return undefined;
        },
        set(): void {},
      });
    }
  }

  return {
    leaks: () => state.leaks,
    calls: () => state.calls,
    restore(): void {
      for (let i = 0; i < (keys.n as number); i += 1) {
        const key = keys[i] as string;
        const descriptor = saved[key];
        if (descriptor === undefined) {
          delete (Array.prototype as unknown as Obj)[key];
        } else {
          Object.defineProperty(Array.prototype, key, descriptor);
        }
      }
      for (let i = 0; i < (objectKeys.n as number); i += 1) {
        const key = objectKeys[i] as string;
        const descriptor = objectSaved[key];
        if (descriptor === undefined) {
          delete (Object.prototype as unknown as Obj)[key];
        } else {
          Object.defineProperty(Object.prototype, key, descriptor);
        }
      }
      if (originalBind !== undefined) {
        Object.defineProperty(Function.prototype, 'bind', originalBind);
      }
    },
  };
}
