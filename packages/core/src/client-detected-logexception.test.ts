import { describe, expect, it, vi } from 'vitest';
import { asInternalClient, createClient } from './client';
import type { DetectionProvider } from './contracts';
import { exemptFromFloodControl } from './detected-report-limiter';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import { createReportingRequest, type ReportingRequest } from './reporting';
import type { UploadPipeline } from './transport';
import type { TriggerPipeline } from './trigger-pipeline';

// A `logException` the SDK or an adapter makes (`detected: true`: a framework error hook, a server adapter's request error) is a DETECTED
// report: it is flood-controlled like a window `error`, and the window `error` of the same thrown object (a rethrow) is the same
// incident, never a second report charged or free. The application's own `logException` stays its data: uncapped.

const LIMITS = {
  perSignature: 2,
  perSignatureWindowMs: 1e9,
  maxReports: 1000,
  maxReportsWindowMs: 1e9,
};
const DETECTED = { mechanism: 'uncaught', detected: true } as const;

function setup(
  options: {
    accepts?: () => boolean;
    limit?: typeof LIMITS | false;
    captureRateLimit?: { limit: number; windowMs: number };
  } = {},
) {
  let now = 0;
  const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
  const errors: unknown[] = [];
  let sink: ((request: ReportingRequest) => unknown) | undefined;
  const client = createClient({
    triggerPipeline: {
      report,
      ...(options.accepts !== undefined ? { accepts: options.accepts } : {}),
    } as TriggerPipeline,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    clock: { wallNow: () => now, monotonicNow: () => now },
    onError: (error) => errors.push(error),
    ...(options.captureRateLimit !== undefined
      ? { captureRateLimit: options.captureRateLimit }
      : {}),
    detectedReportLimit: (options.limit === undefined ? LIMITS : options.limit) as never,
  });
  const provider: DetectionProvider = {
    name: 'global-error',
    start: (_client, submit) => {
      sink = submit;
    },
    stop: () => {},
  };
  client.addDetectionProvider(provider);
  client.launch();
  const internal = asInternalClient(client);
  /** The `uncaughtException` of a thrown object on Node: a CRASH (a page's window `error` is `pageError`, an unhandled error). */
  const uncaughtCrash = (thrown: unknown, exempt = false): unknown => {
    const request = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      thrown,
    });
    return sink?.(exempt ? exemptFromFloodControl(request) : request);
  };
  /** The window `error` of a thrown object in a PAGE (#659): an unhandled error, the same `error` type an adapter's report has. */
  const pageError = (thrown: unknown): unknown =>
    sink?.(createReportingRequest({ source: { type: 'error', mechanism: 'uncaught' }, thrown }));
  const sinkOf = (
    thrown: unknown,
    type: 'crash' | 'error',
    crash?: ReportingRequest['report']['crash'],
  ): unknown =>
    sink?.(
      createReportingRequest({
        source: { type, mechanism: 'unhandledrejection' },
        thrown,
        ...(crash !== undefined ? { crash } : {}),
      }),
    );
  const types = (): string[] =>
    report.mock.calls.map((c) => (c[0] as ReportingRequest).source.type);
  const sent = (index: number): ReportingRequest =>
    report.mock.calls[index]?.[0] as ReportingRequest;
  /** The same fault, thrown again (same name, reason and throw site: one signature). */
  const fault = (): Error => new Error('the same fault');
  const advance = (ms: number): void => {
    now += ms;
  };
  return {
    client,
    internal,
    uncaughtCrash,
    pageError,
    sinkOf,
    report,
    types,
    sent,
    errors,
    fault,
    advance,
  };
}

/** A client with the REAL trigger pipeline (reports are unread until the turn ends, so a rethrow's window error may still upgrade). */
function setupReal() {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const errors: unknown[] = [];
  let sink: ((request: ReportingRequest) => unknown) | undefined;
  const client = createClient({
    uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
    appToken: 'tok',
    getEnvironment: () => ({
      platform: { type: 'web', version: '1' },
      runtime: { type: 'web', version: '' },
      sdk: { version: '0', type: 'javascript' },
    }),
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    clock: { wallNow: () => 0, monotonicNow: () => 0 },
    onError: (error) => errors.push(error),
    detectedReportLimit: LIMITS,
  });
  client.addDetectionProvider({
    name: 'global-error',
    start: (_c, submit) => {
      sink = submit;
    },
    stop: () => {},
  });
  client.launch();
  const internal = asInternalClient(client);
  const uncaughtCrash = (thrown: unknown): unknown =>
    sink?.(createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' }, thrown }));
  const uploaded = (): string[] =>
    enqueue.mock.calls.map(
      ([bundle]) => ((bundle as IdentifiedBundle).request as { type: string }).type,
    );
  return { client, internal, uncaughtCrash, uploaded, errors };
}

describe('createClient: a detected logException is flood-controlled', () => {
  it('caps a catch-log-rethrow loop at the per-signature budget (the window error upgrades, never a second report)', async () => {
    const { internal, uncaughtCrash, uploaded, errors } = setupReal();
    const results: Array<Promise<unknown>> = [];
    for (let i = 0; i < 6; i += 1) {
      const error = new Error('the same fault');
      results.push(internal.logException(error, DETECTED));
      uncaughtCrash(error); // the rethrow reaching the page, in the same turn
    }
    await Promise.all(results);
    expect(uploaded()).toEqual(['crash', 'crash']); // 2 of 6: the upgraded reports; the rest dropped, not re-filed by the rethrow
    expect(errors).toHaveLength(1); // told once
    expect((errors[0] as Error).message).toMatch(/flood control/);
  });

  it('a window error of a DROPPED detected report is final and quiet (one incident, one drop)', async () => {
    const { internal, uncaughtCrash, report, fault } = setup();
    for (let i = 0; i < 2; i += 1) await internal.logException(fault(), DETECTED);
    const dropped = fault();
    expect(await internal.logException(dropped, DETECTED)).toEqual({ ok: false });
    expect(uncaughtCrash(dropped)).toBe(true);
    expect(report).toHaveBeenCalledTimes(2);
  });

  // #659: in a page the window `error` is an `error` (not a crash), the same type and signature as the detected report that was dropped.
  it('a page window error (an unhandled ERROR) of a DROPPED detected report is quiet too: one incident, one drop, not counted twice', async () => {
    const { internal, pageError, report, fault } = setup();
    for (let i = 0; i < 2; i += 1) await internal.logException(fault(), DETECTED);
    const dropped = fault();
    expect(await internal.logException(dropped, DETECTED)).toEqual({ ok: false });
    expect(pageError(dropped)).toBe(true); // final: not judged (and dropped, and counted) again
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('notes what was dropped on the next detected report sent (the Not sent convention)', async () => {
    const { internal, sent, report, fault } = setup();
    for (let i = 0; i < 4; i += 1) await internal.logException(fault(), DETECTED);
    expect(report).toHaveBeenCalledTimes(2);
    await internal.logException(new RangeError('another fault'), DETECTED);
    expect(sent(2).report.description).toMatch(
      /Not sent \(flood control\): 2 detected reports since the previous detected report sent/,
    );
  });

  it("leaves the application's own logException uncapped (it is the application's data)", async () => {
    const { client, internal, types, fault } = setup();
    for (let i = 0; i < 6; i += 1) {
      await client.logException(fault());
      await internal.logException(fault(), { mechanism: 'uncaught' }); // no `detected`: an explicit call
    }
    expect(types()).toHaveLength(12);
  });

  it('the public logException cannot opt in: `detected` is stripped there (no flood note on its report)', async () => {
    const { client, internal, sent, types, fault } = setup();
    for (let i = 0; i < 4; i += 1) await internal.logException(fault(), DETECTED); // 2 sent, 2 dropped
    await client.logException(new RangeError('explicit'), { detected: true } as never);
    expect(types()).toHaveLength(3);
    expect(sent(2).report.description ?? '').not.toMatch(/Not sent/); // an opted-in report would carry the note
  });

  it('`detected: false` is an explicit call: uncapped', async () => {
    const { internal, types, fault } = setup();
    for (let i = 0; i < 5; i += 1) {
      await internal.logException(fault(), { mechanism: 'uncaught', detected: false });
    }
    expect(types()).toHaveLength(5);
  });

  it("the application's own logException of a dropped incident is its data: filed (review on #346)", async () => {
    const { client, internal, report, fault } = setup();
    for (let i = 0; i < 2; i += 1) await internal.logException(fault(), DETECTED);
    const dropped = fault();
    await internal.logException(dropped, DETECTED); // dropped
    expect(report).toHaveBeenCalledTimes(2);
    expect(await client.logException(dropped)).toEqual({ ok: true });
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('a dropped incident stays quiet for the window error, except the report flood control exempts (the fatal one)', async () => {
    const { internal, uncaughtCrash, report, types, fault } = setup();
    for (let i = 0; i < 2; i += 1) await internal.logException(fault(), DETECTED);
    const quiet = fault();
    await internal.logException(quiet, DETECTED); // dropped
    expect(uncaughtCrash(quiet)).toBe(true); // quiet
    expect(report).toHaveBeenCalledTimes(2);
    const fatal = fault();
    await internal.logException(fatal, DETECTED); // dropped
    uncaughtCrash(fatal, true); // the first report that ends the process: exempt, so filed
    expect(report).toHaveBeenCalledTimes(3);
    expect(types().at(-1)).toBe('crash');
  });

  it("the application's own veto of a crash stays quiet even for an exempt report (only a flood drop yields)", async () => {
    const { client, uncaughtCrash, report, fault } = setup();
    let first = true;
    client.setReportHandler({
      before: (request) => {
        const veto = first && request.report.type === 'crash';
        first = false;
        return veto ? null : request;
      },
    });
    const error = fault();
    uncaughtCrash(error); // vetoed by before, once
    expect(uncaughtCrash(error, true)).toBe(true); // still quiet behind that veto
    expect(report).not.toHaveBeenCalled();
  });

  it('a rejection of a dropped incident that is dropped too does not lift the veto: its crash stays quiet (review on #361)', async () => {
    const { internal, uncaughtCrash, sinkOf, report, fault } = setup();
    for (let i = 0; i < 2; i += 1) await internal.logException(fault(), DETECTED);
    const dropped = fault();
    await internal.logException(dropped, DETECTED); // dropped: the object is vetoed for its crash
    const { crash } = (report.mock.calls[0]?.[0] as ReportingRequest).report;
    expect(sinkOf(dropped, 'error', crash)).toBe(false); // its rejection, of the same signature: flood control drops it as well
    expect(uncaughtCrash(dropped)).toBe(true); // the crash is still quiet
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("an application veto merged into a flood drop keeps the drop's exemption for the fatal report (review on #361)", async () => {
    const { client, internal, uncaughtCrash, report, fault } = setup();
    const CRASH = { ...DETECTED, uncaught: true } as const;
    for (let i = 0; i < 2; i += 1) await internal.logException(fault(), CRASH);
    const dropped = fault();
    await internal.logException(dropped, CRASH); // dropped: the flood veto of its crash
    client.setReportHandler({ before: () => null });
    await internal.logException(dropped, DETECTED); // an error report of it, vetoed by the application: merged into the flood veto
    expect(report).toHaveBeenCalledTimes(2);
    client.setReportHandler({});
    uncaughtCrash(dropped, true); // the first report that ends the process
    expect(report).toHaveBeenCalledTimes(3); // still exempt, so filed
  });

  it("a flood drop merges into the application's earlier veto of the object, never replacing it (review on #361)", async () => {
    const { client, internal, uncaughtCrash, sinkOf, report, fault } = setup();
    const CRASH = { ...DETECTED, uncaught: true } as const;
    let veto = true;
    client.setReportHandler({ before: (request) => (veto ? null : request) });
    const error = fault();
    await internal.logException(error, DETECTED); // an error report, vetoed by before (budget free): the veto of the error type
    veto = false;
    for (let i = 0; i < 2; i += 1) await internal.logException(fault(), CRASH); // the crash budget is spent
    await internal.logException(error, CRASH); // a crash report of the object: dropped by flood control, merged into its veto
    expect(report).toHaveBeenCalledTimes(2); // the object's crash report is the third: dropped
    const { crash } = (report.mock.calls[0]?.[0] as ReportingRequest).report;
    expect(sinkOf(error, 'error', crash)).toBe(true); // the application's veto of the error type survives
    uncaughtCrash(error, true); // the first report that ends the process
    expect(report).toHaveBeenCalledTimes(3); // the drop's exemption of it is there: filed
  });

  it('a before that vetoes only the error type does not silence the crash of the same object', async () => {
    const { client, internal, uncaughtCrash, uploaded } = setupReal();
    client.setReportHandler({
      before: (request) => (request.report.type === 'error' ? null : request),
    });
    const error = new Error('the same fault');
    expect(await internal.logException(error, DETECTED)).toEqual({ ok: false }); // vetoed: no flood drop
    uncaughtCrash(error); // its rethrow is a crash: filed through its own filters
    await client.flush(1000);
    expect(uploaded()).toEqual(['crash']);
  });

  it("adapter reports do not use up the application's own logException allowance (storm guard)", async () => {
    const { client, internal, report, fault } = setup({
      captureRateLimit: { limit: 3, windowMs: 1e9 },
    });
    for (let i = 0; i < 10; i += 1) await internal.logException(fault(), DETECTED); // 2 sent, 8 dropped
    for (let i = 0; i < 3; i += 1) {
      expect(await client.logException(fault())).toEqual({ ok: true });
    }
    expect(report).toHaveBeenCalledTimes(5);
  });

  it('a ceiling of 10x the storm guard bounds the work before flood control decides: beyond it, dropped, counted and noted', async () => {
    const { internal, report, errors, sent, fault, advance } = setup({
      captureRateLimit: { limit: 2, windowMs: 1000 },
    });
    for (let i = 0; i < 25; i += 1) await internal.logException(fault(), DETECTED); // 20 pass the ceiling: 2 sent, 18 flood drops; 5 ceiling drops
    expect(report).toHaveBeenCalledTimes(2);
    expect(errors.map(String).filter((e) => /storm ceiling/.test(e))).toHaveLength(1); // told once
    advance(1001);
    await internal.logException(new RangeError('another fault'), DETECTED);
    expect(sent(2).report.description ?? '').toMatch(
      /Not sent \(flood control\): 23 detected reports since the previous detected report sent/,
    );
  });

  it('the ceiling defaults to 10x the default guard (1000), so a plain flood never meets it', async () => {
    const { internal, errors, fault } = setup();
    for (let i = 0; i < 150; i += 1) await internal.logException(fault(), DETECTED);
    expect(errors.map(String).filter((e) => /storm ceiling/.test(e))).toEqual([]);
  });

  it('a flood of one adapter error never hides a different error in the same window (review on #361)', async () => {
    const { internal, report, sent, fault } = setup({
      captureRateLimit: { limit: 3, windowMs: 1e9 },
    });
    for (let i = 0; i < 20; i += 1) await internal.logException(fault(), DETECTED); // 2 sent, 18 dropped
    expect(report).toHaveBeenCalledTimes(2);
    await internal.logException(new RangeError('another fault'), DETECTED);
    expect(report).toHaveBeenCalledTimes(3);
    expect(sent(2).report.description ?? '').toMatch(
      /Not sent \(flood control\): 18 detected reports/,
    );
  });

  it('a detected report of a mechanism flood control does not limit keeps the application guard', async () => {
    const { internal, report, fault } = setup({ captureRateLimit: { limit: 3, windowMs: 1e9 } });
    for (let i = 0; i < 10; i += 1) {
      await internal.logException(fault(), { mechanism: 'programmatic', detected: true });
    }
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('a detected report with NO mechanism (default programmatic, not limited) shares the application guard', async () => {
    const { client, internal, report, fault } = setup({
      captureRateLimit: { limit: 3, windowMs: 1e9 },
    });
    for (let i = 0; i < 3; i += 1) await internal.logException(fault(), { detected: true });
    expect(await client.logException(fault())).toEqual({ ok: false }); // the shared allowance is used up
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('with flood control off an adapter report shares the application guard', async () => {
    const { client, internal, report, fault } = setup({
      limit: false,
      captureRateLimit: { limit: 3, windowMs: 1e9 },
    });
    for (let i = 0; i < 3; i += 1) await internal.logException(fault(), DETECTED);
    expect(await client.logException(fault())).toEqual({ ok: false });
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('with flood control off an adapter report keeps the storm guard', async () => {
    const { internal, report, fault } = setup({
      limit: false,
      captureRateLimit: { limit: 3, windowMs: 1e9 },
    });
    for (let i = 0; i < 10; i += 1) await internal.logException(fault(), DETECTED);
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('detected + uncaught (a rethrown handler error) is a crash and limited', async () => {
    const { internal, types, fault } = setup();
    for (let i = 0; i < 4; i += 1) {
      await internal.logException(fault(), { ...DETECTED, uncaught: true });
    }
    expect(types()).toEqual(['crash', 'crash']);
  });

  it('a window error that meets an ADMITTED detected report upgrades it without a second charge', async () => {
    const { internal, uncaughtCrash, uploaded } = setupReal();
    const error = new Error('the same fault');
    const first = internal.logException(error, DETECTED);
    expect(uncaughtCrash(error)).toBe(true);
    await first;
    expect(uploaded()).toEqual(['crash']); // upgraded in place
    await internal.logException(new Error('the same fault'), DETECTED); // only ONE of the two slots was spent
    expect(uploaded()).toEqual(['crash', 'error']);
  });

  it('an application veto (before: null) of a detected report spends no budget and is no flood drop', async () => {
    const { client, internal, report, errors, fault } = setup();
    client.setReportHandler({ before: () => null });
    for (let i = 0; i < 5; i += 1) {
      expect(await internal.logException(fault(), DETECTED)).toEqual({ ok: false });
    }
    client.setReportHandler(null);
    expect(report).not.toHaveBeenCalled();
    expect(errors).toEqual([]); // nothing was flood-dropped
    await internal.logException(fault(), DETECTED);
    await internal.logException(fault(), DETECTED);
    expect(report).toHaveBeenCalledTimes(2); // the whole budget was still there
  });

  it('a detected report the full queue would refuse is not committed and counts as a drop', async () => {
    let accepting = false;
    const { internal, report, sent, errors, fault } = setup({ accepts: () => accepting });
    expect(await internal.logException(fault(), DETECTED)).toEqual({ ok: false });
    expect(report).not.toHaveBeenCalled();
    expect((errors[0] as Error).message).toMatch(/report queue is full/);
    accepting = true;
    await internal.logException(new RangeError('later'), DETECTED);
    expect(report).toHaveBeenCalledTimes(1);
    expect(sent(0).report.description).toMatch(/Not sent \(flood control\)/);
  });

  it('a submission that throws gives its note back to the next detected report', async () => {
    const { internal, report, sent, fault } = setup();
    for (let i = 0; i < 3; i += 1) await internal.logException(fault(), DETECTED); // 2 sent, 1 dropped
    report.mockImplementationOnce(() => {
      throw new Error('hand-off failed');
    });
    await internal.logException(new TypeError('b'), DETECTED); // carries the note, never reaches the pipeline
    await internal.logException(new URIError('c'), DETECTED);
    expect(report).toHaveBeenCalledTimes(4);
    expect(sent(3).report.description).toMatch(/Not sent \(flood control\): 1 detected report /);
  });

  it('flood control off restores the unlimited path', async () => {
    const { internal, report, fault } = setup({ limit: false });
    for (let i = 0; i < 8; i += 1) await internal.logException(fault(), DETECTED);
    expect(report).toHaveBeenCalledTimes(8);
  });
});
