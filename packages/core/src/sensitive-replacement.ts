import {
  ArrayFrom,
  MathMax,
  MathMin,
  ObjectGetOwnPropertyDescriptor,
  ReflectApply,
  startQuietTimer,
} from '@bugsee/util';
import { engineNodeCheck } from './native-reads';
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
 * The platform's `NodeList.prototype.length` getter, bound at load. The lists of a mutation record and of a query are read by index
 * and this length, never iterated: a page (or a polyfill) may replace how a list iterates, and a list read as empty hides a field.
 */
const nativeListLength: ((this: unknown) => unknown) | undefined = (() => {
  try {
    const proto = (globalThis as unknown as { NodeList?: { prototype?: object } }).NodeList
      ?.prototype;
    return proto === undefined
      ? undefined
      : (ObjectGetOwnPropertyDescriptor(proto, 'length')?.get as (() => unknown) | undefined);
  } catch {
    return undefined;
  }
})();

/** How many entries a list holds: by the platform's getter, or by the list's own `length` where it is no platform list. */
export const listLength = (list: ArrayLike<unknown>): number => {
  if (nativeListLength !== undefined) {
    try {
      return ReflectApply(nativeListLength, list, []) as number;
    } catch {
      // not a NodeList (an array, a fake)
    }
  }
  return list.length;
};

/** `out` with the entries of `list` after its own. */
const appendListed = (out: unknown[], list: ArrayLike<unknown>): unknown[] => {
  const count = listLength(list);
  for (let i = 0; i < count; i += 1) {
    out[out.length] = list[i];
  }
  return out;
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
      return appendListed(found, ReflectApply(nativeQuery, node, ['input']));
    } catch {
      // not an Element (a text node, a fragment) or revoked: the node's own method, below
    }
  }
  const query = (node as NodeLike).querySelectorAll;
  return typeof query === 'function'
    ? appendListed(found, ReflectApply(query, node, ['input']))
    : found;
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
    const count = listLength(list);
    for (let i = 0; i < count && budget > 0; i += 1) {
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

/** Taken at load: a page's own `class Map` names it for every script's later `new`, and the latch runs on every batch (#907). */
const MapCtor = Map;
const SetCtor = Set;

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
const LATCH_LEASE_MS = 2000;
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
  /** An arriving add that `trim` has already let go: it is not entered. */
  out?: boolean;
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
  /** The removed secret fields themselves, to compare a replacement's value with (never copied: the value is read at the match and dropped). */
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
        memory.lostFields.size;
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

/**
 * The walk one `keepLeaving` keeps over each map it takes the oldest from, again and again. A new walk would pass every slot
 * deleted since the map was last rebuilt, once per eviction. Each is asked only while its map is over its bound, so it is never
 * run to its end. Held for one call alone: an idle walk would keep every table the map has had since alive, with their nodes.
 */
interface Walks {
  evicted?: MapIterator<[unknown, Added]>;
  under?: MapIterator<unknown>;
}

/** The parent an entry leaves its trace under: the lost one for an add matched by its place. */
const traceParentOf = (entry: Added): unknown =>
  entry.done === true ? entry.lostAt : entry.parent;

/** An entry let go by the evicted books: that parent is remembered. */
const leaveTrace = (mem: Memory, old: Added, walks: Walks): void => {
  const under = traceParentOf(old);
  if (under !== undefined && under !== null) {
    // the newest time wins: the evicted adds are not in time order (empties go before holders), and an older one must not cut a trace short
    mem.evictedUnder.set(under, MathMax(old.at, mem.evictedUnder.get(under) ?? old.at));
    mem.evictedOldest = MathMin(old.at, mem.evictedOldest ?? old.at);
    if (mem.evictedUnder.size > MAX_EVICTED_ADDS) {
      walks.under ??= mem.evictedUnder.keys();
      mem.evictedUnder.delete(walks.under.next().value); // bounded: past this the oldest trace is let go
    }
  }
};

/**
 * The adds the caps push out, in order: kept for the window, and past MAX_EVICTED_ADDS the oldest leave a coarse trace under
 * their parents. One that would only pass through the kept ones leaves its trace without being entered.
 */
const keepLeaving = (mem: Memory, leaving: readonly Added[], walks: Walks): void => {
  let over = mem.evicted.size + leaving.length - MAX_EVICTED_ADDS;
  // one filed by a call from inside the trim, and now by the trim: it has its place already
  if (leaving.length === 1 && mem.evicted.has((leaving[0] as Added).node)) {
    over -= 1;
  }
  for (; over > 0 && mem.evicted.size > 0; over -= 1) {
    walks.evicted ??= mem.evicted.entries();
    const [node, old] = walks.evicted.next().value as [unknown, Added];
    mem.evicted.delete(node);
    leaveTrace(mem, old, walks);
  }
  let traced: Added | undefined;
  for (let i = 0; i < leaving.length; i += 1) {
    const entry = leaving[i] as Added;
    mem.evictedOldest = MathMin(entry.at, mem.evictedOldest ?? entry.at);
    if (i >= over) {
      mem.evicted.set(entry.node, entry);
    } else if (traced?.at !== entry.at || traceParentOf(traced) !== traceParentOf(entry)) {
      // (the same trace as the one just left would change nothing: siblings leave together)
      leaveTrace(mem, entry, walks);
      traced = entry;
    }
  }
};

/**
 * Bring the remembered adds back to their bounds: the nodes holding no input to MAX_REMEMBERED_ADDS, the others to
 * MAX_REMEMBERED_INPUT_ADDS, oldest out. Classifies only what is new; an "empty" entry is asked again just before it is evicted
 * (an input appended to it since must keep it), so a stale answer cannot drop the new field of a swap. `arriving` are adds not
 * entered yet, the newest of all, already classified: only those that stay are entered.
 */
const trim = (mem: Memory, arriving: readonly Added[] = []): void => {
  for (const entry of mem.unclassified) {
    entry.holds = holdsInput(entry.node);
    if (entry.holds) {
      mem.holderCount += 1;
    } else {
      mem.emptyCount += 1;
    }
  }
  mem.unclassified = [];
  const leaving: Added[] = [];
  const walks: Walks = {};
  const one: Added[] = [];
  /**
   * With arriving adds (the short path, where no page code runs) the ones leaving are filed together at the end. Without them
   * each is filed at once: a page's own query, asked next, may call in, and must find it in the books.
   */
  const leave = (entry: Added): void => {
    if (arriving.length === 0) {
      one[0] = entry;
      keepLeaving(mem, one, walks);
    } else {
      leaving[leaving.length] = entry;
    }
  };
  /** Let an empty go, unless asking again finds an input in it. */
  const leavesAsEmpty = (entry: Added, ask: boolean): boolean => {
    if (ask && holdsInput(entry.node)) {
      entry.holds = true;
      mem.emptyCount -= 1;
      mem.holderCount += 1;
      return false;
    }
    mem.emptyCount -= 1; // only after the page's query: a call from inside it finds the counts as they stand
    leave(entry);
    return true;
  };
  const leavesAsHolder = (entry: Added): boolean => {
    mem.holderCount -= 1;
    leave(entry);
    return true;
  };
  // 1. the empties, oldest first; one that got an input since is a holder now (and counts against the other bound)
  for (const [node, entry] of mem.adds) {
    if (mem.emptyCount <= MAX_REMEMBERED_ADDS) {
      break;
    }
    if (entry.holds === false && leavesAsEmpty(entry, true)) {
      mem.adds.delete(node);
    }
  }
  for (let i = 0; i < arriving.length && mem.emptyCount > MAX_REMEMBERED_ADDS; i += 1) {
    const entry = arriving[i] as Added;
    if (entry.holds === false) {
      // (`done` is set on one the books held already: its answer is from an earlier call, so it is asked again)
      entry.out = leavesAsEmpty(entry, entry.done === false);
    }
  }
  // 2. only then the holders, oldest first: what pass 1 reclassified cannot push out a newer field
  for (const [node, entry] of mem.adds) {
    if (mem.holderCount <= MAX_REMEMBERED_INPUT_ADDS) {
      break;
    }
    if (entry.holds === true && leavesAsHolder(entry)) {
      mem.adds.delete(node);
    }
  }
  for (let i = 0; i < arriving.length && mem.holderCount > MAX_REMEMBERED_INPUT_ADDS; i += 1) {
    const entry = arriving[i] as Added;
    if (entry.holds === true) {
      entry.out = leavesAsHolder(entry);
    }
  }
  for (let i = 0; i < arriving.length; i += 1) {
    const entry = arriving[i] as Added;
    if (entry.out !== true) {
      mem.adds.set(entry.node, entry);
    }
  }
  keepLeaving(mem, leaving, walks);
};

/** Does the batch take no node away? */
const takesNothing = (records: readonly ReplacementRecord[]): boolean => {
  for (let r = 0; r < records.length; r += 1) {
    const gone = (records[r] as ReplacementRecord).removedNodes;
    if (gone !== undefined && gone !== null && listLength(gone) > 0) {
      return false;
    }
  }
  return true;
};

/**
 * `remember` and `trim` for a batch that removed nothing while nothing is lost, so that nothing is matched: the same entries in
 * the same order under the same bounds, decided at the same moment. A parser's batch brings thousands of nodes, of which the
 * books keep a few hundred; the others are not entered.
 *
 * It reads in another order than `remember` and `trim` do, so it is taken only where no page code can run in between: false, with
 * nothing changed, where a node it would read (of the batch, or in the books and to be asked again) fails `isEngineNode`.
 */
const enterArrivals = (
  mem: Memory,
  records: readonly ReplacementRecord[],
  now: number,
  isEngineNode: (node: unknown) => boolean,
): boolean => {
  const listed: Added[] = [];
  for (let r = 0; r < records.length; r += 1) {
    const record = records[r] as ReplacementRecord;
    if (record.type !== 'childList') {
      continue;
    }
    const came = record.addedNodes ?? [];
    const count = listLength(came);
    for (let a = 0; a < count; a += 1) {
      const node = came[a];
      if (mayHoldInput(node)) {
        if (!isEngineNode(node)) {
          return false;
        }
        listed[listed.length] = { parent: record.target, node, at: now };
      }
    }
  }
  if (listed.length === 0) {
    return true;
  }
  for (const entry of mem.adds.values()) {
    if (entry.holds !== true && !isEngineNode(entry.node)) {
      return false;
    }
  }
  // a node listed twice takes its last place: seen from the back, the first one counts
  const seen = new SetCtor<unknown>();
  for (let i = listed.length - 1; i >= 0; i -= 1) {
    const entry = listed[i] as Added;
    entry.out = seen.has(entry.node);
    seen.add(entry.node);
  }
  const arriving: Added[] = [];
  for (let i = 0; i < listed.length; i += 1) {
    const entry = listed[i] as Added;
    if (entry.out === true) {
      continue;
    }
    const known = mem.adds.get(entry.node);
    if (known === undefined) {
      mem.evicted.delete(entry.node); // added again after the cap pushed it out: a new entry, one place in the books
      entry.holds = holdsInput(entry.node);
      if (entry.holds) {
        mem.holderCount += 1;
      } else {
        mem.emptyCount += 1;
      }
      arriving[arriving.length] = entry;
    } else {
      mem.adds.delete(entry.node); // it becomes the newest, under its new parent, keeping what it was found to be
      known.parent = entry.parent;
      known.at = now;
      known.done = false;
      arriving[arriving.length] = known;
    }
  }
  trim(mem, arriving);
  return true;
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
      return lost !== undefined && at - lost <= SWAP_WINDOW_MS; // live: a map expires only when the next call comes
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
      if ((field as { value?: unknown }).value === value) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
};

/** The keys of the losses that are live now (plain strings: nothing of a node is held). */
const liveLostKeys = (mem: Memory): string[] => ArrayFrom(mem.lostKeys.keys()); // (just expired by the call that gets here)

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
    latchSensitiveInputWhile(
      input,
      () =>
        clockNow() - now <= LATCH_LEASE_MS || keysOf(input).some((key) => lostKeys.includes(key)),
    );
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

/** What a call ends with: the sweep for whatever is held, and every replacement of the window. */
const settle = (mem: Memory): readonly unknown[] => {
  if (rememberedReplacementCount() > 0) {
    scheduleSweep(mem);
  }
  mem.list ??= [...mem.returned.keys()];
  return mem.list;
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
      lostParents: new MapCtor(),
      evicted: new MapCtor(),
      evictedUnder: new MapCtor(),
      loneLoss: new MapCtor(),
      lostKeys: new MapCtor(),
      lostFields: new MapCtor(),
      adds: new MapCtor(),
      returned: new MapCtor(),
      unclassified: [],
      emptyCount: 0,
      holderCount: 0,
    };
  }
  const mem = memory;
  expireAll(mem, now);
  const isEngineNode = mem.lostParents.size === 0 ? engineNodeCheck() : undefined;
  // A node's own query may stand behind an accessor and still answer as the engine's. If the code there took a secret away, the
  // path below matches the batch after all (entering the same adds again changes nothing).
  if (
    isEngineNode !== undefined &&
    takesNothing(records) &&
    enterArrivals(mem, records, now, isEngineNode) &&
    mem.lostParents.size === 0
  ) {
    return settle(mem);
  }
  let added = false;
  const batchLoss = new MapCtor<unknown, Loss>(); // this call's own removals, per parent
  for (let r = 0; r < records.length; r += 1) {
    const record = records[r] as ReplacementRecord;
    if (record.type !== 'childList') {
      continue;
    }
    // 1. what the batch removed: a secret field (or a wrapper holding one) that was shown
    const gone = record.removedNodes ?? [];
    const goneCount = listLength(gone);
    for (let g = 0; g < goneCount; g += 1) {
      const removed = gone[g];
      try {
        // a `hidden` field is never shown: nothing of it is to be re-created on screen
        const secrets = inputsIn(removed).filter(
          (field) =>
            String((field as NodeLike).type).toLowerCase() !== 'hidden' && isSensitiveInput(field),
        );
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
        for (const field of secrets) {
          for (const key of keysOf(field)) {
            mem.lostKeys.set(key, now);
          }
          mem.lostFields.set(field, now);
          if (mem.lostFields.size > MAX_LOST_FIELDS) {
            for (const oldest of mem.lostFields.keys()) {
              mem.lostFields.delete(oldest);
              break;
            }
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
    const came = record.addedNodes ?? [];
    const cameCount = listLength(came);
    for (let a = 0; a < cameCount; a += 1) {
      const node = came[a];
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
  return settle(mem);
}
