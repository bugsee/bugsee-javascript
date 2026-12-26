// A module resolve hook for the real-process child tests (#876): a bare `node --experimental-strip-types` runs TypeScript, but does not
// resolve what the monorepo's sources write, which is EXTENSIONLESS relative imports (`./backoff`, `./spans/index`). Only a specifier
// that fails to resolve, and only a relative one, is retried as `<specifier>.ts` and `<specifier>/index.ts`; everything else (node:
// builtins, packages, specifiers that already resolve) goes through Node untouched. Synchronous: it is installed with
// `module.registerHooks` (in-thread, no loader worker, and not the deprecated `module.register`). Test support: nothing ships it.
const RETRIED = new Set(['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT']);

export function resolve(specifier, context, nextResolve) {
  try {
    return nextResolve(specifier, context);
  } catch (error) {
    if (!specifier.startsWith('.') || !RETRIED.has(error?.code)) {
      throw error;
    }
    for (const suffix of ['.ts', '/index.ts']) {
      try {
        return nextResolve(specifier + suffix, context);
      } catch {
        // try the next shape
      }
    }
    throw error;
  }
}
