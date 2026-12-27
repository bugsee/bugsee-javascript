// Test support (#859): EVERY page-reachable built-in, patched the way a hostile page could patch it, BEFORE the SDK under test runs. Each hook
// scans `this` and the arguments (and a return value) for the needles (the nonces) and then calls the original, so the code under test
// behaves exactly as without the page. The SDK modules were loaded before this runs: whatever they pinned at load is out of reach, whatever
// they look up afterwards is not, which is what this finds.
//
// The scanner never calls a patched built-in itself: it uses references saved first, and a re-entrancy flag sends anything it triggers straight
// to the original.

type Fn = (...args: unknown[]) => unknown;
type Obj = Record<PropertyKey, unknown>;

export interface FullTraps {
  /** How many times a hook was handed a needle. */
  leaks(): number;
  /** Where the first few leaks were seen ("Array.prototype.push", "Object.prototype[0]=", ...). */
  where(): string;
  /** What a page `setTimeout` (or any page code) can do at any moment: read the realm-wide RegExp statics and have them checked for a nonce. */
  probeStatics(label: string): void;
  /** How many hooks fired at all: proves the traps are live. */
  calls(): number;
  restore(): void;
}

const INDEXES = 64;

/**
 * @param needles strings no hook may ever be handed (the nonces).
 * @param isSensitive objects no hook may ever be handed or return either (the ring, the bridge slot): their secrets live in closures, which a
 *   structural scan cannot see.
 */
export function installFullTraps(
  needles: string[],
  isSensitive?: (value: object) => boolean,
): FullTraps {
  // Everything the scanner needs, saved before anything is patched.
  const gopn = Object.getOwnPropertyNames;
  const gops = Object.getOwnPropertySymbols;
  const gopd = Object.getOwnPropertyDescriptor;
  const defineProperty = Object.defineProperty;
  const create = Object.create;
  const apply = Reflect.apply;
  const includes = String.prototype.includes;
  const needleList = Object.create(null) as Record<number, string> & { n?: number };
  needleList.n = needles.length;
  for (let i = 0; i < needles.length; i += 1) needleList[i] = needles[i] as string;
  const state = Object.create(null) as {
    leaks: number;
    calls: number;
    where: string;
    busy: boolean;
    path: string;
  };
  state.leaks = 0;
  state.path = '';
  state.calls = 0;
  state.where = '';
  state.busy = false;

  const hasNeedle = (text: string): boolean => {
    for (let i = 0; i < (needleList.n as number); i += 1) {
      if (apply(includes, text, [needleList[i]]) as boolean) return true;
    }
    return false;
  };
  // A shallow-ish structural scan over own DATA properties only (a getter is never run, a Proxy trap is never fired by a descriptor read... a Proxy's
  // getOwnPropertyDescriptor trap can run, so Proxies are skipped by the `isProxy` guard below).
  // Own data members that hold a secret by NAME: the JS-minted control token is random per session, so it cannot be a needle.
  const SECRET_KEYS = [
    'tok',
    'token',
    'nativeSecret',
    'drainSecret',
    'controlNonce',
    'captureNonce',
    'nonce',
  ];
  const scan = (value: unknown, depth: number): boolean => {
    if (typeof value === 'string') return hasNeedle(value);
    if (typeof value !== 'object' || value === null || depth === 0) return false;
    if (isSensitive?.(value) === true) {
      state.path += '<sensitive object>';
      return true;
    }
    let names: string[];
    try {
      names = gopn(value);
    } catch {
      return false;
    }
    const limit = names.length < 60 ? names.length : 60;
    for (let i = 0; i < limit; i += 1) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = gopd(value, names[i] as string);
      } catch {
        continue;
      }
      if (descriptor !== undefined && 'value' in descriptor) {
        if (names[i] === 'bridge' && typeof descriptor.value === 'object') {
          // the host bridge: `post` reaches native stamped with the capture nonce, `end` finishes the session. An options object that holds it must never be handed to page code.
          state.path = '.bridge (the host bridge handle)';
          return true;
        }
        if (typeof descriptor.value === 'string') {
          for (let k = 0; k < SECRET_KEYS.length; k += 1) {
            if (names[i] === SECRET_KEYS[k]) {
              state.path = `.${names[i]} (a secret member)`;
              return true;
            }
          }
        }
        if (scan(descriptor.value, depth - 1)) {
          state.path = `.${names[i]}${state.path}`;
          return true;
        }
      }
    }
    return false;
  };
  // The realm-wide RegExp legacy statics: any page script can read them with no patching at all, and a successful match anywhere (an SDK regex run over a
  // stamped row) updates every one of them. Read from every hook, and exposed for a page `setTimeout` to read too.
  const STATIC_NAMES = [
    'input',
    '$_',
    'lastMatch',
    '$&',
    'lastParen',
    '$+',
    'leftContext',
    '$`',
    'rightContext',
    "$'",
    '$1',
    '$2',
    '$3',
    '$4',
    '$5',
    '$6',
    '$7',
    '$8',
    '$9',
  ];
  const readStatics = (): string => {
    let all = '';
    for (let i = 0; i < STATIC_NAMES.length; i += 1) {
      try {
        all += `${String((RegExp as unknown as Obj)[STATIC_NAMES[i] as string])}\u0000`;
      } catch {
        // unreadable
      }
    }
    return all;
  };
  const look = (label: string, values: unknown[]): void => {
    const statics = readStatics();
    if (hasNeedle(statics)) {
      state.leaks += 1;
      if (state.where.length < 900) state.where += `${label} @RegExp statics; `;
    }
    state.calls += 1;
    for (let i = 0; i < values.length; i += 1) {
      state.path = '';
      if (scan(values[i], 3)) {
        state.leaks += 1;
        if (state.where.length < 900) state.where += `${label} @arg${i}${state.path}; `;
        return;
      }
    }
  };
  /** Run `fn` with the scanner's own work excluded from further scanning. */
  const guarded = (label: string, values: () => unknown[]): void => {
    if (state.busy) return;
    state.busy = true;
    try {
      look(label, values());
    } finally {
      state.busy = false;
    }
  };

  // Descriptors are handed to `defineProperty` as null-prototype objects: it asks them for `get`/`set`, which would reach the `Object.prototype`
  // hooks installed below and fail the definition itself.
  const plain = (descriptor: PropertyDescriptor): PropertyDescriptor => {
    const out = create(null) as Obj;
    const keys = ['value', 'writable', 'get', 'set', 'enumerable', 'configurable'] as const;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i] as keyof PropertyDescriptor;
      if (gopd(descriptor, key) !== undefined) out[key] = descriptor[key];
    }
    return out as PropertyDescriptor;
  };
  const restorers = Object.create(null) as Record<number, () => void> & { n?: number };
  restorers.n = 0;
  const remember = (fn: () => void): void => {
    restorers[restorers.n as number] = fn;
    restorers.n = (restorers.n as number) + 1;
  };
  const replace = (
    target: object,
    key: PropertyKey,
    descriptor: PropertyDescriptor,
    label: string,
  ): void => {
    void label;
    const previous = gopd(target, key);
    remember(() => {
      if (previous === undefined) delete (target as Obj)[key];
      else defineProperty(target, key, plain(previous));
    });
    defineProperty(target, key, plain(descriptor));
  };
  const wrap = (target: object, key: PropertyKey, label: string): void => {
    const descriptor = gopd(target, key);
    if (
      descriptor === undefined ||
      descriptor.configurable !== true ||
      typeof descriptor.value !== 'function'
    )
      return;
    const original = descriptor.value as Fn;
    if (key === 'constructor') return;
    replace(
      target,
      key,
      {
        ...descriptor,
        value: function (this: unknown, ...args: unknown[]): unknown {
          guarded(label, () => [this, args]);
          const result = apply(original, this, args);
          guarded(`${label} -> result`, () => [result]);
          return result;
        },
      },
      label,
    );
  };
  const wrapAll = (target: object, name: string, skip: string[] = []): void => {
    const keys = gopn(target);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i] as string;
      let skipped = false;
      for (let j = 0; j < skip.length; j += 1) if (skip[j] === key) skipped = true;
      if (!skipped) wrap(target, key, `${name}.${key}`);
    }
    const symbols = gops(target);
    for (let i = 0; i < symbols.length; i += 1)
      wrap(target, symbols[i] as symbol, `${name}[${String(symbols[i])}]`);
  };

  // Index setters/getters: a write past the end of an array (Array.prototype) or of any object (Object.prototype) lands in the setter.
  const indexTrap = (target: object, name: string): void => {
    for (let i = 0; i < INDEXES; i += 1) {
      replace(
        target,
        String(i),
        {
          configurable: true,
          get: () => undefined,
          // Records, then does what the write would have done without the page: an own data property on the receiver (a setter that swallows the
          // value would only break the SDK's own arrays, which is a different failure from a leak).
          set(this: object, value: unknown): void {
            guarded(`${name}[${i}]=`, () => [value]);
            defineProperty(
              this,
              String(i),
              plain({ value, writable: true, enumerable: true, configurable: true }),
            );
          },
        },
        name,
      );
    }
  };
  // Named getters an options bag may lack: they run with `this` = the bag.
  const getterTrap = (target: object, name: string, names: string[]): void => {
    for (let i = 0; i < names.length; i += 1) {
      replace(
        target,
        names[i] as string,
        {
          configurable: true,
          get(this: unknown) {
            guarded(`${name}.${names[i]} getter`, () => [this]);
            return undefined;
          },
          set(): void {},
        },
        name,
      );
    }
  };

  // The prototypes and namespaces a page owns.
  wrapAll(Array.prototype, 'Array.prototype');
  wrapAll(Object.prototype, 'Object.prototype');
  wrapAll(Function.prototype, 'Function.prototype');
  // `bind` returns a function the page controls: it sees every argument the bound function is later called with (every row sent through a sink).
  {
    const originalBind = Function.prototype.bind as unknown as Fn;
    replace(
      Function.prototype,
      'bind',
      {
        configurable: true,
        writable: true,
        value: function (this: unknown, ...args: unknown[]): unknown {
          guarded('Function.prototype.bind', () => [this, args]);
          const bound = apply(originalBind, this, args) as Fn;
          return function (this: unknown, ...callArgs: unknown[]): unknown {
            guarded('bound function call', () => [callArgs]);
            return apply(bound, this, callArgs);
          };
        },
      },
      'Function.prototype.bind',
    );
  }
  wrapAll(String.prototype, 'String.prototype');
  wrapAll(RegExp.prototype, 'RegExp.prototype');
  wrapAll(Map.prototype, 'Map.prototype');
  wrapAll(Set.prototype, 'Set.prototype');
  wrapAll(WeakMap.prototype, 'WeakMap.prototype');
  wrapAll(WeakSet.prototype, 'WeakSet.prototype');
  wrapAll(Promise.prototype, 'Promise.prototype');
  wrapAll(Object, 'Object', ['prototype']);
  wrapAll(Array, 'Array', ['prototype']);
  wrapAll(Reflect, 'Reflect');
  wrapAll(JSON, 'JSON');
  wrapAll(Number, 'Number', ['prototype']);
  wrapAll(Math, 'Math');
  wrapAll(Symbol, 'Symbol', ['prototype']);
  wrapAll(Promise, 'Promise', ['prototype']);
  indexTrap(Array.prototype, 'Array.prototype');
  indexTrap(Object.prototype, 'Object.prototype');
  // (`get`/`set` getters are NOT here: a getter on those names breaks EVERY `defineProperty` literal on the page, the SDK's own included, which is a
  // denial of service rather than a leak; report-guarded.test.ts covers that name pair where a nonce is in the descriptor.)
  getterTrap(Object.prototype, 'Object.prototype', [
    'now',
    'onError',
    'transport',
    'setTimeout',
    'global',
    'ring',
    'maxBuffer',
    'nonce',
    'captureNonce',
    'controlNonce',
    'carrier',
    'scheduler',
    'toJSON',
    'then',
    'token',
    'tok',
    'nativeSecret',
    'drainSecret',
    'onHeld',
    // members the capture store / obscuring channel / report pipeline read off an options object that holds the host bridge, when the host gave none
    'timeOrigin',
    'wallNow',
    'resizeObserver',
    'state',
    'late',
    'port',
  ]);
  // Members the SDK WRITES onto plain objects before they exist (`progress.slot = ...`, `late.port = ...`): the write lands in a page setter. It is recorded,
  // then done as an own data property of the receiver, so the SDK behaves as it would without the page.
  for (const name of ['slot', 'mine', 'port', 'late']) {
    replace(
      Object.prototype,
      name,
      {
        configurable: true,
        get: () => undefined,
        set(this: object, value: unknown): void {
          // Any call is a leak: the values written are the slot, the session, the late-port state and the doorbell port, none of which a page may be handed.
          if (!state.busy) {
            state.leaks += 1;
            if (state.where.length < 900) state.where += `Object.prototype.${name} setter; `;
          }
          defineProperty(
            this,
            name,
            plain({ value, writable: true, enumerable: true, configurable: true }),
          );
        },
      },
      'Object.prototype setter',
    );
  }
  // The pieces a token is made from: `Number.prototype`, the typed-array prototype (`every`, the iterator...) and the realm's `Crypto.prototype`.
  wrapAll(Number.prototype, 'Number.prototype');
  wrapAll(Object.getPrototypeOf(Uint8Array.prototype), '%TypedArray%.prototype');
  {
    const cryptoProto = (globalThis as { Crypto?: { prototype?: object } }).Crypto?.prototype;
    if (cryptoProto !== undefined) {
      const original = (cryptoProto as Obj).getRandomValues as Fn | undefined;
      if (typeof original === 'function') {
        replace(
          cryptoProto,
          'getRandomValues',
          {
            configurable: true,
            writable: true,
            value: function (this: unknown, ...args: unknown[]): unknown {
              // The SDK draws the 16 bytes of the control token with the method it pinned at load: a call of the LIVE method with a 16-byte buffer is the token's source.
              const target = args[0] as { byteLength?: number } | undefined;
              if (target !== undefined && target.byteLength === 16 && !state.busy) {
                state.leaks += 1;
                if (state.where.length < 900)
                  state.where += 'live crypto.getRandomValues(16 bytes); ';
              }
              return apply(original, this, args);
            },
          },
          'Crypto.prototype.getRandomValues',
        );
      }
    }
  }
  // The ACTIVE part: bindings a page can replace AFTER the bundle loaded (the traps are installed after the modules were imported, which is the same position).
  // The `Uint8Array` constructor: a page that keeps the buffer a 16-byte draw is made into holds the control token.
  {
    const OriginalUint8Array = Uint8Array;
    const Patched = function (this: unknown, ...args: unknown[]): unknown {
      if (args[0] === 16 && !state.busy) {
        state.leaks += 1;
        if (state.where.length < 900) state.where += 'live new Uint8Array(16); ';
      }
      return Reflect.construct(
        OriginalUint8Array,
        args,
        new.target === undefined ? OriginalUint8Array : new.target,
      );
    } as unknown as Uint8ArrayConstructor;
    defineProperty(Patched, 'prototype', plain({ value: OriginalUint8Array.prototype }));
    replace(
      globalThis,
      'Uint8Array',
      { configurable: true, writable: true, value: Patched },
      'global Uint8Array',
    );
  }
  // `globalThis` itself re-pointed at a decoy that forwards everything (so the session behaves the same) but flags a read or write of the keys a WebView
  // bridge and the carrier live under: code that still looks the global up at call time would hand the decoy its rows and its slot.
  {
    const realGlobal = globalThis as unknown as Record<PropertyKey, unknown>;
    const WATCHED = ['BugseeBridge', 'webkit', '__bugsee_bridge', '__BUGSEE__'];
    const watched = (key: PropertyKey): void => {
      for (let i = 0; i < WATCHED.length; i += 1) {
        if (key === WATCHED[i] && !state.busy) {
          state.leaks += 1;
          if (state.where.length < 900) state.where += `live globalThis.${String(key)}; `;
        }
      }
    };
    const decoy = new Proxy(realGlobal, {
      get(target, key) {
        watched(key);
        return Reflect.get(target, key, target);
      },
      set(target, key, value) {
        watched(key);
        return Reflect.set(target, key, value, target);
      },
      has(target, key) {
        watched(key);
        return Reflect.has(target, key);
      },
    });
    replace(
      globalThis,
      'globalThis',
      { configurable: true, writable: true, value: decoy },
      'global globalThis',
    );
  }
  // The iterator objects: `for...of`, spread and destructuring call `next` on them and every value that comes out passes through it.
  {
    const iterators = [
      Object.getPrototypeOf([][Symbol.iterator]()),
      Object.getPrototypeOf(new Map()[Symbol.iterator]()),
      Object.getPrototypeOf(new Set()[Symbol.iterator]()),
      Object.getPrototypeOf(''[Symbol.iterator]()),
    ] as Array<{ next: Fn }>;
    for (let i = 0; i < iterators.length; i += 1) {
      const proto = iterators[i] as { next: Fn };
      const originalNext = proto.next;
      replace(
        proto,
        'next',
        {
          configurable: true,
          writable: true,
          value: function (this: unknown, ...args: unknown[]): unknown {
            const result = apply(originalNext, this, args);
            guarded(`iterator #${i} next`, () => [result]);
            return result;
          },
        },
        'iterator.next',
      );
    }
  }
  // Species: `splice`/`filter`/`slice`/`map`/`concat` build their result through `constructor[Symbol.species]`.
  function Species(): unknown {
    return new Proxy([], {
      set(target, key, value): boolean {
        guarded('species result set', () => [value]);
        return Reflect.set(target, key, value);
      },
      defineProperty(target, key, descriptor): boolean {
        guarded('species result define', () => [descriptor.value]);
        return Reflect.defineProperty(target, key, descriptor);
      },
    });
  }
  function Trap(): void {}
  defineProperty(Trap, Symbol.species, plain({ value: Species }));
  replace(
    Array.prototype,
    'constructor',
    { configurable: true, writable: true, value: Trap },
    'Array.prototype.constructor',
  );

  return {
    probeStatics(label: string): void {
      guarded(label, () => [readStatics()]);
    },
    leaks: () => state.leaks,
    where: () => state.where,
    calls: () => state.calls,
    restore(): void {
      // Newest first: a later replacement may have been made on top of an earlier one.
      for (let i = (restorers.n as number) - 1; i >= 0; i -= 1) (restorers[i] as () => void)();
    },
  };
}
