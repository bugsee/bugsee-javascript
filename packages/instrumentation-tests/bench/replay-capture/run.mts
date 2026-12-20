// Replay-capture benchmark (#472): how much main-thread time and how many bytes does rrweb spend on a very large
// DOM (500 rows, ~50k nodes, the table of #467), with the SDK's real masking options?
//
//   pnpm --filter @bugsee/instrumentation-tests bench:replay [--runs 10] [--mode provider|baseline|raw|all] [--json out.json]
//
// OPT-IN: not part of `pnpm test`/`test:e2e`, and it never fails on a timing (machines differ). It fails only when
// the run itself is invalid: a masking leak, a control that was not recorded, a batch that was not seen whole.
// HEADLESS ONLY: do not change `headless: true`; a visible browser steals the user's focus.
//
// Each RUN is a FRESH page (cold JS heap, nothing cached) in a fresh browser context of ONE shared headless
// Chromium; its three phases (start, checkout, mutation batch) run in sequence on that page, with the one live recorder.
// All runs of a mode execute one after another, never in parallel.
import { mkdirSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Browser, chromium } from 'playwright';
import type { BenchMode, CadenceResult, PhaseResult, RunResult } from './page';
import { fmt, type Summary, summarize } from './stats';
import { buildPage, DEFAULT_ROW_SHAPE } from './synthetic-dom';
import { invalidReasons } from './validate';

const ROWS = 500;
const here = fileURLToPath(new URL('.', import.meta.url));

function parseArgs(argv: string[]): {
  runs: number;
  modes: BenchMode[];
  json?: string;
  cadence: boolean;
  cadenceSeconds: number;
} {
  let cadence = false;
  let cadenceSeconds = 125;
  let runs = 10;
  const ALL: BenchMode[] = ['provider', 'baseline', 'raw'];
  let modes: BenchMode[] = ALL;
  let json: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--runs') runs = Number(argv[++i]);
    else if (arg === '--cadence') cadence = true;
    else if (arg === '--cadence-seconds') cadenceSeconds = Number(argv[++i]);
    else if (arg === '--mode') {
      const value = argv[++i];
      if (value === 'all') modes = ALL;
      else if (ALL.includes(value as BenchMode)) modes = [value as BenchMode];
      else throw new Error(`--mode must be provider, baseline, raw or all (got ${value})`);
    } else if (arg === '--json') {
      json = argv[++i];
      if (json === undefined || json.startsWith('--')) throw new Error('--json needs a file path');
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  if (!Number.isFinite(cadenceSeconds) || cadenceSeconds < 1) {
    throw new Error('--cadence-seconds must be a positive number');
  }
  return { runs, modes, json, cadence, cadenceSeconds };
}

async function bundlePage(): Promise<string> {
  const result = await build({
    entryPoints: [`${here}page.ts`],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome110',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

async function runMode(browser: Browser, script: string, mode: BenchMode, runs: number) {
  const html = buildPage(ROWS);
  const results: RunResult[] = [];
  for (let i = 0; i < runs; i++) {
    const context = await browser.newContext();
    const page = await context.newPage();
    // A throw inside an event listener would be an uncaught exception that skips the browser cleanup, so the
    // error is collected and rethrown from here, where `main()`'s `finally` closes the browser.
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error);
    });
    // The in-page work (two big snapshots, a 50k-node removal, a bounded wait for the batch) must hit ITS deadline
    // and its own error before Playwright's default timeout does.
    page.setDefaultTimeout(180_000);
    await page.setContent(html, { waitUntil: 'load' });
    await page.addScriptTag({ content: script });
    const result = (await page.evaluate(
      (m) =>
        (
          window as unknown as { __bench: { runOnce(m: string): Promise<unknown> } }
        ).__bench.runOnce(m),
      mode,
    )) as RunResult;
    await context.close();
    if (pageErrors[0] !== undefined) throw pageErrors[0];
    const bad = invalidReasons(result, ROWS);
    if (bad.length > 0) throw new Error(`invalid benchmark run (${mode}): ${bad.join('; ')}`);
    results.push(result);
    process.stderr.write(`  ${mode} run ${i + 1}/${runs}\n`);
  }
  return results;
}

const PHASES = [
  ['start (cold first snapshot)', (r: RunResult) => r.start],
  ['checkout (full snapshot)', (r: RunResult) => r.checkout],
  ['mutation batch (500 rows)', (r: RunResult) => r.mutation],
] as const;

function table(mode: BenchMode, results: RunResult[]): string {
  const col = (pick: (p: PhaseResult) => number, phase: (r: RunResult) => PhaseResult): Summary =>
    summarize(results.map((r) => pick(phase(r))));
  const lines = [
    `### ${mode} (${results.length} runs, ${results[0]?.elements} elements, ${results[0]?.nodes} DOM nodes)`,
    '',
    '| phase | done after ms (median / p95) | long-task ms (median / p95) | longest task ms (median / p95) | long tasks (median) | emitted KB, JSON chars (median) | events |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const [name, phase] of PHASES) {
    const ms = col((p) => p.ms, phase);
    const lt = col((p) => p.longTaskMs, phase);
    const longest = col((p) => p.maxTaskMs, phase);
    const count = col((p) => p.longTasks, phase);
    const bytes = col((p) => p.bytes, phase);
    const events = col((p) => p.events, phase);
    lines.push(
      `| ${name} | ${fmt(ms.median)} / ${fmt(ms.p95)} | ${fmt(lt.median)} / ${fmt(lt.p95)} | ${fmt(longest.median)} / ${fmt(longest.p95)} | ${fmt(count.median, 0)} | ${fmt(bytes.median / 1024, 0)} | ${fmt(events.median, 0)} |`,
    );
  }
  const append = summarize(results.map((r) => r.mutation.appendMs));
  const stormed = results.filter((r) => r.mutation.stormed).length;
  lines.push(
    '',
    `(the page's own \`appendChild\` of the batch, excluded from "done after", included in the long tasks: median ${fmt(append.median)} ms; ` +
      `the batch was recorded as a storm checkout in ${stormed} of ${results.length} runs; a longest task of 0 means none reached 50 ms)`,
  );
  return lines.join('\n');
}

/** The periodic checkout (#485): real-time windows, static vs adaptive cadence, big vs small DOM. */
async function runCadence(browser: Browser, script: string, seconds: number): Promise<string> {
  const lines = [
    `### checkout cadence over ${seconds} s (base 30 s, adaptive ceiling 60 s; a 1 Hz attribute change keeps the recorder live)`,
    '',
    '| page | cadence | snapshots | gaps s | snapshot ms each | total snapshot ms |',
    '|---|---|---|---|---|---|',
  ];
  for (const [label, rows] of [
    ['large (500 rows)', ROWS],
    ['small (5 rows)', 5],
  ] as const) {
    for (const adaptive of [false, true]) {
      const context = await browser.newContext();
      const page = await context.newPage();
      page.setDefaultTimeout((seconds + 120) * 1000);
      await page.setContent(buildPage(rows), { waitUntil: 'load' });
      await page.addScriptTag({ content: script });
      const r = (await page.evaluate(
        ([a, ms]) =>
          (
            window as unknown as {
              __bench: { runCadence(a: boolean, ms: number): Promise<unknown> };
            }
          ).__bench.runCadence(a as boolean, ms as number),
        [adaptive, seconds * 1000],
      )) as CadenceResult;
      await context.close();
      process.stderr.write(`  cadence ${label} ${adaptive ? 'adaptive' : 'static'} done\n`);
      lines.push(
        `| ${label}, ${r.elements} elements | ${adaptive ? 'adaptive' : 'static'} | ${r.snapshots} | ${r.gapsS.map((g) => fmt(g, 1)).join(', ')} | ${r.snapshotMs.map((v) => fmt(v)).join(', ')} | ${fmt(r.totalSnapshotMs)} |`,
      );
    }
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const { runs, modes, json, cadence, cadenceSeconds } = parseArgs(process.argv.slice(2));
  const script = await bundlePage();
  const browser = await chromium.launch({ headless: true });
  if (cadence) {
    try {
      process.stdout.write(`${await runCadence(browser, script, cadenceSeconds)}\n`);
    } finally {
      await browser.close();
    }
    return;
  }
  const version = browser.version();
  const all: Record<string, RunResult[]> = {};
  try {
    for (const mode of modes) all[mode] = await runMode(browser, script, mode, runs);
  } finally {
    await browser.close();
  }
  const cpu = cpus()[0]?.model ?? 'unknown CPU';
  const machine = {
    cpu,
    cores: cpus().length,
    memGB: Math.round(totalmem() / 2 ** 30),
    os: `${platform()} ${release()} ${arch()}`,
    node: process.version,
    chromium: version,
  };
  const report = [
    `Replay capture benchmark: ${ROWS} rows x ${DEFAULT_ROW_SHAPE.bars} bars (see bench/replay-capture/synthetic-dom.ts), SDK default masking.`,
    `Machine: ${machine.cpu}, ${machine.cores} cores, ${machine.memGB} GB, ${machine.os}, node ${machine.node}, Chromium ${machine.chromium} (headless).`,
    '',
    ...modes.map((m) => table(m, all[m] as RunResult[])),
  ].join('\n');
  process.stdout.write(`${report}\n`);
  if (json !== undefined) {
    mkdirSync(dirname(json), { recursive: true });
    writeFileSync(json, `${JSON.stringify({ machine, runs: all }, null, 2)}\n`);
  }
}

await main();
