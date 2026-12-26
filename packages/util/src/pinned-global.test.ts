import { describe, expect, it } from 'vitest';
import { PinnedGlobalThis } from './pinned-global';

describe('PinnedGlobalThis', () => {
  it('is the global object, and survives the page re-pointing `globalThis` afterwards', () => {
    const real = globalThis;
    expect(PinnedGlobalThis).toBe(real);
    const descriptor = Object.getOwnPropertyDescriptor(real, 'globalThis') as PropertyDescriptor;
    // a forwarding decoy, so the test runner's own `globalThis` reads keep working while it is in place
    Object.defineProperty(real, 'globalThis', {
      ...descriptor,
      value: new Proxy(real as unknown as object, {}),
    });
    let live: unknown;
    let pinned: unknown;
    try {
      live = globalThis;
      pinned = PinnedGlobalThis;
    } finally {
      Object.defineProperty(real, 'globalThis', descriptor);
    }
    expect(live === real).toBe(false);
    expect(pinned).toBe(real);
  });
});
