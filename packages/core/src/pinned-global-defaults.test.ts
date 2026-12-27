import { afterEach, describe, expect, it } from 'vitest';
import { getCarrier } from './carrier';
import { relaunchHost } from './relaunch';
import { screenTrackerFor } from './screen-state';
import { forgetSharedRegistries, sharedRegistry } from './shared-registry';

// #859: the default host of the carrier, the screen tracker and the shared registries is the global object captured at load. A page that re-points `globalThis`
// afterwards (a writable property of the global) must not make a later call land on its object: the carrier holds the live client.
describe('the default global is the one pinned at load (#859)', () => {
  const real = globalThis as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(real, 'globalThis') as PropertyDescriptor;
  afterEach(() => Object.defineProperty(real, 'globalThis', descriptor));

  /** Run `use` while `globalThis` answers a decoy that records the keys read from it. */
  const underDecoy = (use: () => void): string[] => {
    const looked: string[] = [];
    const decoy = new Proxy(real, {
      get(target, key) {
        looked.push(String(key));
        return Reflect.get(target, key, target);
      },
      set(target, key, value) {
        looked.push(String(key));
        return Reflect.set(target, key, value, target);
      },
      ownKeys(target) {
        looked.push('ownKeys');
        return Reflect.ownKeys(target);
      },
      defineProperty(target, key, attributes) {
        looked.push(String(key));
        return Reflect.defineProperty(target, key, attributes);
      },
    });
    Object.defineProperty(real, 'globalThis', { ...descriptor, value: decoy });
    try {
      use();
    } finally {
      Object.defineProperty(real, 'globalThis', descriptor);
    }
    return looked;
  };

  it('getCarrier()', () => {
    const carrier = getCarrier();
    let again: unknown;
    const looked = underDecoy(() => {
      again = getCarrier();
    });
    expect(again).toBe(carrier);
    expect(looked).toEqual([]);
  });

  it('relaunchHost() with no remembered or told host picks the same default host as launch (the pinned global)', () => {
    let chosen: unknown;
    const looked = underDecoy(() => {
      chosen = relaunchHost();
    });
    expect(chosen).toBe(real);
    expect(looked).toEqual([]);
  });

  it('screenTrackerFor()', () => {
    const looked = underDecoy(() => void screenTrackerFor());
    expect(looked).toEqual([]);
  });

  it('sharedRegistry() and forgetSharedRegistries()', () => {
    const looked = underDecoy(() => {
      sharedRegistry('pinned-global-test', () => ({}));
      forgetSharedRegistries();
    });
    expect(looked).toEqual([]);
  });
});
