// Who latches a tree's mutations (#909). Two observers may see the same document: the browser's latch watch and an
// observer that latches every change of its own (the WebView's obscuring source). While the second stands it COVERS the
// first, which then leaves the replacement latch to it. In core, so that the coverer needs nothing of the watch.

/** What a watch does when a cover begins, when its coverer latched, and when the last cover ended. */
export interface LatchCoverWatcher {
  /** A cover begins: what is queued was queued before the coverer observed, so it is the watch's to latch. */
  covering(): void;
  latched(): void;
  /** A shadow root the coverer observes: the watch observes it too, and so need not look for roots itself. */
  follow(root: unknown): void;
  uncovered(): void;
}

export interface SensitiveLatchCover {
  /** Call after latching a delivery of your own: what the watch kept of the same changes is dropped. */
  latched(): void;
  /** Call for each shadow root you observe, those you had before covering too. */
  follow(root: unknown): void;
  /** Stop covering (idempotent). The last cover to end has the watch latch what it kept. */
  release(): void;
}

interface Coverage {
  count: number;
  watcher?: LatchCoverWatcher | undefined;
}

const coverages = new WeakMap<object, Coverage>();

const coverageOf = (target: object): Coverage => {
  let coverage = coverages.get(target);
  if (coverage === undefined) {
    coverage = { count: 0 };
    coverages.set(target, coverage);
  }
  return coverage;
};

export const isSensitiveLatchCovered = (target: object): boolean =>
  (coverages.get(target)?.count ?? 0) > 0;

/** The watch of `target` (at most one; `undefined` when it ends). */
export const setSensitiveLatchWatcher = (
  target: object,
  watcher: LatchCoverWatcher | undefined,
): void => {
  coverageOf(target).watcher = watcher;
};

/**
 * For an observer of `target` that latches every change itself. It must see a superset of what the watch sees: all of the
 * tree, the shadow roots included, every attribute. A drain of the watch is never left to it, so a reader that comes
 * before the coverer's delivery still latches first.
 */
export function coverSensitiveLatch(target: object): SensitiveLatchCover {
  const coverage = coverageOf(target);
  coverage.watcher?.covering();
  coverage.count += 1;
  let released = false;
  return {
    latched: () => coverage.watcher?.latched(),
    follow: (root) => coverage.watcher?.follow(root),
    release: () => {
      if (released) return;
      released = true;
      coverage.count -= 1;
      if (coverage.count === 0) coverage.watcher?.uncovered();
    },
  };
}
