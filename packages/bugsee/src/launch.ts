import {
  type Bugsee as BrowserBugsee,
  type BugseeLaunchOptions,
  createBrowserInteractionSource,
  describeNodeLabel,
  isMaskedTarget,
  launchCore,
  navigationSourceFor,
  readMetaTraceContinuation,
} from '@bugsee/browser';
import { BlackoutToken, readCallerOptions, relaunchWith } from '@bugsee/core';
import { cancelPendingStopFinalizations, type PerformanceFacade } from '@bugsee/performance';
import { withPerformanceFacade } from './performance-facade';
import { type UmbrellaExtensionOptions, wireUmbrella } from './wire';

type LocationLike = { pathname?: string; href?: string };

/** The launched client in the browser: the platform client plus the top-level performance calls. */
export type Bugsee = BrowserBugsee & PerformanceFacade;

// The `bugsee` umbrella launch() for the BROWSER — the batteries-included entry. It runs the browser
// composition root (@bugsee/browser's launchCore, which returns the client PLUS its internal wiring) and
// then wires the on-by-default extensions (@bugsee/performance + @bugsee/opentelemetry) via the shared,
// runtime-agnostic wireUmbrella. The wiring lives in the umbrella (not @bugsee/browser) so a browser-only
// build never pulls the extensions in. Returns the same public client; its stop() tears the extensions down.

export interface BugseeLaunchOptionsWithPerformance
  extends BugseeLaunchOptions,
    UmbrellaExtensionOptions {}

export async function launch(
  appToken: string,
  givenOptions: BugseeLaunchOptionsWithPerformance = {},
): Promise<Bugsee> {
  // Read ONCE, guarded (round 20): `options.window` / `carrier` / `onError` were read RAW, so `null` or a revoked Proxy rejected the
  // application's startup. Ignored now, and what cannot be read is told to `onError`.
  const options = readCallerOptions<BugseeLaunchOptionsWithPerformance>('launch', givenOptions);
  // A launch inside a previous stop()'s grace period ends that wait: its pageload transaction is finalized now (by the
  // session that started it), so it is neither lost nor finalized again by this one.
  cancelPendingStopFinalizations(options.carrier);
  const { client, internals } = await launchCore(appToken, options);
  // The window the SDK is bound to (the launch's own `window` option, else the host's).
  const boundWindow = options.window ?? (globalThis as { window?: object }).window;
  // No internals → a prior launch already owns the process singleton (and already wired the extensions).
  // Browser: pageload transaction. The browser-only capture sources are injected here (as factories) so
  // the shared wireUmbrella — and therefore the node umbrella entry — never imports @bugsee/browser.
  return internals === undefined
    ? withPerformanceFacade(client)
    : wireUmbrella(
        client,
        internals,
        options,
        { pageload: true },
        {
          // ONE navigation source per window, shared (through the carrier) with the `url` trace, so `history` is patched once.
          createNavigationSource: () =>
            navigationSourceFor(boundWindow, {
              ...(options.carrier !== undefined ? { carrier: options.carrier } : {}),
              ...(options.onError !== undefined ? { onError: options.onError } : {}),
            }),
          createInteractionSource: () =>
            createBrowserInteractionSource({ blackout: client.getService(BlackoutToken) }),
          readMetaTraceContinuation,
          describeNode: (node) => describeNodeLabel(node),
          isNodeMasked: (node) => isMaskedTarget(node),
          // The pageload name comes from the window the SDK is bound to, like the navigation source above.
          readLocation: () =>
            (boundWindow as { location?: LocationLike } | undefined)?.location ??
            (globalThis as { location?: LocationLike }).location,
        },
      );
}

/** Stop the running client (if any) and launch again with the same token, re-wiring the on-by-default
 *  extensions; `options` replace the previous launch options when given. */
export function relaunch(givenOptions?: BugseeLaunchOptionsWithPerformance): Promise<Bugsee> {
  // Read ONCE, guarded (round 20): `options?.carrier` was read RAW, so a revoked Proxy threw synchronously out of relaunch().
  const options = readCallerOptions<BugseeLaunchOptionsWithPerformance>('relaunch', givenOptions);
  return relaunchWith(launch, options, options?.carrier);
}
