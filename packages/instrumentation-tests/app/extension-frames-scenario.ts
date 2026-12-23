// Detected errors raised by browser-extension scripts / ignoreScriptUrls rules, in a REAL page. Stacks are synthetic (an Error whose
// `stack` is set to what an extension's content script would produce); loading a real extension is optional. Run by
// `test/extension-frames.browser.e2e.ts`.
//
// DROPPED: an extension-only rejection and an extension-only uncaught throw (built in), a widget-only rejection (`ignoreScriptUrls`).
// REPORTED: an app error that passes THROUGH an extension frame, a widget frame under an app frame, and an explicit `logException` of
// an extension-only stack.

import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const EXT = 'chrome-extension://abcdefghijklmnop/executors/200.js';
const WIDGET = 'https://cdn.widget.example/chat.js';
const APP = `${location.origin}/scenario.js`;

const withStack = (message: string, ...files: string[]): Error => {
  const error = new Error(message);
  error.stack = [
    `Error: ${message}`,
    ...files.map((f, i) => `    at fn${i} (${f}:${i + 1}:5)`),
  ].join('\n');
  return error;
};

async function main(): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: w.__E2E_COLLECTOR__ as string,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    limitDetectedReports: false,
    ignoreScriptUrls: ['cdn.widget.example'],
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  void Promise.reject(withStack('ext-rejection-dropped', EXT, EXT));
  setTimeout(() => {
    throw withStack('ext-uncaught-dropped', EXT);
  });
  // 8 more, alternating the two detected paths: with the two above that is 10 extension-only drops (the notice says so at the 10th)
  for (let i = 0; i < 8; i++) {
    if (i % 2 === 0) void Promise.reject(withStack(`ext-more-rejection-dropped-${i}`, EXT));
    else
      setTimeout(() => {
        throw withStack(`ext-more-uncaught-dropped-${i}`, EXT);
      });
  }
  // REAL engine frames (not a synthetic stack): code run from a string timer with an extension `sourceURL` has no application frame under
  // it, and the Error is made inside a `new Promise` executor, so the SDK's own rejection-origin hook frames (in this bundle) sit in
  // the stack among the extension's. They must not make the report look like the application's.
  setTimeout(
    "new Promise((_, reject) => reject(new Error('ext-real-executor-dropped')));\n//# sourceURL=chrome-extension://abcdefghijklmnop/real.js",
  );
  void Promise.reject(withStack('widget-rejection-dropped', WIDGET, WIDGET));
  void Promise.reject(withStack('ext-passthrough-reported', EXT, APP));
  void Promise.reject(withStack('widget-under-app-reported', APP, WIDGET));
  await client.logException(withStack('ext-explicit-reported', EXT));
  await new Promise((resolve) => setTimeout(resolve, 500));
  await client.flush(15_000);
}

main().then(
  () => {
    bridge.state = 'done';
  },
  (err: unknown) => {
    bridge.error = String(err);
    bridge.state = 'failed';
  },
);
