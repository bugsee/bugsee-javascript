import { describe, expect, it } from 'vitest';
import { MAX_TIMER_DELAY_MS, normalizeTimeout } from './normalize-timeout';

describe('normalizeTimeout', () => {
  it('keeps the largest delay a timer can hold', () => {
    expect(MAX_TIMER_DELAY_MS).toBe(2 ** 31 - 1);
  });

  it.each([
    [undefined, undefined],
    [null, undefined],
    ['5', undefined],
    [Symbol('t'), undefined],
    [10n, undefined],
    [{}, undefined],
  ])('a non-number (%s) is unbounded', (value, expected) => {
    expect(normalizeTimeout(value)).toBe(expected);
  });

  it.each([
    [Number.NaN, 0],
    [-1, 0],
    [-0.5, 0],
    [Number.NEGATIVE_INFINITY, 0],
    [0, 0],
  ])('%s is no wait (0)', (value, expected) => {
    expect(normalizeTimeout(value)).toBe(expected);
  });

  it.each([
    [Number.POSITIVE_INFINITY],
    [2 ** 31],
    [2 ** 31 - 1],
    [Number.MAX_SAFE_INTEGER],
  ])('%s is unbounded (a timer would overflow and fire at once)', (value) => {
    expect(normalizeTimeout(value)).toBeUndefined();
  });

  it.each([[1], [250], [5000], [2 ** 31 - 2]])('%s passes through', (value) => {
    expect(normalizeTimeout(value)).toBe(value);
  });
});
