import { describe, expect, it, vi } from 'vitest';

// A limit that application code makes read-only AND non-configurable from inside the silenced region can never be put back. That cannot be undone in
// the process, so it lives in a file of its own (each test file runs in a fresh worker; nothing else sees the locked property).
const seen = vi.hoisted(() => ({ onCheck: undefined as (() => void) | undefined }));
vi.mock('./intrinsics', async (importOriginal) => {
  const real = await importOriginal<typeof import('./intrinsics')>();
  const spy = (original: (this: object) => unknown) =>
    function (this: object): unknown {
      seen.onCheck?.();
      return Reflect.apply(original, this, []);
    };
  return {
    ...real,
    StringPrototypeValueOf: spy(real.StringPrototypeValueOf),
    NumberPrototypeValueOf: spy(real.NumberPrototypeValueOf),
    BooleanPrototypeValueOf: spy(real.BooleanPrototypeValueOf),
    BigIntPrototypeValueOf: spy(real.BigIntPrototypeValueOf),
  };
});

import { jsonSafeStringify } from './json-safe-stringify';

describe('a stack limit locked inside the silenced region', () => {
  it('throws nothing and stays where it is (the quiet give-up), and later calls serialize normally', () => {
    Object.defineProperty(Error, 'stackTraceLimit', {
      value: 10,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    let locked = false;
    seen.onCheck = () => {
      if (!locked && (Error as unknown as { stackTraceLimit: unknown }).stackTraceLimit === 0) {
        locked = true;
        Object.defineProperty(Error, 'stackTraceLimit', { writable: false, configurable: false });
      }
    };
    expect(jsonSafeStringify({ plain: { a: 1 }, s: new String('z') })).toBe(
      '{"plain":{"a":1},"s":"z"}',
    );
    seen.onCheck = undefined;
    expect(locked).toBe(true);
    // not restorable: it stays at the silenced value, and no later call tries to silence it again
    expect(Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')).toEqual({
      value: 0,
      writable: false,
      enumerable: true,
      configurable: false,
    });
    expect(jsonSafeStringify({ o: { b: 2 }, s: new String('y') })).toBe('{"o":{"b":2},"s":"y"}');
  });
});
