import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from './client';
import { createMemoryCaptureStore } from './memory-capture-store';
import { createOptionsContainer } from './options';
import type { ReportMarkerStore } from './report-marker-store';
import type { NotifyResult, UploadPipeline } from './transport';

// The injected WebView script is built with `__BUGSEE_INJECTED_WEBVIEW__` defined (#923): its host takes the reports and it
// persists nothing, so `createClient`'s own notify relay, report pipeline and recovery markers are not in it. Without the define
// (every other build) they are there, which the client's other tests hold.

const env: EnvironmentEnvelope = {
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
};
const noScheduler = { setInterval: () => 'h', clearInterval: () => {} };

const make = (own?: { report: () => Promise<{ ok: boolean }> }) => {
  const sender = vi.fn(async (): Promise<NotifyResult> => ({ outcome: 'sent' }));
  const enqueue = vi.fn(async () => true);
  const put = vi.fn();
  const uploadPipeline = { enqueue, flush: async () => true } as unknown as UploadPipeline;
  const store: ReportMarkerStore = { put, list: () => [], remove: () => {} };
  const client = createClient({
    captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    scheduler: noScheduler,
    launchOptions: createOptionsContainer({}),
    notifySender: sender,
    uploadPipeline,
    appToken: 'tok',
    getEnvironment: () => env,
    reportMarkers: { store, generation: 1 },
    ...(own !== undefined ? { triggerPipeline: own } : {}),
  });
  client.launch();
  return { client, sender, enqueue, put };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createClient in the injected WebView build', () => {
  it('has no notify relay, builds no report pipeline and writes no marker, whatever it is handed', async () => {
    vi.stubGlobal('__BUGSEE_INJECTED_WEBVIEW__', true);
    const { client, sender, enqueue, put } = make();
    client.notify('hello');
    client.logException(new Error('boom'));
    await client.flush();
    expect([sender.mock.calls.length, enqueue.mock.calls.length, put.mock.calls.length]).toEqual([
      0, 0, 0,
    ]);
  });

  it('writes no marker for a report that goes to a pipeline of its own', async () => {
    vi.stubGlobal('__BUGSEE_INJECTED_WEBVIEW__', true);
    const report = vi.fn(async () => ({ ok: true }));
    const { client, put } = make({ report });
    client.logException(new Error('boom'));
    await client.flush();
    expect([report.mock.calls.length, put.mock.calls.length]).toEqual([1, 0]);
  });

  // A browser exposes an element's id as a global, so page markup alone can plant the name in a build that does not define it.
  it.each([
    ['an element of that id', {}],
    ['a string', 'true'],
  ])('keeps all three when the page has %s under the name', async (_what, planted) => {
    vi.stubGlobal('__BUGSEE_INJECTED_WEBVIEW__', planted);
    const { client, sender, enqueue, put } = make();
    client.notify('hello');
    client.logException(new Error('boom'));
    await client.flush();
    expect([sender.mock.calls.length, enqueue.mock.calls.length, put.mock.calls.length]).toEqual([
      1, 1, 1,
    ]);
  });

  it('control: the same client without the define uses all three', async () => {
    const { client, sender, enqueue, put } = make();
    client.notify('hello');
    client.logException(new Error('boom'));
    await client.flush();
    expect([sender.mock.calls.length, enqueue.mock.calls.length, put.mock.calls.length]).toEqual([
      1, 1, 1,
    ]);
  });
});
