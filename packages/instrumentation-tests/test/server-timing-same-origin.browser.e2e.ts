// REAL-BROWSER e2e of the SAME-ORIGIN BE->FE span link with NO BACKEND configuration (issue #573; the page
// propagates its trace, #579): a real `@bugsee/bugsee` NODE server (default options: `traceResponse` untouched) serves the page AND its API on one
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
  name,
  launch,
}) => {
  let browser: Browser;
  let collector: MockCollector;
  let backend: { url: string; stop: () => Promise<void> };
  let dir: string;
  let page: Page;
  let traceId: string;

  // Load the page and start the SDK on it; every call is a fresh pageload, so a fresh trace.
  async function boot(propagate = true): Promise<void> {
    await page.goto(backend.url);
    await page.evaluate(
      ([c, b, p]) => {
        const win = window as unknown as {
          __E2E_COLLECTOR__: string;
          __E2E_BACKEND__: string;
          __E2E_PROPAGATE__: boolean;
        };
        win.__E2E_COLLECTOR__ = c as string;
        win.__E2E_BACKEND__ = b as string;
        win.__E2E_PROPAGATE__ = p as boolean;
      },
      [collector.url, backend.url, propagate],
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

  it('with a default backend (the page propagates its trace) the browser http.client span adopts the backend http.server span id', async () => {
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
        (t) => t.operation === 'http.server' && String(t.name).endsWith('/api/cached'),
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
    const after = (await httpSpans(page)).find((s) => s.description?.endsWith('/api/cached'));
    // The first request's span id must never be adopted for the second request.
    const adopted = after?.attributes?.[SERVER_SPAN_ATTR];
    expect(adopted).not.toBe(firstSpanId);
    if (adopted !== undefined) {
      // The engine refetched (WebKit headless does): the id must be the SECOND request's own, which the
      // backend reports to the collector asynchronously.
      const until = Date.now() + 15_000;
      while (!served().some((t) => t.spanId === adopted) && Date.now() < until)
        await new Promise((r) => setTimeout(r, 100));
      expect(served().find((t) => t.spanId === adopted)?.traceId).toBe(traceId);
    } else {
      expect(served()).toHaveLength(1); // replayed from the cache: the server never saw the second request
    }
    // Chromium reliably serves max-age responses from its cache, so the replay branch must really run there
    // (otherwise this test would pass without exercising #579).
    if (name === 'Chromium') expect(adopted).toBeUndefined();
  });
  // The default browser config sends NO traceparent, so there is no trace id to verify a header against (#579).
  // The link is then adopted only when the matching Resource Timing entry proves a network delivery.
  describe('without an outgoing traceparent (propagateTrace: false)', () => {
    const fetchIt = (u: string) =>
      page.evaluate(
        (x) => (window as unknown as { __fetch: (y: string) => Promise<string> }).__fetch(x),
        u,
      );
    const served = (needle: string) =>
      (collector.transactions as Array<Record<string, unknown>>).filter(
        (t) => t.operation === 'http.server' && String(t.name).endsWith(needle),
      );
    const spanFor = async (needle: string) =>
      (await httpSpans(page)).find((s) => s.description?.endsWith(needle));
    const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 15_000) => {
      const until = Date.now() + ms;
      while (!(await cond()) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    };

    it('a fresh network response is adopted', async () => {
      await boot(false);
      await fetchIt(`${backend.url}/api/nop-fresh`);
      await waitFor(() => served('/api/nop-fresh').length === 1);
      const serverSpanId = String(served('/api/nop-fresh')[0]?.spanId);
      expect(serverSpanId).toMatch(/^[0-9a-f]{16}$/);
      await waitFor(
        async () => (await spanFor('/api/nop-fresh'))?.attributes?.[SERVER_SPAN_ATTR] !== undefined,
      );
      expect((await spanFor('/api/nop-fresh'))?.attributes?.[SERVER_SPAN_ATTR]).toBe(serverSpanId);
    });

    it('a response replayed from the HTTP cache is not adopted', async () => {
      await boot(false);
      await fetchIt(`${backend.url}/api/cached-np`); // populates the cache with ITS ids
      await waitFor(() => served('/api/cached-np').length === 1);
      expect(served('/api/cached-np')).toHaveLength(1);
      const firstSpanId = String(served('/api/cached-np')[0]?.spanId);

      await boot(false); // a new page load asks again
      await fetchIt(`${backend.url}/api/cached-np`);
      await waitFor(async () => (await spanFor('/api/cached-np')) !== undefined);
      expect(await spanFor('/api/cached-np')).toBeDefined();
      await new Promise((r) => setTimeout(r, 1500));
      const adopted = (await spanFor('/api/cached-np'))?.attributes?.[SERVER_SPAN_ATTR];
      expect(adopted).not.toBe(firstSpanId);
      if (adopted !== undefined) {
        // the engine refetched: the id must be the SECOND request's own
        await waitFor(() => served('/api/cached-np').some((t) => t.spanId === adopted));
        expect(served('/api/cached-np').some((t) => t.spanId === adopted)).toBe(true);
      } else {
        expect(served('/api/cached-np')).toHaveLength(1);
      }
      if (name === 'Chromium') expect(adopted).toBeUndefined();
    });
  });
});
