// The page the iPadOS desktop-UA e2e runs in a REAL WebKit (`test/ipados-ua.browser.e2e.ts`): launch the browser SDK and file one report, so
// the session's `environment` (the OS identity built from the user agent + `navigator.maxTouchPoints`) reaches the collector.
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    touch?: number;
  };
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
  bridge.touch = navigator.maxTouchPoints;
  const client = await launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  await client.logException(new Error('E2E from an iPad-class browser'));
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
