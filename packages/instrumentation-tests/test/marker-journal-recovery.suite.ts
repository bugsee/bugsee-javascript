// REAL-BROWSER e2e (headless Chromium, Firefox, WebKit), round 19: the report-marker journal and recovery upload an incident EXACTLY once.
//
// Finding 1. A page leaves while an incident's upload is in flight: its marker is committed to IndexedDB (the journal entry cleared) and
// its bundle is staged. The next load finds the marker database SILENT: hung (its open never answers) or LATE (it answers 5 s on, past
// the journal's 2 s deadline). Recovery used to take the journal alone for every pending marker: it uploaded the staged bundle
// unreconciled, and the marker still in IndexedDB was uploaded again (by the next healthy load, or by the late answer). Measured before
// the fix (this file, 8 runs each): 8 of 8 duplicated, hung and late, in all three engines (the reviewer's racier harness: Firefox
// 2 of 8, WebKit 4 of 12, WebKit late 7 of 8).
//
// Finding 5. A retire whose IndexedDB delete failed leaves a tombstone in the journal. It expired with the 7-day TTL, and the marker
// still in IndexedDB was recovered and uploaded again (+8 days: 2 uploads, in every engine). Driven with Playwright's clock.
//
// `E2E_RUNS` (default 8) runs per engine and mode; `E2E_ENGINE` picks one engine.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { type MockCollector, parseBundles, startMockCollector } from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sliceOfFile } from './slice';
import { bridgeSettled, bundleEntry, startPageServer } from './support/browser-harness';

const app = (name: string): string => fileURLToPath(new URL(`../app/${name}`, import.meta.url));
const RUNS = Number(process.env.E2E_RUNS ?? '8');

// The file's own engine first, then `E2E_ENGINE`: filtered first, another engine's file would find no engine of its own.
const ENGINES = sliceOfFile(
  [
    { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
    { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
    { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
  ],
  expect.getState().testPath,
).filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);
// a file with no suite fails the run
if (ENGINES.length === 0) it.skip('E2E_ENGINE names another engine', () => {});

// The marker database's open on the SECOND load (sessionStorage `loads` is 1 there) never answers, or answers 5 s late: after the
// discovery's deadline and, before round 19, after a dead sibling's own second one. Other databases, and the other loads, are untouched.
const MARKER_DB = `String(name).startsWith('bugsee-markers')`;
const SILENT: Record<'hung' | 'late', string> = {
  hung: `if (sessionStorage.getItem('loads') === '1') { const open = IDBFactory.prototype.open; IDBFactory.prototype.open = function (name, ...rest) {
    if (!${MARKER_DB}) return open.call(this, name, ...rest);
    return { set onsuccess(f) {}, set onerror(f) {}, set onupgradeneeded(f) {}, set onblocked(f) {}, addEventListener() {} }; }; }`,
  late: `if (sessionStorage.getItem('loads') === '1') { const open = IDBFactory.prototype.open; IDBFactory.prototype.open = function (name, ...rest) {
    const real = open.call(this, name, ...rest); if (!${MARKER_DB}) return real; const L = 5000;
    const held = { get result() { return real.result; }, get error() { return real.error; }, get readyState() { return real.readyState; },
      set onsuccess(h) { real.onsuccess = (e) => setTimeout(() => h.call(held, e), L); },
      set onerror(h) { real.onerror = (e) => setTimeout(() => h.call(held, e), L); },
      set onupgradeneeded(h) { real.onupgradeneeded = (e) => h.call(held, e); },
      set onblocked(h) { real.onblocked = h; },
      addEventListener(t, h, ...x) { real.addEventListener(t, t === 'success' || t === 'error' ? (e) => setTimeout(() => h.call(held, e), L) : h, ...x); } };
    return held; }; }`,
};

/** A server that accepts every request and never answers: load 0's upload stays in flight until the page leaves. */
async function startBlackHole(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer(() => {});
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

const uploadsOf = (collector: MockCollector, nonce: string): number =>
  parseBundles(collector).filter((bundle) =>
    JSON.stringify(bundle.request).includes(`inc-${nonce}`),
  ).length;

/** Wait for the scenario's bridge to settle on a page that reloads itself on the way (each load replaces `__E2E__`). */
async function settledBridge(
  page: Page,
  timeoutMs: number,
): Promise<{ state: string; error?: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await page.waitForFunction(bridgeSettled, undefined, { timeout: 2_000 });
      return (await page.evaluate(() => (window as unknown as { __E2E__: unknown }).__E2E__)) as {
        state: string;
        error?: string;
      };
    } catch (error) {
      if (Date.now() > deadline) throw error; // a navigation interrupted the wait, or it is not done yet
    }
  }
}

describe.each(ENGINES)('report markers recovered exactly once - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let blackHole: { url: string; close: () => Promise<void> };
  beforeAll(async () => {
    browser = await engine.launch();
    collector = await startMockCollector();
    blackHole = await startBlackHole();
  });
  afterAll(async () => {
    await browser?.close();
    await collector?.close();
    await blackHole?.close();
  });

  it.each([
    'hung',
    'late',
  ] as const)('a %s marker database, over three loads: every incident uploads exactly once', async (mode) => {
    const pages = await startPageServer(
      await bundleEntry(app('marker-silent-browser-scenario.ts')),
      {
        pages: { '/': ['/scenario.js'] },
      },
    );
    try {
      // The runs are independent browser contexts (their own storage), run side by side.
      const counts = await Promise.all(
        Array.from({ length: RUNS }, async (_, run) => {
          const context = await browser.newContext();
          try {
            await context.addInitScript(
              ([c, b]) => {
                const w = window as unknown as Record<string, string>;
                w.__E2E_COLLECTOR__ = c as string;
                w.__E2E_BLACKHOLE__ = b as string;
              },
              [collector.url, blackHole.url],
            );
            await context.addInitScript(SILENT[mode]);
            const page = await context.newPage();
            const nonce = `${mode}${run}${Math.random().toString(36).slice(2, 8)}`;
            await page.goto(`${pages.url}/?nonce=${nonce}`);
            const bridge = await settledBridge(page, 90_000);
            if (bridge.state !== 'done')
              throw new Error(`scenario ${bridge.state}: ${bridge.error}`);
            return uploadsOf(collector, nonce);
          } finally {
            await context.close();
          }
        }),
      );
      process.stdout.write(
        `[marker-journal e2e] ${engine.name} ${mode}: uploads per incident ${JSON.stringify(counts)}\n`,
      );
      expect(counts).toEqual(Array.from({ length: RUNS }, () => 1));
    } finally {
      await pages.close();
    }
  }, 240_000);

  // Round 20, item 7. WebKit runs a departed page's pending continuations, and its `globalThis.setTimeout` / `globalThis.fetch` are then
  // the next page's: the upload retry of a page that left mid-upload fired ~10 s later inside the next page, which had already recovered
  // the incident from its marker. Racy: it duplicates only when the cancellation reaches load 0 after the next document is in place.
  // Measured without the fix (round 21, WebKit): 18 of 96 incidents uploaded twice (6 runs of 16), so 8 runs passed without the fix
  // ~19 % of the time; at 16 runs (the floor here) ~4 %. Chromium and Firefox: 0 of 16 (they run nothing of a page that has left).
  // The deterministic case below fails every time without the fix.
  // KNOWN REMAINDER, bugsee-javascript#708: on WebKit a request ALREADY sent when the page left can still reach the collector after
  // the next page recovered the marker, and the collector creates a second issue (counts like `[1, 2, 1, ...]`). The SDK now sends
  // the report id as `idempotency_key` on every attempt; this assertion stays as the real-bug signal until the collector honours it
  // (bugsee/bugsee-appserver#446, spec bugsee/specs#117). The mock collector here does not dedupe on it, on purpose.
  it('a page that leaves mid-upload never uploads from beyond the grave: the incident uploads exactly once', async () => {
    const pages = await startPageServer(
      await bundleEntry(app('departed-page-browser-scenario.ts')),
      { pages: { '/': ['/scenario.js'] } },
    );
    try {
      const counts = await Promise.all(
        Array.from({ length: Math.max(RUNS, 16) }, async (_, run) => {
          const context = await browser.newContext();
          try {
            await context.addInitScript((c) => {
              (window as unknown as Record<string, string>).__E2E_COLLECTOR__ = c as string;
            }, collector.url);
            const page = await context.newPage();
            const nonce = `departed${run}${Math.random().toString(36).slice(2, 8)}`;
            await page.goto(`${pages.url}/?nonce=${nonce}`);
            const bridge = await settledBridge(page, 60_000);
            if (bridge.state !== 'done')
              throw new Error(`scenario ${bridge.state}: ${bridge.error}`);
            return uploadsOf(collector, nonce);
          } finally {
            await context.close();
          }
        }),
      );
      process.stdout.write(
        `[marker-journal e2e] ${engine.name} departed page: uploads per incident ${JSON.stringify(counts)}\n`,
      );
      expect(counts).toEqual(counts.map(() => 1));
    } finally {
      await pages.close();
    }
  }, 120_000);

  // Round 21: the same duplicate, DETERMINISTIC (app/departed-frame-browser-scenario.ts). Load 0 runs in an iframe and its request is
  // HELD; the test page keeps load 0's `__release` (a function of load 0's realm), reloads the frame, waits for load 1 to recover the
  // incident, and only then fails load 0's request as the navigation would. WebKit runs the departed realm: its retry fires ~10 s later
  // through load 1's `setTimeout` and `fetch`. Without the fix (round 21), WebKit uploaded twice in 32 of 32 (2 runs of 16; 52 of 52 in
  // an earlier draft); Chromium and Firefox never run the departed realm (0 of 16 each: no retry, 1 upload). With it: 1, everywhere.
  it('a departed frame whose cancelled request fails after the next page recovered: the incident uploads exactly once', async () => {
    const pages = await startPageServer(
      await bundleEntry(app('departed-frame-browser-scenario.ts')),
      { pages: { '/frame': ['/scenario.js'] } },
    );
    try {
      const results = await Promise.all(
        Array.from({ length: RUNS }, async (_, run) => {
          const context = await browser.newContext();
          try {
            await context.addInitScript((c) => {
              (window as unknown as Record<string, string>).__E2E_COLLECTOR__ = c as string;
            }, collector.url);
            const page = await context.newPage();
            const nonce = `dframe${run}${Math.random().toString(36).slice(2, 8)}`;
            await page.goto(`${pages.url}/`);
            await page.evaluate(
              (src) =>
                new Promise<void>((resolve) => {
                  const frame = document.createElement('iframe');
                  frame.src = src;
                  frame.onload = () => resolve();
                  document.body.append(frame);
                }),
              `/frame?nonce=${nonce}`,
            );
            type FrameBridge = { state: string; load?: number; retries: number; error?: string };
            /** The bridge of the document the frame shows now. */
            const frameBridge = (): Promise<FrameBridge | undefined> =>
              page.evaluate(() => {
                const frame = document.querySelector('iframe') as HTMLIFrameElement;
                const bridge = (frame.contentWindow as unknown as { __E2E__?: FrameBridge })
                  .__E2E__;
                return bridge === undefined ? undefined : { ...bridge };
              });
            const until = async (what: string, done: (bridge?: FrameBridge) => boolean) => {
              const deadline = Date.now() + 30_000;
              for (let bridge = await frameBridge(); !done(bridge); bridge = await frameBridge()) {
                if (Date.now() > deadline)
                  throw new Error(`run ${run}: no ${what}: ${JSON.stringify(bridge)}`);
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
            };
            await until('held request in load 0', (bridge) => bridge?.state === 'gated');
            // Keep load 0's release across the reload, then reload the frame.
            await page.evaluate(() => {
              const frame = document.querySelector('iframe') as HTMLIFrameElement;
              const own = frame.contentWindow as unknown as { __release: () => void };
              (window as unknown as { __releaseDeparted: () => void }).__releaseDeparted =
                own.__release;
              frame.contentWindow?.location.reload();
            });
            await until(
              'recovery by load 1',
              (bridge) =>
                bridge?.load === 1 &&
                bridge.state === 'recovered' &&
                uploadsOf(collector, nonce) === 1,
            );
            // Only now does the navigation's cancellation reach the departed realm.
            await page.evaluate(() => {
              const frame = document.querySelector('iframe') as HTMLIFrameElement;
              (frame.contentWindow as unknown as { __released: boolean }).__released = true;
              (window as unknown as { __releaseDeparted: () => void }).__releaseDeparted();
            });
            await until('end of load 1', (bridge) => bridge?.state !== 'recovered');
            const final = (await frameBridge()) as FrameBridge;
            if (final.state !== 'done') throw new Error(`scenario ${final.state}: ${final.error}`);
            return { uploads: uploadsOf(collector, nonce), retries: final.retries };
          } finally {
            await context.close();
          }
        }),
      );
      process.stdout.write(
        `[marker-journal e2e] ${engine.name} departed frame: uploads per incident ${JSON.stringify(results.map((r) => r.uploads))}, departed retries ${JSON.stringify(results.map((r) => r.retries))}\n`,
      );
      expect(results.map((r) => r.uploads)).toEqual(results.map(() => 1));
      // The precondition: WebKit ran the departed realm's retry, through load 1's timer (else this case proves nothing there).
      if (engine.name === 'WebKit')
        expect(results.map((r) => r.retries)).toEqual(results.map(() => 1));
    } finally {
      await pages.close();
    }
  }, 120_000);

  // Round 20: +30 days too (a tombstone never expires by age, however old; it goes once its delete commits).
  it.each([
    8, 30,
  ])('a tombstone %i days old (past the TTL) still hides the marker IndexedDB kept: the incident uploads exactly once', async (days) => {
    const pages = await startPageServer(
      await bundleEntry(app('marker-tombstone-browser-scenario.ts')),
      { pages: { '/': ['/scenario.js'] } },
    );
    const context = await browser.newContext();
    try {
      await context.addInitScript((c) => {
        (window as unknown as Record<string, string>).__E2E_COLLECTOR__ = c as string;
      }, collector.url);
      // IndexedDB's delete of a marker fails on the FIRST load only: the retire leaves its tombstone, the marker stays in IndexedDB.
      await context.addInitScript(`if (!localStorage.getItem('__loaded')) { localStorage.setItem('__loaded', '1');
          const del = IDBObjectStore.prototype.delete; IDBObjectStore.prototype.delete = function (...a) {
          if (this.name === 'markers') throw new DOMException('refused', 'UnknownError'); return del.apply(this, a); }; }`);
      const t0 = Date.UTC(2026, 11, 1);
      await context.clock.install({ time: t0 });
      const page = await context.newPage();
      /** Run the page's clock until the bridge settles (its sleeps are on the installed clock). */
      const settle = async (): Promise<{ state: string; tombstones?: number; error?: string }> => {
        for (let i = 0; i < 400; i += 1) {
          const bridge = (await page
            .evaluate(() => (window as unknown as { __E2E__?: unknown }).__E2E__)
            .catch(() => undefined)) as { state: string; tombstones?: number } | undefined;
          if (bridge !== undefined && bridge.state !== 'running') return bridge;
          await page.clock.runFor(250).catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('the scenario did not settle');
      };
      const nonce = `ttl${Math.random().toString(36).slice(2, 8)}`;
      await page.goto(`${pages.url}/?fire=1&nonce=${nonce}`);
      const first = await settle();
      expect(first.state).toBe('done');
      expect(first.tombstones).toBe(1); // the precondition: the retire left its tombstone
      expect(uploadsOf(collector, nonce)).toBe(1);
      await page.clock.setSystemTime(t0 + days * 24 * 60 * 60 * 1000);
      await page.goto(`${pages.url}/?nonce=${nonce}`);
      const second = await settle();
      expect(second.state).toBe('done');
      const uploads = uploadsOf(collector, nonce);
      process.stdout.write(
        `[marker-journal e2e] ${engine.name} tombstone +${days} d: ${uploads} upload(s)\n`,
      );
      expect(uploads).toBe(1);
      // The deletes issued again on load commit in REAL time, in IndexedDB's own thread: the scenario's fixed pause runs on the page's
      // installed clock, which this driver steps in a few hundred real ms, so counting at the scenario's end raced the commit on a slow
      // engine (Firefox on a busy runner counted the 2 tombstones that load 0 leaves behind, #800; observed on Chromium at the start of load 1). Wait on
      // the real condition, bounded: a delete that never commits still fails here, with what is left.
      const tombstonesLeft = (): Promise<number> =>
        page.evaluate(
          () =>
            Object.keys(localStorage).filter(
              (k) => k.startsWith('bugsee-markers-') && k.includes(':t:'),
            ).length,
        );
      let left = await tombstonesLeft();
      for (const deadline = Date.now() + 20_000; left !== 0 && Date.now() < deadline; ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        left = await tombstonesLeft();
      }
      expect(left).toBe(0); // the delete issued again on load committed, and cleared them
    } finally {
      await context.close();
      await pages.close();
    }
  }, 120_000);
});
