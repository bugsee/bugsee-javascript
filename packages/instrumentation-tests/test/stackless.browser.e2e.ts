// REAL-BROWSER e2e for reports that have no stack of their own (the "String at Unknown location" class): the `@bugsee/browser` SDK in
// headless Chromium (and Firefox / WebKit where the installed build matches), asserted on the bundles that actually reached the
// collector. Each failure must still give a developer something to act on: a location, or the value itself as the grouping marker.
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

const scenarioPath = fileURLToPath(new URL('../app/stackless-scenario.ts', import.meta.url));

interface Request {
  type: string;
  source?: { mechanism?: string };
  summary: string;
  description?: string;
}
interface Frame {
  trace: string;
  user?: boolean;
  data?: { source?: string; member?: string; line?: number };
}
interface Crash {
  exception: { name: string; reason?: string; frames: Frame[]; suppressed?: unknown };
}

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

describe.each(ENGINES)('stackless reports - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  let sdkErrors: string[];

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(script, { assets: {}, pages: {} });
    try {
      sdkErrors = (
        await runPage(browser, pages.url, '/', collector.url, () => waitForUploads(collector, 8))
      ).sdkErrors;
    } finally {
      await pages.close();
    }
    bundles = parseBundles(collector);
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  const find = (text: string): { request: Request; crash: Crash } => {
    const found = bundles.find((b) => JSON.stringify(b.request).includes(text));
    expect(
      found,
      `no report mentions ${text}; summaries: ${JSON.stringify(bundles.map((b) => (b.request as Request).summary))}`,
    ).toBeDefined();
    const bundle = found as ParsedBundle;
    return { request: bundle.request as Request, crash: readJson<Crash>(bundle, 'crash.json') };
  };

  it('reports no internal SDK errors or contract violations', () => {
    expect(sdkErrors).toEqual([]);
    assertNoContractViolations(collector);
  });

  it('`throw "x"` is located by the error event: the page script, with a line', () => {
    const { request, crash } = find('E2E thrown string');
    expect(crash.exception.name).toBe('String');
    expect(crash.exception.frames[0]?.data?.source ?? '').toMatch(/\.js$/);
    expect(crash.exception.frames[0]?.data?.line).toBeGreaterThan(0);
    expect(request.description ?? '').toMatch(/\.js:\d+/);
  });

  it('`Promise.reject("x")` is reported at the call that rejected it, not as an empty trace', () => {
    const { crash } = find('E2E rejected string');
    expect(crash.exception.name).toBe('String');
    expect(crash.exception.frames.length).toBeGreaterThan(0);
    expect(crash.exception.frames.some((f) => f.trace.includes('rejectsWithAString'))).toBe(true);
    expect(crash.exception.frames.every((f) => !/rejectWithOrigin/.test(f.trace))).toBe(true);
  });

  it('`reject("x")` in a `new Promise` executor is reported at the executor that called it', () => {
    const { crash } = find('E2E executor rejected');
    expect(crash.exception.frames.some((f) => f.trace.includes('rejectsFromAnExecutor'))).toBe(
      true,
    );
    expect(crash.exception.frames.every((f) => !/rejectExecutor/.test(f.trace))).toBe(true);
  });

  it('a string rejected inside an `async` function is still reported at that function, in the frames AND the description', () => {
    const { request, crash } = find('E2E async rejected 17');
    expect(crash.exception.frames.some((f) => f.trace.includes('rejectsFromAnAsyncFunction'))).toBe(
      true,
    );
    expect(request.description ?? '').toContain('rejectsFromAnAsyncFunction');
    expect(request.description ?? '').not.toContain('cannot be named');
  });

  it('an Event rejection says what it was, not `{"isTrusted":true}`', () => {
    const bare = find('E2E bare error event');
    expect(bare.crash.exception.name).toBe('ErrorEvent');
    expect(bare.crash.exception.frames[0]?.trace).not.toContain('cross-origin');
    const plain = bundles.find((b) => (b.request as Request).summary === 'Event: error on <img>');
    expect(plain, 'no `Event: error on <img>` report').toBeDefined();
    expect(JSON.stringify(plain?.request)).not.toContain('isTrusted');
  });

  it('an Error from another realm (an iframe) keeps its real stack', () => {
    const { request, crash } = find('E2E iframe error');
    expect(crash.exception.name).toBe('Error');
    expect(
      crash.exception.frames.some((f) => (f.data?.member ?? '').includes('fromTheIframeWidget')),
    ).toBe(true);
    expect(request.description ?? '').toContain('fromTheIframeWidget');
  });

  it('an AggregateError lists its members in the description and does not ship `suppressed`', () => {
    const { request, crash } = find('E2E member one');
    expect(crash.exception.suppressed).toBeUndefined();
    expect(request.description ?? '').toContain('Suppressed: ');
    expect(request.description ?? '').toContain('E2E member one');
    expect(request.description ?? '').toContain('E2E member two');
  });
});
