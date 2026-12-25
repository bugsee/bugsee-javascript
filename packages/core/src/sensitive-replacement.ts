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

/** How long a removal / addition is remembered for the other half of a swap that lands in a LATER batch (an animated swap, #773). */
const SWAP_WINDOW_MS = 1000;
/** Bound on the remembered added nodes: a page that adds more than this in a window forgets the oldest (their inputs are not guessed at). */
const MAX_REMEMBERED_ADDS = 64;

interface Memory {
  at: number;
  lostParents: Set<unknown>;
  lostKeys: Set<string>;
  adds: Array<{ parent: unknown; node: unknown }>;
}
let memory: Memory | undefined;

/** Forget what a previous batch left behind (a test seam; the window expires it by itself in a page). */
export function forgetRecentReplacements(): void {
  memory = undefined;
}

/**
 * Latch the inputs that replace a secret field. A swap is a removal plus an addition: in ONE mutation batch, or in two batches
 * a moment apart (an animated swap inserts the new field first and removes the old one after the exit animation, or the reverse),
 * so the last second of removals and additions is remembered. Returns the inputs it newly latched (one that is sensitive on its
 * own, or already latched, is not reported), for a consumer that also stamps them. Never throws: a node it cannot read counts as
 * a secret that was removed, or as an input that may match.
 *
 * Fail closed: EVERY input under a node added to the parent the secret left is latched, however many there are. A swap of a whole
 * form component holds several, and over-masking one beside the swapped field costs a blanked area where a miss shows a password.
 */
export function latchSensitiveReplacements(records: readonly ReplacementRecord[]): unknown[] {
  const now = Date.now();
  if (memory === undefined || now - memory.at > SWAP_WINDOW_MS) {
    memory = { at: now, lostParents: new Set(), lostKeys: new Set(), adds: [] };
  }
  const mem = memory;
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
            mem.lostParents.add(record.target);
            for (const key of keysOf(field)) {
              mem.lostKeys.add(key);
            }
          }
        }
      } catch {
        mem.lostParents.add(record.target); // unreadable: assume the worst
      }
    }
    for (const added of ArrayFrom(record.addedNodes ?? [])) {
      mem.adds.push({ parent: record.target, node: added });
    }
  }
  if (mem.adds.length > MAX_REMEMBERED_ADDS) {
    mem.adds.splice(0, mem.adds.length - MAX_REMEMBERED_ADDS);
  }
  if (mem.lostParents.size === 0) {
    return [];
  }
  // 2. what was added (this batch, or one a moment ago) where a secret left, or under the same id / name / autocomplete
  const latched: unknown[] = [];
  const take = (input: unknown): void => {
    try {
      if (!isSensitiveInput(input)) {
        latchSensitiveInput(input);
        latched.push(input);
      }
    } catch {
      latchSensitiveInput(input); // unreadable: latch it regardless
    }
  };
  for (const entry of mem.adds) {
    const inLostParent = mem.lostParents.has(entry.parent);
    let candidates: unknown[];
    try {
      candidates = inputsIn(entry.node);
    } catch {
      if (inLostParent) {
        take(entry.node); // unreadable, added where a secret left: latch it
      }
      continue;
    }
    for (const candidate of candidates) {
      let matches: boolean;
      try {
        matches = keysOf(candidate).some((key) => mem.lostKeys.has(key));
      } catch {
        matches = true; // unreadable: it may be the same field
      }
      if (matches || inLostParent) {
        take(candidate);
      }
    }
  }
  return latched;
}
