// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`), not vitest. Round 20 (item 3): a request-context field the
// application turned into a throwing ACCESSOR (attributes, user, trace), or a contextId that is not a string, LOST the report made in
// that request: `logException` resolved `{ok:false}` and nothing was told (core spread the context raw at assembly). Pinned here over a
// REAL `Bun.serve` (the incoming-request wrap opens the context on Bun's own AsyncLocalStorage): the report is sent, without only the
// broken field, and onError is told once.
import { afterEach, expect, test } from 'bun:test';
import { createMemoryCaptureStore } from '@bugsee/core';
import { RequestContextStoreToken, resetProcessTracker } from '@bugsee/node';
import { strFromU8, unzipSync } from '@bugsee/util';
import { launch } from '../src/index';

const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  resetProcessTracker();
});

const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

/** A transport that answers session → issue → signed PUT and records each uploaded bundle. */
const recordingTransport = () => {
  const bundles: Uint8Array[] = [];
  let issue = 0;
  const transport = async (url: string, options: { body?: Uint8Array } = {}) => {
    if (url.endsWith('/v2/sessions'))
      return { status: 200, headers: {}, body: json({ access_token: 'a' }) };
    if (url.endsWith('/v2/issues')) {
      issue += 1;
      return {
        status: 200,
        headers: {},
        body: json({
          endpoint: `https://put.test/${issue}`,
          issueId: `i${issue}`,
          recordingId: `r${issue}`,
        }),
      };
    }
    if (url.startsWith('https://put.test/') && options.body !== undefined)
      bundles.push(options.body);
    return { status: 200, headers: {}, body: new Uint8Array() };
  };
  return { transport, bundles };
};

const accessor =
  (name: string) =>
  (context: object): void => {
    Object.defineProperty(context, name, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error(`${name} getter`);
      },
    });
  };
const poisons: Array<[string, (context: object) => void, string, boolean]> = [
  ['attributes', accessor('attributes'), 'Request context attributes cannot be read', true],
  ['user', accessor('user'), 'Request context user cannot be read', true],
  ['trace', accessor('trace'), 'Request context trace cannot be read', true],
  [
    'contextId (not a string)',
    (context) => Object.assign(context, { contextId: { id: 1 } }),
    'Request context contextId is not a string',
    false,
  ],
];

for (const [name, poison, text, hasId] of poisons) {
  test(`a context ${name} the app broke: logException in a Bun.serve request is still sent, told once`, async () => {
    const { transport, bundles } = recordingTransport();
    const told: string[] = [];
    const client = launch('tok', {
      carrier: {},
      transport,
      onError: (error: unknown) => told.push(String((error as Error)?.message ?? error)),
      endpoint: 'https://api.test',
      captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
      captureNetwork: false,
      detectHangs: false,
      profiling: false,
      recover: false,
    } as never);
    stops.push(() => client.stop());
    const store = client.getService(RequestContextStoreToken);
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async () => {
        const context = store.getCurrent();
        if (context === undefined) return new Response('no context', { status: 599 });
        poison(context);
        const result = await client.logException(new Error(`bun ${name}`));
        return new Response(JSON.stringify(result));
      },
    });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/x`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true });
      expect(await client.flush(5000)).toBe(true);
      expect(bundles).toHaveLength(1);
      const files = unzipSync(bundles[0] as Uint8Array) as Record<string, Uint8Array>;
      const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array));
      expect(request.summary).toBe(`bun ${name}`);
      expect(typeof request.context_id === 'string').toBe(hasId);
      expect(told.filter((t) => t.includes(text))).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });
}
