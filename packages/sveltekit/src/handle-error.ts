// @bugsee/sveltekit — the `handleError` bridge (SvelteKit's server error hook, `HandleServerError`).
//
// THE differentiator: a server-side load/action/render throw is reported to Bugsee AND stitched to the
// session that led to it. Wire it in `src/hooks.server.ts`:
//   export const handleError = handleErrorWithBugsee(myHandler?);   // reports + keeps your own handler
// Kit 2 calls `handleError` only for unexpected errors and passes a top-level `status`. Kit 3 calls it for EVERY
// error (app `error()` throws, framework 404s, validation 400s) as `{ kind, error, issues? }` with the status
// inside `error` (`kind` is `app` | `framework` | `validation` | `unknown`). Either way a <500 status is an
// expected condition, not a crash, and is skipped.
//
// RUNTIME-PORTABLE: `hooks.server.ts` runs on node OR edge, so this uses only the portable
// `@bugsee/adapter-kit` bridge — never node/edge-specific code. Fully defensive — never throws out of the
// hook. (Server INIT — `@bugsee/node`/edge launch — lives behind the `@bugsee/sveltekit/server`|`/edge`
// entries.)
import { reportServerError } from '@bugsee/adapter-kit';
import {
  type BugseeClient,
  captureCallSiteStack,
  readCallerOptions,
  settleThenReport,
} from '@bugsee/core';

/** The subset of SvelteKit's `HandleServerError` input we read (structural; no `@sveltejs/kit` import). */
export interface SvelteKitServerErrorInput {
  error: unknown;
  event?: {
    route?: { id?: string | null };
    request?: { method?: string };
    /** SvelteKit's `event.url` — `pathname` is already query-stripped (no secret-in-`?token=` leak). */
    url?: { pathname?: string };
  };
  /** Kit 2 only (Kit 3 keeps a deprecated dev-only getter). */
  status?: number;
  message?: string;
  /** Kit 3: the error category; for every kind but `unknown`, `error` is a `{ status, message }` body. */
  kind?: 'app' | 'framework' | 'validation' | 'unknown';
}

/** The HTTP status of the caught error. Kit 3 (`kind` present): the body's `status` for any non-`unknown` kind
 *  (an `unknown` error is a thrown value that may carry an unrelated `status`, so it is never read; Kit treats
 *  it as a 500). Kit 2 (no `kind`): the top-level `status`. `kind` is checked FIRST because in Kit 3 dev the
 *  top-level `status` is a deprecated getter that logs a warning on every read. */
function effectiveStatus(input: SvelteKitServerErrorInput, error: unknown): number | undefined {
  if (input.kind === undefined) return typeof input.status === 'number' ? input.status : undefined;
  if (input.kind === 'unknown') return undefined;
  const body = error as { status?: unknown } | null | undefined;
  return typeof body?.status === 'number' ? body.status : undefined;
}

/** A SvelteKit `handleError` hook (returns the `App.Error` to render, or void). */
export type SvelteKitHandleServerError = (input: SvelteKitServerErrorInput) => unknown;

export interface CreateHandleServerErrorOptions {
  /** Resolve the Bugsee client. Default: the process/isolate carrier singleton. */
  getClient?: () => BugseeClient | undefined;
}

/** What a report needs from the framework's input, READ ONCE up front: the app's own `handleError` runs between the read and a late
 *  report and may mutate `input` (or its `error`), so nothing is re-read from `input` afterwards. `undefined` = nothing to report. */
interface ServerErrorSnapshot {
  error: unknown;
  method?: string;
  path?: string;
  routeId?: string;
}

/** Read the report inputs from the framework's input; `undefined` for an expected <500 status (e.g. 404 not-found, 400
 *  validation: not a crash) or an unreadable input. Never throws. */
function snapshotServerError(input: SvelteKitServerErrorInput): ServerErrorSnapshot | undefined {
  try {
    const error = input.error; // ONE read: the status is classified from the very value that is reported
    const status = effectiveStatus(input, error);
    if (status !== undefined && status < 500) return undefined;
    const routeId = input?.event?.route?.id;
    const method = input?.event?.request?.method;
    const path = input?.event?.url?.pathname;
    return {
      error,
      ...(method !== undefined ? { method } : {}),
      ...(path !== undefined ? { path } : {}),
      ...(typeof routeId === 'string' && routeId !== '' ? { routeId } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Report a SvelteKit server error snapshot, with route/method/path attribution. UNHANDLED
 *  (never a crash: the server survives) unless the app's own `handleError` `recovered` from it (#697); a
 *  `callSiteStack` taken earlier is used for a report filed after that handler settled. Fully defensive — never throws. */
function reportSvelteKitServerError(
  snapshot: ServerErrorSnapshot | undefined,
  options: CreateHandleServerErrorOptions,
  boundary: (...args: never[]) => unknown,
  recovered: boolean,
  callSiteStack?: string,
): void {
  if (snapshot === undefined) return;
  try {
    reportServerError(snapshot.error, {
      ...(options.getClient !== undefined ? { getClient: options.getClient } : {}),
      callSiteBoundary: boundary,
      ...(callSiteStack !== undefined ? { callSiteStack } : {}),
      ...(recovered ? {} : { unhandled: true }),
      attribution: {
        name: 'sveltekit.server-error',
        params: {
          ...(snapshot.method !== undefined ? { method: snapshot.method } : {}),
          ...(snapshot.path !== undefined ? { path: snapshot.path } : {}),
          ...(snapshot.routeId !== undefined ? { routeId: snapshot.routeId } : {}),
        },
      },
      mechanism: 'http-error',
    });
  } catch {
    // Never disrupt SvelteKit's own error handling.
  }
}

/** Build a SvelteKit `handleError` handler that reports the error (with attribution) and returns `undefined`
 *  (SvelteKit then renders the default error). No-ops when Bugsee is not launched. */
export function createHandleServerError(
  givenOptions: CreateHandleServerErrorOptions = {},
): SvelteKitHandleServerError {
  // Read ONCE, guarded (round 22): `options.getClient` was read raw on every error, so a revoked Proxy silently dropped every report.
  const options = readCallerOptions<CreateHandleServerErrorOptions>(
    'createHandleServerError',
    givenOptions,
  );
  return function bugseeHandleServerError(input) {
    // SvelteKit renders its default error page: no recovery path the SDK can see, so UNHANDLED (#697).
    reportSvelteKitServerError(snapshotServerError(input), options, bugseeHandleServerError, false);
    return undefined;
  };
}

/** Build a SvelteKit `handleError` handler that DELEGATES to the app's own handler (forwarding its return, the
 *  `App.Error` shape SvelteKit renders) and reports once it settles: handled if it returned, unhandled if it threw or rejected. Wire it in `src/hooks.server.ts`:
 *  `export const handleError = handleErrorWithBugsee(myHandler?)`. */
export function handleErrorWithBugsee(
  appHandler?: SvelteKitHandleServerError,
  givenOptions: CreateHandleServerErrorOptions = {},
): SvelteKitHandleServerError {
  // Read ONCE, guarded (round 22), as `createHandleServerError`.
  const options = readCallerOptions<CreateHandleServerErrorOptions>(
    'handleErrorWithBugsee',
    givenOptions,
  );
  return function bugseeHandleErrorWithBugsee(input) {
    if (typeof appHandler !== 'function') {
      // SvelteKit's default error page is no recovery
      reportSvelteKitServerError(
        snapshotServerError(input),
        options,
        bugseeHandleErrorWithBugsee,
        false,
      );
      return undefined;
    }
    // The app's `handleError` is its recovery path (it renders the `App.Error`): report AFTER it settles, handled if it returned,
    // unhandled if it threw or rejected (#697). The stack is taken NOW: after an async handler only microtask frames remain.
    const callSiteStack = captureCallSiteStack(bugseeHandleErrorWithBugsee);
    const snapshot = snapshotServerError(input); // BEFORE the app handler runs: it may mutate `input`
    return settleThenReport(
      () => appHandler(input), // the app keeps its own handleError (and its App.Error return)
      (recovered) =>
        reportSvelteKitServerError(
          snapshot,
          options,
          bugseeHandleErrorWithBugsee,
          recovered,
          callSiteStack,
        ),
    );
  };
}

/** The ready-made handler bound to the carrier client. `export const handleError = ...` in hooks.server. */
export const handleError: SvelteKitHandleServerError = createHandleServerError();
