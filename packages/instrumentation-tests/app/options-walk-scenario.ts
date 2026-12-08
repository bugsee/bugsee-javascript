// The page `test/options-walk.browser.e2e.ts` runs in a REAL browser (round 21, item 1). The options' prototype walk had no bound, so a
// Proxy whose `getPrototypeOf` answers itself (or a fresh Proxy per level) blocked the page inside `launch()`. Here:
//  1. `launch('', selfReferencing)` and `launch('', freshProxyPerLevel)`: each must return; every trap is a TRIPWIRE that throws past
//     1 000 calls (which would also end the walk), so the trap counts are what the test asserts, never the wall clock. The empty token
//     keeps these launches off the network (the missing token is reported, no client is built).
//  2. A LEGITIMATE 64-level chain (the options object and 63 prototypes) carrying every option, `endpoint` on the deepest level: the real
//     launch reads it whole, and an uncaught error is uploaded to the mock collector through that endpoint.
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    /** `getPrototypeOf` calls the self-referencing options received (and what their onError was told). */
    selfCalls?: number;
    selfTold?: string[];
    /** `getPrototypeOf` calls the fresh-Proxy-per-level options received. */
    chainCalls?: number;
    /** Whether the 64-level chain launch came up. */
    deepLaunched?: boolean;
  };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const TRIPWIRE = 1_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') {
    throw new Error('__E2E_COLLECTOR__ is not set');
  }

  const selfTold: string[] = [];
  let selfCalls = 0;
  const selfReferencing: object = new Proxy(
    { onError: (e: unknown) => selfTold.push(String((e as Error).message)) },
    {
      getPrototypeOf() {
        selfCalls += 1;
        if (selfCalls > TRIPWIRE) throw new Error('tripwire');
        return selfReferencing;
      },
    },
  );
  await launch('', selfReferencing as never);
  bridge.selfCalls = selfCalls;
  bridge.selfTold = selfTold;

  let chainCalls = 0;
  const freshPerLevel = (): object =>
    new Proxy(
      {},
      {
        getPrototypeOf() {
          chainCalls += 1;
          if (chainCalls > TRIPWIRE) throw new Error('tripwire');
          return freshPerLevel();
        },
      },
    );
  await launch('', freshPerLevel() as never);
  bridge.chainCalls = chainCalls;

  // 64 levels: the deepest carries the endpoint, the options object itself the sink, the levels between one filler name each.
  let deep: object = Object.assign(Object.create(Object.prototype) as object, { endpoint });
  for (let level = 62; level >= 1; level--) {
    deep = Object.assign(Object.create(deep) as object, { [`filler${level}`]: level });
  }
  deep = Object.assign(Object.create(deep) as object, {
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  const client = await launch('e2e-app-token', deep as never);
  bridge.deepLaunched = client.isLaunched();
  setTimeout(() => {
    throw new Error('E2E options walk');
  }, 0);
  await sleep(300);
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
