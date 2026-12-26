// REAL-BROWSER e2e for sub-resource network rows from Resource Timing (#831), in Chromium, Firefox and WebKit: scripts and stylesheets
// the page loaded before launch (the buffered replay) and a late script become a `before` + `complete` pair with mechanism `resource`
// and the initiator; nothing the SDK intercepts (fetch, XHR, sendBeacon, EventSource) is written twice; a failed <img> is one logical
// failure (the failed-resource row), not two; the token is redacted; a status appears only where the engine exposes one; the collector
// validates every network entry against the upload contract; and a browser bundle never carries the bridge-only `urlKey`.
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/resource-timing-scenario.ts', import.meta.url));

interface NetworkEntry {
  id: string;
  mechanism: string;
  url: string;
  method: string;
  type: string;
  initiator?: string;
  finish?: number;
  status?: number;
  size?: number;
  customError?: string;
  custom?: { timings?: Record<string, number>; urlKey?: string };
  timestamp: number;
}

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

describe.each(ENGINES)('sub-resource rows - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  let sdkErrors: string[];

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(script, {
      assets: {
        '/ok.js': 'window.__ok = 1;',
        '/late.js': 'window.__late = 1;',
        '/ok.css': 'body{margin:0}',
      },
      pages: { '/': ['/ok.js'] },
      stylesheets: { '/': ['/ok.css'] },
    });
    try {
      const run = await runPage(browser, pages.url, '/', collector.url, () =>
        waitForUploads(collector, 1),
      );
      sdkErrors = run.sdkErrors;
    } finally {
      await pages.close();
    }
    bundles = parseBundles(collector);
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  const all = (): NetworkEntry[] =>
    bundles.flatMap((b) =>
      b.files['network.json'] ? readJson<NetworkEntry[]>(b, 'network.json') : [],
    );
  const resource = (): NetworkEntry[] => all().filter((e) => e.mechanism === 'resource');
  const pair = (suffix: string): NetworkEntry[] => resource().filter((e) => e.url.includes(suffix));

  it('reports no internal SDK errors and no upload-contract violation (mechanism resource + required initiator are valid)', () => {
    expect(sdkErrors).toEqual([]);
    assertNoContractViolations(collector);
  });

  it.each([
    ['/ok.js', 'script'],
    ['/ok.css', 'link'],
    ['/late.js', 'script'],
  ])('%s becomes ONE before + complete pair sharing an id, marked resource, with the initiator %s', (suffix, initiator) => {
    const rows = pair(suffix);
    expect(rows.map((r) => r.type)).toEqual(['before', 'complete']);
    expect(rows[1]?.id).toBe(rows[0]?.id);
    for (const row of rows) {
      expect(row).toMatchObject({ mechanism: 'resource', method: 'GET', initiator });
    }
    // a real duration, the viewer's requirement (a lone complete is drawn from the start of the recording)
    expect((rows[1]?.timestamp ?? 0) - (rows[0]?.timestamp ?? 0)).toBeGreaterThanOrEqual(0);
    expect(rows[1]?.custom?.timings?.startTime).toBeTypeOf('number');
    // `finish` is bridge-only: a stored pair carries the time on its complete and never the field
    expect(rows[0]).not.toHaveProperty('finish');
    expect(rows[1]).not.toHaveProperty('finish');
  });

  it('carries the 200 status where the engine exposes responseStatus (Chromium, Firefox); omits it on WebKit (never 0)', () => {
    const complete = pair('/ok.js').find((r) => r.type === 'complete');
    if (engine.name === 'WebKit') expect('status' in (complete as object)).toBe(false);
    else expect(complete?.status).toBe(200);
    expect(resource().every((r) => r.status === undefined || r.status > 0)).toBe(true);
  });

  it('writes nothing for what the SDK intercepts: fetch, XHR, sendBeacon, EventSource', () => {
    expect(resource().filter((r) => r.url.includes('/api/'))).toEqual([]);
  });

  it('redacts the token in a resource URL', () => {
    expect(JSON.stringify(resource())).not.toContain('e2e-secret-77');
    expect(pair('/late.js')[0]?.url).toContain('/late.js');
  });

  it('a failed <img> is one logical failure: the failed-resource row only, no resource duplicate', () => {
    const broken = all().filter((e) => e.url.includes('/__404__/broken.png'));
    expect(broken.filter((e) => e.mechanism === 'resource')).toEqual([]);
    expect(broken.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('never carries the bridge-only urlKey or finish in a browser bundle', () => {
    expect(JSON.stringify(all())).not.toContain('urlKey');
    expect(JSON.stringify(all())).not.toContain('"finish"');
  });
});
