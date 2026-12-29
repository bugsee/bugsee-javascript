// REAL-BROWSER e2e: the SHIPPED full WebView script takes its wrapper stack probes only when it builds its first crash (the
// frame scripts' rule, #922). The crashes it then reports itself, for failures through its own wrappers, must still count every
// frame of the script as not the application's, so they are grouped at the application's call. Without the probes they are the
// application's: verified in both engines by taking them out.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

// The host's page: a bridge that keeps every message, and a `console.log` that is a native which throws on what the application
// passes it (a browser's own console methods hardly ever throw).
const HOST = `
window.posted = [];
window.BugseeBridge = { post: function (raw) { window.posted.push(raw); } };
console.log = JSON.parse;
`;

// The application's failing calls, both uncaught, so the script's own detectors report them.
const APP = `
window.appCalls = {
  fetch: function appFetch() { fetch('http://[refused'); },
  console: function appConsole() { console.log('{'); },
};
//# sourceURL=app.js
`;

interface Frame {
  trace: string;
  user: boolean;
}
interface Message {
  k: string;
  t?: string;
  p?: unknown;
  e?: Message[];
}

describe.each(ENGINES)('shipped script, deferred stack probes - real $name', (engine) => {
  let outDir = '';
  let shipped: Shipped;
  let browser: Browser;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-shipped-probes-'));
    shipped = await buildShipped(outDir);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('blames the application for a failure through its fetch and its console wrapper', async () => {
    const page = await browser.newPage();
    try {
      const files: Record<string, string> = {
        '/host.js': HOST,
        '/bugsee.js': shipped.code,
        '/start.js': "BugseeWebView.launch('app-token', { transport: 'android' });",
        '/app.js': APP,
      };
      await page.route('http://app.test/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        const script = files[path];
        return route.fulfill(
          script === undefined
            ? {
                contentType: 'text/html',
                body: `<!doctype html>${Object.keys(files)
                  .map((src) => `<script src="${src}"></script>`)
                  .join('')}<body></body>`,
              }
            : { contentType: 'text/javascript', body: script },
        );
      });
      await page.goto('http://app.test/');
      const crashes = async (): Promise<Frame[][]> => {
        const posted = await page.evaluate(
          () => (window as unknown as { posted: string[] }).posted,
        );
        return posted
          .map((raw) => JSON.parse(raw) as Message)
          .flatMap((message) => (message.k === 'batch' ? (message.e ?? []) : [message]))
          .filter((message) => message.t === 'crash')
          .map((message) => {
            const payload = message.p as { report: { crash: { exception: { frames: Frame[] } } } };
            return payload.report.crash.exception.frames;
          });
      };

      for (const [name, application] of [
        ['fetch', /\bappFetch\b/],
        ['console', /\bappConsole\b/],
      ] as const) {
        const before = (await crashes()).length;
        await page.evaluate((call) => {
          const { appCalls } = window as unknown as { appCalls: Record<string, () => void> };
          setTimeout(appCalls[call] as () => void);
        }, name);
        await expect.poll(async () => (await crashes()).length).toBe(before + 1);
        const frames = (await crashes())[before] as Frame[];
        const own = frames.filter((frame) => frame.trace.includes('bugsee.js'));
        expect(
          own.filter((frame) => frame.user),
          `${name}: the script's frames`,
        ).toEqual([]);
        // Not vacuous: both engines keep the wrapper on the stack of what it throws or rejects with.
        expect(own.length, `${name}: a wrapper frame`).toBeGreaterThan(0);
        expect(frames.find((frame) => frame.user)?.trace, name).toMatch(application);
      }
    } finally {
      await page.close();
    }
  });
});
