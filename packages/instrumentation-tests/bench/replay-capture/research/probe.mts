// Research runner for issue #477. Drives `probe-page.ts` phase by phase in headless Chromium.
//
//   tsx bench/replay-capture/research/probe.mts [--runs 5] [--record <esm file>] [--count]
//        [--profile <dir>] [--dump <dir>] [--rows 500] [--options '<json>']
//
//   --record   alias `@bugsee/rrweb-record` to another ESM build of the fork (an unminified one for readable
//              profiles, or a patched variant to measure).
//   --count    count Element.matches/closest/getAttribute and Node.parentNode/childNodes calls per phase (a
//              separate run: the counters slow everything down, so timings of a counting run mean nothing).
//   --profile  write one .cpuprofile per phase of the FIRST run and print the top self-time functions.
//   --dump     write the events of each phase of the first run as JSON.
//   --options  extra rrweb record() options merged over the SDK defaults (JSON).
// Never gates on a number. HEADLESS ONLY.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type CDPSession, chromium, type Page } from 'playwright';
import { fmt, summarize } from '../stats';
import { buildPage } from '../synthetic-dom';
import type { ProbePhase, ProbeResult } from './probe-page';

const here = fileURLToPath(new URL('.', import.meta.url));

interface Args {
  runs: number;
  record?: string;
  count: boolean;
  profile?: string;
  dump?: string;
  rows: number;
  options: Record<string, unknown>;
  /** Research flags of the patched fork build (`globalThis.__rr477`). */
  flags?: Record<string, unknown>;
  /** The page reads layout right after its insert, so the layout of the new rows is charged to the page. */
  layoutFirst: boolean;
  /** `churn:<frames>x<k>`: the virtualized-list scenario instead of checkout + mutation batch. */
  churn?: { frames: number; k: number; tail?: boolean };
}

function parseArgs(argv: string[]): Args {
  const a: Args = { runs: 5, count: false, rows: 500, options: {}, layoutFirst: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--runs') a.runs = Number(next());
    else if (arg === '--record') a.record = next();
    else if (arg === '--count') a.count = true;
    else if (arg === '--profile') a.profile = next();
    else if (arg === '--dump') a.dump = next();
    else if (arg === '--rows') a.rows = Number(next());
    else if (arg === '--options') a.options = JSON.parse(next());
    else if (arg === '--flags') a.flags = JSON.parse(next());
    else if (arg === '--layout-first') a.layoutFirst = true;
    else if (arg === '--churn') {
      const [spec, kind] = next().split(':');
      const [frames, k] = (spec as string).split('x').map(Number);
      a.churn = { frames: frames as number, k: k as number, tail: kind === 'tail' };
    } else if (arg === '--no-record') a.options = { ...a.options, __noRecord: true };
    else throw new Error(`unknown argument ${arg}`);
  }
  if (a.options.__noRecord === true && a.churn === undefined)
    throw new Error(
      '--no-record is only meaningful with --churn (the snapshot phases need a recorder)',
    );
  return a;
}

async function bundle(record?: string): Promise<string> {
  const result = await build({
    entryPoints: [join(here, 'probe-page.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome110',
    write: false,
    minify: false,
    alias: record ? { '@bugsee/rrweb-record': record } : undefined,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

interface CpuProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}
interface CpuProfile {
  nodes: CpuProfileNode[];
  samples: number[];
  timeDeltas: number[];
}

/** Self time per function (ms), from the samples. */
function selfTimes(profile: CpuProfile): Map<string, number> {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const out = new Map<string, number>();
  for (let i = 0; i < profile.samples.length; i++) {
    const node = byId.get(profile.samples[i] as number);
    const dt = (profile.timeDeltas[i + 1] ?? 0) / 1000;
    if (!node) continue;
    const f = node.callFrame;
    const key = `${f.functionName || '(anonymous)'}${f.url ? ` :${f.lineNumber + 1}` : ''}`;
    out.set(key, (out.get(key) ?? 0) + dt);
  }
  return out;
}

/** Inclusive time per function name (ms): a sample counts once for every distinct function on its stack. */
function inclusiveTimes(profile: CpuProfile): Map<string, number> {
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const out = new Map<string, number>();
  for (let i = 0; i < profile.samples.length; i++) {
    const dt = (profile.timeDeltas[i + 1] ?? 0) / 1000;
    const seen = new Set<string>();
    let id: number | undefined = profile.samples[i];
    while (id !== undefined) {
      const node = byId.get(id);
      if (!node) break;
      const name = node.callFrame.functionName || '(anonymous)';
      if (!seen.has(name)) {
        seen.add(name);
        out.set(name, (out.get(name) ?? 0) + dt);
      }
      id = parent.get(id);
    }
  }
  return out;
}

const top = (m: Map<string, number>, n: number): string =>
  [...m.entries()]
    .filter(([k]) => !k.startsWith('(idle)') && !k.startsWith('(program)'))
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, v]) => `    ${v.toFixed(1).padStart(7)} ms  ${k}`)
    .join('\n');

async function phase(
  page: Page,
  cdp: CDPSession | undefined,
  name: ProbePhase,
  call: string,
  arg: unknown,
  profileDir: string | undefined,
): Promise<ProbeResult> {
  if (cdp) await cdp.send('Profiler.start');
  const result = (await page.evaluate(
    ([c, a]) => {
      const fn = (
        window as unknown as { __probe: Record<string, (x: unknown) => Promise<unknown>> }
      ).__probe[c as string];
      if (fn === undefined) throw new Error(`no probe phase ${String(c)}`);
      return fn(a);
    },
    [call, arg] as const,
  )) as ProbeResult;
  if (cdp && profileDir) {
    const { profile } = (await cdp.send('Profiler.stop')) as unknown as { profile: CpuProfile };
    writeFileSync(join(profileDir, `${name}.cpuprofile`), JSON.stringify(profile));
    process.stdout.write(`\n  [${name}] top self time\n${top(selfTimes(profile), 22)}\n`);
    process.stdout.write(`  [${name}] top inclusive\n${top(inclusiveTimes(profile), 22)}\n`);
  }
  return result;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const script = await bundle(args.record);
  const browser = await chromium.launch({ headless: true });
  const html = buildPage(args.rows);
  const results: Record<ProbePhase, ProbeResult[]> = { start: [], checkout: [], mutation: [] };
  const churnRows: Array<Record<string, number>> = [];
  try {
    for (let run = 0; run < args.runs; run++) {
      const context = await browser.newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(180_000);
      await page.setContent(html, { waitUntil: 'load' });
      await page.addScriptTag({ content: script });
      const first = run === 0;
      const profileDir = first ? args.profile : undefined;
      if (profileDir) mkdirSync(profileDir, { recursive: true });
      let cdp: CDPSession | undefined;
      if (profileDir) {
        cdp = await context.newCDPSession(page);
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
      }
      await page.evaluate((flags) => {
        (globalThis as unknown as { __rr477?: unknown }).__rr477 = flags;
      }, args.flags ?? {});
      const size = await page.evaluate(
        (o) => (window as unknown as { __probe: { init(o: unknown): unknown } }).__probe.init(o),
        { count: args.count, layoutFirst: args.layoutFirst },
      );
      if (first) process.stdout.write(`page: ${JSON.stringify(size)}\n`);
      results.start.push(await phase(page, cdp, 'start', 'start', args.options, profileDir));
      if (args.churn) {
        const perf = await context.newCDPSession(page);
        await perf.send('Performance.enable');
        const metric = async () => {
          const { metrics } = (await perf.send('Performance.getMetrics')) as {
            metrics: Array<{ name: string; value: number }>;
          };
          const get = (n: string) => metrics.find((m) => m.name === n)?.value ?? 0;
          return {
            script: get('ScriptDuration') * 1000,
            task: get('TaskDuration') * 1000,
            layout: get('LayoutDuration') * 1000,
            style: get('RecalcStyleDuration') * 1000,
          };
        };
        await page.waitForTimeout(300);
        const before = await metric();
        const r = (await page.evaluate(
          (o) =>
            (
              window as unknown as { __probe: { churn(o: unknown): Promise<unknown> } }
            ).__probe.churn(o),
          { ...args.churn, drainMs: Number(args.flags?.v6 ?? 0) },
        )) as ProbeResult;
        // the same validity gate as the three-phase path (a baseline without a recorder can only be checked for leaks)
        const churnCheck = (await page.evaluate(() =>
          (window as unknown as { __probe: { check(): unknown } }).__probe.check(),
        )) as { leaked: boolean; controlSeen: boolean };
        const noRecord = args.options.__noRecord === true;
        if (churnCheck.leaked || (!noRecord && !churnCheck.controlSeen))
          throw new Error(`invalid churn run: ${JSON.stringify(churnCheck)}`);
        if (!noRecord && r.events === 0)
          throw new Error('invalid churn run: the recorder emitted nothing');
        const after = await metric();
        churnRows.push({
          script: after.script - before.script,
          task: after.task - before.task,
          layout: after.layout - before.layout,
          style: after.style - before.style,
          kb: r.bytes / 1024,
          events: r.events,
        });
        await context.close();
        process.stderr.write(`  run ${run + 1}/${args.runs}\n`);
        continue;
      }
      await page.waitForTimeout(200);
      results.checkout.push(await phase(page, cdp, 'checkout', 'checkout', undefined, profileDir));
      await page.evaluate(() =>
        (
          window as unknown as { __probe: { prepareMutation(): Promise<void> } }
        ).__probe.prepareMutation(),
      );
      results.mutation.push(await phase(page, cdp, 'mutation', 'mutation', undefined, profileDir));
      const check = await page.evaluate(() =>
        (window as unknown as { __probe: { check(): unknown } }).__probe.check(),
      );
      if (first && args.dump) {
        mkdirSync(args.dump, { recursive: true });
        for (const p of ['start', 'checkout', 'mutation'] as const) {
          const json = await page.evaluate(
            (pp) =>
              (window as unknown as { __probe: { events(p: string): string } }).__probe.events(pp),
            p,
          );
          writeFileSync(join(args.dump, `${p}.json`), json);
        }
      }
      await page.evaluate(() =>
        (window as unknown as { __probe: { stop(): void } }).__probe.stop(),
      );
      await context.close();
      const c = check as { leaked: boolean; controlSeen: boolean };
      if (c.leaked || !c.controlSeen) throw new Error(`invalid run: ${JSON.stringify(c)}`);
      process.stderr.write(`  run ${run + 1}/${args.runs}\n`);
    }
  } finally {
    await browser.close();
  }
  if (args.churn) {
    process.stdout.write(
      `\nchurn ${args.churn.frames} frames x ${args.churn.k} rows (median of ${churnRows.length}):\n`,
    );
    for (const k of ['script', 'task', 'layout', 'style', 'kb', 'events'])
      process.stdout.write(
        `  ${k.padEnd(8)} ${fmt(summarize(churnRows.map((r) => r[k] as number)).median)}\n`,
      );
    return;
  }
  process.stdout.write(
    `\n| phase | ms median / p95 / min | first JSON.stringify ms | KB | events |\n|---|---|---|---|---|\n`,
  );
  for (const p of ['start', 'checkout', 'mutation'] as const) {
    const ms = summarize(results[p].map((r) => r.ms));
    const kb = summarize(results[p].map((r) => r.bytes / 1024));
    const ev = summarize(results[p].map((r) => r.events));
    const js = summarize(results[p].map((r) => r.extra?.stringifyMs ?? Number.NaN));
    process.stdout.write(
      `| ${p} | ${fmt(ms.median)} / ${fmt(ms.p95)} / ${fmt(ms.min)} | ${fmt(js.median)} | ${fmt(kb.median, 0)} | ${fmt(ev.median, 0)} |\n`,
    );
  }
  if (args.count) {
    process.stdout.write('\ncalls per phase (first run):\n');
    for (const p of ['start', 'checkout', 'mutation'] as const)
      process.stdout.write(`  ${p}: ${JSON.stringify(results[p][0]?.calls)}\n`);
  }
}

await main();
