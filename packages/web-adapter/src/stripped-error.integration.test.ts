import type { Bugsee } from '@bugsee/browser';
import { createClient, setCarrierClient, setCarrierPendingLaunch } from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportError } from './adapter';

// Round 17 (item 2): an Error whose stack was stripped, reported through `reportError` into a REAL client (the crash it builds, the
// bundle it uploads). The adapter takes the application's call site for EVERY value, so the message-keyed marker leads and the
// application frame follows; the SDK's own frames are never the crash location. The second case holds the report across a launch in
// flight: by the time it is delivered the application's frames are gone, so only the call site taken eagerly can locate it.

type Frame = { trace: string; data?: { source?: string; member?: string } };

const carrier = (): object => globalThis as unknown as object;

function realClient() {
  const sent: Uint8Array[] = [];
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: { body: Uint8Array }) => {
        sent.push(bundle.body);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () =>
      ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
  });
  client.launch();
  const frames = (): Frame[] => {
    expect(sent).toHaveLength(1);
    const files = unzipSync(sent[0] as Uint8Array);
    return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)).exception.frames;
  };
  /** Until the bundle is sent (round 18: a condition, never a fixed number of hops a slower build would outrun). */
  const delivered = (): Promise<void> => vi.waitFor(() => expect(sent).toHaveLength(1));
  return { client, frames, delivered };
}

function stripped(message: string): Error {
  const error = new Error(message);
  error.stack = '';
  return error;
}

const SDK_SOURCE = /(^|\/)packages\/[^/]+\/src\/(?!.*\.test\.ts)/;

afterEach(() => {
  setCarrierPendingLaunch(undefined, carrier());
  setCarrierClient(undefined, carrier());
});

describe('a stack-stripped Error through reportError, into a real client (round 17)', () => {
  it('the marker leads, the application frame follows, no SDK frame is reported', async () => {
    const { client, frames, delivered } = realClient();
    function applicationCode(): void {
      reportError(stripped('render failed'), { getClient: () => client as unknown as Bugsee });
    }
    applicationCode();
    await delivered();
    const got = frames();
    expect(got[0]?.trace).toBe('at render failed (<unknown>)');
    expect(got[1]?.data?.member).toBe('applicationCode');
    expect(got.filter((f) => SDK_SOURCE.test(f.data?.source ?? ''))).toEqual([]);
  });

  it('a report HELD across a launch in flight is still located by the application frame', async () => {
    const { client, frames, delivered } = realClient();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = () => {
        setCarrierClient(client, carrier());
        resolve();
      };
    });
    setCarrierPendingLaunch(pending, carrier());
    function appStartup(): void {
      reportError(stripped('first render failed'));
    }
    appStartup();
    finish();
    await delivered();
    const got = frames();
    expect(got[0]?.trace).toBe('at first render failed (<unknown>)');
    expect(got[1]?.data?.member).toBe('appStartup');
    expect(got.filter((f) => SDK_SOURCE.test(f.data?.source ?? ''))).toEqual([]);
  });
});
