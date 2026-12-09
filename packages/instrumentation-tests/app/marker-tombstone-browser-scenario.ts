// Browser scenario (round 19, finding 5): `?fire=1` logs one incident and lets it upload; the driver makes IndexedDB's delete of the
// marker fail on that load, so the retire leaves a TOMBSTONE in the journal while the marker stays in IndexedDB. The driver then moves
// the clock 8 (round 20: and 30) days on (past the journal's 7-day TTL) and loads the page again: the tombstone must still hide the marker.
import { launch } from '@bugsee/browser';

const w = window as unknown as {
  __E2E__: { state: string; sdkErrors: string[]; error?: string; tombstones?: number };
  __E2E_COLLECTOR__?: string;
};
const bridge = { state: 'running', sdkErrors: [] as string[] } as typeof w.__E2E__;
w.__E2E__ = bridge;
const query = new URLSearchParams(location.search);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  try {
    const client = await launch('e2e-app-token', {
      endpoint: w.__E2E_COLLECTOR__ as string,
      appVersion: '1.0.0',
      appBuild: '1',
      onError: (error: unknown) => bridge.sdkErrors.push(String(error).slice(0, 300)),
    } as never);
    if (query.get('fire') !== null) {
      await client.logException(new Error(`tombstone inc-${query.get('nonce')}`));
    }
    await sleep(3_000);
    await client.flush();
    await sleep(500);
    bridge.tombstones = Object.keys(localStorage).filter(
      (key) => key.startsWith('bugsee-markers-') && key.includes(':t:'),
    ).length;
    bridge.state = 'done';
  } catch (error) {
    bridge.state = 'failed';
    bridge.error = String((error as Error)?.stack ?? error);
  }
})();
