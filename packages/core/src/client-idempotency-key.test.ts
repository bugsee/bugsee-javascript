import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { recoverReports } from './capture-recovery';
import { createInMemoryChunkStorage } from './chunk-storage';
import { createClient } from './client';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import { createFileChunkBackend } from './file-chunk-backend';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import { createReportingRequest, type ReportingRequest } from './reporting';
import type { Bundle, UploadPipeline } from './transport';

// #708: a report's id is the key the collector deduplicates its create-issue on (spec: bugsee/specs#117). The live upload and a
// later recovery of the SAME report (another page, process or launch, after a lost outcome) must send the SAME key.

const getEnvironment = (): EnvironmentEnvelope => ({
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
});

// A detection provider's submit, the path a renderer-gone report takes.
async function submitVia(
  client: ReturnType<typeof createClient>,
  request: ReportingRequest,
): Promise<void> {
  let sink: ((r: ReportingRequest) => unknown) | undefined;
  client.addDetectionProvider({
    name: 'test-provider',
    start: (_c, submit) => {
      sink = submit;
    },
    stop: () => {},
  });
  client.launch();
  sink?.(request);
  await client.flush();
}

describe('idempotency_key: one report, one key, on every attempt', () => {
  it('a recovered upload sends the SAME key as the live attempt of that report', async () => {
    const live = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const markers = new Map<string, ReportMarker>();
    const store: ReportMarkerStore = {
      put: (marker) => {
        markers.set(marker.request.id, marker);
      },
      list: () => [...markers.values()],
      remove: () => {}, // the page left before it could retire the marker: it stays pending
    };
    const client = createClient({
      uploadPipeline: { enqueue: live, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 7 },
    });
    await client.logException(new Error('boom'));
    const original = (live.mock.calls[0]?.[0] as Bundle).request.idempotency_key;
    expect(original).toEqual(expect.any(String));
    expect([...markers.keys()]).toEqual([original]); // the key IS the report id the marker is stored under

    // The page left before the live upload settled: its marker is still pending, and the next load recovers it.
    const storage = createInMemoryChunkStorage();
    const seed = createFileChunkBackend(storage, { generation: 7, cleanOtherGenerations: false });
    seed.openPart({ generation: 7, number: 0 }, 7);
    seed.closePart({ generation: 7, number: 0 }, 1, 0);
    const recovered: Bundle[] = [];
    await recoverReports({
      backend: createFileChunkBackend(storage, { generation: 999, cleanOtherGenerations: false }),
      currentGeneration: 999,
      markers: store,
      context: () => ({
        appToken: 'tok',
        environment: getEnvironment(),
        clock: { wallNow: () => 1, monotonicNow: () => 0 },
      }),
      uploadPipeline: {
        enqueue: async (bundle) => {
          recovered.push(bundle);
          return { ok: true };
        },
      },
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.request.idempotency_key).toBe(original);
  });

  it('two reports have two keys', async () => {
    const live = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue: live, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    await client.logException(new Error('a'));
    await client.logException(new Error('b'));
    const keys = live.mock.calls.map((call) => (call[0] as Bundle).request.idempotency_key);
    expect(keys[0]).toEqual(expect.any(String));
    expect(keys[1]).toEqual(expect.any(String));
    expect(keys[0]).not.toBe(keys[1]);
  });

  // #731: a provider that already knows the key (a Crashpad dump's `nc-` key) names it on the request.
  it('a request built with an idempotencyKey sends exactly that key, as wire key and bundle reportId', async () => {
    const live = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue: live, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    const key = `nc-${'a'.repeat(40)}`;
    await submitVia(
      client,
      createReportingRequest({ source: { type: 'crash' }, idempotencyKey: key }),
    );
    expect((live.mock.calls[0]?.[0] as Bundle).request.idempotency_key).toBe(key);
    expect((live.mock.calls[0]?.[0] as IdentifiedBundle).reportId).toBe(key);
  });

  it.each([
    '../x',
    '',
    'a b',
    'x'.repeat(65),
  ])('an idempotencyKey that does not fit the contract (%j) is ignored: a fresh key is generated', async (bad) => {
    const live = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue: live, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    await submitVia(
      client,
      createReportingRequest({ source: { type: 'crash' }, idempotencyKey: bad }),
    );
    const sent = (live.mock.calls[0]?.[0] as Bundle).request.idempotency_key;
    expect(sent).not.toBe(bad);
    expect(sent).toEqual(expect.any(String));
  });

  it.each([
    ['a copy', (r: ReportingRequest): unknown => ({ ...r, report: { ...r.report } })],
    ['the same object', (r: ReportingRequest): unknown => r],
    [
      'a copy failing the checks (neutralised)',
      (r: ReportingRequest): unknown => ({ ...r, report: { ...r.report, labels: 5 } }),
    ],
  ])('keeps the named key when a `before` handler returns %s (#731)', async (_name, before) => {
    const live = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue: live, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
      onError: () => {},
    });
    client.setReportHandler?.({ before: before as never });
    const key = `nc-${'b'.repeat(40)}`;
    await submitVia(
      client,
      createReportingRequest({ source: { type: 'crash' }, idempotencyKey: key }),
    );
    expect((live.mock.calls[0]?.[0] as Bundle).request.idempotency_key).toBe(key);
  });

  it('a `before` result that names a key of its own keeps it (the carried key never overwrites)', async () => {
    const live = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue: live, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    const own = `nc-${'d'.repeat(40)}`;
    client.setReportHandler?.({
      before: (r) =>
        createReportingRequest({
          source: r.source,
          idempotencyKey: own,
        }) as ReportingRequest,
    });
    await submitVia(
      client,
      createReportingRequest({ source: { type: 'crash' }, idempotencyKey: `nc-${'e'.repeat(40)}` }),
    );
    expect((live.mock.calls[0]?.[0] as Bundle).request.idempotency_key).toBe(own);
  });

  it('accepts a key of exactly 64 characters', async () => {
    const live = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue: live, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    const key = 'k'.repeat(64);
    await submitVia(
      client,
      createReportingRequest({ source: { type: 'crash' }, idempotencyKey: key }),
    );
    expect((live.mock.calls[0]?.[0] as Bundle).request.idempotency_key).toBe(key);
  });

  it('stores the marker under the named key', async () => {
    const markers = new Map<string, ReportMarker>();
    const store: ReportMarkerStore = {
      put: (marker) => {
        markers.set(marker.request.id, marker);
      },
      list: () => [...markers.values()],
      remove: () => {},
    };
    const client = createClient({
      uploadPipeline: {
        enqueue: vi.fn(async () => ({ ok: true })),
        flush: vi.fn(async () => true),
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 7 },
    });
    const key = `nc-${'c'.repeat(40)}`;
    await submitVia(
      client,
      createReportingRequest({ source: { type: 'crash' }, idempotencyKey: key }),
    );
    expect([...markers.keys()]).toEqual([key]);
  });
});
