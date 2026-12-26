// The page the sub-resource e2e runs in a REAL browser (`test/resource-timing.browser.e2e.ts`, #831): the HTML loads a script and a
// stylesheet BEFORE launch (the buffered replay), then after launch the application adds a late script, a 404 <img>, and makes a
// fetch, an XHR, a sendBeacon and an EventSource (all of which the SDK intercepts, so none may appear as a resource row).
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const settle = (el: HTMLElement): Promise<void> =>
  new Promise((resolve) => {
    el.addEventListener('error', () => resolve());
    el.addEventListener('load', () => resolve());
  });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
    captureResourceTiming: true,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  const waits: Array<Promise<void>> = [];
  const add = (tag: 'img' | 'script', src: string): void => {
    const el = document.createElement(tag);
    waits.push(settle(el));
    el.setAttribute('src', src);
    document.body.appendChild(el);
  };
  add('script', '/late.js?token=e2e-secret-77');
  add('img', '/__404__/broken.png?token=e2e-secret-77');
  await fetch('/api/fetch?x=1');
  await new Promise<void>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/xhr?x=1');
    xhr.onloadend = () => resolve();
    xhr.send();
  });
  navigator.sendBeacon('/api/beacon?x=1', 'ping');
  const es = new EventSource('/api/sse?x=1');
  es.onerror = () => es.close();
  await Promise.all(waits);
  await pause(600); // the entries are published after the loads; the 100 ms hold for the failure
  es.close();
  await client.logException(new Error('E2E after the resource loads'));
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
