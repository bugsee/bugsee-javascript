// The FRONTEND half of `test/server-timing-cross-origin.browser.e2e.ts`: the real `@bugsee/bugsee` browser
// launch on page origin A, calling a backend on origin B. Exposes `window.__fetch(url)` (fetch + read the body)
// and `window.__httpSpans()` (the `http.client` spans of the active pageload transaction).
import { launch } from '@bugsee/bugsee';
import { serializeTransaction, type Transaction } from '@bugsee/performance';

interface Win extends Window {
  __E2E_COLLECTOR__?: string;
  __E2E_BACKEND__?: string;
  /** `false` = no outgoing `traceparent` (the default browser config, #579). Default `true`. */
  __E2E_PROPAGATE__?: boolean;
  __sdkErrors: string[];
  __ready?: boolean;
  __traceId?: string;
  __fetch?: (url: string) => Promise<string>;
  __finish?: () => void;
  __fetchBoth?: (url: string) => Promise<void>;
  __xhr?: (url: string) => Promise<string>;
  __httpSpans?: () => Array<{ description?: string; attributes?: Record<string, unknown> }>;
}

const w = window as unknown as Win;
w.__sdkErrors = [];

(async () => {
  const backend = w.__E2E_BACKEND__ as string;
  const client = await launch('e2e-app-token', {
    endpoint: w.__E2E_COLLECTOR__ as string,
    appVersion: '1.2.3',
    appBuild: '42',
    replay: false,
    persist: false,
    recover: false,
    performanceUploadMode: 'realtime',
    propagateTrace: w.__E2E_PROPAGATE__ !== false,
    tracePropagationTargets: [backend],
    onError: (error: unknown) => w.__sdkErrors.push(String(error)),
  } as Parameters<typeof launch>[1]);
  const txn = (): Transaction =>
    (client as unknown as { ext(n: 'performance'): { getActiveSpan(): Transaction } })
      .ext('performance')
      .getActiveSpan();
  w.__traceId = txn().getTraceId();
  w.__fetch = async (url) => (await fetch(url)).text();
  // both fetch() calls issued in ONE synchronous turn: genuinely concurrent, whatever the host load
  w.__fetchBoth = async (url) => {
    await Promise.all([fetch(url).then((r) => r.text()), fetch(url).then((r) => r.text())]);
  };
  w.__xhr = (url) =>
    new Promise((resolve, reject) => {
      const req = new XMLHttpRequest();
      req.open('GET', url);
      req.onload = () => resolve(req.responseText);
      req.onerror = () => reject(new Error('xhr failed'));
      req.send();
    });
  w.__httpSpans = () =>
    serializeTransaction(txn())
      .spans.filter((s) => s.operation === 'http.client')
      .map((s) => ({ description: s.description, attributes: s.attributes }));
  w.__finish = () => txn().finish(); // realtime mode uploads the transaction as it finishes
  w.__ready = true;
})();
