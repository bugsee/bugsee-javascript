import {
  isSensitiveLatchCovered,
  latchSensitiveReplacements,
  latchSensitiveTypeFlip,
  listLength,
  openShadowRootsIn,
  type ReplacementRecord,
  setSensitiveLatchWatcher,
  type TypeFlipRecord,
} from '@bugsee/core';
import { ReflectApply } from '@bugsee/util';
import { hostGlobal, hostRead } from './host-global';

// The browser side of the show-password latch (the set itself and its one definition of "sensitive" live in
// `@bugsee/core`). `describeTarget` asks `isSensitiveInput(el)` of LIVE attributes at event time, and a "show
// password" toggle flips `type` to `text`: the answer turned `false` and the revealed field's keystrokes and
// labels were reported. A field is latched the moment anything reads it while sensitive (core does that), and
// this watch catches the one case no read sees: a flip of a field nothing has asked about yet.
//
// ONE document-wide observer, shared by every source that needs it (the input source and the UI breadcrumb
// source), reference-counted so the last release disconnects it. It observes `type` only, with the old value.
// `drainSensitiveTypeFlips` is called by `describeTarget`: a mutation record is delivered in a microtask, so
// a keystroke handled in the same task as a programmatic flip would otherwise still see the stale answer.

/** The `MutationObserver` surface used (the DOM lib is not a dependency of the shared code paths). */
type WatchRecord = TypeFlipRecord & ReplacementRecord;
interface FlipObserver {
  observe(target: unknown, options: object): void;
  disconnect(): void;
  takeRecords(): readonly WatchRecord[];
}
type FlipObserverCtor = new (callback: (records: readonly WatchRecord[]) => void) => FlipObserver;

/** Test seams: where to observe and with what. Default the host `document` and `MutationObserver`. */
export interface SensitiveLatchWatchEnv {
  target?: object;
  observer?: FlipObserverCtor;
}

interface Watch {
  readonly observer: FlipObserver;
  /** The shadow roots already under this observer (a root is observed once). */
  readonly roots: WeakSet<object>;
  count: number;
  /** Deliveries kept while the watch is covered, oldest first. */
  kept: Array<readonly WatchRecord[]>;
  /** The observer refused a drain: what it has queued arrives later, so nothing of it is left to a coverer. */
  undrainable?: boolean;
}

const watches = new Map<object, Watch>();

const OPTIONS = {
  // `childList` too: a toggle that REPLACES the input is two records, one removal and one addition (#773)
  childList: true,
  attributes: true,
  attributeFilter: ['type'],
  attributeOldValue: true,
  subtree: true,
};

/** Most added nodes looked at for shadow roots per delivery (the rest of a huge render is not looked at, and nothing retries: see the limits below). */
const MAX_ADDED_LOOKED = 64;

/**
 * Put the observer on the open shadow roots of `node` and of what it holds: a mutation inside a shadow root is never reported to an
 * observer of the document, so a field swapped inside a custom element, or a custom element replaced and filled later, would go unseen
 * (#803 item 4). Observe-only, never throws, and a root is observed once.
 *
 * KNOWN LIMITS, fail-OPEN for what THIS watch alone guards, and nothing retries them: a root attached AFTER start to an element already
 * in the page (a custom element upgraded when its lazy chunk defines it) is no mutation and is not seen; a closed root cannot be read;
 * the roots found at start or under one added node are bounded by the core walk (4096 elements, 8 levels), and added nodes past
 * MAX_ADDED_LOOKED in one delivery are not looked at. The replay stamp (`attachShadow` hook) and the WebView source (shadow tracker)
 * have no such gaps, and nothing in the browser SDK reads an input inside a shadow root through this latch today (the input and
 * breadcrumb sources describe `event.target`, which is the host).
 */
const observeRoot = (watch: Watch, root: unknown): void => {
  if (typeof root !== 'object' || root === null || watch.roots.has(root)) return;
  try {
    watch.observer.observe(root, OPTIONS);
    watch.roots.add(root); // only once it is observed: a root that refused is tried again at the next sight of it
  } catch {
    /* a root that cannot be observed is left to the read-time latch; the others still are */
  }
};

const observeShadowRoots = (watch: Watch, node: unknown): void => {
  try {
    for (const root of openShadowRootsIn(node)) observeRoot(watch, root);
  } catch {
    /* the roots could not be listed */
  }
};

// By index, here and below: a page may replace how a list iterates (#907).
const latchFlips = (records: readonly WatchRecord[]): void => {
  for (let r = 0; r < records.length; r += 1) latchSensitiveTypeFlip(records[r] as WatchRecord);
};

/** Put the observer on the shadow roots that came with these records. */
const lookAtAdded = (records: readonly WatchRecord[], watch: Watch): void => {
  let looked = 0;
  for (let r = 0; r < records.length; r += 1) {
    const came = (records[r] as WatchRecord).addedNodes ?? [];
    const count = listLength(came);
    for (let a = 0; a < count; a += 1) {
      const added = came[a];
      if (looked >= MAX_ADDED_LOOKED) return; // a bounded cost per delivery: a huge render is left to the read-time latch
      looked += 1;
      observeShadowRoots(watch, added);
    }
  }
};

const latchAll = (records: readonly WatchRecord[], watch: Watch): void => {
  latchFlips(records);
  latchSensitiveReplacements(records);
  lookAtAdded(records, watch);
};

/**
 * Latch what was kept while covered, then what is still queued. Each on its own: a record that cannot be read, or an observer
 * that cannot be drained, costs no other. Never throws.
 */
const latchNow = (watch: Watch): void => {
  const { kept } = watch;
  watch.kept = [];
  for (let i = 0; i < kept.length; i += 1) {
    try {
      latchAll(kept[i] as readonly WatchRecord[], watch);
    } catch {
      /* observe-only: the read-time latch is left */
    }
  }
  try {
    latchAll(watch.observer.takeRecords(), watch);
  } catch {
    watch.undrainable = true; // a host observer that cannot be drained: the delivered records still latch
  }
};

/** The platform's `getRootNode`, as this script found it. */
const platformRootNode = hostRead(
  () =>
    (globalThis as { Node?: { prototype: { getRootNode?: unknown } } }).Node?.prototype.getRootNode,
);
/** No target: not one a record can have. */
const NONE = {};

/**
 * Is every record about the document tree? Not in a shadow root, not detached: what a coverer is sure to see.
 *
 * A parser appends runs of children to one parent, so a target equal to the previous record's is not asked again. Only where
 * the `getRootNode` read for this record, as for the previous one, is the one this script found on `Node.prototype`: between
 * the two calls then run only the record's `target` and that read, and neither is expected to move a node. The method is read
 * for every record, so any other one (a node's own, a later patch) is asked every time.
 */
const allInTree = (target: object, records: readonly WatchRecord[]): boolean => {
  try {
    let same: unknown = NONE;
    for (let r = 0; r < records.length; r += 1) {
      const node = (records[r] as { target?: unknown }).target as { getRootNode(): unknown };
      const ask = node.getRootNode; // read once per record: what is judged is what was called
      if (node === same && ask === platformRootNode) continue;
      if (ReflectApply(ask, node, []) !== target) return false;
      same = ask === platformRootNode ? node : NONE;
    }
    return true;
  } catch {
    return false;
  }
};

/**
 * A delivery. While covered, one that is wholly about the document tree is kept: only its type flips are read (cheap, and never
 * the coverer's alone). Added nodes are not walked then: the coverer hands on the roots it follows.
 */
const deliver = (target: object, watch: Watch, records: readonly WatchRecord[]): void => {
  if (watch.undrainable || !isSensitiveLatchCovered(target) || !allInTree(target, records)) {
    latchAll(records, watch);
    return;
  }
  latchFlips(records);
  watch.kept.push(records);
};

/**
 * Start (or join) the watch; the returned function releases this caller's share (idempotent). Never throws: a
 * host without a `MutationObserver` or `document` just gets the read-time latch, which needs neither.
 */
export function watchSensitiveTypeFlips(env: SensitiveLatchWatchEnv = {}): () => void {
  const target = env.target ?? hostGlobal<object>('document');
  const Ctor =
    env.observer ??
    hostRead(() => (globalThis as { MutationObserver?: FlipObserverCtor }).MutationObserver);
  if (target === undefined) return () => undefined;
  let watch = watches.get(target);
  if (watch === undefined) {
    try {
      // A host without `MutationObserver` makes `Ctor` undefined: the `new` throws and lands in the catch below.
      let current = undefined as unknown as Watch; // set below, before the observer can deliver
      const observer = new (Ctor as FlipObserverCtor)((records) =>
        deliver(target, current, records),
      );
      observer.observe(target, OPTIONS);
      watch = { observer, roots: new WeakSet(), count: 0, kept: [] };
      current = watch;
      watches.set(target, watch);
      const kept = watch;
      setSensitiveLatchWatcher(target, {
        covering: () => latchNow(kept),
        follow: (root) => observeRoot(kept, root),
        latched: () => {
          kept.kept = [];
        },
        // the last cover ended: latch what was kept, and look again for shadow roots
        uncovered: () => {
          latchNow(kept);
          observeShadowRoots(kept, target);
        },
      });
      observeShadowRoots(watch, target); // the roots already there
    } catch {
      return () => undefined;
    }
  }
  watch.count += 1;
  const joined = watch;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    joined.count -= 1;
    if (joined.count === 0) {
      watches.delete(target);
      setSensitiveLatchWatcher(target, undefined);
      // `disconnect()` discards queued records: latch the ones still pending first (a flip in the stop's own task).
      latchNow(joined);
      joined.observer.disconnect();
    }
  };
}

/** Latch every flip already recorded but not yet delivered. Observe-only: never throws. */
export function drainSensitiveTypeFlips(): void {
  for (const watch of watches.values()) latchNow(watch);
}
