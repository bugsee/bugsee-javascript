import { ReflectApply } from './intrinsics';

type TimerFn = (run: () => void, delay: number) => unknown;

/**
 * Start a one-shot timer for the SDK's own housekeeping: it never keeps a process alive (`unref` where the handle has one), and
 * where zone.js has patched `setTimeout` it uses the ORIGINAL (zone.js keeps it at `__zone_symbol__setTimeout`), so the sweep is no
 * Angular macrotask: no change-detection tick, no unstable zone for the length of the delay.
 * Read at call time (the host's timers may be replaced after load: fake timers, a polyfill). Returns the handle, or `undefined`
 * where the host has no timer. Not an intrinsic alias: it must see whatever the host's timer is NOW.
 */
export function startQuietTimer(run: () => void, delay: number): unknown {
  const host = globalThis as unknown as {
    setTimeout?: unknown;
    __zone_symbol__setTimeout?: unknown;
  };
  const timer =
    typeof host.__zone_symbol__setTimeout === 'function'
      ? host.__zone_symbol__setTimeout
      : host.setTimeout;
  if (typeof timer !== 'function') {
    return undefined;
  }
  const handle = ReflectApply(timer as TimerFn, globalThis, [run, delay]) as
    | { unref?: () => void }
    | number;
  if (typeof handle === 'object' && handle !== null && typeof handle.unref === 'function') {
    handle.unref();
  }
  return handle;
}
