import { describe, expect, it } from 'vitest';
import { PinnedGlobalThis } from './pinned-global';

describe('PinnedGlobalThis', () => {
  it('is the global object, and survives the page re-pointing `globalThis` afterwards', () => {
    const real = globalThis;
    expect(PinnedGlobalThis).toBe(real);
    const descriptor = Object.getOwnPropertyDescriptor(real, 'globalThis') as PropertyDescriptor;
    Object.defineProperty(real, 'globalThis', { ...descriptor, value: {} });
    try {
      expect(globalThis).not.toBe(real);
      expect(PinnedGlobalThis).toBe(real);
    } finally {
      Object.defineProperty(real, 'globalThis', descriptor);
    }
  });
});
