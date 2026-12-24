import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { recoverReports } from './capture-recovery';
import { createInMemoryChunkStorage } from './chunk-storage';
import { createClient } from './client';
import { createFileChunkBackend } from './file-chunk-backend';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import type { Bundle, UploadPipeline } from './transport';

// #708: a report's id is the key the collector deduplicates its create-issue on (spec: bugsee/specs#117). The live upload and a
// later recovery of the SAME report (another page, process or launch, after a lost outcome) must send the SAME key.

const getEnvironment = (): EnvironmentEnvelope => ({
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
});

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
});
