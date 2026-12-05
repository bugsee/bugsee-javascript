// The page `test/concurrent-launch.browser.e2e.ts` runs in a REAL browser: the application calls `launch()` twice without awaiting
// the first (an adapter plus the app, React StrictMode's double effect), and a second SDK copy on the page launches in the same
// tick. The browser launch registers its client only at the END of an async build, so each of these once built its OWN client:
// three sessions, every error reported three times, and no warning. Then three uncaught errors are thrown, and the assertion is on
// what reached the collector: ONE session and ONE report per error.
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    /** Per caller (app first, app second, the other copy): what its `onError` received. */
    callerErrors?: string[][];
    /** Whether the second app call and the other copy got the first call's client back. */
    sameClient?: boolean[];
  };
  __E2E_COLLECTOR__?: string;
  __E2E_COPY_LAUNCH__?: typeof launch;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  const copyLaunch = w.__E2E_COPY_LAUNCH__;
  if (endpoint === undefined || endpoint === '') {
    throw new Error('__E2E_COLLECTOR__ is not set');
  }
  if (copyLaunch === undefined || copyLaunch === launch) {
    throw new Error('the second SDK copy is not on the page');
  }
  const callerErrors: string[][] = [[], [], []];
  const options = (caller: number) => ({
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    onError: (e: unknown) => callerErrors[caller]?.push(String(e)),
  });
  // All three in the same tick: none awaits another.
  const [first, second, other] = await Promise.all([
    launch('e2e-app-token', options(0)),
    launch('e2e-app-token', options(1)),
    copyLaunch('e2e-app-token', options(2)),
  ]);
  bridge.callerErrors = callerErrors;
  bridge.sameClient = [second === first, other === first];
  for (let i = 0; i < 3; i++) {
    setTimeout(() => {
      throw new Error(`E2E concurrent launch ${i}`);
    }, 20 * i);
  }
  await sleep(500);
  // Flush every distinct client: had the launches built several, each would upload its own reports.
  for (const client of new Set([first, second, other])) {
    await client.flush();
  }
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
