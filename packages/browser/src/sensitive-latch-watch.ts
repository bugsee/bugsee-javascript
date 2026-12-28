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
const observeShadowRoots = (watch: Watch, node: unknown): void => {
  try {
    for (const root of openShadowRootsIn(node)) {
      if (typeof root !== 'object' || root === null || watch.roots.has(root)) continue;
      try {
        watch.observer.observe(root, OPTIONS);
        watch.roots.add(root); // only once it is observed: a root that refused is tried again at the next sight of it
      } catch {
        /* a root that cannot be observed is left to the read-time latch; the others still are */
      }
    }
  } catch {
    /* the roots could not be listed */
  }
};

const latchAll = (records: readonly WatchRecord[], watch: Watch): void => {
  // By index, here and below: a page may replace how a list iterates (#907).
  for (let r = 0; r < records.length; r += 1) latchSensitiveTypeFlip(records[r] as WatchRecord);
  latchSensitiveReplacements(records);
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

/** Latch what was kept while covered, then `records`. */
const latchNow = (watch: Watch, records: readonly WatchRecord[]): void => {
  const { kept } = watch;
  watch.kept = [];
  for (let i = 0; i < kept.length; i += 1) latchAll(kept[i] as readonly WatchRecord[], watch);
  latchAll(records, watch);
};

/** A delivery. While covered only the type flips are read (cheap, and never the coverer's alone); the rest is kept. */
const deliver = (target: object, watch: Watch, records: readonly WatchRecord[]): void => {
  if (!isSensitiveLatchCovered(target)) {
    latchAll(records, watch);
    return;
  }
  for (let r = 0; r < records.length; r += 1) latchSensitiveTypeFlip(records[r] as WatchRecord);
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
        latched: () => {
          kept.kept = [];
        },
        // the last cover ended: latch what was kept, and look for the shadow roots that arrived meanwhile
        uncovered: () => {
          try {
            latchNow(kept, []);
            observeShadowRoots(kept, target);
          } catch {
            /* observe-only: the read-time latch is left */
          }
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
      try {
        latchNow(joined, joined.observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained still gets disconnected */
      }
      joined.observer.disconnect();
    }
  };
}

/** Latch every flip already recorded but not yet delivered. Observe-only: never throws. */
export function drainSensitiveTypeFlips(): void {
  for (const watch of watches.values()) {
    try {
      latchNow(watch, watch.observer.takeRecords());
    } catch {
      /* a host observer that cannot be drained: the delivered records still latch */
    }
  }
}
