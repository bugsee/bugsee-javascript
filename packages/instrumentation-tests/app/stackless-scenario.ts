// The page the stackless-report e2e runs in a REAL browser (`test/stackless.browser.e2e.ts`): every way the page can fail WITHOUT a stack,
// each with a distinctive message so the test can tell the reports apart. The assertion is the same for all of them: the uploaded
// bundle must still say WHERE (or, when the platform gives nothing, name the value), never "String at Unknown location".
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `throw 'x'`: no Error, so no stack; the `error` event still carries filename:lineno:colno. */
function throwsAString(): void {
  setTimeout(() => {
    throw 'E2E thrown string';
  }, 0);
}

/** `Promise.reject('x')` nobody handles: no stack and no event location; the rejection hook records the call site. */
function rejectsWithAString(): void {
  void Promise.reject('E2E rejected string');
}

/** The same through the `reject` callback of a `new Promise` executor. */
function rejectsFromAnExecutor(): void {
  void new Promise((_resolve, reject) => reject('E2E executor rejected'));
}

/** An `async` function that returns a rejected promise: the event's promise is the async function's own, not the one `Promise.reject` made. */
async function rejectsFromAnAsyncFunction(): Promise<never> {
  return Promise.reject('E2E async rejected 17');
}

/** A rejection whose reason is an Event: JSON of an Event is `{"isTrusted":true}`. */
function rejectsWithAnEvent(): void {
  // A REAL image-load failure: the browser fires an `error` Event at the <img>, and the app hands that very event to `reject`.
  const image = document.createElement('img');
  new Promise((_, reject) => {
    image.addEventListener('error', reject);
  }).catch(() => undefined); // handled: the plain-Event report comes from the unhandled copy below
  const unhandled = new Promise((_, reject) => {
    image.addEventListener('error', reject);
  });
  void unhandled;
  image.src = '/definitely-missing.png';
  void Promise.reject(new ErrorEvent('error', { message: 'E2E bare error event' }));
}

/** An Error made in ANOTHER realm (an iframe): not `instanceof Error` here, yet it has a real stack. */
async function reportsAnIframeError(client: {
  logException(e: unknown): Promise<unknown>;
}): Promise<void> {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const FrameError = (frame.contentWindow as unknown as { Error: new (m: string) => Error }).Error;
  function fromTheIframeWidget(): Error {
    return new FrameError('E2E iframe error');
  }
  await client.logException(fromTheIframeWidget());
}

/** `Promise.any` rejects with an AggregateError whose members are the real failures. */
function rejectsWithAnAggregate(): void {
  void Promise.any([
    Promise.reject(new Error('E2E member one')),
    Promise.reject(new Error('E2E member two')),
  ]);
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
  await reportsAnIframeError(client);
  throwsAString();
  rejectsWithAString();
  rejectsFromAnExecutor();
  void rejectsFromAnAsyncFunction();
  rejectsWithAnEvent();
  rejectsWithAnAggregate();
  await sleep(800); // let every `error` / `unhandledrejection` fire and the reports be built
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
