import 'fake-indexeddb/auto';
import {
  BugseeStatus,
  getCarrierClient,
  getProcessStatus,
  type HttpResponse,
  type HttpTransport,
  LAUNCH_DURING_RELAUNCH_MESSAGE,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Bugsee, type BugseeWorkerLaunchOptions, launch } from './launch';
import { relaunch } from './relaunch';

// `relaunch` is built on core's `relaunchWith` over THIS package's launch, so a worker that
// imports `@bugsee/webworker` directly can restart without reaching into another entry.
const okTransport = (): HttpTransport =>
  vi.fn(
    async (): Promise<HttpResponse> => ({
      status: 200,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ access_token: 'a' })),
    }),
  );
const opts = (carrier: object): BugseeWorkerLaunchOptions => ({
  transport: okTransport(),
  carrier,
  detectCrashes: false,
});

const live: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.stop(0)));
});

describe('webworker relaunch', () => {
  it('rejects while nothing has been launched (there is no token to reuse)', async () => {
    await expect(relaunch(opts({}))).rejects.toThrow(/before launch/);
  });

  it('stops the running client and starts a new one through the webworker launch', async () => {
    const carrier = {};
    const first = launch('tok', opts(carrier));
    live.push(first);
    const second = await relaunch(opts(carrier));
    live.push(second);
    expect(second).not.toBe(first);
    expect(first.getStatus()).toBe(BugseeStatus.Stopped);
    expect(second.getStatus()).toBe(BugseeStatus.Launched);
    expect(getCarrierClient(carrier)).toBe(second);
    expect(getProcessStatus(carrier)).toBe(BugseeStatus.Launched);
  });

  // #326: a plain launch during the relaunch's stop drain built the client itself and the relaunch resolved to it with its options dropped.
  it('a plain launch during the relaunch stop drain is the ignored repeat: the relaunch builds its client (#326)', async () => {
    const carrier = {};
    const first = launch('tok', opts(carrier));
    live.push(first);
    const relaunchError = vi.fn();
    const plainError = vi.fn();
    const relaunching = relaunch({ ...opts(carrier), onError: relaunchError });
    const plain = launch('tok', { ...opts(carrier), onError: plainError });
    expect(plain).toBe(first); // the client being replaced, handed back as the ignored repeat
    expect(plainError).toHaveBeenCalledTimes(1);
    expect((plainError.mock.calls[0]?.[0] as Error).message).toBe(LAUNCH_DURING_RELAUNCH_MESSAGE);
    const second = await relaunching;
    live.push(second);
    expect(second).not.toBe(first);
    expect(getCarrierClient(carrier)).toBe(second);
    expect(relaunchError).not.toHaveBeenCalled();
    expect(launch('tok', opts(carrier))).toBe(second); // an ordinary repeat again once the relaunch is over
  });
});
