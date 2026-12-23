import { describe, expect, it } from 'vitest';
import { claimCatch, registerCatch, settleCatch } from './caught-pairing';

describe('caught-pairing', () => {
  it('a claimed entry settles true; an unclaimed one false', () => {
    const a = registerCatch('x', '\n in A');
    claimCatch('x', '\n in A');
    expect(settleCatch(a)).toBe(true);
    const b = registerCatch('x', '\n in A');
    expect(settleCatch(b)).toBe(false);
  });

  it('a settled entry is dropped: it cannot absorb a later claim meant for a newer entry', () => {
    const stale = registerCatch('x', null);
    expect(settleCatch(stale)).toBe(false);
    const fresh = registerCatch('x', null);
    claimCatch('x', '');
    expect(settleCatch(fresh)).toBe(true);
  });

  it('settling twice removes nothing else', () => {
    const a = registerCatch('x', null);
    const b = registerCatch('y', null);
    settleCatch(a);
    settleCatch(a);
    claimCatch('y', null);
    expect(settleCatch(b)).toBe(true);
  });

  it('a claim pairs the OLDEST unclaimed match, one entry per claim', () => {
    const first = registerCatch('x', null);
    const second = registerCatch('x', null);
    claimCatch('x', null);
    expect(settleCatch(second)).toBe(false);
    expect(settleCatch(first)).toBe(true);
  });

  it('never pairs an object (the core dedups it by instance)', () => {
    const o = {};
    const entry = registerCatch(o, null);
    claimCatch(o, null);
    expect(settleCatch(entry)).toBe(false);
  });

  it('never pairs a function', () => {
    const f = () => {};
    const entry = registerCatch(f, null);
    claimCatch(f, null);
    expect(settleCatch(entry)).toBe(false);
  });

  it('matches by Object.is (NaN pairs, 0 and -0 do not)', () => {
    const nan = registerCatch(Number.NaN, null);
    claimCatch(Number.NaN, null);
    expect(settleCatch(nan)).toBe(true);
    const zero = registerCatch(0, null);
    claimCatch(-0, null);
    expect(settleCatch(zero)).toBe(false);
  });
});
