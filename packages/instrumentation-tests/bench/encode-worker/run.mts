// Gzip-worker benchmark (#482): what the MAIN THREAD pays at REPORT time for one big replay event (default 8.5 MB), with the replay stream
// encoder gzipping on the main thread (`main`) versus through the optional gzip worker (`worker`).
//
//   pnpm --filter @bugsee/instrumentation-tests bench:encode-worker [--runs 7] [--mb 8.5] [--engine chromium|firefox|webkit|all] [--parts]
//
// `--parts` also prints the main-thread cost of the pieces of the CAPTURE path (UTF-8 encode, the ASCII scan the size cap needs, posting the
// string): the numbers that showed a capture-path worker does not pay off (docs/research/dom-capture-cost, section 6).
// OPT-IN, never part of `pnpm test` or CI, never fails on a timing. HEADLESS ONLY. One fresh page per variant.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import type { Sample } from './page';

const here = fileURLToPath(new URL('.', import.meta.url));
const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] as string);
};
const runs = Number(arg('runs', '7'));
const mb = Number(arg('mb', '8.5'));
const engines =
  arg('engine', 'chromium') === 'all'
    ? ['chromium', 'firefox', 'webkit']
    : [arg('engine', 'chromium')];
const median = (xs: number[]): number =>
  [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
const range = (xs: number[]): string =>
  `${Math.min(...xs).toFixed(1)}-${Math.max(...xs).toFixed(1)}`;

const built = await build({
  entryPoints: [`${here}page.ts`],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
});
const script = built.outputFiles[0]?.text as string;

// IndexedDB and workers need a real origin (about:blank is opaque).
const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>bench</title>');
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const launchers = { chromium, firefox, webkit } as const;
try {
  for (const engine of engines) {
    const browser: Browser = await launchers[engine as keyof typeof launchers].launch({
      headless: true,
    });
    try {
      console.log(`\n${engine}: ${mb} MB event, ${runs} samples per variant, median (min-max), ms`);
      console.log('report path   main-thread sync        main-thread blocked     wall');
      for (const mode of ['main', 'worker'] as const) {
        const context = await browser.newContext();
        const page = await context.newPage();
        page.setDefaultTimeout(300_000);
        await page.goto(origin);
        await page.addScriptTag({ content: script });
        const xs = (await page.evaluate(
          ([m, r, b]) =>
            (
              globalThis as unknown as {
                __bench: { report(m: string, r: number, b: number): Promise<unknown> };
              }
            ).__bench.report(m, r, b),
          [mode, runs, mb] as const,
        )) as Sample[];
        const col = (pick: (s: Sample) => number): string =>
          `${median(xs.map(pick)).toFixed(1).padStart(6)} (${range(xs.map(pick))})`.padEnd(24);
        console.log(
          `${mode.padEnd(13)} ${col((s) => s.sync)}${col((s) => s.blocked)}${col((s) => s.wall)}`,
        );
        await context.close();
      }
      if (process.argv.includes('--parts')) {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto(origin);
        await page.addScriptTag({ content: script });
        console.log(
          'capture parts',
          await page.evaluate(
            (m) =>
              JSON.stringify(
                (globalThis as unknown as { __bench: { parts(m: number): unknown } }).__bench.parts(
                  m,
                ),
              ),
            mb,
          ),
        );
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
}
