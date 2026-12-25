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
 * The clock is bound ONCE, at module load (the `performance` object and its `now` method): a page that replaces `window.performance`
 * or monkey-patches `performance.now` mid-session would otherwise switch the clock's origin under live entries, and the difference
 * of two origins expires everything at once (a fail-OPEN cut of the window).
 */
const hostPerformance = (globalThis as { performance?: { now?: () => number } }).performance;
const hostNow: (() => number) | undefined =
  typeof hostPerformance?.now === 'function'
    ? hostPerformance.now.bind(hostPerformance)
    : undefined;
let clockOverride: (() => number) | undefined;
/** Test seam: drive the window clock by hand; `undefined` restores the host clock. */
export function useReplacementClock(read?: () => number): void {
  clockOverride = read;
}
const clockNow = (): number => clockOverride?.() ?? hostNow?.() ?? Date.now();

/** How long a removal / addition is remembered for the other half of a swap that lands in a LATER batch (an animated swap, #773). Rolling: each entry carries its own time. */
const SWAP_WINDOW_MS = 1000;
/** Bound on the remembered added nodes that hold NO input (a burst of empty elements): oldest out. Applied AFTER a batch is matched, so a swap inside ONE batch is never cut by it. */
const MAX_REMEMBERED_ADDS = 64;
/**
 * Bound on the remembered added nodes that DO hold an input. The new field of a swap is one of them, so a crowd of other
 * input-bearing nodes must not push it out (a leak): the bound is generous (a virtualized list adds a few thousand in a second)
 * yet keeps the per-call work over the remembered set small. The already-returned replacements have no count bound, only the window.
 */
const MAX_REMEMBERED_INPUT_ADDS = 8192;
/** How far up through remembered adds a node's parent chain is followed to find a lost parent (a wrapper filled in a later batch). */
const PARENT_HOPS = 4;

interface Added {
  parent: unknown;
  node: unknown;
  at: number;
  /** Does the node hold an input? Decided when the cap first needs it; an entry about to be evicted as empty is asked again. */
  holds?: boolean;
  /** The inputs under it and their keys: read once, the first time it is matched. `undefined` + `unreadable` when it cannot be read. */
  inputs?: unknown[];
  keys?: string[][];
  unreadable?: boolean;
  /** The `kv` (new lost keys) this was last matched by key against. */
  seenKeys?: number;
  /** Matched (by parent) and its inputs taken: the returned set holds them, so it is skipped from now on. */
  done?: boolean;
}
interface Memory {
  lostParents: Map<unknown, number>;
  lostKeys: Map<string, number>;
  /**
   * By node, in order of first sight (so the oldest are first and expiry stops at the first live one). The same batch reaches this
   * once per observer (browser, replay, webview) and a consumer may be drained mid-batch (a focus, an rrweb emit), so the records are
   * NOT always the same for every consumer: nothing here relies on that, the returned set carries what an earlier call took.
   */
  adds: Map<unknown, Added>;
  /** The replacements taken so far in the window, in order of first take (oldest first): what EVERY call returns. */
  returned: Map<unknown, number>;
  /** Bumped when a key is newly lost: an entry matched by key before it is matched again. */
  kv: number;
  /** Adds not yet classified as holding an input or not. */
  unclassified: Added[];
  emptyCount: number;
  holderCount: number;
  sweep?: unknown;
}
let memory: Memory | undefined;

/** Forget what a previous batch left behind (a test seam; the window expires it by itself in a page). */
export function forgetRecentReplacements(): void {
  memory = undefined;
}

/** How many adds, returned inputs and losses are held right now (a test seam: the quiet-period sweep is observed through it). */
export function rememberedReplacementCount(): number {
  return memory === undefined
    ? 0
    : memory.adds.size + memory.returned.size + memory.lostParents.size + memory.lostKeys.size;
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

/** Does this node hold (or is it) an input right now? An unreadable one counts as holding. */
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
 * Bring the remembered adds back to their bounds: the nodes holding no input to MAX_REMEMBERED_ADDS, the others to
 * MAX_REMEMBERED_INPUT_ADDS, oldest out. Classifies only what is new; an "empty" entry is asked again just before it is evicted
 * (an input appended to it since must keep it), so a stale answer cannot drop the new field of a swap.
 */
const trim = (mem: Memory): void => {
  for (const entry of mem.unclassified) {
    entry.holds = holdsInput(entry.node);
    if (entry.holds) {
      mem.holderCount += 1;
    } else {
      mem.emptyCount += 1;
    }
  }
  mem.unclassified = [];
  if (mem.emptyCount <= MAX_REMEMBERED_ADDS && mem.holderCount <= MAX_REMEMBERED_INPUT_ADDS) {
    return;
  }
  for (const [node, entry] of [...mem.adds]) {
    if (mem.emptyCount <= MAX_REMEMBERED_ADDS && mem.holderCount <= MAX_REMEMBERED_INPUT_ADDS) {
      return;
    }
    if (entry.holds === false && mem.emptyCount > MAX_REMEMBERED_ADDS) {
      if (holdsInput(entry.node)) {
        entry.holds = true; // an input arrived after it was classified: it is a holder now
        mem.emptyCount -= 1;
        mem.holderCount += 1;
      } else {
        mem.adds.delete(node);
        mem.emptyCount -= 1;
      }
    } else if (entry.holds === true && mem.holderCount > MAX_REMEMBERED_INPUT_ADDS) {
      mem.adds.delete(node);
      mem.holderCount -= 1;
    }
  }
};

/** Drop `entry` from the books (it expired). */
const forget = (mem: Memory, node: unknown, entry: Added): void => {
  mem.adds.delete(node);
  if (entry.holds === true) {
    mem.holderCount -= 1;
  } else if (entry.holds === false) {
    mem.emptyCount -= 1;
  }
};

const expireMap = <K>(map: Map<K, number>, now: number): void => {
  for (const [key, at] of map) {
    if (now - at > SWAP_WINDOW_MS) {
      map.delete(key);
    }
  }
};

/** Expire what is older than the window. `adds` and `returned` are in order of time, so they stop at the first live entry. */
const expireAll = (mem: Memory, now: number): void => {
  expireMap(mem.lostParents, now);
  expireMap(mem.lostKeys, now);
  for (const [node, entry] of mem.adds) {
    if (now - entry.at <= SWAP_WINDOW_MS) {
      break;
    }
    forget(mem, node, entry);
  }
  for (const [node, at] of mem.returned) {
    if (now - at <= SWAP_WINDOW_MS) {
      break;
    }
    mem.returned.delete(node);
  }
};

/** The time of the oldest remembered entry, if any (`adds` and `returned` are in order; the loss maps are small). */
const oldestEntry = (mem: Memory): number | undefined => {
  let oldest: number | undefined;
  const consider = (at: number | undefined): void => {
    if (at !== undefined && (oldest === undefined || at < oldest)) {
      oldest = at;
    }
  };
  consider(mem.adds.values().next().value?.at);
  consider(mem.returned.values().next().value);
  for (const at of mem.lostParents.values()) {
    consider(at);
  }
  for (const at of mem.lostKeys.values()) {
    consider(at);
  }
  return oldest;
};

/**
 * Nothing expires until the next call, and a quiet page makes none: a timer (never keeping a process alive) lets go of the
 * remembered nodes, and with them the detached subtrees they pin, once the window has passed.
 */
const scheduleSweep = (mem: Memory, delay: number = SWAP_WINDOW_MS + 50): void => {
  const timers = globalThis as unknown as {
    setTimeout?: (fn: () => void, ms: number) => { unref?: () => void } | number;
  };
  if (mem.sweep !== undefined || typeof timers.setTimeout !== 'function') {
    return;
  }
  const handle = timers.setTimeout(() => {
    mem.sweep = undefined;
    if (memory !== mem) {
      return;
    }
    const at = clockNow();
    expireAll(mem, at);
    const oldest = oldestEntry(mem);
    if (oldest !== undefined) {
      scheduleSweep(mem, oldest + SWAP_WINDOW_MS + 50 - at); // when the oldest survivor expires, not a whole window on
    }
  }, delay);
  mem.sweep = handle;
  if (typeof handle === 'object' && typeof handle.unref === 'function') {
    handle.unref();
  }
};

/**
 * Latch the inputs that replace a secret field. A swap is a removal plus an addition: in ONE mutation batch, or in two batches
 * a moment apart (an animated swap inserts the new field first and removes the old one after the exit animation, or the reverse),
 * so the last second of removals and additions is remembered (a rolling window: each entry expires on its own). Returns every
 * input that replaced a secret one in the window, newly latched or not, for a consumer that also stamps them: the latch is shared,
 * so another observer may have latched it first, and the stamp is what replay masks by. Never throws: a node it cannot read counts
 * as a secret that was removed, or as an input that may match.
 *
 * Fail closed: EVERY input under a node added to the parent the secret left is latched, however many there are. A swap of a whole
 * form component holds several, and over-masking one beside the swapped field costs a blanked area where a miss shows a password.
 *
 * COST: each remembered add is read (its inputs and their keys) once and matched against the losses cheaply on every call after
 * (a parent lookup, and a key lookup only when a key was lost since); once its replacements are taken it is skipped.
 */
export function latchSensitiveReplacements(records: readonly ReplacementRecord[]): unknown[] {
  const now = clockNow();
  if (memory === undefined) {
    memory = {
      lostParents: new Map(),
      lostKeys: new Map(),
      adds: new Map(),
      returned: new Map(),
      kv: 0,
      unclassified: [],
      emptyCount: 0,
      holderCount: 0,
    };
  }
  const mem = memory;
  expireAll(mem, now);
  let added = false;
  // 1. what the batch removed: a secret field (or a wrapper holding one) that was shown
  for (const record of ArrayFrom(records)) {
    if (record.type !== 'childList') {
      continue;
    }
    for (const removed of ArrayFrom(record.removedNodes ?? [])) {
      try {
        for (const field of inputsIn(removed)) {
          // a `hidden` field is never shown: nothing of it is to be re-created on screen
          if (
            String((field as NodeLike).type).toLowerCase() !== 'hidden' &&
            isSensitiveInput(field)
          ) {
            mem.lostParents.set(record.target, now);
            for (const key of keysOf(field)) {
              if (!mem.lostKeys.has(key)) {
                mem.kv += 1;
              }
              mem.lostKeys.set(key, now);
            }
          }
        }
      } catch {
        mem.lostParents.set(record.target, now); // unreadable: assume the worst
      }
    }
    for (const node of ArrayFrom(record.addedNodes ?? [])) {
      if (!mayHoldInput(node)) {
        continue;
      }
      const known = mem.adds.get(node);
      if (known === undefined) {
        const entry: Added = { parent: record.target, node, at: now };
        mem.adds.set(node, entry);
        mem.unclassified.push(entry);
        added = true;
      } else {
        // seen again (moved or re-inserted): the newest, under its new parent, and matched again
        mem.adds.delete(node);
        known.at = now;
        if (known.parent !== record.target) {
          known.parent = record.target;
          known.done = false;
        }
        mem.adds.set(node, known);
      }
    }
  }
  if (mem.lostParents.size > 0 || mem.lostKeys.size > 0) {
    matchAdds(mem, now);
  }
  if (added) {
    trim(mem);
  }
  if (mem.adds.size + mem.returned.size + mem.lostParents.size + mem.lostKeys.size > 0) {
    scheduleSweep(mem);
  }
  return [...mem.returned.keys()];
}

/** Is `entry` added where a secret left: its parent, or a remembered add's parent up the chain (a wrapper filled in a later batch)? */
const underLostParent = (mem: Memory, entry: Added): boolean => {
  let parent = entry.parent;
  for (let hop = 0; hop <= PARENT_HOPS; hop += 1) {
    if (mem.lostParents.has(parent)) {
      return true;
    }
    const up = mem.adds.get(parent);
    if (up === undefined) {
      return false;
    }
    parent = up.parent;
  }
  return false;
};

/** Latch what replaces a lost secret: what was added where one left, or that shares its id / name / autocomplete. */
const matchAdds = (mem: Memory, now: number): void => {
  const take = (input: unknown): void => {
    if (!mem.returned.has(input)) {
      mem.returned.set(input, now);
    }
    try {
      if (!isSensitiveInput(input)) {
        latchSensitiveInput(input);
      }
    } catch {
      latchSensitiveInput(input); // unreadable: latch it regardless
    }
  };
  for (const entry of mem.adds.values()) {
    if (entry.done === true) {
      continue;
    }
    const inLostParent = underLostParent(mem, entry);
    if (!inLostParent && mem.lostKeys.size === 0) {
      continue;
    }
    if (entry.inputs === undefined && entry.unreadable !== true) {
      try {
        entry.inputs = inputsIn(entry.node);
        entry.keys = entry.inputs.map((input) => {
          try {
            return keysOf(input);
          } catch {
            return ['\u0000unreadable']; // it may be the same field: matches below
          }
        });
      } catch {
        entry.unreadable = true;
      }
    }
    if (entry.unreadable === true || entry.inputs === undefined) {
      if (inLostParent) {
        take(entry.node); // unreadable, added where a secret left: latch it
        entry.done = true;
      }
      continue;
    }
    const keys = entry.keys ?? [];
    if (inLostParent) {
      for (const input of entry.inputs) {
        take(input);
      }
      entry.done = true;
    } else if (entry.seenKeys !== mem.kv) {
      entry.seenKeys = mem.kv;
      entry.inputs.forEach((input, index) => {
        const mine = keys[index] ?? [];
        if (mine.includes('\u0000unreadable') || mine.some((key) => mem.lostKeys.has(key))) {
          take(input);
        }
      });
    }
  }
};
