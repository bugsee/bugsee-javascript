// Browser scenario (round 19, finding 1): an incident whose report marker is COMMITTED to IndexedDB (its journal entry cleared) and
// whose bundle is STAGED in the durable queue, left by a page that goes while the upload is still in flight. The next load finds the
// marker database silent (the driver's init script hangs or delays its open); the load after it is healthy. The incident must reach the
// collector exactly once over the three loads.
//
// Load 0 uploads to `__E2E_BLACKHOLE__` (a server that never answers), so its upload never settles; it waits until the marker has left
// the journal (committed) and then reloads. Loads 1 and 2 upload to the collector; the last one sets the bridge `done`.
import { launch } from '@bugsee/browser';

const w = window as unknown as {
  __E2E__: { state: string; sdkErrors: string[]; error?: string; load?: number; nonce?: string };
  __E2E_COLLECTOR__?: string;
  __E2E_BLACKHOLE__?: string;
};
const bridge = { state: 'running', sdkErrors: [] as string[] } as typeof w.__E2E__;
w.__E2E__ = bridge;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nonce = new URLSearchParams(location.search).get('nonce') ?? 'x';
const journaledPuts = (): number =>
  Object.keys(localStorage).filter(
    (key) => key.startsWith('bugsee-markers-') && key.includes(':p:'),
  ).length;

(async () => {
  try {
    const load = Number(sessionStorage.getItem('loads') ?? '0');
    sessionStorage.setItem('loads', String(load + 1));
    bridge.load = load;
    bridge.nonce = nonce;
    const client = await launch('e2e-app-token', {
      endpoint: (load === 0 ? w.__E2E_BLACKHOLE__ : w.__E2E_COLLECTOR__) as string,
      appVersion: '1.0.0',
      appBuild: '1',
      onError: (error: unknown) => bridge.sdkErrors.push(String(error).slice(0, 300)),
    } as never);
    if (load === 0) {
      void client.logException(new Error(`silent-markers inc-${nonce}`));
      // The marker is journaled at once and cleared when IndexedDB commits it; the bundle is staged before its upload starts.
      const deadline = Date.now() + 10_000;
      await sleep(200);
      while (journaledPuts() > 0 && Date.now() < deadline) await sleep(50);
      await sleep(500);
      location.reload();
      return;
    }
    // Recovery runs after launch: the silent marker database's deadline (2 s), a late answer (5 s) and its recovery.
    await sleep(load === 1 ? 9_000 : 4_000);
    await client.flush();
    await sleep(1_000);
    if (load === 1) {
      location.reload();
      return;
    }
    bridge.state = 'done';
  } catch (error) {
    bridge.state = 'failed';
    bridge.error = String((error as Error)?.stack ?? error);
  }
})();
