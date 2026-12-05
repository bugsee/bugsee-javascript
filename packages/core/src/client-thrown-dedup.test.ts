import { Severity } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { asInternalClient, createClient } from './client';
import type { DetectionProvider } from './contracts';
import type { CrashJson } from './crash';
import { checkOrSetAlreadyCaught, INSTANCE_DEDUP_WINDOW_MS } from './dedup';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import { createReportingRequest, type ReportingRequest } from './reporting';
import type { UploadPipeline } from './transport';
import type { TriggerPipeline } from './trigger-pipeline';

// One thrown object is ONE report, whichever path takes it first. A wrapper that captures an error with
// `logException` and rethrows it (a Service Worker `withBugseeEvent` handler) hands the SAME object to the
// global `error` detector next; before, the detector reported it again as a crash, and the different report
// type made it a second issue.

function setup(
  options: {
    captureRateLimit?: { limit: number; windowMs: number };
    onReportSite?: (error: unknown) => void;
    onError?: (error: unknown) => void;
  } = {},
) {
  let now = 0;
  const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
  let sink: ((request: ReportingRequest) => void) | undefined;
  const provider: DetectionProvider = {
    name: 'global-error',
    start: (_client, submit) => {
      sink = submit;
    },
    stop: () => {},
  };
  const client = createClient({
    triggerPipeline: { report } as TriggerPipeline,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    clock: { wallNow: () => now, monotonicNow: () => now },
    ...options,
  });
  client.addDetectionProvider(provider);
  client.launch();
  expect(sink).toBeTypeOf('function'); // a never-wired sink would make every "not reported" below vacuous
  const detect = (thrown: unknown, type: 'crash' | 'error' = 'crash'): void =>
    sink?.(createReportingRequest({ source: { type, mechanism: 'uncaught' }, thrown }));
  const types = (): string[] =>
    report.mock.calls.map((call) => (call[0] as ReportingRequest).source.type);
  const advance = (ms: number): void => {
    now += ms;
  };
  const last = (): ReportingRequest => report.mock.calls.at(-1)?.[0] as ReportingRequest;
  return { client, report, detect, types, advance, last };
}

describe('createClient — one thrown object is one report across logException and detection', () => {
  it('the detector skips an error logException already took (the withBugseeEvent rethrow)', async () => {
    const { client, detect, types } = setup();
    const error = new Error('sw fetch handler boom');
    await asInternalClient(client).logException(error, { mechanism: 'uncaught', uncaught: true });
    detect(error);
    expect(types()).toEqual(['crash']);
  });

  it('logException({ uncaught: true }) files the report a crash detector would: crash, unhandled, crash severity', async () => {
    const { client, last } = setup();
    await asInternalClient(client).logException(new Error('escapes to the host'), {
      mechanism: 'uncaught',
      uncaught: true,
    });
    expect(last().source).toEqual({ type: 'crash', mechanism: 'uncaught' });
    expect(last().report.type).toBe('crash');
    expect(last().report.severity).toBe('blocker');
    expect((last().report.crash as CrashJson).handled).toBe(false);
  });

  it('logException({ uncaught: true }) defaults the mechanism to uncaught', async () => {
    const { client, last } = setup();
    await asInternalClient(client).logException(new Error('x'), { uncaught: true });
    expect(last().source).toEqual({ type: 'crash', mechanism: 'uncaught' });
  });

  it('an explicit severity survives uncaught: true', async () => {
    const { client, last } = setup();
    await asInternalClient(client).logException(new Error('x'), {
      uncaught: true,
      severity: 'low',
    });
    expect(last().report.severity).toBe('low');
  });

  it('logException skips an error the detector already reported', async () => {
    const { client, detect, types } = setup();
    const error = new Error('seen first by the global handler');
    detect(error);
    expect(await client.logException(error)).toEqual({ ok: false });
    expect(types()).toEqual(['crash']);
  });

  it('the detector reports the same object only once', () => {
    const { detect, types } = setup();
    const reason = { code: 'E_BOOM' };
    detect(reason, 'error');
    detect(reason, 'error');
    expect(types()).toEqual(['error']);
  });

  it('a DIFFERENT instance with the same message is still its own report', async () => {
    const { client, detect, types } = setup();
    await client.logException(new Error('same text'));
    detect(new Error('same text'));
    expect(types()).toEqual(['error', 'crash']);
  });

  it('a primitive cannot be identified, so both paths report it', async () => {
    const { client, detect, types } = setup();
    await client.logException('a thrown string');
    detect('a thrown string');
    expect(types()).toEqual(['error', 'crash']);
  });

  it('a detection request that carries no thrown value is never deduped', () => {
    const { report, detect } = setup();
    detect(undefined);
    detect(undefined);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('a request carrying a thrown value is still delivered unchanged (the value is not on the request)', () => {
    const { report, detect } = setup();
    const error = new Error('carried');
    detect(error);
    const request = report.mock.calls[0]?.[0] as ReportingRequest;
    expect(Object.keys(request).sort()).toEqual(['id', 'report', 'source']);
    expect(JSON.stringify(request)).not.toContain('carried');
  });

  it('an error logException DROPPED by the rate limit is not taken: the detector still reports it', async () => {
    const { client, detect, types } = setup({ captureRateLimit: { limit: 1, windowMs: 60_000 } });
    await client.logException(new Error('spends the only token'));
    const error = new Error('rate-limited');
    expect(await client.logException(error)).toEqual({ ok: false });
    detect(error);
    expect(types()).toEqual(['error', 'crash']);
  });

  it('a vetoed logException still took the error: the detector does not report it behind the veto', async () => {
    const { client, detect, types } = setup();
    client.setReportHandler({ before: () => null });
    const error = new Error('vetoed');
    expect(await client.logException(error)).toEqual({ ok: false });
    client.setReportHandler(null);
    detect(error);
    expect(checkOrSetAlreadyCaught(error, 0)).toBe(true);
    expect(types()).toEqual([]);
  });

  it('the detector reads the thrown value off the ORIGINAL request, before a report handler replaces it', async () => {
    const { client, detect, types } = setup();
    client.setReportHandler({
      before: (request) => ({ ...request, report: { ...request.report } }),
    });
    const error = new Error('replaced by the handler');
    detect(error);
    detect(error);
    expect(types()).toEqual(['crash']);
    expect(await client.logException(error)).toEqual({ ok: false });
  });

  it('a vetoed detection report still took the object: a later logException of it is a no-op', async () => {
    const { client, detect, report } = setup();
    client.setReportHandler({ before: () => null });
    const error = new Error('vetoed crash');
    detect(error);
    client.setReportHandler(null);
    expect(await client.logException(error)).toEqual({ ok: false });
    expect(report).not.toHaveBeenCalled();
  });

  it('a throwing onReportSite AND a throwing onError still cost nothing: logException reports, never throws', async () => {
    const { client, detect, types } = setup({
      onReportSite: () => {
        throw new Error('report-site failed');
      },
      onError: () => {
        throw new Error('the error sink failed too');
      },
    });
    const error = new Error('marked before the report site ran');
    const result = client.logException(error);
    expect(types()).toEqual(['error']); // the report exists: the mark did not cost it
    detect(error); // injected pipeline: read at hand-off, so the crash is filed as well
    expect(await result).toEqual({ ok: true });
    expect(types()).toEqual(['error', 'crash']);
  });

  // Every option warning raised AFTER the mark goes through the error sink: a throwing sink there must not throw
  // out of logException either (the object is already taken, so the rethrow's detector would skip it).
  it.each([
    ['an invalid domain', { domain: '' }],
    ['an over-long domain', { domain: 'd'.repeat(10_000) }],
    ['an invalid skipFrames', { skipFrames: -1 }],
    ['skipFrames beyond the stack', { skipFrames: 10_000 }],
  ])('%s with a throwing onError: still reported, never thrown', async (_label, exceptionOptions) => {
    const onError = vi.fn(() => {
      throw new Error('the error sink failed');
    });
    const { client, types } = setup({ onError });
    const error = new Error('options warned');
    await expect(client.logException(error, exceptionOptions)).resolves.toEqual({ ok: true });
    expect(onError).toHaveBeenCalled();
    expect(types()).toEqual(['error']);
  });

  it('a duplicate logException does not spend a rate-limit token', async () => {
    const { client, types } = setup({ captureRateLimit: { limit: 2, windowMs: 60_000 } });
    const error = new Error('once');
    await client.logException(error);
    expect(await client.logException(error)).toEqual({ ok: false });
    expect(await client.logException(new Error('second distinct'))).toEqual({ ok: true });
    expect(types()).toEqual(['error', 'error']);
  });
});

// A plain logException (the app's own `catch { logException(e); throw e }`) cannot know the error will escape. When a
// crash detector then meets the SAME object while that report is still unread, the one report is UPGRADED to the
// crash it turned out to be. When the report has already been read, the detector's crash is filed as well: a crash
// is never lost to the dedup.
function built(options: { before?: (request: ReportingRequest) => ReportingRequest | null } = {}) {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const markerTypes: string[] = []; // read AT put time: the marker may share objects with the live report
  const put = vi.fn<(marker: ReportMarker) => void>((marker) => {
    markerTypes.push(marker.request.report.type);
  });
  const store: ReportMarkerStore = { put, list: () => [], remove: vi.fn() };
  let sink: ((request: ReportingRequest) => void) | undefined;
  const client = createClient({
    uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
    appToken: 'tok',
    getEnvironment: () => ({
      platform: { type: 'web', version: '1' },
      runtime: { type: 'web', version: '' },
      sdk: { version: '0', type: 'javascript' },
    }),
    reportMarkers: { store, generation: 1 },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
  });
  if (options.before !== undefined) {
    client.setReportHandler({ before: options.before });
  }
  client.addDetectionProvider({
    name: 'global-error',
    start: (_c, submit) => {
      sink = submit;
    },
    stop: () => {},
  });
  client.launch();
  const detect = (thrown: unknown, type: 'crash' | 'error' = 'crash'): void =>
    sink?.(createReportingRequest({ source: { type, mechanism: 'uncaught' }, thrown }));
  interface Uploaded {
    type?: string;
    severity?: number;
    source?: unknown;
  }
  const uploaded = (): Uploaded[] =>
    enqueue.mock.calls.map(([bundle]) => (bundle as IdentifiedBundle).request as Uploaded);
  return { client, detect, enqueue, put, markerTypes, uploaded };
}

describe('createClient — a crash detector upgrades the unread logException report of the same object', () => {
  it('in the same turn: one report, now a crash (source, crash severity), and its marker rewritten', async () => {
    const { client, detect, put, markerTypes, uploaded } = built();
    const error = new Error('caught, logged, rethrown');
    const result = client.logException(error);
    detect(error); // the rethrow reaches the detector before assembly has read the report
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'crash',
        severity: Severity.Blocker,
        source: { type: 'crash', mechanism: 'uncaught' },
      }),
    ]);
    expect(markerTypes).toEqual(['error', 'crash']);
    expect(put.mock.calls[1]?.[0].request.id).toBe(put.mock.calls[0]?.[0].request.id); // same incident
  });

  it('flips crash.json handled to false', async () => {
    const { client, detect, enqueue } = built();
    const error = new Error('handled flag');
    const result = client.logException(error);
    detect(error);
    await result;
    const bundle = enqueue.mock.calls[0]?.[0] as IdentifiedBundle;
    const files = unzipSync(bundle.body as Uint8Array);
    const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as CrashJson;
    expect(crash.handled).toBe(false);
  });

  it('keeps an explicit severity', async () => {
    const { client, detect, uploaded } = built();
    const error = new Error('explicit');
    const result = client.logException(error, { severity: 'low' });
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', severity: Severity.VeryLow }),
    ]);
  });

  it('without a crash detector the report keeps the error severity default', async () => {
    const { client, uploaded } = built();
    await client.logException(new Error('just logged'));
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'error', severity: Severity.High }),
    ]);
  });

  it('a non-crash detector (unhandled rejection) neither upgrades nor files a second report', async () => {
    const { client, detect, uploaded, markerTypes } = built();
    const error = new Error('rejected after logging');
    const result = client.logException(error);
    detect(error, 'error');
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
    expect(markerTypes).toEqual(['error']);
  });

  it('upgrades the request actually submitted, also when a handler replaced it', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => ({ ...request, report: { ...request.report } }),
    });
    const error = new Error('replaced');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);
  });

  it('a report that already is a crash (uncaught: true) needs no upgrade and no second report', async () => {
    const { client, detect, uploaded, markerTypes } = built();
    const error = new Error('rethrown by a wrapper that said so');
    const result = asInternalClient(client).logException(error, { uncaught: true });
    detect(error);
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);
    expect(markerTypes).toEqual(['crash']);
  });

  it('TOO LATE (assembly already read the report): the crash is filed as well, never lost', async () => {
    const { client, detect, uploaded, markerTypes } = built();
    const error = new Error('rethrown much later');
    await client.logException(error);
    detect(error);
    await client.flush();
    expect(uploaded().map((request) => request.type)).toEqual(['error', 'crash']);
    expect(markerTypes).toEqual(['error', 'crash']); // two incidents; the shipped error's marker was not rewritten
  });

  it('a report a handler froze cannot be upgraded: the crash is filed as well', async () => {
    const { client, detect, uploaded } = built({
      before: (request) =>
        Object.freeze({ ...request, report: Object.freeze({ ...request.report }) }),
    });
    const error = new Error('frozen report');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(uploaded().map((request) => request.type)).toEqual(['error', 'crash']);
  });
});

// Electron renderer / WebView inject a pipeline that may SERIALIZE the request the moment `report()` is called, so a
// logException report handed to one counts as read at once: an upgrade could no longer reach what was sent.
describe('createClient — an injected pipeline: the report is read at hand-off', () => {
  it('the detector crash is filed as well (the sent error is not mutated after hand-off)', () => {
    const { client, detect, types, report } = setup();
    const error = new Error('caught, logged, rethrown in a renderer');
    void client.logException(error);
    const sent = report.mock.calls[0]?.[0] as ReportingRequest;
    detect(error);
    expect(types()).toEqual(['error', 'crash']);
    expect(sent.report.type).toBe('error');
    expect((sent.report.crash as CrashJson).handled).toBe(true);
  });
});

describe('createClient — the instance dedup is bounded to one propagation window', () => {
  it('the SAME object thrown again after the window is a new occurrence, reported again', async () => {
    const { detect, types, advance } = setup();
    const singleton = new Error('module-level, thrown every time');
    detect(singleton, 'error');
    advance(INSTANCE_DEDUP_WINDOW_MS);
    detect(singleton, 'error'); // still the same propagation
    advance(1);
    detect(singleton, 'error'); // a later occurrence
    expect(types()).toEqual(['error', 'error']);
  });

  it('logException of a reused object after the window is reported again', async () => {
    const { client, advance, types } = setup();
    const singleton = new Error('reused');
    await client.logException(singleton);
    advance(INSTANCE_DEDUP_WINDOW_MS + 1);
    expect(await client.logException(singleton)).toEqual({ ok: true });
    expect(types()).toEqual(['error', 'error']);
  });
});
