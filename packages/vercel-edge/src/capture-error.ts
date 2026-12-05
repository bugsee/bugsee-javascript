import {
  asInternalClient,
  captureCallSiteStack,
  getCarrierClient,
  isErrorLike,
  neverThrow,
} from '@bugsee/core';
import type { Bugsee } from './launch';

/** Options for {@link captureEdgeError}. */
export interface CaptureEdgeErrorOptions {
  /** The launched client; default the isolate-singleton client. Injectable for tests. */
  client?: Bugsee | undefined;
  /** Carrier host the singleton lives on; default `globalThis` (matching `launch`). */
  carrier?: object;
  /** Where an SDK-internal failure is reported. Never thrown into the caller. */
  onError?: (error: unknown) => void;
}

/**
 * Report an error the app has ALREADY handled, from inside the active invocation context.
 *
 * `withBugsee` / `runInEdgeContext` only see errors that PROPAGATE out of the handler. A framework that
 * catches the throw and turns it into a response (Hono's `compose`, for one) hides it from them; the
 * framework's own error hook calls this instead. It is a silent no-op when no client is launched and never
 * throws, because the caller is the app's error path.
 */
export function captureEdgeError(error: unknown, options: CaptureEdgeErrorOptions = {}): void {
  const client = options.client ?? getCarrierClient<Bugsee>(options.carrier);
  if (client === undefined) {
    return;
  }
  // The application's call site (a framework error hook), for a value with no stack of its own: the SDK frames must not be what groups it.
  const callSiteStack = isErrorLike(error) ? undefined : captureCallSiteStack(captureEdgeError);
  neverThrow(
    () =>
      asInternalClient(client).logException(error, {
        mechanism: 'uncaught',
        ...(callSiteStack !== undefined ? { callSiteStack } : {}),
      }),
    options.onError,
  );
}
