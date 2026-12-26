import {
  isLatchedSensitiveInput,
  latchSensitiveReplacements,
  latchSensitiveTypeFlip,
  PASSWORD_STAMP_ATTRIBUTE,
  type ReplacementRecord,
  type TypeFlipRecord,
} from '@bugsee/core';
import { ArrayFrom } from '@bugsee/util';

// The SDK-side half of the show-password latch for replay (#770).
//
// rrweb remembers that a field WAS sensitive by stamping `data-rr-is-password` when its own MutationObserver sees
// the `type` flip, and the masking config honours that stamp (`SENSITIVE_INPUT_MATCHERS`). The vendored fork does
// this ONLY when the old type was `password`, and it processes the pending records around the snapshots it takes
// (so a password flip seen by its observer is already safe). A `tel` or `hidden` field flipped to `text` is never
// stamped by rrweb, so with `.bugsee-unmask` on the field (or `maskAllInputs:false`) its value and every later
// keystroke were recorded. The shared definition (`@bugsee/core`) calls all three types sensitive; this stamps
// the same attribute for every one of them.
//
// The observer is created BEFORE rrweb's (observers are notified in creation order, so a record both receive is
// stamped here first), and `drain()` stamps what is recorded but not yet delivered: the recorder calls it right
// before every recording it starts (a restart, a blackout's end), before a report-time flush, and on every event
// rrweb emits, which is where rrweb takes both its static-interval checkout and the adaptive one the provider asks
// for. The latch itself (the WeakSet and its one definition of "sensitive") is `@bugsee/core`'s; this only writes the
// mark replay's selectors already read. Masking stays fail-closed and un-switchable: nothing here can be turned off,
// and `.bugsee-show` is not an input opt-out in replay (an input is only ever un-masked by `.bugsee-unmask`, which the
// sensitive guard refuses).
//
// The stamp is a permanent write to the host page's DOM (the attribute stays for the page's life, as rrweb's own does for a password, and now also appears on `tel` / `hidden` fields); it is never removed on stop because the field stays sensitive.
//
// What the observer cannot see, the stamp reaches by the latch (`@bugsee/core`), which another source (the browser's document watch,
// running from launch, long before replay's lazy chunk) may already hold:
// (1) a reveal made before the provider started, or between a stop and the next start: every start scans the document (and the
//     roots below) for inputs the latch holds and stamps them BEFORE the first snapshot. A reveal nothing ever observed is not
//     in the latch: nothing can know it was a secret.
// (2) a MutationObserver does not cross a shadow root or a frame: the open shadow roots (and the same-origin frames the caller
//     opted in) found at start, and in every node added later, are observed with the same observer, and scanned the same way.
//     A CLOSED shadow root, a cross-origin frame and a root attached to an element long after it was added (nothing was added) are not reachable.
// (3) a flip made while the element was detached leaves no record for jsdom-like hosts: an input ADDED to the document that the latch
//     holds is stamped on the way in.
// A flip nothing observed and the latch never held stays unstamped.

/** The `MutationObserver` surface used. */
type StampRecord = TypeFlipRecord & ReplacementRecord;
interface StampObserver {
  observe(target: unknown, options: object): void;
  disconnect(): void;
  takeRecords(): readonly StampRecord[];
}
type StampObserverCtor = new (callback: (records: readonly StampRecord[]) => void) => StampObserver;

/** Test seams. Default the host `document` and `MutationObserver`. */
export interface SensitiveStampEnv {
  target?: object;
  observer?: StampObserverCtor;
}

export interface SensitiveStamp {
  /** Stamp every flip already recorded but not yet delivered. Never throws. */
  drain(): void;
  stop(): void;
}

const OPTIONS = {
  // `childList` too: a toggle that REPLACES the input hands its latch to the new one, which is stamped as well (#773)
  childList: true,
  attributes: true,
  attributeFilter: ['type'],
  attributeOldValue: true,
  subtree: true,
};
const INERT: SensitiveStamp = { drain: () => undefined, stop: () => undefined };

/** Is it stamped already? A node that cannot be read is NOT taken for stamped: the stamp is then attempted (fail closed). */
function isStamped(el: Element): boolean {
  try {
    return el.getAttribute(PASSWORD_STAMP_ATTRIBUTE) === 'true';
  } catch {
    return false;
  }
}

/** Write the stamp. A node that cannot be written costs only its own stamp (the latch already holds it; the stamp is rrweb-facing). */
function stamp(el: Element): void {
  try {
    if (!isStamped(el)) el.setAttribute(PASSWORD_STAMP_ATTRIBUTE, 'true');
  } catch {
    /* the latch already holds the node; the stamp is rrweb-facing only */
  }
}

/** The inputs under (or being) `node`. Never throws; a node that cannot be queried has none to offer. */
function inputsOf(node: unknown): Element[] {
  try {
    const found: Element[] = [];
    const el = node as Element;
    if (el.localName === 'input') found.push(el);
    return [...found, ...ArrayFrom((el.querySelectorAll?.('input') ?? []) as ArrayLike<Element>)];
  } catch {
    return [];
  }
}

/** Stamp the inputs under `node` that the latch holds (a reveal this observer was not running for, or never saw). */
function stampLatchedUnder(node: unknown): void {
  for (const el of inputsOf(node)) {
    try {
      if (isLatchedSensitiveInput(el)) stamp(el);
    } catch {
      /* an input that cannot be asked about costs only itself */
    }
  }
}

/** A document the observer cannot see into: the open shadow root of an element, or the document of a same-origin frame. */
function innerRootOf(el: unknown): object | undefined {
  try {
    const node = el as { shadowRoot?: object | null; contentDocument?: object | null };
    return node.shadowRoot ?? node.contentDocument ?? undefined;
  } catch {
    return undefined;
  }
}

/** How many elements of one added subtree are looked at for a root to observe (a bound on the work of one batch). */
const MAX_ROOT_SCAN = 2000;

/** The roots (shadow, frame) in `node` and under it, nested ones included. */
function rootsIn(node: unknown): object[] {
  const found: object[] = [];
  const direct = innerRootOf(node);
  if (direct !== undefined) found.push(direct);
  try {
    const all = ArrayFrom(
      ((node as Element).querySelectorAll?.('*') ?? []) as ArrayLike<Element>,
    ).slice(0, MAX_ROOT_SCAN);
    for (const el of all) {
      const root = innerRootOf(el);
      if (root !== undefined) found.push(root);
    }
  } catch {
    /* a node that cannot be queried has no roots to offer */
  }
  return found;
}

/** Stamp the target of a record whose old `type` was sensitive. A throwing node costs only its own stamp. */
function stampAll(records: readonly StampRecord[], reach: (root: object) => void): void {
  for (const record of ArrayFrom(records)) {
    try {
      if (latchSensitiveTypeFlip(record)) {
        (record.target as Element).setAttribute(PASSWORD_STAMP_ATTRIBUTE, 'true');
      }
    } catch {
      /* the latch already holds the node; the stamp is rrweb-facing only */
    }
    for (const added of ArrayFrom(record.addedNodes ?? [])) {
      stampLatchedUnder(added); // (3) a node that arrives carrying a latched input
      for (const root of rootsIn(added)) reach(root); // (2) a shadow root / frame that arrives
    }
  }
  // the inputs that replaced a secret field in this batch (#773): latched, and stamped so rrweb masks them as well
  for (const replacement of latchSensitiveReplacements(ArrayFrom(records))) {
    // Already stamped: no write. Every write is an attribute record for the other observers (the WebView source refreshes on it),
    // and a replacement is handed back on every call of its window.
    stamp(replacement as Element);
  }
}

/** Start stamping. Inert (never throws) on a host with no document or `MutationObserver`. */
export function installSensitiveStamp(env: SensitiveStampEnv = {}): SensitiveStamp {
  const target = env.target ?? (globalThis as { document?: object }).document;
  const Ctor =
    env.observer ?? (globalThis as { MutationObserver?: StampObserverCtor }).MutationObserver;
  if (target === undefined) return INERT;
  let observer: StampObserver;
  const reached = new WeakSet<object>();
  const reach = (root: object): void => {
    if (reached.has(root)) return;
    reached.add(root);
    try {
      observer.observe(root, OPTIONS);
    } catch {
      /* a root that cannot be observed stays as unreachable as before */
    }
    stampLatchedUnder(root); // (1)/(2) what was revealed in it before this observer was there
    for (const inner of rootsIn(root)) reach(inner);
  };
  const deliver = (records: readonly StampRecord[]): void => stampAll(records, reach);
  try {
    // A host without `MutationObserver` makes `Ctor` undefined: the `new` throws and lands in the catch below.
    observer = new (Ctor as StampObserverCtor)(deliver);
    observer.observe(target, OPTIONS);
  } catch {
    return INERT;
  }
  // (1) a reveal before this start, or since the last stop: the latch holds it, the page does not yet carry the stamp
  stampLatchedUnder(target);
  for (const root of rootsIn(target)) reach(root);
  return {
    drain() {
      try {
        deliver(observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained: delivered records still stamp */
      }
    },
    stop() {
      // `disconnect()` discards queued records: stamp the ones still pending first.
      try {
        deliver(observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained still gets disconnected */
      }
      observer.disconnect();
    },
  };
}
