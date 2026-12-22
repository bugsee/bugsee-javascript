// Browser scenario (#600): one page session of an app. `?role=victim`: logs a marker line, then reports ready and idles (the test kills it
// or leaves it). `?role=observer`: the NEXT launch, which recovers whatever the dead page sessions left; it reports ready once launched
// and waits for recovery to settle.
import { launch } from '@bugsee/browser';

const w = window as unknown as {
  __E2E__: { state: string; sdkErrors: string[]; error?: string };
  __E2E_COLLECTOR__?: string;
};
const bridge = { state: 'running', sdkErrors: [] as string[] } as typeof w.__E2E__;
w.__E2E__ = bridge;
const params = new URLSearchParams(location.search);
const role = params.get('role') ?? 'victim';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  try {
    await launch('e2e-app-token', {
      endpoint: w.__E2E_COLLECTOR__ as string,
      appVersion: '1.0.0',
      appBuild: '1',
      onError: (error: unknown) => bridge.sdkErrors.push(String(error).slice(0, 300)),
    } as never);
    if (role === 'victim') {
      console.log(`dead-session-line-${params.get('nonce')}`);
      // The record is written, and the capture store has committed what it holds, a moment after launch.
      await sleep(6_000);
    } else {
      await sleep(4_000);
    }
    bridge.state = 'done';
  } catch (error) {
    bridge.state = 'failed';
    bridge.error = String((error as Error)?.stack ?? error);
  }
})();
