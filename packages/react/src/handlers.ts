import { readCallerOptions } from '@bugsee/web-adapter';
import { type ReportReactErrorOptions, reportReactError } from './report';

// React-19 root-level error handlers. React 19's `createRoot`/`hydrateRoot`
// accept `{ onUncaughtError, onCaughtError }` — the global seam for errors that an `<ErrorBoundary>` does NOT
// catch (event handlers and effects still reach `onUncaughtError`; a boundary-caught error reaches
// `onCaughtError`). Routing both to `reportReactError` captures EVERY React error with its component stack,
// closing the gap the boundary alone leaves. Deduped by the core by INSTANCE, so it coexists with
// `BugseeErrorBoundary` without double-reporting an Error; a thrown PRIMITIVE (a string) has no instance, so it can be reported by both. React-free (the user passes these to createRoot):
//   createRoot(el, createBugseeErrorHandlers()).render(<App/>);

/** React's error-info side-channel (`{ componentStack }`) passed to the root error handlers. */
export interface ReactErrorInfo {
  componentStack?: string | null | undefined;
}

export interface ReactRootErrorHandlers {
  onUncaughtError: (error: unknown, errorInfo: ReactErrorInfo) => void;
  onCaughtError: (error: unknown, errorInfo: ReactErrorInfo) => void;
}

/** Build the React-19 root error handlers that report to the launched Bugsee client (component stack linked).
 *  Pass the result to `createRoot(container, …)` / `hydrateRoot`. */
export function createBugseeErrorHandlers(
  givenOptions: Omit<ReportReactErrorOptions, 'componentStack'> = {},
): ReactRootErrorHandlers {
  // Read ONCE, guarded, at creation (round 23): the handlers spread the argument RAW on every error, outside `reportReactError`'s guard,
  // so a revoked Proxy threw into React's root error handler.
  const options = readCallerOptions<Omit<ReportReactErrorOptions, 'componentStack'>>(
    'createBugseeErrorHandlers',
    givenOptions,
  );
  const handle = (error: unknown, errorInfo: ReactErrorInfo): void => {
    const componentStack = errorInfo?.componentStack ?? undefined;
    reportReactError(error, {
      callSiteBoundary: handle, // the outermost SDK frame: what is above it is React, then the application
      ...options,
      ...(componentStack !== undefined ? { componentStack } : {}),
    });
  };
  return { onUncaughtError: handle, onCaughtError: handle };
}
