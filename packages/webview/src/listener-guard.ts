import { neverThrow } from '@bugsee/core';
import {
  ObjectDefineProperty,
  ObjectFreeze,
  ObjectGetOwnPropertyDescriptor,
  ReflectApply,
  ReflectDeleteProperty,
} from '@bugsee/util';

// `document.open()` (and a `document.write()` on a document that already finished loading, which runs the same algorithm) ERASES every
// event listener on the document, its nodes AND the window (HTML spec, "document open steps"). The bundle's own listeners on `window` /
// `document` (focus + keyboard hiding, input capture, error / unhandledrejection detection, pagehide, visibility, the composer's `message` and
// `load` ...) would silently die while everything else (observers, wrapped fetch, the bridge) lives on: a password field written by the page after
// `document.open()` is still masked but its keyboard is no longer hidden in the recording.
//
// This guard records the registrations the SDK itself makes on `window` and `document` while a launch runs (`begin` .. `end`: a synchronous
// window in which only SDK code executes) and re-adds them whenever the page rewrites its document. A rewrite is noticed by wrapping the document's
// `open`/`write`/`writeln`/`close` and PROBING afterwards: a sentinel listener that no longer fires means the listeners are gone. It does not
// depend on the document-start script being run again (Chromium/Android do not), and a second evaluation of the bundle (WebKit re-runs the script)
// reaches it through the {@link REARM_MARKER}.
//
// Known limits: a listener the SDK attaches to the window or document AFTER `end()` (a runtime option toggle) is not recorded; a listener the SDK
// REMOVES after `end()` (a capture switch turned off) is still re-added by a later rewrite until `dispose()`: the removal is not tracked, because a
// remove wrapper that outlived the launch would pin the `removeEventListener` of launch time and skip anything patched onto the prototype later.

/** The non-configurable window property through which a second copy of the bundle finds the running one (see {@link findRunningGuard}). */
export const REARM_MARKER = '__bugsee_guard';

const PROBE = '__bugsee_alive__';

type Fn = (...args: unknown[]) => unknown;

interface EventTargetLike {
  addEventListener?: Fn;
  removeEventListener?: Fn;
  dispatchEvent?: Fn;
  Event?: new (type: string) => unknown;
  [key: string]: unknown;
}

interface Record_ {
  readonly target: EventTargetLike;
  readonly type: unknown;
  readonly listener: unknown;
  readonly options: unknown;
}

/** What the running copy exposes to a second copy of the bundle in the same window. */
export interface GuardHandle {
  /** `false` once the owning launch stopped: the marker then proves nothing and the new copy runs its own launch. */
  readonly alive: () => boolean;
  /** Re-attach the owning launch's listeners (idempotent). */
  readonly rearm: () => void;
  /**
   * Retire the owning copy's guard AND composer (a no-op when nothing live backs it). A newer copy calls this only AFTER its own composer and guard run, so
   * there is no moment without masking; the retired copy's `alive` turns false.
   */
  readonly supersede: () => void;
  /** Hand the marker over to a newer copy: later copies find, re-arm and supersede THAT copy. */
  readonly adopt: (entry: GuardEntry) => void;
}

/** What one copy of the bundle exposes through the marker while it is the running one. */
export interface GuardEntry {
  readonly alive: () => boolean;
  readonly rearm: () => void;
  readonly supersede: () => void;
}

export interface ListenerGuard {
  /** Start recording the SDK's registrations on `window` and `document`. */
  begin(): void;
  /** Stop recording (the registrations made meanwhile stay recorded and live). Idempotent. */
  end(): void;
  /** Re-attach every recorded listener. Idempotent: re-adding a listener that is still attached is a no-op in the DOM. */
  rearm(): void;
  /** Stop watching the document and forget the records (the SDK removed its own listeners itself). Idempotent. */
  dispose(): void;
}

const isFn = (value: unknown): value is Fn => typeof value === 'function';

const sameCapture = (a: unknown, b: unknown): boolean => captureOf(a) === captureOf(b);
const captureOf = (options: unknown): boolean =>
  options === true ||
  (typeof options === 'object' &&
    options !== null &&
    (options as { capture?: unknown }).capture === true);

/** A holder `launch` shares with a second copy: the module's current guard, swapped as launches come and go. */
const HOLDER: {
  current: ListenerGuard | undefined;
  alive: boolean;
  retire: (() => void) | undefined;
} = {
  current: undefined,
  alive: false,
  retire: undefined,
};
/** This copy's entry in the marker: its own holder, read live. */
const ENTRY: GuardEntry = ObjectFreeze({
  alive: () => HOLDER.alive,
  rearm: () => HOLDER.current?.rearm(),
  supersede: () => HOLDER.retire?.(),
});

export function createListenerGuard(
  win: EventTargetLike | undefined,
  doc: (EventTargetLike & Record<string, unknown>) | undefined,
  onError?: (error: unknown) => void,
): ListenerGuard {
  const targets: EventTargetLike[] = [];
  // Reading a member of a host object can throw (a hostile page, a revoked proxy): such a target is simply not guarded.
  const listens = (target: EventTargetLike | undefined): boolean =>
    target !== undefined && neverThrow(() => isFn(target.addEventListener), onError) === true;
  if (listens(win)) {
    targets[targets.length] = win as EventTargetLike;
  }
  if (listens(doc)) {
    targets[targets.length] = doc as EventTargetLike;
  }
  const sentinels = new Map<EventTargetLike, () => void>();
  let records: Record_[] = [];
  let recording = false;
  let disposed = false;
  const originals = new Map<
    EventTargetLike,
    {
      add: Fn;
      remove: Fn | undefined;
      own: { add?: PropertyDescriptor; remove?: PropertyDescriptor };
    }
  >();
  const docOwn: Record<string, PropertyDescriptor | undefined> = {};
  const docWrappers: Record<string, unknown> = {};
  let docWrapped = false;
  const hits = new Map<EventTargetLike, boolean>();

  const add = (
    target: EventTargetLike,
    type: unknown,
    listener: unknown,
    options: unknown,
  ): void => {
    const orig = originals.get(target)?.add ?? (target.addEventListener as Fn);
    ReflectApply(
      orig,
      target,
      options === undefined ? [type, listener] : [type, listener, options],
    );
  };

  const replay = (target: EventTargetLike): void => {
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i] as Record_;
      if (rec.target === target) {
        neverThrow(() => add(target, rec.type, rec.listener, rec.options), onError);
      }
    }
  };

  const restore = (
    target: EventTargetLike,
    name: 'addEventListener' | 'removeEventListener',
    saved: PropertyDescriptor | undefined,
  ): void => {
    if (saved !== undefined) {
      ObjectDefineProperty(target, name, saved);
    } else {
      ReflectDeleteProperty(target, name);
    }
  };

  const probe = (target: EventTargetLike): void => {
    hits.set(target, false);
    // Anything that goes wrong while asking (a replaced `Event`, a `dispatchEvent` that throws) counts as "not heard": the listeners are
    // re-added anyway, which is idempotent when they were still there.
    const heard =
      neverThrow(() => {
        const Ctor = (win as EventTargetLike | undefined)?.Event;
        if (!isFn(target.dispatchEvent) || typeof Ctor !== 'function') {
          return false;
        }
        target.dispatchEvent(new Ctor(PROBE));
        return hits.get(target) === true;
      }, onError) === true;
    if (!heard) {
      replay(target);
    }
  };

  const check = (): void => {
    if (disposed) {
      return;
    }
    for (const target of targets) {
      neverThrow(() => probe(target), onError);
    }
  };

  const rearm = (): void => {
    if (disposed) {
      return;
    }
    for (const target of targets) {
      replay(target);
    }
  };

  const wrapDocument = (): void => {
    if (doc === undefined || docWrapped) {
      return;
    }
    docWrapped = true;
    for (const name of ['open', 'write', 'writeln', 'close'] as const) {
      const orig = doc[name];
      if (!isFn(orig)) {
        continue;
      }
      docOwn[name] = ObjectGetOwnPropertyDescriptor(doc, name);
      const wrapper = function (this: unknown, ...args: unknown[]): unknown {
        try {
          return ReflectApply(orig, this, args);
        } finally {
          check();
        }
      };
      docWrappers[name] = wrapper;
      neverThrow(
        () =>
          ObjectDefineProperty(doc, name, {
            value: wrapper,
            writable: true,
            configurable: true,
            enumerable: false,
          }),
        onError,
      );
    }
  };

  const unwrapDocument = (): void => {
    if (doc === undefined || !docWrapped) {
      return;
    }
    docWrapped = false;
    for (const name of ['open', 'write', 'writeln', 'close']) {
      const saved = docOwn[name];
      // Only while the property is still OUR wrapper: a page library that replaced it afterwards keeps its own.
      if (name in docOwn && doc[name] === docWrappers[name]) {
        neverThrow(
          () =>
            saved !== undefined
              ? ObjectDefineProperty(doc, name, saved)
              : ReflectDeleteProperty(doc, name),
          onError,
        );
      }
    }
  };

  const attach = (target: EventTargetLike): void => {
    const addOwn = ObjectGetOwnPropertyDescriptor(target, 'addEventListener');
    const removeOwn = ObjectGetOwnPropertyDescriptor(target, 'removeEventListener');
    const add = target.addEventListener as Fn;
    const remove = isFn(target.removeEventListener) ? target.removeEventListener : undefined;
    originals.set(target, {
      add,
      remove,
      own: {
        ...(addOwn !== undefined ? { add: addOwn } : {}),
        ...(removeOwn !== undefined ? { remove: removeOwn } : {}),
      },
    });
    target.addEventListener = function (this: unknown, ...args: unknown[]): unknown {
      if (isFn(args[1]) || (typeof args[1] === 'object' && args[1] !== null)) {
        records[records.length] = { target, type: args[0], listener: args[1], options: args[2] };
      }
      return ReflectApply(add, this, args);
    };
    if (remove !== undefined) {
      target.removeEventListener = function (this: unknown, ...args: unknown[]): unknown {
        records = records.filter(
          (r) =>
            !(
              r.target === target &&
              r.type === args[0] &&
              r.listener === args[1] &&
              sameCapture(r.options, args[2])
            ),
        );
        return ReflectApply(remove, this, args);
      };
    }
    // the sentinel: recorded like any other listener, so `replay` brings it back with the rest
    const sentinel = (): void => {
      hits.set(target, true);
    };
    sentinels.set(target, sentinel);
    target.addEventListener(PROBE, sentinel);
  };

  // The rewrite is also noticed from the DOM side, so a page that wraps (or replaces) `document.open` itself, and so bypasses the wrappers
  // above, cannot hide it: `document.open()` removes the document's children, and a MutationObserver (which survives it) sees that.
  let observer: { disconnect(): void } | undefined;
  const observeDocument = (): void => {
    const Observer = (
      win as
        | {
            MutationObserver?: new (
              cb: () => void,
            ) => { observe(n: unknown, o: unknown): void; disconnect(): void };
          }
        | undefined
    )?.MutationObserver;
    if (doc === undefined || typeof Observer !== 'function' || observer !== undefined) {
      return;
    }
    const made = new Observer(check);
    made.observe(doc, { childList: true });
    observer = made;
  };

  const guard: ListenerGuard = {
    begin(): void {
      if (recording || disposed) {
        return;
      }
      recording = true;
      for (const target of targets) {
        neverThrow(() => attach(target), onError);
      }
      neverThrow(wrapDocument, onError);
      neverThrow(observeDocument, onError);
      // Safety net: `launch` is synchronous, so a guard still recording at the next microtask belongs to a launch that threw before `end()`:
      // nothing will ever stop it, so it is torn down whole (wrappers, observer, records).
      neverThrow(
        () =>
          (globalThis as { queueMicrotask?: (cb: () => void) => void }).queueMicrotask?.(() => {
            if (recording) {
              guard.dispose();
            }
          }),
        onError,
      );
    },
    end(): void {
      if (!recording) {
        return;
      }
      recording = false;
      for (const target of targets) {
        const saved = originals.get(target);
        if (saved === undefined) {
          continue;
        }
        // Both wrappers go: a wrapper that outlived the launch would pin the `removeEventListener` of launch time and skip anything patched onto
        // the prototype later (zone.js), and stay visible to the page for the whole session.
        neverThrow(() => {
          restore(target, 'addEventListener', saved.own.add);
          if (saved.remove !== undefined) {
            restore(target, 'removeEventListener', saved.own.remove);
          }
        }, onError);
      }
    },
    rearm,
    dispose(): void {
      if (disposed) {
        return;
      }
      guard.end();
      disposed = true;
      unwrapDocument();
      neverThrow(() => observer?.disconnect(), onError);
      observer = undefined;
      for (const [target, sentinel] of sentinels) {
        const remove = originals.get(target)?.remove;
        if (remove !== undefined) {
          neverThrow(() => ReflectApply(remove, target, [PROBE, sentinel]), onError);
        }
      }
      sentinels.clear();
      records = [];
    },
  };
  return guard;
}

/**
 * Publish this launch's guard to a second copy of the bundle in the same window: a NON-CONFIGURABLE, non-writable property, so a page
 * cannot swap it afterwards (the same rule as `__bugsee_bridge`). The holder is the module's; it follows launches and stops of this copy.
 */
export function publishGuard(
  win: object | undefined,
  guard: ListenerGuard,
  retire?: () => void,
): void {
  HOLDER.current = guard;
  HOLDER.alive = true;
  HOLDER.retire = retire;
  if (win === undefined) {
    return;
  }
  neverThrow(() => {
    const existing = ObjectGetOwnPropertyDescriptor(win, REARM_MARKER);
    if (existing === undefined) {
      // The first copy defines the marker; it delegates to a slot a later copy takes over with `adopt` (the property itself cannot be redefined).
      let slot: GuardEntry = ENTRY;
      const handle: GuardHandle = {
        alive: () => slot.alive(),
        rearm: () => slot.rearm(),
        supersede: () => slot.supersede(),
        adopt: (entry) => {
          if (isFn(entry?.alive) && isFn(entry.rearm) && isFn(entry.supersede)) {
            slot = entry;
          }
        },
      };
      ObjectDefineProperty(win, REARM_MARKER, {
        value: ObjectFreeze(handle),
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } else if (existing.value !== undefined && existing.value !== null) {
      // A later copy: it was found alive, started its own launch and superseded the older one; now it is the one later copies find.
      const handle = existing.value as { adopt?: unknown };
      if (isFn(handle.adopt)) {
        handle.adopt(ENTRY);
      }
    }
  }, undefined);
}

/** The launch that owns this copy's guard stopped: a second copy no longer finds a running one here. */
export function retireGuard(guard: ListenerGuard): void {
  if (HOLDER.current === guard) {
    HOLDER.current = undefined;
    HOLDER.alive = false;
    HOLDER.retire = undefined;
  }
}

/** The running guard another copy of the bundle published on this window, if it is still alive. */
export function findRunningGuard(win: object | undefined): GuardHandle | undefined {
  if (win === undefined) {
    return undefined;
  }
  return neverThrow(() => {
    const handle = (win as { [REARM_MARKER]?: GuardHandle })[REARM_MARKER];
    return handle !== undefined &&
      handle !== null &&
      isFn(handle.alive) &&
      isFn(handle.rearm) &&
      isFn(handle.supersede) &&
      handle.alive()
      ? handle
      : undefined;
  }, undefined);
}
