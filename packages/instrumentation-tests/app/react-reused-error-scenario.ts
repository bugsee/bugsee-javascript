// A REAL React 18 tree reporting an error instance the application REUSES (a module-level `offline`), the way apps do. The component
// stack `BugseeErrorBoundary` attaches is for ITS report: the same instance reported again (by a second boundary, then thrown uncaught,
// then rejected) must never show it. Run by `test/react-reused-error.browser.e2e.ts`.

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

const offline = new Error('offline'); // module-level: every failure rethrows this one instance

function CartA(): never {
  throw offline;
}
function CartB(): never {
  throw offline;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function mountBoundary(child: () => never): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  createRoot(host).render(
    createElement(
      BugseeErrorBoundary,
      { fallback: createElement('p', null, 'failed') },
      createElement(child),
    ),
  );
}

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') {
    throw new Error('__E2E_COLLECTOR__ is not set');
  }
  const client = await launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    limitDetectedReports: false, // three reports of one signature are the point here
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  mountBoundary(CartA); // reported by the boundary, with CartA's component stack
  await pause(400);
  mountBoundary(CartB); // the same instance again: deduped by the client, and its stack must not linger on the instance
  await pause(400);
  // The boundary's report is SENT before the instance escapes (round 15): a crash of an object whose logged report has not been read yet
  // upgrades that report instead (one report), so without this the count depended on how far assembly had got under load (a loaded
  // WebKit run upgraded a rethrow 1.5 s later into ONE crash). Settled, the crash is the second report on every run.
  await client.flush();
  setTimeout(() => {
    throw offline; // window `error`
  }, 0);
  await pause(400);
  void Promise.reject(offline); // `unhandledrejection`
  await pause(400);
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
