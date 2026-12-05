import { afterEach, describe, expect, it, vi } from 'vitest';
import { aggregateMembersOf, isErrorLike } from './error-like';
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
