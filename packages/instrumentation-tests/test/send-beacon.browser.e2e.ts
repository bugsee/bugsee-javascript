// REAL-BROWSER e2e for the sendBeacon capture source: the `@bugsee/browser` SDK in headless Chromium, Firefox and WebKit, asserted on
// the bundle that actually reached the mock collector. The collector validates every `network.json` entry against
// upload-contract.schema.json; the interceptor once emitted the API's own name (`sendBeacon`) where the contract says `beacon`, and only
// this kind of run saw it (a violation per uploaded bundle). Both halves are asserted: the entries ARE there under `beacon`, and
// the collector recorded nothing.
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
import { BEACON_MARKER } from '../app/send-beacon-constants';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/send-beacon-scenario.ts', import.meta.url));

interface NetworkEntry {
  id: string;
  mechanism: string;
  url: string;
  method: string;
  type: string;
  status?: number;
  custom?: { body?: string; no_body_reason?: string };
}

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() }, // headless by default
] as const;

describe.each(ENGINES)('sendBeacon capture - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  let sdkErrors: string[];
  let queued: boolean[] | undefined;

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(script);
    try {
      const run = await runPage(browser, pages.url, '/', collector.url, () =>
        waitForUploads(collector, 1),
      );
      sdkErrors = run.sdkErrors;
      queued = (run.bridge as { queued?: boolean[] }).queued;
    } finally {
      await pages.close();
    }
    bundles = parseBundles(collector);
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  const beaconEntries = (): NetworkEntry[] =>
    bundles
      .flatMap((b) => (b.files['network.json'] ? readJson<NetworkEntry[]>(b, 'network.json') : []))
      .filter((e) => e.url.includes(BEACON_MARKER));

  it('the user agent queued both beacons (the precondition, not the proof)', () => {
    expect(queued).toEqual([true, true]);
  });

  it('reports no internal SDK errors and NO upload-contract violation', () => {
    expect(sdkErrors).toEqual([]);
    assertNoContractViolations(collector);
  });

  it("captures each beacon as a before/complete pair under the contract's `beacon` mechanism", () => {
    const entries = beaconEntries();
    // 2 beacons x (before + complete); nothing filed under any other mechanism name.
    expect(entries.map((e) => e.mechanism)).toEqual(['beacon', 'beacon', 'beacon', 'beacon']);
    expect(entries.every((e) => e.method === 'POST' && e.status === undefined)).toBe(true);
    const string = entries.filter((e) => e.url.includes(`${BEACON_MARKER}-string`));
    expect(string.map((e) => e.type)).toEqual(['before', 'complete']);
    expect(string[0]?.id).toBe(string[1]?.id);
    expect(string[0]?.custom?.body).toBe(`${BEACON_MARKER} payload`);
    const blob = entries.find(
      (e) => e.url.includes(`${BEACON_MARKER}-blob`) && e.type === 'before',
    );
    expect(blob?.custom?.no_body_reason).toBe('cant_read_data');
  });
});
