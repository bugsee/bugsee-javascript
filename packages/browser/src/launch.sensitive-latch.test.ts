// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { createMemoryCaptureStore, type HttpResponse, type HttpTransport } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetBrowserDeviceIdCache } from './device-id';
import type { BrowserProbe } from './environment';
import { describeTarget } from './input-source';
import { type Bugsee, type BugseeLaunchOptions, launch } from './launch';

// The show-password latch's flip watch, through the real browser composition root: it belongs to the client
// (started at launch, released at stop or when launch fails), and is shared with the input / UI-breadcrumb sources.

const probe: BrowserProbe = {
  userAgent: () =>
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const transport = () =>
  vi.fn<HttpTransport>(async (url: string): Promise<HttpResponse> => {
    if (url.endsWith('/v2/notifications')) {
      return {
        status: 200,
        headers: {},
        body: json({ ok: true, result: { notifications: {} } }),
      };
    }
    return { status: 200, headers: {}, body: json({ access_token: 'access' }) };
  });

const clients: Bugsee[] = [];
const start = async (over: Partial<BugseeLaunchOptions> = {}, http = transport()) => {
  const client = await launch('tok', {
    window,
    document,
    transport: http,
    systemProbe: probe,
    systemMetricsSampler: () => [],
    captureNetwork: false,
    captureInteractions: false,
    replay: false,
    captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    deviceIdEnv: {
      localStorage: {
        getItem: () => 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
        setItem() {},
        removeItem() {},
      },
      randomUUID: () => 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
    },
    ...over,
  });
  clients.push(client);
  return { client, http };
};

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  resetBrowserDeviceIdCache();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// The flip watch belongs to the CLIENT, not to the input / UI-breadcrumb sources: `describeTarget` also backs the
// viewtree, interaction crumbs and media health, which run with `captureInteractions:false` too.
describe('launch() and the show-password latch', () => {
  it('keeps a revealed password masked for describeTarget callers even with captureInteractions:false', async () => {
    await start();
    document.body.innerHTML = '<input type="password" id="pw">';
    const field = document.querySelector('input') as HTMLInputElement;
    field.type = 'text'; // nothing has read the field yet
    await settle();
    expect(describeTarget(field, '[data-bugsee-hidden]')).toStrictEqual({
      tag: 'input',
      masked: true,
    });
  });

  it('watches `type` on the launch document only, and disconnects when the client stops', async () => {
    const watches: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];
    class Spy {
      disconnect = vi.fn();
      takeRecords = () => [];
      observe(target: unknown, options: { attributeFilter?: string[] }) {
        if (target === document && options.attributeFilter?.join() === 'type') watches.push(this);
      }
    }
    vi.stubGlobal('MutationObserver', Spy);
    const { client } = await start();
    expect(watches).toHaveLength(1);
    expect(watches[0]?.disconnect).not.toHaveBeenCalled();
    await client.stop();
    expect(watches[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  /** A spy MutationObserver recording each `type` watch on the launch document. */
  const spyObserver = () => {
    const watches: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];
    class Spy {
      disconnect = vi.fn();
      takeRecords = () => [];
      observe(target: unknown, options: { attributeFilter?: string[] }) {
        if (target === document && options.attributeFilter?.join() === 'type') watches.push(this);
      }
    }
    vi.stubGlobal('MutationObserver', Spy);
    return watches;
  };

  it('releases the watch when launch fails after it started, so a later client is not left sharing a leaked one', async () => {
    const watches = spyObserver();
    const scheduler = {
      setInterval: () => {
        throw new Error('scheduler refused');
      },
      clearInterval: () => {},
    };
    await expect(start({ scheduler })).rejects.toThrow('scheduler refused');
    expect(watches).toHaveLength(1);
    expect(watches[0]?.disconnect).toHaveBeenCalledTimes(1);
    const { client } = await start(); // a later client gets its OWN watch ...
    expect(watches).toHaveLength(2);
    await client.stop();
    expect(watches[1]?.disconnect).toHaveBeenCalledTimes(1); // ... and its stop disconnects it
  });

  it('leaves 0 live observers after a failed launch with captureInteractions:true, and a later launch then stop leaves 0 too (#787)', async () => {
    const watches = spyObserver();
    const scheduler = {
      setInterval: () => {
        throw new Error('scheduler refused');
      },
      clearInterval: () => {},
    };
    await expect(start({ captureInteractions: true, scheduler })).rejects.toThrow(
      'scheduler refused',
    );
    // the launch-owned watch AND the share the input / UI-breadcrumb sources took are one observer: disconnected, not leaked
    expect(watches.length).toBeGreaterThan(0);
    expect(watches.filter((w) => w.disconnect.mock.calls.length === 0)).toHaveLength(0);
    const { client } = await start({ captureInteractions: true });
    expect(watches.filter((w) => w.disconnect.mock.calls.length === 0)).toHaveLength(1);
    await client.stop();
    expect(watches.filter((w) => w.disconnect.mock.calls.length === 0)).toHaveLength(0);
  });

  it('shares ONE observer with the input and breadcrumb sources, disconnected once on stop (captureInteractions:true)', async () => {
    const watches = spyObserver();
    const { client } = await start({ captureInteractions: true });
    expect(watches).toHaveLength(1);
    expect(watches[0]?.disconnect).not.toHaveBeenCalled();
    await client.stop();
    expect(watches[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it('releases the launch-owned watch on KILL_SDK too, which halts the SDK without the public stop wrapper', async () => {
    const watches = spyObserver();
    const kill = vi.fn<HttpTransport>(async (url: string): Promise<HttpResponse> => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: json({ access_token: 'access' }) };
      }
      // 99099 KillSdk, as the collector sends it: HTTP 200 and the verdict in the envelope
      return {
        status: 200,
        headers: {},
        body: json({ ok: false, error: { type: 'KillSdk', message: 'off', code: 99099 } }),
      };
    });
    const { client } = await start({}, kill);
    expect(watches).toHaveLength(1);
    expect(watches[0]?.disconnect).not.toHaveBeenCalled();
    await client.logException(new Error('trips the kill verdict'));
    expect(watches[0]?.disconnect).toHaveBeenCalledTimes(1);
  });
});
