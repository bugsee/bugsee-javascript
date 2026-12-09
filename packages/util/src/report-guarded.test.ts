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
});
