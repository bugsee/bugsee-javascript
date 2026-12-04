import { unlocatedRejectionLine } from '@bugsee/core';
import {
  type AttributionEnv,
  clip,
  crossOriginScripts,
  type RecentFailure,
} from './cross-origin-attribution';
import { pageOf, type StacklessEnv } from './stackless-error-context';

// Context for an `unhandledrejection` whose reason carries NO location of its own (`Promise.reject('error')`, a bare object): the
// reporter can name no code, so the report says what the page still knows. All of it is data the SDK already holds, read defensively
// and bounded: the route (through the address sanitizer), connectivity, the hosts of requests that just failed (HOST ONLY) and the
// cross-origin script hosts on the page (the usual suspects for a third-party widget; HOST ONLY, never a path or query).

const MAX_LISTED = 5;
/** Failures this recent are listed: a rejection reaches the page within moments of the request that caused it. */
const FAILURE_WINDOW_MS = 10_000;

/** The surfaces of the window this reads (the global satisfies it); each may be absent. */
export type RejectionContextEnv = StacklessEnv & AttributionEnv;

const guarded = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

/**
 * Description text for a rejection that nothing located, or just the one line saying what it was when nothing else is known.
 * Never throws.
 */
export function describeUnlocatedRejection(
  value: unknown,
  env: RejectionContextEnv,
  failures: { recent(windowMs: number): RecentFailure[] },
): string {
  const lines = [unlocatedRejectionLine(value)];
  const page = guarded(() => pageOf(env));
  if (page !== undefined) lines.push(`Page: ${page}`);
  const online = guarded(() => env.navigator?.onLine);
  if (typeof online === 'boolean') lines.push(`Online: ${online}`);
  const recent = guarded(() => failures.recent(FAILURE_WINDOW_MS)) ?? [];
  if (recent.length > 0) {
    lines.push('Recent failed network requests (may or may not be related):');
    for (const failure of recent.slice(0, MAX_LISTED)) {
      lines.push(`  ${clip(failure.host)} ${failure.ageMs} ms before`);
    }
    if (recent.length > MAX_LISTED) lines.push(`  (+${recent.length - MAX_LISTED} more)`);
  }
  const hosts = [...(guarded(() => crossOriginScripts(env)) ?? new Map<string, boolean>()).keys()];
  if (hosts.length > 0) {
    lines.push('Cross-origin script hosts on this page (not verified):');
    for (const host of hosts.slice(0, MAX_LISTED)) lines.push(`  ${clip(host)}`);
    if (hosts.length > MAX_LISTED) lines.push(`  (+${hosts.length - MAX_LISTED} more)`);
  }
  return lines.join('\n');
}
