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
  querySelector?: (selector: string) => unknown;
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

/** `autocomplete` tokens that do not name WHICH field it is: the on/off switch and the contact-modifier / scope words (a `username webauthn` input is not the `current-password webauthn` one). */
const AUTOCOMPLETE_NOT_A_FIELD: ReadonlySet<string> = new Set([
  'on',
  'off',
  'shipping',
  'billing',
  'home',
  'work',
  'mobile',
  'fax',
  'pager',
  'webauthn',
]);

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
    if (token !== '' && !AUTOCOMPLETE_NOT_A_FIELD.has(token) && !token.startsWith('section-')) {
      keys.push(`ac:${token}`);
    }
  }
  return keys;
};

/**
 * The window clock. MONOTONIC where the host has one (`performance.now()`), so a wall-clock correction (NTP, a VM resume) can
 * neither stretch the window (an entry held for the size of a backwards step, over-masking) nor cut it short; `Date.now()`
 * otherwise. Read through `globalThis` (core carries no DOM lib).
 *
 * The `performance` OBJECT is captured once, at module load: a page that replaces `window.performance` mid-session would otherwise
 * switch the clock's origin under live entries, and the difference of two origins expires everything at once (a fail-OPEN cut of
 * the window).
 */
const hostPerformance = (globalThis as { performance?: { now?: () => number } }).performance;
let clockOverride: (() => number) | undefined;
/** Test seam: drive the window clock by hand; `undefined` restores the host clock. */
export function useReplacementClock(read?: () => number): void {
  clockOverride = read;
}
const clockNow = (): number =>
  clockOverride?.() ??
  (typeof hostPerformance?.now === 'function' ? hostPerformance.now() : Date.now());

/** How long a removal / addition is remembered for the other half of a swap that lands in a LATER batch (an animated swap, #773). Rolling: each entry carries its own time. */
const SWAP_WINDOW_MS = 1000;
/** Bound on the remembered added nodes that hold NO input (a burst of empty elements): oldest out. Applied AFTER a batch is matched, so a swap inside ONE batch is never cut by it. */
const MAX_REMEMBERED_ADDS = 64;
/**
 * Safety bound on the remembered added nodes that DO hold an input. The new field of a swap is one of them, so a crowd of other
 * input-bearing nodes must not push it out (a leak): in practice only the one-second window bounds them, and this is far above any
 * real page. The already-returned replacements have no count bound at all, only the window.
 */
const MAX_REMEMBERED_INPUT_ADDS = 65_536;

interface Added {
  parent: unknown;
  node: unknown;
  at: number;
  /** Does the node hold an input? Decided once, when the cap first needs it (a node that gets an input appended later keeps its answer). */
  holds?: boolean;
}
interface Memory {
  lostParents: Map<unknown, number>;
  lostKeys: Map<string, number>;
  /** By node: the same batch reaches this once per observer (browser, replay, webview), and a node seen again is matched again. A consumer may also be drained mid-batch (a focus, an rrweb emit), so the records are NOT always the same for every consumer: nothing here relies on that. */
  adds: Map<unknown, Added>;
  /** The replacements already returned, exempt from the cap on `adds` for the window: a later consumer of the SAME batch (replay, after the browser watch) must still get them back, whatever that batch's trim evicted. */
  returned: Map<unknown, number>;
}
let memory: Memory | undefined;

/** Forget what a previous batch left behind (a test seam; the window expires it by itself in a page). */
export function forgetRecentReplacements(): void {
  memory = undefined;
}

/** Can this added node hold an input? Text nodes and primitives cannot: they are not remembered. An unreadable node might. */
const mayHoldInput = (node: unknown): boolean => {
  if (typeof node !== 'object' || node === null) {
    return false;
  }
  try {
    return isInput(node) || typeof (node as NodeLike).querySelectorAll === 'function';
  } catch {
    return true;
  }
};

/** Does this node hold (or is it) an input right now? An unreadable one counts as holding. Called only over the cap. */
const holdsInput = (node: unknown): boolean => {
  try {
    if (isInput(node)) {
      return true;
    }
    const query = (node as NodeLike).querySelector;
    return typeof query === 'function'
      ? query.call(node, 'input') !== null
      : inputsIn(node).length > 0;
  } catch {
    return true;
  }
};

/**
 * Bring the remembered adds back to their bounds: the nodes holding no input to MAX_REMEMBERED_ADDS (oldest out), then, only past
 * the far larger safety bound, the oldest of the input-bearing ones.
 */
const trim = (adds: Map<unknown, Added>): void => {
  if (adds.size <= MAX_REMEMBERED_ADDS) {
    return;
  }
  let empty = 0;
  for (const entry of adds.values()) {
    entry.holds ??= holdsInput(entry.node);
    if (!entry.holds) {
      empty += 1;
    }
  }
  for (const [node, entry] of [...adds]) {
    if (empty <= MAX_REMEMBERED_ADDS) {
      break;
    }
    if (!entry.holds) {
      adds.delete(node);
      empty -= 1;
    }
  }
  for (const node of [...adds.keys()]) {
    if (adds.size - empty <= MAX_REMEMBERED_INPUT_ADDS) {
      return;
    }
    if (adds.get(node)?.holds) {
      adds.delete(node);
    }
  }
};

const expire = <K>(map: Map<K, number>, now: number): void => {
  for (const [key, at] of map) {
    if (now - at > SWAP_WINDOW_MS) {
      map.delete(key);
    }
  }
};

/**
 * Latch the inputs that replace a secret field. A swap is a removal plus an addition: in ONE mutation batch, or in two batches
 * a moment apart (an animated swap inserts the new field first and removes the old one after the exit animation, or the reverse),
 * so the last second of removals and additions is remembered (a rolling window: each entry expires on its own). Returns every
 * input that replaces a secret one, newly latched or not, for a consumer that also stamps them: the latch is shared, so another
 * observer may have latched it first, and the stamp is what replay masks by. Never throws: a node it cannot read counts as
 * a secret that was removed, or as an input that may match.
 *
 * Fail closed: EVERY input under a node added to the parent the secret left is latched, however many there are. A swap of a whole
 * form component holds several, and over-masking one beside the swapped field costs a blanked area where a miss shows a password.
 */
export function latchSensitiveReplacements(records: readonly ReplacementRecord[]): unknown[] {
  const now = clockNow();
  if (memory === undefined) {
    memory = { lostParents: new Map(), lostKeys: new Map(), adds: new Map(), returned: new Map() };
  }
  const mem = memory;
  expire(mem.lostParents, now);
  expire(mem.lostKeys, now);
  expire(mem.returned, now);
  for (const [node, entry] of mem.adds) {
    if (now - entry.at > SWAP_WINDOW_MS) {
      mem.adds.delete(node);
    }
  }
  const childLists = ArrayFrom(records).filter((record) => record.type === 'childList');
  // 1. what the batch removed: a secret field (or a wrapper holding one) that was shown
  const lose = (parent: unknown): void => {
    mem.lostParents.set(parent, now);
  };
  for (const record of childLists) {
    for (const removed of ArrayFrom(record.removedNodes ?? [])) {
      try {
        for (const field of inputsIn(removed)) {
          // a `hidden` field is never shown: nothing of it is to be re-created on screen
          if (
            String((field as NodeLike).type).toLowerCase() !== 'hidden' &&
            isSensitiveInput(field)
          ) {
            lose(record.target);
            for (const key of keysOf(field)) {
              mem.lostKeys.set(key, now);
            }
          }
        }
      } catch {
        lose(record.target); // unreadable: assume the worst
      }
    }
    for (const added of ArrayFrom(record.addedNodes ?? [])) {
      if (mayHoldInput(added)) {
        // re-set (and moved to the newest end, its time renewed) when the same node arrives again
        mem.adds.delete(added);
        mem.adds.set(added, { parent: record.target, node: added, at: now });
      }
    }
  }
  const replacements = new Set<unknown>();
  if (mem.lostParents.size > 0) {
    // 2. what was added (this batch, or one a moment ago) where a secret left, or under the same id / name / autocomplete
    const take = (input: unknown): void => {
      replacements.add(input);
      mem.returned.set(input, now);
      try {
        if (!isSensitiveInput(input)) {
          latchSensitiveInput(input);
        }
      } catch {
        latchSensitiveInput(input); // unreadable: latch it regardless
      }
    };
    for (const entry of mem.adds.values()) {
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
  }
  trim(mem.adds);
  for (const node of mem.returned.keys()) {
    replacements.add(node);
  }
  return [...replacements];
}
