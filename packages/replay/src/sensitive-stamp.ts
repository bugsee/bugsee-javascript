import {
  latchSensitiveTypeFlip,
  PASSWORD_STAMP_ATTRIBUTE,
  type TypeFlipRecord,
} from '@bugsee/core';
import { ArrayFrom } from '@bugsee/util';

// The SDK-side half of the show-password latch for replay (#770).
//
// rrweb remembers that a field WAS sensitive by stamping `data-rr-is-password` when its own MutationObserver sees
// the `type` flip, and the masking config honours that stamp (`SENSITIVE_INPUT_MATCHERS`). The vendored fork does
// this ONLY when the old type was `password` (it also drains its own observer before every snapshot it takes, so a
// password flip is already safe). A `tel` or `hidden` field flipped to `text` is never stamped by rrweb, so with
// `.bugsee-unmask` on the field (or `maskAllInputs:false`) its value and every later keystroke were recorded.
// The shared definition (`@bugsee/core`) calls all three types sensitive; this stamps the same attribute for every
// one of them.
//
// The observer is created BEFORE rrweb's (observers are notified in creation order, so a record both receive is
// stamped here first), and `drain()` stamps what is recorded but not yet delivered: the recorder calls it right
// before every snapshot it starts (a restart, an adaptive checkout, a report flush) and on every event rrweb
// emits, which is also where rrweb takes its own static-interval checkout. The latch itself (the WeakSet and its
// one definition of "sensitive") is `@bugsee/core`'s; this only writes the mark replay's selectors already read.
// Masking stays fail-closed and un-switchable: nothing here can be turned off, and `.bugsee-show` is not an input
// opt-out in replay (an input is only ever un-masked by `.bugsee-unmask`, which the sensitive guard refuses).
//
// KNOWN RESIDUALS (stated, not hidden), each a `tel` / `hidden` flip this observer never sees (rrweb itself stamps
// a password flip in all of them): (1) it observes the DOCUMENT tree; a MutationObserver does not cross a shadow
// root, so a flip inside an open shadow root is not stamped, nor one inside a same-origin iframe a caller opted
// in with `.bugsee-show`. (2) It only sees flips while it runs: one made before the provider started (replay loads
// lazily), or between a stop and the next start, is not stamped, whether or not another source latched the field.

/** The `MutationObserver` surface used. */
interface StampObserver {
  observe(target: unknown, options: object): void;
  disconnect(): void;
  takeRecords(): readonly TypeFlipRecord[];
}
type StampObserverCtor = new (
  callback: (records: readonly TypeFlipRecord[]) => void,
) => StampObserver;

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
  attributes: true,
  attributeFilter: ['type'],
  attributeOldValue: true,
  subtree: true,
};
const INERT: SensitiveStamp = { drain: () => undefined, stop: () => undefined };

/** Stamp the target of a record whose old `type` was sensitive. A throwing node costs only its own stamp. */
function stampAll(records: readonly TypeFlipRecord[]): void {
  for (const record of ArrayFrom(records)) {
    try {
      if (latchSensitiveTypeFlip(record)) {
        (record.target as Element).setAttribute(PASSWORD_STAMP_ATTRIBUTE, 'true');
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
      observer.disconnect();
    },
  };
}
