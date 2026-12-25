import {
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
// KNOWN RESIDUALS (stated, not hidden): a flip this observer never sees is not stamped. (1) It observes the DOCUMENT
// tree; a MutationObserver does not cross a shadow root, so a `tel` / `hidden` flip inside an open shadow root, or
// inside a same-origin iframe a caller opted in with `.bugsee-show`, is not stamped (rrweb itself stamps a password
// flip there). (2) It only sees flips while it runs: one made before the provider started (replay loads lazily), or
// between a stop and the next start, is not stamped, for ANY sensitive type, `password` included (no rrweb observer
// ran then either), whether or not another source latched the field. (3) A flip made while the element is detached
// from the document produces no record for either observer, so the re-inserted field is serialised unstamped.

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

/** Stamp the target of a record whose old `type` was sensitive. A throwing node costs only its own stamp. */
function stampAll(records: readonly StampRecord[]): void {
  for (const record of ArrayFrom(records)) {
    try {
      if (latchSensitiveTypeFlip(record)) {
        (record.target as Element).setAttribute(PASSWORD_STAMP_ATTRIBUTE, 'true');
      }
    } catch {
      /* the latch already holds the node; the stamp is rrweb-facing only */
    }
  }
  // the inputs that replaced a secret field in this batch (#773): latched, and stamped so rrweb masks them as well
  for (const replacement of latchSensitiveReplacements(ArrayFrom(records))) {
    try {
      // Already stamped: no write. Every write is an attribute record for the other observers (the WebView source refreshes on it),
      // and a replacement is handed back on every call of its window.
      if (!isStamped(replacement as Element)) {
        (replacement as Element).setAttribute(PASSWORD_STAMP_ATTRIBUTE, 'true');
      }
    } catch {
      /* the latch already holds the node; the stamp is rrweb-facing only */
    }
  }
}

/** Start stamping. Inert (never throws) on a host with no document or `MutationObserver`. */
export function installSensitiveStamp(env: SensitiveStampEnv = {}): SensitiveStamp {
  const target = env.target ?? (globalThis as { document?: object }).document;
  const Ctor =
    env.observer ?? (globalThis as { MutationObserver?: StampObserverCtor }).MutationObserver;
  if (target === undefined) return INERT;
  let observer: StampObserver;
  try {
    // A host without `MutationObserver` makes `Ctor` undefined: the `new` throws and lands in the catch below.
    observer = new (Ctor as StampObserverCtor)(stampAll);
    observer.observe(target, OPTIONS);
  } catch {
    return INERT;
  }
  return {
    drain() {
      try {
        stampAll(observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained: delivered records still stamp */
      }
    },
    stop() {
      // `disconnect()` discards queued records: stamp the ones still pending first.
      try {
        stampAll(observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained still gets disconnected */
      }
      observer.disconnect();
    },
  };
}
