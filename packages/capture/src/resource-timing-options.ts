import { resolveFailClosedBoolean } from '@bugsee/core';
import type { Defer } from './deferred-writes';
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
  /** Sends the rows of one batch of writes as one message (the WebView bridge): see the source's `group`. */
  group?: (run: () => void) => void;
  /** Defers the writing of rows: see the source's `defer`. */
  defer?: Defer;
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
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.defer !== undefined ? { defer: input.defer } : {}),
      ...(input.report !== undefined
        ? { onLimit: (message: string) => input.report?.(resourceTimingNotice(message)) }
        : {}),
    },
  };
}
