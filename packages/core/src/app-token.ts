import { reportGuarded } from '@bugsee/util';
import { getCarrierClient, getForeignCarrierRelaunchClaim } from './carrier';
import { type BugseeClient, createClient } from './client';
import { clientBeingRelaunched } from './relaunch';

/** The documentation / `ng add` stand-in for a token; never a real one, so launching with it must not start. */
const PLACEHOLDER_TOKEN = 'YOUR_APP_TOKEN';

/** A usable app token is a string with a non-whitespace character that is not the docs placeholder. */
export function isValidAppToken(appToken: unknown): appToken is string {
  return (
    typeof appToken === 'string' &&
    appToken.trim().length > 0 &&
    appToken.trim() !== PLACEHOLDER_TOKEN
  );
}

const expectation = (value: unknown): string =>
  typeof value === 'string' && value.trim() === PLACEHOLDER_TOKEN
    ? 'a real app token'
    : 'a non-empty string';

const describeReceived = (value: unknown): string => {
  if (value === null) return 'null';
  if (typeof value === 'string' && value.trim() === PLACEHOLDER_TOKEN)
    return 'the YOUR_APP_TOKEN placeholder';
  if (typeof value === 'string')
    return value.length === 0 ? 'an empty string' : 'a whitespace-only string';
  return typeof value;
};

/**
 * The shared missing-token guard every platform `launch()` calls first.
 *
 * Returns `undefined` for a usable token (launch proceeds). Otherwise it reports ONE clear error — through the
 * host's `onError`, or `console.warn` when none was given — and returns a DISABLED client: one that was never
 * started and cannot be (`isLaunched()` stays false, nothing is captured or uploaded) and that does NOT claim the process
 * carrier slot, so a later launch with a valid token still works. A monitoring SDK must not crash the host at
 * startup because `process.env.BUGSEE_APP_TOKEN` is unset (CI, containers, a fresh checkout).
 *
 * Never throws, whatever the host's sink does.
 *
 * While a `relaunch()` owns the slot (#326) the guard defers (`undefined`) when there is a client to hand back (`clientBeingRelaunched`,
 * what a SYNCHRONOUS platform's repeat path returns). A platform that WAITS for the relaunch and judges the token again afterwards
 * (`waitsForRelaunch`, the browser) defers to any open claim. Deferring with nothing to hand back would let a synchronous launch go on
 * with the bad token (a TypeError hashing it, or a real client built with it).
 */
export function createDisabledClientForMissingToken(
  appToken: unknown,
  options: { onError?: (error: unknown) => void; carrier?: object | undefined },
  { waitsForRelaunch = false }: { waitsForRelaunch?: boolean } = {},
): BugseeClient | undefined {
  if (isValidAppToken(appToken)) {
    return undefined;
  }
  // A client already owns the process: let the platform's own repeat-launch path hand THAT client back (a
  // handler that calls `launch(env.TOKEN)` on every invocation must not swap the live client for a dead one).
  // The same while a `relaunch()` owns the slot (#326): its stop freed it, but the platform's launch waits for the relaunch (async) or
  // hands back the client being replaced (sync), and must not be answered with a disabled client instead.
  if (
    getCarrierClient(options.carrier) !== undefined ||
    (waitsForRelaunch
      ? getForeignCarrierRelaunchClaim(options.carrier) !== undefined
      : clientBeingRelaunched(options.carrier) !== undefined)
  ) {
    return undefined;
  }
  const error = new Error(
    `Bugsee: the app token is missing (expected ${expectation(appToken)}, got ${describeReceived(appToken)}); the SDK is disabled.`,
  );
  if (options.onError !== undefined) {
    reportGuarded(options.onError, error);
  } else {
    try {
      (globalThis as unknown as { console?: { warn?: (message: string) => void } }).console?.warn?.(
        error.message,
      );
    } catch {
      // a broken console must not crash the host either
    }
  }
  // Deliberately NO carrier: a real client claims carrier-level state (blackout ownership, the lifecycle slot),
  // and a placeholder must not take any of it from a live client or leave it behind for a later valid launch.
  const client = createClient({
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  // Never started, and `launch()` must not start it either: it is a placeholder, not a session.
  return { ...client, launch: () => {} };
}
