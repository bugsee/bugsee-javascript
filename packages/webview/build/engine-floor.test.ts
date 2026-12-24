import { describe, expect, it } from 'vitest';
import { ENGINE_FLOOR, esbuildTargets } from './engine-floor';

describe('the engine floor', () => {
  it('is iOS 15 / WebKit 15.0 and Chromium 91', () => {
    // A change of the floor is a decision, not a refactor: the README, the manifest, the gate and the esbuild target all read it.
    expect(ENGINE_FLOOR).toEqual({ chromium: 91, webkit: '15.0' });
  });

  it('is turned into the esbuild targets (a Chromium major, a Safari major)', () => {
    expect(esbuildTargets({ chromium: 91, webkit: '15.0' })).toEqual(['chrome91', 'safari15']);
    expect(esbuildTargets({ chromium: 100, webkit: '16.4' })).toEqual(['chrome100', 'safari16.4']);
    expect(esbuildTargets(ENGINE_FLOOR)).toEqual(['chrome91', 'safari15']);
  });
});
