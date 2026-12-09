#!/usr/bin/env node
// Async-origin CPU micro-benchmark (docs/design/async-origin-capture.md §15 ROUND 14 H): a page doing ~14,000 wrapped platform calls a
// second (each 16 ms frame: 200 `scheduler.yield()`, 50 `scheduler.postTask()`, 5 `HTMLImageElement.decode()` and 20 `close()` of a
// closed `AudioContext`, which rejects every time), with and without the REAL `@bugsee/browser` built from this checkout, in headless
// Chromium, Firefox and WebKit. Prints the busy milliseconds per frame (the time the frame's calls take to settle) for each.
//
//   node scripts/async-origin/bench.mjs [seconds per run = 20] [engines = chromium,firefox,webkit]
//
// Needs the workspace installed (esbuild and playwright come from @bugsee/instrumentation-tests) and the Playwright browsers.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(`${root}packages/instrumentation-tests/package.json`);
const { build } = require('esbuild');
const playwright = require('playwright');

const seconds = Number(process.argv[2] ?? 20);
const engines = (process.argv[3] ?? 'chromium,firefox,webkit').split(',');

const PAGE = `
import { launch } from './index';
const q = new URLSearchParams(location.search);
const B = (window.__B = { state: 'start' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), 1000))]);
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
(async () => {
  window.addEventListener('unhandledrejection', (e) => e.preventDefault());
  if (q.get('sdk') === '1') {
    await launch('bench-app-token', { endpoint: 'http://127.0.0.1:9', replay: false, persist: false, recover: false });
    // Arm the armed rows (image decode) as a real page's first unlocated stackless rejection would.
    const bad = new Image();
    bad.src = 'data:image/png;base64,AAAA';
    bad.decode().catch(() => {});
    await sleep(1500);
  }
  const closed = new AudioContext();
  await closed.close();
  const decode = async () => { const i = new Image(); i.src = png; try { await T(i.decode()); } catch {} };
  const closeClosed = async () => { try { await T(closed.close()); } catch {} };
  const hasYield = !!globalThis.scheduler?.yield;
  const hasPostTask = !!globalThis.scheduler?.postTask;
  let stop = false; let frames = 0; let busy = 0;
  const frame = async () => {
    if (stop) return;
    const start = performance.now();
    const ps = [];
    for (let k = 0; k < 200; k++) ps.push(hasYield ? scheduler.yield() : Promise.resolve());
    for (let k = 0; k < 50; k++) ps.push(hasPostTask ? scheduler.postTask(() => 1) : Promise.resolve());
    for (let k = 0; k < 5; k++) ps.push(decode());
    for (let k = 0; k < 20; k++) ps.push(closeClosed());
    await Promise.all(ps);
    frames++;
    busy += performance.now() - start;
    setTimeout(frame, 16);
  };
  frame();
  await sleep(Number(q.get('secs')) * 1000);
  stop = true;
  B.busyMsPerFrame = busy / frames;
  B.frames = frames;
  B.state = 'done';
})().catch((e) => { B.state = 'failed'; B.error = String(e); });
`;

const bundled = await build({
  stdin: { contents: PAGE, resolveDir: `${root}packages/browser/src`, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'error',
});
const script = bundled.outputFiles[0].text;
const server = createServer((req, res) => {
  if (req.url?.startsWith('/page.js')) {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(script);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><script type="module" src="/page.js"></script>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

for (const engine of engines) {
  const browser = await playwright[engine].launch({ headless: true });
  const row = {};
  for (const sdk of ['0', '1']) {
    const page = await browser.newPage();
    await page.goto(`${base}/?sdk=${sdk}&secs=${seconds}`);
    await page.waitForFunction(() => window.__B.state !== 'start', undefined, {
      timeout: (seconds + 30) * 1000,
    });
    const result = await page.evaluate(() => window.__B);
    if (result.state !== 'done') throw new Error(`${engine}: ${result.error}`);
    row[sdk === '1' ? 'sdk' : 'none'] = Number(result.busyMsPerFrame.toFixed(3));
    await page.close();
  }
  await browser.close();
  const extra = ((row.sdk / row.none - 1) * 100).toFixed(0);
  console.log(`${engine}: busy ms/frame none ${row.none}, sdk ${row.sdk} (+${extra}%)`);
}
server.close();
