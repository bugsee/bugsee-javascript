import { describe, expect, it, vi } from 'vitest';
import { MAX_TIMER_DELAY_MS } from './normalize-timeout';
import { resolveFlushTimeout } from './resolve-flush-timeout';

const DEFAULT = 8000;

describe('resolveFlushTimeout', () => {
  it('an unset option keeps the default and reports nothing', () => {
    const onError = vi.fn();
    expect(resolveFlushTimeout(undefined, DEFAULT, 'flushTimeoutMs', onError)).toBe(DEFAULT);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([1234, 0, 0.5])('a normal value (%s) is used as given', (value) => {
    const onError = vi.fn();
    expect(resolveFlushTimeout(value, DEFAULT, 'flushTimeoutMs', onError)).toBe(value);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    Number.POSITIVE_INFINITY,
    MAX_TIMER_DELAY_MS,
    MAX_TIMER_DELAY_MS + 1,
    2 ** 31,
  ])('%s is unbounded (undefined), not reported', (value) => {
    const onError = vi.fn();
    expect(resolveFlushTimeout(value, DEFAULT, 'flushTimeoutMs', onError)).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('just under the timer limit is still a bound', () => {
    expect(resolveFlushTimeout(MAX_TIMER_DELAY_MS - 1, DEFAULT, 'flushTimeoutMs', undefined)).toBe(
      MAX_TIMER_DELAY_MS - 1,
    );
  });

  it.each([
    [Number.NaN, 'NaN'],
    [-1, '-1'],
    [Number.NEGATIVE_INFINITY, '-Infinity'],
    ['5000', '"5000"'],
    ['x'.repeat(100), `"${'x'.repeat(57)}..."`],
    [null, 'null'],
    [{}, '[object Object]'],
    [() => 1, 'function'],
    [Symbol('x'), 'Symbol(x)'],
    [10n, '10n'],
  ])('an invalid value (%s) falls back to the default and is reported once', (value, shown) => {
    const onError = vi.fn();
    expect(resolveFlushTimeout(value, DEFAULT, 'flushTimeoutMs', onError)).toBe(DEFAULT);
    expect(onError).toHaveBeenCalledTimes(1);
    const error = onError.mock.calls[0]?.[0] as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('flushTimeoutMs');
    expect(error.message).toContain(`${DEFAULT}ms`);
    expect(error.message).toContain(shown);
  });

  it('an invalid value with no sink still falls back, and a throwing sink is contained', () => {
    expect(resolveFlushTimeout(Number.NaN, DEFAULT, 'flushTimeoutMs', undefined)).toBe(DEFAULT);
    expect(
      resolveFlushTimeout(-5, DEFAULT, 'flushTimeoutMs', () => {
        throw new Error('sink');
      }),
    ).toBe(DEFAULT);
  });
});
