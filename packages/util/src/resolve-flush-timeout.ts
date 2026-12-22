import { describeValue } from './describe-value';
import { MAX_TIMER_DELAY_MS } from './normalize-timeout';
import { reportGuarded } from './report-guarded';

/**
 * Reads an adapter's `flushTimeoutMs` OPTION (edge / service-worker flush deadline) into what `client.flush()` takes.
 * - unset (`undefined`): `defaultMs`;
 * - a number from 0 up to just under {@link MAX_TIMER_DELAY_MS}: as given;
 * - `+Infinity` or {@link MAX_TIMER_DELAY_MS} or more: `undefined` (unbounded, consistent with `stop()`/`flush()` normalisation);
 * - anything else (`NaN`, negative, `-Infinity`, not a number): `defaultMs`, and the misconfiguration is told to `onError`.
 *   A misconfigured option must not silently disable the flush, nor silently make it wait forever.
 * `name` is the option's name as the caller wrote it, for the message. Reporting is per call: callers resolve once, or de-duplicate.
 */
export function resolveFlushTimeout(
  value: unknown,
  defaultMs: number,
  name: string,
  onError: ((error: Error) => unknown) | undefined,
): number | undefined {
  if (value === undefined) return defaultMs;
  // NaN fails `>= 0` too
  if (typeof value === 'number' && value >= 0) {
    return value >= MAX_TIMER_DELAY_MS ? undefined : value;
  }
  reportGuarded(
    onError,
    new Error(
      `Bugsee: ignoring invalid ${name} (${describeValue(value)}); using the default ${defaultMs}ms.`,
    ),
  );
  return defaultMs;
}
