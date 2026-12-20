// The page the resource-load-failure e2e runs in a REAL browser (`test/resource-error.browser.e2e.ts`): after launch the
// application inserts a 404 <img> (twice, the throttle must collapse the repeat), a 404 <script>, and a working
// same-origin <img>; then a report is logged so the recording reaches the collector.
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const settle = (el: HTMLElement): Promise<void> =>
  new Promise((resolve) => {
    el.addEventListener('error', () => resolve());
    el.addEventListener('load', () => resolve());
  });

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') {
    throw new Error('__E2E_COLLECTOR__ is not set');
  }
  const waits: Array<Promise<void>> = [];
  const add = (tag: 'img' | 'script', src: string): void => {
    const el = document.createElement(tag);
    waits.push(settle(el));
    el.setAttribute('src', src);
    document.body.appendChild(el);
  };
  // Requested BEFORE launch() resolves: reported whether it fails before the provider starts (the early buffer hands it
  // over; pinned deterministically in browser/launch.test.ts) or just after.
  add('img', '/__404__/early.png');
  const launching = launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  const client = await launching;
  add('img', '/__404__/broken.png?token=e2e-secret-91');
  add('img', '/__404__/broken.png?token=e2e-secret-91'); // the same URL again: throttled
  add('script', '/__404__/broken.js');
  add('img', 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'); // loads fine: no entry
  add('img', ''); // src="" fires `error` too, but it is no load: the page's own URL must not be reported
  await Promise.all(waits);
  await client.logException(new Error('E2E after the resource failures'));
  await client.flush();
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
