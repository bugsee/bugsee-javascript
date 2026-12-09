import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetSharedRegistries, SHARED_REGISTRY_PREFIX, sharedRegistry } from './shared-registry';

// A registry that a platform or adapter WRITES and the client READS must be one object however many copies of core are loaded (the
// ESM and CJS builds, two installs, a package that inlined core): each copy's module-level `new WeakMap()` would be its own.
describe('sharedRegistry', () => {
  afterEach(() => forgetSharedRegistries());

  it('creates the registry once per name, and returns that same object every time after', () => {
    const create = vi.fn(() => new Set<string>());
    const first = sharedRegistry('test.a', create);
    expect(sharedRegistry('test.a', create)).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
    expect(sharedRegistry('test.b', () => new Set<string>())).not.toBe(first);
  });

  it('keeps it on globalThis under Symbol.for(prefix + name), not enumerable', () => {
    const registry = sharedRegistry('test.c', () => new WeakMap());
    const key = Symbol.for(`${SHARED_REGISTRY_PREFIX}test.c`);
    expect(SHARED_REGISTRY_PREFIX).toBe('com.bugsee.registry.v1.');
    expect((globalThis as unknown as Record<symbol, unknown>)[key]).toBe(registry);
    expect(Object.getOwnPropertyDescriptor(globalThis, key)?.enumerable).toBe(false);
  });

  it('a second COPY of the module (a separate module instance) gets the same registry', async () => {
    const registry = sharedRegistry('test.d', () => new Set<string>());
    vi.resetModules();
    const copy = await import('./shared-registry');
    expect(copy.sharedRegistry).not.toBe(sharedRegistry); // really another module instance
    expect(copy.sharedRegistry('test.d', () => new Set<string>())).toBe(registry);
  });

  it('a host that cannot take it (frozen) gets a registry of its own, never a throw', () => {
    const host = Object.freeze({});
    const registry = sharedRegistry('test.e', () => new Set<string>(), host);
    expect(registry).toBeInstanceOf(Set);
  });

  it('a value already in the slot that is not an object (page script wrote it) is replaced only where it can be; otherwise a private one', () => {
    const host: Record<symbol, unknown> = { [Symbol.for(`${SHARED_REGISTRY_PREFIX}test.f`)]: 42 };
    const registry = sharedRegistry('test.f', () => new Set<string>(), host);
    expect(registry).toBeInstanceOf(Set);
    expect(sharedRegistry('test.f', () => new Set<string>(), host)).toBe(registry);
  });

  it('forgetSharedRegistries (tests) drops every registry, and only those', () => {
    const before = sharedRegistry('test.g', () => new Set<string>());
    const other = Symbol.for('com.bugsee.not-a-registry');
    (globalThis as unknown as Record<symbol, unknown>)[other] = 1;
    forgetSharedRegistries();
    expect(sharedRegistry('test.g', () => new Set<string>())).not.toBe(before);
    expect((globalThis as unknown as Record<symbol, unknown>)[other]).toBe(1);
    delete (globalThis as unknown as Record<symbol, unknown>)[other];
  });
});
