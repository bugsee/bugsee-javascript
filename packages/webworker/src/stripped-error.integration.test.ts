import { createClient } from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { withBugseeEvent } from './event';
import type { Bugsee } from './launch';

// Round 17 (item 2): an Error whose stack was stripped, thrown by a Service Worker handler wrapped by withBugseeEvent, into a REAL
// client (the crash it builds, the bundle it uploads). The wrapper takes the call site above itself, so the message-keyed marker leads
// and the dispatching frame follows; the wrapper's own frames are never the crash location.

type Frame = { trace: string; data?: { source?: string; member?: string } };

const SDK_SOURCE = /(^|\/)packages\/[^/]+\/src\/(?!.*\.test\.ts)/;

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
  return { client, sent };
}

describe('withBugseeEvent — a stack-stripped Error into a real client (round 17)', () => {
  it('the marker leads, the dispatching frame follows, no SDK frame is reported', async () => {
    const { client, sent } = realClient();
    const waits: Promise<unknown>[] = [];
    const wrapped = withBugseeEvent(client as unknown as Bugsee, () => {
      const error = new Error('fetch handler failed');
      error.stack = '';
      throw error;
    });
    function dispatchFetchEvent(): void {
      wrapped({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    }
    expect(dispatchFetchEvent).toThrow('fetch handler failed');
    await Promise.all(waits);
    expect(sent).toHaveLength(1);
    const files = unzipSync(sent[0] as Uint8Array);
    const frames: Frame[] = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)).exception
      .frames;
    expect(frames[0]?.trace).toBe('at fetch handler failed (<unknown>)');
    expect(frames[1]?.data?.member).toBe('dispatchFetchEvent');
    expect(frames.filter((f) => SDK_SOURCE.test(f.data?.source ?? ''))).toEqual([]);
  });
});
