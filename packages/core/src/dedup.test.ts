import { describe, expect, it } from 'vitest';
import {
  checkOrSetAlreadyCaught,
  currentClaim,
  INSTANCE_DEDUP_WINDOW_MS,
  isAlreadyCaught,
  releaseClaim,
} from './dedup';

describe('checkOrSetAlreadyCaught', () => {
  it('reports false on first sight of an error and true thereafter', () => {
    const err = new Error('boom');
    expect(checkOrSetAlreadyCaught(err)).toBe(false);
    expect(checkOrSetAlreadyCaught(err)).toBe(true);
    expect(checkOrSetAlreadyCaught(err)).toBe(true);
  });

  it('tracks distinct instances independently', () => {
    const a = new Error('a');
    const b = new Error('b');
    expect(checkOrSetAlreadyCaught(a)).toBe(false);
    expect(checkOrSetAlreadyCaught(b)).toBe(false); // b unaffected by a
    expect(checkOrSetAlreadyCaught(a)).toBe(true);
  });

  it('tags plain objects too', () => {
    const obj = { msg: 'x' };
    expect(checkOrSetAlreadyCaught(obj)).toBe(false);
    expect(checkOrSetAlreadyCaught(obj)).toBe(true);
  });

  it('tags functions (typeof function)', () => {
    const fn = () => {};
    expect(checkOrSetAlreadyCaught(fn)).toBe(false);
    expect(checkOrSetAlreadyCaught(fn)).toBe(true);
  });

  it.each([
    ['string', 'oops'],
    ['number', 42],
    ['boolean', true],
    ['null', null],
    ['undefined', undefined],
  ])('cannot tag a %s value, so always reports false', (_label, value) => {
    expect(checkOrSetAlreadyCaught(value)).toBe(false);
    expect(checkOrSetAlreadyCaught(value)).toBe(false);
  });

  it('dedups a frozen object too (nothing is written onto it)', () => {
    const frozen = Object.freeze(new Error('frozen'));
    expect(checkOrSetAlreadyCaught(frozen)).toBe(false);
    expect(checkOrSetAlreadyCaught(frozen)).toBe(true);
  });

  it('dedups a Proxy whose every trap throws, without touching it', () => {
    const trap = (name: string) => () => {
      throw new Error(`${name} trap`);
    };
    const hostile = new Proxy(new Error('hostile'), {
      get: trap('get'),
      has: trap('has'),
      defineProperty: trap('defineProperty'),
      getOwnPropertyDescriptor: trap('getOwnPropertyDescriptor'),
    });
    expect(checkOrSetAlreadyCaught(hostile)).toBe(false);
    expect(checkOrSetAlreadyCaught(hostile)).toBe(true);
  });

  it('leaves no mark on the error object itself, so a clone is a different instance', () => {
    const err = Object.assign(new Error('boom'), { extra: 1 });
    checkOrSetAlreadyCaught(err);
    expect(Object.keys(err)).toEqual(['extra']);
    expect(Object.getOwnPropertySymbols(err)).toEqual([]);
    expect(checkOrSetAlreadyCaught({ ...err })).toBe(false);
  });
});

describe('isAlreadyCaught', () => {
  it('answers without marking', () => {
    const err = new Error('peek');
    expect(isAlreadyCaught(err)).toBe(false);
    expect(isAlreadyCaught(err)).toBe(false);
    expect(checkOrSetAlreadyCaught(err)).toBe(false);
    expect(isAlreadyCaught(err)).toBe(true);
  });

  it.each([
    ['string', 'oops'],
    ['null', null],
    ['undefined', undefined],
  ])('is false for a %s value even after a check', (_label, value) => {
    checkOrSetAlreadyCaught(value);
    expect(isAlreadyCaught(value)).toBe(false);
  });
});

describe('the dedup window', () => {
  it('is one propagation long: within it the same instance is caught, after it it is a new occurrence', () => {
    const err = new Error('reused');
    expect(checkOrSetAlreadyCaught(err, 1_000)).toBe(false);
    expect(checkOrSetAlreadyCaught(err, 1_000 + INSTANCE_DEDUP_WINDOW_MS)).toBe(true);
    expect(isAlreadyCaught(err, 1_000 + INSTANCE_DEDUP_WINDOW_MS)).toBe(true);
    expect(isAlreadyCaught(err, 1_001 + INSTANCE_DEDUP_WINDOW_MS)).toBe(false);
    expect(checkOrSetAlreadyCaught(err, 1_001 + INSTANCE_DEDUP_WINDOW_MS)).toBe(false); // re-marked here
    expect(checkOrSetAlreadyCaught(err, 1_002 + INSTANCE_DEDUP_WINDOW_MS)).toBe(true);
  });

  it('a hit does not extend the window (a steady re-throw is still reported once per window)', () => {
    const err = new Error('steady');
    checkOrSetAlreadyCaught(err, 0);
    expect(checkOrSetAlreadyCaught(err, INSTANCE_DEDUP_WINDOW_MS - 1)).toBe(true);
    expect(checkOrSetAlreadyCaught(err, INSTANCE_DEDUP_WINDOW_MS + 1)).toBe(false);
  });

  it('a clock that stepped BACK still counts as the same propagation', () => {
    const err = new Error('skew');
    checkOrSetAlreadyCaught(err, 5_000);
    expect(checkOrSetAlreadyCaught(err, 4_000)).toBe(true);
  });

  it('is ten seconds', () => {
    expect(INSTANCE_DEDUP_WINDOW_MS).toBe(10_000);
  });
});

// Round 19, item 8 (c): the claim a capture holds, and giving it up only while it is still the current one.
describe('currentClaim / releaseClaim', () => {
  it('currentClaim: none before a capture, the claim object after, none for a primitive', () => {
    const err = new Error('c');
    expect(currentClaim(err)).toBeUndefined();
    checkOrSetAlreadyCaught(err, 1_000);
    expect(currentClaim(err)).toEqual({ at: 1_000 });
    expect(currentClaim('a string')).toBeUndefined();
  });

  it('a fresh claim (after the window) is a NEW object', () => {
    const err = new Error('c');
    checkOrSetAlreadyCaught(err, 1_000);
    const first = currentClaim(err);
    checkOrSetAlreadyCaught(err, 1_000 + INSTANCE_DEDUP_WINDOW_MS + 1);
    const second = currentClaim(err);
    expect(second).not.toBe(first);
    expect(second).toEqual({ at: 1_000 + INSTANCE_DEDUP_WINDOW_MS + 1 });
  });

  it('releaseClaim gives up the current claim: the object can be captured again at once', () => {
    const err = new Error('c');
    checkOrSetAlreadyCaught(err, 1_000);
    releaseClaim(err, currentClaim(err));
    expect(currentClaim(err)).toBeUndefined();
    expect(isAlreadyCaught(err, 1_001)).toBe(false);
    expect(checkOrSetAlreadyCaught(err, 1_001)).toBe(false);
  });

  it('releaseClaim never releases a NEWER claim', () => {
    const err = new Error('c');
    checkOrSetAlreadyCaught(err, 1_000);
    const stale = currentClaim(err);
    checkOrSetAlreadyCaught(err, 1_000 + INSTANCE_DEDUP_WINDOW_MS + 1);
    const fresh = currentClaim(err);
    releaseClaim(err, stale);
    expect(currentClaim(err)).toBe(fresh);
    expect(isAlreadyCaught(err, 1_000 + INSTANCE_DEDUP_WINDOW_MS + 2)).toBe(true);
  });

  it('releaseClaim with no claim, or of a primitive, changes nothing', () => {
    const err = new Error('c');
    checkOrSetAlreadyCaught(err, 1_000);
    const held = currentClaim(err);
    releaseClaim(err, undefined);
    expect(currentClaim(err)).toBe(held);
    expect(() => releaseClaim('a string', held)).not.toThrow();
    expect(() => releaseClaim(null, held)).not.toThrow();
  });
});
