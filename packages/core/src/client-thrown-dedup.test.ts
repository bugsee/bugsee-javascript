import { describe, expect, it, vi } from 'vitest';
import { asInternalClient, createClient } from './client';
import type { DetectionProvider } from './contracts';
import { checkOrSetAlreadyCaught } from './dedup';
import { createReportingRequest, type ReportingRequest } from './reporting';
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
    clock: { wallNow: () => 0, monotonicNow: () => 0 },
    ...options,
  });
  client.addDetectionProvider(provider);
  client.launch();
  expect(sink).toBeTypeOf('function'); // a never-wired sink would make every "not reported" below vacuous
  const detect = (thrown: unknown, type: 'crash' | 'error' = 'crash'): void =>
    sink?.(createReportingRequest({ source: { type, mechanism: 'uncaught' }, thrown }));
  const types = (): string[] =>
    report.mock.calls.map((call) => (call[0] as ReportingRequest).source.type);
  return { client, report, detect, types };
}

describe('createClient — one thrown object is one report across logException and detection', () => {
  it('the detector skips an error logException already took (the withBugseeEvent rethrow)', async () => {
    const { client, detect, types } = setup();
    const error = new Error('sw fetch handler boom');
    await asInternalClient(client).logException(error, { mechanism: 'uncaught' });
    detect(error);
    expect(types()).toEqual(['error']);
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
    expect(checkOrSetAlreadyCaught(error)).toBe(true);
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
    expect(await client.logException(error)).toEqual({ ok: true });
    detect(error); // the rethrow: the one report already exists
    expect(types()).toEqual(['error']);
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
