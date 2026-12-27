/**
 * The realm's global object, captured when this module loads.
 *
 * `globalThis` is a writable property OF the global object, so a page script can re-point it (`globalThis = {...}`) after the bundle
 * loaded; every later `globalThis` lookup would then answer the page's object (#859). Code that picks the default global for a secret-bearing
 * path (the bridge, the carrier, the control token) uses this constant instead. It only protects changes made AFTER load, which is the
 * threat model: a copy evaluated after page script ran cannot be protected from a page that patched built-ins beforehand.
 */
export const PinnedGlobalThis: typeof globalThis = globalThis;
