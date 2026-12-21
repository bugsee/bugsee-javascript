import { BOOLEAN_OPTION, type OptionDefinition } from '@bugsee/core';

// The browser's CPU-profiling options: the SAME canonical keys and friendly names node uses
// (`@bugsee/node` options.ts), so one `profiling: true` means the same thing everywhere. Only the sampling
// default differs (10 ms here: the Profiler API's practical floor and the measured overhead point).

export const BrowserProfilingOption = {
  /** Attach a rolling CPU profile (JS Self-Profiling API, Chromium) to incident bundles. Default off. */
  Enabled: 'com.bugsee.option.profiling.enabled',
  /** Sampling interval in microseconds. Default 10000 (10 ms). */
  SamplingInterval: 'com.bugsee.option.profiling.sampling-interval-micros',
} as const;

declare module '@bugsee/protocol' {
  interface BugseeOptionTypes {
    'com.bugsee.option.profiling.enabled': boolean;
    'com.bugsee.option.profiling.sampling-interval-micros': number;
  }
}

export const DEFAULT_BROWSER_PROFILING_INTERVAL_MICROS = 10_000;

export const BROWSER_PROFILING_OPTION_DEFINITIONS: readonly OptionDefinition[] = [
  { friendly: 'profiling', key: BrowserProfilingOption.Enabled, default: false, ...BOOLEAN_OPTION },
  {
    friendly: 'profilingSamplingIntervalMicros',
    key: BrowserProfilingOption.SamplingInterval,
    default: DEFAULT_BROWSER_PROFILING_INTERVAL_MICROS,
  },
];
