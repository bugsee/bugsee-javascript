// The page the rejection-origin hook e2e runs after a replacement-Promise library (Bluebird, core-js) was loaded BEFORE the SDK
// (`test/rejection-origin.promise-libs.browser.e2e.ts`). The hook must stay out (the global `Promise` is not the engine's), the app's
// own rejections must still behave, and the two unhandled string rejections must still be reported (named by their value, not by call site).
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    promiseIsNative?: boolean;
    /** The page's `Promise` right after launch, compared with the one it had before: untouched means the hook stayed out. */
    promiseUnchangedByLaunch?: boolean;
  };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow & { __nativePromise?: unknown };
const before = Promise;
const bridge: E2EWindow['__E2E__'] = {
  state: 'running',
  sdkErrors: [],
  promiseIsNative: w.__nativePromise === undefined ? undefined : w.__nativePromise === Promise,
};
w.__E2E__ = bridge;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function rejectsWithAString(): void {
  void Promise.reject('E2E lib string');
}

function rejectsFromAnExecutor(): void {
  void new Promise((_resolve, reject) => reject('E2E lib executor'));
}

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
  bridge.promiseUnchangedByLaunch = globalThis.Promise === before;
  // The app's own promises keep working through the library.
  const settled = await new Promise<string>((resolve) => resolve('ok'));
  if (settled !== 'ok') {
    throw new Error('the replacement Promise broke');
  }
  rejectsWithAString();
  rejectsFromAnExecutor();
  await sleep(800);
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
