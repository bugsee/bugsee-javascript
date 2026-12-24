import {
  type AdapterMechanism,
  captureCallSiteStack,
  neverThrow,
  type ReportErrorOptions,
  readCallerOptions,
  reportError,
  settleThenReport,
} from '@bugsee/web-adapter';

// The @bugsee/svelte ERROR SEAM (the thin seam pattern shared by the frontend adapters, here for SvelteKit). Wraps
// SvelteKit's `handleError` hook (the user exports it from `src/hooks.client.ts`): DELEGATE to the
// app's own handleError (forwarding its return, throw or rejection: the `App.Error` shape SvelteKit renders), then report the thrown error
// to the launched Bugsee client, labeled with the navigation route id, once that handler settles (#697). A STRUCTURAL PEER over the
// SvelteKit hook input shape (no `@sveltejs/kit` import) → version-agnostic + unit-testable. v1 = error +
// routing, client-side; the server `hooks.server.ts` path is a follow-up.

/** Capture mechanism for a SvelteKit error report (the `logException` mechanism vocabulary). */
export type SvelteErrorMechanism = AdapterMechanism;

/** Options for the SvelteKit error seam (client resolver + mechanism). */
export type SvelteErrorOptions = Omit<ReportErrorOptions, 'labels'>;

export interface ReportSvelteErrorOptions extends SvelteErrorOptions {
  /** The SvelteKit route id (`/users/[id]`) — attached as a searchable label. */
  routeId?: string;
}

/** The minimal `handleError` hook input we read — structurally matches SvelteKit's `HandleClientError`. */
export interface HandleErrorInput {
  error: unknown;
  event?: { route?: { id?: string | null } };
  /** Kit 3: the error category; for every kind but `unknown`, `error` is a `{ status, message }` body. */
  kind?: 'app' | 'framework' | 'unknown';
  /** Kit 2 only (a deprecated, warning getter in Kit 3 dev — read only when `kind` is absent). */
  status?: number;
}

/** True for an expected <500 condition (404, `error(4xx)`), which is not a crash. Kit 3 (`kind` present) keeps
 *  the status in the `error` body (never for `unknown`, a thrown value); Kit 2 has a top-level `status`. */
function isExpectedStatus(input: HandleErrorInput, error: unknown): boolean {
  let status: unknown;
  if (input.kind === undefined) status = input.status;
  else if (input.kind !== 'unknown') status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status < 500;
}
/** A SvelteKit `handleError` hook (returns the `App.Error` to render, or void). */
export type HandleErrorHook = (input: HandleErrorInput) => unknown;

/** Report a SvelteKit error to the launched Bugsee client, labeled with the route id. A no-op when no SDK
 *  is launched. */
export function reportSvelteError(
  error: unknown,
  givenOptions: ReportSvelteErrorOptions = {},
): void {
  // Read ONCE, guarded (round 20): `options.routeId` was read RAW first, so `null` or a revoked Proxy threw out of the error seam.
  const options = readCallerOptions<ReportSvelteErrorOptions>('reportSvelteError', givenOptions);
  const labels = options.routeId !== undefined ? [`svelte.route:${options.routeId}`] : undefined;
  reportError(error, {
    mechanism: 'svelte.handle_error',
    callSiteBoundary: reportSvelteError,
    ...options,
    ...(labels !== undefined ? { labels } : {}),
  });
}

/** Build a SvelteKit `handleError` hook that DELEGATES to the app's own handler (forwarding its return, throw or
 *  rejection) and reports the error (with the route id) once it settles: handled if it returned, unhandled if it threw
 *  or rejected, unhandled with no handler (#697). Wire it in `src/hooks.client.ts`:
 *  `export const handleError = handleErrorWithBugsee(myHandler?)`. */
export function handleErrorWithBugsee(
  appHandler?: HandleErrorHook,
  givenOptions: SvelteErrorOptions = {},
): HandleErrorHook {
  // Read ONCE, at build, guarded (round 20): `options.onError` was read RAW on every error (outside the guards it feeds), so `null` or a
  // revoked Proxy threw out of `handleError` and skipped the app's own handler.
  const options = readCallerOptions<SvelteErrorOptions>('handleErrorWithBugsee', givenOptions);
  return function bugseeHandleError(input) {
    // Contained: route extraction reads a framework-supplied object and the report follows, and
    // a throw from either used to skip the app's own handleError — which is what SvelteKit renders from.
    //
    // Route extraction gets its OWN guard, separate from the report. The route id is decoration (a
    // searchable label); the report is the artifact this hook exists to produce. Sharing one guard meant
    // that an `event` whose `route` could not be read — a throwing getter, a proxied/exotic object, the
    // very shape `host-boundary.test.ts` already exercises — silently dropped the customer's error
    // ENTIRELY rather than merely losing its label. `router.ts` has always read its navigation this way;
    // the error seam did not.
    const routeId = neverThrow(() => input.event?.route?.id, options.onError);
    // Read ONCE, BEFORE the app handler runs: it may mutate `input`, and a late report must not re-read it. An unreadable input
    // (throwing getter) is not reported (as before), but never disrupts the app's handler.
    const snapshot = neverThrow(() => {
      const error = input.error; // ONE read: the status is classified from the very value that is reported
      return { error, expected: isExpectedStatus(input, error) };
    }, options.onError);
    const file = (recovered: boolean, callSiteStack?: string): void => {
      neverThrow(() => {
        if (snapshot === undefined || snapshot.expected) return;
        reportSvelteError(snapshot.error, {
          // Handled only when the app's own `handleError` recovered (returned); SvelteKit's default error page is no recovery (#697).
          handled: recovered,
          callSiteBoundary: bugseeHandleError, // the outermost SDK frame
          ...(callSiteStack !== undefined ? { callSiteStack } : {}),
          ...options,
          ...(typeof routeId === 'string' && routeId !== '' ? { routeId } : {}),
        });
      }, options.onError);
    };
    if (typeof appHandler !== 'function') {
      file(false);
      return undefined;
    }
    // The app's handler is its recovery path: report AFTER it settles (handled if it returned, unhandled if it threw or rejected). The
    // stack is taken NOW, since after an async handler only microtask frames remain.
    const callSiteStack = captureCallSiteStack(bugseeHandleError);
    return settleThenReport(
      () => appHandler(input), // the app keeps its own handleError (and its App.Error return)
      (recovered) => file(recovered, callSiteStack),
    );
  };
}
