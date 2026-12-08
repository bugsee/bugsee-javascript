// Browser scenario (round 21): the departed-page duplicate, made deterministic. Runs in an iframe of a test page, twice.
//
// The racy variant (departed-page-browser-scenario.ts) duplicates only when the navigation's cancellation of load 0's request reaches
// load 0 AFTER the next document is in place: WebKit then still runs the departed realm, whose retry sleeps on the NEXT page's
// `globalThis.setTimeout` and sends through its `globalThis.fetch` (about 1 run in 5). Here the cancellation is HELD: load 0's `fetch`
// never answers on its own, and the test page (which keeps load 0's `__release`, a function of load 0's realm, across the frame's
// reload) fails it, as the navigation would, only once load 1 has recovered the incident from its marker. The departed realm's retry
// then fires ~10 s later through load 1's globals, every time, in an engine that runs a departed realm (WebKit).
//
// Load 0: `__E2E__.state` 'gated' once the SDK's first request is held. Load 1: 'recovered' after its launch's flush, 'done' after the
// departed retry's window; `retries` counts the 9-11 s timers (computeBackoff(1)) set through load 1's window after the test page set
// `__released`: the departed realm's retry, the precondition that the case ran what it is about.
import { launch } from '@bugsee/browser';

type Bridge = {
  state: string;
  sdkErrors: string[];
  error?: string;
  load?: number;
  retries: number;
};
const w = window as unknown as {
  __E2E__: Bridge;
  __E2E_COLLECTOR__?: string;
  __release?: () => void;
  __released?: boolean;
  fetch: typeof fetch;
  setTimeout: (handler: () => void, ms?: number) => number;
};
const bridge: Bridge = { state: 'running', sdkErrors: [], retries: 0 };
w.__E2E__ = bridge;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nonce = new URLSearchParams(location.search).get('nonce') ?? 'x';

(async () => {
  try {
    const load = Number(sessionStorage.getItem('frameLoads') ?? '0');
    sessionStorage.setItem('frameLoads', String(load + 1));
    bridge.load = load;
    if (load === 0) {
      // Every request of load 0 is held until the test page releases it, then fails as a cancelled one does.
      const held: Array<(reason: unknown) => void> = [];
      w.fetch = () =>
        new Promise<Response>((_, reject) => {
          held.push(reject);
          bridge.state = 'gated';
        });
      w.__release = () => {
        for (const reject of held.splice(0)) reject(new TypeError('Load failed'));
      };
    } else {
      const setTimer = w.setTimeout.bind(window);
      w.setTimeout = (handler, ms) => {
        if (w.__released === true && ms !== undefined && ms >= 9_000 && ms <= 11_000) {
          bridge.retries += 1;
        }
        return setTimer(handler, ms);
      };
    }
    const client = await launch('e2e-app-token', {
      endpoint: w.__E2E_COLLECTOR__ as string,
      appVersion: '1.0.0',
      appBuild: '1',
      onError: (error: unknown) => bridge.sdkErrors.push(String(error).slice(0, 300)),
    } as never);
    if (load === 0) {
      void client.logException(new Error(`departed inc-${nonce}`));
      return; // the test page reloads this frame once the upload is held
    }
    await client.flush();
    bridge.state = 'recovered';
    while (w.__released !== true) await sleep(50);
    await sleep(13_000); // past the departed realm's retry (computeBackoff(1): 9-11 s after the release)
    await client.flush();
    await sleep(500);
    bridge.state = 'done';
  } catch (error) {
    bridge.state = 'failed';
    bridge.error = String((error as Error)?.stack ?? error);
  }
})();
