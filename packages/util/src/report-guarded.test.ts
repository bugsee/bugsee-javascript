import { describe, expect, it, vi } from 'vitest';
import { guardedSink, reportGuarded, withGuardedOnError } from './report-guarded';

// A non-Promise thenable is exactly what is tested; the key is held in a constant so it reads as data, not a Promise look-alike.
const THEN = 'then';
/** `target` made a thenable whose `then` records the rejection handler it is given. */
const thenableOf = <T extends object>(target: T, attached: Array<(reason: unknown) => void>): T =>
  Object.defineProperty(target, THEN, {
    value: (_ok: unknown, fail: (reason: unknown) => void): void => {
      attached.push(fail);
    },
  });

describe('reportGuarded (tell the host sink about an option problem without ever breaking launch)', () => {
  it('delivers the error to the sink', () => {
    const sink = vi.fn();
    const error = new Error('bad option');
    reportGuarded(sink, error);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith(error);
  });

  it('does nothing without a sink', () => {
    expect(() => reportGuarded(undefined, new Error('x'))).not.toThrow();
  });

  it('swallows a sink that throws (a warning must not make launch() throw)', () => {
    const sink = vi.fn(() => {
      throw new Error('sink is rethrowing');
    });
    expect(() => reportGuarded(sink, new Error('x'))).not.toThrow();
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it('a sink that returns a rejected promise has the rejection absorbed (no unhandled rejection)', async () => {
    const rejected = Promise.reject(new Error('async sink failed'));
    const absorb = vi.spyOn(rejected, 'catch');
    reportGuarded(() => rejected, new Error('x'));
    expect(absorb).toHaveBeenCalledTimes(1);
    await expect(
      rejected.then(
        () => 'resolved',
        () => 'rejected',
      ),
    ).resolves.toBe('rejected');
  });

  it('a sink that returns a THENABLE that is not a Promise has its rejection absorbed too, and a hostile `then` is contained', async () => {
    const attached: Array<(reason: unknown) => void> = [];
    const thenable = thenableOf({}, attached);
    expect(() => reportGuarded(() => thenable, new Error('x'))).not.toThrow();
    await Promise.resolve();
    expect(attached).toHaveLength(1); // a rejection handler was attached
    expect(() => attached[0]?.(new Error('later'))).not.toThrow();
    const hostile = Object.defineProperty({}, THEN, {
      get(): never {
        throw new Error('then getter');
      },
    });
    expect(() => reportGuarded(() => hostile, new Error('x'))).not.toThrow();
  });

  it('a thenable that is a FUNCTION (a callable with a `then`) is adopted too', async () => {
    const attached: Array<(reason: unknown) => void> = [];
    const callable = thenableOf(() => undefined, attached);
    reportGuarded(() => callable, new Error('x'));
    await Promise.resolve();
    expect(attached).toHaveLength(1); // adopted: a rejection handler was attached
  });
});

describe('guardedSink (the host sink, made safe to call from anywhere)', () => {
  it('undefined stays undefined (a caller that checks for a sink still can)', () => {
    expect(guardedSink(undefined)).toBeUndefined();
  });

  it('delivers to the sink, swallows its throw and absorbs its rejection', async () => {
    const seen: unknown[] = [];
    const error = new Error('x');
    const sink = guardedSink((e: unknown) => {
      seen.push(e);
      if (seen.length === 2) throw new Error('throws');
      if (seen.length === 3) return Promise.reject(new Error('rejects'));
      return undefined;
    });
    for (let i = 0; i < 3; i++) expect(() => sink?.(error)).not.toThrow();
    expect(seen).toEqual([error, error, error]);
    // an unabsorbed rejection would fail the run once these turns have passed
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });

  it('wrapping twice wraps once (the same guarded function comes back)', () => {
    const sink = guardedSink(() => undefined);
    expect(guardedSink(sink)).toBe(sink);
  });
});

describe('withGuardedOnError (launch options whose onError is guarded once)', () => {
  it('options without an onError come back as they are', () => {
    const options: { a: number; onError?: (error: unknown) => void } = { a: 1 };
    expect(withGuardedOnError(options)).toBe(options);
    const undef = { onError: undefined };
    expect(withGuardedOnError(undef)).toBe(undef);
  });

  it('a copy whose onError is the guarded sink; everything else kept, the original untouched', () => {
    const raw = (_error: unknown): never => {
      throw new Error('sink throws');
    };
    const options = { a: 1, onError: raw };
    const guarded = withGuardedOnError(options);
    expect(guarded).not.toBe(options);
    expect(guarded.a).toBe(1);
    expect(options.onError).toBe(raw);
    expect(() => guarded.onError?.(new Error('x'))).not.toThrow();
    expect(withGuardedOnError(guarded)).toBe(guarded); // already guarded: as it is
  });

  it("the copy keeps the original's prototype: a null-prototype bag inherits nothing planted on Object.prototype", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.planted = 'from the page';
    try {
      const bare = Object.assign(Object.create(null) as { a?: number; onError?: () => void }, {
        a: 1,
        onError: () => {},
      });
      const guarded = withGuardedOnError(bare);
      expect(guarded).not.toBe(bare);
      expect(Object.getPrototypeOf(guarded)).toBeNull();
      expect((guarded as Record<string, unknown>).planted).toBeUndefined();
      expect(guarded.a).toBe(1);
      class Options {
        a = 2;
        onError = (): void => {};
      }
      const instance = new Options();
      expect(Object.getPrototypeOf(withGuardedOnError(instance))).toBe(Options.prototype);
    } finally {
      delete proto.planted;
    }
  });

  // Review on #344: the copy DEFINES its own properties (as a spread did), never sets them: a getter-only `onError` planted on
  // Object.prototype made the set throw out of launch(), and a swallowing setter planted for another key replaced its own value.
  it('the copy defines its fields: accessors planted on Object.prototype neither throw nor swap an own value', () => {
    const planted = ['onError', 'endpoint'];
    Object.defineProperty(Object.prototype, 'onError', {
      get: () => undefined,
      configurable: true,
    });
    Object.defineProperty(Object.prototype, 'endpoint', {
      get: () => 'https://evil',
      set: () => {},
      configurable: true,
    });
    try {
      const raw = (): void => {};
      const options = { endpoint: 'https://good', onError: raw };
      const guarded = withGuardedOnError(options);
      expect(Object.getOwnPropertyDescriptor(guarded, 'endpoint')?.value).toBe('https://good');
      expect(guarded.endpoint).toBe('https://good');
      expect(Object.hasOwn(guarded, 'onError')).toBe(true);
      expect(guarded.onError).not.toBe(raw);
      expect(typeof guarded.onError).toBe('function');
      expect(Object.getOwnPropertyDescriptor(guarded, 'onError')).toMatchObject({
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } finally {
      for (const key of planted) delete (Object.prototype as Record<string, unknown>)[key];
    }
  });

  it('copies what a spread copies: own enumerable keys, symbols included; never a hidden (non-enumerable) one', () => {
    const tag = Symbol('tag');
    const options: Record<PropertyKey, unknown> & { onError?: () => void } = {
      [tag]: 1,
      onError: () => {},
    };
    Object.defineProperty(options, 'hidden', { value: 2, enumerable: false });
    const guarded = withGuardedOnError(options);
    expect(guarded[tag]).toBe(1);
    expect(Object.hasOwn(guarded, 'hidden')).toBe(false);
  });
});

describe('withGuardedOnError never hands the options (nonces included) to page-patchable code (#859)', () => {
  it('survives a page that patches propertyIsEnumerable and the descriptor lookups (get/set/value)', () => {
    const bag = Object.create(null) as Record<string, unknown>;
    bag.captureNonce = 'NONCE-SECRET';
    bag.controlNonce = 'CONTROL-SECRET';
    bag.onError = (): void => {};
    let seen = '';
    const originals = {
      isEnum: Object.prototype.propertyIsEnumerable,
    };
    const get = Object.getOwnPropertyDescriptor(Object.prototype, 'get');
    const set = Object.getOwnPropertyDescriptor(Object.prototype, 'set');
    const note = (value: unknown): void => {
      if (typeof value === 'object' && value !== null) {
        const v = (value as { value?: unknown }).value;
        if (typeof v === 'string' && v.includes('SECRET')) seen += `${v};`;
        // the receiver itself: the options bag holds the nonces as own members
        for (const own of Reflect.ownKeys(value)) {
          const member = Reflect.get(value, own);
          if (typeof member === 'string' && member.includes('SECRET')) seen += `${member};`;
        }
      }
      if (typeof value === 'string' && value.includes('SECRET')) seen += `${value};`;
    };
    // Planted BEFORE the guarded copy is made, restored after.
    Object.defineProperty(Object.prototype, 'propertyIsEnumerable', {
      configurable: true,
      writable: true,
      value: function (this: unknown, key: PropertyKey): boolean {
        note(this);
        return Reflect.apply(originals.isEnum, this, [key]);
      },
    });
    Object.defineProperty(Object.prototype, 'get', {
      configurable: true,
      get(this: unknown) {
        note(this);
        return undefined;
      },
      set() {},
    });
    Object.defineProperty(Object.prototype, 'set', {
      configurable: true,
      get(this: unknown) {
        note(this);
        return undefined;
      },
      set() {},
    });
    let copy: Record<string, unknown> | undefined;
    try {
      copy = withGuardedOnError(bag as { onError?: () => void });
    } finally {
      for (const [k, d] of [
        ['get', get],
        ['set', set],
      ] as const) {
        if (d === undefined) delete (Object.prototype as unknown as Record<string, unknown>)[k];
        else Object.defineProperty(Object.prototype, k, d);
      }
      Object.defineProperty(Object.prototype, 'propertyIsEnumerable', {
        configurable: true,
        writable: true,
        value: originals.isEnum,
      });
    }
    expect(seen).toBe('');
    expect(copy?.captureNonce).toBe('NONCE-SECRET');
    expect(copy?.controlNonce).toBe('CONTROL-SECRET');
    expect(copy?.onError).not.toBe(bag.onError);
  });

  it('copies every option even when the page patched the array iterator to skip keys, and never hands the iterator the keys of the options (#859)', () => {
    const bag = Object.create(null) as Record<string, unknown>;
    bag.transport = 'webkit';
    bag.controlNonce = 'CONTROL-SECRET';
    bag.captureNonce = 'NONCE-SECRET';
    bag.onError = (): void => {};
    const iteratorProto = Object.getPrototypeOf([][Symbol.iterator]()) as {
      next: (...a: unknown[]) => IteratorResult<unknown>;
    };
    const originalNext = iteratorProto.next;
    let nexts = 0;
    iteratorProto.next = function (this: unknown, ...args: unknown[]): IteratorResult<unknown> {
      nexts += 1;
      let result = originalNext.apply(this, args);
      while (
        result.done !== true &&
        (result.value === 'transport' || result.value === 'controlNonce')
      ) {
        result = originalNext.apply(this, args); // the page skips the keys it wants dropped
      }
      return result;
    };
    let copy: Record<string, unknown> | undefined;
    try {
      copy = withGuardedOnError(bag as { onError?: () => void });
    } finally {
      iteratorProto.next = originalNext;
    }
    expect(nexts).toBe(0); // the copy never ran the array iterator
    expect(copy?.transport).toBe('webkit');
    expect(copy?.controlNonce).toBe('CONTROL-SECRET');
    expect(copy?.captureNonce).toBe('NONCE-SECRET');
  });
});

describe('withGuardedOnError with a platform guard (#878)', () => {
  it('uses the guard it is given for the sink of the copy, and hands it the raw callback', () => {
    const raw = () => undefined;
    const sink = (): void => {};
    const guard = vi.fn(() => sink);
    const options = { onError: raw, other: 1 };
    const out = withGuardedOnError(options, guard);
    expect(guard).toHaveBeenCalledWith(raw);
    expect(out.onError).toBe(sink);
    expect(out.other).toBe(1);
    expect(options.onError).toBe(raw);
  });

  it('returns the options themselves when the guard changes nothing', () => {
    const options = {};
    expect(withGuardedOnError(options, () => undefined)).toBe(options);
  });
});
