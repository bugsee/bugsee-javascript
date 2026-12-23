// REAL React 18, REAL engines: the component stack a boundary attaches belongs to the report it was attached for. An application
// reuses error instances (a module-level `offline`), so the same instance reported later (a second boundary, a window `error`, an
// unhandled rejection) must not show the first component's stack (docs/design/async-origin-capture.md §15, round 7).
// Since main's PR #324 (one thrown object is one report), the same instance within one propagation is ONE incident: the second
// boundary, the window `error` and the rejection are all dedup hits: ONE report. (The window `error` is an unhandled ERROR since #659,
// not a crash, so it is the same kind of report as the boundary's and is deduped like a rejection; the boundary's report was already
// read by assembly, so it stays the handled report it was.)
import { fileURLToPath } from 'node:url';
import {
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() }, // headless by default
] as const;

interface CrashLink {
  reason?: string;
  display_only?: boolean;
  cause?: CrashLink;
}
interface Crash {
  handled: boolean;
  exception: CrashLink;
}

const chainOf = (crash: Crash): CrashLink[] => {
  const links: CrashLink[] = [];
  for (let link: CrashLink | undefined = crash.exception; link !== undefined; link = link.cause) {
    links.push(link);
  }
  return links;
};

describe.each(ENGINES)('a reused error through a React boundary - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let crashes: Crash[];
  let sdkErrors: string[];

  beforeAll(async () => {
    browser = await engine.launch();
    const script = await bundleEntry(
      fileURLToPath(new URL('../app/react-reused-error-scenario.ts', import.meta.url)),
    );
    collector = await startMockCollector();
    const pages = await startPageServer(script);
    try {
      sdkErrors = (
        await runPage(browser, pages.url, '/', collector.url, async () => {
          await waitForUploads(collector, 1);
          await new Promise((resolve) => setTimeout(resolve, 1000)); // room for a report that must not come
        })
      ).sdkErrors;
    } finally {
      await pages.close();
    }
    crashes = parseBundles(collector).map((bundle: ParsedBundle) =>
      readJson<Crash>(bundle, 'crash.json'),
    );
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  it('files ONE report without SDK errors: the boundary once (the second boundary, the window error and the rejection are the same instance)', () => {
    expect(sdkErrors).toEqual([]);
    expect(crashes.map((crash) => crash.handled)).toEqual([true]);
  });

  it("the boundary's report shows CartA's component stack as its last, display-only link", () => {
    const boundary = chainOf(crashes.find((crash) => crash.handled) as Crash);
    expect(boundary[0]?.reason).toBe('offline');
    const last = boundary.at(-1);
    expect(last?.display_only).toBe(true);
    expect(last?.reason).toContain('React component stack:');
    expect(last?.reason).toContain('CartA');
    expect(last?.reason).not.toContain('CartB');
  });
});
