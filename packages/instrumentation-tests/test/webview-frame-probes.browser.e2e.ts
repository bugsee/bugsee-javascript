// REAL-BROWSER e2e (#922): the SHIPPED sub-frame script takes no wrapper stack probe (two `new Error().stack` each) when it launches, since a
// frame never builds a crash. It puts them by for whoever does: another copy of the SDK in the same frame must still judge every frame of
// the script's network wrappers as not the application's, so a failure through them is grouped at the application's call.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Browser, chromium, type Frame, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

// The application's failing calls, one per wrapper the frame script installs.
const APP = `
window.appCalls = {
  fetch: function appFetch() { return fetch('http://[refused'); },
  webSocket: function appWebSocket() { new WebSocket('not a url://'); },
  eventSource: function appEventSource() { new EventSource('http://[refused'); },
  xhrOpen: function appXhrOpen() { new XMLHttpRequest().open('bad method', '/'); },
  xhrHeader: function appXhrHeader() { new XMLHttpRequest().setRequestHeader('x', 'y'); },
  xhrSend: function appXhrSend() { new XMLHttpRequest().send(); },
  beacon: function appBeacon() { navigator.sendBeacon('http://[refused'); },
};
//# sourceURL=app.js
`;

describe.each(ENGINES)('sub-frame script stack probes - real $name', (engine) => {
  let outDir = '';
  let frame: Shipped;
  let otherCopy = '';
  let browser: Browser;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-frame-probes-'));
    frame = await buildShipped(outDir, FRAME_NAME);
    const source = (path: string) =>
      JSON.stringify(fileURLToPath(new URL(`../../${path}`, import.meta.url)));
    const built = await build({
      stdin: {
        contents: `export { buildCrashJson } from ${source('core/src/crash.ts')};
          export { parseStack } from ${source('browser/src/stack.ts')};`,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      },
      bundle: true,
      format: 'iife',
      globalName: 'otherCopy',
      write: false,
    });
    otherCopy = `${built.outputFiles[0]?.text}\n//# sourceURL=other-copy.js\n`;
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('takes none at launch, and another copy of the SDK still blames the application for every failure', async () => {
    const top = await browser.newPage();
    try {
      await top.route('http://frame.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: route.request().url().endsWith('/child')
            ? '<!doctype html><body>'
            : '<!doctype html><body><iframe src="/child"></iframe>',
        }),
      );
      await top.goto('http://frame.test/');
      const page = top.frames()[1] as Frame; // the script is for sub-frames
      const taken = await page.evaluate((code) => {
        const w = window as unknown as {
          BugseeBridge: unknown;
          BugseeWebViewFrame: { launch(o: unknown): { capturing: boolean } };
        };
        w.BugseeBridge = { post: () => {} };
        // Evaluation first: the script's own one-off `new Error().stack` (core reads where it was loaded from) is not a probe.
        // biome-ignore lint/security/noGlobalEval: evaluated as native injects it
        (0, eval)(`${code}\n//# sourceURL=bugsee-frame.js`);
        const NativeError = window.Error;
        let constructed = 0;
        window.Error = new Proxy(NativeError, {
          construct: (target, args, newTarget) => {
            constructed++;
            return Reflect.construct(target, args, newTarget);
          },
        });
        try {
          const launched = w.BugseeWebViewFrame.launch({
            capture: { transport: 'android', captureWebSocket: true, captureNetworkBodies: true },
          });
          return { constructed, capturing: launched.capturing };
        } finally {
          window.Error = NativeError;
        }
      }, frame.code);
      expect(taken).toEqual({ constructed: 0, capturing: true });

      await page.addScriptTag({ content: APP });
      await page.addScriptTag({ content: otherCopy });
      const blamed = await page.evaluate(async () => {
        const w = window as unknown as {
          appCalls: Record<string, () => unknown>;
          otherCopy: {
            parseStack(stack: string): unknown[];
            buildCrashJson(
              error: unknown,
              options: unknown,
            ): { exception: { frames: Array<{ trace: string; user: boolean }> } };
          };
        };
        const out: Record<string, { sdkOnStack: boolean; blamed: string }> = {};
        for (const [name, call] of Object.entries(w.appCalls)) {
          let error: unknown;
          try {
            await call();
          } catch (caught) {
            error = caught;
          }
          if (error === undefined) continue; // this engine accepts the call
          const { frames } = w.otherCopy.buildCrashJson(error, {
            parseStack: w.otherCopy.parseStack,
          }).exception;
          out[name] = {
            sdkOnStack: frames.some((f) => f.trace.includes('bugsee-frame.js')),
            blamed: frames.find((f) => f.user)?.trace ?? '',
          };
        }
        return out;
      });
      expect(Object.keys(blamed).length).toBeGreaterThanOrEqual(6);
      for (const [name, result] of Object.entries(blamed)) {
        expect(result.blamed, name).toMatch(/\bapp[A-Z]/);
      }
      // Not vacuous: V8 keeps the wrappers on the stack (JavaScriptCore drops them as tail calls in this strict script).
      if (engine.name === 'Chromium') {
        expect(Object.values(blamed).filter((r) => r.sdkOnStack).length).toBeGreaterThanOrEqual(4);
      }
    } finally {
      await top.close();
    }
  });
});
