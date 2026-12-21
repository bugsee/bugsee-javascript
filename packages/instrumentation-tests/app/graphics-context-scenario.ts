// The page the graphics-context-loss e2e runs in a REAL browser (`test/graphics-context.browser.e2e.ts`): after launch the
// application makes a WebGL context, loses it through `WEBGL_lose_context`, restores it, then reports.
import { launch } from '@bugsee/browser';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    noWebgl?: boolean;
  };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
  const canvas = document.createElement('canvas');
  canvas.id = 'scene';
  document.body.appendChild(canvas);
  const gl = canvas.getContext('webgl');
  const lose = gl?.getExtension('WEBGL_lose_context');
  if (gl === null || gl === undefined || lose === null || lose === undefined) {
    // This engine has no WebGL here (headless Firefox on a CI VM without a GPU; the test tolerates that only there): there
    // is nothing to lose. Tell the test, and still file a report so the run completes.
    bridge.noWebgl = true;
    await client.logException(new Error('E2E no WebGL in this browser'));
    await client.flush();
    return;
  }
  const seen: string[] = [];
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault(); // required for the browser to ever restore the context
    seen.push('lost');
  });
  canvas.addEventListener('webglcontextrestored', () => seen.push('restored'));
  lose.loseContext();
  await sleep(200);
  lose.restoreContext();
  await sleep(300);
  // The browser itself must have lost and restored the context, or the run proves nothing (the harness fails on `failed`).
  if (seen.join(',') !== 'lost,restored') throw new Error(`browser events: ${seen.join(',')}`);
  await client.logException(new Error('E2E after the context loss'));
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
