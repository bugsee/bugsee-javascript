import { getCarrier, getCarrierClient, setCarrierLastLaunch } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Round 24 (follow-up of item 3): Astro's `relaunch` picked its host itself, unchecked (`options.carrier ?? getCarrier().lastHost ??
// globalThis`), and read the pending launch off it BEFORE core's `relaunchWith` ran. Launched on a carrier Proxy revoked afterwards, a
// plain relaunch, or one told that Proxy, rejected with the engine's revoked-Proxy TypeError; told a dead carrier while another host was
// remembered, it rejected too, where core relaunches on the remembered host. The REAL core relaunch runs here (the umbrella's
// `relaunch` is `relaunchWith(launch, options, options.carrier)`); only the umbrella's launch is stubbed, recording as core does.
type Opts = Record<string, unknown> & { carrier?: object };
type StubClient = { logException: ReturnType<typeof vi.fn>; stop: () => Promise<boolean> };
const clients: StubClient[] = [];

vi.mock('@bugsee/bugsee', async () => {
  const core = await vi.importActual<typeof import('@bugsee/core')>('@bugsee/core');
  const launch = async (appToken: string, options: Opts = {}): Promise<StubClient> => {
    const host = options.carrier ?? globalThis;
    const existing = core.getCarrierClient<StubClient>(host);
    if (existing !== undefined) return existing;
    const client: StubClient = {
      logException: vi.fn(() => Promise.resolve(undefined)),
      stop: async () => {
        core.setCarrierClient(undefined, host);
        return true;
      },
    };
    clients.push(client);
    core.setCarrierClient(client, host);
    core.setCarrierLastLaunch(appToken, options, host);
    return client;
  };
  const relaunch = (options: Opts = {}) =>
    core.relaunchWith(launch, options, options.carrier, { stopTimeoutMs: 50 });
  return { launch, relaunch };
});

const LOST =
  /^Bugsee\.relaunch\(\): the carrier host the last launch used cannot hold the SDK state any more/;
const hydrationError = (error: unknown): Event =>
  new CustomEvent('astro:hydration-error', { detail: { error }, bubbles: true });

let registerClient: typeof import('./client').registerClient;
let relaunch: typeof import('./client').relaunch;

describe('astro relaunch on a carrier that died (round 24)', () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ registerClient, relaunch } = await import('./client'));
  });
  afterEach(() => {
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    clients.length = 0;
  });

  it.each([
    ['a plain relaunch()', (_dead: object): Opts => ({})],
    ['a relaunch told the dead carrier', (dead: object): Opts => ({ carrier: dead })],
  ])('%s after the launch’s carrier was revoked: core’s own rejection, never the engine error; onError told', async (_n, given) => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    await registerClient('tok', { carrier: proxy, document: new EventTarget() } as never);
    expect(getCarrier().lastHost).toBe(proxy);
    revoke();
    const onError = vi.fn();
    await expect(relaunch({ ...given(proxy), onError } as never)).rejects.toThrow(LOST);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).not.toMatch(/using the remembered host/);
  });

  it('told a dead carrier while a live host is remembered: relaunches there, and its hydration errors reach the new client', async () => {
    const live = {};
    const page = new EventTarget();
    await registerClient('tok', { carrier: live, document: page } as never);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const onError = vi.fn();
    const next = (await relaunch({ carrier: proxy, onError } as never)) as unknown as StubClient;
    expect(clients).toHaveLength(2);
    expect(next).toBe(clients[1]);
    expect(getCarrierClient(live)).toBe(next);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/; using the remembered host$/);
    // the listener looks on the host the relaunch really used, not on the dead one
    const island = new Error('island');
    page.dispatchEvent(hydrationError(island));
    expect(next.logException.mock.calls.some(([thrown]) => thrown === island)).toBe(true);
    // and the next plain relaunch finds that host again
    const third = (await relaunch()) as unknown as StubClient;
    expect(getCarrierClient(live)).toBe(third);
  });

  it('a told host that is usable is the one used (the window and core agree)', async () => {
    const a = {};
    const b = {};
    await registerClient('tok-a', { carrier: a, document: new EventTarget() } as never);
    await registerClient('tok-b', { carrier: b, document: new EventTarget() } as never);
    setCarrierLastLaunch('tok-a2', { carrier: a }, a);
    const next = await relaunch({ carrier: a } as never);
    expect(getCarrierClient(a)).toBe(next);
    expect(getCarrierClient(b)).toBe(clients[1]);
  });
});
