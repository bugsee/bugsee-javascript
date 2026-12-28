import times from './e2e-times.json' with { type: 'json' };

/**
 * How the instrumentation e2e files are spread over CI jobs. Each job is one shard, named by `E2E_SHARD` (the matrix name in
 * ci.yml). A file that measures time runs alone in its job (`serial`); the rest run WORKERS at a time (`parallel`).
 */

/** Files run side by side in a parallel shard. 1 puts them one after another again. */
export const WORKERS = 3;

/** Jobs per group. */
export const GROUPS = { serial: 10, parallel: 6 };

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
  'test/webview-departed-frames.browser.e2e.ts':
    'the clock is a busy loop inside the page under test',
  'test/webview-shipped-boot.e2e.ts': 'script sizes, and no more than one report',
  'test/webview-subframe-resources.browser.e2e.ts': 'bounds field lengths and values',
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
