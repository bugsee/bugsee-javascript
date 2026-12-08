// REAL-BROWSER e2e of attachment data (round 20), in headless Chromium, Firefox and WebKit, asserted on the bundles the collector got.
// Data that only CLAIMS to be bytes (an object with the Uint8Array prototype, a Uint8Array subclass whose length or byteLength lies, a
// Proxy around a Uint8Array) lost the report and leaked unhandled rejections, or blocked the page for tens of seconds, in all three
// engines. Each shape rides the application's AND the SDK's attachment list of one report: that entry dropped and told once (or, for
// an honest subclass that only lies about its length, its real bytes sent), the rest sent byte-identical, nothing unhandled, and the
// shape's own getters never read (counters, no wall clock). Legitimate data (a string, an ArrayBuffer, a DataView, a Uint16Array, an
// offset view, a 200 KB file) must arrive byte-identical.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type ParsedBundle,
  parseBundles,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { build } from 'esbuild';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The page script: the REAL `@bugsee/browser` launch, exposing the client on `window`.
const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const MiB = 1024 * 1024;
const FILE_BYTES = 200_000;
/** The 200 KB "file": deterministic bytes, the same generator in the page. */
const fileBytes = (): Uint8Array => {
  const out = new Uint8Array(FILE_BYTES);
  let x = 7;
  for (let i = 0; i < out.length; i += 1) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
};
const sha = (data: Uint8Array): string => createHash('sha1').update(data).digest('hex');

const NOT_BYTES = 'its data is not a string, an ArrayBuffer, a typed array or a DataView';
/** What each hostile case must be told as (user list, SDK list); absent: its real bytes sent, untold. */
const TOLD: Record<string, [string, string] | undefined> = {
  spoof1e7: [
    `Report attachment "bad" dropped: ${NOT_BYTES}`,
    `Report attachment "bad.dmp" skipped: ${NOT_BYTES}`,
  ],
  spoof2_32: [
    `Report attachment "bad" dropped: ${NOT_BYTES}`,
    `Report attachment "bad.dmp" skipped: ${NOT_BYTES}`,
  ],
  proxy: [
    `Report attachment "bad" dropped: ${NOT_BYTES}`,
    `Report attachment "bad.dmp" skipped: ${NOT_BYTES}`,
  ],
  lyingLength: undefined,
  lyingByteLength: [
    `Report attachment "bad" dropped: ${4 * MiB} bytes exceeds the 3 MB limit`,
    `Report attachment "bad.dmp" skipped: its data is over ${64 * MiB} bytes`,
  ],
};
const HOSTILE = Object.keys(TOLD);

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

const PAGE = `<!doctype html><html><head><title>attachment data e2e</title></head><body>
<script src="/scenario.js"></script></body></html>`;

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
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

interface PageResult {
  results: Record<string, unknown>;
  reads: number;
  unhandled: string[];
  sdkErrors: string[];
}

/** Runs IN THE PAGE (self-contained): every case through the real client, in order. */
async function runCases(args: {
  hostile: string[];
  fileBytes: number;
  MiB: number;
}): Promise<PageResult> {
  type Api = {
    setReportHandler(handler: unknown): void;
    logException(error: unknown): Promise<unknown>;
    flush(): Promise<unknown>;
  };
  const w = window as unknown as { __bugsee: Api; __sdkErrors: string[] };
  const unhandled: string[] = [];
  addEventListener('unhandledrejection', (event) => unhandled.push(String(event.reason)));
  const counter = { n: 0 };
  const read = (): void => {
    counter.n += 1;
    if (counter.n > 1000) throw new Error('tripwire: a hostile value was walked');
  };
  class LyingLength extends Uint8Array {
    override get length(): number {
      read();
      return 2 ** 32 - 1;
    }
  }
  class LyingByteLength extends Uint8Array {
    override get byteLength(): number {
      read();
      return 5;
    }
  }
  const spoof = (length: number) =>
    Object.setPrototypeOf(
      {
        get byteLength() {
          read();
          return 5;
        },
        get length() {
          read();
          return length;
        },
      },
      Uint8Array.prototype,
    );
  const make: Record<string, (list: 'user' | 'sdk') => unknown> = {
    spoof1e7: () => spoof(1e7),
    spoof2_32: () => spoof(2 ** 32 - 1),
    proxy: () =>
      new Proxy(new Uint8Array(5), {
        get(target, key) {
          read();
          if (key === 'length' || key === 'byteLength') return 2 ** 32 - 1;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    lyingLength: () => LyingLength.from([1, 2, 3, 4, 5]),
    lyingByteLength: (list) =>
      new LyingByteLength(list === 'user' ? 4 * args.MiB : 64 * args.MiB + 1),
  };
  const file = new Uint8Array(args.fileBytes);
  let x = 7;
  for (let i = 0; i < file.length; i += 1) {
    x = (x * 1103515245 + 12345) >>> 0;
    file[i] = x >>> 24;
  }
  const client = w.__bugsee;
  const results: Record<string, unknown> = {};
  const report = async (name: string, user: unknown[], sdk: unknown[]): Promise<void> => {
    client.setReportHandler({
      before: (request: { report: Record<string, unknown> }) => {
        request.report.userAttachments = user;
        request.report.attachments = sdk;
        return request;
      },
    });
    results[name] = await client.logException(new Error(`att ${name}`));
  };
  for (const name of args.hostile) {
    await report(
      name,
      [
        { name: 'bad', data: make[name]?.('user') },
        { name: 'good', data: new Uint8Array([1, 2, 3]) },
      ],
      [
        { name: 'bad.dmp', data: make[name]?.('sdk') },
        { name: 'good.dmp', data: new Uint8Array([7, 8]) },
      ],
    );
  }
  const pool = new Uint8Array([0, 0, 10, 11, 12, 13, 0, 0]);
  await report(
    'legit',
    [
      { name: 'file', data: file },
      { name: 'text', data: 'héllo ✓ 🎉' },
      { name: 'buffer', data: new Uint8Array([4, 5, 6]).buffer },
    ],
    [
      { name: 'file.dmp', data: file },
      { name: 'text.dmp', data: 'héllo ✓ 🎉' },
      { name: 'buffer.dmp', data: new Uint8Array([4, 5, 6]).buffer },
      { name: 'view.dmp', data: new DataView(pool.buffer, 2, 3) },
      { name: 'wide.dmp', data: new Uint16Array([0x0201, 0x0403]) },
      { name: 'offset.dmp', data: pool.subarray(3, 5) },
    ],
  );
  await report(
    'legit2',
    [
      { name: 'view', data: new DataView(pool.buffer, 2, 3) },
      { name: 'wide', data: new Uint16Array([0x0201, 0x0403]) },
      { name: 'offset', data: pool.subarray(3, 5) },
    ],
    [],
  );
  client.setReportHandler(null);
  await client.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { results, reads: counter.n, unhandled, sdkErrors: [...w.__sdkErrors] };
}

/** A bundle's attachments: a user one by its manifest label, an SDK one by its file name. */
function attachmentsOf(bundle: ParsedBundle): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  for (const file of (bundle.manifest?.files ?? []).filter((f) => f.type === 'attachment')) {
    const entry = file as { filename: string; name?: string };
    out[entry.name ?? entry.filename] = bundle.files[entry.filename] as Uint8Array;
  }
  return out;
}

describe.each(ENGINES)('attachment data - real $name (round 20)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('hostile data is dropped and told once (never walked, nothing unhandled); legitimate data arrives byte-identical', async () => {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(
        ([collectorUrl]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
        },
        [collector.url] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      const outcome = await page.evaluate(runCases, {
        hostile: HOSTILE,
        fileBytes: FILE_BYTES,
        MiB,
      });

      const cases = [...HOSTILE, 'legit', 'legit2'];
      for (const name of cases) expect(outcome.results[name], name).toMatchObject({ ok: true });
      expect(outcome.reads).toBe(0);
      expect(outcome.unhandled).toEqual([]);
      const told = outcome.sdkErrors.filter((text) => /attachment/i.test(text));
      expect(outcome.sdkErrors.filter((text) => !/attachment/i.test(text))).toEqual([]);
      const expectedTold = HOSTILE.flatMap((name) => TOLD[name] ?? []).map(
        (text) => `Error: ${text}`,
      );
      expect([...told].sort()).toEqual([...expectedTold].sort());

      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(cases.length);
      assertNoContractViolations(collector);
      const bySummary = new Map(
        bundles.map((b) => [(b.request as { summary: string }).summary, b]),
      );
      for (const name of HOSTILE) {
        const attachments = attachmentsOf(bySummary.get(`att ${name}`) as ParsedBundle);
        expect([...(attachments.good ?? [])], name).toEqual([1, 2, 3]);
        expect([...(attachments['good.dmp'] ?? [])], name).toEqual([7, 8]);
        const real = TOLD[name] === undefined ? [1, 2, 3, 4, 5] : undefined;
        expect(attachments.bad && [...attachments.bad], name).toEqual(real);
        expect(attachments['bad.dmp'] && [...attachments['bad.dmp']], name).toEqual(real);
      }
      const legit = attachmentsOf(bySummary.get('att legit') as ParsedBundle);
      const text = new TextEncoder().encode('héllo ✓ 🎉');
      expect(sha(legit.file as Uint8Array)).toBe(sha(fileBytes()));
      expect(sha(legit['file.dmp'] as Uint8Array)).toBe(sha(fileBytes()));
      expect([...(legit.text as Uint8Array)]).toEqual([...text]);
      expect([...(legit['text.dmp'] as Uint8Array)]).toEqual([...text]);
      expect([...(legit.buffer as Uint8Array)]).toEqual([4, 5, 6]);
      expect([...(legit['buffer.dmp'] as Uint8Array)]).toEqual([4, 5, 6]);
      expect([...(legit['view.dmp'] as Uint8Array)]).toEqual([10, 11, 12]);
      expect([...(legit['wide.dmp'] as Uint8Array)]).toEqual([1, 2, 3, 4]);
      expect([...(legit['offset.dmp'] as Uint8Array)]).toEqual([11, 12]);
      const legit2 = attachmentsOf(bySummary.get('att legit2') as ParsedBundle);
      expect([...(legit2.view as Uint8Array)]).toEqual([10, 11, 12]);
      expect([...(legit2.wide as Uint8Array)]).toEqual([1, 2, 3, 4]);
      expect([...(legit2.offset as Uint8Array)]).toEqual([11, 12]);
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);
});
