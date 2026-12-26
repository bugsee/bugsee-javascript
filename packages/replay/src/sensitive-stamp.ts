import {
  latchSensitiveReplacements,
  latchSensitiveTypeFlip,
  PASSWORD_STAMP_ATTRIBUTE,
  type ReplacementRecord,
  type TypeFlipRecord,
  wasLatchedSensitiveInput,
} from '@bugsee/core';
import { ArrayFrom, ReflectApply } from '@bugsee/util';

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
//     opted in) found at start, at every restart (`rescan`) and in every node added later, are observed with the same observer and
//     scanned the same way; a frame is re-reached on each `load` (its document is replaced by navigation). Every element is looked at
//     (no bound: a bound is a fail-open). A root attached to an already-connected host
//     (a custom element upgraded later) is reached at `attachShadow`, which the stamp wraps while it runs (closed roots too,
//     when created after the install). NOT reachable: a closed root that existed before the install, and a cross-origin frame.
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
  /** Scan the document again for what the latch holds and for roots not reached yet (a restart's opening snapshot). Never throws. */
  rescan(): void;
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
const INERT: SensitiveStamp = {
  drain: () => undefined,
  rescan: () => undefined,
  stop: () => undefined,
};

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

/** Call `fn` with `node` and every element under it, by index (no array is built for a large subtree). Never throws. */
function eachElement(node: unknown, fn: (el: Element) => void): void {
  try {
    fn(node as Element);
    const all = (node as Element).querySelectorAll?.('*');
    if (all === undefined) return;
    for (let i = 0; i < all.length; i += 1) fn(all[i] as Element);
  } catch {
    /* a node that cannot be queried offers nothing more */
  }
}

/** Stamp the inputs under (or being) `node` that the latch holds: a reveal this observer was not running for, or never saw. */
function stampLatchedUnder(node: unknown): void {
  try {
    if ((node as Element).localName === 'input' && wasLatchedSensitiveInput(node))
      stamp(node as Element);
    const inputs = (node as Element).querySelectorAll?.('input');
    if (inputs === undefined) return;
    for (let i = 0; i < inputs.length; i += 1) {
      if (wasLatchedSensitiveInput(inputs[i])) stamp(inputs[i] as Element);
    }
  } catch {
    /* a node that cannot be queried costs only itself */
  }
}

/** Stamp the target of a record whose old `type` was sensitive. A throwing node costs only its own stamp. */
function stampAll(records: readonly StampRecord[], reachUnder: (node: unknown) => void): void {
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
      reachUnder(added); // (2) a shadow root / frame that arrives
    }
  }
  // the inputs that replaced a secret field in this batch (#773): latched, and stamped so rrweb masks them as well
  for (const replacement of latchSensitiveReplacements(ArrayFrom(records))) {
    // Already stamped: no write. Every write is an attribute record for the other observers (the WebView source refreshes on it),
    // and a replacement is handed back on every call of its window.
    stamp(replacement as Element);
  }
}

interface FrameLike {
  localName?: string;
  addEventListener?: (type: string, fn: () => void) => void;
  contentDocument?: object | null;
  shadowRoot?: object | null;
}

/** Wrap `Element.prototype.attachShadow` so every root created hands itself to `reach`. Returns the undo, or `undefined` where there is nothing to wrap. */
function patchAttachShadow(
  reach: (root: object) => void,
  alive: () => boolean,
): (() => void) | undefined {
  try {
    const proto = (globalThis as unknown as { Element?: { prototype?: Record<string, unknown> } })
      .Element?.prototype;
    const original = proto?.attachShadow;
    if (proto === undefined || typeof original !== 'function') return undefined;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const root = ReflectApply(original, this, args);
      if (alive() && typeof root === 'object' && root !== null) reach(root);
      return root;
    };
    proto.attachShadow = wrapped;
    // Put the original back only if nothing wrapped it since (rrweb's own patch sits on top of ours while it records).
    return () => {
      if (proto.attachShadow === wrapped) proto.attachShadow = original;
    };
  } catch {
    return undefined;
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
  const hooked = new WeakSet<object>();
  let active = true; // a listener or a patch that outlives stop() does nothing
  const reach = (root: object): void => {
    if (reached.has(root)) return;
    reached.add(root);
    try {
      observer.observe(root, OPTIONS);
    } catch {
      /* a root that cannot be observed stays as unreachable as before */
    }
    stampLatchedUnder(root);
    reachUnder(root);
  };
  /** The open shadow root or same-origin frame document of one element; a frame is also re-reached on each `load`. */
  const reachElement = (el: Element): void => {
    try {
      const node = el as FrameLike;
      const inner = node.shadowRoot ?? node.contentDocument ?? undefined;
      if (inner !== undefined) reach(inner);
      if (
        typeof node.addEventListener === 'function' &&
        (node.localName === 'iframe' || node.localName === 'frame') &&
        !hooked.has(node)
      ) {
        hooked.add(node);
        const onLoad = (): void => {
          if (!active) return;
          try {
            const doc = node.contentDocument;
            if (doc !== null && doc !== undefined) reach(doc);
          } catch {
            /* a frame that went cross-origin is not reachable */
          }
        };
        node.addEventListener('load', onLoad);
      }
    } catch {
      /* an element whose roots cannot be read costs only itself */
    }
  };
  const reachUnder = (node: unknown): void => eachElement(node, reachElement);
  const deliver = (records: readonly StampRecord[]): void => stampAll(records, reachUnder);
  try {
    // A host without `MutationObserver` makes `Ctor` undefined: the `new` throws and lands in the catch below.
    observer = new (Ctor as StampObserverCtor)(deliver);
    observer.observe(target, OPTIONS);
  } catch {
    return INERT;
  }
  // A shadow root attached to an element ALREADY in the page (a custom element upgraded when its lazy chunk defines it) is
  // no mutation: nothing delivers it. The stamp sees it the way rrweb does, at `attachShadow` (a closed root is returned to
  // its caller too). Only for the host's own document: a test seam with a stand-in target never touches the global.
  const restoreAttachShadow =
    env.target === undefined ? patchAttachShadow(reach, () => active) : undefined;
  const scan = (): void => {
    stampLatchedUnder(target);
    reachUnder(target);
  };
  scan(); // (1) a reveal before this start, or since the last stop: the latch holds it, the page does not yet carry the stamp
  return {
    drain() {
      try {
        deliver(observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained: delivered records still stamp */
      }
    },
    rescan: scan,
    stop() {
      // `disconnect()` discards queued records: stamp the ones still pending first.
      try {
        deliver(observer.takeRecords());
      } catch {
        /* a host observer that cannot be drained still gets disconnected */
      }
      active = false;
      restoreAttachShadow?.();
      observer.disconnect();
    },
  };
}
