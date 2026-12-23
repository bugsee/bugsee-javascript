import { describe, expect, it } from 'vitest';
import { claimCatch, registerCatch, settleCatch } from './caught-pairing';

const R = () => undefined; // a shared resolver
const B1 = {};
const B2 = {};

describe('caught-pairing', () => {
  it('a claimed entry settles true; an unclaimed one false', () => {
    const a = registerCatch('x', B1, R);
    claimCatch('x', B1, R);
    expect(settleCatch(a)).toBe(true);
    const b = registerCatch('x', B1, R);
    expect(settleCatch(b)).toBe(false);
  });

  it('pairs by the boundary INSTANCE: another boundary never claims the entry', () => {
    const entry = registerCatch('x', B1, R);
    claimCatch('x', B2, R);
    expect(settleCatch(entry)).toBe(false);
  });

  it('an absent boundary (React that does not name it) pairs with no claim', () => {
    const entry = registerCatch('x', undefined, R);
    claimCatch('x', {}, R);
    expect(settleCatch(entry)).toBe(false);
  });

  it('a settled entry is dropped: it cannot absorb a later claim meant for a newer entry', () => {
    const stale = registerCatch('x', B1, R);
    expect(settleCatch(stale)).toBe(false);
    const fresh = registerCatch('x', B1, R);
    claimCatch('x', B1, R);
    expect(settleCatch(fresh)).toBe(true);
  });

  it('settling twice removes nothing else', () => {
    const a = registerCatch('x', B1, R);
    const b = registerCatch('y', B1, R);
    settleCatch(a);
    settleCatch(a);
    claimCatch('y', B1, R);
    expect(settleCatch(b)).toBe(true);
  });

  it('a claim pairs the OLDEST unclaimed match, one entry per claim', () => {
    const first = registerCatch('x', B1, R);
    const second = registerCatch('x', B1, R);
    claimCatch('x', B1, R);
    expect(settleCatch(second)).toBe(false);
    expect(settleCatch(first)).toBe(true);
  });

  it('the same boundary catching the same value twice before settling claims one entry per claim', () => {
    const first = registerCatch('x', B1, R);
    const second = registerCatch('x', B1, R);
    claimCatch('x', B1, R);
    claimCatch('x', B1, R);
    expect(settleCatch(first)).toBe(true);
    expect(settleCatch(second)).toBe(true);
  });

  it('pairs only reporters with the SAME resolver (another client never pairs)', () => {
    const entry = registerCatch('x', B1, R);
    claimCatch('x', B1, () => undefined);
    claimCatch('x', B1, undefined);
    expect(settleCatch(entry)).toBe(false);
    const dflt = registerCatch('x', B1, undefined);
    claimCatch('x', B1, undefined);
    expect(settleCatch(dflt)).toBe(true);
  });

  it('never pairs a function', () => {
    const f = () => {};
    const entry = registerCatch(f, B1, R);
    claimCatch(f, B1, R);
    expect(settleCatch(entry)).toBe(false);
  });

  it('never pairs an object', () => {
    const o = {};
    const entry = registerCatch(o, B1, R);
    claimCatch(o, B1, R);
    expect(settleCatch(entry)).toBe(false);
  });

  it('matches by Object.is (NaN pairs, 0 and -0 do not)', () => {
    const nan = registerCatch(Number.NaN, B1, R);
    claimCatch(Number.NaN, B1, R);
    expect(settleCatch(nan)).toBe(true);
    const zero = registerCatch(0, B1, R);
    claimCatch(-0, B1, R);
    expect(settleCatch(zero)).toBe(false);
  });
});
