// REAL-BROWSER e2e for issue #970: a library that replaces `Array.from` (Prototype.js 1.7) is loaded AFTER the recorder, then
// text gets a mask mark while a time-sliced full snapshot is still running. The snapshot must be masked as of its emission: the
// recorder re-masks what changed from Sets, which the library's `Array.from` answers with an empty list. Without the library is the
// CONTROL. Runs on Chromium, Firefox and WebKit.
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { JSONStringify } from '@bugsee/util';
import { build } from 'esbuild';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(
  new URL('../app/replay-late-library-scenario.ts', import.meta.url),
);
const prototypeJs = readFileSync(
  createRequire(import.meta.url).resolve('prototype-js-core/prototype.js'),
  'utf8',
);

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() }, // headless by default
];

// Test a CANDIDATE rrweb record bundle (e.g. the pre-fix one, to prove this suite fails on it) without touching the
// install: `E2E_RRWEB_RECORD_BUNDLE=/path/to/record.js pnpm test:e2e replay-late-library`.
const recordBundleOverride = process.env.E2E_RRWEB_RECORD_BUNDLE;

async function bundleScenario(): Promise<string> {
  const result = await build({
    ...(recordBundleOverride ? { alias: { '@bugsee/rrweb-record': recordBundleOverride } } : {}),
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

const SECRET = 'SECRET_TEXT';
// the rows after the text make the pass take many slices
const ROWS = Array.from({ length: 20_000 }, (_, i) => `<li>row${i}</li>`).join('');
const INDEX = `<!doctype html><html><head><title>replay late library e2e</title></head><body>
<div id="zone" class="shown"><p>${SECRET}</p></div><ul>${ROWS}</ul>
<script src="/scenario.js"></script></body></html>`;

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const script_ = (req.url ?? '/').startsWith('/scenario.js')
      ? script
      : (req.url ?? '/').startsWith('/prototype.js')
        ? prototypeJs
        : undefined;
    res.writeHead(200, {
      'content-type': `${script_ === undefined ? 'text/html' : 'text/javascript'}; charset=utf-8`,
    });
    res.end(script_ ?? INDEX);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const CONFIGS = [
  { name: 'maskTextClass', options: { maskTextClass: 'hidden' }, mark: 'hidden' },
  { name: 'maskAllText', options: { maskAllText: true, unmaskTextClass: 'shown' }, mark: '' },
];

describe.each(ENGINES)('a library loaded after the recorder (#970) - real $name', (engine) => {
  let browser: Browser;
  let server: { url: string; close: () => Promise<void> };

  beforeAll(async () => {
    server = await startPageServer(await bundleScenario());
    browser = await engine.launch();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  /** Start a sliced snapshot, then change the mark of the zone (its class becomes `mark`) before the snapshot is out. */
  async function record(
    library: boolean,
    options: Record<string, unknown>,
    mark: string,
  ): Promise<{ snapshot: string; emittedAtChange: boolean; replaced: boolean }> {
    const page = await browser.newPage();
    await page.goto(server.url);
    if (library) await page.addScriptTag({ url: '/prototype.js' });
    const emittedAtChange = await page.evaluate(
      ([o, m]) => {
        const { __rc } = window as unknown as {
          __rc: { events: { type: number }[]; start(o: object): void };
        };
        __rc.start({ ...(o as object), sliceSnapshot: { budgetMs: 1, maxDurationMs: 60_000 } });
        const emitted = __rc.events.some((e) => e.type === 2);
        (document.getElementById('zone') as HTMLElement).className = m as string;
        return emitted;
      },
      [options, mark] as const,
    );
    await page.waitForFunction(
      () =>
        (window as unknown as { __rc: { events: { type: number }[] } }).__rc.events.some(
          (e) => e.type === 2,
        ),
      undefined,
      { timeout: 60_000 },
    );
    const snapshot = await page.evaluate(() => {
      const { events } = (window as unknown as { __rc: { events: { type: number }[] } }).__rc;
      return JSON.stringify(events.find((e) => e.type === 2));
    });
    // the library really replaced it: nothing for a Set
    const replaced = await page.evaluate(() => Array.from(new Set([1])).length === 0);
    await page.close();
    return { snapshot, emittedAtChange, replaced };
  }

  it.each(CONFIGS)('$name: control, without the library', async ({ options, mark }) => {
    const got = await record(false, options, mark);
    expect(got.emittedAtChange).toBe(false);
    expect(got.replaced).toBe(false);
    expect(got.snapshot).not.toContain(SECRET);
    expect(got.snapshot).toContain(JSONStringify('***********'));
  }, 120_000);

  it.each(CONFIGS)('$name: the text stays masked with the library', async ({ options, mark }) => {
    const got = await record(true, options, mark);
    expect(got.emittedAtChange).toBe(false);
    expect(got.replaced).toBe(true);
    expect(got.snapshot).not.toContain(SECRET);
    expect(got.snapshot).toContain(JSONStringify('***********'));
  }, 120_000);
});
