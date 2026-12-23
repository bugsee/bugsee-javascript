// A REAL page whose JS errors are all UNHANDLED but whose page stays alive (#659): a window `error` (an uncaught throw), an unhandled
// rejection, and a framework hook with no recovery path (a React 18 boundary with no `fallback`). Each must be filed as type `error`
// with `crash.json` `handled: false`, never as a `crash` (that is reserved for the page dying). Run by
// `test/unhandled-errors.browser.e2e.ts`.

import { launch } from '@bugsee/browser';
import { BugseeErrorBoundary } from '@bugsee/react';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function Broken(): never {
  throw new Error('unh-framework-hook');
}

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') throw new Error('__E2E_COLLECTOR__ is not set');
  const client = await launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    limitDetectedReports: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  setTimeout(() => {
    throw new Error('unh-onerror'); // window `error`
  }, 0);
  await pause(400);
  void Promise.reject(new Error('unh-rejection')); // `unhandledrejection`
  await pause(400);
  const host = document.createElement('div');
  document.body.appendChild(host);
  // no `fallback`: the application supplied no recovery path
  createRoot(host).render(createElement(BugseeErrorBoundary, null, createElement(Broken)));
  await pause(400);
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
