// The Web Worker script of `test/report-block-webworker.browser.e2e.ts` (#749): the REAL `@bugsee/webworker` launch inside a real
// dedicated worker. The page posts `{ collector, lines, noYield }`; the worker captures that many console lines, then times a handled
// report (`logException` + `flush`, upload included) against a loop probe and posts back the longest gap between two turns of the
// worker's loop. `noYield` hands the SDK a scheduler WITHOUT `yield`: what the worker had before #749 (the whole assembly in one task).
import { launch } from '@bugsee/webworker';

const scope = self as unknown as {
  onmessage: (event: { data: { collector: string; lines: number; noYield: boolean } }) => void;
  postMessage(message: unknown): void;
};

scope.onmessage = async ({ data }) => {
  const client = launch('e2e-app-token', {
    endpoint: data.collector,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    captureNetwork: false,
    maxRecordingTime: 600,
    maxDataSize: 512,
    ...(data.noYield
      ? {
          scheduler: {
            setInterval: (cb: () => void, ms: number) => setInterval(cb, ms),
            clearInterval: (h: unknown) => clearInterval(h as number),
          },
        }
      : {}),
  });
  for (let i = 0; i < data.lines; i += 1) {
    console.log(`worker-block line ${i} ${'x'.repeat(90)} user=alice@example.com session=${i}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  let longest = 0;
  let previous = performance.now();
  const probe = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - previous - 2);
    previous = now;
  }, 2);
  const started = performance.now();
  previous = started;
  await client.logException(new Error('e2e worker report-block'));
  await client.flush(60_000);
  const wallMs = performance.now() - started;
  longest = Math.max(longest, performance.now() - previous);
  clearInterval(probe);
  await client.stop(10_000);
  scope.postMessage({ longestBlockMs: longest, wallMs });
};
