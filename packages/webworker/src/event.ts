import { asInternalClient, captureCallSiteStack, neverThrow } from '@bugsee/core';
import { readCallerOptions, resolveFlushTimeout } from '@bugsee/util';
import type { Bugsee } from './launch';

// Service Worker event flush (the SW analog of the edge ctx.waitUntil). A Service Worker is
// TERMINATED when idle, so a fire-and-forget incident upload can be dropped before it completes. Wrapping a SW
// event handler hands the SDK flush to `event.waitUntil`, which keeps the worker alive until the upload
// finishes — the exact isolate-freeze guard the edge SDK uses (vercel-edge wait-until.ts). A dedicated/shared
// Web Worker is long-lived and does NOT need this; it's Service-Worker-only.

/**
 * Deadline for the incident flush handed to `waitUntil`.
 *
 * `waitUntil` is why the flush gets to run at all — it keeps a Service Worker that would otherwise be
 * killed on idle alive until the upload settles. That is a reason to bound the flush, not to leave it
 * open: a bundle's retry ladder is 10s + 20s + 40s inside `createIssue` and again inside the signed PUT,
 * so an unbounded flush asks the platform to keep the worker alive ~140 s per bundle — well past the
 * extend-lifetime budget any runtime actually grants, which means it is killed mid-flight regardless.
 * Overridable via the `flushTimeoutMs` parameter.
 */
export const SW_FLUSH_TIMEOUT_MS = 10_000;

/** The minimal ExtendableEvent surface: a SW event whose `waitUntil(promise)` extends the worker's life until
 *  the promise settles (FetchEvent / PushEvent / ExtendableMessageEvent / SyncEvent all extend it). */
export interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

/** Settings for {@link withBugseeEvent}. */
export interface BugseeEventOptions {
  /** Where an SDK-internal failure inside the wrapper is reported; never thrown into the handler. */
  onError?: (error: unknown) => void;
  /**
   * Deadline in milliseconds for the incident flush. Default {@link SW_FLUSH_TIMEOUT_MS}. `Infinity` (or 2^31-1 ms and more) is unbounded; an
   * invalid value (`NaN`, negative, not a number) falls back to the default and is reported once through `onError`.
   */
  flushTimeoutMs?: number;
}

/** A Service Worker event handler (it typically calls `event.respondWith(...)` and returns void). */
export type ServiceWorkerEventHandler<E extends ExtendableEventLike> = (event: E) => unknown;

/** Wrap a Service Worker event handler so an incident's upload completes BEFORE the worker is killed: the SDK
 *  flush is handed to `event.waitUntil`. A thrown handler error is captured (`logException`) + rethrown; an
 *  async handler's rejection is captured too. A clean event flushes a no-op.
 *
 *  ```ts
 *  self.addEventListener('fetch', withBugseeEvent(bugsee, (event) => {
 *    event.respondWith(handle(event.request));
 *  }));
 *  ```
 *
 * CONTAINED at the host boundary (the `neverThrow` rule; the edge sibling guards the same seam —
 *  vercel-edge/src/edge-context.ts). This wrapper runs with the CUSTOMER'S error in flight, and neither
 *  side of it is total: `logException` reads `.message`/`.stack` off the thrown value (a Proxy with a
 *  throwing trap, a throwing `stack` getter or a throwing `toString` — all things a handler can throw —
 *  make it throw), and `waitUntil` throws InvalidStateError on an event that is no longer active. Either
 *  escape would REPLACE the application's error with an SDK one and skip the flush. The flush promise
 *  handed to `waitUntil` can likewise only RESOLVE: a rejected extend-lifetime promise fails the event —
 *  on `install`/`activate` that fails the Service Worker registration itself. SDK-internal failures go to
 *  the optional `onError` sink instead.
 *
 *  @param onError where an SDK-internal failure inside the wrapper is reported; it is never thrown into
 *  the handler. Default: dropped. */
export function withBugseeEvent<E extends ExtendableEventLike>(
  client: Bugsee,
  handler: ServiceWorkerEventHandler<E>,
  options?: BugseeEventOptions | ((error: unknown) => void),
): (event: E) => void {
  // A bare function is the original third argument and still works; the object form is what the edge
  // siblings take, so a second setting does not become a fourth positional parameter.
  // The object form is read ONCE, guarded (review round 19, item 6): a hostile one is ignored (what cannot be read is told to its
  // `onError`), never thrown into the worker's event registration.
  const resolved: BugseeEventOptions =
    typeof options === 'function'
      ? { onError: options }
      : readCallerOptions<BugseeEventOptions>('withBugseeEvent', options, [
          'onError',
          'flushTimeoutMs',
        ]);
  const onError = resolved.onError;
  const flushTimeoutMs = resolveFlushTimeout(
    resolved.flushTimeoutMs,
    SW_FLUSH_TIMEOUT_MS,
    'flushTimeoutMs',
    onError,
  );
  // `rethrown`: the error goes on to the host uncaught, so it is reported as the unhandled error it is (what the global
  // `error` detector would file, which then skips the same object). A swallowed async rejection is not.
  const capture = (error: unknown, rethrown = false): void => {
    // The call site above this wrapper (round 17): what locates a value with no stack of its own, a stripped Error included, behind its
    // marker. Without it the frames of this SDK wrapper were its location, so every handler's report collapsed onto it.
    const callSiteStack = captureCallSiteStack(wrapped);
    neverThrow(
      () =>
        asInternalClient(client).logException(error, {
          mechanism: 'uncaught',
          detected: true, // the wrapper's own capture: flood-controlled like a detected error
          // The worker survives the throw: an unhandled error, never a crash (the global detector files the same, and skips this object).
          ...(rethrown ? { unhandled: true } : {}),
          ...(callSiteStack !== undefined ? { callSiteStack } : {}),
        }),
      onError,
    );
  };
  // A flush that can only resolve — see the note above on rejected extend-lifetime promises.
  const flushed = async (): Promise<void> => {
    try {
      const delivered = await client.flush(flushTimeoutMs as number);
      if (delivered === false) {
        // The flush ABANDONED on its deadline rather than completing. Persistence is on by default for
        // a Service Worker, so the incident is normally replayed at the next activation — but saying so
        // is the difference between a tuning problem and an invisible one.
        neverThrow(() =>
          onError?.(
            new Error(
              (flushTimeoutMs === undefined
                ? 'Bugsee: incident upload did not complete (no flush deadline was set) and was abandoned; '
                : `Bugsee: incident upload did not finish within ${flushTimeoutMs}ms and was abandoned; `) +
                'it will be retried on the next activation if persistence is enabled.',
            ),
          ),
        );
      }
    } catch (error) {
      neverThrow(() => onError?.(error)); // a throwing sink must not defeat the guard either
    }
  };
  const keepAlive = (event: E, promise: Promise<unknown>): void => {
    neverThrow(() => event.waitUntil(promise), onError);
  };
  const wrapped = (event: E): void => {
    let result: unknown;
    try {
      result = handler(event);
    } catch (error) {
      // A synchronous throw: capture + flush (kept alive) + rethrow so the platform still sees the failure. The
      // rethrow reaches the scope's global `error` detector with this same object; the client's instance dedup
      // makes that a no-op, so one thrown error stays one report (unless the capture rate limit dropped the
      // logException above: then the detector's report is the only one).
      capture(error, true);
      keepAlive(event, flushed());
      throw error;
    }
    // The result is inspected OUTSIDE the rethrowing guard (round 22): a value that cannot be inspected (a revoked Proxy
    // fails `instanceof`, a Promise whose `catch` throws) is the SDK's problem — reported, never thrown into the dispatch.
    let chained: Promise<unknown> | undefined;
    try {
      if (result instanceof Promise) {
        // Async handler: capture a rejection (it would otherwise be an unhandledrejection), THEN flush — all
        // inside one waitUntil so the worker stays alive through both the handler's work and the upload.
        chained = result.catch(capture).then(flushed);
      }
    } catch (error) {
      neverThrow(() => onError?.(error));
    }
    keepAlive(event, chained ?? flushed());
  };
  return wrapped;
}
