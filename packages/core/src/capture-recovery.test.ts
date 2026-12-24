import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { encodeRequestForMarker, normalizeReportAttachments } from './attachments';
import { createMarkerAwareBundleReplay, recoverReports } from './capture-recovery';
import type { ChunkBackend, PartRef } from './chunk-backend';
import { createInMemoryChunkStorage } from './chunk-storage';
import type { StoredEntry } from './contracts';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import { createFileChunkBackend } from './file-chunk-backend';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import { createReportingRequest } from './reporting';
import type { Bundle, UploadPipeline, UploadResult } from './transport';

const env: EnvironmentEnvelope = {
  platform: { type: 'node', version: '20' },
  runtime: { type: 'node', version: '' },
  sdk: { version: '1.0.0', type: 'javascript' },
};
const clock = { wallNow: () => 1_700_000_000_000, monotonicNow: () => 0 };
const baseContext = () => ({ appToken: 'tok', environment: env, clock, fileName: () => 'b.zip' });

const ref = (generation: number, number: number): PartRef => ({ generation, number });
// A capture log record as the store holds it: serialized = JSON.stringify({timestamp, data}).
const logRecord = (timestamp: number, data: unknown): StoredEntry => ({
  type: 'log',
  timestamp,
  serialized: JSON.stringify({ timestamp, data }),
});

const marker = (id: string, generation: number): ReportMarker => ({
  generation,
  request: createReportingRequest({ source: { type: 'crash' }, id }),
  attributes: { plan: 'pro' },
  userIdentifier: 'u@e.com',
});

// A marker whose store KEY (`request.id`) deliberately differs from the co-located `request.report.id`.
// `createReportingRequest` always makes the two equal, which is exactly why a test built on it cannot see
// the difference — this one can.
const skewedMarker = (id: string, reportId: string, generation: number): ReportMarker => {
  const request = createReportingRequest({ source: { type: 'crash' }, id });
  return {
    generation,
    request: { ...request, report: { ...request.report, id: reportId } },
    attributes: {},
    userIdentifier: null,
  };
};

// Seed a prior generation's chunk (one closed part) into the shared storage.
function seedGen(
  storage: ReturnType<typeof createInMemoryChunkStorage>,
  gen: number,
  records: StoredEntry[],
): void {
  const b = createFileChunkBackend(storage, { generation: gen, cleanOtherGenerations: false });
  b.openPart(ref(gen, 0), gen);
  for (const r of records) {
    b.appendEntry(ref(gen, 0), r);
  }
  b.closePart(ref(gen, 0), gen + 1000, 0);
}

const readBackend = (storage: ReturnType<typeof createInMemoryChunkStorage>): ChunkBackend =>
  createFileChunkBackend(storage, { generation: 999, cleanOtherGenerations: false });

function fakeMarkers(initial: ReportMarker[]): ReportMarkerStore {
  const map = new Map(initial.map((m) => [m.request.id, m]));
  return {
    put: (m) => {
      map.set(m.request.id, m);
    },
    list: () => [...map.values()],
    remove: (id) => {
      map.delete(id);
    },
  };
}

function fakePipeline(result: UploadResult = { ok: true }) {
  const bundles: Bundle[] = [];
  const enqueue = vi.fn((bundle: Bundle): Promise<UploadResult> => {
    bundles.push(bundle);
    return Promise.resolve(result);
  });
  return { bundles, enqueue };
}

const logsOf = (bundle: Bundle): unknown =>
  JSON.parse(strFromU8(unzipSync(bundle.body as Uint8Array)['logs.json'] as Uint8Array));

describe('recoverReports', () => {
  it('rebuilds + enqueues one bundle per marker from its generation’s chunks, then removes it', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'hello' })]);
    const markers = fakeMarkers([marker('inc1', 100)]);
    const pipe = fakePipeline();
    const backend = readBackend(storage);

    await recoverReports({
      backend,
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: pipe,
    });

    expect(pipe.enqueue).toHaveBeenCalledTimes(1);
    const bundle = pipe.bundles[0] as Bundle;
    expect(bundle.request.type).toBe('crash');
    expect(logsOf(bundle)).toEqual([{ m: 'hello' }]); // the prior gen's capture made it in
    expect(markers.list()).toEqual([]); // delivered marker removed
    expect(await backend.listGenerations()).not.toContain(100); // recovered gen removed
  });

  // #708: the recovered report is the SAME report as the one a page that left mid-upload may have delivered, so it must carry the
  // marker's key (the report id) as its idempotency key: the collector then answers the original issue instead of creating a second.
  it('stamps the marker key onto the recovered request as its idempotency key', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'hello' })]);
    const pipe = fakePipeline();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers: fakeMarkers([marker('lq3k9x-ab12cd34', 100)]),
      context: baseContext,
      uploadPipeline: pipe,
    });
    const bundle = pipe.bundles[0] as IdentifiedBundle;
    expect(bundle.request.idempotency_key).toBe('lq3k9x-ab12cd34');
    expect(bundle.reportId).toBe('lq3k9x-ab12cd34');
    const inZip = JSON.parse(
      strFromU8(unzipSync(bundle.body as Uint8Array)['request.json'] as Uint8Array),
    );
    expect(inZip.idempotency_key).toBe('lq3k9x-ab12cd34');
  });

  it('rebuilds a binary user attachment from its base64 marker form', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const request = createReportingRequest({
      source: { type: 'crash' },
      id: 'inc1',
      userAttachments: [{ name: 'bin', data: new Uint8Array([9, 0, 255]) }],
    });
    normalizeReportAttachments(request.report, vi.fn());
    const stored: ReportMarker = JSON.parse(
      JSON.stringify({
        generation: 100,
        request: encodeRequestForMarker(request),
        attributes: {},
        userIdentifier: null,
      }),
    );
    const pipe = fakePipeline();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers: fakeMarkers([stored]),
      context: baseContext,
      uploadPipeline: pipe,
    });
    const files = unzipSync((pipe.bundles[0] as Bundle).body as Uint8Array) as Record<
      string,
      Uint8Array
    >;
    const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
    const entry = manifest.files.find((f: { type: string }) => f.type === 'attachment');
    expect(Array.from(files[entry.filename] as Uint8Array)).toEqual([9, 0, 255]);
  });

  it('routes recovery-assembly problems to onError when the context has no sink', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'inc1' });
    request.report.userAttachments = [{ name: '', data: 'x' }];
    const onError = vi.fn();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers: fakeMarkers([{ generation: 100, request, attributes: {}, userIdentifier: null }]),
      context: baseContext,
      uploadPipeline: fakePipeline(),
      onError,
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('applies the marker’s incident-time attributes (not next-launch state)', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const m = {
      ...marker('inc1', 100),
      attributes: { plan: 'enterprise', n: 7 },
      userIdentifier: 'who@x.com',
    };
    const pipe = fakePipeline();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers: fakeMarkers([m]),
      context: baseContext,
      uploadPipeline: pipe,
    });
    const manifest = JSON.parse(
      strFromU8(
        unzipSync((pipe.bundles[0] as Bundle).body as Uint8Array)['manifest.json'] as Uint8Array,
      ),
    );
    expect(manifest.attrs).toEqual({ plan: 'enterprise', n: 7 }); // from the marker
    expect((pipe.bundles[0] as Bundle).request.email).toBe('who@x.com'); // userIdentifier → email
  });

  // A marker is JSON read back from disk or IndexedDB: its fields OUTSIDE the request are anything a torn or foreign write left. They
  // reach the wire as request.json `email` and manifest `attrs`, which the upload contract types a string and an object.
  describe('corrupt marker fields outside the request', () => {
    const recoverWith = async (attributes: unknown, userIdentifier: unknown) => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const m = { ...marker('inc1', 100), attributes, userIdentifier } as unknown as ReportMarker;
      const pipe = fakePipeline();
      const onError = vi.fn();
      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers: fakeMarkers([m]),
        context: baseContext,
        uploadPipeline: pipe,
        onError,
      });
      const bundle = pipe.bundles[0] as Bundle;
      const files = unzipSync(bundle.body as Uint8Array);
      return {
        bundles: pipe.bundles.length,
        attrs: JSON.parse(strFromU8(files['manifest.json'] as Uint8Array)).attrs,
        request: JSON.parse(strFromU8(files['request.json'] as Uint8Array)),
        told: onError.mock.calls.map(([e]) => String(e)),
      };
    };

    it.each([
      ['null', null],
      ['a string', 'x'],
      ['an array', [1]],
      ['a number', 4],
    ])('attributes that are %s: sent as {}, told once', async (_, attributes) => {
      const { bundles, attrs, told } = await recoverWith(attributes, 'u@e.com');
      expect(bundles).toBe(1);
      expect(attrs).toEqual({});
      expect(told).toEqual([
        'Error: Bugsee: report marker inc1: its attributes are not an object: sent as {}',
      ]);
    });

    it.each([
      ['a number', 42],
      ['an object', { e: 1 }],
      ['a boolean', true],
    ])('a user identifier that is %s: no email, told once', async (_, userIdentifier) => {
      const { bundles, request, told } = await recoverWith({ plan: 'pro' }, userIdentifier);
      expect(bundles).toBe(1);
      expect('email' in request).toBe(false);
      expect(told).toEqual([
        'Error: Bugsee: report marker inc1: its user identifier is not a string: not sent',
      ]);
    });

    it('both at once: one diagnostic naming both', async () => {
      const { told, attrs, request } = await recoverWith('x', 42);
      expect(attrs).toEqual({});
      expect('email' in request).toBe(false);
      expect(told).toEqual([
        'Error: Bugsee: report marker inc1: its attributes are not an object: sent as {}; its user identifier is not a string: not sent',
      ]);
    });

    it('absent attributes (an older marker) and a null or absent user identifier are not problems', async () => {
      for (const [attributes, userIdentifier] of [
        [undefined, null],
        [undefined, undefined],
      ]) {
        const { attrs, request, told } = await recoverWith(attributes, userIdentifier);
        expect(attrs).toEqual({});
        expect('email' in request).toBe(false);
        expect(told).toEqual([]);
      }
    });
  });

  it('a torn record in the generation still yields the bundle and removes the marker; the options sink hears of it, not the context sink', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [
      logRecord(1, { m: 'good' }),
      { type: 'log', timestamp: 2, serialized: 'NOT-JSON' } as StoredEntry,
    ]);
    const pipe = fakePipeline();
    const markers = fakeMarkers([marker('inc1', 100)]);
    const onError = vi.fn();
    const contextOnError = vi.fn();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers,
      context: () => ({ ...baseContext(), onError: contextOnError }),
      uploadPipeline: pipe,
      onError,
    });
    expect(logsOf(pipe.bundles[0] as Bundle)).toEqual([{ m: 'good' }]);
    expect(markers.list()).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(contextOnError).not.toHaveBeenCalled();
  });

  it('a snapshot that cannot be taken keeps the marker and its generation for the next launch, and reports it', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const backend = readBackend(storage);
    vi.spyOn(backend, 'snapshot').mockImplementation(() => {
      throw new Error('cannot snapshot');
    });
    const pipe = fakePipeline();
    const markers = fakeMarkers([marker('inc1', 100)]);
    const onError = vi.fn();
    await recoverReports({
      backend,
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: pipe,
      onError,
    });
    expect(pipe.enqueue).not.toHaveBeenCalled();
    expect(markers.list()).toHaveLength(1);
    expect(await backend.listGenerations()).toContain(100);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'cannot snapshot' }));
  });

  it('releases every snapshot it took, including when the pipeline throws (marker kept)', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const backend = readBackend(storage);
    const releases: number[] = [];
    const real = backend.snapshot.bind(backend);
    vi.spyOn(backend, 'snapshot').mockImplementation((parts) => {
      const snap = real(parts);
      const release = snap.release.bind(snap);
      snap.release = () => {
        releases.push(1);
        release();
      };
      return snap;
    });
    const markers = fakeMarkers([marker('a', 100), marker('b', 100)]);
    await recoverReports({
      backend,
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: { enqueue: () => Promise.reject(new Error('pipeline down')) },
      onError: () => {},
    });
    expect(releases).toHaveLength(2);
    expect(markers.list()).toHaveLength(2);
  });

  it('streams a generation through one snapshot per marker (N bundles, N snapshots)', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const backend = readBackend(storage);
    const snapSpy = vi.spyOn(backend, 'snapshot');
    const pipe = fakePipeline();

    await recoverReports({
      backend,
      currentGeneration: 999,
      markers: fakeMarkers([marker('a', 100), marker('b', 100)]),
      context: baseContext,
      uploadPipeline: pipe,
    });

    expect(pipe.enqueue).toHaveBeenCalledTimes(2); // one bundle per marker
    expect(snapSpy).toHaveBeenCalledTimes(2); // each streams the gen's chunks itself; nothing is held between incidents
  });

  it('never recovers the CURRENT generation', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 999, [logRecord(1, { m: 'live' })]); // the current gen has data + a marker
    const markers = fakeMarkers([marker('x', 999)]);
    const pipe = fakePipeline();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: pipe,
    });
    expect(pipe.enqueue).not.toHaveBeenCalled();
    expect(markers.list()).toHaveLength(1); // current-gen marker untouched
    expect(await readBackend(storage).listGenerations()).toContain(999); // and its data kept
  });

  it('never sweeps the current generation, even with no marker (the live store owns it)', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 999, [logRecord(1, { m: 'live' })]); // current gen has data, NO marker
    const backend = readBackend(storage);
    await recoverReports({
      backend,
      currentGeneration: 999,
      markers: fakeMarkers([]),
      context: baseContext,
      uploadPipeline: fakePipeline(),
    });
    expect(await backend.listGenerations()).toContain(999); // the live generation survives the sweep
  });

  it('assembles a metadata-only bundle for a marker whose generation has no chunks', async () => {
    const storage = createInMemoryChunkStorage();
    const markers = fakeMarkers([marker('e', 200)]); // generation 200 was never seeded
    const pipe = fakePipeline();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: pipe,
    });
    expect(pipe.enqueue).toHaveBeenCalledTimes(1);
    expect((pipe.bundles[0] as Bundle).request.type).toBe('crash');
    expect(markers.list()).toEqual([]); // a detected crash with no capture is still delivered
  });

  it('keeps the marker AND the chunks when delivery fails (retry next launch)', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const markers = fakeMarkers([marker('a', 100)]);
    const backend = readBackend(storage);
    await recoverReports({
      backend,
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: fakePipeline({ ok: false }),
    });
    expect(markers.list()).toHaveLength(1); // not removed
    expect(await backend.listGenerations()).toContain(100); // chunks kept for retry
  });

  it('sweeps no-incident prior generations (preserved but never recovered)', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'incident' })]); // has a marker
    seedGen(storage, 50, [logRecord(1, { m: 'no-incident' })]); // NO marker
    const markers = fakeMarkers([marker('a', 100)]);
    const pipe = fakePipeline();
    const backend = readBackend(storage);

    await recoverReports({
      backend,
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: pipe,
    });

    expect(pipe.enqueue).toHaveBeenCalledTimes(1); // only the incident gen
    const gens = await backend.listGenerations();
    expect(gens).not.toContain(100); // recovered + removed
    expect(gens).not.toContain(50); // no-incident → swept
  });

  it('does NOT sweep a generation listed in keepGenerations (a still-pending native crash retry)', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 77, [logRecord(1, { m: 'native-capture' })]); // NO report marker
    seedGen(storage, 50, [logRecord(1, { m: 'no-incident' })]); // NO marker, not kept
    const backend = readBackend(storage);

    await recoverReports({
      backend,
      currentGeneration: 999,
      markers: fakeMarkers([]),
      context: baseContext,
      uploadPipeline: fakePipeline(),
      keepGenerations: new Set([77]),
    });

    const gens = await backend.listGenerations();
    expect(gens).toContain(77); // protected for the native retry
    expect(gens).not.toContain(50); // still swept (not kept)
  });

  it('isolates a per-generation failure: onError fires and other generations still recover', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 200, [logRecord(1, { m: 'ok' })]);
    const backend = readBackend(storage);
    const boom = new Error('listParts boom');
    const wrapped: ChunkBackend = {
      ...backend,
      listParts: (gen: number) => (gen === 100 ? Promise.reject(boom) : backend.listParts(gen)),
    };
    const onError = vi.fn();
    const pipe = fakePipeline();

    await recoverReports({
      backend: wrapped,
      currentGeneration: 999,
      markers: fakeMarkers([marker('bad', 100), marker('good', 200)]),
      context: baseContext,
      uploadPipeline: pipe,
      onError,
    });

    expect(onError).toHaveBeenCalledWith(boom);
    expect(pipe.enqueue).toHaveBeenCalledTimes(1); // generation 200 still recovered
    expect((pipe.bundles[0] as Bundle).request).toBeDefined();
  });

  it('swallows a failure with the default (no-op) onError: it does not throw, others recover', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 200, [logRecord(1, { m: 'ok' })]);
    const backend = readBackend(storage);
    const wrapped: ChunkBackend = {
      ...backend,
      listParts: (gen: number) =>
        gen === 100 ? Promise.reject(new Error('boom')) : backend.listParts(gen),
    };
    const pipe = fakePipeline();

    // No onError → the default no-op sink. The failing generation is swallowed (no throw).
    await expect(
      recoverReports({
        backend: wrapped,
        currentGeneration: 999,
        markers: fakeMarkers([marker('bad', 100), marker('good', 200)]),
        context: baseContext,
        uploadPipeline: pipe,
      }),
    ).resolves.toBeUndefined();
    expect(pipe.enqueue).toHaveBeenCalledTimes(1); // generation 200 still recovered
  });

  it('routes a per-marker assembly/enqueue THROW to onError and keeps that generation', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const backend = readBackend(storage);
    const boom = new Error('enqueue boom');
    const onError = vi.fn();
    await recoverReports({
      backend,
      currentGeneration: 999,
      markers: fakeMarkers([marker('a', 100)]),
      context: baseContext,
      uploadPipeline: { enqueue: () => Promise.reject(boom) },
      onError,
    });
    expect(onError).toHaveBeenCalledWith(boom);
    expect(await backend.listGenerations()).toContain(100); // not delivered → generation kept
  });

  // A marker whose request can never be assembled (written from a forwarded renderer report before main checked it: `signatures: null`,
  // `report: null`) failed the same way on every launch, kept forever with its generation. It is dropped, told, and the next marker and
  // the sweep go on. Only what assembly truly cannot build a contract-valid bundle from is dropped (unassemblableProblems): every
  // problem class below goes through the REAL decoder and assembler.
  describe('a marker is dropped only for a problem assembly cannot handle; every other one is recovered', () => {
    type Change = (request: Record<string, unknown>, report: Record<string, unknown>) => void;
    const at =
      (key: string, value: unknown, onReport = true): Change =>
      (request, report) => {
        const owner = onReport ? report : request;
        if (value === MISSING) delete owner[key];
        else owner[key] = value;
      };
    const MISSING = Symbol('missing');
    // The marker as a store hands it back: JSON, parsed.
    const changed = (change: Change): ReportMarker => {
      const m = JSON.parse(JSON.stringify(marker('bad', 100))) as ReportMarker;
      const request = m.request as unknown as Record<string, unknown>;
      change(request, request.report as Record<string, unknown>);
      return JSON.parse(JSON.stringify(m)) as ReportMarker;
    };
    const run = async (bad: ReportMarker) => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const backend = readBackend(storage);
      const markers = fakeMarkers([bad, marker('good', 100)]);
      const pipe = fakePipeline();
      const onError = vi.fn();
      const launch = () =>
        recoverReports({
          backend,
          currentGeneration: 999,
          markers,
          context: baseContext,
          uploadPipeline: pipe,
          onError,
        });
      await launch();
      expect(markers.list()).toEqual([]); // settled either way: recovered, or dropped
      expect(await backend.listGenerations()).not.toContain(100); // freed by the sweep
      await launch(); // the next launch finds nothing
      return { pipe, errors: onError.mock.calls.map(([e]) => String(e)) };
    };

    const unassemblable: Array<[string, Change, string]> = [
      ['no source', at('source', MISSING, false), 'its source is not an object'],
      ['a null source', at('source', null, false), 'its source is not an object'],
      ['a string source', at('source', 's', false), 'its source is not an object'],
      ['a source without a type', at('source', {}, false), "its source's type is not a string"],
      [
        'a null source type',
        at('source', { type: null }, false),
        "its source's type is not a string",
      ],
      [
        'a number source type',
        at('source', { type: 1 }, false),
        "its source's type is not a string",
      ],
      ['no report', at('report', MISSING, false), 'its report is not an object'],
      ['a null report', at('report', null, false), 'its report is not an object'],
      ['a string report', at('report', 's', false), 'its report is not an object'],
    ];
    it.each(
      unassemblable,
    )('%s: removed, told, the next marker still recovered', async (_, change, problem) => {
      const { pipe, errors } = await run(changed(change));
      expect(errors).toEqual([
        `Error: Bugsee: dropped report marker bad, whose request cannot be assembled (${problem})`,
      ]);
      expect(pipe.bundles.map((b) => (b as { reportId?: string }).reportId)).toEqual(['good']);
    });

    // Recovered with a request.json the upload contract accepts: the field is ignored (ids, attributes), absent (null), its list
    // dropped with a diagnostic (an attachment list that is not one), or a value the contract does not declare replaced by the nearest
    // valid one and told (round 11: the collector REJECTS an unknown issue type, so the incident would be lost).
    const source = (over: Record<string, unknown>): Change =>
      at('source', { type: 'crash', mechanism: 'uncaught', ...over }, false);
    const assemblable: Array<[string, Change, string[]]> = [
      ...(
        [
          ['missing', MISSING, 'undefined'],
          ['null', null, 'null'],
          ['number', 1, '1'],
          ['unknown', 'bogus', '"bogus"'],
        ] as const
      ).flatMap(
        ([n, v, shown]): Array<[string, Change, string[]]> => [
          [
            `a ${n} severity`,
            at('severity', v),
            [`Error: Report severity ${shown} is not a severity name: sent as "blocker"`],
          ],
          [
            `a ${n} type`,
            at('type', v),
            [`Error: Report type ${shown} is not an issue type: sent as "crash"`],
          ],
        ],
      ),
      ...(['labels', 'signatures'] as const).map((k): [string, Change, string[]] => [
        `${k} holding a number`,
        at(k, ['ok', 1]),
        [`Error: Report ${k}: 1 of 2 entries are not strings: not sent`],
      ]),
      [
        'a number mechanism',
        source({ mechanism: 42 }),
        ['Error: Report source mechanism 42 is not a mechanism: sent as "programmatic"'],
      ],
      ['a null origin', source({ origin: null }), []],
      [
        'a number origin',
        source({ origin: 42 }),
        ['Error: Report source origin is not a string: not sent'],
      ],
      // Review on #346: a list longer than the bound is sent as none, told (one length read, nothing walked): never a lost incident.
      [
        'labels longer than the bound',
        at(
          'labels',
          Array.from({ length: 1_001 }, () => 'x'),
        ),
        ['Error: Report labels is longer than 1000 entries: not sent'],
      ],
      ['a report id that is a number', at('id', 1), []],
      ['a null report id', at('id', null), []],
      ['no report id', at('id', MISSING), []],
      ...(
        [
          ['missing', MISSING],
          ['null', null],
          ['string', 'ab'],
          ['array', [1]],
        ] as const
      ).map(([n, v]): [string, Change, string[]] => [
        `attributes ${n}`,
        at('attributes', v),
        v === null || v === MISSING ? [] : ['Error: Report attributes is not an object: not sent'],
      ]),
      ...(
        ['summary', 'description', 'email', 'crash', 'attachments', 'userAttachments'] as const
      ).map((k): [string, Change, string[]] => [`a null ${k}`, at(k, null), []]),
      // Round 13: a content field of the wrong type is LEFT OUT and told (never put back), so the incident is recovered, not dropped.
      ...(['labels', 'signatures'] as const).flatMap(
        (k): Array<[string, Change, string[]]> =>
          (
            [
              ['missing', MISSING],
              ['null', null],
              ['string', 'ab'],
              ['number', 1],
              ['object', {}],
            ] as const
          ).map(([n, v]) => [
            `${k} ${n}`,
            at(k, v),
            [`Error: Report ${k} is not an array: not sent`],
          ]),
      ),
      ...(['summary', 'description', 'email'] as const).flatMap(
        (k): Array<[string, Change, string[]]> =>
          (
            [
              ['number', 1],
              ['object', {}],
            ] as const
          ).map(([n, v]) => [
            `a ${n} ${k}`,
            at(k, v),
            [
              `Error: Report ${k} is not a string: ${k === 'summary' ? 'sent as "Crash"' : 'not sent'}`,
            ],
          ]),
      ),
      ...(
        [
          ['number', 1],
          ['string', 's'],
          ['array', []],
        ] as const
      ).map(([n, v]): [string, Change, string[]] => [
        `a ${n} crash`,
        at('crash', v),
        ['Error: Report crash is not an object: not sent'],
      ]),
      ...(['attachments', 'userAttachments'] as const).flatMap(
        (k): Array<[string, Change, string[]]> =>
          (
            [
              ['string', 's'],
              ['object', {}],
            ] as const
          ).map(([n, v]) => [
            `${k} a ${n}`,
            at(k, v),
            ['Error: Recovered attachments dropped: not a list'],
          ]),
      ),
    ];
    it.each(
      assemblable,
    )('%s: recovered, with a contract-valid request.json', async (_, change, told) => {
      const { pipe, errors } = await run(changed(change));
      expect(errors).toEqual(told);
      expect(pipe.bundles.map((b) => (b as { reportId?: string }).reportId)).toEqual([
        'bad',
        'good',
      ]);
      const files = unzipSync((pipe.bundles[0] as Bundle).body as Uint8Array);
      const json = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as Record<
        string,
        unknown
      >;
      expect(json).toMatchObject({
        type: 'crash',
        summary: expect.any(String),
        severity: expect.any(Number),
        source: { type: 'crash', mechanism: expect.any(String) },
      });
      expect(JSON.stringify(json)).not.toContain('null');
      expect(Object.keys(files)).not.toContain('crash.json');
    });
  });

  it('isolates a per-marker failure WITHIN a generation: a later marker still delivers', async () => {
    const storage = createInMemoryChunkStorage();
    seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
    const markers = fakeMarkers([marker('first', 100), marker('second', 100)]);
    const onError = vi.fn();
    let call = 0;
    const enqueue = vi.fn((): Promise<UploadResult> => {
      call += 1;
      return call === 1 ? Promise.reject(new Error('first boom')) : Promise.resolve({ ok: true });
    });
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: { enqueue },
      onError,
    });
    expect(enqueue).toHaveBeenCalledTimes(2); // the first throw did NOT abort the second
    expect(onError).toHaveBeenCalledTimes(1);
    expect(markers.list().map((m) => m.request.id)).toEqual(['first']); // 'second' delivered + removed
  });

  it('routes a top-level failure (the sweep’s listGenerations throws) to onError, never rejects', async () => {
    const storage = createInMemoryChunkStorage();
    const backend = readBackend(storage);
    const boom = new Error('listGenerations boom');
    const onError = vi.fn();
    const wrapped: ChunkBackend = { ...backend, listGenerations: () => Promise.reject(boom) };
    await expect(
      recoverReports({
        backend: wrapped,
        currentGeneration: 999,
        markers: fakeMarkers([]),
        context: baseContext,
        uploadPipeline: fakePipeline(),
        onError,
      }),
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('skips a single torn/un-deserializable record, recovering the rest (a crash leaves a torn trailing frame)', async () => {
    const storage = createInMemoryChunkStorage();
    // A good record + a TORN trailing frame (truncated JSON — exactly what a crash/SIGKILL mid-write
    // leaves on disk). The snapshot parser accepts it (it has a tab + a finite timestamp), so it reaches
    // reify, where JSON.parse throws. It must NOT poison the whole generation (keep marker+chunks forever).
    seedGen(storage, 100, [
      logRecord(1, { m: 'survivor' }),
      { type: 'log', timestamp: 2, serialized: '{"timestamp":2,"data":"trunc' },
    ]);
    const markers = fakeMarkers([marker('inc1', 100)]);
    const pipe = fakePipeline();
    const onError = vi.fn();
    const backend = readBackend(storage);

    await recoverReports({
      backend,
      currentGeneration: 999,
      markers,
      context: baseContext,
      uploadPipeline: pipe,
      onError,
    });

    expect(pipe.enqueue).toHaveBeenCalledTimes(1); // the generation still recovered…
    expect(logsOf(pipe.bundles[0] as Bundle)).toEqual([{ m: 'survivor' }]); // …with the intact record only
    expect(onError).toHaveBeenCalledTimes(1); // the torn record routed to onError, not swallowed silently
    expect(markers.list()).toEqual([]); // delivered → marker removed (no poison pill)
    expect(await backend.listGenerations()).not.toContain(100); // gen swept, not kept forever
  });

  it('does nothing (no throw) when there are no markers and no prior generations', async () => {
    const storage = createInMemoryChunkStorage();
    const pipe = fakePipeline();
    await expect(
      recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers: fakeMarkers([]),
        context: baseContext,
        uploadPipeline: pipe,
      }),
    ).resolves.toBeUndefined();
    expect(pipe.enqueue).not.toHaveBeenCalled();
  });

  // Recovery double-upload: a bundle that already reached the durable queue was staged only AFTER
  // its incident's marker was written (client.ts submitReport) and cleared only once that upload SETTLED,
  // so a process dying inside that window leaves BOTH traces of the SAME incident. `skipReportIds` is how
  // the bundle-queue leg tells this pass which incidents it already settled with.
  describe('skipReportIds', () => {
    it('does not rebuild a marker whose incident the bundle-queue leg already settled', async () => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const markers = fakeMarkers([marker('inc1', 100)]);
      const pipe = fakePipeline();

      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers,
        context: baseContext,
        uploadPipeline: pipe,
        skipReportIds: new Set(['inc1']),
      });

      expect(pipe.enqueue).not.toHaveBeenCalled(); // the queue leg delivered it — not twice
      expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']); // left for the retry
      // and its capture generation survives the sweep, so a later launch can still rebuild it
      expect(await readBackend(storage).listGenerations()).toEqual([100]);
    });

    it('still rebuilds the markers it was NOT told to skip', async () => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      seedGen(storage, 200, [logRecord(2, { m: 'y' })]);
      const markers = fakeMarkers([marker('inc1', 100), marker('inc2', 200)]);
      const pipe = fakePipeline();

      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers,
        context: baseContext,
        uploadPipeline: pipe,
        skipReportIds: new Set(['inc1']),
      });

      expect(pipe.enqueue).toHaveBeenCalledTimes(1);
      expect(logsOf(pipe.bundles[0] as Bundle)).toEqual([{ m: 'y' }]); // inc2's generation, not inc1's
      expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']);
    });

    // The stamp must be the MARKER KEY — `request.id`, what `markers.remove()` and the durable frame's
    // `reportId` are both keyed on — and not the co-located `request.report.id`. `createReportingRequest`
    // makes the two identical, so only a deliberately skewed marker can tell them apart; without this the
    // mutation `marker.request.id` → `marker.request.report.id` is invisible in every package.
    it('stamps the recovered bundle with the marker KEY, not the co-located report id', async () => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const pipe = fakePipeline();
      const markers = fakeMarkers([skewedMarker('key-1', 'report-1', 100)]);

      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers,
        context: baseContext,
        uploadPipeline: pipe,
      });

      expect((pipe.bundles[0] as IdentifiedBundle).reportId).toBe('key-1');
      expect(markers.list()).toEqual([]); // …and the SAME key retired it on delivery
    });

    // A collector refusal is settled, exactly as the live durable pipeline treats it: rebuilding the same
    // bundle every launch would be a self-DoS, and the marker (plus the generation it pins) would never be
    // freed — and on browser/worker nothing bounded that until `recoverSiblingBundleQueue` gained an age bound.
    it('retires a permanently-refused incident instead of rebuilding it forever', async () => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const pipe = fakePipeline({ ok: false, permanent: true });
      const markers = fakeMarkers([marker('inc1', 100)]);

      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers,
        context: baseContext,
        uploadPipeline: pipe,
      });

      expect(pipe.enqueue).toHaveBeenCalledTimes(1);
      expect(markers.list()).toEqual([]); // settled ⇒ retired
      expect(await readBackend(storage).listGenerations()).toEqual([]); // …and its generation swept
    });

    // The sibling of the above: a RETRYABLE failure is not settled, so both the marker and its capture
    // survive for the next launch.
    it('keeps a retryably-failed incident and its generation for the next launch', async () => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const pipe = fakePipeline({ ok: false });
      const markers = fakeMarkers([marker('inc1', 100)]);

      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers,
        context: baseContext,
        uploadPipeline: pipe,
      });

      expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']);
      expect(await readBackend(storage).listGenerations()).toEqual([100]);
    });

    it('stamps the recovered bundle with its incident id so a re-staged copy stays reconcilable', async () => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const pipe = fakePipeline();

      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers: fakeMarkers([marker('inc1', 100)]),
        context: baseContext,
        uploadPipeline: pipe,
      });

      expect((pipe.bundles[0] as IdentifiedBundle).reportId).toBe('inc1');
    });
  });
});

// The single definition of the queue-vs-marker reconciliation policy (used by node's `recoverInstances`
// and browser-utils' `Coexistence`): the staged bundle wins, its marker is retired only once that bundle
// really uploaded, and nothing is ever dropped un-uploaded.
describe('createMarkerAwareBundleReplay', () => {
  const staged = (summary: string, reportId?: string): IdentifiedBundle => ({
    request: { summary } as Bundle['request'],
    body: new Uint8Array([1]),
    fileName: 'p.zip',
    ...(reportId !== undefined ? { reportId } : {}),
  });

  function innerPipeline(result: UploadResult = { ok: true }) {
    const seen: Array<[Bundle, unknown]> = [];
    const pipeline: UploadPipeline = {
      enqueue: (bundle, hint) => {
        seen.push([bundle, hint]);
        return Promise.resolve(result);
      },
      flush: vi.fn((timeout?: number) => Promise.resolve(timeout === 5)),
      drop: vi.fn(),
    };
    return { seen, pipeline };
  }

  it('delivers the staged bundle and retires the marker its incident was still holding open', async () => {
    const markers = fakeMarkers([marker('inc1', 100)]);
    const inner = innerPipeline();
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });

    const result = await replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'));

    expect(result).toEqual({ ok: true });
    expect(inner.seen.map(([b]) => b.request.summary)).toEqual(['inc1 bundle']); // really uploaded
    expect(markers.list()).toEqual([]); // …and only THEN is the marker retired
    expect([...replay.skipReportIds]).toEqual(['inc1']); // the marker leg must not rebuild it
  });

  it('keeps the marker when the staged bundle fails to upload, and still skips the marker leg this pass', async () => {
    const markers = fakeMarkers([marker('inc1', 100)]);
    const inner = innerPipeline({ ok: false });
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });

    const result = await replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'));

    expect(result).toEqual({ ok: false });
    expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']); // nothing delivered ⇒ nothing retired
    expect([...replay.skipReportIds]).toEqual(['inc1']); // but not attempted twice in ONE pass either
  });

  it('retires the marker when this launch’s durable queue RETAINED the bundle (the blob moved, it owns delivery)', async () => {
    // node recovery frees the dead sibling's blob on `retained`; a marker left behind would rebuild the same
    // incident on a later launch — the live client already retires its marker on `retained` the same way.
    const markers = fakeMarkers([marker('inc1', 100)]);
    const inner = innerPipeline({ ok: false, retained: true });
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });

    await replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'));

    expect(markers.list()).toEqual([]);
  });

  // Round 19, finding 1: the dead instance's markers could not all be read (IndexedDB silent, or failed). A blob whose incident is not
  // listed may still have a marker the list is missing: uploaded now, that incident is uploaded AGAIN when a later load finds the marker.
  describe('an INCOMPLETE marker list', () => {
    it('defers a blob whose incident is not listed: not uploaded, kept (a retryable answer), nothing retired or skipped', async () => {
      const markers = fakeMarkers([marker('inc1', 100)]);
      const inner = innerPipeline();
      const replay = createMarkerAwareBundleReplay({
        markers,
        pipeline: inner.pipeline,
        complete: false,
      });
      const result = await replay.pipeline.enqueue(staged('unlisted', 'inc2'));
      expect(result).toEqual({ ok: false });
      expect(inner.seen).toEqual([]);
      expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']);
      expect([...replay.skipReportIds]).toEqual([]);
    });

    it('still reconciles a blob whose incident IS listed, and replays one that carries no incident id', async () => {
      const markers = fakeMarkers([marker('inc1', 100)]);
      const inner = innerPipeline();
      const replay = createMarkerAwareBundleReplay({
        markers,
        pipeline: inner.pipeline,
        complete: false,
      });
      expect(await replay.pipeline.enqueue(staged('listed', 'inc1'))).toEqual({ ok: true });
      expect(await replay.pipeline.enqueue(staged('no id'))).toEqual({ ok: true });
      expect(inner.seen.map(([b]) => b.request.summary)).toEqual(['listed', 'no id']);
      expect(markers.list()).toEqual([]);
      expect([...replay.skipReportIds]).toEqual(['inc1']);
    });

    it('a COMPLETE list (the default, and said outright) replays an unlisted incident as ever', async () => {
      for (const complete of [undefined, true]) {
        const inner = innerPipeline();
        const replay = createMarkerAwareBundleReplay({
          markers: fakeMarkers([]),
          pipeline: inner.pipeline,
          ...(complete !== undefined ? { complete } : {}),
        });
        expect(await replay.pipeline.enqueue(staged('unlisted', 'inc2'))).toEqual({ ok: true });
        expect(inner.seen).toHaveLength(1);
      }
    });
  });

  // An older SDK staged the blob under the id its marker was keyed by (`order:42`); the store has since RE-KEYED that marker (it lists it
  // under a fresh key and keeps the old one as `supersedes`). The blob must still claim it, or the incident uploads twice.
  describe('a re-keyed marker still claims the blob staged under its old key', () => {
    const rekeyed = (): ReportMarker => ({ ...marker('legacy.k', 100), supersedes: 'order:42' });

    it('settled: the marker is removed by its own key, and both keys are skipped', async () => {
      const markers = fakeMarkers([rekeyed(), marker('inc2', 100)]);
      const inner = innerPipeline();
      const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });
      expect([...replay.pendingReportIds].sort()).toEqual(['inc2', 'legacy.k', 'order:42']);

      await replay.pipeline.enqueue(staged('old bundle', 'order:42'));

      expect(inner.seen).toHaveLength(1);
      expect(markers.list().map((m) => m.request.id)).toEqual(['inc2']);
      expect([...replay.skipReportIds].sort()).toEqual(['legacy.k', 'order:42']);
    });

    it('retryable: the marker is kept, and the marker leg still skips it this pass', async () => {
      const markers = fakeMarkers([rekeyed()]);
      const replay = createMarkerAwareBundleReplay({
        markers,
        pipeline: innerPipeline({ ok: false }).pipeline,
      });

      await replay.pipeline.enqueue(staged('old bundle', 'order:42'));

      expect(markers.list().map((m) => m.request.id)).toEqual(['legacy.k']);
      expect([...replay.skipReportIds].sort()).toEqual(['legacy.k', 'order:42']);
    });

    it('end to end with recoverReports: the incident is uploaded once, from the blob', async () => {
      const storage = createInMemoryChunkStorage();
      seedGen(storage, 100, [logRecord(1, { m: 'x' })]);
      const markers = fakeMarkers([rekeyed()]);
      const pipe = fakePipeline();
      const replay = createMarkerAwareBundleReplay({
        markers,
        pipeline: { ...pipe, flush: () => Promise.resolve(true), drop: () => {} },
      });
      await replay.pipeline.enqueue(staged('old bundle', 'order:42'));
      await recoverReports({
        backend: readBackend(storage),
        currentGeneration: 999,
        markers,
        context: baseContext,
        uploadPipeline: pipe,
        skipReportIds: replay.skipReportIds,
      });
      expect(pipe.enqueue).toHaveBeenCalledTimes(1);
    });

    // A marker file is JSON anyone could have written: its `supersedes` may name ANOTHER marker's real key. A real key always wins over
    // an alias, whatever order the store lists them in, and an alias never takes a key another marker already answers to.
    it.each([
      ['listed before the real marker', true],
      ['listed after the real marker', false],
    ])('an alias that names another marker’s REAL key claims nothing (%s)', async (_name, hostileFirst) => {
      const hostile = { ...marker('legacy.k', 100), supersedes: ['order:42', 'inc1'] };
      const real = marker('inc1', 100);
      const markers = fakeMarkers(hostileFirst ? [hostile, real] : [real, hostile]);
      const inner = innerPipeline();
      const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });
      await replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'));
      expect(inner.seen).toHaveLength(1);
      // inc1's own marker is retired by its blob; the other marker is still owed (recovery uploads it)
      expect(markers.list().map((m) => m.request.id)).toEqual(['legacy.k']);
      expect([...replay.skipReportIds]).toEqual(['inc1']);
    });

    it('two markers claiming one old key: the first listed keeps it, the second never overwrites it', async () => {
      const markers = fakeMarkers([
        { ...marker('legacy.a', 100), supersedes: 'order:42' },
        { ...marker('legacy.b', 100), supersedes: 'order:42' },
      ]);
      const replay = createMarkerAwareBundleReplay({
        markers,
        pipeline: innerPipeline().pipeline,
      });
      await replay.pipeline.enqueue(staged('old bundle', 'order:42'));
      expect(markers.list().map((m) => m.request.id)).toEqual(['legacy.b']);
    });

    it('a `supersedes` that is not a string claims nothing', () => {
      const odd = { ...marker('k', 100), supersedes: 42 } as unknown as ReportMarker;
      const replay = createMarkerAwareBundleReplay({
        markers: fakeMarkers([odd]),
        pipeline: innerPipeline().pipeline,
      });
      expect([...replay.pendingReportIds]).toEqual(['k']);
    });

    // HFS+ stores file names in NFD: the old key the file is NAMED by and the id written INSIDE it can be two spellings of one id.
    it('a LIST of old keys claims the blob under any of them; its non-strings claim nothing', async () => {
      const nfc = 'commande-é:1';
      const nfd = nfc.normalize('NFD');
      const listed = {
        ...marker('legacy.k', 100),
        supersedes: [nfd, nfc, 7, null],
      } as unknown as ReportMarker;
      const markers = fakeMarkers([listed]);
      const inner = innerPipeline();
      const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });
      expect([...replay.pendingReportIds].sort()).toEqual(['legacy.k', nfc, nfd].sort());
      await replay.pipeline.enqueue(staged('old bundle', nfc));
      expect(inner.seen).toHaveLength(1);
      expect(markers.list()).toEqual([]); // settled: removed by its own key
      expect([...replay.skipReportIds].sort()).toEqual(['legacy.k', nfc].sort());
    });
  });

  it('leaves an unrelated incident alone — the case the old set-emptiness key silently deleted', async () => {
    const markers = fakeMarkers([marker('inc1', 100)]);
    const inner = innerPipeline();
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });

    await replay.pipeline.enqueue(staged('inc2 bundle', 'inc2')); // a DIFFERENT incident's staged bundle

    expect(inner.seen).toHaveLength(1); // uploaded, never dropped
    expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']); // inc1 is untouched
    expect([...replay.skipReportIds]).toEqual([]); // …and still owed by the marker leg
  });

  it('uploads a frame that carries no report id (older SDK) without reconciling anything', async () => {
    const markers = fakeMarkers([marker('inc1', 100)]);
    const inner = innerPipeline();
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });

    await replay.pipeline.enqueue(staged('legacy bundle'));

    expect(inner.seen).toHaveLength(1);
    expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']);
    expect([...replay.skipReportIds]).toEqual([]);
  });

  it('reconciles against the markers present when the replay STARTED, not ones written later', async () => {
    const markers = fakeMarkers([]);
    const inner = innerPipeline();
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });
    markers.put(marker('inc1', 100)); // appears after the snapshot

    await replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'));

    expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']); // not retired by a blob it never shadowed
    expect([...replay.skipReportIds]).toEqual([]);
  });

  it('passes the hint through and returns the inner result verbatim', async () => {
    const inner = innerPipeline({ ok: false, permanent: true });
    const replay = createMarkerAwareBundleReplay({
      markers: fakeMarkers([]),
      pipeline: inner.pipeline,
    });

    const result = await replay.pipeline.enqueue(staged('b'), { category: 'issue' });

    expect(result).toEqual({ ok: false, permanent: true });
    expect(inner.seen[0]?.[1]).toEqual({ category: 'issue' });
  });

  it('delegates flush and drop to the wrapped pipeline', async () => {
    const inner = innerPipeline();
    const replay = createMarkerAwareBundleReplay({
      markers: fakeMarkers([]),
      pipeline: inner.pipeline,
    });

    await expect(replay.pipeline.flush(5)).resolves.toBe(true);
    expect(inner.pipeline.flush).toHaveBeenCalledWith(5);
    replay.pipeline.drop('retention_count', 'issue');
    expect(inner.pipeline.drop).toHaveBeenCalledWith('retention_count', 'issue');
  });

  it('routes a marker-store failure to onError and still reports the delivery as ok', async () => {
    const boom = new Error('marker remove boom');
    const markers: ReportMarkerStore = {
      put: () => {},
      list: () => [marker('inc1', 100)],
      remove: () => {
        throw boom;
      },
    };
    const onError = vi.fn();
    const replay = createMarkerAwareBundleReplay({
      markers,
      pipeline: innerPipeline().pipeline,
      onError,
    });

    await expect(replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'))).resolves.toEqual({
      ok: true,
    });
    expect(onError).toHaveBeenCalledWith(boom);
    expect([...replay.skipReportIds]).toEqual(['inc1']);
  });

  // A collector refusal is SETTLED — the durable pipeline frees the blob for it (a re-upload would just be
  // refused again, forever). The marker must go with it, or the incident is rebuilt on every later launch
  // and its capture generation is pinned for good (on browser/worker, until the sibling leg's age bound, forever).
  it('retires the marker when the collector permanently refuses the staged bundle', async () => {
    const markers = fakeMarkers([marker('inc1', 100)]);
    const inner = innerPipeline({ ok: false, permanent: true });
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: inner.pipeline });

    const result = await replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'));

    expect(result).toEqual({ ok: false, permanent: true });
    expect(markers.list()).toEqual([]);
    expect([...replay.skipReportIds]).toEqual(['inc1']);
  });

  // The id must be recorded BEFORE the upload is attempted. Both callers wrap the replay in a try/catch, so
  // an id recorded only after the await is LOST when the pipeline throws — and the marker leg then rebuilds
  // and delivers the very incident the blob still holds, which is the duplicate this class exists to stop.
  it('records the skip before the upload, so a throwing pipeline cannot lose it', async () => {
    const markers = fakeMarkers([marker('inc1', 100)]);
    const boom = new Error('transport exploded');
    const pipeline: UploadPipeline = {
      enqueue: () => Promise.reject(boom),
      flush: () => Promise.resolve(true),
      drop: () => {},
    };
    const replay = createMarkerAwareBundleReplay({ markers, pipeline });

    await expect(replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'))).rejects.toBe(boom);

    expect([...replay.skipReportIds]).toEqual(['inc1']); // still withheld from the marker leg
    expect(markers.list().map((m) => m.request.id)).toEqual(['inc1']); // nothing settled ⇒ nothing retired
  });

  // The snapshot the reconciliation keys on, published so a caller draining a SECOND store (an injected
  // `bundleStore`, which is not per-instance) can select exactly the blobs this dead instance still owes.
  it('publishes the pending report ids it reconciles against', () => {
    const replay = createMarkerAwareBundleReplay({
      markers: fakeMarkers([marker('inc1', 100), marker('inc2', 101)]),
      pipeline: innerPipeline().pipeline,
    });

    expect([...replay.pendingReportIds].sort()).toEqual(['inc1', 'inc2']);
  });

  it('swallows a marker-store failure with no onError configured', async () => {
    const markers: ReportMarkerStore = {
      put: () => {},
      list: () => [marker('inc1', 100)],
      remove: () => {
        throw new Error('boom');
      },
    };
    const replay = createMarkerAwareBundleReplay({ markers, pipeline: innerPipeline().pipeline });

    await expect(replay.pipeline.enqueue(staged('inc1 bundle', 'inc1'))).resolves.toEqual({
      ok: true,
    });
  });
});

describe('recoverReports — a prior generation with several windows', () => {
  it('rebuilds one replay member per window from the lanes persisted in the part meta', async () => {
    const storage = createInMemoryChunkStorage();
    const seed = createFileChunkBackend(storage, { generation: 100, cleanOtherGenerations: false });
    const replay = (timestamp: number, data: string): StoredEntry => ({
      type: 'replay',
      timestamp,
      serialized: JSON.stringify({ timestamp, data }),
    });
    seed.openPart(ref(100, 0), 1, 'w1');
    seed.appendEntry(ref(100, 0), replay(1, 'a1'));
    seed.closePart(ref(100, 0), 2, 0);
    seed.openPart(ref(100, 1), 1, 'w2');
    seed.appendEntry(ref(100, 1), replay(1, 'b1'));
    seed.closePart(ref(100, 1), 2, 0);
    const encoder = {
      begin: () => ({
        write: (e: { data: unknown }) => [Uint8Array.from(String(e.data), (c) => c.charCodeAt(0))],
        end: () => [],
      }),
    };
    const pipe = fakePipeline();
    await recoverReports({
      backend: readBackend(storage),
      currentGeneration: 999,
      markers: fakeMarkers([marker('inc1', 100)]),
      context: () => ({ ...baseContext(), streamEncoders: { replay: encoder } }),
      uploadPipeline: pipe,
    });
    const files = unzipSync((await (pipe.bundles[0] as Bundle).body) as Uint8Array);
    expect(strFromU8(files['replay.bin'] as Uint8Array)).toBe('a1');
    expect(strFromU8(files['replay.1.bin'] as Uint8Array)).toBe('b1');
  });
});
