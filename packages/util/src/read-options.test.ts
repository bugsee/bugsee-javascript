import { describe, expect, it, vi } from 'vitest';
import { readCallerOptions } from './read-options';

// A public SDK call that is handed an options object must never throw into the host because of it: `null`, a revoked Proxy, a
// throwing getter, a Symbol or a number where an object is expected are ignored, each key is read ONCE, and the keys that could not
// be read are told to the options' own `onError` in ONE message (the wording `@bugsee/core`'s `logException` uses).

const getOwnPropertyDescriptorOf = (target: object, name: string): PropertyDescriptor => {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  if (descriptor === undefined) throw new Error(`no ${name}`);
  return descriptor;
};

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

describe('readCallerOptions', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a Symbol', Symbol('options')],
    ['a number', 42],
    ['a string', 'options'],
    ['a function', () => ({ onError: () => {} })],
  ])('%s counts as no options', (_name, value) => {
    expect(readCallerOptions('m', value, ['a'])).toEqual({});
    expect(readCallerOptions('m', value)).toEqual({});
  });

  it('a revoked Proxy counts as no options, with or without a key list', () => {
    expect(readCallerOptions('m', revoked(), ['a', 'onError'])).toEqual({});
    expect(readCallerOptions('m', revoked())).toEqual({});
  });

  it('reads only the listed keys, each once, into a plain object', () => {
    const get = vi.fn(() => 1);
    const options = { other: 2 };
    Object.defineProperty(options, 'a', { get, enumerable: true });
    const read = readCallerOptions<{ a: number; b: number }>('m', options, ['a', 'b']);
    expect(read).toEqual({ a: 1 });
    expect(Object.keys(read)).toEqual(['a']); // an absent key is not written as `undefined`
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(get).toHaveBeenCalledTimes(1);
  });

  // Round 21 (item 6a): every undefined-valued key was dropped, so `relaunch({ onError: undefined })` no longer cleared the kept sink
  // (the raw spread `{ ...kept, ...options }` it replaced did). An OWN key set to undefined is the caller saying "none": it survives.
  it('a listed OWN key whose value is undefined survives as an own undefined; an absent one is not written', () => {
    const read = readCallerOptions('m', { a: undefined, b: null }, ['a', 'b', 'c'] as never);
    expect(Object.keys(read)).toEqual(['a', 'b']);
    expect(Object.hasOwn(read, 'a')).toBe(true);
    expect((read as { a?: unknown }).a).toBeUndefined();
  });

  it('without a key list: an own undefined survives (enumerable or not), an inherited undefined is left out', () => {
    const base = { inherited: undefined, shadowed: 'base', kept: 1 };
    const options = Object.create(base) as Record<string, unknown>;
    options.own = undefined;
    options.shadowed = undefined; // the own undefined shadows the inherited value, as a plain read sees it
    Object.defineProperty(options, 'hidden', { value: undefined, enumerable: false });
    const read = readCallerOptions('m', options);
    expect(Object.keys(read)).toEqual(['own', 'shadowed', 'hidden', 'kept']);
    expect(Object.values(read)).toEqual([undefined, undefined, undefined, 1]);
    expect(Object.hasOwn(read, 'inherited')).toBe(false);
  });

  it('a listed INHERITED key whose value is undefined is left out', () => {
    const options = Object.create({ a: undefined }) as object;
    expect(Object.hasOwn(readCallerOptions('m', options, ['a' as never]), 'a')).toBe(false);
  });

  it('a listed key whose own-ness cannot be read (a throwing descriptor trap) is left out and told', () => {
    const onError = vi.fn();
    const proxy = new Proxy(
      { onError, a: undefined },
      {
        getOwnPropertyDescriptor(target, name) {
          if (name === 'a') throw new Error('getOwnPropertyDescriptor');
          return Reflect.getOwnPropertyDescriptor(target, name);
        },
      },
    );
    expect(readCallerOptions('m', proxy, ['onError', 'a' as never])).toEqual({ onError });
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'm: ignoring options that cannot be read: `a`',
    );
  });

  it('without a key list, own-ness comes from the walk: no descriptor trap is asked (a throwing one costs nothing)', () => {
    const onError = vi.fn();
    const getOwnPropertyDescriptor = vi.fn(() => {
      throw new Error('getOwnPropertyDescriptor');
    });
    const proxy = new Proxy({ onError, a: undefined }, { getOwnPropertyDescriptor });
    const read = readCallerOptions<{ onError: () => void; a: undefined }>('m', proxy);
    expect(read.onError).toBe(onError);
    expect(Object.keys(read)).toEqual(['onError', 'a']);
    expect(getOwnPropertyDescriptor).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // Round 21 (item 6b): an options class's METHOD was copied onto the plain result and called with the COPY as `this`, so a method using
  // `this.#field` threw (the copy has no private slot) and one using `this.field` saw the copy. It is bound to the application's object.
  it("a class METHOD option is bound to the application's object (a #private-backed one works)", () => {
    const seen: unknown[] = [];
    class Config {
      readonly #sink = seen;
      readonly tag = 'config';
      onError(error: unknown): void {
        this.#sink.push([this.tag, error]);
      }
    }
    const config = new Config();
    const read = readCallerOptions<{ onError: (error: unknown) => void; tag: string }>(
      'launch',
      config,
    );
    expect(Object.hasOwn(read, 'onError')).toBe(true);
    const { onError } = read;
    onError?.('e1'); // detached, as the SDK calls it
    read.onError?.('e2'); // and through the copy
    expect(seen).toEqual([
      ['config', 'e1'],
      ['config', 'e2'],
    ]);
  });

  it('a function declared on a CONSTRUCTOR’s prototype (an ES5-style class) is bound to the original; an OWN function keeps its identity', () => {
    let receiver: unknown;
    function Config(this: unknown): void {}
    const inherited = function (this: unknown): void {
      receiver = this;
    };
    Config.prototype.inherited = inherited;
    const own = (): void => {};
    const options = Object.assign(new (Config as unknown as new () => object)(), { own });
    const read = readCallerOptions<{ inherited: () => void; own: () => void }>('m', options);
    expect(read.own).toBe(own); // never wrapped: a caller (or the SDK's guarded-sink cache) compares identity
    expect(read.inherited).not.toBe(inherited);
    read.inherited?.call(undefined);
    expect(receiver).toBe(options);
    // with a key list too
    const listed = readCallerOptions<{ inherited: () => void; own: () => void }>('m', options, [
      'inherited',
      'own',
    ]);
    expect(listed.own).toBe(own);
    receiver = undefined;
    listed.inherited?.call(undefined);
    expect(receiver).toBe(options);
  });

  it('a method that cannot be bound (a revoked callable Proxy on a class prototype) is left out and told', () => {
    const onError = vi.fn();
    const { proxy, revoke } = Proxy.revocable(() => {}, {});
    class Config {}
    Object.defineProperty(Config.prototype, 'hook', { value: proxy });
    const options = Object.assign(new Config(), { onError });
    revoke();
    expect(readCallerOptions('m', options)).toEqual({ onError });
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'm: ignoring options that cannot be read: `hook`',
    );
  });

  // Round 22 (item 4): EVERY function found through a prototype was bound, so an inherited transport (a function carrying its own
  // `acceptsBundleBody`) lost the flag and its identity, and a class method became a new function on every read.
  it('an inherited function with keys of its own (a transport) is handed on as it is: identity and flags kept', () => {
    const transport = Object.assign(async () => ({ status: 200 }), {
      acceptsBundleBody: true as const,
    });
    const options = Object.create({ transport }) as object;
    for (const keys of [undefined, ['transport'] as never]) {
      const read = readCallerOptions<{ transport: typeof transport }>('m', options, keys);
      expect(read.transport).toBe(transport);
      expect(read.transport?.acceptsBundleBody).toBe(true);
    }
  });

  it('a class method is bound ONCE per object: every read hands on the same function, `this` still the instance', () => {
    const seen: unknown[] = [];
    class Config {
      readonly #sink = seen;
      onError(error: unknown): void {
        this.#sink.push(error);
      }
    }
    const config = new Config();
    type O = { onError: (error: unknown) => void };
    const first = readCallerOptions<O>('m', config).onError;
    const second = readCallerOptions<O>('m', config).onError;
    const listed = readCallerOptions<O>('m', config, ['onError']).onError;
    expect(second).toBe(first);
    expect(listed).toBe(first);
    expect(first).not.toBe(Config.prototype.onError);
    first?.('e1');
    expect(seen).toEqual(['e1']);
    // another instance gets its own binding
    const other = readCallerOptions<O>('m', new Config()).onError;
    expect(other).not.toBe(first);
    // a method replaced on the prototype is bound afresh
    const calls: unknown[][] = [];
    const replaced = function (this: unknown, error: unknown): void {
      calls.push([this, error]);
    };
    const own = new Config();
    const before = readCallerOptions<O>('m', own).onError;
    Object.defineProperty(Config.prototype, 'onError', { value: replaced, configurable: true });
    const after = readCallerOptions<O>('m', own).onError;
    expect(after).not.toBe(before);
    expect(after).not.toBe(replaced);
    after?.('e2');
    expect(calls).toEqual([[own, 'e2']]);
  });

  it('a base-class method reached through a subclass is bound; a function no prototype holds (a get trap answers it) is not', () => {
    let receiver: unknown;
    class Base {
      onError(): void {
        receiver = this;
      }
    }
    class Sub extends Base {}
    const sub = new Sub();
    const read = readCallerOptions<{ onError: () => void }>('m', sub, ['onError']);
    expect(read.onError).not.toBe(Base.prototype.onError);
    read.onError?.call(undefined);
    expect(receiver).toBe(sub);
    // A null-prototype Proxy whose get trap invents the function: it is on no prototype, so it is handed on as it is.
    const invented = (): void => {};
    const proxy = new Proxy(Object.create(null) as object, {
      get: (_target, name) => (name === 'hook' ? invented : undefined),
    });
    expect(readCallerOptions<{ hook: () => void }>('m', proxy, ['hook']).hook).toBe(invented);
    // …nor on a CIRCULAR chain (a Proxy closes it): the method test stops at the revisit and binds nothing
    const looped: object = new Proxy(Object.create(null) as object, {
      getPrototypeOf: () => looped,
      get: (_target, name) => (name === 'hook' ? invented : undefined),
    });
    expect(
      readCallerOptions<{ hook: () => void }>('m', Object.create(looped) as object, ['hook']).hook,
    ).toBe(invented);
  });

  it("a function a GETTER answers is the getter's: handed on as it is, never bound", () => {
    const sink = (): void => {};
    class Config {
      get onError() {
        return sink;
      }
    }
    expect(readCallerOptions<{ onError: () => void }>('m', new Config()).onError).toBe(sink);
    expect(readCallerOptions<{ onError: () => void }>('m', new Config(), ['onError']).onError).toBe(
      sink,
    );
  });

  it('a plain sloppy `function` (own `prototype`, `arguments`, `caller`) on a class prototype is still bound', () => {
    let receiver: unknown;
    const sloppy = new Function('sink', 'return function () { sink(this); }')((r: unknown) => {
      receiver = r;
    }) as () => void;
    expect(Object.hasOwn(sloppy, 'prototype')).toBe(true);
    class Config {}
    Object.defineProperty(Config.prototype, 'sloppy', { value: sloppy });
    const options = new Config();
    const read = readCallerOptions<{ sloppy: () => void }>('m', options);
    expect(read.sloppy).not.toBe(sloppy);
    read.sloppy?.call(undefined);
    expect(receiver).toBe(options);
    expect(Object.hasOwn(read.sloppy as object, 'prototype')).toBe(false); // nothing but the flags is copied
  });

  // Round 24 (U4): skipping a plain function's own keys when the flags are copied survived mutation for `length`, `name`, `arguments`
  // and `caller`. Pinned: the bound form's own keys are the BINDING's — `length` the method's arity with the binding's attributes, `name`
  // `bound <name>` (a bound function's standard name: a stack or a log says it is the SDK's binding) — and a sloppy method's own
  // `arguments` / `caller` are not copied (a bound function has none of its own; the inherited strict accessors apply).
  it('the bound form keeps the binding’s own `length` / `name` and copies no `arguments` / `caller` from the method', () => {
    class Config {
      onError(_a: unknown, _b: unknown): void {}
    }
    // an arity whose descriptor the application made writable and enumerable: the value carries over, the attributes do not
    Object.defineProperty(Config.prototype.onError, 'length', {
      value: 7,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const onError = readCallerOptions<{ onError: () => void }>('m', new Config()).onError;
    expect(Reflect.ownKeys(onError as object).sort()).toEqual(['length', 'name']);
    expect(Object.getOwnPropertyDescriptor(onError, 'length')).toEqual({
      value: 7,
      writable: false,
      enumerable: false,
      configurable: true,
    });
    expect(Object.getOwnPropertyDescriptor(onError, 'name')).toEqual({
      value: 'bound onError',
      writable: false,
      enumerable: false,
      configurable: true,
    });
    // A sloppy method carries its own `arguments` / `caller` on some engines (Node 22's V8, non-configurable; Node 26's V8 and JSC keep
    // them on Function.prototype only, so there they are given by hand): they stay behind.
    const sloppy = new Function('return function hook(a) {}')() as (a: unknown) => void;
    for (const key of ['arguments', 'caller']) {
      if (!Object.hasOwn(sloppy, key)) {
        Object.defineProperty(sloppy, key, { value: null, configurable: true });
      }
    }
    expect(Reflect.ownKeys(sloppy).sort()).toEqual([
      'arguments',
      'caller',
      'length',
      'name',
      'prototype',
    ]);
    class Sloppy {}
    Object.defineProperty(Sloppy.prototype, 'hook', { value: sloppy });
    const hook = readCallerOptions<{ hook: (a: unknown) => void }>('m', new Sloppy()).hook;
    expect(Reflect.ownKeys(hook as object).sort()).toEqual(['length', 'name']);
    expect(hook?.name).toBe('bound hook');
    expect(hook?.length).toBe(1);
  });

  // Round 23 (item 5b): every function found on a prototype that passed the plain-key test was bound, so a plain function inherited
  // from an `Object.create(proto)` prototype lost its identity, and a class constructor with no statics lost its `.prototype`. Only a
  // METHOD is bound: a function on a prototype whose own `constructor` is the constructor of that prototype, not itself a class.
  it('a function inherited from an Object.create(proto) prototype (no constructor of its own) keeps its identity', () => {
    const inherited = function (this: unknown): void {};
    const arrow = (): void => {};
    const spy = vi.fn();
    const options = Object.create({ inherited, arrow, spy }) as object;
    for (const keys of [undefined, ['inherited', 'arrow', 'spy'] as never]) {
      const read = readCallerOptions<{ inherited: () => void; arrow: () => void; spy: () => void }>(
        'm',
        options,
        keys,
      );
      expect(read.inherited).toBe(inherited);
      expect(read.arrow).toBe(arrow);
      expect(read.spy).toBe(spy);
    }
    // a prototype whose own `constructor` is not ITS constructor (a constructor of something else) is no class prototype either
    function Other(): void {}
    const proto = { constructor: Other, inherited };
    expect(readCallerOptions<{ inherited: () => void }>('m', Object.create(proto)).inherited).toBe(
      inherited,
    );
    // nor one whose `constructor` is not a function, even one whose `prototype` names the level
    const notMaker: Record<string, unknown> = { inherited };
    Object.defineProperty(notMaker, 'constructor', { value: { prototype: notMaker } });
    expect(
      readCallerOptions<{ inherited: () => void }>('m', Object.create(notMaker)).inherited,
    ).toBe(inherited);
  });

  it('a class constructor (no statics) is handed on as it is, `.prototype` kept: inherited, or declared on a class prototype', () => {
    class Transport {}
    expect(Reflect.ownKeys(Transport).sort()).toEqual(['length', 'name', 'prototype']);
    const inherited = readCallerOptions<{ Transport: typeof Transport }>(
      'm',
      Object.create({ Transport }),
    ).Transport;
    expect(inherited).toBe(Transport);
    expect(inherited?.prototype).toBe(Transport.prototype);
    class Config {}
    Object.defineProperty(Config.prototype, 'Transport', { value: Transport });
    const declared = readCallerOptions<{ Transport: typeof Transport }>(
      'm',
      new Config(),
    ).Transport;
    expect(declared).toBe(Transport);
    expect(new (declared as typeof Transport)()).toBeInstanceOf(Transport);
  });

  // Round 23 (item 5a): a class method carrying its own `acceptsBundleBody` was handed on UNBOUND, so `this.#field` threw.
  it('a class method with a flag of its own (`acceptsBundleBody`) is bound AND keeps the flag', async () => {
    class Config {
      readonly #base = 'https://x.test';
      transport(url: string): Promise<string> {
        return Promise.resolve(`${this.#base}${url}`);
      }
    }
    Object.defineProperty(Config.prototype.transport, 'acceptsBundleBody', {
      value: true,
      enumerable: true,
    });
    const config = new Config();
    type O = { transport: ((url: string) => Promise<string>) & { acceptsBundleBody?: true } };
    const read = readCallerOptions<O>('m', config);
    const { transport } = read;
    expect(transport).not.toBe(Config.prototype.transport);
    expect(await transport?.('/a')).toBe('https://x.test/a'); // detached: `this` is the instance
    expect(transport?.acceptsBundleBody).toBe(true);
    expect(Object.getOwnPropertyDescriptor(transport, 'acceptsBundleBody')).toEqual({
      value: true,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    expect(readCallerOptions<O>('m', config, ['transport']).transport).toBe(transport); // one binding
  });

  it('a method whose own keys list one it has no descriptor for (a callable Proxy) is bound without it', () => {
    let receiver: unknown;
    const method = new Proxy(
      function (this: unknown): void {
        receiver = this;
      },
      {
        ownKeys: (target) => [...Reflect.ownKeys(target), 'ghost'],
        getOwnPropertyDescriptor: (target, key) =>
          key === 'ghost' ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
      },
    );
    class Config {}
    Object.defineProperty(Config.prototype, 'hook', { value: method });
    const config = new Config();
    const hook = readCallerOptions<{ hook: () => void }>('m', config).hook;
    expect(hook).not.toBe(method);
    hook?.();
    expect(receiver).toBe(config);
    expect(Object.hasOwn(hook as object, 'ghost')).toBe(false);
  });

  // Round 23 (item 4 survivor): a function a get trap answers in place of the prototype's DATA method is not that method.
  it('a function the read answers that is not the prototype’s method (a get trap swaps it) is handed on as it is', () => {
    class Config {
      hook(): void {}
    }
    const swapped = (): void => {};
    const proxy = new Proxy(new Config(), {
      get: (target, name, receiver) =>
        name === 'hook' ? swapped : Reflect.get(target, name, receiver),
    });
    expect(readCallerOptions<{ hook: () => void }>('m', proxy).hook).toBe(swapped);
    expect(readCallerOptions<{ hook: () => void }>('m', proxy, ['hook']).hook).toBe(swapped);
  });

  it('a function found on Object.prototype of a chain is never bound (nor read: the walk stops there)', () => {
    const read = readCallerOptions<{ toString: unknown }>('m', {}, ['toString' as never]);
    expect(read.toString).toBe(Object.prototype.toString);
  });

  // Round 22 (item 5): with a key list an own function's own-ness is checked; a throwing descriptor trap lost an own onError silently.
  it('a listed function whose own-ness cannot be checked is KEPT as it is, and its onError told once', () => {
    const onError = vi.fn();
    const hook = (): void => {};
    const proxy = new Proxy(
      { onError, hook },
      {
        getOwnPropertyDescriptor() {
          throw new Error('getOwnPropertyDescriptor');
        },
      },
    );
    const read = readCallerOptions<{ onError: () => void; hook: () => void }>('m', proxy, [
      'onError',
      'hook',
    ]);
    expect(read.onError).toBe(onError);
    expect(read.hook).toBe(hook);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'm: using as given options whose own-ness cannot be checked: `onError`, `hook`',
    ]);
  });

  it("without a key list an inherited method's own-ness comes from the walk: a throwing descriptor trap on the options costs nothing", () => {
    let receiver: unknown;
    class Base {
      hook(): void {
        receiver = this;
      }
    }
    const onError = vi.fn();
    const proxy = new Proxy(Object.assign(new Base(), { onError }), {
      getOwnPropertyDescriptor() {
        throw new Error('getOwnPropertyDescriptor');
      },
    });
    const read = readCallerOptions<{ hook: () => void; onError: () => void }>('m', proxy);
    expect(read.hook).not.toBe(Base.prototype.hook);
    read.hook?.call(undefined);
    expect(receiver).toBe(proxy);
    expect(onError).not.toHaveBeenCalled();
  });

  it('an inherited function whose prototype chain cannot be walked is KEPT unbound, and told', () => {
    const onError = vi.fn();
    const inherited = (): void => {};
    let calls = 0;
    // The listing walk reads the chain once; the method test, reading it again, meets the throw.
    const proxy = new Proxy(Object.assign(Object.create({ inherited }) as object, { onError }), {
      getPrototypeOf(target) {
        calls += 1;
        if (calls > 1) throw new Error('getPrototypeOf');
        return Reflect.getPrototypeOf(target);
      },
    });
    const read = readCallerOptions<{ onError: () => void; inherited: () => void }>('m', proxy);
    expect(read.inherited).toBe(inherited);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'm: using as given options whose own-ness cannot be checked: `inherited`',
    ]);
  });

  // Round 21 (item 8): the result must be DEFINED, never assigned: a setter planted on Object.prototype for an option name would run on
  // assignment (seeing the value) and leave the key off the result.
  it('builds the result with defineProperty: a setter on Object.prototype for an option name never runs', () => {
    const set = vi.fn();
    Object.defineProperty(Object.prototype, 'onError', { set, configurable: true });
    try {
      const onError = (): void => {};
      for (const read of [
        readCallerOptions<{ onError: () => void }>('m', { onError }),
        readCallerOptions<{ onError: () => void }>('m', { onError }, ['onError']),
      ]) {
        expect(Object.getOwnPropertyDescriptor(read, 'onError')?.value).toBe(onError);
      }
      expect(set).not.toHaveBeenCalled();
    } finally {
      delete (Object.prototype as { onError?: unknown }).onError;
    }
    expect('onError' in {}).toBe(false);
  });

  it('without a key list reads every key a plain read would see (own, inherited, non-enumerable), each once', () => {
    const get = vi.fn(() => 'got');
    const base = { inherited: 1 };
    const options = Object.create(base) as Record<string, unknown>;
    options.own = 2;
    Object.defineProperty(options, 'lazy', { get, enumerable: true });
    Object.defineProperty(options, 'hidden', { value: 3, enumerable: false });
    const read = readCallerOptions('m', options);
    expect(read).toEqual({ own: 2, lazy: 'got', hidden: 3, inherited: 1 });
    expect(Object.keys(read)).toEqual(['own', 'lazy', 'hidden', 'inherited']); // own first, nearest first
    // A plain data property the caller may overwrite, as an assigned one was.
    expect(Object.getOwnPropertyDescriptor(read, 'lazy')).toEqual({
      value: 'got',
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  // Round 20 (item 5b): `for…in` saw only ENUMERABLE keys, so an options CLASS instance (its accessors live, non-enumerable, on the
  // prototype) and a non-enumerable own option read as undefined where a plain `options.endpoint` worked.
  it('reads a class getter through the prototype with the options as receiver (a #private-backed one too)', () => {
    class Config {
      readonly #endpoint = 'https://collector.example';
      readonly appVersion = '1.0.0';
      get endpoint(): string {
        return this.#endpoint;
      }
    }
    const read = readCallerOptions<{ endpoint: string; appVersion: string }>(
      'launch',
      new Config(),
    );
    expect(read.endpoint).toBe('https://collector.example');
    expect(read.appVersion).toBe('1.0.0');
    expect('constructor' in read && Object.hasOwn(read, 'constructor')).toBe(false); // never the class itself
  });

  it('a subclass getter shadows the base one; each name is read once, the nearest wins', () => {
    let baseReads = 0;
    class Base {
      get endpoint(): string {
        baseReads += 1;
        return 'base';
      }
      get level(): string {
        return 'base-level';
      }
    }
    class Derived extends Base {
      override get endpoint(): string {
        return 'derived';
      }
    }
    expect(readCallerOptions('m', new Derived())).toEqual({
      endpoint: 'derived',
      level: 'base-level',
    });
    expect(baseReads).toBe(0);
  });

  it('a non-enumerable own option is read, as a plain read would', () => {
    const hidden = Object.defineProperty({}, 'endpoint', { value: 'x', enumerable: false });
    expect(readCallerOptions<{ endpoint: string }>('m', hidden).endpoint).toBe('x');
  });

  it('never reads Object.prototype (a plain object yields only its own keys)', () => {
    const read = readCallerOptions('m', { a: 1 });
    expect(Object.keys(read)).toEqual(['a']);
    expect(Object.getOwnPropertyNames(read)).toEqual(['a']);
    // …nor when it IS the options argument
    expect(Object.getOwnPropertyNames(readCallerOptions('m', Object.prototype))).toEqual([]);
  });

  it("never reads ANOTHER realm's Object.prototype either (an iframe's / vm context's object)", async () => {
    // A runtime-portable package (no node types): the vm module is reached untyped, in this node-only test.
    const vm = (await import(/* @vite-ignore */ `node:${'vm'}`)) as {
      runInNewContext(code: string): unknown;
    };
    const foreign = vm.runInNewContext('({ endpoint: "e", appVersion: "1" })') as object;
    expect(Object.getPrototypeOf(foreign)).not.toBe(Object.prototype);
    const read = readCallerOptions('m', foreign);
    expect(Object.getOwnPropertyNames(read).sort()).toEqual(['appVersion', 'endpoint']);
  });

  // Round 22 (item 7): Object.prototype was recognised by an own `isPrototypeOf` key, so a null-prototype OPTIONS object carrying one
  // read as no options. It is recognised by identity (this realm) or by the shape only an Object.prototype has (another realm).
  it('a null-prototype options object with an own `isPrototypeOf` key is read whole', () => {
    const onError = vi.fn();
    const options = Object.assign(Object.create(null) as object, { isPrototypeOf: 1, onError });
    expect(readCallerOptions('m', options)).toEqual({ isPrototypeOf: 1, onError });
  });

  it('a null-prototype object shaped like a prototype (its constructor names it) without the `__proto__` accessor is read whole', () => {
    // `class X extends null`: its prototype has no prototype and is its constructor's `prototype`, but is no Object.prototype.
    class Base extends (null as unknown as ObjectConstructor) {}
    Object.defineProperty(Base.prototype, 'appVersion', { get: () => '1', configurable: true });
    const options = Object.create(Base.prototype) as object;
    expect(readCallerOptions('m', options)).toEqual({ appVersion: '1' });
    // nor an object carrying an accessor `__proto__` that is not its constructor's prototype (both halves of the shape are needed)
    const accessor = getOwnPropertyDescriptorOf(Object.prototype, '__proto__');
    const forged = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(forged, '__proto__', accessor);
    forged.appBuild = '7';
    expect(readCallerOptions('m', forged)).toEqual({ appBuild: '7' });
    const forgedMaker = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(forgedMaker, '__proto__', accessor);
    forgedMaker.constructor = function Other() {};
    forgedMaker.appBuild = '8';
    expect(readCallerOptions('m', forgedMaker)).toEqual({ appBuild: '8' });
    // nor does an own DATA `__proto__` (JSON.parse makes one) make one
    const parsed = Object.assign(Object.create(null) as object, { constructor: { prototype: 0 } });
    Object.defineProperty(parsed, '__proto__', { value: 1, enumerable: true });
    expect(Object.keys(readCallerOptions('m', parsed))).toEqual([]);
  });

  it("this realm's Object.prototype stops the walk by IDENTITY, even with its `__proto__` accessor removed (a hardened runtime)", () => {
    const accessor = getOwnPropertyDescriptorOf(Object.prototype, '__proto__');
    // biome-ignore lint/suspicious/noExplicitAny: removing the accessor is the point (SES-style lockdown does it)
    delete (Object.prototype as any).__proto__;
    try {
      expect(Object.getOwnPropertyNames(readCallerOptions('m', { a: 1 }))).toEqual(['a']);
    } finally {
      Object.defineProperty(Object.prototype, '__proto__', accessor);
    }
    expect(Object.getPrototypeOf({} as object)).toBe(Object.prototype);
  });

  it("ANOTHER realm's Object.prototype as the options themselves is no options; its plain object is read to it", async () => {
    const vm = (await import(/* @vite-ignore */ `node:${'vm'}`)) as {
      runInNewContext(code: string): unknown;
    };
    const foreignPrototype = vm.runInNewContext('Object.prototype') as object;
    expect(foreignPrototype).not.toBe(Object.prototype);
    expect(Object.getOwnPropertyNames(readCallerOptions('m', foreignPrototype))).toEqual([]);
    // a class chain made there stops at its Object.prototype too (no `toString` / `hasOwnProperty` read)
    const instance = vm.runInNewContext(
      'class O { get appVersion() { return "2"; } }; new O()',
    ) as object;
    expect(readCallerOptions('m', instance)).toEqual({ appVersion: '2' });
  });

  // Round 23 (item 5c): another realm's Object.prototype was recognised only by its `__proto__` accessor. A runtime without it
  // (`node --disable-proto=delete`, an SES-style lockdown) read that realm's toString / valueOf / hasOwnProperty / __defineGetter__ …
  // as options. It is recognised by its shape: no prototype, own hasOwnProperty / isPrototypeOf / toString / valueOf functions of
  // those names, and an own `Object` constructor whose `prototype` it is.
  it("ANOTHER realm's Object.prototype without its `__proto__` accessor still stops the walk", async () => {
    const vm = (await import(/* @vite-ignore */ `node:${'vm'}`)) as {
      runInNewContext(code: string): unknown;
    };
    const foreign = vm.runInNewContext(
      'delete Object.prototype.__proto__; ({ endpoint: "e", onError() {} })',
    ) as object;
    const read = readCallerOptions('m', foreign);
    expect(Object.getOwnPropertyNames(read).sort()).toEqual(['endpoint', 'onError']);
    const instance = vm.runInNewContext(
      'delete Object.prototype.__proto__; class A { #p = 7; get x() { return this.#p; } m() { return this.#p; } }; new A()',
    ) as object;
    const fromClass = readCallerOptions<{ x: number; m: () => number }>('m', instance);
    expect(Object.getOwnPropertyNames(fromClass).sort()).toEqual(['m', 'x']);
    expect(fromClass.m?.()).toBe(7);
    // the foreign Object.prototype itself is no options
    const prototype = vm.runInNewContext(
      'delete Object.prototype.__proto__; Object.prototype',
    ) as object;
    expect(Object.getOwnPropertyNames(readCallerOptions('m', prototype))).toEqual([]);
  });

  it('a null-prototype object shaped like Object.prototype in all but one part is read whole', () => {
    const functionNamed = (name: string): (() => void) =>
      Object.defineProperty(() => {}, 'name', { value: name });
    const shape = (): Record<string, unknown> => {
      const level = Object.create(null) as Record<string, unknown>;
      for (const name of ['hasOwnProperty', 'isPrototypeOf', 'toString', 'valueOf']) {
        level[name] = functionNamed(name);
      }
      const maker = functionNamed('Object');
      Object.defineProperty(maker, 'prototype', { value: level });
      Object.defineProperty(level, 'constructor', { value: maker, writable: true });
      level.appBuild = '9';
      return level;
    };
    // the full shape IS an Object.prototype: no options
    expect(Object.keys(readCallerOptions('m', shape()))).toEqual([]);
    for (const name of ['hasOwnProperty', 'isPrototypeOf', 'toString', 'valueOf']) {
      const missing = shape();
      delete missing[name];
      expect(readCallerOptions<{ appBuild: string }>('m', missing).appBuild).toBe('9');
      const misnamed = shape();
      misnamed[name] = functionNamed('other');
      expect(readCallerOptions<{ appBuild: string }>('m', misnamed).appBuild).toBe('9');
      const notFunction = shape();
      notFunction[name] = { name };
      expect(readCallerOptions<{ appBuild: string }>('m', notFunction).appBuild).toBe('9');
    }
    const otherMaker = shape(); // its maker named otherwise
    Object.defineProperty(otherMaker.constructor as object, 'name', { value: 'NotObject' });
    expect(readCallerOptions<{ appBuild: string }>('m', otherMaker).appBuild).toBe('9');
    const notItsPrototype = shape();
    notItsPrototype.constructor = functionNamed('Object');
    expect(readCallerOptions<{ appBuild: string }>('m', notItsPrototype).appBuild).toBe('9');
    // with a prototype of its own it is no Object.prototype either
    const withParent = shape();
    expect(
      readCallerOptions<{ appBuild: string }>('m', Object.setPrototypeOf(withParent, {})).appBuild,
    ).toBe('9');
  });

  it('under `node --disable-proto=delete`, a vm realm’s options yield only their own keys (a child node process)', async () => {
    const { spawnSync } = (await import(/* @vite-ignore */ `node:${'child_process'}`)) as {
      spawnSync(
        command: string,
        args: string[],
        options: { encoding: 'utf8'; timeout: number },
      ): { status: number | null; stdout: string; stderr: string };
    };
    const { execPath } = (globalThis as unknown as { process: { execPath: string } }).process;
    // A runtime-portable package (no DOM / node types): URL and import.meta.url are reached untyped, in this node-only test.
    const { URL: Url } = globalThis as unknown as {
      URL: new (path: string, base: string) => { href: string };
    };
    const module = new Url('./read-options.ts', (import.meta as unknown as { url: string }).url)
      .href;
    // The source is TypeScript imported extension-less (`./report-guarded`): a resolve hook adds `.ts`; node strips the types.
    const script = [
      "import { registerHooks } from 'node:module';",
      'registerHooks({ resolve(specifier, context, next) {',
      "  try { return next(specifier, context); } catch { return next(specifier + '.ts', context); } } });",
      "const vm = await import('node:vm');",
      `const { readCallerOptions } = await import(${JSON.stringify(module)});`,
      'const plain = vm.runInNewContext(\'({ endpoint: "e", onError() {} })\');',
      "const instance = vm.runInNewContext('class A { #p = 7; get x() { return this.#p; } m() { return this.#p; } }; new A()');",
      'const read = readCallerOptions("m", instance);',
      'console.log(JSON.stringify({',
      "  noProto: Object.getOwnPropertyDescriptor(Object.prototype, '__proto__') === undefined,",
      '  plain: Object.keys(readCallerOptions("m", plain)).sort(),',
      '  instance: Object.keys(read).sort(),',
      '  m: read.m(),',
      '}));',
    ].join('\n');
    const child = spawnSync(
      execPath,
      ['--disable-proto=delete', '--input-type=module', '--no-warnings', '-e', script],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      noProto: true,
      plain: ['endpoint', 'onError'],
      instance: ['m', 'x'],
      m: 7,
    });
  });

  it('a null-prototype options object (and a null-prototype base) is read whole', () => {
    const base = Object.assign(Object.create(null) as object, { inherited: 1 });
    const options = Object.assign(Object.create(base) as object, { own: 2 });
    expect(readCallerOptions('m', options)).toEqual({ own: 2, inherited: 1 });
    expect(readCallerOptions('m', Object.assign(Object.create(null) as object, { a: 1 }))).toEqual({
      a: 1,
    });
  });

  it('a class getter that throws is left out and told, the rest read', () => {
    const onError = vi.fn();
    class Config {
      onError = onError;
      get endpoint(): string {
        throw new Error('endpoint');
      }
      get appVersion(): string {
        return '1';
      }
    }
    expect(readCallerOptions('launch', new Config())).toEqual({ onError, appVersion: '1' });
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'launch: ignoring options that cannot be read: `endpoint`',
    );
  });

  it('a Proxy whose prototype cannot be read counts as no options', () => {
    const proxy = new Proxy(
      { a: 1 },
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf');
        },
      },
    );
    expect(readCallerOptions('m', proxy)).toEqual({});
  });

  // Round 20 (item 5a): an own `__proto__` key (JSON.parse makes one) was ASSIGNED onto the result, which REPLACED its prototype: a
  // revoked Proxy there made every later read of the options throw (launchEdge, relaunch, … threw synchronously), and an object there
  // made its keys look like options.
  it('an own `__proto__` key never becomes the prototype of the result, and is not an option', () => {
    const parsed = JSON.parse('{"__proto__":{"endpoint":"https://evil.example"},"appVersion":"1"}');
    const read = readCallerOptions<{ endpoint: string; appVersion: string }>('m', parsed);
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(read.endpoint).toBeUndefined();
    expect(read).toEqual({ appVersion: '1' });
    expect(Object.hasOwn(read, '__proto__')).toBe(false);

    const withRevoked = Object.defineProperty({ appVersion: '1' }, '__proto__', {
      value: revoked(),
      enumerable: true,
    });
    const safe = readCallerOptions<{ appVersion: string; endpoint: string }>('m', withRevoked);
    expect(Object.getPrototypeOf(safe)).toBe(Object.prototype);
    expect(() => safe.endpoint).not.toThrow();
    expect({ ...safe }).toEqual({ appVersion: '1' });
  });

  it('a listed `__proto__` key is not read into the prototype either', () => {
    const parsed = JSON.parse('{"__proto__":{"endpoint":"x"}}');
    const read = readCallerOptions('m', parsed, ['__proto__' as never]);
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect((read as { endpoint?: string }).endpoint).toBeUndefined();
  });

  it('leaves out a key whose getter throws and tells onError ONCE, naming every such key', () => {
    const onError = vi.fn();
    const options = {
      onError,
      ok: 1,
      get a(): never {
        throw new Error('a');
      },
      get b(): never {
        throw new Error('b');
      },
    };
    const read = readCallerOptions('reportError', options, ['onError', 'ok', 'a', 'b']);
    expect(read).toEqual({ onError, ok: 1 });
    expect(onError).toHaveBeenCalledTimes(1);
    const told = onError.mock.calls[0]?.[0] as Error;
    expect(told).toBeInstanceOf(Error);
    expect(told.message).toBe('reportError: ignoring options that cannot be read: `a`, `b`');
  });

  it('tells the same way when every enumerable key is read', () => {
    const onError = vi.fn();
    const options = {
      onError,
      get a(): never {
        throw new Error('a');
      },
    };
    expect(readCallerOptions('launch', options)).toEqual({ onError });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'launch: ignoring options that cannot be read: `a`',
    );
  });

  it('tells nobody when every key was readable', () => {
    const onError = vi.fn();
    readCallerOptions('m', { onError, a: 1 }, ['onError', 'a']);
    readCallerOptions('m', { onError, a: 1 });
    expect(onError).not.toHaveBeenCalled();
  });

  it('tells nobody (and does not throw) when onError itself cannot be read or is not a function', () => {
    const throwingSink = {
      get onError(): never {
        throw new Error('sink');
      },
      get a(): never {
        throw new Error('a');
      },
    };
    expect(readCallerOptions('m', throwingSink, ['onError', 'a'])).toEqual({});
    expect(() =>
      readCallerOptions(
        'm',
        {
          onError: 5,
          get a(): never {
            throw new Error('a');
          },
        },
        ['onError', 'a'],
      ),
    ).not.toThrow();
  });

  it('a throwing or rejecting onError is contained', async () => {
    const host = globalThis as unknown as {
      process: { on(e: string, l: () => void): void; off(e: string, l: () => void): void };
      setTimeout(cb: () => void, ms: number): unknown;
    };
    const unhandled = vi.fn();
    host.process.on('unhandledRejection', unhandled);
    const hostile = (onError: () => unknown) => ({
      onError,
      get a(): never {
        throw new Error('a');
      },
    });
    expect(() =>
      readCallerOptions(
        'm',
        hostile(() => {
          throw new Error('sink');
        }),
        ['onError', 'a'],
      ),
    ).not.toThrow();
    readCallerOptions(
      'm',
      hostile(() => Promise.reject(new Error('sink'))),
      ['onError', 'a'],
    );
    await new Promise<void>((resolve) => host.setTimeout(resolve, 10));
    host.process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('a Proxy whose keys cannot be listed counts as no options', () => {
    const onError = vi.fn();
    const proxy = new Proxy(
      { onError },
      {
        ownKeys() {
          throw new Error('ownKeys');
        },
      },
    );
    expect(readCallerOptions('m', proxy)).toEqual({});
    // …but a key list does not list them: each key is still read
    expect(readCallerOptions('m', proxy, ['onError'])).toEqual({ onError });
  });
});

// Round 21 (item 1): the prototype walk had no bound, so a Proxy whose `getPrototypeOf` answers itself (or a fresh Proxy per level) hung
// every entry point that reads options without a key list — node/bun/edge/umbrella launch, the server adapters, electron's launchMain, and
// the page in a browser. Each trap below is a TRIPWIRE: past 1 000 calls it throws (which would also end the walk, as "no options"), so
// these assert the trap count, never the wall clock, and a regression fails instead of hanging.
describe('readCallerOptions — a prototype chain that cannot be walked', () => {
  const TRIPWIRE = 1_000;
  const WALK_MESSAGE =
    'm: ignoring options whose prototype chain cannot be walked (circular, or deeper than 64 levels)';

  it('a Proxy whose prototype is itself: no options, its readable onError told once, the trap asked twice', () => {
    const onError = vi.fn();
    let calls = 0;
    const proxy: object = new Proxy(
      { onError, endpoint: 'https://collector.example' },
      {
        getPrototypeOf() {
          calls += 1;
          if (calls > TRIPWIRE) throw new Error('tripwire');
          return proxy;
        },
      },
    );
    expect(readCallerOptions('m', proxy)).toEqual({});
    expect(calls).toBe(2); // the second answer is the revisit
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([WALK_MESSAGE]);
  });

  it('a two-object cycle through a Proxy (an ordinary object cannot close it, a Proxy can) is caught on the revisit', () => {
    let calls = 0;
    const middle = { middle: 1 };
    const proxy: object = new Proxy(
      { top: 1 },
      {
        getPrototypeOf() {
          calls += 1;
          if (calls > TRIPWIRE) throw new Error('tripwire');
          return middle;
        },
      },
    );
    Object.setPrototypeOf(middle, proxy); // OrdinarySetPrototypeOf stops its cycle check at a Proxy
    expect(readCallerOptions('m', proxy)).toEqual({});
    expect(calls).toBe(2); // the second answer is the revisit
  });

  it('a fresh Proxy per level: no options past 64 levels; an onError it cannot read is not told', () => {
    let calls = 0;
    const make = (depth: number): object =>
      new Proxy(
        { [`level${depth}`]: depth },
        {
          getPrototypeOf() {
            calls += 1;
            if (calls > TRIPWIRE) throw new Error('tripwire');
            return make(depth + 1);
          },
          get(_target, name) {
            if (name === 'onError') throw new Error('onError');
            return undefined;
          },
        },
      );
    expect(readCallerOptions('m', make(0))).toEqual({});
    expect(calls).toBe(65); // the 65th answer is one level too many
  });

  // A legitimate chain of plain objects: the options object and 63 prototypes (64 levels, `Object.prototype` not counted) are read
  // whole; one level more is no options (a defined answer, not a hang), and its onError is told.
  const chain = (levels: number, onError?: () => void): object => {
    let level: object = Object.create(Object.prototype) as object;
    Object.assign(level, { [`n${levels - 1}`]: levels - 1 });
    for (let i = levels - 2; i >= 0; i--) {
      level = Object.assign(Object.create(level) as object, { [`n${i}`]: i });
    }
    return onError === undefined ? level : Object.assign(level, { onError });
  };

  it('a 64-level chain is read whole, every name once', () => {
    const read = readCallerOptions('m', chain(64));
    expect(Object.keys(read)).toHaveLength(64);
    expect(Object.keys(read)).toEqual(Array.from({ length: 64 }, (_, i) => `n${i}`));
  });

  it('a 65-level chain is no options, and its onError is told why', () => {
    const onError = vi.fn();
    expect(readCallerOptions('m', chain(65, onError))).toEqual({});
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([WALK_MESSAGE]);
  });

  it('a key list does not walk the chain: the listed keys of a circular Proxy are still read', () => {
    const onError = vi.fn();
    const proxy: object = new Proxy(
      { onError, endpoint: 'e' },
      {
        getPrototypeOf() {
          return proxy;
        },
      },
    );
    expect(readCallerOptions('m', proxy, ['endpoint', 'onError'] as never)).toEqual({
      endpoint: 'e',
      onError,
    });
    expect(onError).not.toHaveBeenCalled();
  });
});
