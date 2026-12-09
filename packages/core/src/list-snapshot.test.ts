import { describe, expect, it } from 'vitest';
import {
  arrayTag,
  isPlainRecord,
  LIST_UNREADABLE,
  listLength,
  NOT_A_LIST,
  snapshotList,
  tooLong,
} from './list-snapshot';

/** A Proxy over `target` counting its `length` reads and index reads; `length(n)` answers the n-th read (1-based). */
function counted(target: unknown[], length: (n: number) => unknown = () => target.length) {
  const reads = { length: 0, index: 0, has: 0 };
  const list = new Proxy(target, {
    get(t, key, receiver) {
      if (key === 'length') {
        reads.length += 1;
        return length(reads.length);
      }
      if (typeof key === 'string' && /^\d+$/.test(key)) reads.index += 1;
      return Reflect.get(t, key, receiver);
    },
    has(t, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads.has += 1;
      return Reflect.has(t, key);
    },
  });
  return { list, reads };
}

describe('snapshotList', () => {
  it('copies a list into a NEW plain array: same entries, holes kept as holes', () => {
    const source: unknown[] = ['a', 1, { b: 2 }];
    const copy = snapshotList(source, 10);
    expect(copy).toEqual(['a', 1, { b: 2 }]);
    expect(copy).not.toBe(source);
    expect(Object.getPrototypeOf(copy)).toBe(Array.prototype);
    // biome-ignore lint/suspicious/noSparseArray: a hole is what is kept
    const sparse = snapshotList(['a', , 'c'], 10) as unknown[];
    expect(sparse).toHaveLength(3);
    expect(1 in sparse).toBe(false);
    expect(sparse[2]).toBe('c');
  });

  it('reads the length ONCE and each index at most once, whatever the length answers later', () => {
    // The first read answers 2, every later one 2^32-1: only the first is ever used.
    const { list, reads } = counted(['a', 'b'], (n) => (n === 1 ? 2 : 2 ** 32 - 1));
    expect(snapshotList(list, 1000)).toEqual(['a', 'b']);
    expect(reads.length).toBe(1);
    expect(reads.index).toBe(2);
    expect(reads.has).toBe(2);
  });

  it('a list longer than the cap is the problem, and no entry is read', () => {
    const { list, reads } = counted(['a', 'b', 'c']);
    expect(snapshotList(list, 2)).toBe(tooLong(2));
    expect(tooLong(2)).toBe('is longer than 2 entries');
    expect(reads.index + reads.has).toBe(0);
    expect(snapshotList(['a', 'b'], 2)).toEqual(['a', 'b']); // at the cap: kept
  });

  it('`truncate`: only the first `cap` entries of a longer list, never the problem', () => {
    const { list, reads } = counted(['a', 'b', 'c']);
    expect(snapshotList(list, 2, true)).toEqual(['a', 'b']);
    expect(reads.index).toBe(2);
  });

  it('what is not an array is NOT_A_LIST', () => {
    for (const value of [undefined, null, 'ab', 3, { length: 1, 0: 'a' }, new Set(['a'])]) {
      expect(snapshotList(value, 10)).toBe(NOT_A_LIST);
    }
  });

  it('a length that is not a count, a throwing length, index or `has`, and a revoked Proxy are LIST_UNREADABLE', () => {
    for (const answer of [-1, 1.5, Number.NaN, '2', undefined, Number.POSITIVE_INFINITY]) {
      expect(snapshotList(counted(['a'], () => answer).list, 10)).toBe(LIST_UNREADABLE);
    }
    const lengthThrows = new Proxy([] as unknown[], {
      get: (t, k, r) => {
        if (k === 'length') throw new Error('length');
        return Reflect.get(t, k, r);
      },
    });
    expect(snapshotList(lengthThrows, 10)).toBe(LIST_UNREADABLE);
    const getterThrows = ['a', 'b'];
    Object.defineProperty(getterThrows, 1, {
      get() {
        throw new Error('index');
      },
    });
    expect(snapshotList(getterThrows, 10)).toBe(LIST_UNREADABLE);
    const hasThrows = new Proxy(['a'], {
      has: () => {
        throw new Error('has');
      },
    });
    expect(snapshotList(hasThrows, 10)).toBe(LIST_UNREADABLE);
    const revocable = Proxy.revocable([] as unknown[], {});
    revocable.revoke();
    expect(snapshotList(revocable.proxy, 10)).toBe(LIST_UNREADABLE);
  });

  it('listLength: the length read ONCE, at most the cap; 0 for what is not a list or whose length cannot be read', () => {
    const { list, reads } = counted(['a', 'b', 'c'], (n) => (n === 1 ? 3 : 2 ** 32 - 1));
    expect(listLength(list, 10)).toBe(3);
    expect(reads).toEqual({ length: 1, index: 0, has: 0 });
    expect(listLength(['a', 'b', 'c'], 2)).toBe(2);
    expect(listLength([], 2)).toBe(0);
    expect(listLength('abc', 10)).toBe(0);
    expect(listLength({ length: 3 }, 10)).toBe(0);
    for (const answer of [-1, 1.5, '2', Number.POSITIVE_INFINITY]) {
      expect(listLength(counted(['a'], () => answer).list, 10)).toBe(0);
    }
    const revocable = Proxy.revocable([] as unknown[], {});
    revocable.revoke();
    expect(listLength(revocable.proxy, 10)).toBe(0);
    const lengthThrows = new Proxy([] as unknown[], {
      get: (t, k, r) => {
        if (k === 'length') throw new Error('length');
        return Reflect.get(t, k, r);
      },
    });
    expect(listLength(lengthThrows, 10)).toBe(0);
  });

  it('an empty list is an empty copy', () => {
    const empty: unknown[] = [];
    const copy = snapshotList(empty, 0);
    expect(copy).toEqual([]);
    expect(copy).not.toBe(empty);
  });
});

// Round 18: `Array.isArray` THROWS on a revoked Proxy; every predicate the report path uses must answer instead.
describe('arrayTag and isPlainRecord (never throw)', () => {
  const revoked = (target: object): unknown => {
    const revocable = Proxy.revocable(target, {});
    revocable.revoke();
    return revocable.proxy;
  };
  it.each([
    ['a list', [1], true, false],
    ['a Proxy of a list', new Proxy([], {}), true, false],
    ['an object', { a: 1 }, false, true],
    ['an object with no prototype', Object.create(null), false, true],
    ['a revoked Proxy of an object', revoked({}), undefined, false],
    ['a revoked Proxy of a list', revoked([]), undefined, false],
    ['null', null, false, false],
    ['a string', 's', false, false],
    ['a function', () => 1, false, false],
    ['a BigInt', 10n, false, false],
  ])('%s', (_name, value, tag, record) => {
    expect(arrayTag(value)).toBe(tag);
    expect(isPlainRecord(value)).toBe(record);
  });
});
