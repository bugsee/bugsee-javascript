// REAL-BROWSER e2e for #482: the opt-in report-time gzip worker (`replay: { compressionWorker }`). On Chromium, Firefox and WebKit:
//   - worker ON: the report's replay.bin is gzipped by the worker (a Worker is built from a blob: URL, the stream encoder posts the text, the
//     worker answers) and the upload is a valid replay;
//   - CSP `worker-src 'none'`: the worker cannot be built, ONE onError, the replay is gzipped on the main thread and the report uploads;
//   - Trusted Types enforced (`require-trusted-types-for 'script'`): through the SDK's named `bugsee-worker` policy, through an allowlist
//     that includes it, through the application's own policy; and an allowlist that refuses everything falls back with ONE onError;
//   - a worker that CRASHES or goes SILENT mid-report: the report still uploads with a valid replay, from the main-thread encoder.
// The harness wraps `window.Worker` (before the SDK loads) to observe the SDK's worker and to inject the crash / silence.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { assertBundleIntegrity, parseBundles, startMockCollector } from '@bugsee/e2e-kit';
import { GZIP_WORKER_SOURCE } from '@bugsee/replay/gzip-worker-source';
import { build } from 'esbuild';
import { gunzipSync, strFromU8 } from 'fflate';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const PAGE = `<!doctype html><html><head><title>compression worker e2e</title></head><body>
<h1>Acme</h1><p>some text</p><div id="rows"></div>
<script src="/scenario.js"></script></body></html>`;

async function bundleScenario(): Promise<string> {
  const result = await build({
    entryPoints: [scenarioPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

async function startPageServer(
  script: string,
  csp: string | undefined,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/gzip-worker.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(GZIP_WORKER_SOURCE);
      return;
    }
    if ((req.url ?? '/').startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      ...(csp !== undefined ? { 'content-security-policy': csp } : {}),
    });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface Outcome {
  /** The replay events of the uploaded bundle. */
  replayTypes: number[];
  /** `<p>` nodes in the replay: the page has one at the first snapshot and adds 20 afterwards, so fewer than 21 means later events were lost. */
  paragraphs: number;
  sdkErrors: string[];
  pageErrors: string[];
  violations: string[];
  /** Every Worker the page constructed: its URL scheme and the ops it was sent / answered. */
  workers: { url: string; sent: string[]; recv: string[] }[];
}

type WorkerMode = 'normal' | 'crash' | 'silent';

describe.each(ENGINES)('replay compression worker - real $name (#482)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function run(
    csp: string | undefined,
    compressionWorker: unknown,
    options: { mode?: WorkerMode; appPolicy?: boolean; initScript?: () => void } = {},
  ): Promise<Outcome | 'unsupported'> {
    const collector = await startMockCollector();
    const server = await startPageServer(script, csp);
    const context = await browser.newContext();
    const pageErrors: string[] = [];
    try {
      const page = await context.newPage();
      page.on('pageerror', (e) => pageErrors.push(String(e)));
      if (options.initScript !== undefined) await page.addInitScript(options.initScript);
      await page.addInitScript((mode: WorkerMode) => {
        const w = window as unknown as Record<string, unknown>;
        const violations: string[] = [];
        w.__violations = violations;
        document.addEventListener('securitypolicyviolation', (e) => {
          violations.push(`${e.violatedDirective} ${e.blockedURI} ${e.sample}`);
        });
        // Observe the SDK's worker, and (the failure scenarios) break it exactly when the report asks it to finish.
        const records: { url: string; sent: string[]; recv: string[] }[] = [];
        w.__workers = records;
        const Native = window.Worker;
        window.Worker = class extends Native {
          constructor(url: string | URL, init?: WorkerOptions) {
            super(url, init);
            const record = {
              url: String(url).slice(0, 5),
              sent: [] as string[],
              recv: [] as string[],
            };
            records.push(record);
            const post = this.postMessage.bind(this) as (m: unknown, t?: unknown) => void;
            this.postMessage = ((message: { op: string }, transfer?: unknown) => {
              record.sent.push(message.op);
              if (message.op === 'end' && mode === 'crash') {
                queueMicrotask(() => this.dispatchEvent(new ErrorEvent('error')));
                return;
              }
              if (message.op === 'end' && mode === 'silent') return;
              post(message, transfer);
            }) as typeof this.postMessage;
            this.addEventListener('message', (e) =>
              record.recv.push((e.data as { op: string }).op),
            );
          }
        } as typeof Worker;
      }, options.mode ?? 'normal');
      await page.addInitScript(
        ([collectorUrl, worker, withAppPolicy]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
          let compression: unknown = worker;
          if (withAppPolicy) {
            const tt = (
              window as unknown as {
                trustedTypes?: {
                  createPolicy(n: string, p: { createScriptURL(u: string): string }): unknown;
                };
              }
            ).trustedTypes;
            compression = {
              trustedTypesPolicy: tt?.createPolicy('app-worker-policy', {
                createScriptURL: (u: string) => u,
              }),
            };
          }
          w.__E2E_OPTIONS__ = { replay: { compressionWorker: compression } };
        },
        [collector.url, compressionWorker, options.appPolicy === true] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      if (
        csp?.includes('trusted-types') &&
        !(await page.evaluate(() => 'trustedTypes' in window))
      ) {
        return 'unsupported';
      }
      await page.waitForTimeout(1500); // the lazy replay import and the recorder start
      if (compressionWorker !== undefined || options.appPolicy === true) {
        // The worker is used only once it answered `ready` (a report earlier than that is gzipped on the main thread, silently): wait for
        // that, or for the page's refusal to be told, rather than for a fixed time.
        await page.waitForFunction(
          () => {
            const w = window as unknown as {
              __workers: { recv: string[] }[];
              __sdkErrors: string[];
            };
            return (
              w.__workers.some((worker) => worker.recv.includes('ready')) ||
              w.__sdkErrors.some((error) => /gzip worker/i.test(error))
            );
          },
          undefined,
          { timeout: 20_000 },
        );
      }
      await page.evaluate(() => {
        const rows = document.getElementById('rows') as HTMLElement;
        for (let i = 0; i < 20; i++) {
          const p = document.createElement('p');
          p.textContent = `row-${i}`;
          p.className = 'bugsee-show';
          rows.append(p);
        }
      });
      await page.waitForTimeout(500);
      await page.evaluate(() => {
        void (
          window as unknown as { __bugsee: { logException(e: unknown): Promise<unknown> } }
        ).__bugsee.logException(new Error('e2e'));
      });
      const deadline = Date.now() + 40_000;
      while (collector.uploads.length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const read = <T>(key: string) =>
        page.evaluate((k) => (window as unknown as Record<string, T>)[k], key);
      const [bundle] = parseBundles(collector);
      expect(bundle, 'the report was uploaded').toBeDefined();
      assertBundleIntegrity(bundle as NonNullable<typeof bundle>);
      const bin = (bundle as NonNullable<typeof bundle>).files['replay.bin'];
      expect(bin, 'the replay is in the report').toBeDefined();
      const text = strFromU8(gunzipSync(bin as Uint8Array));
      const events = JSON.parse(text) as { type: number }[];
      return {
        replayTypes: events.map((e) => e.type),
        paragraphs: text.split('"tagName":"p"').length - 1,
        sdkErrors: (await read<string[]>('__sdkErrors')) ?? [],
        pageErrors,
        violations: (await read<string[]>('__violations')) ?? [],
        workers: (await read<Outcome['workers']>('__workers')) ?? [],
      };
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }

  const gzipErrors = (out: Outcome) => out.sdkErrors.filter((e) => /gzip worker/i.test(e));
  const expectValidReplay = (out: Outcome) => {
    expect(out.replayTypes).toContain(2); // the FullSnapshot
    expect(out.replayTypes.length).toBeGreaterThan(2);
    expect(out.paragraphs).toBeGreaterThanOrEqual(21); // the incremental events survive the worker / the fallback
    expect(out.pageErrors).toEqual([]);
  };
  const expectWorkerUsed = (out: Outcome, url = 'blob:') => {
    expectValidReplay(out);
    expect(out.workers).toHaveLength(1);
    expect(out.workers[0]?.url).toBe(url);
    expect(out.workers[0]?.sent).toEqual(expect.arrayContaining(['init', 'begin', 'push', 'end']));
    expect(out.workers[0]?.recv).toEqual(['ready', 'done']);
    expect(gzipErrors(out)).toEqual([]);
  };
  const expectFellBack = (out: Outcome, error: RegExp) => {
    expectValidReplay(out);
    expect(gzipErrors(out)).toHaveLength(1);
    expect(gzipErrors(out)[0]).toMatch(error);
    expect(out.workers.every((w) => !w.recv.includes('done'))).toBe(true);
  };

  it('worker on: the report is gzipped by the worker and uploads a valid replay', async () => {
    const out = (await run(undefined, true)) as Outcome;
    expectWorkerUsed(out);
    expect(out.violations).toEqual([]);
  }, 120_000);

  it('worker off (default): no Worker is built', async () => {
    const out = (await run(undefined, undefined)) as Outcome;
    expectValidReplay(out);
    expect(out.workers).toEqual([]);
  }, 120_000);

  it("CSP worker-src 'none': ONE onError, the replay is gzipped on the main thread, the report uploads", async () => {
    const out = (await run("worker-src 'none'", true)) as Outcome;
    expectFellBack(out, /gzip worker/i);
    expect(out.violations.length).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it("CSP worker-src 'self' (no blob:): the self-hosted workerUrl serves the worker", async () => {
    const out = (await run("worker-src 'self'", { workerUrl: '/gzip-worker.js' })) as Outcome;
    expectWorkerUsed(out, '/gzip');
    expect(out.violations).toEqual([]);
  }, 120_000);

  it("CSP worker-src 'self' without workerUrl: the blob: worker is refused, ONE onError, the report uploads", async () => {
    const out = (await run("worker-src 'self'", true)) as Outcome;
    expectFellBack(out, /gzip worker/i);
  }, 120_000);

  it('a worker that crashes while the report is built: the report still uploads, gzipped on the main thread', async () => {
    const out = (await run(undefined, true, { mode: 'crash' })) as Outcome;
    expectFellBack(out, /failed to start or crashed/);
    expect(out.workers[0]?.sent).toContain('end');
  }, 120_000);

  it('a worker that goes silent: after timeoutMs the report is gzipped on the main thread and uploads', async () => {
    const out = (await run(undefined, { timeoutMs: 500 }, { mode: 'silent' })) as Outcome;
    expectFellBack(out, /did not answer within 500 ms/);
  }, 120_000);

  describe('Trusted Types', () => {
    const TT = "require-trusted-types-for 'script'";

    it("enforcing page, no allowlist: the SDK's named bugsee-worker policy builds the worker, no violation", async (ctx) => {
      const out = await run(TT, true);
      if (out === 'unsupported') return ctx.skip();
      expectWorkerUsed(out);
      expect(out.violations).toEqual([]);
    }, 120_000);

    it('an allowlist that includes bugsee-worker: the worker is used, no violation', async (ctx) => {
      const out = await run(`${TT}; trusted-types bugsee-worker`, true);
      if (out === 'unsupported') return ctx.skip();
      expectWorkerUsed(out);
      expect(out.violations).toEqual([]);
    }, 120_000);

    it("an allowlist without it, but the app's own policy in replay.compressionWorker: the worker is used", async (ctx) => {
      const out = await run(`${TT}; trusted-types app-worker-policy`, undefined, {
        appPolicy: true,
      });
      if (out === 'unsupported') return ctx.skip();
      expectWorkerUsed(out);
      expect(out.violations).toEqual([]); // the app's policy is tried first: bugsee-worker is never created
    }, 120_000);

    it('an allowlist that refuses every name: ONE onError, main-thread gzip, the report uploads', async (ctx) => {
      const out = await run(`${TT}; trusted-types some-other-policy`, true);
      if (out === 'unsupported') return ctx.skip();
      expectValidReplay(out);
      expect(gzipErrors(out)).toHaveLength(1);
      expect(out.workers).toEqual([]);
    }, 120_000);
  });
});
