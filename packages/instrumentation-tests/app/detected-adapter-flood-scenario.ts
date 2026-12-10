// Flood control of errors a FRAMEWORK ADAPTER reports (`reportReactError` goes through the same `@bugsee/web-adapter` seam as Angular's
// ErrorHandler, Vue's errorHandler, Svelte's and Solid's boundaries), in a REAL page. Run by `test/detected-adapter-flood.browser.e2e.ts`.
//
// `?case=listener`: Angular's `provideBrowserGlobalErrorListeners` shape: a window `error` listener (registered before the SDK's) hands
// every uncaught error to the adapter. `?case=rethrow`: the handler's `catch (e) { adapter(e); throw e }`. In both, the SAME thrown
// object reaches the adapter and then the SDK's window `error` detector, 25 times from one site; flood control must cap it at the budget
// (5 per signature) and say what it dropped. `?case=explicit`: the APPLICATION's own `client.logException(e); throw e` 25 times: the
// application's data, uncapped by design. Every case ends with a DIFFERENT error, which carries the "Not sent" note.

import { launch } from '@bugsee/browser';
import { reportReactError } from '@bugsee/react';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
  __E2E_SETTLE__?: () => Promise<void>;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const REPEATS = 25;
/** Only the ADAPTER's report carries it: proves the adapter, not the window detector alone, filed the report. */
const STACK = '\n    at AdapterProbe (adapter-probe.js:1:1)';

/** One throw site: every error from here has the same name, reason and location, so one signature. */
function boom(label: string): Error {
  return new Error(label);
}

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined) throw new Error('no collector url');
  const which = new URLSearchParams(location.search).get('case');
  if (which === 'listener') {
    // Registered BEFORE the SDK launches: it runs first, as Angular's listener does, and the detector meets the same object next.
    window.addEventListener('error', (event) => {
      if ((event.error as Error | undefined)?.message === 'adapter flood') {
        reportReactError(event.error, { componentStack: STACK });
      }
    });
  }
  const client = await launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  w.__E2E_SETTLE__ = async () => {
    await pause(300);
    await client.flush(15_000);
  };
  for (let i = 0; i < REPEATS; i += 1) {
    setTimeout(() => {
      if (which === 'listener') {
        throw boom('adapter flood');
      }
      const error = boom(which === 'explicit' ? 'explicit flood' : 'adapter flood');
      try {
        throw error;
      } catch (caught) {
        if (which === 'explicit') void client.logException(caught);
        else reportReactError(caught, { componentStack: STACK });
        throw caught;
      }
    }, i * 10);
  }
  await pause(REPEATS * 10 + 1500);
  // A different error, after the flood: it carries the note of what was dropped.
  setTimeout(() => {
    throw new TypeError('after the flood');
  });
  await pause(600);
  await client.flush(15_000);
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
