import {
  type AdapterMechanism,
  neverThrow,
  type ReportErrorOptions,
  readCallerOptions,
  reportError,
} from '@bugsee/web-adapter';

// The @bugsee/solid ERROR SEAM (the thin seam pattern shared by the frontend adapters, here for Solid). Solid catches
// render/reactive errors via the built-in `<ErrorBoundary>` component and the `onError(handler)` /
// `catchError(fn, handler)` primitives — all of which hand a plain `error` to a USER callback. So (unlike
// React) we don't ship a boundary component; we provide the reporter the user wires into Solid's own seam:
//   <ErrorBoundary fallback={(e) => (solidErrorHandler()(e), <Fallback/>)}>…</ErrorBoundary>
//   import { catchError } from 'solid-js'; catchError(() => <App/>, solidErrorHandler());
//   // Solid 2 (no ErrorBoundary/catchError): <Errored fallback={(err) => (solidErrorHandler()(err()), <Fallback/>)}>
//   //   — the fallback receives an error ACCESSOR, so call `err()`.
//   // (onError(solidErrorHandler()) also works but is deprecated since solid-js 1.7 in favour of catchError)
// A STRUCTURAL approach (no `solid-js` import) → version-agnostic + unit-testable. A no-op when no SDK is
// launched. These seams catch SYNCHRONOUS render/reactive errors in their owner scope (like React boundaries)
// — async/event-handler/rejection errors are covered by the SDK's global handlers, not here. The seams give
// just the error (no component context), so the report is the error itself.

/** Capture mechanism for a Solid error report (the `logException` mechanism vocabulary). */
export type SolidErrorMechanism = AdapterMechanism;

/** Options for {@link reportSolidError} (client resolver + mechanism). */
export type SolidErrorOptions = Omit<ReportErrorOptions, 'labels'>;

/** Report a Solid error to the launched Bugsee client. A no-op when no SDK is launched. */
export function reportSolidError(error: unknown, givenOptions: SolidErrorOptions = {}): void {
  // Read ONCE, guarded (round 20): spreading the argument RAW threw on a revoked Proxy, out of the boundary that should contain it.
  const options = readCallerOptions<SolidErrorOptions>('reportSolidError', givenOptions);
  // Handled by default: the handler is wired into an `<ErrorBoundary>` fallback / `catchError` / `onError`, which IS the app's recovery path.
  reportError(error, {
    mechanism: 'solid.error_boundary',
    handled: true,
    callSiteBoundary: reportSolidError,
    ...options,
  }); // Solid's seams give just the error (no component context)
}

/** Build an error handler `(error) => void` to wire into Solid's `onError` / `catchError` / an
 *  `<ErrorBoundary>` fallback (Solid 2: an `<Errored>` fallback, called as `handler(err())`). */
export function solidErrorHandler(givenOptions: SolidErrorOptions = {}): (error: unknown) => void {
  // Read ONCE, at build, guarded (round 20): `options.onError` was read RAW on every error (outside the guard it feeds), so `null` or a
  // revoked Proxy threw out of the `<ErrorBoundary>` / `catchError` that should contain the customer's error.
  const options = readCallerOptions<SolidErrorOptions>('solidErrorHandler', givenOptions);
  // Contained: this is wired into `<ErrorBoundary>` / `catchError`, so a throw here escapes the
  // boundary that was supposed to contain the customer's error and takes the fallback UI down with it.
  // Today this guard is REDUNDANT — `reportSolidError` only forwards to the already-guarded `reportError`,
  // with no pre-report work of its own (unlike vue's component-name lookup, svelte's route read or angular's
  // error unwrapping), so a mutation removing it is not observable. It stays because the rule is
  // "every host-facing entry point is wrapped", enforced by construction rather than re-derived per adapter:
  // the day this function gains any pre-work, the guard is already in place.
  return function bugseeSolidErrorHandler(error) {
    neverThrow(
      () => reportSolidError(error, { callSiteBoundary: bugseeSolidErrorHandler, ...options }),
      options.onError,
    );
  };
}
