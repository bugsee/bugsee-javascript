import { asInternalClient, captureCallSiteStack, getCarrierClient, neverThrow } from '@bugsee/core';
import { readCallerOptions } from '@bugsee/util';
import type { Bugsee } from './launch';

/** Options for {@link captureEdgeError}. */
export interface CaptureEdgeErrorOptions {
  /** The launched client; default the isolate-singleton client. Injectable for tests. */
  client?: Bugsee | undefined;
  /** Carrier host the singleton lives on; default `globalThis` (matching `launch`). */
  carrier?: object;
  /** Where an SDK-internal failure is reported. Never thrown into the caller. */
  onError?: (error: unknown) => void;
  /**
   * @internal Used by `@bugsee/cloudflare` (`honoOnError`); may change. The app's own handler recovered from this error (it produced a response). Filed as HANDLED then; default `false`
   * (unhandled: no recovery path the SDK can see). Never a crash either way (#684).
   */
  recovered?: boolean;
  /**
   * @internal Used by `@bugsee/cloudflare` (`honoOnError`); may change. A call-site stack the caller captured SYNCHRONOUSLY at the framework hook (`captureEdgeCallSite`), for a report filed later
   * (after an async app handler settles, the live stack is only microtask frames). Default: captured here (#684).
   */
  callSiteStack?: string;
}

/**
 * Report an error a framework's error hook caught and turned into a response, from inside the active invocation context.
 * It is filed as an UNHANDLED error by default (`handled: false`, never a crash): the SDK sees no app recovery path, and the isolate survives (#678).
 *
 * `withBugsee` / `runInEdgeContext` only see errors that PROPAGATE out of the handler. A framework that
 * catches the throw and turns it into a response (Hono's `compose`, for one) hides it from them; the
 * framework's own error hook calls this instead. It is a silent no-op when no client is launched and never
 * throws, because the caller is the app's error path.
 */
export function captureEdgeError(error: unknown, givenOptions: CaptureEdgeErrorOptions = {}): void {
  // Read ONCE, guarded (review round 19, item 6): a hostile options argument is ignored (what cannot be read is told to `onError`),
  // and the error is still reported through the isolate singleton.
  const options = readCallerOptions<CaptureEdgeErrorOptions>('captureEdgeError', givenOptions, [
    'client',
    'carrier',
    'onError',
    'recovered',
    'callSiteStack',
  ]);
  // A carrier that cannot be read from (a revoked Proxy) is contained like any other SDK-side failure here.
  const client = neverThrow(
    () => options.client ?? getCarrierClient<Bugsee>(options.carrier),
    options.onError,
  );
  if (client === undefined) {
    return;
  }
  // The application's call site (a framework error hook), for a value with no stack of its own: the SDK frames must not be what groups it.
  // For every value (round 17): an Error whose stack was stripped is located by it too.
  const callSiteStack =
    typeof options.callSiteStack === 'string'
      ? options.callSiteStack
      : captureCallSiteStack(captureEdgeError);
  neverThrow(
    () =>
      asInternalClient(client).logException(error, {
        mechanism: 'uncaught',
        detected: true, // a framework error hook's report: flood-controlled like a detected error
        // no recovery path the SDK can see, and the isolate survives: `handled: false`, never a crash (#678); `recovered` flips it (#684)
        ...(options.recovered === true ? {} : { unhandled: true }),
        ...(callSiteStack !== undefined ? { callSiteStack } : {}),
      }),
    options.onError,
  );
}

/**
 * @internal Used by `@bugsee/cloudflare` (`honoOnError`); may change. Capture the application's call site NOW, to hand to {@link captureEdgeError} later as `callSiteStack` (a framework hook that
 * reports after an async app handler settles). `boundary` is the hook function itself: frames above it are dropped (#684).
 */
export function captureEdgeCallSite(boundary: (...args: never[]) => unknown): string | undefined {
  // 2 SDK frames (this wrapper + captureCallSiteStack) for engines without Error.captureStackTrace; V8 drops everything above `boundary`.
  return captureCallSiteStack(boundary, 2);
}
