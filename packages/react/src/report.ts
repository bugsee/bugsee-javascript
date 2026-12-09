import { captureCallSiteStack } from '@bugsee/core';
import {
  type AdapterMechanism,
  hasClientOrPendingLaunch,
  isErrorLike,
  neverThrow,
  type ReportErrorOptions,
  readCallerOptions,
  reportError,
  runWithClient,
} from '@bugsee/web-adapter';

// The @bugsee/react REPORTING core — runtime-portable, no React import, so it is
// unit-tested injection-first and reused by the ErrorBoundary, a React-19 global handler, or a direct app
// call. Links the React component stack to the error via `error.cause` (Sentry-style LinkedErrors), which
// the core's `logException` surfaces in the report description. The client defaults to the process carrier
// (the launched SDK); a no-op when none is launched.

/** Capture mechanism for a React error report (the `logException` mechanism vocabulary). */
export type ReactErrorMechanism = AdapterMechanism;

export interface ReportReactErrorOptions extends Omit<ReportErrorOptions, 'labels'> {
  /** The React component stack (`errorInfo.componentStack`) — linked to the error via `error.cause`. */
  componentStack?: string;
}

/**
 * Link a React component stack to an error via `error.cause` (the LinkedErrors convention) so it travels with the report (surfaced by the core's `describeError`).
 * DELIBERATELY mutates
 * the caught error's `.cause` — non-destructively: any EXISTING cause is preserved by chaining it behind the
 * component-stack frame, so no information is lost (this is opt-in instrumentation the app added around its
 * own tree, and the original error object is what reaches `logException`, preserving instance-dedup). A
 * no-op for a non-Error value or an empty/absent stack.
 */
export function linkComponentStack(error: unknown, componentStack: string | undefined): void {
  if (!isErrorLike(error) || componentStack === undefined || componentStack === '') return;
  // CONTAINED, and the containment is load-bearing rather than defensive. This mutates an object the
  // APPLICATION owns, and an app is entitled to hand us one that refuses to be written: `error.cause = …`
  // throws a TypeError in strict mode on a frozen / sealed / non-extensible Error, and reading `error.cause`
  // runs an app-defined getter. That throw used to reach `reportReactError`'s outer `neverThrow` BEFORE
  // `reportError` ran, so a frozen error produced NO REPORT AT ALL — the customer's crash disappeared
  // because the SDK could not decorate it. Enrichment is best-effort; the report is not.
  try {
    const frame = new Error(`React component stack:${componentStack}`);
    frame.stack = `React component stack:${componentStack}`; // describeError reads `.stack` for the description
    frame.cause = error.cause; // chain any existing cause BEHIND the frame (non-destructive)
    error.cause = frame;
  } catch {
    // an error object that refuses the link is still reported, just without the component stack attached
  }
}

/**
 * Report a React error (from the ErrorBoundary or a direct app call) to the launched Bugsee client, with the
 * component stack linked. The ORIGINAL error object is passed to `logException` (preserving the core's
 * instance-dedup). A no-op when no SDK is launched. (A React-19 `onUncaughtError`/`onCaughtError` global
 * handler that also routes here is a possible later addition — not built yet.)
 */
/**
 * Report an error that REACT ROUTER surfaced, from the app's own route error element.
 *
 * Why this exists: with a react-router v6 data router, the router wraps every route in its own
 * `RenderErrorBoundary`, which catches a route element's render throw BEFORE any ancestor boundary.
 * A `BugseeErrorBoundary` around `<RouterProvider>` is therefore never invoked, and the error is
 * never reported — silently, with the router's own fallback rendered as if nothing were wrong. No
 * amount of wrapping fixes that; the error has to be picked up where the router hands it over.
 *
 * ```tsx
 * import { useRouteError } from 'react-router-dom';
 * import { reportRouteError } from '@bugsee/react';
 *
 * export function RouteError() {
 *   const error = useRouteError();
 *   reportRouteError(error);
 *   return <p>Something went wrong.</p>;
 * }
 * ```
 *
 * Safe to call on every render: the core dedupes by thrown instance, so a re-render of the same error
 * element reports nothing further. Takes no react-router import — the app passes the error in, which
 * is what keeps react-router a peer rather than a dependency.
 */
export function reportRouteError(error: unknown, givenOptions: ReportReactErrorOptions = {}): void {
  // Read ONCE, guarded (round 20): spreading the argument RAW threw into React's error path on a revoked Proxy.
  const options = readCallerOptions<ReportReactErrorOptions>('reportRouteError', givenOptions);
  reportReactError(error, {
    mechanism: 'uncaught',
    callSiteBoundary: reportRouteError,
    ...options,
  });
}

export function reportReactError(error: unknown, givenOptions: ReportReactErrorOptions = {}): void {
  // Read ONCE, guarded (round 20): `options.onError` (the guard's own sink, below) was read RAW, so `null` or a revoked Proxy threw
  // straight into React's error path. Ignored now, and what cannot be read is told to the readable onError.
  const options = readCallerOptions<ReportReactErrorOptions>('reportReactError', givenOptions);
  // CONTAINED, including the pre-work. `reportError` guards its own body, but `resolveClient` and
  // `linkComponentStack` ran OUTSIDE that guard — and `getClient` is an APPLICATION-supplied callback that
  // needs no SDK bug to throw. This runs inside React's error path, the one place whose purpose is to make
  // an error survivable, so a throw here replaces the app's error with the SDK's and stops its own handler
  // from running. Same shape as the hono `options.user` finding: the inner guard was never the whole seam.
  neverThrow(() => {
    // No launched SDK → nothing to report to (and the error is not touched). A launch still in flight holds
    // the report until its client exists (a first-render error precedes an un-awaited `launch()`).
    // The stack is linked NOW (not when a held report is delivered): the same instance can reach the core through
    // the window `error` event replayed at launch start, and the instance dedup keeps whichever is filed first.
    if (hasClientOrPendingLaunch(options)) {
      linkComponentStack(error, options.componentStack); // mutates error.cause (non-destructive); see above
    }
    // A value that cannot carry a `cause` (a thrown string, a plain object) gets the component stack as description text instead, so the
    // component that threw is still named. A cross-realm Error carries it like any other (`isErrorLike`).
    const stackText =
      options.componentStack !== undefined && options.componentStack !== ''
        ? `React component stack:${options.componentStack}`
        : undefined;
    const extraDescription = !isErrorLike(error) ? stackText : undefined;
    // Captured NOW: a report held for a launch in flight is delivered from a timer, long after the application's frames are gone.
    // For every value (round 17): an Error whose stack was stripped is located by it too.
    const callSiteStack =
      options.callSiteStack ?? captureCallSiteStack(options.callSiteBoundary ?? reportReactError);
    runWithClient(options, (client) => {
      reportError(error, {
        ...options,
        getClient: () => client,
        callSiteBoundary: options.callSiteBoundary ?? reportReactError,
        ...(callSiteStack !== undefined ? { callSiteStack } : {}),
        ...(extraDescription !== undefined ? { extraDescription } : {}),
      });
    });
  }, options.onError);
}
