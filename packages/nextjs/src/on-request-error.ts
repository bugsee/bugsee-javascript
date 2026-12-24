// @bugsee/nextjs — the `onRequestError` bridge (Next.js 15 `instrumentation.ts` hook).
//
// This is THE differentiator: a server-side RSC / route-handler / server-action throw is reported to
// Bugsee AND stitched to the full session that led to it (video/console/network/logs). Correlation is
// automatic — `logException` merges the active per-request context (the node/edge incoming
// instrumentation opens it), so the incident carries the session it belongs to.
//
// RUNTIME-PORTABLE: `onRequestError` is exported ONCE from `instrumentation.ts` and Next invokes it on
// whichever runtime the error occurred (node OR edge), so this module must not statically import any
// node/edge-specific code. It reaches the active client via the portable core carrier and attaches route
// attribution to the report's description — NOT the node-only RequestContextStore.
//
// NOTE: `onRequestError` does NOT catch middleware errors (Next bug #83404) — those get their own path
// (`withBugseeMiddleware`).
//
// The report itself (attribution + logException + defensiveness) is the shared `@bugsee/adapter-kit`
// `reportServerError` — Next only maps its error context to the attribution.
import { reportServerError } from '@bugsee/adapter-kit';
import { type BugseeClient, readCallerOptions } from '@bugsee/core';

/** The `request` argument Next passes to `onRequestError` (the subset we read; structural, no `next` dep). */
export interface NextRequestErrorRequest {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

/** The `context` argument Next passes to `onRequestError` (Next 15; structural, no `next` dep). */
export interface NextRequestErrorContext {
  routerKind: 'Pages Router' | 'App Router';
  routePath: string;
  routeType: 'render' | 'route' | 'action' | 'middleware';
  renderSource?: 'react-server-components' | 'react-server-components-payload' | 'server-rendering';
  revalidateReason?: 'on-demand' | 'stale';
  renderType?: 'dynamic' | 'dynamic-resume';
}

/** The Next.js `instrumentation.ts` `onRequestError` hook signature (Next 15 allows a promise return). */
export type NextOnRequestError = (
  error: unknown,
  request: NextRequestErrorRequest,
  context: NextRequestErrorContext,
) => void | Promise<void>;

export interface OnRequestErrorOptions {
  /** Resolve the Bugsee client to report against. Default: the process-carrier singleton. */
  getClient?: () => BugseeClient | undefined;
}

/**
 * Build the Next.js `onRequestError` handler. Export the result (or the ready-made {@link onRequestError})
 * from `instrumentation.ts` as `export const onRequestError = ...`. Fully defensive — it never throws out
 * of Next's hook and no-ops when Bugsee is not launched.
 */
export function createOnRequestError(givenOptions: OnRequestErrorOptions = {}): NextOnRequestError {
  // Read ONCE, guarded (round 20): `options.getClient` was read RAW on every error, so `null` or a revoked Proxy threw out of the hook.
  const options = readCallerOptions<OnRequestErrorOptions>('createOnRequestError', givenOptions);
  return function bugseeOnRequestError(error, request, context) {
    // Route attribution rides the report's description (portable, correlated to the active session via the
    // context `logException` merges); the kit does the defensive report + carrier default.
    reportServerError(error, {
      ...(options.getClient !== undefined ? { getClient: options.getClient } : {}),
      callSiteBoundary: bugseeOnRequestError,
      attribution: {
        name: 'next.request-error',
        params: {
          routerKind: context.routerKind,
          routePath: context.routePath,
          routeType: context.routeType,
          ...(context.renderSource !== undefined ? { renderSource: context.renderSource } : {}),
          method: request.method,
          path: request.path,
        },
      },
      mechanism: 'http-error',
      unhandled: true, // Next renders its own error UI (an `error.tsx` boundary is the client's React classification); the SDK sees no app recovery path here, so UNHANDLED, never a crash (#697).
    });
  };
}

/** The ready-made handler bound to the process-carrier client. `export const onRequestError = ...`. */
export const onRequestError: NextOnRequestError = createOnRequestError();
