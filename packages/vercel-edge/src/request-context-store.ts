import {
  type AttributeValue,
  type ContextProvider,
  type RequestContext,
  settableAttribute,
} from '@bugsee/core';
import { readCallerOptions } from '@bugsee/util';

// The EDGE request-context binding — the portable, run()-ONLY counterpart to node's AsyncLocalStorage store
// It realizes the core ContextProvider seam so each request's context
// follows its async chain and stays isolated across concurrent requests in one isolate. Two reasons it can't
// reuse the node store: (1) node statically `import`s `node:async_hooks` (breaks an edge bundle); (2) the
// WinterCG/Workers AsyncLocalStorage subset has **no `enterWith()`** (nor `disable()`), so this store is
// `run()`-scoped only. It probes `globalThis.AsyncLocalStorage` (built-in on Vercel Edge; on Cloudflare it
// needs the `nodejs_compat`/`nodejs_als` flag) and DEGRADES to a single-slot store + a one-time warning when
// it's absent — NEVER throwing at import (a missing ACS must not crash the SDK).

/** The run()-scoped async store subset we use (WinterCG/Workers AsyncLocalStorage — NO enterWith/disable). */
export interface RunScopedStore<T> {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
}

/** Minimal diagnostic-logger surface (the launch passes its `debug` logger). */
export interface EdgeContextStoreLogger {
  warnOnce(message: string): void;
}

/** The edge context store: the core ContextProvider + a `run()` opener + the per-context mutators (no
 *  `enterWith` — unavailable on the edge ALS subset; the fetch-handler wrapper opens contexts via `run`). */
export interface EdgeRequestContextStore extends ContextProvider {
  /** Run `fn` with `context` active for its (a)synchronous call-chain. */
  run<T>(context: RequestContext, fn: () => T): T;
  /** Set the end-user identity on the active context (no-op when none is open). */
  setUser(user: string): void;
  /** Set a custom attribute on the active context (no-op when none is open). */
  setAttribute(key: string, value: AttributeValue): void;
  /** Set the active W3C trace on the active context (no-op when none is open). */
  setTrace(trace: { traceId: string; spanId: string; sampled: boolean }): void;
}

const ALS_UNAVAILABLE_WARNING =
  'AsyncLocalStorage unavailable; per-request context isolation across awaits will not work. ' +
  'Pass one explicitly: launch(token, { asyncLocalStorage: new AsyncLocalStorage() }) — on Cloudflare ' +
  'import it from "node:async_hooks" (with the "nodejs_compat" flag); globalThis.AsyncLocalStorage does ' +
  'NOT exist on workerd under any flag.';

/** A single-slot fallback: a plain variable with save/restore around `run`. No cross-await isolation (a
 *  concurrent request can transiently observe another's context between awaits) — hence the one-time warning. */
function createSingleSlotStore<T>(): RunScopedStore<T> {
  let slot: T | undefined;
  return {
    getStore: () => slot,
    run(store, fn) {
      const prev = slot;
      slot = store;
      try {
        return fn();
      } finally {
        slot = prev;
      }
    },
  };
}

/** Probe `globalThis.AsyncLocalStorage`; construct one if present (run()-only is all we use), else degrade to
 *  the single-slot fallback + warn once. Never throws (a throwing constructor degrades too). */
function probeRunScopedStore<T>(logger?: EdgeContextStoreLogger): RunScopedStore<T> {
  const ALS = (globalThis as { AsyncLocalStorage?: new () => RunScopedStore<T> }).AsyncLocalStorage;
  if (ALS !== undefined) {
    try {
      return new ALS();
    } catch {
      // a present-but-unusable constructor (e.g. compat flag missing) — degrade below
    }
  }
  logger?.warnOnce(ALS_UNAVAILABLE_WARNING);
  return createSingleSlotStore<T>();
}

export interface EdgeRequestContextStoreOptions {
  /** Diagnostic logger for the one-time "ALS unavailable" warning. */
  logger?: EdgeContextStoreLogger;
  /** The run()-scoped backing store. Default: probe `globalThis.AsyncLocalStorage` / single-slot fallback. */
  storage?: RunScopedStore<RequestContext>;
  /**
   * Told ONCE per store when a `setAttribute` write is DROPPED because the context object itself refuses it (frozen / sealed / a
   * hostile Proxy). Absent → the drop is silent. A throwing sink is contained. (The node store's, mirrored: round 20.)
   */
  onError?: (error: unknown) => void;
}

/** The entries of `attributes` that can still be read; nothing when it is not an object or cannot be read. */
function readableEntries(attributes: unknown): Record<string, AttributeValue> {
  if (typeof attributes !== 'object' || attributes === null) {
    return {};
  }
  try {
    return { ...(attributes as Record<string, AttributeValue>) };
  } catch {
    return {}; // a revoked Proxy, a throwing getter: nothing readable survives
  }
}

export function createEdgeRequestContextStore(
  givenOptions: EdgeRequestContextStoreOptions = {},
): EdgeRequestContextStore {
  // Read ONCE, guarded (review round 19, item 6): a hostile options argument is ignored (this store has no `onError` to tell).
  const options = readCallerOptions<EdgeRequestContextStoreOptions>(
    'createEdgeRequestContextStore',
    givenOptions,
    ['storage', 'logger', 'onError'],
  );
  const storage = options.storage ?? probeRunScopedStore<RequestContext>(options.logger);
  // The context object belongs to the application (`runInEdgeContext` installs the very `attributes` object it was given), which may
  // freeze it or replace `attributes` with anything. setAttribute must NEVER throw into the app (round 20, the node store's round-19
  // fix mirrored): a refused write is dropped and told once.
  let warned = false;
  const tell = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // A broken sink must never become the request's outcome.
    }
  };
  const write = (mutate: () => void): void => {
    try {
      mutate();
    } catch (error) {
      if (warned) return;
      warned = true;
      tell(error);
    }
  };
  // Round 22 (the node store's, mirrored): a value the manifest would leave out is refused when it is set, as the global setAttribute
  // refuses it, and told once: written, it replaced the previous request value and the GLOBAL value showed through in the report.
  let refusalTold = false;
  return {
    getCurrent: () => storage.getStore(),
    run: (context, fn) => storage.run(context, fn),
    setUser(user) {
      const current = storage.getStore();
      if (current !== undefined) {
        current.user = user;
      }
    },
    setAttribute(key, value) {
      const current = storage.getStore();
      if (current === undefined) {
        return;
      }
      const settable = settableAttribute(value);
      if ('refused' in settable) {
        if (!refusalTold) {
          refusalTold = true;
          tell(new Error(settable.refused));
        }
        return;
      }
      const kept = settable.kept;
      write(() => {
        const attributes: unknown = current.attributes;
        if (typeof attributes === 'object' && attributes !== null) {
          try {
            (attributes as Record<string, AttributeValue>)[key] = kept;
            return;
          } catch {
            // frozen, a revoked Proxy, a refusing trap: the store takes over below
          }
        }
        // Absent or unwritable (a primitive, frozen, revoked): the store installs its OWN map — the entries that can still be read,
        // plus this one. Only a context that refuses the assignment drops the write.
        current.attributes = { ...readableEntries(attributes), [key]: kept };
      });
    },
    setTrace(trace) {
      const current = storage.getStore();
      if (current !== undefined) {
        current.trace = trace;
      }
    },
  };
}
