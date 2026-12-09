import {
  BugseeStatus,
  getCarrier,
  getCarrierClient,
  type HttpResponse,
  type HttpTransport,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Bugsee, type BugseeEdgeLaunchOptions, launchEdge } from './launch';
import { relaunchEdge, rememberEdgeLaunch } from './relaunch-edge';

// The edge-entry relaunch seam lives in its own (non-index) module.
const okTransport = (): HttpTransport =>
  vi.fn(
    async (): Promise<HttpResponse> => ({
      status: 200,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
    }),
  );
const opts = (carrier: object): BugseeEdgeLaunchOptions => ({
  transport: okTransport(),
  carrier,
  detectCrashes: false,
});

const live: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.stop(0)));
});

describe('vercel-edge relaunchEdge / rememberEdgeLaunch', () => {
  const recordingLaunch = () =>
    vi.fn((token: string, options: BugseeEdgeLaunchOptions) => {
      const client = launchEdge(token, options);
      live.push(client);
      return client;
    });

  it('re-runs the REMEMBERED launch seam when none is given', async () => {
    const carrier = {};
    const custom = recordingLaunch();
    rememberEdgeLaunch(custom, carrier);
    live.push(launchEdge('tok-a', opts(carrier)));
    const second = await relaunchEdge(opts(carrier));
    live.push(second);
    expect(custom).toHaveBeenCalledTimes(1);
    expect(custom.mock.calls[0]?.[0]).toBe('tok-a');
    expect(getCarrierClient(carrier)).toBe(second);
  });

  it('an explicit launch wins, does not leak into the launch options, and becomes the remembered one', async () => {
    const carrier = {};
    const remembered = recordingLaunch();
    const explicit = recordingLaunch();
    rememberEdgeLaunch(remembered, carrier);
    live.push(launchEdge('tok-b', opts(carrier)));
    live.push(await relaunchEdge({ ...opts(carrier), launch: explicit }));
    expect(explicit).toHaveBeenCalledTimes(1);
    expect(remembered).not.toHaveBeenCalled();
    expect(explicit.mock.calls[0]?.[1]).not.toHaveProperty('launch');
    live.push(await relaunchEdge(opts(carrier))); // plain: the explicit one is now the default
    expect(explicit).toHaveBeenCalledTimes(2);
    expect(remembered).not.toHaveBeenCalled();
  });

  it('a relaunch that rejects (nothing launched) remembers nothing', async () => {
    const carrier = {};
    await expect(relaunchEdge({ ...opts(carrier), launch: recordingLaunch() })).rejects.toThrow(
      /before launch/,
    );
    expect(getCarrier(carrier).edgeLaunch).toBeUndefined();
  });

  it('falls back to launchEdge when nothing was remembered', async () => {
    const carrier = {};
    live.push(launchEdge('tok-c', opts(carrier)));
    const second = await relaunchEdge(opts(carrier));
    live.push(second);
    expect(second.getStatus()).toBe(BugseeStatus.Launched);
  });

  it('finds the seam on the carrier of the last launch when relaunch is not told one', async () => {
    const carrier = {};
    const custom = recordingLaunch();
    rememberEdgeLaunch(custom, carrier);
    live.push(launchEdge('tok-d', opts(carrier)));
    live.push(await relaunchEdge({ transport: okTransport(), detectCrashes: false }));
    expect(custom).toHaveBeenCalledTimes(1);
  });

  it('a seam remembered on one carrier is not used for another', async () => {
    const a = {};
    const b = {};
    const custom = recordingLaunch();
    rememberEdgeLaunch(custom, a);
    live.push(launchEdge('tok-e', opts(b)));
    live.push(await relaunchEdge(opts(b)));
    expect(custom).not.toHaveBeenCalled();
  });

  // Round 23 (item 3): a carrier that cannot hold the SDK's state (a revoked Proxy, also from an options class's getter, or a frozen
  // object) made the edge relaunch reject with the engine's TypeError, from reading the remembered seam off it. It is ignored now, as
  // `relaunchWith` ignores it: the remembered host's seam runs.
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  it.each([
    ['a revoked Proxy', revoked],
    ['a frozen object', () => Object.freeze({})],
  ])('with %s as the carrier and nothing launched: rejects "before launch", never the engine error', async (_n, make) => {
    const carrier = make();
    // nothing launched ANYWHERE: the earlier tests' launches left their host as the global carrier's remembered one
    const global = getCarrier() as { lastHost?: object };
    const saved = global.lastHost;
    global.lastHost = undefined;
    try {
      await expect(
        relaunchEdge({ transport: okTransport(), detectCrashes: false, carrier }),
      ).rejects.toThrow(/before launch/);
    } finally {
      global.lastHost = saved;
    }
  });

  it.each([
    ['a revoked Proxy', revoked],
    ['a frozen object', () => Object.freeze({})],
  ])('with %s as the carrier after a launch: re-runs the seam remembered on the last launch’s host, on that host', async (_n, make) => {
    const host = {};
    const custom = recordingLaunch();
    rememberEdgeLaunch(custom, host);
    live.push(launchEdge('tok-g', opts(host)));
    const onError = vi.fn();
    const second = await relaunchEdge({
      transport: okTransport(),
      detectCrashes: false,
      carrier: make(),
      onError,
    });
    live.push(second);
    expect(custom).toHaveBeenCalledTimes(1);
    expect(custom.mock.calls[0]?.[0]).toBe('tok-g');
    expect(getCarrierClient(host)).toBe(second);
    expect(getCarrier(host).edgeLaunch).toBe(custom); // remembered on the host it ran on
  });

  // Round 25 (item 2): an EXPLICIT launch run on the remembered host because the told carrier is dead must be remembered on THAT host.
  // Remembering it on the told (dead) carrier is silently dropped, so the host would keep the old seam and the next plain relaunch
  // would run the wrong launch.
  it.each([
    ['a revoked Proxy', revoked],
    ['a frozen object', () => Object.freeze({})],
  ])('with %s as the carrier and an explicit launch: the explicit launch is remembered on the host it ran on', async (_n, make) => {
    const host = {};
    const a = recordingLaunch();
    const b = recordingLaunch();
    rememberEdgeLaunch(a, host);
    live.push(launchEdge('tok-h', opts(host)));
    live.push(
      await relaunchEdge({
        transport: okTransport(),
        detectCrashes: false,
        carrier: make(),
        launch: b,
      }),
    );
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).not.toHaveBeenCalled();
    expect(getCarrier(host).edgeLaunch).toBe(b);
    live.push(await relaunchEdge(opts(host))); // the next plain relaunch runs the explicit one, not the old seam
    expect(b).toHaveBeenCalledTimes(2);
    expect(a).not.toHaveBeenCalled();
  });

  // Round 24 (item 3): the fallback, the last launch's host, was never checked. Launched on a carrier Proxy that is revoked afterwards,
  // a plain relaunch and one told that Proxy both rejected with the engine's revoked-Proxy TypeError (reading the remembered seam off
  // the dead host). They now reject with `relaunchWith`'s own answer: the token and the client lived on that host.
  const LOST =
    /^Bugsee\.relaunch\(\): the carrier host the last launch used cannot hold the SDK state any more/;
  it.each([
    ['a plain relaunch', (_dead: object) => ({})],
    ['a relaunch told the dead host', (dead: object) => ({ carrier: dead })],
  ])('%s after the last launch’s host was revoked: its own rejection, no launch runs, onError told', async (_n, extra) => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    const custom = recordingLaunch();
    rememberEdgeLaunch(custom, proxy);
    await launchEdge('tok-dead', opts(proxy)).stop(0);
    expect(getCarrier().lastHost).toBe(proxy);
    revoke();
    const explicit = vi.fn();
    const onError = vi.fn();
    try {
      await expect(
        relaunchEdge({ transport: okTransport(), detectCrashes: false, onError, ...extra(proxy) }),
      ).rejects.toThrow(LOST);
      await expect(
        relaunchEdge({
          transport: okTransport(),
          detectCrashes: false,
          launch: explicit,
          ...extra(proxy),
        }),
      ).rejects.toThrow(LOST);
      expect(custom).not.toHaveBeenCalled();
      expect(explicit).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect((onError.mock.calls[0]?.[0] as Error).message).not.toMatch(
        /using the remembered host/,
      );
    } finally {
      (getCarrier() as { lastHost?: object }).lastHost = undefined;
    }
  });

  it('a TOLD carrier’s remembered seam is used, not the one on the last launch’s host', async () => {
    const a = {};
    const b = {};
    const custom = recordingLaunch();
    rememberEdgeLaunch(custom, a);
    live.push(launchEdge('tok-a2', opts(a)));
    live.push(launchEdge('tok-b2', opts(b))); // b is now the last launch's host
    live.push(await relaunchEdge(opts(a)));
    expect(custom).toHaveBeenCalledTimes(1);
    expect(custom.mock.calls[0]?.[0]).toBe('tok-a2');
  });

  it('remembers on globalThis when no carrier is given', async () => {
    const custom = recordingLaunch();
    rememberEdgeLaunch(custom);
    try {
      live.push(launchEdge('tok-f', { transport: okTransport(), detectCrashes: false }));
      live.push(await relaunchEdge({ transport: okTransport(), detectCrashes: false }));
      expect(custom).toHaveBeenCalledTimes(1);
    } finally {
      delete (getCarrier() as { edgeLaunch?: unknown }).edgeLaunch;
      await Promise.all(live.splice(0).map((c) => c.stop(0)));
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });
});
