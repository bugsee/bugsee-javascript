// The page of the `withBugseeEvent` e2e (`test/sw-event.browser.e2e.ts`): it registers the REAL Service Worker
// (`sw-event-worker.ts`, served at `/sw.js`), waits until that worker controls the page, fetches `/boom` once (the worker's
// wrapped handler throws for it; the browser falls back to the network) and then collects the worker's SDK-internal errors.

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

async function controlled(): Promise<ServiceWorker> {
  const container = navigator.serviceWorker;
  if (container.controller !== null) {
    return container.controller;
  }
  return new Promise((resolve) => {
    container.addEventListener('controllerchange', () => {
      if (container.controller !== null) resolve(container.controller);
    });
  });
}

async function main(): Promise<void> {
  const collector = w.__E2E_COLLECTOR__;
  if (collector === undefined || collector === '') {
    throw new Error('__E2E_COLLECTOR__ is not set');
  }
  await navigator.serviceWorker.register(`/sw.js?collector=${encodeURIComponent(collector)}`);
  const worker = await controlled();
  await fetch('/boom').catch(() => undefined); // one request, one thrown error in the worker
  worker.postMessage('crash'); // the control: an unwrapped throw the detector alone reports
  bridge.sdkErrors = await new Promise<string[]>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => resolve(event.data as string[]);
    worker.postMessage('flush', [channel.port2]);
  });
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
