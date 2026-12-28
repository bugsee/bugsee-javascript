// REAL-BROWSER e2e (headless Chromium, Firefox, WebKit) for the OPT-IN deletion of drained legacy IndexedDB databases (#595 item 3).
// Every scenario asserts the two things that matter: NO PENDING INCIDENT IS LOST (each is delivered exactly once, across every launch, however
// the tabs interleave) and the databases are deleted ONLY when it was safe. Tabs are pages of one browser context (one origin's storage); the
// "older SDK tab" is played raw (a connection to the default database, its Web Lock, the journal it rewrites) by the scenario page.
//
// Storage Buckets exist in Chromium only. There the run uses the REAL bucket; Firefox and WebKit run the same two-universe shape with a
// SIMULATED bucket (names mapped into the default IndexedDB), and the no-bucket default path (`bucket: 'none'`) runs everywhere.
// `E2E_ENGINE` picks one engine. Findings about each engine's own behaviour are printed as `FINDING ...` lines.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type MockCollector,
  parseBundles,
  startMockCollector,
} from '@bugsee/e2e-kit';
import {
  type Browser,
  type BrowserContext,
  chromium,
  firefox,
  type Page,
  webkit,
} from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  BucketMode,
  Inspection,
  LegacyCleanupApi,
  RunSpec,
} from '../app/legacy-cleanup-browser-scenario';
import { bundleEntry, startPageServer, waitForUploads } from './support/browser-harness';

const scenario = fileURLToPath(
  new URL('../app/legacy-cleanup-browser-scenario.ts', import.meta.url),
);

const ENGINES = [
  {
    name: 'Chromium',
    launch: () => chromium.launch({ headless: true }),
    bucket: 'real' as BucketMode,
  },
  {
    name: 'Firefox',
    launch: () => firefox.launch({ headless: true }),
    bucket: 'sim' as BucketMode,
  },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }), bucket: 'sim' as BucketMode },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

/** Printed findings about the engine's own behaviour (also appended to `E2E_FINDINGS` when set, for the research note). */
const finding = (text: string): void => {
  process.stderr.write(`${text}\n`);
  if (process.env.E2E_FINDINGS) appendFileSync(process.env.E2E_FINDINGS, `${text}\n`);
};
const AGE = 700; // the minimum age the runs use (ms); `aged()` waits it out
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const aged = () => sleep(AGE + 150);

type Methods = {
  [K in keyof LegacyCleanupApi]: LegacyCleanupApi[K] extends (...a: never[]) => unknown ? K : never;
}[keyof LegacyCleanupApi];
const call = <M extends Methods>(
  page: Page,
  method: M,
  ...args: Parameters<Extract<LegacyCleanupApi[M], (...a: never[]) => unknown>>
): Promise<Awaited<ReturnType<Extract<LegacyCleanupApi[M], (...a: never[]) => unknown>>>> =>
  page.evaluate(
    ([m, a]) =>
      (window as unknown as { __LC__: Record<string, (...x: unknown[]) => unknown> }).__LC__[
        m as string
      ]?.(...(a as unknown[])),
    [method, args] as const,
  ) as never;

const LEGACY = (inspection: Pick<Inspection, 'defaultDatabases'>) =>
  inspection.defaultDatabases.filter((n) => /^bugsee-(capture-|markers-)?[0-9a-f]{8}$/.test(n));
const clockKeys = (inspection: Inspection) =>
  inspection.storage.filter((k) => k.startsWith('bugsee-legacy-cleanup:'));
/** What a launch tells `onError` when its delete stays queued behind a connection that another realm still holds (or never answers). */
const BLOCKED_ERROR =
  'Error: legacy IndexedDB cleanup: the delete of the drained default databases ended blocked';
const journalKeys = (inspection: Inspection) =>
  inspection.storage.filter((k) => k.includes(':p:') || k.includes(':t:'));

describe.each(ENGINES)('legacy database cleanup - real $name', (engine) => {
  let browser: Browser;
  let pages: { url: string; close: () => Promise<void> };
  beforeAll(async () => {
    browser = await engine.launch();
    pages = await startPageServer(await bundleEntry(scenario), {
      pages: { '/': ['/scenario.js'] },
    });
  });
  afterAll(async () => {
    await browser?.close();
    await pages?.close();
  });

  const tab = async (context: BrowserContext): Promise<Page> => {
    const page = await context.newPage();
    await page.goto(`${pages.url}/`);
    await page.waitForFunction(
      () => (window as unknown as { __LC__?: unknown }).__LC__ !== undefined,
    );
    return page;
  };
  const reload = async (page: Page): Promise<void> => {
    await page.reload();
    await page.waitForFunction(
      () => (window as unknown as { __LC__?: unknown }).__LC__ !== undefined,
    );
  };
  const spec = (over: Partial<RunSpec> = {}): RunSpec => ({
    bucket: engine.bucket,
    minAgeMs: AGE,
    ...over,
  });
  /** Run `body` in a fresh browser context (its own origin storage), closed afterwards. */
  const inContext = async (body: (context: BrowserContext) => Promise<void>): Promise<void> => {
    const context = await browser.newContext();
    try {
      await body(context);
    } finally {
      await context.close();
    }
  };

  it('lifecycle: the first launch recovers and starts the clock, a later one past the age deletes; nothing is delivered twice', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A', marker: 'inc-B', chunk: true });
      const first = await call(page, 'run', spec());
      expect(first.errors).toEqual([]);
      expect(first.delivered.sort()).toEqual(['bundle:inc-A', 'marker:inc-B']);
      expect(first.outcome).toBe('too-young');
      const mid = await call(page, 'inspect');
      expect(LEGACY(mid)).toHaveLength(3); // drained, but kept: too young
      expect(Object.values(mid.legacyKeys).flat()).toEqual([]);
      expect(clockKeys(mid)).toHaveLength(1);

      await aged();
      await reload(page); // a new launch
      const second = await call(page, 'run', spec());
      expect(second.errors).toEqual([]);
      expect(second.delivered).toEqual([]);
      expect(second.outcome).toBe('deleted');
      const after = await call(page, 'inspect');
      expect(LEGACY(after)).toEqual([]);
      expect(clockKeys(after)).toEqual([]);
      expect(journalKeys(after)).toEqual([]);
    });
  }, 60_000);

  it('is OFF by default: the drained databases stay however old, and no clock is kept', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A' });
      expect((await call(page, 'run', spec({ cleanup: false }))).outcome).toBeUndefined();
      await aged();
      expect((await call(page, 'run', spec({ cleanup: false }))).outcome).toBeUndefined();
      const state = await call(page, 'inspect');
      expect(LEGACY(state)).toHaveLength(1);
      expect(clockKeys(state)).toEqual([]);
    });
  }, 60_000);

  it('no bucket (the default path: the default database IS the live one): recovered, never deleted', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A', marker: 'inc-B' });
      const first = await call(page, 'run', spec({ bucket: 'none', minAgeMs: 0 }));
      expect(first.delivered.sort()).toEqual(['bundle:inc-A', 'marker:inc-B']);
      expect(first.outcome).toBeUndefined();
      await aged();
      const second = await call(page, 'run', spec({ bucket: 'none', minAgeMs: 0 }));
      expect(second.outcome).toBeUndefined();
      const state = await call(page, 'inspect');
      expect(LEGACY(state).length).toBeGreaterThan(0);
      expect(clockKeys(state)).toEqual([]);
    });
  }, 60_000);

  it('an OLDER tab alive beside the new one (its lock, in-flight data): never touched, never deleted under; once it closes its data is recovered once', async () => {
    await inContext(async (context) => {
      const older = await tab(context);
      await call(older, 'oldTab', { id: 'oldlive' });
      await call(older, 'oldWrite', { id: 'oldlive', summary: 'inc-inflight', key: 'staged-1' });
      const newer = await tab(context);
      const first = await call(newer, 'run', spec());
      expect(first.outcome).toBe('live-sibling');
      expect(first.delivered).toEqual([]);
      await aged();
      // the older tab writes AFTER the new tab's scan
      await call(older, 'oldWrite', { id: 'oldlive', summary: 'inc-late', key: 'staged-2' });
      const second = await call(newer, 'run', spec());
      expect(second.outcome).toBe('live-sibling');
      expect(second.delivered).toEqual([]);
      const state = await call(newer, 'inspect');
      expect(Object.values(state.legacyKeys).flat().sort()).toEqual([
        'oldlive/staged-1',
        'oldlive/staged-2',
      ]);

      await older.close(); // the older tab dies: its lock goes with it
      await sleep(300);
      const third = await call(newer, 'run', spec());
      expect(third.errors).toEqual([]);
      expect(third.delivered.sort()).toEqual(['bundle:inc-inflight', 'bundle:inc-late']);
      expect(third.outcome).toBe('too-young'); // the clock starts over
      await aged();
      const fourth = await call(newer, 'run', spec());
      expect(fourth.delivered).toEqual([]);
      expect(fourth.outcome).toBe('deleted');
    });
  }, 90_000);

  it('a NEW-SDK tab alive beside (both locks, no legacy data) does not hold the cleanup back', async () => {
    await inContext(async (context) => {
      const other = await tab(context);
      await call(other, 'newTabAlive');
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A' });
      expect((await call(page, 'run', spec())).outcome).toBe('too-young');
      await aged();
      expect((await call(page, 'run', spec())).outcome).toBe('deleted');
    });
  }, 60_000);

  it('an older tab that closes its connection on versionchange (the older SDK’s own handler) lets the delete through', async () => {
    await inContext(async (context) => {
      const older = await tab(context);
      await call(older, 'oldTab', { id: 'oldx', takeLock: false }); // connection open, no lock (so the new tab cannot see it)
      const page = await tab(context);
      expect((await call(page, 'run', spec())).outcome).toBe('too-young');
      await aged();
      expect((await call(page, 'run', spec())).outcome).toBe('deleted');
      expect(LEGACY(await call(page, 'inspect'))).toEqual([]);
    });
  }, 60_000);

  it('an older tab that holds a connection open and IGNORES versionchange: the delete is blocked (a failure), not awaited, the clock restarts; the queued delete later removes what that tab wrote (the documented residual risk)', async () => {
    await inContext(async (context) => {
      const older = await tab(context);
      await call(older, 'oldTab', { id: 'oldy', takeLock: false, ignoreVersionChange: true });
      const page = await tab(context);
      expect((await call(page, 'run', spec())).outcome).toBe('too-young');
      await aged();
      const blocked = await call(page, 'run', spec());
      expect(blocked.outcome).toBe('blocked');
      // NOTE: no `inspect` while the delete is queued: it would OPEN the database, and an open queues behind a pending delete.
      expect(
        (await call(page, 'listDatabases')).filter((n) => /^bugsee-[0-9a-f]{8}$/.test(n)),
      ).toHaveLength(1);
      expect(
        (await call(page, 'localKeys')).filter((k) => k.startsWith('bugsee-legacy-cleanup:')),
      ).toEqual([]);
      // While the delete is queued, the older tab can still write (the engine decides): what does it do to that write once it closes?
      let wrote = 'ok';
      try {
        await call(older, 'oldWrite', { id: 'oldy', summary: 'inc-while-blocked' });
      } catch (error) {
        wrote = String(error).slice(0, 80);
      }
      await call(older, 'oldClose');
      await sleep(500);
      const after = await call(page, 'inspect');
      // The write the older tab made while the delete was queued is GONE once it closed (all three engines): the residual risk, asserted.
      expect(wrote).toBe('ok');
      expect(LEGACY(after)).toEqual([]);
      expect(after.legacyKeys).toEqual({});
      finding(
        `FINDING ${engine.name} blocked-delete: write-while-queued=${wrote}; after the old tab closed, legacy databases=${JSON.stringify(LEGACY(after))}, keys=${JSON.stringify(after.legacyKeys)}`,
      );
    });
  }, 60_000);

  it('two new tabs racing the first recovery deliver each incident exactly once', async () => {
    await inContext(async (context) => {
      const a = await tab(context);
      const b = await tab(context);
      await call(a, 'seed', { id: 'olddead', bundle: 'inc-A', marker: 'inc-B', chunk: true });
      const [ra, rb] = await Promise.all([call(a, 'run', spec()), call(b, 'run', spec())]);
      expect([...ra.delivered, ...rb.delivered].sort()).toEqual(['bundle:inc-A', 'marker:inc-B']);
      expect([...ra.errors, ...rb.errors]).toEqual([]);
    });
  }, 60_000);

  it('two new tabs racing the CLEANUP: at most one deletes, nothing is delivered twice, only blocked/failed signals may be told', async () => {
    for (let round = 0; round < 3; round += 1) {
      await inContext(async (context) => {
        const a = await tab(context);
        const b = await tab(context);
        await call(a, 'seed', { id: 'olddead', bundle: 'inc-A', marker: 'inc-B', chunk: true });
        const first = await call(a, 'run', spec());
        expect(first.delivered.sort()).toEqual(['bundle:inc-A', 'marker:inc-B']);
        await aged();
        const [ra, rb] = await Promise.all([call(a, 'run', spec()), call(b, 'run', spec())]);
        const outcomes = [ra.outcome, rb.outcome];
        expect(outcomes.filter((o) => o === 'deleted').length).toBeLessThanOrEqual(1);
        expect(
          outcomes.filter(
            (o) =>
              ![
                'deleted',
                'lock-busy',
                'live-sibling',
                'too-young',
                'blocked',
                'failed',
                'gone',
                undefined,
              ].includes(o as string),
          ),
          `race outcomes ${JSON.stringify(outcomes)}`,
        ).toEqual([]);
        // the only errors a race may tell are the `blocked` / `failed` signals themselves (a peer's connection still opening when the versionchange fired)
        expect(
          [...ra.errors, ...rb.errors].filter((e) => !/ended (blocked|failed)/.test(e)),
        ).toEqual([]);
        expect([...ra.delivered, ...rb.delivered]).toEqual([]);
        // whichever way the race went, the next launch settles it: the databases end up gone, with nothing delivered again
        await aged();
        let last = await call(a, 'run', spec());
        for (let i = 0; i < 3 && LEGACY(await call(a, 'inspect')).length > 0; i += 1) {
          await aged();
          last = await call(a, 'run', spec());
        }
        expect(last.delivered).toEqual([]);
        expect(LEGACY(await call(a, 'inspect'))).toEqual([]);
        finding(`FINDING ${engine.name} cleanup-race round ${round}: ${JSON.stringify(outcomes)}`);
      });
    }
  }, 120_000);

  it('a partial drain (the upload failed): the bundle stays queued, nothing is deleted, and the next launch delivers it', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A' });
      const failed = await call(page, 'run', spec({ uploadOk: false }));
      expect(failed.delivered).toEqual([]);
      expect(failed.outcome).toBe('not-drained');
      await aged();
      expect((await call(page, 'run', spec({ uploadOk: false }))).outcome).toBe('not-drained');
      expect((await call(page, 'inspect')).legacyKeys).toEqual({
        [`${(await call(page, 'inspect')).defaultDatabases.find((n) => /^bugsee-[0-9a-f]{8}$/.test(n))}`]:
          ['olddead/staged-1'],
      });
      const ok = await call(page, 'run', spec());
      expect(ok.delivered).toEqual(['bundle:inc-A']);
      expect(ok.outcome).toBe('too-young');
      await aged();
      expect((await call(page, 'run', spec())).outcome).toBe('deleted');
    });
  }, 60_000);

  it('a page closed or reloaded in the middle of a launch’s recovery and cleanup loses no pending incident (delivered at least once, counted in localStorage), and what remains of the databases is empty', async () => {
    for (let round = 0; round < 8; round += 1) {
      // rounds alternate (close | reload) x (a pending incident the interrupted launch recovers | nothing pending: the age is earned and the
      // interrupted launch is at the DELETE itself)
      const pending = Math.floor(round / 2) % 2 === 1;
      await inContext(async (context) => {
        const page = await tab(context);
        await call(page, 'seed', { id: 'olddead', bundle: 'inc-A', marker: 'inc-B', chunk: true });
        const first = await call(page, 'run', spec());
        expect(first.delivered.sort()).toEqual(['bundle:inc-A', 'marker:inc-B']);
        await aged();
        if (pending) await call(page, 'seed', { id: 'olddead2', bundle: 'inc-N' }); // a pending incident the interrupted launch is recovering
        void page
          .evaluate(
            (s) => (window as unknown as { __LC__: LegacyCleanupApi }).__LC__.run(s),
            spec(),
          )
          .catch(() => undefined);
        await sleep(round * 25); // a different moment of the run each round
        // alternate rounds: the page is closed, or reloaded (the old document's pending work is abandoned the same way)
        let next: Page;
        if (round % 2 === 0) {
          await page.close();
          next = await tab(context);
        } else {
          await reload(page);
          next = page;
        }
        const again = await call(next, 'run', spec());
        // The closed (or reloaded) page's connections may not be gone yet, so this launch's delete may be `blocked`: designed behaviour,
        // told once. In ANY round: with nothing pending the interrupted launch may be cut at the delete; with an incident pending it may be
        // cut after delivering and removing it but before restarting the clock (or the age passes again during the reload), and then this
        // launch goes to the delete too.
        const blocked = again.outcome === 'blocked';
        expect(again.errors).toEqual(blocked ? [BLOCKED_ERROR] : []);
        expect(again.delivered.filter((d) => d !== 'bundle:inc-N')).toEqual([]); // nothing else is delivered again
        // the incident was delivered by the interrupted run, or by this one: never by neither
        if (pending) expect((await call(next, 'deliveredLog'))['inc-N']).toBeGreaterThanOrEqual(1);
        if (blocked) {
          // once those connections are gone a later launch is clean and the databases go: nothing stays stuck, nothing is delivered again
          const later: string[] = [];
          await expect
            .poll(
              async () => {
                const run = await call(next, 'run', spec({ minAgeMs: 0 })); // (no age to wait out: one launch starts the clock, the next deletes)
                later.push(...run.delivered);
                const defaultDatabases = await call(next, 'listDatabases');
                return { errors: run.errors, databases: LEGACY({ defaultDatabases }) };
              },
              { timeout: 30_000 },
            )
            .toEqual({ errors: [], databases: [] });
          expect(later).toEqual([]);
        }
        const state = await call(next, 'inspect');
        expect(Object.values(state.legacyKeys).flat()).toEqual([]); // whatever remains is empty
        expect(['deleted', 'too-young', 'lock-busy', 'blocked', undefined]).toContain(
          again.outcome,
        );
      });
    }
  }, 120_000);

  it('quota pressure on localStorage (the age clock cannot be written): nothing is ever deleted', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A' });
      const filled = await call(page, 'fillLocalStorage');
      expect(filled).toBeGreaterThan(0);
      const first = await call(page, 'run', spec());
      expect(first.delivered).toEqual(['bundle:inc-A']);
      expect(first.outcome).toBe('too-young');
      await aged();
      expect((await call(page, 'run', spec())).outcome).toBe('too-young');
      expect(clockKeys(await call(page, 'inspect'))).toEqual([]);
      expect(LEGACY(await call(page, 'inspect'))).toHaveLength(1);
      await call(page, 'clearFiller'); // space again: the clock can start
      expect((await call(page, 'run', spec())).outcome).toBe('too-young');
      expect(clockKeys(await call(page, 'inspect'))).toHaveLength(1);
    });
  }, 90_000);

  it('a page with no usable localStorage never deletes (the age clock has no home), and still recovers', async () => {
    for (const kind of ['throws', 'undefined'] as const) {
      await inContext(async (context) => {
        await context.addInitScript((k) => {
          if (k === 'throws') {
            Object.defineProperty(window, 'localStorage', {
              get() {
                throw new DOMException('denied', 'SecurityError');
              },
            });
          } else {
            Object.defineProperty(window, 'localStorage', { value: undefined });
          }
        }, kind);
        const page = await tab(context);
        await call(page, 'seed', { id: 'olddead', bundle: 'inc-A', marker: 'inc-B' });
        const first = await call(page, 'run', spec());
        expect(first.delivered.sort()).toEqual(['bundle:inc-A', 'marker:inc-B']);
        expect(first.outcome).toBe('unsupported');
        await aged();
        expect((await call(page, 'run', spec())).outcome).toBe('unsupported');
        expect(LEGACY(await call(page, 'inspect'))).not.toEqual([]);
      });
    }
  }, 90_000);

  it('an older tab that journals a marker in localStorage after the new tab’s scan: recovered by the next launch, once, and the delete waits', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A' });
      expect((await call(page, 'run', spec())).delivered).toEqual(['bundle:inc-A']);
      await aged();
      await call(page, 'oldJournal', { id: 'oldjournal', marker: 'inc-J' }); // an older tab, journal only
      const second = await call(page, 'run', spec());
      expect(second.errors).toEqual([]);
      expect(second.delivered).toEqual(['marker:inc-J']);
      expect(second.outcome).toBe('too-young'); // an older SDK was still producing: the quiet period starts over
      await aged();
      const third = await call(page, 'run', spec());
      expect(third.delivered).toEqual([]);
      expect(third.outcome).toBe('deleted'); // quiet for the whole age since the second launch
      expect(LEGACY(await call(page, 'inspect'))).toEqual([]);
      expect((await call(page, 'run', spec())).outcome).toBeUndefined();
    });
  }, 90_000);

  it('after the delete, an older tab that journals again (its database is recreated by its next write) is recovered, not lost', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      await call(page, 'seed', { id: 'olddead', bundle: 'inc-A' });
      await call(page, 'run', spec());
      await aged();
      expect((await call(page, 'run', spec())).outcome).toBe('deleted');
      expect(LEGACY(await call(page, 'inspect'))).toEqual([]);
      await call(page, 'oldJournal', { id: 'oldagain', marker: 'inc-K' });
      await call(page, 'seed', { id: 'oldagain', bundle: 'inc-L' }); // and its bundle write recreates the database
      const next = await call(page, 'run', spec());
      expect(next.errors).toEqual([]);
      expect(next.delivered.sort()).toEqual(['bundle:inc-L', 'marker:inc-K']);
    });
  }, 90_000);

  it('the REAL SDK: an older tab’s incident is uploaded once; where it keeps its data in a bucket (Chromium) the drained legacy database is deleted on a later launch, elsewhere it stays', async () => {
    const collector: MockCollector = await startMockCollector();
    try {
      await inContext(async (context) => {
        await context.addInitScript((url) => {
          (window as unknown as { __E2E_COLLECTOR__: string }).__E2E_COLLECTOR__ = url as string;
        }, collector.url);
        const page = await tab(context);
        await call(page, 'seed', { id: 'olddead', bundle: 'inc-sdk' });
        const first = await call(page, 'launchSdk', { minAgeMs: AGE, enable: true });
        expect(first.errors).toEqual([]);
        await waitForUploads(collector, 1); // delivered before the age is waited out
        await aged();
        await reload(page);
        const second = await call(page, 'launchSdk', { minAgeMs: AGE, enable: true });
        expect(second.errors).toEqual([]);
        const summaries = parseBundles(collector).map(
          (b) => (b.request as { summary?: string }).summary,
        );
        expect(summaries).toEqual(['inc-sdk']); // delivered once, across both launches
        assertNoContractViolations(collector);
        if (engine.name === 'Chromium') {
          // the cleanup runs behind the launch: wait for it (bounded), no fixed sleep
          const deadline = Date.now() + 20_000;
          // `listDatabases` opens nothing: an `inspect` here could recreate a database the SDK just deleted, or turn its delete into `blocked`
          const legacyNames = async () =>
            (await call(page, 'listDatabases')).filter((n) =>
              /^bugsee-(capture-|markers-)?[0-9a-f]{8}$/.test(n),
            );
          while ((await legacyNames()).length > 0 && Date.now() < deadline) await sleep(250);
          expect(await legacyNames()).toEqual([]);
        } else {
          // no bucket: the default database IS the live one, and the SDK has not deleted it
          expect(LEGACY(await call(page, 'inspect')).length).toBeGreaterThan(0);
        }
      });
    } finally {
      await collector.close();
    }
  }, 90_000);

  it('RESEARCH: Web Locks and a blocked IndexedDB delete behave as the cleanup assumes', async () => {
    await inContext(async (context) => {
      const page = await tab(context);
      const locks = await call(page, 'probeLocks');
      finding(`FINDING ${engine.name} web-locks: ${JSON.stringify(locks)}`);
      expect(locks.ifAvailableNullWhileHeld).toBe(true);
      expect(locks.queryListsHeld).toBe(true);
      expect(locks.acquirableAfterRelease).toBe(true);
      const blocked = await call(page, 'probeBlockedDelete');
      finding(`FINDING ${engine.name} blocked-delete probe: ${JSON.stringify(blocked)}`);
      expect(blocked.versionChange).toBe(true);
      expect(blocked.eventsBeforeClose).toContain('blocked');
      expect(blocked.finalDelete).toBe('success'); // a queued delete DOES complete once the connection closes
    });
  }, 60_000);
});
