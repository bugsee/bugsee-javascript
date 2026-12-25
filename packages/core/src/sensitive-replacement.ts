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
 * input-bearing nodes must not push it out: the bound is generous (a virtualized list adds a few thousand in a second) yet keeps the
 * work of a loss (every remembered add is read once) small. An evicted holder is not forgotten silently: its parent is remembered
 * (MAX_EVICTED_PARENTS of them, then a single "anything may have been evicted" mark), and a secret that leaves under it latches
 * everything it holds. The already-returned replacements have no count bound, only the window.
 */
const MAX_REMEMBERED_INPUT_ADDS = 8192;
const MAX_EVICTED_PARENTS = 256;
/**
 * While a key is lost, every call reads the remembered adds again (an `id` / `name` set after the node was inserted) as long as
 * there are at most RESCAN_FREE of them; past that, at most every size / RESCAN_PER_MS milliseconds (200 at the most), with a timer
 * for the pass a call skipped, so the cost of a crowd (a virtualized list) stays a small share of the frame.
 */
const RESCAN_FREE = 256;
const RESCAN_PER_MS = 16;
const RESCAN_MAX_MS = 200;
/** How far up the parent chain of a node is followed looking for a parent a secret left (a guard against a cycle in a fake DOM). */
const MAX_DEPTH = 512;

interface Added {
  parent: unknown;
  node: unknown;
  at: number;
  /** Does the node hold an input? Decided when the cap first needs it; an entry about to be evicted as empty is asked again. */
  holds?: boolean;
  /** Matched by its place (added where a secret left): its inputs are taken, nothing more to do for it. */
  done?: boolean;
}
interface Memory {
  lostParents: Map<unknown, number>;
  lostKeys: Map<string, number>;
  /**
   * By node, in order of first sight, renewed when seen again (so the oldest are first and expiry stops at the first live one). The
   * same batch reaches this once per observer (browser, replay, webview) and a consumer may be drained mid-batch (a focus, an rrweb
   * emit), so the records are NOT always the same for every consumer: nothing here relies on that, the returned set carries what an
   * earlier call took.
   */
  adds: Map<unknown, Added>;
  /** The replacements taken so far in the window, in order of first take (oldest first): what EVERY call returns. */
  returned: Map<unknown, number>;
  /** `returned`'s keys as a list, rebuilt only when it changed. */
  list?: unknown[];
  /** Parents of the holders the cap evicted (oldest first), and the time of the first eviction past MAX_EVICTED_PARENTS. */
  evicted: Map<unknown, number>;
  evictedOverflow?: number;
  /** Adds not yet classified as holding an input or not. */
  unclassified: Added[];
  emptyCount: number;
  holderCount: number;
  lastScan: number;
  sweep?: unknown;
  rescan?: unknown;
}
let memory: Memory | undefined;

/** Forget what a previous batch left behind (a test seam; the window expires it by itself in a page). */
export function forgetRecentReplacements(): void {
  memory = undefined;
}

/** How many adds, returned inputs, losses and evictions are held right now (a test seam: the quiet-period sweep is observed through it). */
export function rememberedReplacementCount(): number {
  return memory === undefined
    ? 0
    : memory.adds.size +
        memory.returned.size +
        memory.lostParents.size +
        memory.lostKeys.size +
        memory.evicted.size +
        (memory.evictedOverflow === undefined ? 0 : 1);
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

/** The parent of a node as far as can be known: the live DOM first, the remembered add after (a detached wrapper). Never throws. */
const parentOf = (mem: Memory, node: unknown): unknown => {
  try {
    const live = (node as { parentNode?: unknown } | null)?.parentNode;
    return live ?? (node as { host?: unknown } | null)?.host ?? mem.adds.get(node)?.parent; // a shadow root's parent is its host
  } catch {
    return undefined;
  }
};

/** Is `start` or an ancestor of it a node `hit` accepts? (`parentOf` never throws; the depth guard ends a cycle in a fake DOM.) */
const chainReaches = (mem: Memory, start: unknown, hit: (node: unknown) => boolean): boolean => {
  let at = start;
  for (let depth = 0; at !== undefined && at !== null && depth < MAX_DEPTH; depth += 1) {
    if (hit(at)) {
      return true;
    }
    at = parentOf(mem, at);
  }
  return false;
};

/**
 * Bring the remembered adds back to their bounds: the nodes holding no input to MAX_REMEMBERED_ADDS, the others to
 * MAX_REMEMBERED_INPUT_ADDS, oldest out. Classifies only what is new; an "empty" entry is asked again just before it is evicted
 * (an input appended to it since must keep it), so a stale answer cannot drop the new field of a swap. An evicted holder leaves its
 * parent behind (see MAX_EVICTED_PARENTS).
 */
const trim = (mem: Memory, now: number): void => {
  for (const entry of mem.unclassified) {
    entry.holds = holdsInput(entry.node);
    if (entry.holds) {
      mem.holderCount += 1;
    } else {
      mem.emptyCount += 1;
    }
  }
  mem.unclassified = [];
  const within = (): boolean =>
    mem.emptyCount <= MAX_REMEMBERED_ADDS && mem.holderCount <= MAX_REMEMBERED_INPUT_ADDS;
  if (within()) {
    return;
  }
  for (const [node, entry] of mem.adds) {
    if (within()) {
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
      if (mem.evictedOverflow === undefined) {
        mem.evicted.set(entry.parent, now);
        if (mem.evicted.size > MAX_EVICTED_PARENTS) {
          mem.evicted.clear();
          mem.evictedOverflow = now;
        }
      } else {
        mem.evictedOverflow = now;
      }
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

/** Expire what is older than the window. `adds`, `returned` and `evicted` are in order of time, so they stop at the first live entry. */
const expireAll = (mem: Memory, now: number): void => {
  expireMap(mem.lostParents, now);
  expireMap(mem.lostKeys, now);
  expireMap(mem.evicted, now);
  if (mem.evictedOverflow !== undefined && now - mem.evictedOverflow > SWAP_WINDOW_MS) {
    mem.evictedOverflow = undefined;
  }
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
    mem.list = undefined;
  }
};

/** The time of the oldest remembered entry, if any (`adds` and `returned` are in order; the other maps are small). */
const oldestEntry = (mem: Memory): number | undefined => {
  let oldest: number | undefined;
  const consider = (at: number | undefined): void => {
    if (at !== undefined && (oldest === undefined || at < oldest)) {
      oldest = at;
    }
  };
  consider(mem.adds.values().next().value?.at);
  consider(mem.returned.values().next().value);
  consider(mem.evictedOverflow);
  for (const at of mem.lostParents.values()) {
    consider(at);
  }
  for (const at of mem.lostKeys.values()) {
    consider(at);
  }
  for (const at of mem.evicted.values()) {
    consider(at);
  }
  return oldest;
};

/**
 * Nothing expires until the next call, and a quiet page makes none: a timer (never keeping a process alive) lets go of the
 * remembered nodes, and with them the detached subtrees they pin, once the window has passed.
 */
/** Start a timer that never keeps a process alive; `undefined` where the host has none. */
const startTimer = (run: () => void, delay: number): unknown => {
  const timers = globalThis as unknown as {
    setTimeout?: (fn: () => void, ms: number) => { unref?: () => void } | number;
  };
  if (typeof timers.setTimeout !== 'function') {
    return undefined;
  }
  const handle = timers.setTimeout(run, delay);
  if (typeof handle === 'object' && typeof handle.unref === 'function') {
    handle.unref();
  }
  return handle;
};

const scheduleSweep = (mem: Memory, delay: number = SWAP_WINDOW_MS + 50): void => {
  if (mem.sweep !== undefined) {
    return;
  }
  mem.sweep = startTimer(() => {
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
};

/** Read every remembered add again (a loss, or the rescan while a key is lost). */
const matchAll = (mem: Memory, now: number): void => {
  for (const entry of mem.adds.values()) {
    matchEntry(mem, entry, now);
  }
  mem.lastScan = now;
};

/** The pass a call skipped (see RESCAN_FREE) runs when it is due. */
const scheduleRescan = (mem: Memory, delay: number): void => {
  if (mem.rescan !== undefined) {
    return;
  }
  mem.rescan = startTimer(() => {
    mem.rescan = undefined;
    if (memory !== mem) {
      return;
    }
    const at = clockNow();
    expireAll(mem, at);
    if (mem.lostKeys.size > 0) {
      matchAll(mem, at);
    }
  }, delay);
};

/** Latch an input that replaces a secret one. */
const take = (mem: Memory, input: unknown, now: number): void => {
  if (!mem.returned.has(input)) {
    mem.returned.set(input, now);
    mem.list = undefined;
  }
  try {
    if (!isSensitiveInput(input)) {
      latchSensitiveInput(input);
    }
  } catch {
    latchSensitiveInput(input); // unreadable: latch it regardless
  }
};

/**
 * Latch what replaces a lost secret in one remembered add: every input it holds when it was added where a secret left (its parent,
 * or any ancestor: a wrapper filled in a later batch, however deep), else those that share an id / name / autocomplete token with
 * a lost one. Everything is read NOW, never cached: a wrapper is filled, an attribute is set after the insertion.
 */
const matchEntry = (mem: Memory, entry: Added, now: number): void => {
  if (entry.done === true) {
    return;
  }
  const where =
    mem.lostParents.size > 0 &&
    (mem.lostParents.has(entry.parent) ||
      chainReaches(mem, entry.parent, (node) => mem.lostParents.has(node)) ||
      chainReaches(mem, parentOf(mem, entry.node), (node) => mem.lostParents.has(node)));
  let inputs: unknown[];
  try {
    inputs = inputsIn(entry.node);
  } catch {
    if (where) {
      take(mem, entry.node, now); // unreadable, added where a secret left: latch it
      entry.done = true;
    }
    return;
  }
  if (where) {
    for (const input of inputs) {
      take(mem, input, now);
    }
    entry.done = true;
    return;
  }
  if (mem.lostKeys.size === 0) {
    return;
  }
  for (const input of inputs) {
    let same: boolean;
    try {
      same = keysOf(input).some((key) => mem.lostKeys.has(key));
    } catch {
      same = true; // it may be the same field
    }
    if (same) {
      take(mem, input, now);
    }
  }
};

/**
 * Latch the inputs that replace a secret field. A swap is a removal plus an addition: in ONE mutation batch, or in two batches
 * a moment apart (an animated swap inserts the new field first and removes the old one after the exit animation, or the reverse),
 * so the last second of removals and additions is remembered (a rolling window: each entry expires on its own). Returns every
 * input that replaced a secret one in the window, newly latched or not, for a consumer that also stamps them: the latch is shared,
 * so another observer may have latched it first, and the stamp is what replay masks by. The list is shared between calls: do not
 * change it. Never throws: a node it cannot read counts as a secret that was removed, or as an input that may match.
 *
 * Fail closed: EVERY input under a node added to the parent the secret left is latched, however many there are. A swap of a whole
 * form component holds several, and over-masking one beside the swapped field costs a blanked area where a miss shows a password.
 *
 * COST: a node is matched when it is added (against the losses still live), when a loss arrives (against every remembered add, once)
 * and, while a key is lost, every RESCAN_MS (an attribute set after insertion); a call that brings nothing new and is not due costs
 * a few map reads.
 */
export function latchSensitiveReplacements(
  records: readonly ReplacementRecord[],
): readonly unknown[] {
  const now = clockNow();
  if (memory === undefined) {
    memory = {
      lostParents: new Map(),
      lostKeys: new Map(),
      adds: new Map(),
      returned: new Map(),
      evicted: new Map(),
      unclassified: [],
      emptyCount: 0,
      holderCount: 0,
      lastScan: now,
    };
  }
  const mem = memory;
  expireAll(mem, now);
  const fresh: Added[] = [];
  const lossTargets: unknown[] = [];
  let lost = false;
  for (const record of ArrayFrom(records)) {
    if (record.type !== 'childList') {
      continue;
    }
    // 1. what the batch removed: a secret field (or a wrapper holding one) that was shown
    for (const removed of ArrayFrom(record.removedNodes ?? [])) {
      try {
        for (const field of inputsIn(removed)) {
          // a `hidden` field is never shown: nothing of it is to be re-created on screen
          if (
            String((field as NodeLike).type).toLowerCase() !== 'hidden' &&
            isSensitiveInput(field)
          ) {
            mem.lostParents.set(record.target, now);
            lossTargets.push(record.target);
            lost = true;
            for (const key of keysOf(field)) {
              mem.lostKeys.set(key, now);
            }
          }
        }
      } catch {
        mem.lostParents.set(record.target, now); // unreadable: assume the worst
        lossTargets.push(record.target);
        lost = true;
      }
    }
    // 2. what it added
    for (const node of ArrayFrom(record.addedNodes ?? [])) {
      if (!mayHoldInput(node)) {
        continue;
      }
      const known = mem.adds.get(node);
      if (known === undefined) {
        const entry: Added = { parent: record.target, node, at: now };
        mem.adds.set(node, entry);
        mem.unclassified.push(entry);
        fresh.push(entry);
      } else {
        // seen again (moved or re-inserted): the newest, under its new parent, and matched again
        mem.adds.delete(node);
        known.at = now;
        known.parent = record.target;
        known.done = false;
        mem.adds.set(node, known);
        fresh.push(known);
      }
    }
  }
  if (lost) {
    // a loss: every remembered add is read once, and what the cap evicted is asked about by place
    matchAll(mem, now);
    for (const target of lossTargets) {
      latchEvictedUnder(mem, target, now);
    }
  } else if (mem.lostParents.size > 0 || mem.lostKeys.size > 0) {
    const every =
      mem.adds.size <= RESCAN_FREE ? 0 : Math.min(RESCAN_MAX_MS, mem.adds.size / RESCAN_PER_MS);
    if (mem.lostKeys.size > 0 && now - mem.lastScan >= every) {
      matchAll(mem, now);
    } else {
      for (const entry of fresh) {
        matchEntry(mem, entry, now);
      }
      if (mem.lostKeys.size > 0) {
        scheduleRescan(mem, mem.lastScan + every - now);
      }
    }
  }
  if (fresh.length > 0) {
    trim(mem, now);
  }
  if (rememberedReplacementCount() > 0) {
    scheduleSweep(mem);
  }
  mem.list ??= [...mem.returned.keys()];
  return mem.list;
}

/** A secret left `target`: if holders were evicted from under it (or too many places to say), everything it holds is latched. */
const latchEvictedUnder = (mem: Memory, target: unknown, now: number): void => {
  if (mem.evictedOverflow === undefined && mem.evicted.size === 0) {
    return;
  }
  const under =
    mem.evictedOverflow !== undefined ||
    [...mem.evicted.keys()].some((parent) => chainReaches(mem, parent, (node) => node === target));
  if (!under) {
    return;
  }
  try {
    for (const input of inputsIn(target)) {
      take(mem, input, now);
    }
  } catch {
    take(mem, target, now);
  }
};
