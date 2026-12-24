import { Severity } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { createClient } from './client';
import type { CrashJson } from './crash';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import { createReportingRequest, type ReportingRequest } from './reporting';
import type { UploadPipeline } from './transport';

// A detector filed an uncaught exception as a SURVIVING error (a host listener exists), and the process then died: the detector hands
// the sink an upgrade-only crash (`upgradeOf`). The report becomes the crash if assembly has not read it; otherwise it stays as it is,
// and nothing else is ever filed.

function built(before?: (request: ReportingRequest) => ReportingRequest | null) {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const markerTypes: string[] = [];
  const markerHandled: unknown[] = [];
  const put = vi.fn<(marker: ReportMarker) => void>((marker) => {
    markerTypes.push(marker.request.report.type);
    markerHandled.push((marker.request.report.crash as { handled?: boolean } | undefined)?.handled);
  });
  const store: ReportMarkerStore = { put, list: () => [], remove: vi.fn() };
  let sink: ((request: ReportingRequest) => unknown) | undefined;
  const client = createClient({
    uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
    appToken: 'tok',
    getEnvironment: () => ({
      platform: { type: 'node', version: '1' },
      runtime: { type: 'node', version: '' },
      sdk: { version: '0', type: 'javascript' },
    }),
    reportMarkers: { store, generation: 1 },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    clock: { wallNow: () => 0, monotonicNow: () => 0 },
  });
  if (before !== undefined) client.setReportHandler({ before });
  client.addDetectionProvider({
    name: 'uncaught',
    start: (_c, submit) => {
      sink = submit;
    },
    stop: () => {},
  });
  client.launch();
  const crash: CrashJson = {
    exception_type: 'error',
    ndkCrash: false,
    handled: false,
    exception: { name: 'Error', frames: [] },
  };
  /** The surviving error the detector files. */
  const survive = (thrown: unknown = new Error('boom')): ReportingRequest => {
    const request = createReportingRequest({
      source: { type: 'error', mechanism: 'uncaught' },
      crash,
      thrown,
    });
    expect(sink?.(request)).toBe(true);
    return request;
  };
  /** What the detector files when the process dies. */
  const died = (of: ReportingRequest): unknown =>
    sink?.(
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        crash,
        upgradeOf: of,
      }),
    );
  const uploaded = () =>
    enqueue.mock.calls.map(
      ([bundle]) =>
        (bundle as IdentifiedBundle).request as {
          type: string;
          severity: number;
          source: unknown;
        },
    );
  const crashJsonOf = (index: number): CrashJson =>
    JSON.parse(
      strFromU8(
        unzipSync((enqueue.mock.calls[index]?.[0] as IdentifiedBundle).body as Uint8Array)[
          'crash.json'
        ] as Uint8Array,
      ),
    ) as CrashJson;
  /** An error the application logged, then rethrown to the global handler: the detector's report meets the standing one. */
  const logged = async (error: Error): Promise<ReportingRequest> => {
    const result = client.logException(error);
    const request = createReportingRequest({
      source: { type: 'error', mechanism: 'uncaught' },
      crash,
      thrown: error,
    });
    expect(sink?.(request)).toBe(true);
    void result;
    return request;
  };
  return { client, logged, survive, died, uploaded, crashJsonOf, put, markerTypes, markerHandled };
}

describe('createClient — a surviving uncaught error upgraded when the process dies', () => {
  it('unread: the ONE report becomes the crash (type, source, default severity, handled false), marker rewritten', async () => {
    const { client, survive, died, uploaded, crashJsonOf, markerTypes, markerHandled } = built();
    const request = survive();
    expect(died(request)).toBe(true);
    await client.flush();
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'crash',
        severity: Severity.Blocker,
        source: { type: 'crash', mechanism: 'uncaught' },
      }),
    ]);
    expect(crashJsonOf(0).handled).toBe(false);
    expect(markerTypes).toEqual(['error', 'crash']); // a process that is gone recovers the crash, not the error
    expect(markerHandled).toEqual([false, false]);
  });

  it('already read (assembly began): the error stays as it is, no second report, no marker rewrite', async () => {
    const { client, survive, died, uploaded, put } = built();
    const request = survive();
    await client.flush();
    expect(died(request)).toBe(true);
    await client.flush();
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'error' })]);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('a thrown value the dedup cannot key (a string) is upgraded too: it is found by the request, not the value', async () => {
    const { client, survive, died, uploaded } = built();
    const request = survive('just a string');
    died(request);
    await client.flush();
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', severity: Severity.Blocker }),
    ]);
  });

  it('a logged-then-rethrown error (the detector meets the standing report) is upgraded too, as one report', async () => {
    const { client, logged, died, uploaded, crashJsonOf } = built();
    const request = await logged(new Error('logged, then rethrown'));
    died(request);
    await client.flush();
    expect(uploaded().map((r) => r.type)).toEqual(['crash']);
    expect(crashJsonOf(0).handled).toBe(false);
  });

  it('a report that was never filed (unknown request) files nothing, and answers taken', async () => {
    const { client, died, uploaded } = built();
    const stranger = createReportingRequest({ source: { type: 'error', mechanism: 'uncaught' } });
    expect(died(stranger)).toBe(true);
    await client.flush();
    expect(uploaded()).toEqual([]);
  });

  it('an application `before` that drops the crash leaves the error as it was', async () => {
    const { client, survive, died, uploaded } = built((request) =>
      request.report.type === 'crash' ? null : request,
    );
    const request = survive();
    died(request);
    await client.flush();
    expect(uploaded().map((r) => r.type)).toEqual(['error']);
  });

  it('an error the application vetoed (before returns null) files no crash when the process dies', async () => {
    const { client, survive, died, uploaded } = built((request) =>
      request.report.type === 'error' ? null : request,
    );
    const request = survive();
    expect(died(request)).toBe(true);
    await client.flush();
    expect(uploaded()).toEqual([]); // the veto stands: nothing for the death either
  });

  it('upgrading twice is one crash (the second finds the report already a crash)', async () => {
    const { client, survive, died, uploaded } = built();
    const request = survive();
    died(request);
    died(request);
    await client.flush();
    expect(uploaded().map((r) => r.type)).toEqual(['crash']);
  });
});
