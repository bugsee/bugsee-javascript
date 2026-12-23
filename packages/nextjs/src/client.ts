// @bugsee/nextjs — client (browser runtime) composition.
//
// Reached from `instrumentation-client.ts` (Next 15.3), which Next bundles into the CLIENT graph. This
// module is browser-only (it composes the batteries-included browser umbrella: DOM/console/network
// capture + web-vitals) and so lives behind the `./client` subpath — never the portable `.` entry or the
// node `./server` entry (hard-constraint 1).
//
// It captures the SESSION (video/console/network/vitals) that the server-side onRequestError bridge
// stitches to a failing request — together they deliver the cross-runtime "full session that led to this
// failure" artifact.

import { type Bugsee, type BugseeLaunchOptionsWithPerformance, launch } from '@bugsee/bugsee';
import {
  captureCallSiteStack,
  getCarrierClient,
  getCarrierPendingLaunch,
  isErrorLike,
  readCallerOptions,
} from '@bugsee/core';
import { sanitizeLocationUrl } from '@bugsee/protocol';
import { type ReportReactErrorOptions, reportReactError } from '@bugsee/react';

export type { Bugsee } from '@bugsee/bugsee';
// Re-export the @bugsee/react surface so a Next app gets the React error boundary + Profiler + router
// helpers from one place (`@bugsee/nextjs/client`) — these are CLIENT components the user mounts in their
// tree (registerClient does not auto-wire them). `react` is an OPTIONAL peer (server-only users don't
// need it).
export * from '@bugsee/react';

/** Options for the Next.js client composition — the batteries-included browser umbrella options. */
export interface NextjsClientOptions extends BugseeLaunchOptionsWithPerformance {}

/**
 * Start Bugsee for the Next.js **client** (browser) runtime. Call at the top level of
 * `instrumentation-client.ts` so it initializes as early as possible on every page. Returns the started
 * client (a per-tab singleton).
 *
 * ```ts
 * // instrumentation-client.ts
 * import { registerClient } from '@bugsee/nextjs/client';
 * registerClient(process.env.NEXT_PUBLIC_BUGSEE_TOKEN!);
 * export { onRouterTransitionStart } from '@bugsee/nextjs/client';
 * ```
 */
export async function registerClient(
  appToken: string,
  options: NextjsClientOptions = {},
): Promise<Bugsee> {
  return await launch(appToken, options);
}

/** Options for {@link reportNextError}. */
export interface ReportNextErrorOptions extends ReportReactErrorOptions {}

/**
 * Report an error that a Next.js error boundary caught: `app/error.tsx`, `app/global-error.tsx` or
 * `pages/_error`.
 *
 * Why this exists: Next's boundaries catch a render error BEFORE the global handlers and React root hooks
 * the SDK installs, so without this call the boundary renders its fallback and nothing is sent. It also
 * waits for the in-flight `registerClient` launch, because a boundary can mount before the client is ready.
 *
 * ```tsx
 * 'use client';
 * import { useEffect } from 'react';
 * import { reportNextError } from '@bugsee/nextjs/client';
 *
 * export default function Error({ error }: { error: Error }) {
 *   useEffect(() => { void reportNextError(error); }, [error]);
 *   return <p>Something went wrong.</p>;
 * }
 * ```
 *
 * Never rejects. Non-Error objects and nullish values are ignored: a `getServerSideProps` throw
 * reaches `pages/_error` as `{}`, is already reported by the server and would only add a junk issue. The
 * core dedupes by thrown instance, so calling it again for the same error reports nothing further.
 */
export async function reportNextError(
  error: unknown,
  givenOptions: ReportNextErrorOptions = {},
): Promise<void> {
  if (typeof error === 'object' && !isErrorLike(error)) return; // {} / null / plain objects
  if (error === undefined) return;
  // Read ONCE, guarded (round 23): read raw, `null`, a revoked Proxy or a throwing getter REJECTED a call documented never to.
  const options = readCallerOptions<ReportNextErrorOptions>('reportNextError', givenOptions);
  // Captured BEFORE the await: after it only SDK code is on the stack, and the application's `useEffect` site is the call site worth reporting.
  // For every value (round 17): an Error whose stack was stripped is located by it too.
  const callSiteStack =
    options.callSiteStack ?? captureCallSiteStack(options.callSiteBoundary ?? reportNextError);
  try {
    await getCarrierPendingLaunch(); // the launch still being built, set by the platform launch itself
  } catch {
    // a failed launch leaves no client; reporting below is then a no-op
  }
  // `error.tsx` / `global-error.tsx` / `_error` render the app's recovery UI: handled (overridable), labelled like a React boundary.
  reportReactError(error, {
    mechanism: 'react.error_boundary',
    handled: true,
    ...options,
    ...(callSiteStack !== undefined ? { callSiteStack } : {}),
  });
}

/** Admission limit for transitions held while the launch is pending (later ones are dropped, never evicting earlier). */
export const MAX_HELD_TRANSITIONS = 100;

/** The Next.js 15.3 `onRouterTransitionStart` client hook signature. */
export type NextRouterTransitionStart = (
  href: string,
  navigationType: 'push' | 'replace' | 'traverse',
) => void;

export interface OnRouterTransitionStartOptions {
  /** Resolve the Bugsee client. Default: the per-tab carrier singleton. */
  getClient?: () => Bugsee | undefined;
}

/**
 * Build the Next.js `onRouterTransitionStart` handler — a breadcrumb per App-Router SOFT navigation
 * (client-side route change), so the recording shows the in-app navigation trail that led to a failure.
 * Fully defensive: never throws out of Next's router, no-ops when Bugsee is not launched, and holds transitions that arrive while the launch is still being built.
 */
export function createOnRouterTransitionStart(
  givenOptions: OnRouterTransitionStartOptions = {},
): NextRouterTransitionStart {
  // Read ONCE, guarded (round 23): read raw, a revoked Proxy or a throwing getter threw at `instrumentation-client` load.
  const options = readCallerOptions<OnRouterTransitionStartOptions>(
    'createOnRouterTransitionStart',
    givenOptions,
    ['getClient'],
  );
  const getClient = options.getClient ?? (() => getCarrierClient<Bugsee>());
  const record = (
    client: Bugsee,
    href: string,
    navigationType: string,
    timestamp?: number,
  ): void => {
    // The destination can carry a token (`?code=…`, `#access_token=…`) and `addBreadcrumb` applies no sanitizer of its
    // own, so the shared location sanitizer runs here, once, for both fields.
    const safeHref = sanitizeLocationUrl(href);
    client.addBreadcrumb({
      type: 'navigation',
      category: 'navigation',
      message: safeHref,
      ...(timestamp === undefined ? {} : { timestamp }),
      data: { href: safeHref, navigationType },
    });
  };
  let held = 0;
  return (href, navigationType) => {
    try {
      const client = getClient();
      if (client !== undefined) {
        record(client, href, navigationType); // the client stamps its own clock
        return;
      }
      // The launch is still being built (the first soft navigation can precede it): hold the transition
      // until it settles, keeping the time it really happened. A failed launch leaves no client.
      const pending = getCarrierPendingLaunch();
      if (pending === undefined) return;
      if (held >= MAX_HELD_TRANSITIONS) return;
      held++;
      // `Date.now()`: the client (and its injectable clock) does not exist yet, so the wall clock is the only source.
      const timestamp = Date.now();
      void pending.then(
        () => {
          held--;
          try {
            const launched = getClient();
            if (launched !== undefined) record(launched, href, navigationType, timestamp);
          } catch {
            // Never disrupt Next's client router.
          }
        },
        () => {
          held--;
        },
      );
    } catch {
      // Never disrupt Next's client router.
    }
  };
}

/** The ready-made hook bound to the per-tab carrier client. `export const onRouterTransitionStart = ...`. */
export const onRouterTransitionStart: NextRouterTransitionStart = createOnRouterTransitionStart();

// API parity with the umbrella entries: the same VALUE surface, thin re-exports of the same functions.
export {
  addReportAttachment,
  BugseeStatus,
  getDefaultNetworkSanitizer,
  getStatus,
  LifecycleEvents,
  type LifecycleEventsListener,
  type LifecycleEventType,
  type ReportAttachmentInput,
  relaunch,
} from '@bugsee/bugsee';
