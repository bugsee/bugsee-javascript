// The page the stackless follow-up e2e runs in a REAL browser (`test/stackless-followup.browser.e2e.ts`). `?case=` picks one:
//  - `origins`: a `reject(undefined)` and a `reject('timeout')` FIRST, then stackless values that carry no `cause` (an object and a
//    stack-stripped Error thrown from async functions, which the rejection hook never records), and two whose cause is the TEXT
//    'timeout': none may borrow the `reject(undefined)` / `reject('timeout')` call site. Plus a
//    Firefox-XPCOM-like `NS_ERROR_NOT_INITIALIZED` (prototype accessors, `[object Exception]`, not an Error, empty stack, its location
//    in `filename`/`lineNumber`) thrown uncaught and rejected.
//  - `executor`: errors that pass through the rejection hook's Promise proxy (its `construct` trap and `instrumented` executor wrapper):
//    one thrown inside an application executor, one raised by the engine when the executor is not callable (a class). The SDK's own
//    frames must never count as the application's (the backend groups on the first user frame).
//  - `history`: History refusals (DataCloneError, SecurityError) raised through the SDK's History wrapper (see `historyCase`).
//  - `rrweb`: refusals raised through the replay recorder's patches on DOM / CSSOM methods and setters (see `rrwebCase`); the test
//    serves it on a plain page, a zone.js page, a page under a strict style-src CSP, and a page that loads this script in its head.
//  - `statics`: refusals raised inside the rejection hook's forwarded statics and its `reject` (see `statics` below).
//  - `flood`: the same uncaught error in a tight loop (unhandled rejections) and across timers (window `error`), then one different
//    error after the flood: only the budgeted reports may reach the collector, and the drop must be counted.
//  - `origin-flood`: 300 identical stackless rejections from one site: one signature, at most its burst of reports.
//  - `audio-close-flood` / `audio-decode-flood`: 400 `AudioContext.close()` calls on a closed context, or 400 `decodeAudioData` of bytes
//    that are not audio, from one site, then one from another site: one signature for the 400, another for the other site.
//  - `before`: `ReportHandler.before` fails open (`app/before-fail-open.ts`): every misbehaving handler's report is sent, null vetoes.
import { launch } from '@bugsee/browser';
import { fireBeforeCases } from './before-fail-open';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    floodEvents?: number;
    /** Every unhandled rejection the page saw (the SDK's probes must leave none). */
    rejections: string[];
    /** Every Content-Security-Policy violation the page saw (the SDK must cause none). */
    cspViolations: string[];
    /** `document.readyState` when `launch()` returned. */
    readyStateAtLaunch?: string;
    /** `document.readyState` when the rrweb case's blackout began. */
    readyStateAtBlackout?: string;
  };
  __E2E_COLLECTOR__?: string;
  /** Set once the case ran: lets every pending `error` / rejection fire again, then flushes, so every report built is uploaded. */
  __E2E_SETTLE__?: () => Promise<void>;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = {
  state: 'running',
  sdkErrors: [],
  rejections: [],
  cspViolations: [],
};
w.__E2E__ = bridge;
addEventListener('unhandledrejection', (event) => {
  bridge.rejections.push(String(event.reason));
});
document.addEventListener('securitypolicyviolation', (event) => {
  bridge.cspViolations.push(
    `${event.violatedDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}`,
  );
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Firefox's XPCOM `Exception` shape: every field a prototype accessor, nothing own, so its JSON is `{}`. */
class Exception {
  get name(): string {
    return 'NS_ERROR_NOT_INITIALIZED';
  }
  get message(): string {
    return 'E2E component not initialized';
  }
  get result(): number {
    return 0xc1f30001;
  }
  get filename(): string {
    return `${location.origin}/vendor/widget.js?build=${Math.random().toString(36).slice(2)}`;
  }
  get lineNumber(): number {
    return 12;
  }
  get columnNumber(): number {
    return 7;
  }
  get stack(): string {
    return '';
  }
  get [Symbol.toStringTag](): string {
    return 'Exception';
  }
}

function rejectsUndefinedFirst(): void {
  void Promise.reject(undefined);
}

async function throwsAPlainObjectFromAsync(): Promise<never> {
  throw { code: 'E2E_NO_CAUSE' };
}

async function throwsAStrippedErrorFromAsync(): Promise<never> {
  const error = new Error('E2E stripped stack');
  error.stack = '';
  throw error;
}

function throwsNsErrorUncaught(): void {
  setTimeout(() => {
    throw new Exception();
  }, 0);
}

async function rejectsNsError(): Promise<never> {
  throw new Exception();
}

function rejectsTimeoutText(): void {
  void Promise.reject('timeout');
}

async function throwsAnObjectWithATextCause(): Promise<never> {
  throw { message: 'E2E text cause', cause: 'timeout' };
}

async function throwsAStrippedErrorWithATextCause(): Promise<never> {
  const error = new Error('E2E stripped text cause', { cause: 'timeout' });
  error.stack = '';
  throw error;
}

async function origins(): Promise<void> {
  rejectsUndefinedFirst();
  rejectsTimeoutText();
  await sleep(50); // the reject(undefined) and reject('timeout') are recorded (and reported) before the others
  void throwsAPlainObjectFromAsync();
  void throwsAStrippedErrorFromAsync();
  void throwsAnObjectWithATextCause();
  void throwsAStrippedErrorWithATextCause();
  throwsNsErrorUncaught();
  void rejectsNsError();
}

function appThrowsInExecutor(): void {
  void new Promise(function appExecutor() {
    throw new Error('E2E thrown in an executor');
  });
}

class NotCallable {}

function appPassesAClass(): void {
  void new Promise(NotCallable as unknown as () => void); // the engine cannot call it: a TypeError, raised where the hook calls it
}

async function executor(): Promise<void> {
  appThrowsInExecutor();
  appPassesAClass();
}

// `statics`: refusals raised where the rejection hook forwards a Promise static to the native one (`Promise.all(undefined)`,
// `Promise.race(5)`) and where the engine calls the hook's `reject` with no receiver (`p.catch(Promise.reject)`), all unhandled.
function appCallsPromiseAll(): void {
  void Promise.all(undefined as never);
}

function appCallsPromiseRace(): void {
  void Promise.race(5 as never);
}

function appCatchesWithAnUnboundReject(): void {
  void Promise.reject(new Error('E2E first')).catch(Promise.reject);
}

async function statics(): Promise<void> {
  appCallsPromiseAll();
  appCallsPromiseRace();
  appCatchesWithAnUnboundReject();
}

// `history`: the History refusals an application meets (a state that cannot be cloned, a URL of another origin), uncaught. The page
// hides the Navigation API before launch (as an engine without it), so the SDK's History wrapper calls the original and the refusal
// is raised in it.
function appPushesAnUncloneableState(): void {
  history.pushState({ callback: () => 0 }, '', '#e2e');
}

function appReplacesWithAnotherOrigin(): void {
  history.replaceState(null, '', 'https://e2e-other-origin.invalid/');
}

async function historyCase(): Promise<void> {
  for (const run of [appPushesAnUncloneableState, appReplacesWithAnotherOrigin]) {
    setTimeout(run, 0); // uncaught: each its own window `error`
  }
}

// `rrweb`: refusals raised where the replay recorder's (rrweb's) patches call the native method: a second `attachShadow`, CSSOM
// calls the engine refuses, a write to a read-only computed style, each uncaught. Replay is on by default; the calls wait until the
// recorder runs (its `attachShadow` patch is marked with rrweb's `__rrweb_original__`).
function appAttachesAShadowTwice(): void {
  const host = document.body.appendChild(document.createElement('div'));
  host.attachShadow({ mode: 'open' });
  host.attachShadow({ mode: 'open' }); // NotSupportedError: already a shadow host
}

function appInsertsABadRule(): void {
  new CSSStyleSheet().insertRule('}'); // SyntaxError
}

function appDeletesAMissingRule(): void {
  new CSSStyleSheet().deleteRule(5); // IndexSizeError
}

function appReplacesADocumentSheet(): void {
  // The page's own linked stylesheet (no inline <style>: one page is served under a strict style-src CSP).
  (document.styleSheets[0] as CSSStyleSheet).replaceSync('a {}'); // NotAllowedError: not a constructed sheet
}

function appWritesAComputedStyle(): void {
  getComputedStyle(document.body).setProperty('color', 'red'); // NoModificationAllowedError
}

function appSetsAFileInputValue(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.value = 'e2e.txt'; // InvalidStateError: a file input's value can only be cleared
}

function appClearsAdoptedSheets(): void {
  (document as unknown as { adoptedStyleSheets: unknown }).adoptedStyleSheets = null; // TypeError: not a sequence
}

// `blackout=restart`: a blackout begun and ended while the page still loads (the recorder restarts, and rrweb's new `load` listener
// comes after the SDK's deferred probe's). `blackout=across`: a blackout begun while the page loads and ended after `load`.
async function rrwebCase(client: { startBlackout(): void; endBlackout(): void }): Promise<void> {
  const blackout = new URLSearchParams(location.search).get('blackout');
  if (blackout !== null) {
    bridge.readyStateAtBlackout = document.readyState;
    client.startBlackout();
    if (blackout === 'restart') client.endBlackout();
  }
  if (document.readyState !== 'complete') {
    await new Promise<void>((resolve) => addEventListener('load', () => resolve(), { once: true }));
  }
  if (blackout === 'across') {
    await sleep(100); // well after every `load` listener and anything they deferred
    client.endBlackout();
  }
  const deadline = Date.now() + 20_000;
  while (!('__rrweb_original__' in Element.prototype.attachShadow)) {
    if (Date.now() > deadline) throw new Error('the replay recorder never started');
    await sleep(20);
  }
  await sleep(50); // the recorder's own `load` work (and the SDK's probe after it) is done
  for (const run of [
    appAttachesAShadowTwice,
    appInsertsABadRule,
    appDeletesAMissingRule,
    appReplacesADocumentSheet,
    appWritesAComputedStyle,
    appSetsAFileInputValue,
    appClearsAdoptedSheets,
  ]) {
    setTimeout(run, 0); // uncaught: each its own window `error`
  }
}

// `network`: failures raised where the SDK's network wrappers call the platform (an unhandled fetch to a closed port, an XHR `open`
// with an invalid method, a WebSocket with an invalid URL and one sent to before it is open, an EventSource with an invalid URL). The
// wrappers are bundled into this one file with the application, so only their registration keeps them from being the user's frame.
function appFetchesAClosedPort(): void {
  void fetch('http://127.0.0.1:1/e2e-closed-port');
}

function appOpensAnInvalidXhr(): void {
  new XMLHttpRequest().open('E2E BAD METHOD', '/');
}

function appConnectsToAnInvalidWebSocket(): void {
  new WebSocket('ftp://e2e-invalid-scheme/'); // a scheme no engine accepts: SyntaxError
}

function appSendsBeforeTheSocketIsOpen(): void {
  new WebSocket('ws://127.0.0.1:1/e2e').send('E2E too early');
}

function appSubscribesToAnInvalidEventSource(): void {
  new EventSource('http://[e2e-invalid');
}

async function network(): Promise<void> {
  appFetchesAClosedPort();
  for (const run of [
    appOpensAnInvalidXhr,
    appConnectsToAnInvalidWebSocket,
    appSendsBeforeTheSocketIsOpen,
    appSubscribesToAnInvalidEventSource,
  ]) {
    setTimeout(run, 0); // uncaught: each its own window `error`
  }
}

const FLOOD = 60;

function floodError(): Error {
  return new Error('E2E flood tight'); // one throw site: one signature
}

function throwFromTimer(): void {
  throw new Error('E2E flood timers');
}

async function flood(): Promise<void> {
  // `late=N`: N of the timer throws fire only after 700 ms, standing in for an engine that dispatches them late (a loaded machine).
  const late = Number(new URLSearchParams(location.search).get('late') ?? '0');
  // Count the flood's events as they are DISPATCHED. These listeners are added after `launch`, so in each dispatch they run after the
  // SDK's: once all 2 x FLOOD are seen, the SDK has decided every one. A fixed sleep here raced a loaded machine (the engine dispatched
  // some after it), and the drops decided after the last report had nothing left to be noted on.
  let seen = 0;
  // The thrown Error's own message: every engine words the event's `message` text differently.
  const count = (error: unknown): void => {
    if (error instanceof Error && error.message.startsWith('E2E flood ')) seen++;
  };
  window.addEventListener('error', (event) => count(event.error));
  window.addEventListener('unhandledrejection', (event) => count(event.reason));
  for (let i = 0; i < FLOOD; i++) void Promise.reject(floodError());
  for (let i = 0; i < FLOOD; i++) setTimeout(throwFromTimer, i < late ? 700 + i : i % 5);
  const deadline = Date.now() + 30_000;
  while (seen < 2 * FLOOD) {
    if (Date.now() > deadline)
      throw new Error(`only ${seen} of ${2 * FLOOD} flood events were dispatched`);
    await sleep(20);
  }
  bridge.floodEvents = seen;
  setTimeout(() => {
    throw new Error('E2E after the flood');
  }, 0);
}

/** ORIGIN_FLOOD identical stackless rejections from ONE site, more than the rejection hook once had a per-minute budget for (200). */
const ORIGIN_FLOOD = 300;
function rejectsStacklessFromOneSite(): void {
  void Promise.reject({ name: 'NS_ERROR_FAILURE', message: 'E2E stackless flood' });
}
async function originFlood(): Promise<void> {
  let seen = 0;
  window.addEventListener('unhandledrejection', (event) => {
    if ((event.reason as { message?: unknown } | null)?.message === 'E2E stackless flood') seen++;
  });
  for (let i = 0; i < ORIGIN_FLOOD; i++) rejectsStacklessFromOneSite();
  const deadline = Date.now() + 30_000;
  while (seen < ORIGIN_FLOOD) {
    if (Date.now() > deadline)
      throw new Error(`only ${seen} of ${ORIGIN_FLOOD} rejections were dispatched`);
    await sleep(20);
  }
  bridge.floodEvents = seen;
}

/**
 * AUDIO_FLOOD calls of one audio API from ONE site, then one from ANOTHER site. Each rejects asynchronously (Chromium: a stackless
 * DOMException located by the async-origin wrapper's recorded call site; Firefox and WebKit: one with a stack of its own). The wrapper
 * once recorded only 200 calls a minute per method, so the rest signed a second way (round 13 removed the cap; round 14 bounds the cost
 * by stopping only for a method that never fails stackless, which these do from their first call).
 */
const AUDIO_FLOOD = 400;
function closesTheClosedContext(context: AudioContext): void {
  void context.close();
}
function closesFromAnotherSite(context: AudioContext): void {
  void context.close();
}
function decodesNotAudio(context: AudioContext): void {
  void context.decodeAudioData(new ArrayBuffer(16));
}
function decodesFromAnotherSite(context: AudioContext): void {
  void context.decodeAudioData(new ArrayBuffer(16));
}
async function audioFlood(kind: 'close' | 'decode'): Promise<void> {
  let seen = 0;
  window.addEventListener('unhandledrejection', () => {
    seen++;
  });
  const context = new AudioContext();
  if (kind === 'close') await context.close();
  const [site, other] =
    kind === 'close'
      ? [closesTheClosedContext, closesFromAnotherSite]
      : [decodesNotAudio, decodesFromAnotherSite];
  for (let i = 0; i < AUDIO_FLOOD; i++) site(context);
  const deadline = Date.now() + 30_000;
  while (seen < AUDIO_FLOOD) {
    if (Date.now() > deadline)
      throw new Error(`only ${seen} of ${AUDIO_FLOOD} rejections were dispatched`);
    await sleep(20);
  }
  other(context);
  while (seen < AUDIO_FLOOD + 1) {
    if (Date.now() > deadline) throw new Error('the other site never rejected');
    await sleep(20);
  }
  bridge.floodEvents = seen;
}

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') {
    throw new Error('__E2E_COLLECTOR__ is not set');
  }
  if (new URLSearchParams(location.search).get('case') === 'history') {
    // An engine without the Navigation API (Safari before it shipped, older Firefox): the SDK then wraps the History methods.
    Object.defineProperty(window, 'navigation', { value: undefined, configurable: true });
  }
  const client = await launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  bridge.readyStateAtLaunch = document.readyState;
  const which = new URLSearchParams(location.search).get('case');
  if (which === 'origins') await origins();
  else if (which === 'flood') await flood();
  else if (which === 'executor') await executor();
  else if (which === 'network') await network();
  else if (which === 'statics') await statics();
  else if (which === 'history') await historyCase();
  else if (which === 'rrweb') await rrwebCase(client);
  else if (which === 'origin-flood') await originFlood();
  else if (which === 'audio-close-flood') await audioFlood('close');
  else if (which === 'audio-decode-flood') await audioFlood('decode');
  else if (which === 'before') await fireBeforeCases(client);
  else throw new Error(`unknown case ${String(which)}`);
  const settle = async (): Promise<void> => {
    await sleep(800); // let every `error` / `unhandledrejection` fire and the reports be built
    await client.flush(); // resolves once every report built so far has finished its upload
  };
  w.__E2E_SETTLE__ = settle;
  await settle();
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
