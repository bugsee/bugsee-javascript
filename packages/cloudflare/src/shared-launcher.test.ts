import { describe, expect, it, vi } from 'vitest';
import { getLaunchedClient, launch } from './launch';
import { createLazyLauncher } from './launch-config';

// `withBugsee` and `instrumentDurableObject` each build their own lazy launcher. They must still share ONE
// client per isolate: the second launch used to report "launch() called more than once in this isolate".
const okTransport = () =>
  vi.fn(async () => ({
    status: 200,
    headers: {},
    body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
  }));
const config = (carrier: object, onError: (e: unknown) => void) => ({
  appToken: 'tok',
  carrier,
  onError,
  transport: okTransport(),
  detectCrashes: false,
});

describe('createLazyLauncher — one client per isolate across wrappers', () => {
  it('two launchers over the same isolate share one client and never report a repeat launch', async () => {
    const carrier = {};
    const onError = vi.fn();
    const worker = createLazyLauncher(config(carrier, onError));
    const durableObject = createLazyLauncher(config(carrier, onError));

    const first = worker({});
    const second = durableObject({});

    expect(second).toBe(first);
    expect(onError).not.toHaveBeenCalled();
    await first.stop(0);
  });

  it('does not share across different isolates (carriers)', async () => {
    const a = createLazyLauncher(config({}, vi.fn()))({});
    const b = createLazyLauncher(config({}, vi.fn()))({});
    expect(b).not.toBe(a);
    await Promise.all([a.stop(0), b.stop(0)]);
  });

  it('launches afresh once the shared client has been stopped', async () => {
    const carrier = {};
    const onError = vi.fn();
    const first = createLazyLauncher(config(carrier, onError))({});
    await first.stop(0);
    const second = createLazyLauncher(config(carrier, onError))({});
    expect(second).not.toBe(first);
    expect(second.isLaunched()).toBe(true);
    expect(getLaunchedClient(carrier)).toBe(second);
    expect(onError).not.toHaveBeenCalled();
    await second.stop(0);
  });

  it('reuses a client started by a direct cloudflare launch() on the same isolate', async () => {
    const carrier = {};
    const onError = vi.fn();
    const direct = launch('tok', config(carrier, onError));
    expect(createLazyLauncher(config(carrier, onError))({})).toBe(direct);
    expect(onError).not.toHaveBeenCalled();
    await direct.stop(0);
  });

  it('does not take over a client that was not launched through @bugsee/cloudflare', async () => {
    const { launchEdge } = await import('@bugsee/vercel-edge');
    const carrier = {};
    const onError = vi.fn();
    const foreign = launchEdge('tok', config(carrier, onError));
    createLazyLauncher(config(carrier, onError))({});
    // the plain edge client may not partition by tenant: the repeat-launch report must still fire
    expect(onError).toHaveBeenCalled();
    expect(getLaunchedClient(carrier)).toBeUndefined(); // not claimed as ours
    await foreign.stop(0);
  });

  it('records a client launched while the previous one is still stopping (relaunch window)', async () => {
    const carrier = {};
    const onError = vi.fn();
    const first = launch('tok', config(carrier, onError));
    const stopping = first.stop(0); // slot is empty at once; status stays Stopping until the drain ends
    const second = launch('tok', config(carrier, onError));
    expect(second).not.toBe(first);
    expect(createLazyLauncher(config(carrier, onError))({})).toBe(second);
    expect(onError).not.toHaveBeenCalled();
    await stopping;
    await second.stop(0);
  });
});
