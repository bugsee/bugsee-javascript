import { type HttpRequestOptions, type HttpTransport, isBundleBody } from '@bugsee/core';
import { afterEach, describe, expect, it } from 'vitest';
import { type Bugsee, launch, type NodeRuntime } from './index';

// Review round 22 (item 4): `readCallerOptions` bound EVERY function it found through a prototype, so a transport the options INHERIT
// (`Object.create(defaults)`, an options class with a `transport` field on a base) came out as a bound copy: its own
// `acceptsBundleBody` flag was dropped, and every streamed upload fell back to materialized bytes. A function with keys of its own is
// handed on as it is now: through the REAL node launch, the inherited transport still receives the BundleBody.

const jsonBody = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));
function fakeProcess(): NodeRuntime {
  const proc: NodeRuntime = { on: () => proc, off: () => proc, exit: () => {} };
  return proc;
}

/** A transport that can stream (`acceptsBundleBody`), recording the body each PUT received. */
function streamingTransport(): { transport: HttpTransport; puts: unknown[] } {
  const puts: unknown[] = [];
  const transport = Object.assign(
    async (url: string, options: HttpRequestOptions = {}) => {
      if (options.method === 'PUT') puts.push(options.body);
      const body = url.endsWith('/v2/sessions')
        ? jsonBody({ access_token: 'tok' })
        : url.endsWith('/v2/issues')
          ? jsonBody({ endpoint: 'https://put.test/1', issueId: 'i1', recordingId: 'r1' })
          : new Uint8Array();
      return { status: 200, headers: {}, body };
    },
    { acceptsBundleBody: true as const },
  );
  return { transport, puts };
}

const live: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.stop()));
});

async function uploadedBodies(
  makeOptions: (transport: HttpTransport) => object,
): Promise<unknown[]> {
  const { transport, puts } = streamingTransport();
  const client = launch('tok', makeOptions(transport) as never);
  live.push(client);
  client.logException(new Error('streamed'));
  await client.flush(5000);
  return puts;
}

const base = {
  carrier: {},
  process: fakeProcess(),
  captureNetwork: false,
  detectHangs: false,
  profiling: false,
  recover: false,
};

describe('an INHERITED streaming transport through the real node launch (round 22)', () => {
  it('receives the BundleBody, as an own one does', async () => {
    const own = await uploadedBodies((transport) => ({ ...base, carrier: {}, transport }));
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((body) => isBundleBody(body as never))).toBe(true); // the canary: an own one streams
    const inherited = await uploadedBodies(
      (transport) =>
        Object.assign(Object.create({ transport }) as object, { ...base, carrier: {} }) as object,
    );
    expect(inherited.length).toBeGreaterThan(0);
    expect(inherited.every((body) => isBundleBody(body as never))).toBe(true);
  });
});
