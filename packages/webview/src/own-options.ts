import { ObjectCreate, ObjectKeys } from '@bugsee/util';

/**
 * The own enumerable members of an options object, in a NULL-PROTOTYPE bag (#859).
 *
 * An options object the SDK builds as a plain literal inherits from `Object.prototype`, which the page owns: reading a member the literal does not hold
 * (`opts.onError`, `opts.nativeSecret`...) is a lookup that walks into the page, and a getter planted there runs with `this` = the literal, whose own
 * members are the nonces and the JS-minted control token. The bag has no prototype to walk.
 */
export const ownOptions = <T extends object>(opts: T | undefined): Partial<T> => {
  const bag = ObjectCreate(null) as Record<string, unknown>;
  if (opts !== undefined) {
    const names = ObjectKeys(opts);
    for (let i = 0; i < names.length; i += 1) {
      bag[names[i] as string] = (opts as Record<string, unknown>)[names[i] as string];
    }
  }
  return bag as Partial<T>;
};
