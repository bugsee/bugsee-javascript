import { afterEach, describe, expect, it, vi } from 'vitest';
import { aggregateMembersOf, isErrorLike, isGenuineError } from './error-like';
import { runInNewContext } from './foreign-realm.test-helper';

describe('isErrorLike', () => {
  it.each([
    ['an Error', new Error('x')],
    ['a subclass', new TypeError('x')],
    ['an AggregateError', new AggregateError([], 'x')],
    ['an Error from another realm', runInNewContext('new Error("x")') as Error],
    ['a TypeError from another realm', runInNewContext('new TypeError("x")') as Error],
    ['an object with a string message and stack', { message: 'm', stack: 'at f (a.js:1:1)' }],
  ])('accepts %s', (_label, value) => {
    expect(isErrorLike(value)).toBe(true);
  });

  it('accepts a DOMException-shaped value from another realm (tag only)', () => {
    const fake = { [Symbol.toStringTag]: 'DOMException', name: 'NotSupportedError', message: 'm' };
    expect(isErrorLike(fake)).toBe(true);
  });

  it.each([
    ['a string', 'boom'],
    ['a number', 42],
    ['null', null],
    ['undefined', undefined],
    ['a function', () => 1],
    ['a plain object', { code: 'E1' }],
    ['an object with only a message', { message: 'm' }],
    ['an object whose stack is not a string', { message: 'm', stack: {} }],
    ['an object whose message is not a string', { message: 1, stack: 's' }],
    ['an Event-like object', { type: 'error', isTrusted: true }],
  ])('rejects %s', (_label, value) => {
    expect(isErrorLike(value)).toBe(false);
  });

  it('never throws on a hostile value', () => {
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile');
        },
        getPrototypeOf() {
          throw new Error('hostile');
        },
      },
    );
    expect(isErrorLike(proxy)).toBe(false);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(isErrorLike(revoked.proxy)).toBe(false);
  });
});

describe('isErrorLike with Error.isError', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Node 22 has no `Error.isError`; stub it so the branch is exercised (and covered) on every runtime.
  it("trusts the engine's Error.isError for a value no other check recognises", () => {
    const impostor = { name: 'Impostor' };
    const stub = vi.fn((candidate: unknown) => candidate === impostor);
    vi.stubGlobal(
      'Error',
      Object.assign(function E() {}, { isError: stub }),
    );
    expect(isErrorLike(impostor)).toBe(true);
    expect(stub).toHaveBeenCalledWith(impostor);
    expect(isErrorLike({ name: 'other' })).toBe(false);
  });
});

describe('isGenuineError: a REAL error, not one only shaped like it', () => {
  // An engine without `Error.isError` (Node 22, Safari): the instanceof and the tag must each answer on their own.
  const withoutIsError = (run: () => void): void => {
    const saved = Object.getOwnPropertyDescriptor(Error, 'isError');
    delete (Error as { isError?: unknown }).isError;
    try {
      run();
    } finally {
      if (saved !== undefined) Object.defineProperty(Error, 'isError', saved);
    }
  };

  it('without Error.isError: an Error subclass that hides its tag is one by instanceof', () => {
    class Tagged extends Error {
      get [Symbol.toStringTag](): string {
        return 'Tagged';
      }
    }
    withoutIsError(() => expect(isGenuineError(new Tagged('x'))).toBe(true));
  });

  it('without Error.isError: a cross-realm Error is one by its tag, a DOMException by its tag', () => {
    const foreign = runInNewContext('new Error("x")') as object;
    withoutIsError(() => {
      expect(isGenuineError(foreign)).toBe(true);
      expect(isGenuineError({ [Symbol.toStringTag]: 'DOMException' })).toBe(true);
      expect(isGenuineError({ message: 'm', stack: 's' })).toBe(false); // only shaped like one
    });
  });

  it("without Error.isError: a plain object that only SAYS it is an Error (Symbol.toStringTag 'Error') is not one", () => {
    // `Object.prototype.toString` reads a string `Symbol.toStringTag` before the engine's own tag: a native Error never has one, so
    // the tag is trusted for an Error only when it is the engine's. (A DOMException's tag IS a `Symbol.toStringTag` by WebIDL, so a
    // spoofed one still passes: its name is bounded like any real error's, see crash.ts `selfName`.)
    withoutIsError(() => {
      expect(
        isGenuineError({ [Symbol.toStringTag]: 'Error', name: 'Jane Doe', message: 'x' }),
      ).toBe(false);
      const inherited = Object.create({ [Symbol.toStringTag]: 'Error' }) as object;
      expect(isGenuineError(inherited)).toBe(false);
      expect(isGenuineError(runInNewContext('new RangeError("x")') as object)).toBe(true);
    });
  });

  it('a revoked proxy answers false', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(isGenuineError(revoked.proxy)).toBe(false);
  });
});

describe('isErrorLike tags', () => {
  it('accepts a DOMException by its toStringTag', () => {
    expect(isErrorLike({ [Symbol.toStringTag]: 'DOMException', message: 'm' })).toBe(true);
  });
});

describe('aggregateMembersOf', () => {
  it('yields [] when a hostile array returns a non-array from slice', () => {
    const errors = [1, 2];
    (errors as unknown as { slice: () => unknown }).slice = () => 'not an array';
    const error = Object.assign(new Error('x'), { name: 'AggregateError', errors });
    expect(aggregateMembersOf(error)).toEqual([]);
  });
});
