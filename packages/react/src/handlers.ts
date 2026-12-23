import { captureCallSiteStack } from '@bugsee/core';
import { readCallerOptions } from '@bugsee/web-adapter';
import { registerCatch, settleCatch } from './caught-pairing';
import { type ReportReactErrorOptions, reportReactError } from './report';

// React-19 root-level error handlers. React 19's `createRoot`/`hydrateRoot`
// accept `{ onUncaughtError, onCaughtError }` — the global seam for errors that an `<ErrorBoundary>` does NOT
// catch (event handlers and effects still reach `onUncaughtError`; a boundary-caught error reaches
// `onCaughtError`). Routing both to `reportReactError` captures EVERY React error with its component stack,
// closing the gap the boundary alone leaves. Deduped by the core by INSTANCE, so it coexists with
// `BugseeErrorBoundary` without double-reporting an Error; a thrown PRIMITIVE (a string) has no instance, so `caught-pairing` pairs the boundary's catch with this hook's. React-free (the user passes these to createRoot):
//   createRoot(el, createBugseeErrorHandlers()).render(<App/>);

/** React's error-info side-channel (`{ componentStack }`) passed to the root error handlers. */
export interface ReactErrorInfo {
  componentStack?: string | null | undefined;
  /** React 19: the boundary instance that caught the error (`onCaughtError` only). */
  errorBoundary?: unknown;
}

/** The root hooks' options: the reporting options, plus the application's OWN callbacks (chained AFTER the report). */
export type BugseeRootErrorHandlerOptions = Omit<ReportReactErrorOptions, 'componentStack'> & {
  /** The app's own `onUncaughtError`. Supplying it is the recovery path: that hook then reports HANDLED. */
  onUncaughtError?: (error: unknown, errorInfo: ReactErrorInfo) => void;
  /**
   * The app's own `onCaughtError`, chained after the report. Delivered ONE MICROTASK after React calls the hook (it follows the deferred
   * report, see `createBugseeErrorHandlers`), not synchronously inside React's commit. (That hook is always handled: a boundary caught the error.)
   */
  onCaughtError?: (error: unknown, errorInfo: ReactErrorInfo) => void;
};

export interface ReactRootErrorHandlers {
  onUncaughtError: (error: unknown, errorInfo: ReactErrorInfo) => void;
  onCaughtError: (error: unknown, errorInfo: ReactErrorInfo) => void;
}

/** Build the React-19 root error handlers that report to the launched Bugsee client (component stack linked).
 *  Pass the result to `createRoot(container, …)` / `hydrateRoot`. */
export function createBugseeErrorHandlers(
  givenOptions: BugseeRootErrorHandlerOptions = {},
): ReactRootErrorHandlers {
  // Read ONCE, guarded, at creation (round 23): the handlers spread the argument RAW on every error, outside `reportReactError`'s guard,
  // so a revoked Proxy threw into React's root error handler.
  const options = readCallerOptions<BugseeRootErrorHandlerOptions>(
    'createBugseeErrorHandlers',
    givenOptions,
  );
  const { onUncaughtError, onCaughtError, ...reporting } = options;
  // Unhandled unless a recovery path exists: the application's OWN callback for that hook, or (`onCaughtError`) the boundary that caught the
  // error. React 19 calls `onCaughtError` BEFORE that boundary's `componentDidCatch` (same synchronous commit), and the core dedups by instance:
  // were this hook to report at once it would pre-empt a `BugseeErrorBoundary`'s own classification (its fallback rule, `handled`, `mechanism`).
  // So `onCaughtError` reports one microtask later: a Bugsee boundary's report (filed synchronously) stands, and the hook's is the report for a
  // boundary that is not ours (a recovery path by definition: handled). `handled` overrides.
  const hook = (
    appCallback: BugseeRootErrorHandlerOptions['onUncaughtError'],
    boundaryCaught: boolean,
  ): ((error: unknown, errorInfo: ReactErrorInfo) => void) => {
    const handle = (error: unknown, errorInfo: ReactErrorInfo): void => {
      const componentStack = errorInfo?.componentStack ?? undefined;
      // Captured NOW: after the deferral only SDK and scheduler frames remain, which would be the location of a value with no stack of its own.
      const callSiteStack = boundaryCaught ? captureCallSiteStack(handle) : undefined;
      const file = (): void =>
        reportReactError(error, {
          mechanism: 'react.root_error',
          handled: boundaryCaught || typeof appCallback === 'function',
          callSiteBoundary: handle, // the outermost SDK frame: what is above it is React, then the application
          ...(callSiteStack !== undefined ? { callSiteStack } : {}),
          ...reporting,
          ...(componentStack !== undefined ? { componentStack } : {}),
        });
      // The app's callback runs AFTER the report in both hooks (for `onCaughtError`, inside the deferral): an app that logs the error itself
      // from its callback must not claim the instance first and lose this report's label.
      const chain = (): void => {
        if (typeof appCallback === 'function') appCallback(error, errorInfo);
      };
      if (boundaryCaught) {
        // A Bugsee boundary that catches the same primitive in this commit claims the entry (its `componentDidCatch` runs after this hook).
        const entry = registerCatch(error, errorInfo?.errorBoundary, reporting.getClient);
        void Promise.resolve().then(() => {
          try {
            if (!settleCatch(entry)) file(); // claimed: the boundary filed it, with its own classification
          } finally {
            try {
              chain();
            } catch (appError) {
              // The app's own callback threw: surface it as the uncaught error it is (what React does for a throwing root callback), not as
              // a rejection of this deferral, which the SDK's own detector would then file as an unhandled rejection.
              setTimeout(() => {
                throw appError;
              }, 0);
            }
          }
        });
      } else {
        file();
        chain();
      }
    };
    return handle;
  };
  return {
    onUncaughtError: hook(onUncaughtError, false),
    onCaughtError: hook(onCaughtError, true),
  };
}
