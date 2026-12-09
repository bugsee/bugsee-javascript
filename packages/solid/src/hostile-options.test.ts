import { describe, expect, it, vi } from 'vitest';
import { reportSolidError, solidErrorHandler } from './error';

// Round 20 audit (item 14): the error seam read its OPTIONS argument raw — a spread of it, and `options.onError` as the guard's own
// sink on EVERY error in the built handler — so a revoked Proxy threw out of an `<ErrorBoundary>` / `catchError`. Read ONCE, guarded
// now (`readCallerOptions`): a hostile argument is ignored, and what of it cannot be read is told once, naming the entry, to the onError.
const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['a revoked Proxy', revoked],
  [
    'an own `__proto__` that is a revoked Proxy',
    () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
  ],
  ['a Symbol', () => Symbol('options')],
];
const throwingGetter = (onError: () => void): never =>
  Object.defineProperty({ onError, getClient: () => undefined }, 'extra', {
    enumerable: true,
    get() {
      throw new Error('hostile extra');
    },
  }) as never;
const messages = (onError: { mock: { calls: unknown[][] } }): string[] =>
  onError.mock.calls.map(([e]) => String((e as Error).message));

describe('a hostile options argument (round 20)', () => {
  it.each(HOSTILE)('reportSolidError with %s: never throws', (_n, make) => {
    expect(() => reportSolidError(new Error('x'), make() as never)).not.toThrow();
  });

  it('reportSolidError with a throwing getter: ignored, told ONCE naming it', () => {
    const onError = vi.fn();
    reportSolidError(new Error('x'), throwingGetter(onError));
    expect(messages(onError)).toEqual([
      'reportSolidError: ignoring options that cannot be read: `extra`',
    ]);
  });

  it.each(HOSTILE)('solidErrorHandler with %s: the handler never throws', (_n, make) => {
    let handler: ((error: unknown) => void) | undefined;
    expect(() => {
      handler = solidErrorHandler(make() as never);
    }).not.toThrow();
    expect(() => handler?.(new Error('x'))).not.toThrow();
  });

  it('solidErrorHandler with a throwing getter: told ONCE at build, never again per error', () => {
    const onError = vi.fn();
    const handler = solidErrorHandler(throwingGetter(onError));
    handler(new Error('a'));
    handler(new Error('b'));
    expect(messages(onError)).toEqual([
      'solidErrorHandler: ignoring options that cannot be read: `extra`',
    ]);
  });
});
