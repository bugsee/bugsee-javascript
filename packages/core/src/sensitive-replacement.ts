import {
  ArrayFrom,
  MathMax,
  MathMin,
  ObjectGetOwnPropertyDescriptor,
  startQuietTimer,
} from '@bugsee/util';
import {
  isLatchLeased,
  isSensitiveInput,
  latchSensitiveInput,
  latchSensitiveInputWhile,
} from './sensitive-input';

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

/**
 * The platform's own `Element.prototype.querySelectorAll`, bound at load: a page that patches the prototype later, or redefines the
 * method on a wrapper, cannot decoy what is read through it. Undefined where the host has none (not a DOM, or reading `Element`
 * fails): the node's own method is read then.
 */
const nativeQuery: ((selector: string) => ArrayLike<unknown>) | undefined = (() => {
  try {
    return (
      globalThis as unknown as {
        Element?: { prototype?: { querySelectorAll?: (selector: string) => ArrayLike<unknown> } };
      }
    ).Element?.prototype?.querySelectorAll;
  } catch {
    return undefined;
  }
})();

/** The platform's `Node.prototype.nodeType` getter, bound at load (a page can shadow the property on a node it hands us). */
const nativeNodeType: ((this: unknown) => unknown) | undefined = (() => {
  try {
    const proto = (globalThis as unknown as { Node?: { prototype?: object } }).Node?.prototype;
    return proto === undefined
      ? undefined
      : (ObjectGetOwnPropertyDescriptor(proto, 'nodeType')?.get as (() => unknown) | undefined);
  } catch {
    return undefined;
  }
})();

/** Is it an element (`nodeType` 1)? A text node has no query: asking the platform one throws, caught, for every removed text node of a page. */
const isElementNode = (node: object): boolean => {
  try {
    return (
      (nativeNodeType === undefined
        ? (node as { nodeType?: unknown }).nodeType
        : nativeNodeType.call(node)) === 1
    );
  } catch {
    return (node as { nodeType?: unknown }).nodeType === 1;
  }
};

/** The platform's `Element.prototype.shadowRoot` getter, bound at load (a page can shadow the property on an element). */
const nativeShadowRoot: ((this: unknown) => unknown) | undefined = (() => {
  try {
    const proto = (globalThis as unknown as { Element?: { prototype?: object } }).Element
      ?.prototype;
    return proto === undefined
      ? undefined
      : (ObjectGetOwnPropertyDescriptor(proto, 'shadowRoot')?.get as (() => unknown) | undefined);
  } catch {
    return undefined;
  }
})();

/** The OPEN shadow root an element hosts (a closed one answers `null`: it cannot be read from outside), or undefined. Never throws. */
const openShadowRootOf = (el: unknown): unknown => {
  try {
    if (nativeShadowRoot !== undefined) {
      return nativeShadowRoot.call(el) ?? undefined; // the platform's answer is the truth: a closed root is `null`
    }
  } catch {
    // not an Element (the getter rejects it): the property, below
  }
  try {
    return (el as { shadowRoot?: unknown }).shadowRoot ?? undefined;
  } catch {
    return undefined;
  }
};

/**
 * The inputs of a node's LIGHT tree: the node itself if it is one, and what it holds. Read the platform's way first (a wrapper
 * whose own `querySelectorAll` was redefined, to return nothing or to throw, cannot hide them), then through the node's own method
 * (a node that is not an Element, a shadow root, a fake). Throws if neither can read it.
 */
const lightInputsIn = (node: unknown): unknown[] => {
  if (typeof node !== 'object' || node === null) {
    return [];
  }
  const found = isInput(node) ? [node] : [];
  if (nativeQuery !== undefined && isElementNode(node)) {
    try {
      return [...found, ...ArrayFrom(nativeQuery.call(node, 'input'))];
    } catch {
      // not an Element (a text node, a fragment) or revoked: the node's own method, below
    }
  }
  const query = (node as NodeLike).querySelectorAll;
  return typeof query === 'function' ? [...found, ...ArrayFrom(query.call(node, 'input'))] : found;
};

/** Most elements INSPECTED for open shadow roots in one `inputsIn` (the `*` query still lists the subtree once): a removed page root costs this many reads and no more. */
const MAX_SHADOW_SCAN = 4096;
/** Most shadow levels followed (a root inside a root inside a root ...). */
const MAX_SHADOW_DEPTH = 8;
/** Most elements read for shadow roots in one `latchSensitiveReplacements` call, over every node it reads (the per-walk bound alone would reset for each remembered add). */
const MAX_SHADOW_BATCH = 16384;
/**
 * The same for the MATCHING of the remembered adds, which is a budget of its own: it is reset once the removals are read. Matching
 * re-reads every remembered add of the last second while a lost key is live, oldest first, and a shared budget would let a page that
 * keeps adding rows (a live table) starve the one add that matters, the toggle's replacement, which comes last.
 */
const MAX_SHADOW_MATCH = 65536;
let shadowBatchLeft = MAX_SHADOW_BATCH;

/**
 * The inputs inside the OPEN shadow roots of a node and of what it holds, however nested (bounded: MAX_SHADOW_SCAN elements,
 * MAX_SHADOW_DEPTH levels). A custom element swapped for another is a swap of two hosts, and the field lives in a shadow root that
 * no light query enters (#803 item 4). A closed root, an unreadable one, and what lies past the bounds are not seen: a known limit.
 */
const walkOpenShadowRoots = (node: unknown, onRoot: (root: unknown) => void): void => {
  const start = MathMin(MAX_SHADOW_SCAN, shadowBatchLeft);
  let budget = start;
  const look = (el: unknown, depth: number): void => {
    const root = openShadowRootOf(el);
    if (root === undefined || depth >= MAX_SHADOW_DEPTH) {
      return;
    }
    onRoot(root);
    scan(root, depth + 1);
  };
  const scan = (scope: unknown, depth: number): void => {
    if (budget <= 0) {
      return; // spent: do not even list the subtree
    }
    let list: ArrayLike<unknown>;
    try {
      // the platform's read first, as `lightInputsIn` does: a scope whose own method was redefined cannot hide the hosts below it
      const query = (scope as NodeLike).querySelectorAll;
      list =
        nativeQuery !== undefined && isElementNode(scope as object)
          ? nativeQuery.call(scope, '*')
          : typeof query === 'function'
            ? query.call(scope, '*')
            : [];
    } catch {
      return;
    }
    for (let i = 0; i < list.length && budget > 0; i += 1) {
      budget -= 1;
      look(list[i], depth);
    }
  };
  if (typeof node === 'object' && node !== null) {
    if (isElementNode(node)) {
      budget -= 1;
      look(node, 0); // (the host itself may be the node)
    }
    scan(node, 0);
  }
  shadowBatchLeft -= start - budget;
};

const shadowInputsIn = (node: unknown): unknown[] => {
  const out: unknown[] = [];
  walkOpenShadowRoots(node, (root) => {
    try {
      for (const input of lightInputsIn(root)) {
        out.push(input);
      }
    } catch {
      // an unreadable root: its inputs are not seen
    }
  });
  return out;
};

/**
 * The open shadow roots of a node and of what it holds (bounded like the input walk), for an observer that has to watch them: a
 * mutation inside a shadow root is never reported to an observer of the document (#803 item 4). Never throws.
 */
export function openShadowRootsIn(node: unknown): unknown[] {
  const roots: unknown[] = [];
  shadowBatchLeft = MAX_SHADOW_BATCH;
  walkOpenShadowRoots(node, (root) => roots.push(root));
  return roots;
}

/** The inputs a node is or holds, in its light tree and in the open shadow roots below it. Throws if the light tree cannot be read. */
const inputsIn = (node: unknown): unknown[] => {
  const light = lightInputsIn(node);
  return typeof node === 'object' && node !== null ? [...light, ...shadowInputsIn(node)] : light;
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

/**
 * How long a latch handed over by POSITION alone (no shared id / name / autocomplete token, no shared value) holds (#803): the input
 * that took a login form's place is as likely the app's own field as the revealed password, and masking it for good blanks the app.
 * Within the window it is masked like the secret; after it, released unless it turned out to be one (a secret `type`, which
 * latches for good) or its keys match a loss that is still live. A repeated toggle is a new swap, so a new window.
 */
export const LATCH_LEASE_MS = 2000;
/** Bound on the lost fields remembered for the value comparison (oldest out). */
const MAX_LOST_FIELDS = 64;

/** How long a removal / addition is remembered for the other half of a swap that lands in a LATER batch (an animated swap, #773). Rolling: each entry carries its own time. */
const SWAP_WINDOW_MS = 1000;
/** Bound on the remembered added nodes that hold NO input (a burst of empty elements): oldest out. Applied AFTER a batch is matched, so a swap inside ONE batch is never cut by it. */
const MAX_REMEMBERED_ADDS = 64;
/** Bound on the evicted adds kept for the window (see Memory.evicted); the oldest leave a coarse trace (Memory.evictedUnder). */
const MAX_EVICTED_ADDS = 1024;
/**
 * Bound on the remembered added nodes that DO hold an input, oldest out (after the empties). The new field of a swap is one of
 * them, so a crowd of other input-bearing nodes must not push it out: the bound is generous (a virtualized list adds a hundred or
 * so in a second) yet keeps the work of a call, which reads every remembered add while a loss is live, small. The
 * already-returned replacements have no count bound, only the window.
 */
const MAX_REMEMBERED_INPUT_ADDS = 256;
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
  /** Matched by its place under a LEASE (not a toggle's verdict), and where: a later call that says the loss was a lone field judges it again. */
  leased?: boolean;
  lostAt?: unknown;
}
/** What a call's removals took from one parent: were they ALL field rows (see isFieldRow), and how many secret fields were there? */
interface Loss {
  lone: boolean;
  controls: number;
}
interface Memory {
  lostParents: Map<unknown, number>;
  /**
   * The adds the caps evicted, kept for the window (oldest evicted first) so that an input filled into an evicted wrapper is still
   * tied to where the wrapper was added: the ancestor walk reads them like `adds`, matched or not (the loss may come after, an
   * animated swap). Bounded by MAX_EVICTED_ADDS (#803 item 11).
   */
  evicted: Map<unknown, Added>;
  /**
   * The overflow of `evicted`, so that nothing is ever forgotten silently: the parents (the lost one for an add matched by its
   * place, else the add's own) under which an add was pushed out, for the window. An add whose live ancestors reach such a parent
   * that is LOST counts as added where the secret left: it over-matches rather than lets a revealed secret go (fail closed). The
   * match is judged like any other (a lone loss under that parent latches for good), so on a page that churns more than 1088 adds
   * in a second under a container that then loses a lone field, an unrelated new field under it can be latched for good: rare,
   * fail closed, and why the trace map is bounded and short-lived.
   */
  evictedUnder: Map<unknown, number>;
  /** The oldest `at` held by `evicted` and `evictedUnder` (so `expireAll` does not scan them while nothing in them is due). */
  evictedOldest?: number;
  /** Per lost parent: was EVERYTHING its latest removing call took from it a lone secret field (see isLoneField)? A later call that removes from it decides afresh: the history of the window does not downgrade a toggle. */
  loneLoss: Map<unknown, Loss>;
  lostKeys: Map<string, number>;
  /**
   * The lost keys / fields that were removed while masked only by a LEASE (a page rewrite handed them the latch by position): they are
   * not known to be secrets, so they cannot latch a replacement FOR GOOD (a lease only), or every rewrite of a page would renew the latch
   * of its own plain text field for ever (#884). A strong loss of the same key / field takes the mark off.
   */
  weak: Set<unknown>;
  /** The removed secret fields themselves, to compare a replacement's value with (held until it expires; a lease holds only the secret values as plain strings, read when the swap is matched). */
  lostFields: Map<unknown, number>;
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
    : memory.adds.size +
        memory.returned.size +
        memory.lostParents.size +
        memory.evicted.size +
        memory.evictedUnder.size +
        memory.lostKeys.size +
        memory.lostFields.size +
        memory.weak.size;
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
    // (the LIGHT tree, and the node's OWN shadow root: a probe of every open root below it would make each add cost its whole
    // subtree. A host with a root counts as holding, so a burst of empties cannot push out a custom element filled at creation;
    // a root deeper down classifies as empty, but still anchors a later fill through `evicted`)
    if (openShadowRootOf(node) !== undefined) {
      return true;
    }
    const query = (node as NodeLike).querySelector;
    return typeof query === 'function'
      ? query.call(node, 'input') !== null
      : lightInputsIn(node).length > 0;
  } catch {
    return true;
  }
};

/**
 * The most elements (outside an svg) a field row may hold: the input, its eye button, a label, a hint, a "show" checkbox (a
 * design-system field runs to a dozen or two). An icon's own parts do not count. A page or a form is more than that; the walk
 * that checks it stops one past the bound, so a removed page root costs this much and no more.
 */
const MAX_FIELD_ELEMENTS = 32;

/** A control a person cannot see, by the cheap attributes: `hidden`, `aria-hidden`, an inline `display:none` (Chrome's username hint). */
const NOT_VISIBLE =
  ':not([hidden]):not([aria-hidden=true i]):not([style*="display:none" i]):not([style*="display: none" i])';
/** The controls a person types into: not a "show" checkbox, a hidden field a form library adds, a radio or a button, or a control kept out of sight. */
const TEXT_CONTROLS = `input:not([type=hidden i]):not([type=checkbox i]):not([type=radio i]):not([type=button i]):not([type=submit i]):not([type=reset i]):not([type=image i]):not([type=file i]):not([type=range i]):not([type=color i])${NOT_VISIBLE},select${NOT_VISIBLE},textarea${NOT_VISIBLE}`;
/** A form, or an explicit submit control: what a login or a page is made of and a show-password toggle never replaces. */
const FORM_OR_SUBMIT = 'form,input[type=submit i],button[type=submit i]';

/** At most MAX_FIELD_ELEMENTS elements outside svg? A bounded walk down `children`; an svg is counted, never entered. */
const withinFieldSize = (node: unknown): boolean => {
  const stack: unknown[] = [node];
  let count = 0;
  while (stack.length > 0) {
    const kids = (stack.pop() as { children?: ArrayLike<unknown> } | null)?.children;
    if (kids === undefined) {
      continue;
    }
    for (let i = 0; i < kids.length; i += 1) {
      count += 1;
      if (count > MAX_FIELD_ELEMENTS) {
        return false;
      }
      const kid = kids[i];
      if ((kid as NodeLike | null)?.localName !== 'svg') {
        stack.push(kid);
      }
    }
  }
  return true;
};

/** How many text controls a node is or holds. */
const textControlCount = (node: unknown): number => {
  if (isInput(node)) {
    return 1;
  }
  try {
    const query = (node as NodeLike).querySelectorAll;
    return typeof query === 'function' ? query.call(node, TEXT_CONTROLS).length : 0;
  } catch {
    return 0; // unreadable: no controls counted (a field row, fail closed)
  }
};

/**
 * Is this node a FIELD ROW: the input itself, or a small wrapper (the field, its eye button and icon, a label, a "show" checkbox)
 * that is neither a form nor holds a submit control? The shape of what a show-password toggle replaces, as against a login form
 * or a page. Unreadable: a field row (fail closed: a latch for good). Read only for a removed secret and for what arrives where it left.
 *
 * ACCEPTED LIMITS (#803 item 3, probe IDs of the review; every one is over-masking, which fails closed, or a rare key-less edge):
 * - Over-masking stays for a FORMLESS card: a login step with no `<form>` and no explicit submit control is a field row, so what replaces
 *   it is latched for good (B1/B2/B3 incremental fill-in, B4 lock screen, B5 PIN boxes, B6 OTP). Only a `<form>` or an explicit
 *   `type=submit` login (and a page over MAX_FIELD_ELEMENTS elements, B7) is released after LATCH_LEASE_MS.
 * - A swap with NO shared id / name / autocomplete token and NO carried value (an empty field the user types into later) leaks after
 *   the lease when it is not read as a field row: A1 (an eye button with an explicit `type=submit`), A7 (a field row over
 *   MAX_FIELD_ELEMENTS elements), A10 (a password-only form re-rendered whole), A11 (a username hidden by a CSS class or an ancestor, not
 *   by `hidden` / `aria-hidden` / an inline `display:none`). ANY shared key or carried value latches for good regardless.
 */
const isFieldRow = (node: unknown): boolean => {
  try {
    if (isInput(node)) {
      return true;
    }
    const query = (node as NodeLike).querySelector;
    // the bounded walk first: a removed page root is refused after MAX_FIELD_ELEMENTS elements, before any selector runs over it
    return (
      (node as NodeLike).localName !== 'form' &&
      withinFieldSize(node) &&
      !(typeof query === 'function' && query.call(node, FORM_OR_SUBMIT) !== null)
    );
  } catch {
    return true;
  }
};

/** The live parent of a node: its `parentNode`, or the host of a shadow root. Never throws. */
const liveParentOf = (node: unknown): unknown => {
  try {
    const n = node as { parentNode?: unknown; nodeType?: unknown; host?: unknown };
    return n.parentNode ?? (n.nodeType === 11 ? n.host : undefined);
  } catch {
    return undefined;
  }
};

/** `addedWhereLost` found no lost parent (a lost parent may itself be `undefined`: a record with no target). */
const NO_LOSS: unique symbol = Symbol('no-loss');

/**
 * Where did the secret leave that `entry` was added to (the lost parent), if any? Its recorded parent is a lost parent; or it sits (however deep) inside a REMEMBERED add
 * whose recorded parent is one (a wrapper filled in a later batch). The climb goes up the live chain from nodes that are not
 * remembered adds and up the recorded parents from those that are, and a lost parent counts only as the entry's own parent or an
 * add's: a modal removed from `body` does not make everything in the document a replacement.
 */
const addedWhereLost = (mem: Memory, entry: Added): unknown => {
  if (mem.lostParents.has(entry.parent)) {
    return entry.parent;
  }
  let at = entry.parent;
  for (let depth = 0; at !== undefined && at !== null && depth < MAX_DEPTH; depth += 1) {
    const add = mem.adds.get(at) ?? mem.evicted.get(at);
    if (add !== undefined && mem.lostParents.has(add.parent)) {
      return add.parent;
    }
    at = add === undefined ? liveParentOf(at) : add.parent;
    if (mem.evictedUnder.has(at) && mem.lostParents.has(at)) {
      return at; // the evicted adds overflowed under it: this add may be the fill of one of them
    }
  }
  return NO_LOSS;
};

/** An add the cap pushed out: keep it for the window; past MAX_EVICTED_ADDS the oldest leaves a coarse trace under its parent. */
const keepEvicted = (mem: Memory, node: unknown, entry: Added): void => {
  mem.evicted.set(node, entry);
  mem.evictedOldest = MathMin(entry.at, mem.evictedOldest ?? entry.at);
  if (mem.evicted.size <= MAX_EVICTED_ADDS) {
    return;
  }
  const [oldNode, old] = mem.evicted.entries().next().value as [unknown, Added];
  mem.evicted.delete(oldNode);
  const under = old.done === true ? old.lostAt : old.parent;
  if (under !== undefined && under !== null) {
    // the newest time wins: the evicted adds are not in time order (empties go before holders), and an older one must not cut a trace short
    mem.evictedUnder.set(under, MathMax(old.at, mem.evictedUnder.get(under) ?? old.at));
    mem.evictedOldest = MathMin(old.at, mem.evictedOldest ?? old.at);
    if (mem.evictedUnder.size > MAX_EVICTED_ADDS) {
      mem.evictedUnder.delete(mem.evictedUnder.keys().next().value as unknown); // bounded: past this the oldest trace is let go
    }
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
  // 1. the empties, oldest first; one that got an input since is a holder now (and counts against the other bound)
  for (const [node, entry] of mem.adds) {
    if (mem.emptyCount <= MAX_REMEMBERED_ADDS) {
      break;
    }
    if (entry.holds !== false) {
      continue;
    }
    if (holdsInput(entry.node)) {
      entry.holds = true;
      mem.emptyCount -= 1;
      mem.holderCount += 1;
    } else {
      mem.adds.delete(node);
      mem.emptyCount -= 1;
      keepEvicted(mem, node, entry);
    }
  }
  // 2. only then the holders, oldest first: what pass 1 reclassified cannot push out a newer field
  for (const [node, entry] of mem.adds) {
    if (mem.holderCount <= MAX_REMEMBERED_INPUT_ADDS) {
      break;
    }
    if (entry.holds === true) {
      mem.adds.delete(node);
      mem.holderCount -= 1;
      keepEvicted(mem, node, entry);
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
  if (mem.evictedOldest !== undefined && now - mem.evictedOldest > SWAP_WINDOW_MS) {
    // something in the evicted books is due (they are bounded, but not in order of time, and a call is made per mutation batch)
    expireMap(mem.evictedUnder, now);
    let oldest: number | undefined;
    for (const [node, entry] of mem.evicted) {
      if (now - entry.at > SWAP_WINDOW_MS) {
        mem.evicted.delete(node);
      } else {
        oldest = MathMin(entry.at, oldest ?? entry.at);
      }
    }
    for (const at of mem.evictedUnder.values()) {
      oldest = MathMin(at, oldest ?? at);
    }
    mem.evictedOldest = oldest;
  }
  for (const parent of mem.loneLoss.keys()) {
    if (!mem.lostParents.has(parent)) {
      mem.loneLoss.delete(parent);
    }
  }
  expireMap(mem.lostKeys, now);
  expireMap(mem.lostFields, now);
  for (const mark of mem.weak) {
    if (!mem.lostKeys.has(mark as string) && !mem.lostFields.has(mark)) {
      mem.weak.delete(mark);
    }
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
  for (const entry of mem.evicted.values()) {
    consider(entry.at);
  }
  for (const at of mem.evictedUnder.values()) {
    consider(at);
  }
  consider(mem.returned.values().next().value);
  for (const at of mem.lostParents.values()) {
    consider(at);
  }
  for (const at of mem.lostKeys.values()) {
    consider(at);
  }
  for (const at of mem.lostFields.values()) {
    consider(at);
  }
  return oldest;
};

/**
 * Nothing expires until the next call, and a quiet page makes none: a timer (never keeping a process alive) lets go of the
 * remembered nodes, and with them the detached subtrees they pin, once the window has passed.
 */
const scheduleSweep = (mem: Memory, delay: number = SWAP_WINDOW_MS + 50): void => {
  if (mem.sweep !== undefined) {
    return;
  }
  mem.sweep = startQuietTimer(() => {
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

/** Does the input share an id / name / autocomplete token with a loss that is still live? Unreadable: it may. */
const matchesLostKey = (mem: Memory, input: unknown): boolean => {
  try {
    const at = clockNow();
    return keysOf(input).some((key) => {
      const lost = mem.lostKeys.get(key);
      return lost !== undefined && at - lost <= SWAP_WINDOW_MS && !mem.weak.has(key); // live: a map expires only when the next call comes
    });
  } catch {
    return true;
  }
};

/** Does the input carry the value of a lost secret field (non-empty)? It IS the revealed secret then. Unreadable: it may. */
const carriesLostValue = (mem: Memory, input: unknown): boolean => {
  try {
    const value = (input as { value?: unknown }).value;
    if (typeof value !== 'string' || value === '') {
      return false;
    }
    for (const field of mem.lostFields.keys()) {
      if (!mem.weak.has(field) && (field as { value?: unknown }).value === value) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
};

/** The non-empty values of the real (not weak) lost fields, as plain strings: nothing of a node is held by a lease. Unreadable: skipped (the match at take time already failed closed). */
const realValues = (mem: Memory): string[] => {
  const values: string[] = [];
  for (const field of mem.lostFields.keys()) {
    try {
      const value = mem.weak.has(field) ? undefined : (field as { value?: unknown }).value;
      if (typeof value === 'string' && value !== '') {
        values.push(value);
      }
    } catch {
      // unreadable: not a value to compare with
    }
  }
  return values;
};

/** Per leased input: does a real lost key or value (not the clock) hold its lease right now? Weak: nothing of a page is retained. */
const leaseHeldByLoss = new WeakMap<object, () => boolean>();

/** Is the leased field the secret itself (its lease is held by a real loss), as against a bystander the clock alone masks? Throws as its reads do: the removal loop's own catch reads an unreadable field as a secret (fail closed). */
const isHeldByLoss = (field: unknown): boolean => leaseHeldByLoss.get(field as object)?.() === true;

/** Does the input carry one of these values? Unreadable: it may. */
const carriesValueOf = (values: readonly string[], input: unknown): boolean => {
  try {
    const value = (input as { value?: unknown }).value;
    return typeof value === 'string' && values.includes(value); // (`values` holds no empty string)
  } catch {
    return true;
  }
};

/** The keys of the losses that are live now (plain strings: nothing of a node is held). */
const liveLostKeys = (mem: Memory): string[] =>
  ArrayFrom(mem.lostKeys.keys()).filter((key) => !mem.weak.has(key)); // (just expired by the call that gets here)

/**
 * Mark a loss (BEFORE it is recorded) as weak or strong. A loss is weak only while every removal of it was: a strong one takes the mark
 * off, and a weak one never weakens a loss that is already live and strong (another removed node of the same batch, or an earlier call).
 */
const markLoss = (mem: Memory, mark: unknown, weak: boolean): void => {
  if (!weak) {
    mem.weak.delete(mark);
    return;
  }
  const live = typeof mark === 'string' ? mem.lostKeys.has(mark) : mem.lostFields.has(mark);
  if (!live || mem.weak.has(mark)) {
    mem.weak.add(mark);
  }
};

/** Remember a removed field for the value comparison, the oldest out past the bound. */
const rememberLostField = (mem: Memory, field: unknown, now: number): void => {
  mem.lostFields.set(field, now);
  if (mem.lostFields.size > MAX_LOST_FIELDS) {
    for (const oldest of mem.lostFields.keys()) {
      mem.lostFields.delete(oldest);
      break;
    }
  }
};

/**
 * Latch an input that replaces a secret one. FOR GOOD when it is the same field (it shares a key or the value with the lost one),
 * when the swap has the shape of a toggle (`forGood`: a lone field for a lone field), or when it is unreadable. By POSITION in a
 * larger change (a form or a page replaced) it holds for LATCH_LEASE_MS, then only while its keys are those the loss named.
 * A field already under a lease is looked at again: a new swap renews or upgrades it.
 */
const take = (mem: Memory, input: unknown, now: number, forGood = false): void => {
  if (!mem.returned.has(input)) {
    mem.returned.set(input, now);
    mem.list = undefined;
  }
  try {
    if (isSensitiveInput(input) && !isLatchLeased(input)) {
      return; // a secret type / selector / earlier permanent latch
    }
    if (forGood || matchesLostKey(mem, input) || carriesLostValue(mem, input)) {
      latchSensitiveInput(input);
      return;
    }
    const lostKeys = liveLostKeys(mem); // taken now: the keys are gone from `mem` when the lease runs out
    // the secrets themselves (not the weak losses): a value set on the input AFTER the swap was matched (a framework writes it a task
    // later) is the secret's, and keeps it latched past the lease
    const lostValues = realValues(mem);
    // what holds the lease besides the clock: a real lost key, or the secret's own value
    const heldByLoss = (): boolean =>
      keysOf(input).some((key) => lostKeys.includes(key)) || carriesValueOf(lostValues, input);
    leaseHeldByLoss.set(input as object, heldByLoss);
    latchSensitiveInputWhile(input, () => clockNow() - now <= LATCH_LEASE_MS || heldByLoss());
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
  const lostAt = mem.lostParents.size > 0 ? addedWhereLost(mem, entry) : NO_LOSS;
  const where = lostAt !== NO_LOSS;
  if (!where && mem.lostKeys.size === 0) {
    return; // nothing to match it by: not read at all
  }
  let inputs: unknown[];
  try {
    inputs = inputsIn(entry.node);
  } catch {
    if (where) {
      take(mem, entry.node, now, true); // unreadable, added where a secret left: latch it
      entry.done = true;
      entry.lostAt = lostAt; // so that, pushed out of the books, it still leaves its trace under the lost parent
    }
    return;
  }
  if (where) {
    // a toggle swaps one lone field for one lone field; a form or a page replaced is a transition, held by lease only
    const loss = mem.loneLoss.get(lostAt);
    const forGood =
      loss?.lone === true &&
      isFieldRow(entry.node) &&
      textControlCount(entry.node) <= loss.controls;
    if (entry.leased === true && !forGood) {
      entry.done = true; // judged again: it is still not a toggle's add. Re-judging only UPGRADES; the lease is not renewed
      return;
    }
    for (const input of inputs) {
      take(mem, input, now, forGood);
    }
    entry.done = true;
    entry.leased = !forGood;
    entry.lostAt = lostAt;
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
 * COST: while a loss is live (a second), every call reads the remembered adds again: an attribute set after the insertion, a wrapper
 * moved or filled, are caught by whichever call comes next, as the WebView's observer (which sees every attribute) needs. The
 * remembered input-bearing adds are bounded (MAX_REMEMBERED_INPUT_ADDS), and an add matched by its place is skipped from then on.
 */
export function latchSensitiveReplacements(
  records: readonly ReplacementRecord[],
): readonly unknown[] {
  const now = clockNow();
  shadowBatchLeft = MAX_SHADOW_BATCH;
  if (memory === undefined) {
    memory = {
      lostParents: new Map(),
      evicted: new Map(),
      evictedUnder: new Map(),
      loneLoss: new Map(),
      lostKeys: new Map(),
      weak: new Set(),
      lostFields: new Map(),
      adds: new Map(),
      returned: new Map(),
      unclassified: [],
      emptyCount: 0,
      holderCount: 0,
    };
  }
  const mem = memory;
  expireAll(mem, now);
  let added = false;
  const batchLoss = new Map<unknown, Loss>(); // this call's own removals, per parent
  for (const record of ArrayFrom(records)) {
    if (record.type !== 'childList') {
      continue;
    }
    // 1. what the batch removed: a secret field (or a wrapper holding one) that was shown
    for (const removed of ArrayFrom(record.removedNodes ?? [])) {
      try {
        // a `hidden` field is never shown: nothing of it is to be re-created on screen
        const masked = inputsIn(removed).filter(
          (field) =>
            String((field as NodeLike).type).toLowerCase() !== 'hidden' && isSensitiveInput(field),
        );
        // Masked only by a LEASE (a page rewrite handed it the latch by position) is not known to be a secret. Next to a real secret in the
        // same removed node it is a bystander (the page's own text field): counting it would make the page read as a lone field to
        // toggle, and remembering its keys / value would latch the next page's field FOR GOOD, renewed by every rewrite (#884). So it is
        // only a WEAK loss (it still hands a lease on). With no real secret beside it, it may BE the revealed one and counts in full.
        const real = masked.filter((field) => !isLatchLeased(field) || isHeldByLoss(field));
        const secrets = real.length > 0 ? real : masked;
        const bystanders = real.length > 0 ? masked.filter((field) => !real.includes(field)) : [];
        if (secrets.length === 0) {
          continue;
        }
        mem.lostParents.set(record.target, now);
        // a field row whose only text controls are the secrets themselves (one field, or a password and its confirmation)
        const lone = isFieldRow(removed) && textControlCount(removed) <= secrets.length;
        const before = batchLoss.get(record.target);
        batchLoss.set(record.target, {
          lone: (before?.lone ?? true) && lone,
          controls: (before?.controls ?? 0) + secrets.length,
        });
        for (const [fields, weak] of [
          [bystanders, true],
          [secrets, false],
        ] as const) {
          for (const field of fields) {
            for (const key of keysOf(field)) {
              markLoss(mem, key, weak);
              mem.lostKeys.set(key, now);
            }
            markLoss(mem, field, weak);
            rememberLostField(mem, field, now);
          }
        }
      } catch {
        mem.lostParents.set(record.target, now); // unreadable: assume the worst
        const before = batchLoss.get(record.target);
        // unreadable: a field row of any number of fields (fail closed)
        batchLoss.set(record.target, {
          lone: before?.lone ?? true,
          controls: Number.POSITIVE_INFINITY,
        });
      }
    }
    // 2. what it added
    for (const node of ArrayFrom(record.addedNodes ?? [])) {
      if (!mayHoldInput(node)) {
        continue;
      }
      const known = mem.adds.get(node);
      if (known === undefined) {
        mem.evicted.delete(node); // added again after the cap pushed it out: a new entry, one place in the books
        const entry: Added = { parent: record.target, node, at: now };
        mem.adds.set(node, entry);
        mem.unclassified.push(entry);
        added = true;
      } else {
        // seen again (moved or re-inserted): the newest, under its new parent, and matched again
        mem.adds.delete(node);
        known.at = now;
        known.parent = record.target;
        known.done = false;
        mem.adds.set(node, known);
        added = true;
      }
    }
  }
  for (const [parent, loss] of batchLoss) {
    mem.loneLoss.set(parent, loss); // this call's removals decide for the parent, whatever an earlier call took
  }
  for (const entry of mem.adds.values()) {
    // an add matched earlier under a lease (it came first, or the earlier loss was a form's) is judged again by a lone verdict
    if (entry.leased === true && batchLoss.get(entry.lostAt)?.lone === true) {
      entry.done = false;
    }
  }
  if (mem.lostParents.size > 0) {
    // (a key is only ever lost together with its parent, and the parent entry is never older than its keys)
    // (the evicted adds are NOT matched: they only anchor a later fill. What a cap pushed out is not read again, which is what
    // bounds the work of a call; the inputs an evicted add already holds, and the re-judging of an evicted lease, are known limits)
    shadowBatchLeft = MAX_SHADOW_MATCH;
    for (const entry of mem.adds.values()) {
      matchEntry(mem, entry, now);
    }
  }
  if (added) {
    trim(mem);
  }
  if (rememberedReplacementCount() > 0) {
    scheduleSweep(mem);
  }
  mem.list ??= [...mem.returned.keys()];
  return mem.list;
}
