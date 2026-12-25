import {
  latchSensitiveReplacements,
  latchSensitiveTypeFlip,
  type ReplacementRecord,
  type TypeFlipRecord,
} from '@bugsee/core';
import { ArrayFrom } from '@bugsee/util';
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
  count: number;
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

const latchAll = (records: readonly WatchRecord[]): void => {
  for (const record of ArrayFrom(records)) latchSensitiveTypeFlip(record);
  latchSensitiveReplacements(ArrayFrom(records));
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
      const observer = new (Ctor as FlipObserverCtor)(latchAll);
      observer.observe(target, OPTIONS);
      watch = { observer, count: 0 };
      watches.set(target, watch);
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
      // `disconnect()` discards queued records: latch the ones still pending first (a flip in the stop's own task).
      try {
        latchAll(joined.observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained still gets disconnected */
      }
      joined.observer.disconnect();
    }
  };
}

/** Latch every flip already recorded but not yet delivered. Observe-only: never throws. */
export function drainSensitiveTypeFlips(): void {
  for (const { observer } of watches.values()) {
    try {
      latchAll(observer.takeRecords());
    } catch {
      /* a host observer that cannot be drained: the delivered records still latch */
    }
  }
}
