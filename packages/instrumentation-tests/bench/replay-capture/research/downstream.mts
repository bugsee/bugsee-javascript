// Research runner for issue #477: times the SDK's per-event downstream steps on dumped events.
//   tsx bench/replay-capture/research/downstream.mts <dump dir from probe.mts --dump> [--reps 5]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const here = fileURLToPath(new URL('.', import.meta.url));
const dir = process.argv[2];
if (!dir) throw new Error('usage: downstream.mts <dump dir> [--reps N]');
const repsAt = process.argv.indexOf('--reps');
const reps = repsAt > 0 ? Number(process.argv[repsAt + 1]) : 5;

const bundled = await build({
  entryPoints: [join(here, 'downstream-page.ts')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome110',
  write: false,
});
const script = bundled.outputFiles[0]?.text ?? '';
const browser = await chromium.launch({ headless: true });
try {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(300_000);
  await page.goto('about:blank');
  // IndexedDB and workers need a real origin: serve one trivial page.
  await page.route('http://probe.local/', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>probe</title>' }),
  );
  await page.goto('http://probe.local/');
  await page.addScriptTag({ content: script });
  for (const phase of ['checkout', 'mutation']) {
    const events = JSON.parse(readFileSync(join(dir, `${phase}.json`), 'utf8')) as Array<{
      type: number;
    }>;
    const big = events.reduce((a, b) =>
      JSON.stringify(b).length > JSON.stringify(a).length ? b : a,
    );
    const result = await page.evaluate(
      ([json, n]) =>
        (
          window as unknown as { __down: { run(j: string, r: number): Promise<unknown> } }
        ).__down.run(json as string, n as number),
      [JSON.stringify(big), reps] as const,
    );
    process.stdout.write(`\n${phase} (largest event, type ${big.type}):\n`);
    for (const [k, v] of Object.entries(result as Record<string, number>))
      process.stdout.write(`  ${k.padEnd(30)} ${Number.isInteger(v) ? v : v.toFixed(2)}\n`);
  }
} finally {
  await browser.close();
}
