import {
  attachDisplayOnlyContext,
  captureCallSiteStack,
  detachDisplayOnlyContext,
} from '@bugsee/core';
import {
  type AdapterMechanism,
  hasClientOrPendingLaunch,
  neverThrow,
  type ReportErrorOptions,
  readCallerOptions,
  reportError,
  runWithClient,
} from '@bugsee/web-adapter';

// The @bugsee/react REPORTING core — runtime-portable, no React import, so it is
// unit-tested injection-first and reused by the ErrorBoundary, a React-19 global handler, or a direct app
// call. The React component stack is CONTEXT, never a grouping input: the report shows it at the END of the error's `cause`
// chain as a display-only link (core `attachDisplayOnlyContext`), which the worker shows and does not sign, else names it in
// the report description. (It used to be linked in front of the chain as a signed `cause`: React 18 production writes
// it in V8 format with the deployed script URLs in it, so every redeploy regrouped every React error, and Firefox's
// format split them by browser.) The client defaults to the process carrier (the launched SDK); a no-op when none is
// launched.

/** Capture mechanism for a React error report (the `logException` mechanism vocabulary). */
export type ReactErrorMechanism = AdapterMechanism;

export interface ReportReactErrorOptions extends Omit<ReportErrorOptions, 'labels'> {
  /** The React component stack (`errorInfo.componentStack`): a display-only `cause` link, else description text. */
  componentStack?: string;
}

/**
 * Link a React component stack to an error: the report shows it as the LAST link of the error's `cause` chain, display-only
 * (core `attachDisplayOnlyContext`), never signed. It is kept BESIDE the error until the first report of that instance takes it,
 * whichever path files it, and nothing is written into the error or its causes: a cause is often an object the application reuses (a
 * module-level `new Error('offline')`), and writing the stack into it once showed one component's stack on every later report
 * through that cause. Returns whether it linked: not when the chain a report shows has no room left (`reportReactError` then names
 * the stack in the description instead). A no-op for a non-Error value or an empty/absent stack.
 */
export function linkComponentStack(error: unknown, componentStack: string | undefined): boolean {
  return linkedContext(error, componentStack) !== undefined;
}

/** {@link linkComponentStack}, returning the context it attached (the report passes it on as its own), or `undefined`. */
function linkedContext(error: unknown, componentStack: string | undefined): Error | undefined {
  if (componentStack === undefined || componentStack === '') return undefined;
  const frame = new Error(`React component stack:${componentStack}`);
  frame.stack = `React component stack:${componentStack}`;
  return attachDisplayOnlyContext(error, frame) ? frame : undefined;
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
  // The route's error element IS the recovery UI the application rendered: handled (overridable), mechanism `react.route_error`.
  reportReactError(error, {
    mechanism: 'react.route_error',
    handled: true,
    callSiteBoundary: reportRouteError,
    ...options,
  });
}

export function reportReactError(error: unknown, givenOptions: ReportReactErrorOptions = {}): void {
  reportReactErrorThen(error, givenOptions);
}

/** {@link reportReactError}, calling `onFiled` SYNCHRONOUSLY once the report is going to a client: delivered now, or held for a launch in flight (decided here, not at the held delivery, which lands after the root hook's deferral). Never when it goes nowhere at once: no client and no launch pending, or a throwing resolver. (A held report that is dropped LATER, the launch failing or the backlog full, has already called it: the hook has by then filed or stood down, and a differing-resolver pairing cannot be undone.) @internal */
export function reportReactErrorThen(
  error: unknown,
  givenOptions: ReportReactErrorOptions,
  onFiled?: () => void,
): void {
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
    // It is ALSO passed with the report as its own: a report held across a launch in flight must show its component's stack,
    // not one attached to the same instance by another component meanwhile (the client takes the attached one either way).
    const reachable = hasClientOrPendingLaunch(options);
    if (reachable) onFiled?.();
    const displayContext = reachable ? linkedContext(error, options.componentStack) : undefined;
    // A value that cannot take the link (a thrown string or another non-Error, or an error whose shown `cause` chain is already full)
    // gets the component stack as description text instead, so the component that threw is still named. A frozen error takes it: the
    // link is kept beside the error, never written into it.
    const extraDescription =
      displayContext === undefined &&
      options.componentStack !== undefined &&
      options.componentStack !== ''
        ? `React component stack:${options.componentStack}`
        : undefined;
    // Captured NOW: a report held for a launch in flight is delivered from a timer, long after the application's frames are gone.
    // For every value (round 17): an Error whose stack was stripped is located by it too.
    const callSiteStack =
      options.callSiteStack ?? captureCallSiteStack(options.callSiteBoundary ?? reportReactError);
    runWithClient(
      options,
      (client) => {
        reportError(error, {
          ...options,
          getClient: () => client,
          callSiteBoundary: options.callSiteBoundary ?? reportReactError,
          ...(callSiteStack !== undefined ? { callSiteStack } : {}),
          ...(extraDescription !== undefined ? { extraDescription } : {}),
          ...(displayContext !== undefined ? { displayContext } : {}),
        });
      },
      undefined,
      () => {
        // Never run (the backlog was full, or the launch ended without a client): the link made for it must not stay on the instance,
        // where a later, unrelated report through the same (reused) error would show this component's stack. Only its own link goes.
        if (displayContext !== undefined) detachDisplayOnlyContext(error, displayContext);
      },
    );
  }, options.onError);
}
