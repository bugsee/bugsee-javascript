// Browser scenario (round 20, item 7): a page that leaves with its upload in flight must not upload from beyond the grave.
//
// Load 0 logs an incident and reloads at once: the upload's first request is cancelled by the navigation. WebKit still runs the departed
// page's continuations, and through the WindowProxy its `globalThis.setTimeout` / `globalThis.fetch` are the NEXT page's: the upload
// pipeline's retry (10 s ±10 % later) fired inside load 1 and delivered the incident load 1 had already recovered from its marker. Load 1
// stays up past that retry (13 s); the incident must reach the collector exactly once.
import { launch } from '@bugsee/browser';

const w = window as unknown as {
  __E2E__: { state: string; sdkErrors: string[]; error?: string; load?: number };
  __E2E_COLLECTOR__?: string;
};
const bridge = { state: 'running', sdkErrors: [] as string[] } as typeof w.__E2E__;
w.__E2E__ = bridge;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nonce = new URLSearchParams(location.search).get('nonce') ?? 'x';

(async () => {
  try {
    const load = Number(sessionStorage.getItem('loads') ?? '0');
    sessionStorage.setItem('loads', String(load + 1));
    bridge.load = load;
    const client = await launch('e2e-app-token', {
      endpoint: w.__E2E_COLLECTOR__ as string,
      appVersion: '1.0.0',
      appBuild: '1',
      onError: (error: unknown) => bridge.sdkErrors.push(String(error).slice(0, 300)),
    } as never);
    if (load === 0) {
      await sleep(300);
      void client.logException(new Error(`departed inc-${nonce}`));
      location.reload(); // in the same task: the upload is in flight when the page goes
      return;
    }
    await sleep(13_000); // past the departed page's retry (computeBackoff(1): 9-11 s)
    await client.flush();
    await sleep(500);
    bridge.state = 'done';
  } catch (error) {
    bridge.state = 'failed';
    bridge.error = String((error as Error)?.stack ?? error);
  }
})();
