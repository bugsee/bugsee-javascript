import times from './e2e-times.json' with { type: 'json' };

/**
 * How the instrumentation e2e files are spread over CI jobs. Each job is one shard, named by `E2E_SHARD` (the matrix name in
 * ci.yml). A file that measures time runs alone in its job (`serial`); the rest run WORKERS at a time (`parallel`).
 */

/** Files run side by side in a parallel shard. 1 puts them one after another again. */
export const WORKERS = 3;

/** Jobs per group. */
export const GROUPS = { serial: 13, parallel: 6 };

/** Measured seconds per file, from the job logs; it only balances the shards. A file without an entry counts as DEFAULT_S. */
export const TIMES: Readonly<Record<string, number>> = times;
export const DEFAULT_S = 60;

const engines = (base: string, why: string): Record<string, string> =>
  Object.fromEntries(
    ['chromium', 'firefox', 'webkit'].map((e) => [`test/${base}.${e}.browser.e2e.ts`, why]),
  );

/** Files that bound a time, or a count over a window: another file's load could fail them, or hide a miss. */
export const SERIAL: Readonly<Record<string, string>> = {
  ...engines('webview-scripted-moves', 'counts masks and rebuilds within fixed windows'),
  'test/instrumentation.node.e2e.ts': 'CPU profile samples and the event-loop hang watchdog',
  'test/instrumentation.bun.e2e.ts': 'CPU profile samples and the event-loop hang watchdog',
  ...Object.fromEntries(
    ['chromium', 'firefox', 'webkit'].map((e) => [
      `test/webview-first-report.${e}.browser.e2e.ts`,
      'what is masked a fixed time after a change',
    ]),
  ),
  'test/latch-lifetime.browser.e2e.ts': 'what is still masked a fixed time after a change',
  'test/webview-repeated-secure.browser.e2e.ts': 'counts reports within a window',
  ...engines('webview-page-tampering', 'counts reports within 100 to 400 ms'),
  'test/webview-late-port.browser.e2e.ts': 'what has arrived 150 ms after a change',
  'test/webview-unheard-top.browser.e2e.ts': 'has to hit a race built from delays of 25 and 60 ms',
  'test/webview-departed-frames.browser.e2e.ts':
    'a navigation has to commit while the old frame is busy, or the race is never tested',
  'test/self-profiling.browser.e2e.ts': 'sample gaps and clock anchors',
  'test/report-block.e2e.ts': 'blocking time, absolute and relative',
  'test/report-block-edge.e2e.ts': 'blocking time, absolute and relative',
  'test/report-block-webworker.browser.e2e.ts': 'blocking time, absolute and relative',
  'test/background-scheduler.browser.e2e.ts': 'long tasks and input delay, before against after',
  'test/main-thread-lag.browser.e2e.ts': 'idle main-thread lag under 10 ms',
  'test/flood-control.e2e.ts': 'counts reports within flood windows',
};

/** Files with a clock or an upper bound that may run beside others, and why load cannot fail them. */
export const AMPLE: Readonly<Record<string, string>> = {
  'test/edge.e2e.ts': 'the bounds are bundle sizes',
  'test/legacy-cleanup.browser.e2e.ts': 'bounds how often one database is deleted, not how fast',
  'test/navigation-confidence.browser.e2e.ts': 'bounds a configured rate',
  'test/once-handlers.e2e.ts':
    'exit within 5 s where a regression takes 10 s or more, and idle runs take well under 1 s',
  'test/options-walk.browser.e2e.ts': 'bounds calls made by one walk of the options',
  'test/reload-recovery.browser.e2e.ts': 'bounds the number of uploads',
  'test/replay-cold-viewer.browser.e2e.ts': 'compares two recorded timestamps',
  'test/soft-navigation.browser.e2e.ts': 'orders page timestamps',
  'test/trusted-types.browser.e2e.ts': 'compares two counts',
  'test/webview-bundle.e2e.ts': 'the bounds are script sizes',
  'test/webview-shipped-boot.e2e.ts': 'script sizes, and no more than one report',
  'test/webview-subframe-resources.browser.e2e.ts': 'bounds field lengths and values',
  'test/abnormal-termination.browser.e2e.ts':
    'the next launch files within its 2 s; a filing is one upload to a local collector',
  'test/async-origin.adapters.browser.e2e.ts': 'one 2 s wait for work that takes milliseconds',
  'test/attachment-data.browser.e2e.ts': 'yields one task',
  'test/blackout.e2e.ts':
    'captures and replay flushes within 150 to 400 ms of work that takes milliseconds',
  'test/browser.e2e.ts': 'its fixed waits are the interval of a poll that ends on a condition',
  'test/replay.e2e.ts': 'its fixed waits are the interval of a poll that ends on a condition',
  'test/report-attributes.browser.e2e.ts':
    'its fixed waits are the interval of a poll that ends on a condition',
  'test/sourcemaps.e2e.ts': 'its fixed waits are the interval of a poll that ends on a condition',
  'test/user-identifier.e2e.ts':
    'its fixed waits are the interval of a poll that ends on a condition',
  'test/concurrent-launch.browser.e2e.ts': '1 s for two launches to settle',
  'test/cookie-change.browser.e2e.ts':
    'cookie change events arrive within milliseconds of the 100 ms given',
  'test/cpu-pressure.browser.e2e.ts':
    '1.5 s for each emulated pressure change, delivered in milliseconds',
  'test/edge-tick-short-requests.e2e.ts':
    'spaces requests by at least 2.3 s; a slower machine only spaces them more',
  'test/extension-frames.browser.e2e.ts':
    '500 ms in which a fourth report, sent in milliseconds, would arrive',
  'test/media-health.browser.e2e.ts':
    'its fixed waits are the interval of a poll that ends on a condition',
  'test/navigation-api.browser.e2e.ts': '300 ms for a report sent in milliseconds',
  'test/react-reused-error.browser.e2e.ts':
    '1 s in which an extra report, sent in milliseconds, would arrive',
  'test/replay-canvas-blocked.browser.e2e.ts':
    '300 ms for a frame the recorder takes in milliseconds',
  'test/replay-canvas-trusted-types.browser.e2e.ts':
    '1.5 to 3 s for the lazy recorder and a snapshot frame',
  'test/replay-compression-worker.browser.e2e.ts':
    '0.5 to 1.5 s for the lazy recorder and its worker',
  'test/replay-masking.browser.e2e.ts':
    '250 ms or more for the recorder to take a change it observes synchronously',
  'test/report-dialog.e2e.ts': '150 ms for a dialog removed synchronously',
  'test/reporting-observer.browser.e2e.ts': '500 ms for a report the browser queues at once',
  'test/server-timing-cross-origin.browser.e2e.ts':
    'graces of 0.4 to 1 s for spans reported in milliseconds',
  'test/server-timing-same-origin.browser.e2e.ts':
    'polls, and one 1.5 s spacing that a slower machine only widens',
  'test/service-worker-lifecycle.browser.e2e.ts': '500 ms for a worker message',
  'test/unhandled-errors.browser.e2e.ts':
    '1 s in which an extra report, sent in milliseconds, would arrive',
  'test/webrtc.browser.e2e.ts': '6.5 s against a 5 s stats poll',
  'test/webview-conformance.e2e.ts': 'yields one task to a mutation observer',
  'test/webview-frame-attach.browser.e2e.ts':
    'observes repeatedly, or waits 0.5 s for work that takes milliseconds',
  'test/webview-frame-mask.browser.e2e.ts':
    '500 ms or more in which a message, posted in milliseconds, would arrive',
  'test/webview-latched-wrapper.browser.e2e.ts':
    'each 60 ms wait precedes a pull, which computes its areas when asked',
  'test/webview-obscuring-root.browser.e2e.ts': '300 ms for a report posted in milliseconds',
  'test/webview-rewrite.browser.e2e.ts': '0.4 to 0.8 s for reports posted in milliseconds',
  'test/webview-sandbox-frames.browser.e2e.ts': '0.7 to 1.5 s for reports posted in milliseconds',
  'test/webview-second-copy.browser.e2e.ts': '400 to 600 ms for reports posted in milliseconds',
  'test/webview-silent-frames.browser.e2e.ts': '300 ms or more for reports posted in milliseconds',
  'test/webview-stale-attach.browser.e2e.ts':
    'the launch takes a few hundred ms of the 1.5 s the response is held',
  'test/webview-subframe-capture.browser.e2e.ts': '1 to 1.5 s for work that takes milliseconds',
  'test/webview-subframe.browser.e2e.ts':
    '300 to 500 ms for a trailing message posted in milliseconds',
  ...engines(
    'marker-journal-recovery',
    'its fixed waits are the interval of a poll that ends on a condition',
  ),
};

export interface Shard {
  files: string[];
  workers: number;
}

export const shardIds = (): string[] =>
  (['serial', 'parallel'] as const).flatMap((group) =>
    Array.from({ length: GROUPS[group] }, (_, i) => `instrumentation-${group}-${i + 1}`),
  );

/** Longest file first, each to the shard with the least time so far. */
function pack(files: string[], count: number, times: Readonly<Record<string, number>>): string[][] {
  const seconds = (f: string): number => times[f] ?? DEFAULT_S;
  const bins = Array.from({ length: count }, () => ({ load: 0, files: [] as string[] }));
  for (const file of [...files].sort((a, b) => seconds(b) - seconds(a) || a.localeCompare(b))) {
    const bin = bins.reduce((least, b) => (b.load < least.load ? b : least));
    bin.files.push(file);
    bin.load += seconds(file);
  }
  return bins.map((b) => b.files);
}

/** A shard's test files in the order they are to start: the longest first, so no long one is left to run alone at the end. */
export function longestFirst<T extends { moduleId: string }>(
  specs: readonly T[],
  times: Readonly<Record<string, number>> = TIMES,
): T[] {
  const seconds = (s: T): number =>
    times[s.moduleId.slice(s.moduleId.lastIndexOf('test/'))] ?? DEFAULT_S;
  return [...specs].sort((a, b) => seconds(b) - seconds(a));
}

export function planShards(
  files: readonly string[],
  times: Readonly<Record<string, number>> = TIMES,
): Map<string, Shard> {
  const serial = pack(
    files.filter((f) => f in SERIAL),
    GROUPS.serial,
    times,
  );
  const parallel = pack(
    files.filter((f) => !(f in SERIAL)),
    GROUPS.parallel,
    times,
  );
  const shards = [
    ...serial.map((f) => ({ files: f, workers: 1 })),
    ...parallel.map((f) => ({ files: f, workers: WORKERS })),
  ];
  return new Map(shardIds().map((id, i) => [id, shards[i] as Shard]));
}

/** The shard `E2E_SHARD` names; undefined outside CI's instrumentation jobs (every file, one after another). */
export function shardOf(name: string | undefined, files: readonly string[]): Shard | undefined {
  if (!name?.startsWith('instrumentation-')) return undefined;
  const shard = planShards(files).get(name);
  if (!shard) throw new Error(`${name}: no such shard (${shardIds().join(', ')})`);
  return shard;
}
