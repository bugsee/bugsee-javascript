import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type AttributeValue,
  type ContextProvider,
  type RequestContext,
  serviceToken,
  settableAttribute,
} from '@bugsee/core';

// The Node request-context binding. It realizes the core
// ContextProvider seam over `AsyncLocalStorage`, so each request's context follows its async call-chain
// and stays isolated across concurrent requests on the single SDK instance — the property the
// correlation-by-tagging foundation needs. Node's launch registers ONE store by default; it is a no-op
// (getCurrent → undefined) until a consumer (the Express adapter) opens a context via run().

export interface RequestContextStore extends ContextProvider {
  /** Run `fn` with `context` as the active request context for its (a)synchronous call-chain. */
  run<T>(context: RequestContext, fn: () => T): T;
  /**
   * Make `context` the active request context for the remainder of the current async execution (and its
   * async descendants), without a callback. For hook-based frameworks (Fastify) whose request hook returns
   * BEFORE the route handler runs, so `run()` cannot wrap it — the hook calls `enterWith` and the context
   * follows the request's async chain. Each request runs in its own async context, so it stays isolated.
   */
  enterWith(context: RequestContext): void;
  /** Set the end-user identity on the active context (no-op when none is open). */
  setUser(user: string): void;
  /** Set a custom attribute on the active context (no-op when none is open). */
  setAttribute(key: string, value: AttributeValue): void;
  /** Set the active W3C trace on the active context (no-op when none is open). */
  setTrace(trace: { traceId: string; spanId: string; sampled: boolean }): void;
}

/** DI token for the full Node store (adapters resolve it for `run()` + the mutators). */
export const RequestContextStoreToken = serviceToken<RequestContextStore>(
  'node-request-context-store',
);

export interface NodeRequestContextStoreOptions {
  /**
   * Told ONCE per store when a `setAttribute` write is DROPPED because the context object itself refuses it
   * (frozen / sealed / a hostile Proxy). Absent → the drop is silent. A throwing sink is contained.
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

export function createNodeRequestContextStore(
  storage: AsyncLocalStorage<RequestContext> = new AsyncLocalStorage<RequestContext>(),
  options: NodeRequestContextStoreOptions = {},
): RequestContextStore {
  // The context object belongs to the application, which may freeze it or replace `attributes` with anything.
  // setAttribute is enrichment called on the error path (the adapters stamp `http.route` right before
  // reporting), so it must NEVER throw: a refused write is dropped and surfaced once (active-span-store.ts
  // precedent).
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
  // Round 22: a value the manifest would leave out (over 1,024 characters, not an attribute value) is refused when it is set, as the
  // global setAttribute refuses it: written, it replaced the previous request value and the GLOBAL value showed through in the report.
  let refusalTold = false;
  return {
    getCurrent: () => storage.getStore(),
    run: (context, fn) => storage.run(context, fn),
    enterWith: (context) => storage.enterWith(context),
    // setUser / setTrace stay unguarded on purpose: their callers (server-instrument) guard them, and a frozen
    // context's throw from setTrace is the signal that cancels a transaction the context cannot carry.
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
        // Absent or unwritable (a primitive, frozen, revoked): the store installs its OWN map — the entries
        // that can still be read, plus this one. Only a context that refuses the assignment drops the write.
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
