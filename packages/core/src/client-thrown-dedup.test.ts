import { BugseeOption, Severity } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { asInternalClient, createClient } from './client';
import type { CaptureStore, DetectionProvider } from './contracts';
import type { CrashJson } from './crash';
import { checkOrSetAlreadyCaught, INSTANCE_DEDUP_WINDOW_MS } from './dedup';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import { createMemoryCaptureStore } from './memory-capture-store';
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
    isEnabled?: (option: string) => boolean;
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

  it('logException({ uncaught: true }) honours detectCrashes: false — the handled error shape, not a crash', async () => {
    const { client, last } = setup({ isEnabled: (option) => option !== BugseeOption.DetectCrash });
    await asInternalClient(client).logException(new Error('crash detection off'), {
      mechanism: 'uncaught',
      uncaught: true,
    });
    expect(last().source).toEqual({ type: 'error', mechanism: 'uncaught' });
    expect(last().report.type).toBe('error');
    expect((last().report.crash as CrashJson).handled).toBe(true);
  });

  it('logException({ uncaught: true }) with an option gate that throws: reported as the handled error', async () => {
    const onError = vi.fn();
    const { client, last } = setup({
      onError,
      isEnabled: (option) => {
        if (option === BugseeOption.DetectCrash) throw new Error('gate broke');
        return true;
      },
    });
    await asInternalClient(client).logException(new Error('gate'), { uncaught: true });
    expect(last().report.type).toBe('error');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'gate broke' }));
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

  it("an object another client claimed (a relaunch) is not a veto here: this client's crash is filed", () => {
    const first = setup();
    const error = new Error('logged by the previous client');
    void first.client.logException(error);
    const second = setup();
    second.detect(error);
    expect(second.types()).toEqual(['crash']);
  });

  it("an object another client claimed is not a dedup hit for this client's REJECTION detector either", () => {
    const first = setup();
    const error = new Error('rejected after the previous client logged it');
    void first.client.logException(error);
    const second = setup();
    second.detect(error, 'error');
    expect(second.types()).toEqual(['error']);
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
function built(
  options: {
    before?: (request: ReportingRequest) => ReportingRequest | null;
    captureStore?: CaptureStore;
    onError?: (error: unknown) => void;
    putThrows?: boolean;
    gate?: Promise<void>;
  } = {},
) {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => {
    await options.gate;
    return { ok: true };
  });
  const markerTypes: string[] = []; // read AT put time: the marker may share objects with the live report
  const put = vi.fn<(marker: ReportMarker) => void>((marker) => {
    markerTypes.push(marker.request.report.type);
    if (options.putThrows === true) {
      throw new Error('marker write failed (ENOSPC)');
    }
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
    ...(options.captureStore !== undefined ? { captureStore: options.captureStore } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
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
  const crashJsonOf = (index: number): CrashJson => {
    const bundle = enqueue.mock.calls[index]?.[0] as IdentifiedBundle;
    const files = unzipSync(bundle.body as Uint8Array);
    return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as CrashJson;
  };
  return { client, detect, enqueue, put, markerTypes, uploaded, crashJsonOf };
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
    // the copy keeps the default severity's provenance: the crash default, not the error one
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', severity: Severity.Blocker }),
    ]);
  });

  it('an explicit severity equal to the error default is still explicit: kept by the upgrade', async () => {
    const { client, detect, uploaded } = built();
    const error = new Error('explicit high');
    const result = client.logException(error, { severity: 'high' });
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', severity: Severity.High }),
    ]);
  });

  it('a severity the handler chose on its copy is kept by the upgrade', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => ({ ...request, report: { ...request.report, severity: 'medium' } }),
    });
    const error = new Error('handler severity');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', severity: Severity.Medium }),
    ]);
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

  it('TOO LATE, then the same object detected again: the filed crash is the one report, no third', async () => {
    const { client, detect, uploaded } = built();
    const error = new Error('rethrown late, seen twice');
    await client.logException(error);
    detect(error);
    detect(error);
    await client.flush();
    expect(uploaded().map((request) => request.type)).toEqual(['error', 'crash']);
  });

  it('a marker write that throws AND a throwing onError still cost nothing: the report reaches the pipeline', async () => {
    const onError = vi.fn(() => {
      throw new Error('host onError throws too');
    });
    const { client, detect, uploaded } = built({ onError, putThrows: true });
    const error = new Error('logged on a read-only disk, rethrown');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(onError).toHaveBeenCalled();
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', source: { type: 'crash', mechanism: 'uncaught' } }),
    ]);
  });

  it('a report the pipeline REFUSED (queue full) is never upgraded: the crash detector files its own crash', async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { client, detect, uploaded } = built({ gate });
    for (let i = 0; i < 101; i += 1) {
      detect(new Error(`filling the queue ${i}`), 'error'); // one assembling (held at the gate) + 100 queued
    }
    const refused = new Error('refused by the full queue');
    detect(refused, 'error');
    for (let i = 0; i < 10; i += 1) await Promise.resolve(); // the refusal settles
    open();
    await client.flush();
    expect(uploaded()).toHaveLength(101);
    detect(refused); // the same object, now thrown as a crash
    await client.flush();
    expect(uploaded()).toHaveLength(102); // exactly one more report: the crash, not an upgraded error
    expect(uploaded().at(-1)).toEqual(
      expect.objectContaining({
        type: 'crash',
        source: { type: 'crash', mechanism: 'uncaught' },
      }),
    );
  });

  it('an in-place, type-gated severity the handler chose for the error survives the upgrade', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type === 'error') {
          request.report.severity = 'medium';
        }
        return request;
      },
    });
    const error = new Error('medium in place');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', severity: Severity.Medium }),
    ]);
  });

  it('a crash handler that pushes a label and then vetoes leaves the pending error untouched', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type !== 'crash') return request;
        request.report.labels.push('crash-only');
        request.report.attributes.crashOnly = true;
        return null;
      },
    });
    const error = new Error('pushed then vetoed');
    const result = client.logException(error, { labels: ['boundary'] });
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        labels: ['boundary'],
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
  });

  it('a crash handler that sets an attribute and then vetoes: the pending error does not carry it', async () => {
    const { client, detect } = built();
    let shipped: Record<string, unknown> | undefined;
    client.setReportHandler({
      before: (request) => {
        if (request.report.type !== 'crash') return request;
        request.report.attributes.crashOnly = true;
        return null;
      },
      after: (request) => {
        shipped = { ...request.report.attributes };
      },
    });
    const error = new Error('attribute then vetoed');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(shipped).toEqual({});
  });

  it('a refused upgrade removes a field the accepted copy ADDED (not left behind as undefined)', async () => {
    const { client, detect } = built();
    let keys: string[] | undefined;
    client.setReportHandler({
      before: (request) =>
        request.report.type === 'crash'
          ? { ...request, report: { ...request.report, email: 'crash@example.test' } }
          : Object.freeze({ ...request }), // the request is frozen: adopting `source` is refused, after `email`
      after: (request) => {
        if (request.report.type === 'error') {
          keys = Object.keys(request.report); // the restored error, not the crash filed beside it
        }
      },
    });
    const error = new Error('added then refused');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(keys).toBeDefined();
    expect(keys).not.toContain('email');
  });

  it('a refused upgrade restores a field the accepted copy DROPPED', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type !== 'crash') {
          return Object.freeze({ ...request }); // the request is frozen: adopting `source` is refused, after the drop
        }
        const { description: _dropped, ...rest } = request.report;
        return { ...request, report: rest };
      },
    });
    const error = new Error('dropped then refused');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(uploaded()[0]).toEqual(
      expect.objectContaining({
        type: 'error',
        description: expect.stringContaining('dropped then refused'),
      }),
    );
  });

  it('a crash detection NESTED in the crash filters cannot commit an upgrade the outer decision vetoes', async () => {
    let detectNested: (() => void) | undefined;
    let calls = 0;
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type !== 'crash') return request;
        calls += 1;
        detectNested?.(); // the same object, detected again while this decision is open
        return null; // ...and the outer decision vetoes the crash
      },
    });
    const error = new Error('nested detection');
    detectNested = () => {
      detect(error);
      detect(error); // twice: the open decision stays guarded after the first nested call returns
    };
    const result = client.logException(error);
    detect(error);
    await result;
    expect(calls).toBe(1); // the nested detection did not run the filters again
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
  });

  it('once a decision closes, a LATER detection of the object gets its own decision', async () => {
    let vetoes = 1;
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type !== 'crash') return request;
        if (vetoes > 0) {
          vetoes -= 1;
          return null; // the first crash decision vetoes
        }
        return request; // the next one accepts
      },
    });
    const error = new Error('vetoed once, then accepted');
    const result = client.logException(error);
    detect(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);
  });

  it('a field the error-time handler made NON-ENUMERABLE is still scrubbed by a crash-time drop', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type !== 'crash') {
          Object.defineProperty(request.report, 'description', {
            value: 'secret details',
            enumerable: false,
            configurable: true,
            writable: true,
          });
          return request;
        }
        const { description: _dropped, ...rest } = request.report;
        return { ...request, report: rest };
      },
    });
    const error = new Error('hidden description');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);
    expect(uploaded()[0]).not.toHaveProperty('description');
  });

  it('a NON-ENUMERABLE field the crash-time handler keeps still ships with the crash', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type === 'error') {
          Object.defineProperty(request.report, 'description', {
            value: 'kept details',
            enumerable: false,
            configurable: true,
            writable: true,
          });
        }
        return request;
      },
    });
    const error = new Error('hidden but kept');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', description: 'kept details' }),
    ]);
  });

  it('a crash handler that freezes the report it was given and vetoes: the error still ships as the error', async () => {
    const { client, detect, uploaded, crashJsonOf } = built({
      before: (request) => {
        if (request.report.type !== 'crash') return request;
        Object.freeze(request.report);
        return null;
      },
    });
    const error = new Error('frozen then vetoed');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'error' })]);
    expect(crashJsonOf(0).handled).toBe(true);
  });

  it('a read-only, UNCHANGED field (id) neither blocks an accepted upgrade nor a veto', async () => {
    const readOnlyId = (request: ReportingRequest): ReportingRequest => {
      if (request.report.type === 'error') {
        Object.defineProperty(request.report, 'id', { value: request.report.id, writable: false });
      }
      return request;
    };
    const accepted = built({ before: readOnlyId });
    const error = new Error('read-only id, accepted');
    const result = accepted.client.logException(error);
    accepted.detect(error);
    await result;
    expect(accepted.uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);

    const vetoed = built({
      before: (request) => (request.report.type === 'crash' ? null : readOnlyId(request)),
    });
    const other = new Error('read-only id, vetoed');
    const second = vetoed.client.logException(other);
    vetoed.detect(other);
    await second;
    expect(vetoed.uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
    expect(vetoed.crashJsonOf(0).handled).toBe(true);
  });

  it("the handler whose before accepted the crash is the one whose after runs (the error's handler's does not)", async () => {
    const { client, detect } = built();
    const afterA = vi.fn();
    const afterB = vi.fn();
    client.setReportHandler({ before: (request) => request, after: afterA });
    const error = new Error('handler replaced before the rethrow');
    const result = client.logException(error);
    client.setReportHandler({ before: (request) => request, after: afterB });
    detect(error);
    await result;
    expect(afterA).not.toHaveBeenCalled();
    expect(afterB).toHaveBeenCalledTimes(1);
    expect((afterB.mock.calls[0]?.[0] as ReportingRequest).report.type).toBe('crash');
  });

  it('a replacing handler WITHOUT after: no after runs for the upgraded crash', async () => {
    const { client, detect } = built();
    const afterA = vi.fn();
    client.setReportHandler({ before: (request) => request, after: afterA });
    const error = new Error('replaced by a handler without after');
    const result = client.logException(error);
    client.setReportHandler({ before: (request) => request });
    detect(error);
    await result;
    expect(afterA).not.toHaveBeenCalled();
  });

  it('a crash the before handler vetoes is not made by upgrading: the logged error stays as it was', async () => {
    const seen: string[] = []; // read AT call time: the upgrade restores the same object after a veto
    const before = vi.fn((request: ReportingRequest) => {
      seen.push(request.report.type);
      return request.report.type === 'crash' ? null : request;
    });
    const { client, detect, uploaded, markerTypes } = built({ before });
    const error = new Error('crashes are vetoed here');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
    expect(markerTypes).toEqual(['error']); // nothing rewritten
    expect(seen).toEqual(['error', 'crash']);
    expect(before).toHaveBeenCalledTimes(2);
  });

  it('a before handler that returns a scrubbed COPY of the crash: the copy is what ships', async () => {
    const { client, detect, uploaded } = built({
      before: (request) =>
        request.report.type === 'crash'
          ? { ...request, report: { ...request.report, labels: ['scrubbed'], summary: 'redacted' } }
          : request,
    });
    const error = new Error('contains a secret');
    const result = client.logException(error, { labels: ['boundary'] });
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'crash',
        summary: 'redacted',
        labels: ['scrubbed'],
        source: { type: 'crash', mechanism: 'uncaught' },
      }),
    ]);
  });

  it('a field the crash-time copy leaves out is removed from the shipped report', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type !== 'crash') {
          return { ...request, report: { ...request.report, description: 'secret details' } };
        }
        const { description: _dropped, ...rest } = request.report;
        return { ...request, report: rest };
      },
    });
    const error = new Error('description dropped for crashes');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);
    expect(uploaded()[0]).not.toHaveProperty('description');
  });

  it('a before handler that copies the crash request with its own source: that source ships', async () => {
    const { client, detect, uploaded } = built({
      before: (request) =>
        request.report.type === 'crash'
          ? { ...request, source: { ...request.source, mechanism: 'console-error' } }
          : request,
    });
    const error = new Error('source replaced');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'crash',
        source: { type: 'crash', mechanism: 'console-error' },
      }),
    ]);
  });

  it('a veto after the handler ADDED a field in place: the restored error does not keep it', async () => {
    const { client, detect, uploaded } = built({
      before: (request) => {
        if (request.report.type !== 'crash') return request;
        request.report.email = 'crash-only@example.test';
        return null;
      },
    });
    const error = new Error('added then vetoed');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'error' })]);
    expect(uploaded()[0]).not.toHaveProperty('email');
  });

  it('without the crash-time drop the description ships (control for the test above)', async () => {
    const { client, detect, uploaded } = built({
      before: (request) =>
        request.report.type !== 'crash'
          ? { ...request, report: { ...request.report, description: 'secret details' } }
          : request,
    });
    const error = new Error('description kept');
    const result = client.logException(error);
    detect(error);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', description: 'secret details' }),
    ]);
  });

  it('an ignore rule sees what logException set (labels) on the crash it would drop', async () => {
    const { client, detect, uploaded } = built();
    client.setReportHandler({
      ignore: (request) =>
        request.report.type === 'crash' && (request.report.labels ?? []).includes('boundary'),
    });
    const error = new Error('labelled at the boundary');
    const result = client.logException(error, { labels: ['boundary'] });
    detect(error);
    await result;
    await client.flush();
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'error', labels: ['boundary'] })]);
  });

  it('a crash an ignore rule drops is not made by upgrading: the logged error stays as it was', async () => {
    const { client, detect, uploaded } = built();
    const seen: string[] = []; // read AT call time: the upgrade restores the same object after the drop
    const ignore = vi.fn((request: ReportingRequest) => {
      seen.push(request.source.type);
      return request.report.type === 'crash';
    });
    client.setReportHandler({ ignore });
    const error = new Error('crashes are ignored here');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
    // asked once per report: the error at entry, then the crash the upgrade would make (not again by the sink)
    expect(seen).toEqual(['error', 'crash']);
  });

  it('an assembly that FAILED shipped nothing: the crash detector files its own crash', async () => {
    const store = createMemoryCaptureStore();
    const snapshot = store.snapshot.bind(store);
    let failures = 1;
    store.snapshot = (...args) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('snapshot failed');
      }
      return snapshot(...args);
    };
    const { client, detect, uploaded } = built({ captureStore: store });
    const error = new Error('logged, assembly failed, rethrown');
    expect(await client.logException(error)).toEqual(expect.objectContaining({ ok: false }));
    detect(error);
    await client.flush();
    expect(uploaded()).toEqual([
      expect.objectContaining({ type: 'crash', source: { type: 'crash', mechanism: 'uncaught' } }),
    ]);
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

  it('all or nothing: a request a handler froze (its report writable) is left exactly as it was', async () => {
    const { client, detect, uploaded, crashJsonOf } = built({
      before: (request) => Object.freeze({ ...request, report: { ...request.report } }),
    });
    const error = new Error('frozen request, writable report');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        severity: Severity.High,
        source: { type: 'error', mechanism: 'programmatic' },
      }),
      expect.objectContaining({ type: 'crash', source: { type: 'crash', mechanism: 'uncaught' } }),
    ]);
    expect(crashJsonOf(0).handled).toBe(true); // the shipped error is still a handled one
  });

  it('a frozen crash.json does not block the upgrade: the crash carries its own copy, handled false', async () => {
    const { client, detect, uploaded, crashJsonOf } = built({
      before: (request) => ({
        ...request,
        report: {
          ...request.report,
          crash: Object.freeze({ ...(request.report.crash as CrashJson) }),
        },
      }),
    });
    const error = new Error('frozen crash.json');
    const result = client.logException(error);
    detect(error);
    await result;
    await client.flush();
    expect(uploaded().map((request) => request.type)).toEqual(['crash']);
    expect(crashJsonOf(0).handled).toBe(false);
  });
});

// A detector's own report of an object is remembered too, so a crash of that object reaching another detector later
// upgrades it (a rejection that turned out to be a crash) instead of being dropped by the dedup.
describe('createClient — a crash after a detector already reported the object', () => {
  it('an unread rejection report is upgraded to the crash: one report', async () => {
    const { client, detect, uploaded } = built();
    const error = new Error('rejected, then thrown');
    detect(error, 'error');
    detect(error);
    await client.flush();
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'crash',
        severity: Severity.Blocker,
        source: { type: 'crash', mechanism: 'uncaught' },
      }),
    ]);
  });

  it('a rejection report already read: the crash is filed as well', async () => {
    const { client, detect, uploaded } = built();
    const error = new Error('rejected, read, then thrown');
    detect(error, 'error');
    await client.flush();
    detect(error);
    await client.flush();
    expect(uploaded().map((request) => request.type)).toEqual(['error', 'crash']);
  });

  it('a crash reported by a detector stays the one report when another crash detector meets it', async () => {
    const { client, detect, uploaded } = built();
    const error = new Error('two crash detectors');
    detect(error);
    detect(error);
    await client.flush();
    expect(uploaded().map((request) => request.type)).toEqual(['crash']);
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
  it('a vetoed logException of a reused object does not let an OLD occurrence report file a crash behind the veto', async () => {
    const { client, detect, types, advance } = setup();
    const error = new Error('reused singleton');
    await client.logException(error); // occurrence 1: filed (and read at hand-off)
    advance(INSTANCE_DEDUP_WINDOW_MS + 1);
    client.setReportHandler({
      before: (request) => (request.report.type === 'error' ? null : request),
    });
    await client.logException(error); // occurrence 2: vetoed, but still takes the object
    detect(error); // its rethrow
    expect(types()).toEqual(['error']);
  });

  it('a vetoed detection of a reused object does not let an OLD occurrence report file a crash behind the veto', () => {
    const { client, detect, types, advance } = setup();
    const error = new Error('reused rejection reason');
    detect(error, 'error'); // occurrence 1: filed
    advance(INSTANCE_DEDUP_WINDOW_MS + 1);
    client.setReportHandler({
      before: (request) => (request.report.type === 'error' ? null : request),
    });
    detect(error, 'error'); // occurrence 2: vetoed, but still takes the object
    detect(error); // a crash of occurrence 2
    expect(types()).toEqual(['error']);
  });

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
