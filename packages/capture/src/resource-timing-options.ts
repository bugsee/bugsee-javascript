import { resolveFailClosedBoolean } from '@bugsee/core';
import type { InstallNetworkCaptureOptions } from './install-network-capture';
import { resourceRowsPerSecond } from './resource-timing-source';

/** What a launcher resolves once and spreads into `installNetworkCapture`. */
export interface ResourceTimingInstallInput {
  /** The launch option `captureResourceTiming` as the caller gave it. */
  value: unknown;
  /** The PER-LAUNCHER default (one constant per launch package): browser, Electron renderer and workers ON (owner decision 2026-12-26), the WebView OFF (native opts in once it implements the timing model). */
  defaultOn: boolean;
  /** Recording window (the `duration` option), seconds. */
  durationSec: number;
  /** `maxDataSize` in BYTES, when the runtime has one. */
  maxDataSizeBytes?: number;
  /** WebView bridge rows only. */
  urlKey?: boolean;
  /** Native host (the WebView bridge): apply the session-start rule (see `clampToSessionStart` on the source). */
  clampToSessionStart?: boolean;
  /** Told (an Error) once when the per-session cap is reached, and once when `value` is not a boolean (it then turns the source OFF, like every capture option). */
  report?: (error: Error) => void;
}

/**
 * What `onError` receives when the per-session row cap is reached: an informational NOTICE, not an SDK failure. It is an `Error` (the
 * channel carries nothing else) distinguished by `name === 'BugseeNotice'`, `code === 'resource_timing_cap'` and `kind === 'notice'`;
 * a host that counts SDK failures should skip `kind === 'notice'`.
 */
export function resourceTimingNotice(message: string): Error & { code: string; kind: 'notice' } {
  const notice = new Error(message) as Error & { code: string; kind: 'notice' };
  notice.name = 'BugseeNotice';
  notice.code = 'resource_timing_cap';
  notice.kind = 'notice';
  return notice;
}

/** Resolve `captureResourceTiming` (fail-closed) and the budgets into the `installNetworkCapture` options. */
export function resolveResourceTimingInstall(
  input: ResourceTimingInstallInput,
): Pick<InstallNetworkCaptureOptions, 'captureResourceTiming' | 'resourceTiming'> {
  const on = resolveFailClosedBoolean(input.value, input.defaultOn);
  if (!on && input.value !== undefined && input.value !== false) {
    input.report?.(
      new Error(`captureResourceTiming must be a boolean (got ${typeof input.value}); using false`),
    );
  }
  return {
    captureResourceTiming: on,
    resourceTiming: {
      recordingWindowMs: input.durationSec * 1000,
      ratePerSecond: resourceRowsPerSecond(input.maxDataSizeBytes, input.durationSec),
      ...(input.urlKey === true ? { urlKey: true } : {}),
      ...(input.clampToSessionStart === true ? { clampToSessionStart: true } : {}),
      ...(input.report !== undefined
        ? { onLimit: (message: string) => input.report?.(resourceTimingNotice(message)) }
        : {}),
    },
  };
}
