import { FRAMEWORK_REPORT_MECHANISMS } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { asInternalClient, createClient } from './client';
import type { DetectionProvider } from './contracts';
import type { CrashJson } from './crash';
import { exemptFromFloodControl, FLOOD_CONTROLLED_MECHANISMS } from './detected-report-limiter';
import { COMMON_OPTION_DEFINITIONS, resolveLaunchOptions } from './options';
import { createReportingRequest, type ReportingRequest } from './reporting';
import { isDetectedScriptReport, markUrlFiltered } from './script-url-filter';
import type { TriggerPipeline } from './trigger-pipeline';

// Unhandled promise rejections are UNHANDLED (`crash.json` handled: false) but never a crash report type, and
// `reportUnhandledRejectionsAsHandled` flips them to handled. Framework-hook mechanisms are limited and URL-filtered like a window error.

function setup(extra: Record<string, unknown> = {}) {
  const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
  let sink: ((request: ReportingRequest) => unknown) | undefined;
  const provider: DetectionProvider = {
    name: 'rejection',
    start: (_client, submit) => {
      sink = submit;
    },
    stop: () => {},
  };
  const client = createClient({
    triggerPipeline: { report } as TriggerPipeline,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    launchOptions: resolveLaunchOptions(extra, COMMON_OPTION_DEFINITIONS, () => {}).options,
  });
  client.addDetectionProvider(provider);
  client.launch();
  const last = (): ReportingRequest => report.mock.calls.at(-1)?.[0] as ReportingRequest;
  const crashOf = (): CrashJson => last().report.crash as CrashJson;
  return { client, report, last, crashOf, sink: (r: ReportingRequest) => sink?.(r) };
}

const detectedRejection = (handled: boolean): ReportingRequest =>
  createReportingRequest({
    source: { type: 'error', mechanism: 'unhandledrejection' },
    thrown: new Error('rejected'),
    crash: {
      exception_type: 'error',
      ndkCrash: false,
      handled,
      exception: { name: 'Error', frames: [] },
    },
  });

describe('unhandled rejections: handled flag, never a crash', () => {
  it('a logException rejection is unhandled (handled: false) and stays an error report', async () => {
    const { client, last, crashOf } = setup();
    await asInternalClient(client).logException(new Error('r'), {
      mechanism: 'unhandledrejection',
      detected: true,
    });
    expect(last().source).toEqual({ type: 'error', mechanism: 'unhandledrejection' });
    expect(crashOf().handled).toBe(false);
  });

  it('an `uncaught` flag cannot turn a rejection into a crash', async () => {
    const { client, last, crashOf } = setup();
    await asInternalClient(client).logException(new Error('r'), {
      mechanism: 'unhandledrejection',
      uncaught: true,
    });
    expect(last().source.type).toBe('error');
    expect(crashOf().handled).toBe(false);
  });

  it('reportUnhandledRejectionsAsHandled: a logException rejection is handled', async () => {
    const { client, last, crashOf } = setup({ reportUnhandledRejectionsAsHandled: true });
    await asInternalClient(client).logException(new Error('r'), {
      mechanism: 'unhandledrejection',
    });
    expect(last().source).toEqual({ type: 'error', mechanism: 'unhandledrejection' });
    expect(crashOf().handled).toBe(true);
  });

  it('the option does not touch an uncaught crash', async () => {
    const { client, last, crashOf } = setup({ reportUnhandledRejectionsAsHandled: true });
    await asInternalClient(client).logException(new Error('u'), {
      mechanism: 'uncaught',
      uncaught: true,
    });
    expect(last().source.type).toBe('crash');
    expect(crashOf().handled).toBe(false);
  });

  it('the option touches ONLY rejections: a programmatic report stays handled and a framework `unhandled` report stays unhandled', async () => {
    const { client, last, crashOf } = setup({ reportUnhandledRejectionsAsHandled: true });
    await asInternalClient(client).logException(new Error('p'), { mechanism: 'programmatic' });
    expect(crashOf().handled).toBe(true);
    await asInternalClient(client).logException(new Error('u'), {
      mechanism: 'vue.error_handler',
      unhandled: true,
    });
    expect(last().source.type).toBe('error');
    expect(crashOf().handled).toBe(false);
  });

  it('a DETECTED rejection (provider) keeps handled: false by default', () => {
    const { sink, last, crashOf } = setup();
    sink(detectedRejection(false));
    expect(last().source).toEqual({ type: 'error', mechanism: 'unhandledrejection' });
    expect(crashOf().handled).toBe(false);
  });

  it('reportUnhandledRejectionsAsHandled: a DETECTED rejection is sent handled', () => {
    const { sink, last, crashOf } = setup({ reportUnhandledRejectionsAsHandled: true });
    sink(detectedRejection(false));
    expect(last().source.type).toBe('error');
    expect(crashOf().handled).toBe(true);
  });

  it('a detected rejection with no crash.json is sent as it is under the option', () => {
    const { sink, last } = setup({ reportUnhandledRejectionsAsHandled: true });
    sink(
      createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        thrown: new Error('x'),
      }),
    );
    expect(last().report.crash).toBeUndefined();
  });

  it('the rejection that ENDS the process (marked fatal) keeps handled: false under the option', () => {
    const { sink, crashOf } = setup({ reportUnhandledRejectionsAsHandled: true });
    sink(exemptFromFloodControl(detectedRejection(false)));
    expect(crashOf().handled).toBe(false);
  });

  it('a report a renderer already judged (forwarded, marked filtered) keeps the renderer`s flag under main`s option', () => {
    const { sink, crashOf } = setup({ reportUnhandledRejectionsAsHandled: true });
    sink(markUrlFiltered(detectedRejection(false)));
    expect(crashOf().handled).toBe(false);
  });

  it('a native crash record under the option is left as it is', () => {
    const { sink, last } = setup({ reportUnhandledRejectionsAsHandled: true });
    const native = {
      exception_type: 'native',
      ndkCrash: true,
      minidumpFile: 'a.dmp',
    } as const;
    sink(
      createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        thrown: new Error('x'),
        crash: native,
      }),
    );
    expect(last().report.crash).toEqual(native);
  });

  it('the option leaves a detected uncaught error unhandled', () => {
    const { sink, last, crashOf } = setup({ reportUnhandledRejectionsAsHandled: true });
    sink(
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        thrown: new Error('x'),
        crash: {
          exception_type: 'error',
          ndkCrash: false,
          handled: false,
          exception: { name: 'Error', frames: [] },
        },
      }),
    );
    expect(last().source.type).toBe('crash');
    expect(crashOf().handled).toBe(false);
  });

  it('an invalid option value keeps the default (unhandled)', () => {
    const { sink, crashOf } = setup({ reportUnhandledRejectionsAsHandled: 'yes' });
    sink(detectedRejection(false));
    expect(crashOf().handled).toBe(false);
  });
});

describe('framework-hook mechanisms are detected like a window error', () => {
  it.each(FRAMEWORK_REPORT_MECHANISMS)('%s is flood-controlled and URL-filtered', (mechanism) => {
    expect(FLOOD_CONTROLLED_MECHANISMS).toContain(mechanism);
    for (const type of ['crash', 'error'] as const) {
      expect(isDetectedScriptReport(createReportingRequest({ source: { type, mechanism } }))).toBe(
        true,
      );
    }
  });

  it('an unhandled hook report is an ERROR with handled false (never the crash type) and the hook label', async () => {
    const { client, last, crashOf } = setup();
    await asInternalClient(client).logException(new Error('f'), {
      mechanism: 'angular.error_handler',
      detected: true,
      unhandled: true,
    });
    expect(last().source).toEqual({ type: 'error', mechanism: 'angular.error_handler' });
    expect(last().report.type).toBe('error');
    expect(crashOf().handled).toBe(false);
  });

  it('the PUBLIC logException ignores the internal `unhandled` flag (an application cannot set it)', async () => {
    const { client, crashOf } = setup();
    await client.logException(new Error('app'), { unhandled: true } as never);
    expect(crashOf().handled).toBe(true);
  });

  it('with `uncaught` too the crash wins (a rethrown error)', async () => {
    const { client, last, crashOf } = setup();
    await asInternalClient(client).logException(new Error('f'), {
      unhandled: true,
      uncaught: true,
    });
    expect(last().source.type).toBe('crash');
    expect(crashOf().handled).toBe(false);
  });

  it('a handled hook report is an error with handled true and the hook label', async () => {
    const { client, last, crashOf } = setup();
    await asInternalClient(client).logException(new Error('f'), {
      mechanism: 'react.error_boundary',
      detected: true,
    });
    expect(last().source).toEqual({ type: 'error', mechanism: 'react.error_boundary' });
    expect(crashOf().handled).toBe(true);
  });
});
