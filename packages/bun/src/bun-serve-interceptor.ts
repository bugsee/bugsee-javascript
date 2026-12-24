import { markSdkWrapper } from '@bugsee/core';
import {
  createDeferredErrors,
  type DeferredErrors,
  type FetchHandler,
  type ServerInstallable,
  type ServerInstrumentOptions,
  wrapFetchHandler,
} from '@bugsee/node';
import { ObjectKeys, ReflectApply } from '@bugsee/util';

// Native Bun.serve instrumentation. Replaces
// `Bun.serve` to wrap its `fetch` handler via the shared `wrapFetchHandler` — so idiomatic
// `Bun.serve({fetch})` apps (which bypass node:http, and so the emit-patch interceptor) get a per-request
// context + http.server transaction. Self-skips when `Bun` is absent (e.g. unit tests on Node). KNOWN GAPS
// `Bun.serve({routes})` per-route handlers + websocket are NOT wrapped, and `server.reload()` rebinds
// the handler without re-instrumenting it — both documented follow-ups. After a `reload({ error })` the new callback is not wrapped, so a
// report parked by the still-wrapped fetch is filed UNHANDLED after a timeout (never lost, but never "handled" either).

/** The application's `Bun.serve({ error })` callback: a recovery path when it returns a response. */
type BunErrorCallback = (this: unknown, error: unknown, ...rest: unknown[]) => unknown;

interface BunServeOptions {
  fetch?: FetchHandler;
  error?: BunErrorCallback;
  [key: string]: unknown;
}
interface BunLike {
  serve: (options: BunServeOptions) => unknown;
}
interface BunHost {
  Bun?: BunLike;
}

/** A real `Response`: the only thing Bun sends for an `error` callback (anything else gets its default 500, so it is no recovery). */
const isResponse = (value: unknown): boolean => {
  try {
    const R = (globalThis as unknown as { Response?: unknown }).Response;
    return typeof R === 'function' && value instanceof R;
  } catch {
    return false;
  }
};

/**
 * Wrap the application's own `error` callback (#698). The report for an error the wrapped `fetch` threw is parked (see
 * `wrapFetchHandler`'s `deferred`) and filed HERE once the callback settles: handled if it returned a `Response` (sync or async),
 * unhandled if it returned anything else (Bun then sends its default 500), threw or rejected. The callback's own throw/rejection is passed on untouched, so Bun still
 * answers as it would; the parked report is filed exactly once either way. Matching is by thrown VALUE and best-effort: the same
 * object thrown by an unwrapped path (`routes`, a `reload`ed fetch) can claim another request's parked report (telemetry only).
 * TODO(#705): the settle-then-report block below duplicates `honoOnError` (#692); move both onto the shared `settleThenReport`
 * helper from `@bugsee/core` once it lands (with a recovery predicate: here only a real `Response` recovers).
 * An error nothing is parked for reaches the callback as is.
 */
const wrapErrorCallback = (
  appError: BunErrorCallback,
  deferred: DeferredErrors,
): BunErrorCallback =>
  function wrappedError(this: unknown, error, ...rest) {
    const settle = deferred.take(error);
    if (settle === undefined) {
      return ReflectApply(appError, this, [error, ...rest]);
    }
    let result: unknown;
    try {
      result = ReflectApply(appError, this, [error, ...rest]);
    } catch (thrown) {
      settle(false);
      throw thrown;
    }
    // `then` is read ONCE and called through that reference: a hostile getter or a throwing `then` proves no recovery (as #692).
    let thenFn: unknown;
    try {
      thenFn = (result as { then?: unknown } | null | undefined)?.then;
    } catch {
      settle(false);
      return result;
    }
    if (typeof thenFn !== 'function' || !(result instanceof Promise)) {
      // Bun only awaits a NATIVE promise: any other value (a custom thenable included) is not a response it will send. Its `then` is
      // never called: its return value is not a fulfilment value, and it is the application's object.
      settle(isResponse(result));
      return result;
    }
    try {
      return ReflectApply(thenFn, result, [
        (value: unknown) => {
          settle(isResponse(value));
          return value;
        },
        (thrown: unknown) => {
          settle(false);
          throw thrown;
        },
      ]);
    } catch {
      settle(false);
      return result;
    }
  };

export interface BunServeInterceptorOptions extends ServerInstrumentOptions {
  /** The host object exposing `Bun` (default `globalThis`). Injectable for tests. */
  target?: BunHost;
}

export function createBunServeInterceptor(
  options: BunServeInterceptorOptions = {},
): ServerInstallable {
  // Through `unknown`, as every runtime global is reached: with Bun's own types loaded (bun-test) `Bun.serve` is not this narrow shape.
  const host = options.target ?? (globalThis as unknown as BunHost);
  const instrumentOptions: ServerInstrumentOptions = {
    ...(options.getClient !== undefined ? { getClient: options.getClient } : {}),
    ...(options.newContextId !== undefined ? { newContextId: options.newContextId } : {}),
    ...(options.shouldReport !== undefined ? { shouldReport: options.shouldReport } : {}),
    ...(options.traceResponse !== undefined ? { traceResponse: options.traceResponse } : {}),
  };
  let installed = false;
  let bun: BunLike | undefined;
  let original: BunLike['serve'] | undefined;
  let patched: BunLike['serve'] | undefined;
  // One liveness cell PER INSTALL, flipped off on uninstall: a wrapper another library stacked on top of ours cannot be unwound, so it
  // keeps calling ours, which must then be a pure pass-through. Per install so a reinstall never revives the previous stale wrapper.
  let live = { on: false };
  // The parked-report registry of every `Bun.serve` this install wrapped, so a flush/stop can file what is still held back (#698).
  const registries = new Set<DeferredErrors>();

  // The patched serve calls the original from one place per branch: what Bun throws for the application (a port in use, options it
  // refuses) is raised there. Built by this one factory so a probe over a thrower registers both places as the SDK's own.
  const patch = (orig: BunLike['serve'], cell: { on: boolean }): BunLike['serve'] =>
    function patchedServe(this: unknown, serveOptions) {
      // `fetch` and `error` are each read ONCE (through the prototype too: Bun accepts a class instance with a `fetch` method), and
      // the other own keys are copied once: a getter is never asked twice. Options that cannot be read (a throwing getter) are handed
      // to Bun as they are, uninstrumented: never a throw before `serve`.
      let rest: BunServeOptions | undefined;
      let appFetch: unknown;
      let appError: unknown;
      if (cell.on && serveOptions !== null && typeof serveOptions === 'object') {
        try {
          appFetch = serveOptions.fetch;
          appError = serveOptions.error;
          rest = {};
          for (const key of ObjectKeys(serveOptions)) {
            if (key !== 'fetch' && key !== 'error') {
              rest[key] = serveOptions[key];
            }
          }
        } catch {
          rest = undefined;
        }
      }
      if (rest !== undefined && typeof appFetch === 'function') {
        // An app `error` callback decides the outcome of a fetch error: its report waits for that verdict (#698).
        const deferred = typeof appError === 'function' ? createDeferredErrors() : undefined;
        if (deferred !== undefined) {
          registries.add(deferred);
        }
        return orig.call(this, {
          ...rest,
          fetch: wrapFetchHandler(appFetch as FetchHandler, instrumentOptions, deferred),
          ...(deferred !== undefined && typeof appError === 'function'
            ? { error: wrapErrorCallback(appError as BunErrorCallback, deferred) }
            : {}),
        });
      }
      return orig.call(this, serveOptions);
    };

  const drain = (final = false): void => {
    for (const registry of registries) {
      registry.drain(final);
    }
  };

  return {
    install() {
      if (installed) {
        return;
      }
      const target = host.Bun;
      if (target === undefined || typeof target.serve !== 'function') {
        return; // Bun absent — self-skip
      }
      installed = true;
      bun = target;
      live = { on: true };
      original = target.serve;
      patched = patch(original, live);
      target.serve = patched;
      const probe = (thrower: unknown) => patch(thrower as BunLike['serve'], { on: true });
      markSdkWrapper((thrower) => probe(thrower)({ fetch: thrower as unknown as FetchHandler }));
      markSdkWrapper((thrower) => probe(thrower)({}));
      // The wrapped `error` callback calls the application's from two places (nothing parked / a parked report): both are the SDK's own frames.
      const errorProbe = (thrower: unknown, parked: boolean) => {
        const deferred = createDeferredErrors();
        if (parked) {
          deferred.add('probe', () => true);
        }
        return wrapErrorCallback(thrower as BunErrorCallback, deferred)('probe');
      };
      markSdkWrapper((thrower) => errorProbe(thrower, false));
      markSdkWrapper((thrower) => errorProbe(thrower, true));
    },
    drain,
    uninstall() {
      if (!installed || bun === undefined || original === undefined) {
        return;
      }
      installed = false;
      live.on = false;
      drain(true); // client stop(): a report still waiting for the app's verdict is filed (unhandled), never dropped
      registries.clear();
      // Another library wrapped `Bun.serve` after us: restoring `original` would silently remove THEIR layer too. Leave the chain alone.
      if (bun.serve === patched) {
        bun.serve = original;
      }
      bun = undefined;
      original = undefined;
      patched = undefined;
    },
  };
}
