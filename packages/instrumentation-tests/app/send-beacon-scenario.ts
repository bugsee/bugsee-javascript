// The page the sendBeacon e2e runs in a REAL browser (`test/send-beacon.browser.e2e.ts`): the application sends beacons through
// `navigator.sendBeacon` (string and Blob payloads), then a report is logged so the recording reaches the collector. The assertion
// is on the uploaded `network.json`: the beacons are captured under the upload contract's mechanism name, and the collector,
// which validates every entry against upload-contract.schema.json, records no violation.
import { launch } from '@bugsee/browser';
import { BEACON_MARKER } from './send-beacon-constants';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    queued?: boolean[];
  };
  __E2E_COLLECTOR__?: string;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
  // Same-origin sink (the page server answers any path): the beacons leave for real.
  bridge.queued = [
    navigator.sendBeacon(`/beacon-sink?tag=${BEACON_MARKER}-string`, `${BEACON_MARKER} payload`),
    navigator.sendBeacon(
      `/beacon-sink?tag=${BEACON_MARKER}-blob`,
      new Blob(['{}'], { type: 'application/json' }),
    ),
  ];
  await sleep(200);
  await client.logException(new Error('E2E after the beacons'));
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
