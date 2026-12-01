// Compile-time consumer check (issue #261), run under `exactOptionalPropertyTypes` (tsconfig.exact.json): the
// handlers `createBugseeErrorHandlers()` returns must be assignable to React 19's `createRoot`/`hydrateRoot`
// options. `RootOptions` below is the verbatim error-handler subset of `@types/react-dom@19` `client.d.ts`
// (the installed `@types/react-dom@18` predates these options). Never executed.
import { createBugseeErrorHandlers } from './handlers';

interface RootOptions {
  onUncaughtError?:
    | ((error: unknown, errorInfo: { componentStack?: string | undefined }) => void)
    | undefined;
  onCaughtError?:
    | ((
        error: unknown,
        errorInfo: {
          componentStack?: string | undefined;
          errorBoundary?: object | undefined;
        },
      ) => void)
    | undefined;
}

export const options: RootOptions = createBugseeErrorHandlers();
