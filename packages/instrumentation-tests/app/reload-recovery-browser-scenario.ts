// Browser scenario (round 16, R1): an error thrown in the SAME task as `location.reload()`. The page leaves a few milliseconds later,
// before the IndexedDB transaction of the incident's report marker commits; the next load recovers the incident from the marker's
// synchronous journal. `?mode=crash`: thrown only (an uncaught, unhandled error); `?mode=log`: logged with `logException` and not rethrown.
import { launch } from '@bugsee/browser';

const w = window as unknown as {
  __E2E__: { state: string; sdkErrors: string[]; error?: string };
  __E2E_COLLECTOR__?: string;
};
const bridge = { state: 'running', sdkErrors: [] as string[] } as typeof w.__E2E__;
w.__E2E__ = bridge;
const mode = new URLSearchParams(location.search).get('mode') ?? 'crash';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  try {
    const client = await launch('e2e-app-token', {
      endpoint: w.__E2E_COLLECTOR__ as string,
      appVersion: '1.0.0',
      appBuild: '1',
      onError: (error: unknown) => bridge.sdkErrors.push(String(error).slice(0, 300)),
    } as never);
    const loads = Number(sessionStorage.getItem('loads') ?? '0');
    sessionStorage.setItem('loads', String(loads + 1));
    if (loads === 0) {
      setTimeout(() => {
        const error = new Error(`reload-${mode}`);
        if (mode === 'log') {
          void client.logException(error);
          location.reload();
          return;
        }
        location.reload();
        throw error;
      }, 50);
      return; // the bridge stays `running`: this document is about to go
    }
    // The second load: recovery runs after launch; give it time, then flush.
    await sleep(5_000);
    await client.flush();
    await sleep(1_000);
    bridge.state = 'done';
  } catch (error) {
    bridge.state = 'failed';
    bridge.error = String((error as Error)?.stack ?? error);
  }
})();
