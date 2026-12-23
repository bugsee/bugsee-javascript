import type { AttributeValue, RequestContext } from '@bugsee/core';
import {
  asInternalClient,
  captureCallSiteStack,
  isErrorLike,
  neverThrow,
  readField,
  stringField,
} from '@bugsee/core';
import { randomId, readCallerOptions, resolveFlushTimeout } from '@bugsee/util';
import { type Bugsee, EdgeContextStoreToken } from './launch';
import type { EdgeRequestContextStore } from './request-context-store';
import { type EdgeExecutionContext, resolveWaitUntil } from './wait-until';

// The generic edge-invocation core. EVERY edge handler — fetch, and on
// Cloudflare scheduled/queue/email/tail/Durable-Object/RPC — runs the same shape: open a per-invocation Bugsee
// context, run the handler INSIDE it (so an incident report is correlated), capture + RETHROW a thrown error,
// then flush the incident upload via the resolved `waitUntil` so it survives the isolate freeze. This module
// holds that shape ONCE; `withBugseeFetch` (fetch) and `@bugsee/cloudflare`'s per-type wrappers build on it.

/** Resolve the edge request-context store from a launched client; `undefined` when `client` is not a launched
 *  edge client (then the invocation runs WITHOUT a per-request context — capture still works, just uncorrelated). */
export function resolveEdgeStore(client: Bugsee): EdgeRequestContextStore | undefined {
  try {
    return client.getService(EdgeContextStoreToken);
  } catch {
    return undefined;
  }
}

/**
 * Flush deadline while the customer's response is being HELD (the `awaitFlush` / Durable Object path).
 * Short on purpose: every millisecond here is added latency on a request that has already succeeded.
 */
export const AWAITED_FLUSH_TIMEOUT_MS = 3_000;

/**
 * Flush deadline off the response path (`waitUntil`). Longer, because it costs the customer nothing —
 * but still finite, since the platform's extend-lifetime budget is finite and an upload that outlives
 * it is killed mid-flight regardless.
 *
 * Chosen to CLEAR the first retry rather than land on it: `computeBackoff(1)` is 10s ± 10% jitter, so a
 * 10 000 ms deadline expired either just before the first retry began or just after — buying zero
 * retries. 15 s covers the first retry to completion at no cost to the customer.
 */
export const DEFERRED_FLUSH_TIMEOUT_MS = 15_000;

export interface EdgeInvocationOptions {
  /** Attributes stamped on the per-invocation context (merged into any incident report produced within it) —
   *  e.g. `http.method`/`http.url` for fetch, or `faas.trigger`/`faas.cron` for a Cron handler. */
  attributes?: Record<string, AttributeValue>;
  /** The platform ExecutionContext (Cloudflare passes it to the handler) used to acquire `waitUntil`; absent on
   *  Vercel Edge (the resolver reads the global request-context symbol there instead). */
  ctx?: EdgeExecutionContext;
  /** Tenant key for capture-store partitioning — the DURABLE OBJECT id on Cloudflare. Unlike the
   *  per-invocation `contextId`, this is stable for the tenant, so its rolling window stays its own and an
   *  incident bundle cannot pick up another tenant's capture. Absent for single-tenant handlers (fetch),
   * where partitioning is a no-op. */
  owner?: string;
  /** AWAIT the flush inside the invocation instead of deferring it to `waitUntil`. Required for Durable Objects:
   *  `DurableObjectState.waitUntil` is a documented NO-OP (it only exists for API compatibility), so the only
   *  thing that keeps a DO alive long enough for the incident upload is the request handler's promise staying
   *  pending — the flush must be awaited before the method returns. (Module Workers / WorkerEntrypoint have a
   *  real, effective `ctx.waitUntil`, so they leave this `false` and defer the flush — no added response latency.) */
  awaitFlush?: boolean;
  /**
   * Deadline in milliseconds for the incident flush. Defaults to {@link AWAITED_FLUSH_TIMEOUT_MS} when
   * `awaitFlush` is set and {@link DEFERRED_FLUSH_TIMEOUT_MS} otherwise.
   *
   * There IS a default, deliberately: a bundle's retry ladder is 10s + 20s + 40s inside `createIssue`
   * and again inside the signed PUT, so an unbounded flush can run ~140 s — with the `awaitFlush` path
   * holding the customer's HTTP response open for the duration. Bounding costs no delivery the platform
   * would otherwise have provided, because the isolate is killed at the platform's own budget either
   * way; waiting past it buys nothing and risks the request. Pass a larger value if your platform
   * budget is larger, or `Number.POSITIVE_INFINITY` (or 2^31-1 ms and more) for unbounded. An invalid value
   * (`NaN`, negative, not a number) falls back to the default and is reported through `onError` (once per distinct
   * value per sink, and not at all without a sink).
   */
  flushTimeoutMs?: number;
  /**
   * Where an SDK-internal failure inside the wrapper is reported. It is never thrown into the invocation:
   * this wrapper IS the customer's request, so an escape changes the request's outcome rather than costing
   * a report.
   */
  onError?: (error: unknown) => void;
}

// Dedupe of the REMOTE copy of an error. The SAME object re-captured by an outer layer is already a no-op in
// core (`checkOrSetAlreadyCaught`), but workerd re-creates an exception thrown by a remote Durable Object in
// the caller as a NEW object tagged `remote: true`: the DO's `fetch` throws and is captured there, the Worker's
// `fetch` awaits the stub and lets the copy propagate, and one failure became two issues. A `remote` error is
// therefore skipped only if one with the same name + message was captured in THIS isolate within the window,
// so a remote that is not instrumented (nothing captured it here) is still reported.
const recentCaptures = new Map<string, number>(); // `${name}\0${message}` -> capture time (insertion = age order)
/** How long a capture can claim a `remote` copy of the same error. */
export const REMOTE_DEDUPE_WINDOW_MS = 10_000;
/** Upper bound on remembered fingerprints (oldest evicted first). */
export const REMOTE_DEDUPE_MAX_ENTRIES = 64;

/** True when `error` is the remote copy of an error just captured here; otherwise records it as captured. */
function isRemoteDuplicate(error: unknown): boolean {
  // Any realm's Error: workerd hands a remote Durable Object's exception back as an object this isolate's `instanceof Error` can reject.
  if (!isErrorLike(error)) {
    return false;
  }
  const key = `${stringField(error, 'name')}\0${stringField(error, 'message')}`;
  const now = Date.now();
  const seenAt = recentCaptures.get(key);
  if (readField(error, 'remote') === true) {
    if (seenAt !== undefined && now - seenAt <= REMOTE_DEDUPE_WINDOW_MS) {
      return true;
    }
    // A remote copy that is captured here is NOT recorded: only a LOCAL capture can claim a later copy, so a
    // remote with no Bugsee of its own that keeps failing is reported every time, not once per window.
    return false;
  }
  recentCaptures.delete(key); // re-insert so the Map order stays oldest-first
  recentCaptures.set(key, now);
  if (recentCaptures.size > REMOTE_DEDUPE_MAX_ENTRIES) {
    recentCaptures.delete(recentCaptures.keys().next().value as string);
  }
  return false;
}

/** A computed option can differ on every request: at most this many distinct messages are told to one sink. */
const MAX_TOLD_FLUSH_TIMEOUTS = 8;
/** Per sink, the invalid-`flushTimeoutMs` messages already told to it: once per distinct misconfiguration, not once per invocation. */
const toldInvalidFlushTimeout = new WeakMap<object, Set<string>>();

/** The flush deadline of one invocation: the option read through the shared rules (invalid -> `defaultMs`, told once to `onError`). */
function flushDeadline(options: EdgeInvocationOptions, defaultMs: number): number | undefined {
  const sink = options.onError;
  return resolveFlushTimeout(
    options.flushTimeoutMs,
    defaultMs,
    'flushTimeoutMs',
    typeof sink === 'function'
      ? (error) => {
          const told = toldInvalidFlushTimeout.get(sink) ?? new Set<string>();
          toldInvalidFlushTimeout.set(sink, told);
          if (told.has(error.message) || told.size >= MAX_TOLD_FLUSH_TIMEOUTS) return;
          told.add(error.message);
          return sink(error);
        }
      : undefined,
  );
}

/** Run `fn` as a Bugsee-instrumented edge invocation: in a fresh per-invocation context (stamped with
 *  `options.attributes`), capturing + RETHROWING a thrown error, then flushing the incident upload via the
 *  resolved `waitUntil`. The capture runs INSIDE the context — `client.logException` snapshots the active
 *  context SYNCHRONOUSLY (core `submitReport`), so it must fire while the context is open; an outer catch would
 *  run after `store.run()` unwound (`getCurrent()` === undefined there), and only a fn STARTED inside `run()`
 *  sees the store in its own post-await catch. A clean invocation flushes a no-op and returns `fn`'s value. */
export async function runInEdgeContext<T>(
  client: Bugsee,
  givenOptions: EdgeInvocationOptions,
  fn: () => T | Promise<T>,
): Promise<T> {
  // Read ONCE, guarded (review round 19, item 6): a hostile options argument used to reject the invocation before `fn` ran (the
  // customer's request failed on the SDK's account). It is ignored now, and what of it cannot be read is told to `onError`.
  const options = readCallerOptions<EdgeInvocationOptions>('runInEdgeContext', givenOptions, [
    'attributes',
    'ctx',
    'owner',
    'awaitFlush',
    'flushTimeoutMs',
    'onError',
  ]);
  const store = resolveEdgeStore(client);
  const waitUntil = resolveWaitUntil(options.ctx);
  const context: RequestContext = {
    contextId: randomId(),
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
    ...(options.attributes !== undefined ? { attributes: options.attributes } : {}),
  };
  const capture = async (): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      // Fire-and-forget: the report is registered as pending, which the finally's flush then awaits. Rethrow so
      // the platform / the user's own error handling still runs.
      //
      // CONTAINED, and this is the seam that matters most in the package: the CUSTOMER'S error is in flight
      // here. An SDK throw out of `logException` replaced it, so the app's own handling saw
      // "SDK internal failure" instead of what actually went wrong. `neverThrow` also attaches a rejection
      // handler to the returned promise, so the fire-and-forget call cannot surface as an unhandled
      // rejection in the isolate one tick later.
      if (!isRemoteDuplicate(error)) {
        // A thrown non-Error has only the platform's frames above the handler (the throw frame is gone): ship them as marker-led
        // context, with this wrapper's own frames dropped, instead of grouping every such report under the same SDK function.
        // For every value (round 17): an Error whose stack was stripped is located by it too.
        const callSiteStack = captureCallSiteStack(capture);
        neverThrow(
          () =>
            asInternalClient(client).logException(error, {
              mechanism: 'uncaught',
              detected: true, // the wrapper's own capture: flood-controlled like a detected error
              // Rethrown into an isolate that survives it: an unhandled error (`handled: false`), never a crash and never `handled: true` (#678).
              unhandled: true,
              ...(callSiteStack !== undefined ? { callSiteStack } : {}),
            }),
          options.onError,
        );
      }
      throw error;
    }
  };
  try {
    return store !== undefined ? await store.run(context, capture) : await capture();
  } finally {
    // Keep the isolate alive until any incident upload from this invocation completes (a no-op on a clean one).
    //
    // CONTAINED. A `finally` is the one place a throw REPLACES whatever the block was already doing: on a
    // clean request it turned the handler's return value into a rejection (a 200 became a 500 for a request
    // that had succeeded), and on a failing one it masked the customer's error with the flush's. `waitUntil`
    // is platform- or app-supplied and can throw on its own account.
    // A flush that can only RESOLVE. `neverThrow` alone was not enough here and the distinction matters:
    // it contains a SYNCHRONOUS throw and returns the promise unchanged, so `await`ing it still rejected
    // (the Durable Object path), and handing it to `waitUntil` still gave the platform a rejecting promise
    // to await. Both are async failures of the upload, which must never become the request's outcome.
    const flushed = async (timeoutMs: number | undefined): Promise<void> => {
      try {
        // `undefined` (Infinity / 2^31-1 ms or more, see resolveFlushTimeout) is the unbounded form.
        const delivered = await client.flush(timeoutMs as number);
        if (delivered === false) {
          // `flush` ABANDONS on its deadline, it does not cancel — and this tier has no durable queue
          // and no next launch, so an abandoned flush is a permanently lost incident. Saying so is the
          // difference between a tuning problem and an invisible one.
          neverThrow(() =>
            options.onError?.(
              new Error(
                timeoutMs === undefined
                  ? 'Bugsee: incident upload did not complete (no flush deadline was set) and was abandoned.'
                  : `Bugsee: incident upload did not finish within ${timeoutMs}ms and was abandoned; ` +
                      'raise flushTimeoutMs if your platform budget allows.',
              ),
            ),
          );
        }
      } catch (error) {
        neverThrow(() => options.onError?.(error)); // a throwing sink must not defeat the guard either
      }
    };
    if (options.awaitFlush === true) {
      // Durable Object: ctx.waitUntil is inert → hold the request open by awaiting. BOUNDED, because
      // this is the customer's response being held.
      await flushed(flushDeadline(options, AWAITED_FLUSH_TIMEOUT_MS));
    } else {
      neverThrow(
        () => waitUntil(flushed(flushDeadline(options, DEFERRED_FLUSH_TIMEOUT_MS))),
        options.onError,
      );
    }
  }
}
