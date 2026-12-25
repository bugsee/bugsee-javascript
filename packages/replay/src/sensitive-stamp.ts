import {
  latchSensitiveTypeFlip,
  PASSWORD_STAMP_ATTRIBUTE,
  type TypeFlipRecord,
} from '@bugsee/core';
import { ArrayFrom } from '@bugsee/util';

// The SDK-side half of the show-password latch for replay (#770).
//
// rrweb remembers that a field WAS a password by stamping `data-rr-is-password` when its own MutationObserver
// delivers the `type` flip, and the masking config honours that stamp (`SENSITIVE_INPUT_MATCHERS`). But the
// stamp lands only when rrweb's callback runs, so a full snapshot taken before it (a checkout, a mutation
// storm, a report-time restart) sees `type=text`, and with `.bugsee-unmask` on the field serialised the
// plaintext. That was the KNOWN RESIDUAL in `masking.integration.test.ts`.
//
// This stamps the same attribute from an observer created BEFORE rrweb's (observers are notified in creation
// order, so a record both receive is stamped here first), and `drain()` stamps what is recorded but not yet
// delivered; the recorder calls it right before every snapshot it starts. The latch itself (the WeakSet and its
// one definition of "sensitive") is `@bugsee/core`'s; this only writes the mark replay's selectors already read.
// Masking stays fail-closed and un-switchable: nothing here can be turned off, and `.bugsee-show` is not an input
// opt-out in replay (an input is only ever un-masked by `.bugsee-unmask`, which the sensitive guard refuses).
//
// KNOWN RESIDUALS (stated, not hidden): (1) it observes the DOCUMENT tree; a MutationObserver does not cross a shadow
// root, so a `tel` / `hidden` field flipped to `text` inside an open shadow root is not stamped (rrweb itself stamps a
// password flip there). (2) It can only stamp what it observes while a recording runs: a field latched earlier by
// the browser sources and flipped before replay started (replay loads lazily) is not stamped by it.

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
