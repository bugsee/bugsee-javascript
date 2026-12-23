import type { HttpRequestOptions, HttpTransport, Scheduler } from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureEdgeError } from './capture-error';
import { runInEdgeContext } from './edge-context';
import { launchEdge } from './launch';

// Round 17 (item 2): an Error whose stack was stripped, reported through captureEdgeError into the REAL launched edge client (the crash
// it builds, the bundle it uploads). The entry takes the application's call site for EVERY value, so the message-keyed marker leads and
// the application frame follows; the SDK's own frames are never the crash location.

type Frame = { trace: string; data?: { source?: string; member?: string } };

const SDK_SOURCE = /(^|\/)packages\/[^/]+\/src\/(?!.*\.test\.ts)/;
const jsonBody = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

function uploadTransport() {
  return vi.fn<HttpTransport>(async (url: string, _options: HttpRequestOptions = {}) => {
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    return { status: 200, headers: {}, body: new Uint8Array() };
  });
}

const inertScheduler: Scheduler = {
  setInterval: () => 0 as unknown as ReturnType<Scheduler['setInterval']>,
  clearInterval: () => {},
};

const clients: ReturnType<typeof launchEdge>[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('captureEdgeError — a stack-stripped Error into the real edge client (round 17)', () => {
  it('the marker leads, the application frame follows, no SDK frame is reported', async () => {
    const transport = uploadTransport();
    const client = launchEdge('tok', {
      transport,
      scheduler: inertScheduler,
      captureNetwork: false,
      captureRejectionOrigins: false,
    });
    clients.push(client);
    function frameworkErrorHook(): void {
      const error = new Error('handled upstream');
      error.stack = '';
      captureEdgeError(error, { client });
    }
    frameworkErrorHook();
    await client.flush();
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const frames: Frame[] = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)).exception
      .frames;
    expect(frames[0]?.trace).toBe('at handled upstream (<unknown>)');
    expect(frames[1]?.data?.member).toBe('frameworkErrorHook');
    expect(frames.filter((f) => SDK_SOURCE.test(f.data?.source ?? ''))).toEqual([]);
  });
});

describe('the edge wrappers file an unhandled error, never a crash (#678)', () => {
  async function crashFrom(
    trigger: (client: ReturnType<typeof launchEdge>) => Promise<void> | void,
  ) {
    const transport = uploadTransport();
    const client = launchEdge('tok', {
      transport,
      scheduler: inertScheduler,
      captureNetwork: false,
      captureRejectionOrigins: false,
    });
    clients.push(client);
    await trigger(client);
    await client.flush();
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as { handled: boolean };
  }

  it('a handler error logged and rethrown by runInEdgeContext is handled:false', async () => {
    const crash = await crashFrom(async (client) => {
      await runInEdgeContext(client, { ctx: { waitUntil: () => {} } }, () => {
        throw new Error('boom');
      }).catch(() => {});
    });
    expect(crash.handled).toBe(false);
  });

  it('a framework error hook report (captureEdgeError) is handled:false', async () => {
    const crash = await crashFrom((client) => captureEdgeError(new Error('hook'), { client }));
    expect(crash.handled).toBe(false);
  });
});
