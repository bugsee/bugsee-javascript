import { ObjectDefineProperty, ObjectGetOwnPropertySymbols, PinnedGlobalThis } from '@bugsee/util';
// Process-wide registries that cross package boundaries: a platform or an adapter WRITES them (the SDK's own frame locations, the
// display-only context of an error it is about to report, the flood-control marks of a request) and the client READS them. A
// module-level `new WeakMap()` is one object per COPY of this module, and several copies are normal: the ESM and CJS builds of
// `@bugsee/core` loaded side by side, two installs at different paths, the webview's self-contained bundle next to a page's own SDK,
// a package that inlined core. Each copy would write into its own and the client would read another (the published `@bugsee/react`
// lost every React component stack that way). So each registry is kept ONCE on `globalThis`, under `Symbol.for` (the same symbol in
// every copy and every realm's registry), as `client.ts` keys its internal methods.
//
// The `v1` in the key is the SHAPE of what is stored: a copy that stores something else under a name must use a new key, or two
// versions of core would misread each other's entries. Not a security boundary: page script can reach the slot (as it can the carrier).

/** Prefix of every registry key (`Symbol.for(prefix + name)`). */
export const SHARED_REGISTRY_PREFIX = 'com.bugsee.registry.v1.';

/**
 * The registry named `name`, created with `create` by the first copy of core that asks for it. A host that cannot keep it (frozen),
 * or a slot already holding something that is not an object (page script wrote it), gets a registry of its own: never a throw.
 */
export function sharedRegistry<T extends object>(
  name: string,
  create: () => T,
  host: object = PinnedGlobalThis,
): T {
  const slot = host as Record<symbol, unknown>;
  const key = Symbol.for(SHARED_REGISTRY_PREFIX + name);
  const existing = slot[key];
  if (typeof existing === 'object' && existing !== null) return existing as T;
  const registry = create();
  try {
    ObjectDefineProperty(slot, key, {
      value: registry,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // a frozen host, or a slot that cannot be redefined: this copy keeps a registry of its own
  }
  return registry;
}

/** Tests only: drop every registry from `host`, so the next `sharedRegistry` call creates a new one. */
export function forgetSharedRegistries(host: object = PinnedGlobalThis): void {
  for (const key of ObjectGetOwnPropertySymbols(host)) {
    if (Symbol.keyFor(key)?.startsWith(SHARED_REGISTRY_PREFIX) === true) {
      delete (host as Record<symbol, unknown>)[key];
    }
  }
}
