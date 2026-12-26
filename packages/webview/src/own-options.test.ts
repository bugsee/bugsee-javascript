import { describe, expect, it } from 'vitest';
import { ownOptions } from './own-options';

describe('ownOptions', () => {
  it('copies the own enumerable members into a bag with no prototype', () => {
    const bag = ownOptions({ a: 1, b: 'x' });
    expect(Object.getPrototypeOf(bag)).toBeNull();
    expect({ ...bag }).toEqual({ a: 1, b: 'x' });
  });

  it('an absent object is an empty bag', () => {
    const bag = ownOptions(undefined);
    expect(Object.getPrototypeOf(bag)).toBeNull();
    expect(Object.keys(bag)).toHaveLength(0);
  });

  it('ignores inherited and non-enumerable members', () => {
    const source = Object.create({ inherited: 1 }) as Record<string, unknown>;
    source.own = 2;
    Object.defineProperty(source, 'hidden', { value: 3, enumerable: false });
    expect(Object.keys(ownOptions(source))).toEqual(['own']);
  });

  it('a name it does not hold is not looked up on Object.prototype', () => {
    let hit = 0;
    Object.defineProperty(Object.prototype, 'missingOption', {
      configurable: true,
      get() {
        hit += 1;
        return 'planted';
      },
    });
    try {
      const bag = ownOptions({ present: true }) as Record<string, unknown>;
      expect(bag.missingOption).toBeUndefined();
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>).missingOption;
    }
    expect(hit).toBe(0);
  });

  it('keeps a key called __proto__ as a plain member', () => {
    const source = Object.defineProperty({}, '__proto__', { value: 5, enumerable: true });
    const bag = ownOptions(source) as Record<string, unknown>;
    expect(bag.__proto__).toBe(5);
    expect(Object.getPrototypeOf(bag)).toBeNull();
  });

  it('copies every member even when the page patched the array iterator to skip keys (#859)', () => {
    const iteratorProto = Object.getPrototypeOf([][Symbol.iterator]()) as {
      next: (...a: unknown[]) => IteratorResult<unknown>;
    };
    const originalNext = iteratorProto.next;
    let nexts = 0;
    iteratorProto.next = function (this: unknown, ...args: unknown[]): IteratorResult<unknown> {
      nexts += 1;
      let result = originalNext.apply(this, args);
      while (result.done !== true && result.value === 'transport')
        result = originalNext.apply(this, args);
      return result;
    };
    let bag: Record<string, unknown> = {};
    try {
      bag = ownOptions({ transport: 'webkit', nonce: 'n' }) as Record<string, unknown>;
    } finally {
      iteratorProto.next = originalNext;
    }
    expect(nexts).toBe(0);
    expect(bag.transport).toBe('webkit');
    expect(bag.nonce).toBe('n');
  });
});
