import { ReflectApply } from './intrinsics';

type TimerFn = (run: () => void, delay: number) => unknown;

/**
 * Start a one-shot timer for the SDK's own housekeeping: it never keeps a process alive (`unref` where the handle has one), and
 * where zone.js has patched `setTimeout` it uses the ORIGINAL (zone.js keeps it at `__zone_symbol__setTimeout`), so the sweep is no
 * Angular macrotask: no change-detection tick, no unstable zone for the length of the delay.
 * The saved name honours `__Zone_symbol_prefix` (zone.js lets a page change the `__zone_symbol__` prefix). Read at call time (the
 * host's timers may be replaced after load; where zone.js has patched, a fake-timer library installed later is bypassed by design:
 * the housekeeping is no app task). Returns the handle, or `undefined` where the host has no timer. Not an intrinsic alias.
 */
export function startQuietTimer(run: () => void, delay: number): unknown {
  const host = globalThis as unknown as Record<string, unknown>;
  const prefix =
    typeof host.__Zone_symbol_prefix === 'string' ? host.__Zone_symbol_prefix : '__zone_symbol__';
  const saved = host[`${prefix}setTimeout`];
  const timer = typeof saved === 'function' ? saved : host.setTimeout;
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
