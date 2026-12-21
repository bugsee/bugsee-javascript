// The page the web-font-failure e2e runs in a REAL browser (`test/font-error.browser.e2e.ts`): after launch the application
// declares an @font-face whose file is an HTTP 404 and asks the browser to load it; then a report is logged.
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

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
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  const style = document.createElement('style');
  style.textContent =
    '@font-face { font-family: "E2EBroken"; font-weight: 700; src: url(/__404__/e2e.woff2?token=e2e-secret-91) format("woff2"); }';
  document.head.appendChild(style);
  const failed = new Promise<void>((resolve) =>
    document.fonts.addEventListener('loadingerror', () => resolve()),
  );
  document.fonts.load('700 16px E2EBroken').catch(() => undefined);
  await Promise.race([failed, new Promise((r) => setTimeout(r, 3000))]);
  await new Promise((r) => setTimeout(r, 200));
  await client.logException(new Error('E2E after the font failure'));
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
