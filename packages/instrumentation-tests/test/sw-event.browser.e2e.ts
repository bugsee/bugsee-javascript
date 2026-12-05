// REAL-BROWSER e2e for `withBugseeEvent` in a REAL Service Worker: `@bugsee/webworker` bundled into `/sw.js`, registered by a
// page in headless Chromium, Firefox and WebKit, asserted on what actually reached the mock collector. The worker's wrapped
// `fetch` handler throws ONE error for `/boom`. The wrapper captures it with `logException` and rethrows it, and the rethrow
// reaches the worker's global `error` detector with the SAME object. Before the fix that detector filed it again as a crash:
// two uploads, one `{type:error}` and one `{type:crash}`, and since the report type is part of the grouping signature, two
// issues for one failure. One thrown error must be exactly one upload.
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SW_BOOM_MESSAGE } from '../app/sw-event-constants';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const pagePath = fileURLToPath(new URL('../app/sw-event-scenario.ts', import.meta.url));
const workerPath = fileURLToPath(new URL('../app/sw-event-worker.ts', import.meta.url));

// After the worker answered the page (its flush settled), how long a late second upload gets to show up anyway.
const LATE_UPLOAD_GRACE_MS = 1_500;

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() }, // headless by default
] as const;

interface RequestJson {
  summary?: string;
  source?: { type?: string; mechanism?: string };
}

describe.each(ENGINES)('withBugseeEvent in a Service Worker - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  let sdkErrors: string[];

  beforeAll(async () => {
    const [page, worker] = await Promise.all([bundleEntry(pagePath), bundleEntry(workerPath)]);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(page, { assets: { '/sw.js': worker } });
    try {
      const run = await runPage(browser, pages.url, '/', collector.url, async () => {
        await waitForUploads(collector, 1);
        await new Promise((resolve) => setTimeout(resolve, LATE_UPLOAD_GRACE_MS));
      });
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

  it('reports no internal SDK errors and no upload-contract violation', () => {
    expect(sdkErrors).toEqual([]);
    assertNoContractViolations(collector);
  });

  it('one thrown error is exactly one upload, the one the wrapper captured', () => {
    const booms = bundles
      .map((bundle) => bundle.request as RequestJson)
      .filter((request) => request.summary === SW_BOOM_MESSAGE);
    expect(booms.map((request) => request.source)).toEqual([
      { type: 'error', mechanism: 'uncaught' },
    ]);
    expect(collector.issues.filter((issue) => issue.summary === SW_BOOM_MESSAGE)).toHaveLength(1);
  });
});
