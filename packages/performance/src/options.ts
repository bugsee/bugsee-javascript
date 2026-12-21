import { BOOLEAN_OPTION, FAIL_CLOSED_BOOLEAN_OPTION, type OptionDefinition } from '@bugsee/core';

// The @bugsee/performance extension owns its options (`performance.*` were removed from
// core BugseeOptions). Canonical com.bugsee.option.performance.* identifiers, the typed value contract
// declaration-merged into @bugsee/protocol's BugseeOptionTypes, and the friendly→canonical definitions
// the launch / umbrella feeds to the core resolver.

export const PerformanceOption = {
  /** Master gate: capture performance (web-vitals + transactions). */
  Monitoring: 'com.bugsee.option.performance.monitoring',
  /** Head sampling rate for transactions, 0..1. */
  SampleRate: 'com.bugsee.option.performance.sample-rate',
  /** Continuous upload cadence: batched (every flush interval) or realtime (per transaction). */
  UploadMode: 'com.bugsee.option.performance.upload-mode',
  /** Batched-upload flush interval in milliseconds. */
  FlushIntervalMs: 'com.bugsee.option.performance.flush-interval-ms',
  /** Browser: open a `navigation` transaction per SPA route change. */
  TraceNavigations: 'com.bugsee.option.performance.trace-navigations',
  /** Browser: open a `ui.interaction` transaction per qualifying interaction. */
  TraceInteractions: 'com.bugsee.option.performance.trace-interactions',
  /** Browser: capture the app's User Timing marks/measures as pageload spans. */
  TraceUserTiming: 'com.bugsee.option.performance.trace-user-timing',
  /** Browser: also upload each User Timing entry's `detail` (arbitrary app data; opt-in). */
  UserTimingDetail: 'com.bugsee.option.performance.user-timing-detail',
  /** Browser: propagate W3C trace headers on outgoing requests (opt-in). */
  PropagateTrace: 'com.bugsee.option.performance.propagate-trace',
} as const;

export type PerformanceUploadMode = 'batched' | 'realtime';

declare module '@bugsee/protocol' {
  interface BugseeOptionTypes {
    'com.bugsee.option.performance.monitoring': boolean;
    'com.bugsee.option.performance.sample-rate': number;
    'com.bugsee.option.performance.upload-mode': PerformanceUploadMode;
    'com.bugsee.option.performance.flush-interval-ms': number;
    'com.bugsee.option.performance.trace-navigations': boolean;
    'com.bugsee.option.performance.trace-interactions': boolean;
    'com.bugsee.option.performance.trace-user-timing': boolean;
    'com.bugsee.option.performance.user-timing-detail': boolean;
    'com.bugsee.option.performance.propagate-trace': boolean;
  }
}

/** Friendly → canonical option definitions for the launch resolver. Passive monitoring is on by default. */
export const PERFORMANCE_OPTION_DEFINITIONS: readonly OptionDefinition[] = [
  // Data capture that is ON by default: an invalid value turns it OFF and is reported, like captureLogs.
  {
    friendly: 'performanceMonitoring',
    key: PerformanceOption.Monitoring,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  { friendly: 'performanceSampleRate', key: PerformanceOption.SampleRate, default: 1 },
  { friendly: 'performanceUploadMode', key: PerformanceOption.UploadMode, default: 'batched' },
  {
    friendly: 'performanceFlushIntervalMs',
    key: PerformanceOption.FlushIntervalMs,
    default: 30000,
  },
  {
    friendly: 'traceNavigations',
    key: PerformanceOption.TraceNavigations,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  {
    friendly: 'traceInteractions',
    key: PerformanceOption.TraceInteractions,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  {
    friendly: 'traceUserTiming',
    key: PerformanceOption.TraceUserTiming,
    default: true,
    ...FAIL_CLOSED_BOOLEAN_OPTION,
  },
  // `detail` is arbitrary app data: off unless boolean `true`.
  {
    friendly: 'userTimingDetail',
    key: PerformanceOption.UserTimingDetail,
    default: false,
    ...BOOLEAN_OPTION,
  },
  // Off by default: only boolean `true` turns it on (an invalid value keeps the default OFF and is reported).
  // Without it a backend span id is adopted only on Resource Timing network-delivery proof (weaker than the
  // trace-id check that propagation enables, #579).
  {
    friendly: 'propagateTrace',
    key: PerformanceOption.PropagateTrace,
    default: false,
    ...BOOLEAN_OPTION,
  },
];
