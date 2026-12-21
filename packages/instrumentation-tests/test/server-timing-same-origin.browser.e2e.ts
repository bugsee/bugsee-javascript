// REAL-BROWSER e2e of the SAME-ORIGIN BE->FE span link with NO configuration (issue #573): a real
// `@bugsee/bugsee` NODE server (default options: `traceResponse` untouched) serves the page AND its API on one
// origin, so the browser reads `traceresponse` / `Server-Timing` straight off the response. The page's
// `http.client` span must adopt EXACTLY the backend `http.server` span id of its request, in Chromium, Firefox
// and WebKit.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type MockCollector, startMockCollector } from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTsx } from './runtimes';
import { bundleEntry } from './support/browser-harness';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const scenarioPath = fileURLToPath(new URL('../app/server-timing-scenario.ts', import.meta.url));
const backendPath = fileURLToPath(
  new URL('../app/server-timing-same-origin-backend.ts', import.meta.url),
);

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const SERVER_SPAN_ATTR = 'bugsee.server_span_id';

function startBackend(
  collectorUrl: string,
  scenarioFile: string,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const tsx = resolveTsx();
  if (tsx === undefined)
    throw new Error('tsx did not resolve; it is a devDependency of this package');
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(tsx, [backendPath], {
      cwd: pkgRoot,
      env: { ...process.env, BUGSEE_E2E_COLLECTOR: collectorUrl, E2E_SCENARIO_FILE: scenarioFile },
    });
    let out = '';
    let err = '';
    child.stderr?.on('data', (c: Buffer) => {
      err += c.toString();
    });
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString();
      const m = /listening (\d+)/.exec(out);
      if (m !== null) {
        resolve({
          url: `http://127.0.0.1:${m[1]}`,
          stop: () =>
            new Promise<void>((done) => {
              if (child.exitCode !== null || child.signalCode !== null) return done();
              const hardKill = setTimeout(() => child.kill('SIGKILL'), 5000);
              child.once('exit', () => {
                clearTimeout(hardKill);
                done();
              });
              child.kill('SIGTERM');
            }),
        });
      }
    });
    child.on('exit', (code) =>
      reject(new Error(`backend exited (${code}) before listening: ${err}`)),
    );
    child.on('error', reject);
  });
}

async function httpSpans(
  page: Page,
): Promise<Array<{ description?: string; attributes?: Record<string, unknown> }>> {
  return page.evaluate(() => (window as unknown as { __httpSpans: () => never[] }).__httpSpans());
}

describe.each(ENGINES)('same-origin default traceResponse backend span id — $name', ({
  launch,
}) => {
  let browser: Browser;
  let collector: MockCollector;
  let backend: { url: string; stop: () => Promise<void> };
  let dir: string;
  let page: Page;
  let traceId: string;

  // Load the page and start the SDK on it; every call is a fresh pageload, so a fresh trace.
  async function boot(): Promise<void> {
    await page.goto(backend.url);
    await page.evaluate(
      ([c, b]) => {
        const win = window as unknown as { __E2E_COLLECTOR__: string; __E2E_BACKEND__: string };
        win.__E2E_COLLECTOR__ = c as string;
        win.__E2E_BACKEND__ = b as string;
      },
      [collector.url, backend.url],
    );
    await page.addScriptTag({ url: `${backend.url}/scenario.js` });
    await page.waitForFunction(
      () => (window as unknown as { __ready?: boolean }).__ready === true,
      undefined,
      { timeout: 45_000 },
    );
    traceId = await page.evaluate(() => (window as unknown as { __traceId: string }).__traceId);
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bugsee-same-origin-'));
    const scenarioFile = join(dir, 'scenario.js');
    writeFileSync(scenarioFile, await bundleEntry(scenarioPath));
    collector = await startMockCollector();
    backend = await startBackend(collector.url, scenarioFile);
    browser = await launch();
    page = await (await browser.newContext()).newPage();
    await boot();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await backend?.stop();
    await collector?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('with no configuration the browser http.client span adopts the backend http.server span id', async () => {
    await page.evaluate(
      (u) => (window as unknown as { __fetch: (x: string) => Promise<string> }).__fetch(u),
      `${backend.url}/api/one`,
    );
    const deadline = Date.now() + 15_000;
    let serverSpanId: string | undefined;
    while (serverSpanId === undefined && Date.now() < deadline) {
      const txn = (collector.transactions as Array<Record<string, unknown>>).find(
        (t) =>
          t.traceId === traceId &&
          t.operation === 'http.server' &&
          String(t.name).includes('/api/one'),
      );
      serverSpanId = txn === undefined ? undefined : String(txn.spanId);
      if (serverSpanId === undefined) await new Promise((r) => setTimeout(r, 50));
    }
    expect(serverSpanId).toMatch(/^[0-9a-f]{16}$/);
    let stamped: unknown;
    while (stamped === undefined && Date.now() < deadline) {
      const span = (await httpSpans(page)).find((s) => s.description?.endsWith('/api/one'));
      stamped = span?.attributes?.[SERVER_SPAN_ATTR];
      if (stamped === undefined) await new Promise((r) => setTimeout(r, 50));
    }
    expect(stamped).toBe(serverSpanId);
  });

  it("a response replayed from the HTTP cache of an EARLIER trace is not adopted as this request's backend span (#579)", async () => {
    const fetchIt = (u: string) =>
      page.evaluate(
        (x) => (window as unknown as { __fetch: (y: string) => Promise<string> }).__fetch(x),
        u,
      );
    // Page load 1 populates the HTTP cache with the response and ITS ids.
    await fetchIt(`${backend.url}/api/cached`);
    const firstTrace = traceId;
    const served = () =>
      (collector.transactions as Array<Record<string, unknown>>).filter(
        (t) => t.operation === 'http.server' && String(t.name).includes('/api/cached'),
      );
    const deadline = Date.now() + 15_000;
    while (served().length < 1 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    expect(served()).toHaveLength(1);
    const firstSpanId = String(served()[0]?.spanId);

    // Page load 2 (a NEW trace) asks again and is answered by the cache, so the server never sees it.
    await boot();
    expect(traceId).not.toBe(firstTrace);
    await fetchIt(`${backend.url}/api/cached`);
    const spanDeadline = Date.now() + 15_000;
    // Wait until the client span exists, then give any (wrongly) late enrichment time to land.
    let span: { attributes?: Record<string, unknown> } | undefined;
    while (span === undefined && Date.now() < spanDeadline) {
      span = (await httpSpans(page)).find((s) => s.description?.endsWith('/api/cached'));
      if (span === undefined) await new Promise((r) => setTimeout(r, 50));
    }
    expect(span).toBeDefined();
    await new Promise((r) => setTimeout(r, 1500));
    // An engine that refetched has its second server transaction in flight to the collector: wait for it.
    const settle = Date.now() + 3000;
    while (served().length < 2 && Date.now() < settle) await new Promise((r) => setTimeout(r, 100));
    const after = (await httpSpans(page)).find((s) => s.description?.endsWith('/api/cached'));
    // Whatever the engine did, the first request's span id must never be adopted for the second request:
    // replayed from the cache (the server saw one request) -> nothing adopted; revalidated/refetched (the
    // server saw two; WebKit headless does this) -> the SECOND request's own span id.
    const adopted = after?.attributes?.[SERVER_SPAN_ATTR];
    expect(adopted).not.toBe(firstSpanId);
    if (served().length === 1) expect(adopted).toBeUndefined();
    else expect(adopted).toBe(String(served()[1]?.spanId));
  });
});
