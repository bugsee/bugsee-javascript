import {
  ArrayIsArray,
  MathMin,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  ReflectApply,
  ReflectGet,
  ReflectGetOwnPropertyDescriptor,
} from '@bugsee/util';
import { deref, isConnected, nodeType, queryAll, SetCtor } from './dom-reads';

// Shadow-root tracking for the obscuring source.
//
// `document.querySelectorAll` stops at a shadow boundary and a MutationObserver on the document never sees
// inside a shadow tree, so a secure field in a web component is invisible to the source — and, on the advanced
// path, legible in the native recording. Open roots are reachable through `element.shadowRoot`; CLOSED roots
// (and every root a page keeps to itself) are reachable only from the `attachShadow` call that made them.
// Hence an observation-only wrapper on `Element.prototype.attachShadow`, installed at document start.
//
// (Several copies of this module in one realm share one wrapper chain through the `CHAIN` property of the wrapper: a page can
// read it, and a page that forges it for its own replacement can stop us re-wrapping it. A page that can do that can also reach
// the native `attachShadow` by other means, so this is stated, not defended.)
//
// The wrapper must be invisible to the page: it returns exactly what the original returns, passes `this` and
// the arguments through untouched, throws what the original throws, and keeps the property's descriptor
// (enumerable / writable / configurable). It is a Proxy over the original function for that reason: `name`,
// `length`, the prototype chain and own properties are the original's. Two things a page CAN see, stated rather
// than hidden: `Function.prototype.toString` of any callable Proxy is `function () { [native code] }` (the
// original's own text is not reproducible without patching `Function.prototype.toString`, which is a bigger
// intrusion), and a replacement the page assigned later is swapped for a Proxy over it, so `proto.attachShadow
// === theirFunction` is false from then on. A page that REPLACES the property later (a polyfill assigning its own function) displaces it, so
// `ensure()` re-wraps whatever is there — it runs on every read of the roots. The residual hole, stated rather
// than hidden: a closed root created through a page's own replacement, in the gap before the next `ensure()`,
// is unobservable; so are closed roots for the whole session when the page defines `attachShadow` as an
// accessor (reported once through the error sink); so is a closed root created by declarative shadow DOM (`<template shadowrootmode>`),
// which involves no `attachShadow` call at all. Open roots in both cases are found through `shadowRoot`.

/** A node that can be queried: a document or a shadow root. */
export interface QueryRoot {
  querySelectorAll(selectors: string): ArrayLike<RectElement>;
  /** The focused element of THIS tree (document or shadow root). */
  readonly activeElement?: unknown;
  /** Present on a shadow root: the element it is attached to. */
  readonly host?: { readonly isConnected?: boolean; readonly shadowRoot?: unknown };
}
export interface RectElement {
  getBoundingClientRect(): { top: number; left: number; bottom: number; right: number };
  /** Lower-case tag name (`input`, `textarea`, …). */
  readonly localName?: string;
  readonly shadowRoot?: QueryRoot | null;
}
const STRONG_CAP = 2000;
const COMPACT_EVERY = 512;
const NONE = {};
/**
 * The key under which an `attachShadow` wrapper of ours lists the trackers (by identity) that wrapped it, itself and everything
 * it wraps. A realm can hold several copies of this module (the full bundle and the sub-frame script injected into the same
 * frame, or one script evaluated twice), each with its own tracker, and each re-wraps when the current function is not its own:
 * without a shared record they would wrap one another's wrapper on every read, a chain that grows until a call overflows the
 * stack and the page's web components break. A registered symbol, so the copies agree on it.
 */
const CHAIN = Symbol.for('@bugsee/webview:attachShadow-chain');
/** The most times ONE tracker re-wraps a replaced `attachShadow`: a bound, whatever a page does to defeat the chain check. */
const MAX_WRAPS = 64;
/** The deepest chain read: well past any real count of copies times wraps, and a bound on a forged `length`. */
const MAX_CHAIN = 256;
type RootListener = (root: QueryRoot) => void;
interface Ref {
  deref(): QueryRoot | undefined;
}

export interface ShadowTracker {
  /** The live, connected shadow roots known so far (never the document itself). */
  roots(): QueryRoot[];
  /** Every live root known, connected or not: what a source must OBSERVE (a root whose host is not in the page yet is still watched). */
  all(): QueryRoot[];
  /** Call `fn` synchronously for every root recorded from now on. Returns the unsubscribe. */
  subscribe(fn: RootListener): () => void;
  /** Record the OPEN roots at or under `node` (and, recursively, inside them). Never throws; false where not all could be read.
   *  `look` is told of `node` and every element under it, so a caller needs no second pass over them. */
  discover(node: unknown, look?: (element: unknown) => void): boolean;
  /** Re-wrap `attachShadow` when the page replaced our wrapper. Never throws. */
  ensure(): void;
}

export function createShadowTracker(opts: {
  /** The object that owns `attachShadow` (default `Element.prototype`). */
  proto?: object;
  onError?: (error: unknown) => void;
}): ShadowTracker {
  const { onError } = opts;
  const known = new WeakSet<object>();
  let refs: Ref[] = [];
  const listeners = new SetCtor<RootListener>();
  let wrapper: unknown;
  let installFailed = false;
  let wraps = 0;
  // original function -> the wrapper we made for it: a page that puts the SAME function back (a polyfill re-applied on every
  // route change, hot reload) gets our existing wrapper back, and costs nothing against MAX_WRAPS.
  const wrapped = new WeakMap<object, unknown>();
  let lastGetter: unknown = NONE;

  const safe = (fn: () => void): boolean => {
    try {
      fn();
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  };

  /** `filter` by index: a replaced one would forget roots without a throw. */
  const keep = (from: readonly Ref[], wanted: (ref: Ref) => boolean): Ref[] => {
    const out: Ref[] = [];
    for (let i = 0; i < from.length; i += 1) {
      if (wanted(from[i] as Ref)) {
        out[out.length] = from[i] as Ref;
      }
    }
    return out;
  };

  const add = (root: QueryRoot): void => {
    if (known.has(root)) {
      return;
    }
    known.add(root);
    const WeakRefCtor = (globalThis as { WeakRef?: new (v: QueryRoot) => Ref }).WeakRef;
    // Without WeakRef a strong reference is the only option; `roots()` still drops disconnected hosts' roots from the answer.
    // indexed: a no-op `push` would mark the root known and never hold it
    refs[refs.length] = WeakRefCtor !== undefined ? new WeakRefCtor(root) : { deref: () => root };
    if (refs.length % COMPACT_EVERY === 0) {
      // Dead refs are otherwise dropped only when a source reads `roots()`; with none running the list would grow with every
      // component a long session creates.
      refs = keep(refs, (r) => r.deref() !== undefined);
    }
    if (WeakRefCtor === undefined && refs.length > STRONG_CAP) {
      // No WeakRef: nothing else lets a discarded component's root go. Forget the OPEN roots whose host is out of the
      // document: `host.shadowRoot` finds them again. A CLOSED root cannot be found again, so it is never forgotten
      // (on those engines a session that discards closed-root components keeps them; masking wins over memory).
      refs = keep(refs, (r) => {
        const kept = r.deref();
        // A hostile page getter must not abort the add (the root would stay unobserved): unreadable = keep it.
        let recoverable = false;
        try {
          recoverable = kept?.host?.isConnected === false && kept.host.shadowRoot === kept;
        } catch (error) {
          onError?.(error);
        }
        if (recoverable && kept !== undefined) {
          known.delete(kept);
        }
        return !recoverable;
      });
    }
    for (const fn of listeners) {
      safe(() => fn(root));
    }
    discover(root);
  };

  function discover(node: unknown, look?: (element: unknown) => void): boolean {
    const own = safe(() => {
      const root = (node as RectElement | undefined)?.shadowRoot;
      if (root != null) {
        add(root);
      }
    });
    const under = safe(() => {
      look?.(node);
      // (an element is listed whatever its own `querySelectorAll` says: a page can take that away, not the pinned one)
      const all =
        ((node as { querySelectorAll?: object } | undefined)?.querySelectorAll ||
          (node != null && nodeType(node) === 1)) &&
        queryAll<RectElement>(node, '*');
      for (let i = 0; all && i < all.length; i++) {
        look?.(all[i]);
        const sr = (all[i] as RectElement).shadowRoot;
        if (sr != null) {
          add(sr);
        }
      }
    });
    return own && under;
  }

  // This tracker's identity in a wrapper chain (see CHAIN).
  const me = {};
  const wrap = (original: (...args: unknown[]) => unknown): unknown => {
    return new Proxy(original, {
      get(target, key, receiver): unknown {
        if (key === CHAIN) {
          // The chain is built with indexed reads and DEFINITIONS only (never `push`, a spread, or an assignment to a
          // missing index, which would run a setter a page put on `Array.prototype`), and read at most MAX_CHAIN deep (a
          // forged `length` must not make us loop): a page cannot make a membership test lie or hang. A function under us with a NON-CONFIGURABLE own
          // property at the key cannot be answered differently (a Proxy invariant): hand it out as it is.
          try {
            if (ReflectGetOwnPropertyDescriptor(target, CHAIN)?.configurable === false) {
              return ReflectGet(target, key, receiver);
            }
            const inner = (target as unknown as Record<symbol, unknown>)[CHAIN];
            const out: unknown[] = [];
            const put = (value: unknown): void => {
              ObjectDefineProperty(out, out.length, {
                value,
                writable: true,
                enumerable: true,
                configurable: true,
              });
            };
            // OUR entry goes FIRST: it is always inside the window `inChain` reads, whatever a page put in the chain (junk
            // entries are what gets cut, from the far end, never a tracker that wrapped later).
            put(me);
            if (ArrayIsArray(inner)) {
              const n = MathMin(inner.length, MAX_CHAIN - 1);
              for (let i = 0; i < n; i++) {
                put(inner[i]);
              }
            }
            return out;
          } catch {
            return [me]; // a hostile getter on what we wrap: its chain is unknown, ours still stands
          }
        }
        return ReflectGet(target, key, receiver);
      },
      apply(target, thisArg, args): unknown {
        const root = ReflectApply(target, thisArg, args) as unknown;
        if (typeof root === 'object' && root !== null) {
          safe(() => add(root as QueryRoot));
        }
        return root;
      },
    });
  };

  /** Whether `fn` is a wrapper chain that already contains this tracker. A hostile getter reads as "not in it". */
  const inChain = (fn: unknown): boolean => {
    if (typeof fn !== 'function') {
      return false;
    }
    try {
      const chain = (fn as unknown as Record<symbol, unknown>)[CHAIN];
      if (ArrayIsArray(chain)) {
        const n = MathMin(chain.length, MAX_CHAIN);
        for (let i = 0; i < n; i++) {
          if (chain[i] === me) {
            return true;
          }
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  const ensure = (): void => {
    if (installFailed) {
      return;
    }
    safe(() => {
      const proto =
        opts.proto ?? (globalThis as { Element?: { prototype?: object } }).Element?.prototype;
      if (proto === undefined) {
        return;
      }
      const d = ObjectGetOwnPropertyDescriptor(proto, 'attachShadow');
      if (d === undefined || (wrapper !== undefined && d.value === wrapper) || inChain(d.value)) {
        return; // no shadow DOM on this engine, or already ours (directly, or under another copy's wrapper)
      }
      if (typeof d.value !== 'function') {
        // A getter (or a non-function): there is nothing to wrap while it stays one. Keep looking — a lazy polyfill
        // turns it into a plain function later — and say so ONCE per distinct getter, and only when it does not
        // already hand out our own wrapper (a page that wrapped ours behind an accessor still lets roots through).
        const key = d.get ?? d.value;
        if (key !== lastGetter) {
          lastGetter = key;
          const handed = ((): unknown => {
            try {
              // A throwaway receiver: a lazy-binding getter that defines its result on `this` must not do it to the prototype.
              return d.get?.call(ObjectCreate(proto));
            } catch {
              return undefined;
            }
          })();
          if (wrapper === undefined || handed !== wrapper) {
            onError?.(
              new Error(
                'Bugsee: attachShadow is not a plain function property; closed shadow roots cannot be observed',
              ),
            );
          }
        }
        return;
      }
      const again = wrapped.get(d.value as object);
      if (again !== undefined) {
        try {
          ObjectDefineProperty(proto, 'attachShadow', { value: again });
          wrapper = again;
        } catch (error) {
          installFailed = true;
          onError?.(error);
        }
        return;
      }
      if (wraps >= MAX_WRAPS) {
        installFailed = true; // something keeps replacing it (or hides our wrapper from the check): stop, bounded
        onError?.(
          new Error(
            'Bugsee: attachShadow keeps being replaced; closed shadow roots are no longer observed',
          ),
        );
        return;
      }
      try {
        wraps += 1;
        const next = wrap(d.value as (...args: unknown[]) => unknown);
        // A partial descriptor changes only the value: enumerable / writable / configurable stay the page's.
        ObjectDefineProperty(proto, 'attachShadow', { value: next });
        wrapper = next;
        wrapped.set(d.value as object, next);
      } catch (error) {
        installFailed = true; // frozen prototype: give up quietly rather than retry on every read
        onError?.(error);
      }
    });
  };

  return {
    all(): QueryRoot[] {
      ensure();
      const out: QueryRoot[] = [];
      for (let i = 0; i < refs.length; i += 1) {
        const root = deref(refs[i]) as QueryRoot | undefined;
        if (root !== undefined) {
          out[out.length] = root;
        }
      }
      return out;
    },
    roots(): QueryRoot[] {
      ensure();
      const live: Ref[] = [];
      const out: QueryRoot[] = [];
      for (let i = 0; i < refs.length; i += 1) {
        const ref = refs[i] as Ref;
        const root = deref(ref) as QueryRoot | undefined;
        if (root === undefined) {
          continue;
        }
        live[live.length] = ref;
        const host = root.host;
        if (host === undefined || isConnected(host) !== false) {
          out[out.length] = root;
        }
      }
      refs = live;
      return out;
    },
    subscribe(fn): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    discover,
    ensure,
  };
}

let sink: ((error: unknown) => void) | undefined;
// True between a stopped client's `clearShadowErrorSink` and the next `setShadowErrorSink`: failures then are dropped, not
// buffered, so they are never replayed into an unrelated later session.
let released = false;
// The tracker is installed when the bundle is evaluated, before `launch()` can name a sink: failures in that window are
// kept (a few) and replayed when the sink is first set.
const early: unknown[] = [];
/** Where the per-realm tracker reports a failure (a wrapper that could not be installed, a hostile getter, a throwing
 *  subscriber). Set by `launch()`; before that the failures are held and replayed. */
export function setShadowErrorSink(fn: ((error: unknown) => void) | undefined): void {
  sink = fn;
  released = false;
  if (fn !== undefined) {
    for (const error of early.splice(0)) {
      fn(error);
    }
  }
}

/** Drop the sink if it is still `fn` (a stopped client must not keep receiving the tracker's reports). `fn` may be undefined
 *  (a client launched without `onError`): its failures were buffered, and must not reach a later session either. */
export function clearShadowErrorSink(fn: ((error: unknown) => void) | undefined): void {
  if (sink === fn) {
    sink = undefined;
    released = true;
    early.length = 0;
  }
}

let shared: ShadowTracker | undefined;
/** The per-realm tracker over the real `Element.prototype`, installed on first use (idempotent). */
export function getShadowTracker(): ShadowTracker {
  if (shared === undefined) {
    shared = createShadowTracker({
      onError: (error) => {
        if (sink !== undefined) {
          sink(error);
        } else if (!released && early.length < 5) {
          early.push(error);
        }
      },
    });
    shared.ensure();
  }
  return shared;
}
