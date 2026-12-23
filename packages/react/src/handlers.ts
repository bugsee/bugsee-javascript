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

/** The root hooks' options: the reporting options, plus the application's OWN callbacks (chained AFTER the report). */
export type BugseeRootErrorHandlerOptions = Omit<ReportReactErrorOptions, 'componentStack'> & {
  /** The app's own `onUncaughtError`. Supplying it is the recovery path: that hook then reports HANDLED. */
  onUncaughtError?: (error: unknown, errorInfo: ReactErrorInfo) => void;
  /** The app's own `onCaughtError`. Supplying it is the recovery path: that hook then reports HANDLED. */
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
  // Unhandled unless the application passed its OWN callback for that hook (its recovery path): then handled. `handled` overrides both.
  const hook = (
    appCallback: BugseeRootErrorHandlerOptions['onUncaughtError'],
  ): ((error: unknown, errorInfo: ReactErrorInfo) => void) => {
    const handle = (error: unknown, errorInfo: ReactErrorInfo): void => {
      const componentStack = errorInfo?.componentStack ?? undefined;
      reportReactError(error, {
        mechanism: 'react.root_error',
        handled: typeof appCallback === 'function',
        callSiteBoundary: handle, // the outermost SDK frame: what is above it is React, then the application
        ...reporting,
        ...(componentStack !== undefined ? { componentStack } : {}),
      });
      if (typeof appCallback === 'function') appCallback(error, errorInfo);
    };
    return handle;
  };
  return { onUncaughtError: hook(onUncaughtError), onCaughtError: hook(onCaughtError) };
}
