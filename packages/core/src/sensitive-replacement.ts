import { ArrayFrom } from '@bugsee/util';
import { isSensitiveInput, latchSensitiveInput } from './sensitive-input';

// #773: the show-password latch (`sensitive-input.ts`) keys on element IDENTITY. A framework that implements the toggle by
// REPLACING the input (conditional rendering with different keys, `cloneNode`, `outerHTML`) hands the page a fresh `type=text`
// element the latch never saw, and its plaintext is on screen. A MutationObserver batch carries both halves of the swap, so this
// reads them together: a secret field removed in a batch passes its latch to the inputs that take its place.
//
// "Takes its place" is, in order of how sure it is: a node added to the SAME parent the secret left; an input anywhere in the batch
// that shares its `id`, `name` or an `autocomplete` token (a wrapper changed too); and the ONE input inside a wrapper added to that
// parent. Over-masking an unrelated input beside a swapped password field costs a blanked area; missing the swap puts the
// password on screen, so every doubt resolves to latching. Core carries no DOM lib: every node is duck-typed.

/** The part of a `MutationRecord` this reads. */
export interface ReplacementRecord {
  type?: string;
  target?: unknown;
  addedNodes?: ArrayLike<unknown> | null;
  removedNodes?: ArrayLike<unknown> | null;
}

interface NodeLike {
  localName?: unknown;
  type?: unknown;
  getAttribute?: (name: string) => string | null;
  querySelectorAll?: (selector: string) => ArrayLike<unknown>;
}

const isInput = (node: unknown): boolean =>
  typeof node === 'object' && node !== null && (node as NodeLike).localName === 'input';

/** The inputs a node is or holds. Throws if the node cannot be queried. */
const inputsIn = (node: unknown): unknown[] => {
  if (typeof node !== 'object' || node === null) {
    return [];
  }
  const found = isInput(node) ? [node] : [];
  const query = (node as NodeLike).querySelectorAll;
  return typeof query === 'function' ? [...found, ...ArrayFrom(query.call(node, 'input'))] : found;
};

/** `id:`, `name:` and `ac:` tokens naming a field, for matching a replacement that moved. Empty, `on` and `off` name nothing. */
const keysOf = (input: unknown): string[] => {
  const read = (input as NodeLike).getAttribute;
  const attr = (name: string): string =>
    typeof read === 'function' ? (read.call(input, name) ?? '') : '';
  const keys: string[] = [];
  for (const name of ['id', 'name']) {
    const value = attr(name);
    if (value !== '') {
      keys.push(`${name}:${value}`);
    }
  }
  for (const token of attr('autocomplete').toLowerCase().split(/\s+/)) {
    if (token !== '' && token !== 'on' && token !== 'off' && !token.startsWith('section-')) {
      keys.push(`ac:${token}`);
    }
  }
  return keys;
};

/**
 * Latch the inputs that replace a secret field in this mutation batch. Returns the ones it newly latched (an input that is
 * sensitive on its own, or already latched, is not reported), for a consumer that also stamps them. Never throws: a node it
 * cannot read counts as a secret that was removed, or as an input that may match.
 */
export function latchSensitiveReplacements(records: readonly ReplacementRecord[]): unknown[] {
  const lostParents = new Set<unknown>();
  const lostKeys = new Set<string>();
  const childLists = ArrayFrom(records).filter((record) => record.type === 'childList');
  // 1. what the batch removed: a secret field (or a wrapper holding one) that was shown
  for (const record of childLists) {
    for (const removed of ArrayFrom(record.removedNodes ?? [])) {
      try {
        for (const field of inputsIn(removed)) {
          // a `hidden` field is never shown: nothing of it is to be re-created on screen
          if (
            String((field as NodeLike).type).toLowerCase() !== 'hidden' &&
            isSensitiveInput(field)
          ) {
            lostParents.add(record.target);
            for (const key of keysOf(field)) {
              lostKeys.add(key);
            }
          }
        }
      } catch {
        lostParents.add(record.target); // unreadable: assume the worst
      }
    }
  }
  if (lostParents.size === 0) {
    return [];
  }
  // 2. what the batch added
  const latched: unknown[] = [];
  const take = (input: unknown): void => {
    if (!isSensitiveInput(input)) {
      latchSensitiveInput(input);
      latched.push(input);
    }
  };
  for (const record of childLists) {
    const inLostParent = lostParents.has(record.target);
    for (const added of ArrayFrom(record.addedNodes ?? [])) {
      let candidates: unknown[];
      try {
        candidates = inputsIn(added);
      } catch {
        if (inLostParent) {
          take(added); // unreadable, added where a secret left: latch it
        }
        continue;
      }
      for (const candidate of candidates) {
        let matches: boolean;
        try {
          matches = keysOf(candidate).some((key) => lostKeys.has(key));
        } catch {
          matches = true; // unreadable: it may be the same field
        }
        // an input added to the parent the secret left (a bare input is its own only input), or the only input in a wrapper added there
        if (matches || (inLostParent && candidates.length === 1)) {
          take(candidate);
        }
      }
    }
  }
  return latched;
}
