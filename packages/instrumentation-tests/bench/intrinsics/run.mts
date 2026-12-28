// Benchmark of the definitions `@bugsee/util` `intrinsics.ts` takes over when a library replaced a built-in before the SDK loaded (#970):
// each against the built-in, in ns per item. `Array.from` is called detached, as `ArrayFrom` is (Chromium has a faster path for `Array.from(x)`).
// They run only on such a page (`Object.hasOwn`'s also on Safari before 15.4).
//
//   pnpm --filter @bugsee/instrumentation-tests bench:intrinsics [--runs 7] [--engine chromium|firefox|webkit|all]
//
// OPT-IN, never part of `pnpm test` or CI, never fails on a timing (only when a measured definition is not ours or answers differently).
// HEADLESS ONLY. One fresh page per sample. Compare two runs on one machine, not across machines.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';
import type { Sample } from './page';

interface Bench {
  invalid(): string[];
  sample(round: number): Sample[];
}

const here = fileURLToPath(new URL('.', import.meta.url));
const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] as string);
};
const runs = Number(arg('runs', '7'));
const engine = arg('engine', 'chromium');
const launchers = { chromium, firefox, webkit } as const;
const engines = (
  engine === 'all' ? ['chromium', 'firefox', 'webkit'] : [engine]
) as (keyof typeof launchers)[];
const quantile = (xs: number[], at: number): number =>
  [...xs].sort((a, b) => a - b)[Math.round((xs.length - 1) * at)] as number;
const cell = (xs: number[]): string =>
  `${quantile(xs, 0.5).toFixed(1)} [${quantile(xs, 0.25).toFixed(1)}-${quantile(xs, 0.75).toFixed(1)}]`;

const bundle = async (entry: string): Promise<string> => {
  const built = await build({
    entryPoints: [`${here}${entry}`],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  return built.outputFiles[0]?.text as string;
};
const scripts = [await bundle('broken.ts'), await bundle('page.ts')];

for (const name of engines) {
  const browser = await launchers[name].launch({ headless: true });
  try {
    const samples: Sample[][] = [];
    for (let round = 0; round < runs; round += 1) {
      const page = await browser.newPage();
      page.setDefaultTimeout(300_000);
      for (const content of scripts) await page.addScriptTag({ content });
      if (round === 0) {
        const problems = await page.evaluate(() =>
          (globalThis as unknown as { __bench: Bench }).__bench.invalid(),
        );
        if (problems.length > 0) throw new Error(`invalid run:\n${problems.join('\n')}`);
      }
      samples.push(
        await page.evaluate(
          (r) => (globalThis as unknown as { __bench: Bench }).__bench.sample(r),
          round,
        ),
      );
      await page.close();
    }
    console.log(`\n${name} ${browser.version()}: ns per item, median [p25-p75], ${runs} samples`);
    console.log('case | built-in | ours');
    for (const [i, first] of (samples[0] as Sample[]).entries()) {
      const column = (side: 'native' | 'own'): string =>
        cell(samples.map((s) => (s[i] as Sample)[side]));
      console.log(`${first.name} | ${column('native')} | ${column('own')}`);
    }
  } finally {
    await browser.close();
  }
}
