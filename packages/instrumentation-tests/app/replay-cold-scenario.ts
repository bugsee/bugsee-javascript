// The page of `test/replay-cold-viewer.browser.e2e.ts` (#356): a cold ESM load, where the lazy replay chunk is held by the server
// until the report is already being built. It launches, logs ONE exception at once, and tells the harness it did (the harness then
// lets the chunk through), so the report is the "early report on a cold load" of the issue.
import { launch } from '@bugsee/browser';

export const COLD_CONTENT = 'COLD_LOAD_VISIBLE_CONTENT';

interface E2EBridge {
  state: 'running' | 'done' | 'failed';
  error?: string;
  logged: boolean;
  sdkErrors: string[];
}
const w = window as unknown as { __E2E__: E2EBridge; __E2E_COLLECTOR__: string };
const bridge: E2EBridge = { state: 'running', logged: false, sdkErrors: [] };
w.__E2E__ = bridge;

async function run(): Promise<void> {
  // `bugsee-unmask`: the recorder masks all text by default, so an unmasked control is what the replay can be checked for.
  const heading = document.createElement('h1');
  heading.className = 'bugsee-unmask';
  heading.textContent = COLD_CONTENT;
  document.body.appendChild(heading);
  const client = await launch('e2e-app-token', {
    endpoint: w.__E2E_COLLECTOR__,
    appVersion: '1.2.3',
    appBuild: '42',
    replay: true,
    persist: false,
    recover: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  const reported = client.logException(new Error('e2e cold-load early report'));
  bridge.logged = true;
  await reported;
  await client.flush();
}

run().then(
  () => {
    bridge.state = 'done';
  },
  (error: unknown) => {
    bridge.state = 'failed';
    bridge.error = String((error as Error)?.stack ?? error);
  },
);
