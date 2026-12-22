import { NumberIsNaN } from './intrinsics';

/** The largest delay (ms) `setTimeout` holds: it stores a signed 32-bit value, so a bigger one overflows and fires at once. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Reads the `timeout` of a public `stop(timeout)` / `flush(timeout)` into a value that is safe to hand to a timer.
 * - not a number, `+Infinity`, or {@link MAX_TIMER_DELAY_MS} or more: `undefined` (unbounded: wait as long as it takes;
 *   anything larger would overflow a timer, which then fires at once, the opposite);
 * - `NaN`, negative or `-Infinity`: `0` (do not wait);
 * - anything else: unchanged.
 */
export function normalizeTimeout(timeout: unknown): number | undefined {
  if (typeof timeout !== 'number') return undefined;
  if (NumberIsNaN(timeout) || timeout < 0) return 0; // NaN, negative
  return timeout >= MAX_TIMER_DELAY_MS ? undefined : timeout;
}
