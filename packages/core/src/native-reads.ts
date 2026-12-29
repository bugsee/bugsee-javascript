import { ObjectGetOwnPropertyDescriptor, ReflectApply } from '@bugsee/util';

// Which members the page reads through are the ENGINE's own: a short path that reads a batch in another order than the long one
// is taken only where no page code can run in between. What is left: a member replaced by one disguised with the native form and
// name, and an accessor a page puts on a single node or on its own element class (`localName`, say).

/** As this script found it. A library may have replaced it to disguise its own patches (zone.js, core-js): what it says of a
 *  member it did not patch is still the engine's answer. */
const sourceOf = Function.prototype.toString;

/**
 * Does `member` print as the engine's own `name` does, and go by that name? The whole source, as Chromium spells it or as WebKit
 * and Firefox do (they leave the `get` of a getter out of the source, not out of the name). A Proxy, and in Chromium a bound
 * function, print native code with no name; WebKit prints a bound function as the one it binds, and only its `name` tells.
 */
export const printsAsOwn = (member: unknown, name: string, getter = false): boolean => {
  try {
    const source = ReflectApply(sourceOf, member as () => unknown, []);
    const full = getter ? `get ${name}` : name;
    return (
      (source === `function ${full}() { [native code] }` ||
        source === `function ${name}() {\n    [native code]\n}`) &&
      ObjectGetOwnPropertyDescriptor(member as object, 'name')?.value === full
    );
  } catch {
    return false; // no such member
  }
};

/** A script function under a native member's name: a `toString` that calls every function native is caught by it. */
/* v8 ignore next -- never called: only what it prints is read */
const sample = { matches() {} }.matches;

/** `toString` is still the engine's own telling: a script function under a native member's name does not print as one. */
const honest = printsAsOwn(sourceOf, 'toString') && !printsAsOwn(sample, 'matches');

interface Member {
  proto: object;
  name: string;
  getter: boolean;
  /** As found at load. */
  own: unknown;
}

const realm = globalThis as unknown as Record<string, { prototype?: object } | undefined>;

const current = (proto: object, name: string, getter: boolean): unknown => {
  const found = ObjectGetOwnPropertyDescriptor(proto, name);
  return getter ? found?.get : found?.value;
};

const member = (holder: string, name: string, getter: boolean): Member | undefined => {
  try {
    const proto = realm[holder]?.prototype as object;
    const found = current(proto, name, getter);
    return honest && printsAsOwn(found, name, getter)
      ? { proto, name, getter, own: found }
      : undefined;
  } catch {
    return undefined; // no DOM
  }
};

/** The method `name` of `holder`'s prototype, only if it is the engine's own when asked. */
export const own = (holder: string, name: string): unknown => member(holder, name, false)?.own;

/** What reading a batch of records and classifying its nodes goes through on the page's side. */
const found = [
  member('MutationRecord', 'type', true),
  member('MutationRecord', 'target', true),
  member('MutationRecord', 'addedNodes', true),
  member('MutationRecord', 'removedNodes', true),
  member('Element', 'localName', true),
  member('Element', 'querySelector', false),
  member('Element', 'querySelectorAll', false),
];
const call = Function.prototype.call;
const usable = printsAsOwn(call, 'call') && found.every((one) => one !== undefined);
const members = found as Member[];
const query = members[5]?.own;

/** Is this node's query the engine's own? */
const hasEngineQuery = (node: unknown): boolean => {
  try {
    return (node as { querySelector?: unknown }).querySelector === query;
  } catch {
    return false;
  }
};

let standIn: ((node: unknown) => boolean) | undefined;
/** Test seam: a check of the test's own in place of the engine's; `undefined` restores it. */
export function useEngineNodeCheck(check?: (node: unknown) => boolean): void {
  standIn = check;
}

/**
 * The check every node of a batch must pass for its reads to run no page code, or `undefined` where a member they go through is
 * not (or is no longer) the engine's own.
 */
export const engineNodeCheck = (): ((node: unknown) => boolean) | undefined => {
  if (standIn !== undefined) {
    return standIn;
  }
  if (!usable || Function.prototype.call !== call) {
    return undefined;
  }
  for (let i = 0; i < members.length; i += 1) {
    const { proto, name, getter, own } = members[i] as Member;
    if (current(proto, name, getter) !== own) {
      return undefined;
    }
  }
  return hasEngineQuery;
};
