import {
  createClient,
  type ReportingRequest,
  settleEmail,
  type UploadPipeline,
  type UploadResult,
} from '@bugsee/core';
import { JSONParse, JSONStringify, ObjectFreeze } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { decodeReport, encodeReport } from './protocol';
import { RendererIncidentProvider } from './renderer-incident-provider';
import { createElectronRendererReportPipeline } from './renderer-report-pipeline';

// Round 15: main filled its own user identifier into a forwarded report whose email the RENDERER's `before` had removed, because main
// could not tell "removed" from "never set". The renderer says on the wire that its filters settled the email (`es: 1`) -- since #335 ONLY
// when it made an email decision (it had its own user, or its `before` removed/set/changed the email); a renderer that had none and left
// it alone omits `es`, so main fills in its own user identifier as for its own reports. An older renderer's envelope, without `es`, the same. Through the real pieces: renderer client -> its report pipeline -> the IPC envelope
// -> main's decode -> the provider -> main's client -> the bundle.

const environment = () =>
  ({
    platform: { type: 'web', version: '1' },
    runtime: { type: 'electron-main', version: '' },
    sdk: { version: '0', type: 'javascript' },
  }) as never;

function mainSide() {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const main = createClient({
    uploadPipeline: { enqueue, flush: async () => true, drop: vi.fn() },
    appToken: 'tok',
    getEnvironment: environment,
  });
  const provider = new RendererIncidentProvider({ rateLimit: 100 });
  main.addDetectionProvider(provider);
  main.launch();
  main.setUserIdentifier('main-user@example.com');
  const receive = (raw: string): void => {
    const decoded = decodeReport(raw);
    if (decoded !== undefined) provider.submitForwarded(decoded, 1);
  };
  const emails = (): unknown[] =>
    enqueue.mock.calls.map(([bundle]) => (bundle.request as { email?: unknown }).email);
  return { main, receive, emails };
}

function rendererSide(receive: (raw: string) => void) {
  const pipeline = createElectronRendererReportPipeline({ post: receive, canDeliver: () => true });
  const renderer = createClient({
    triggerPipeline: pipeline,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
  });
  renderer.launch();
  return renderer;
}

describe('a forwarded report keeps the email its renderer settled', () => {
  it('an email the renderer `before` REMOVED stays removed: main does not fill in its user identifier', async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setUserIdentifier('renderer-user@example.com');
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        delete request.report.email;
        return request;
      },
    });
    await renderer.logException(new Error('renderer error, email removed'));
    await main.flush();
    expect(emails()).toEqual([undefined]);
    await main.stop();
  });

  it("the renderer's own user is sent, never main's", async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setUserIdentifier('renderer-user@example.com');
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual(['renderer-user@example.com']);
    await main.stop();
  });

  it("a renderer with no user whose `before` leaves the email alone: main's user identifier is filled in (#335)", async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setReportHandler({ before: (request: ReportingRequest) => request });
    await renderer.logException(new Error('renderer error, no user'));
    await main.flush();
    expect(emails()).toEqual(['main-user@example.com']);
    await main.stop();
  });

  it("a renderer with no user and no handler at all: main's user identifier is filled in (#335)", async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    await renderer.logException(new Error('renderer error, no user'));
    await main.flush();
    expect(emails()).toEqual(['main-user@example.com']);
    await main.stop();
  });

  it("a renderer `before` that SETS an email (it had none): the renderer's wins over main's", async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        request.report.email = 'set-by-renderer-before@example.com';
        return request;
      },
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual(['set-by-renderer-before@example.com']);
    await main.stop();
  });

  it("a renderer `before` that CHANGES the renderer's email: the change wins", async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setUserIdentifier('renderer-user@example.com');
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        request.report.email = 'changed@example.com';
        return request;
      },
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual(['changed@example.com']);
    await main.stop();
  });

  it('a renderer `before` that returns a NEW object without the email (renderer user set): stays removed', async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setUserIdentifier('renderer-user@example.com');
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        const { email: _email, ...report } = request.report;
        return { ...request, report };
      },
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual([undefined]);
    await main.stop();
  });

  it('a renderer `before` that returns a NEW object with an email (renderer had none): it wins', async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setReportHandler({
      before: (request: ReportingRequest) => ({
        ...request,
        report: { ...request.report, email: 'copy@example.com' },
      }),
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual(['copy@example.com']);
    await main.stop();
  });

  it('a renderer `before` that returns a NEW object, email untouched (renderer had none): main fills in', async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setReportHandler({
      before: (request: ReportingRequest) => ({ ...request, report: { ...request.report } }),
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual(['main-user@example.com']);
    await main.stop();
  });

  it('an explicitly empty email (suppress) set by the renderer `before` is a decision: main does not fill in', async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        request.report.email = '';
        return request;
      },
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual([undefined]);
    await main.stop();
  });

  describe('the decision survives an `after` that makes the renderer send a different object (#335)', () => {
    const removeEmail = (request: ReportingRequest): ReportingRequest => {
      delete request.report.email;
      return request;
    };
    const cases: Array<[string, (request: ReportingRequest) => unknown]> = [
      ['an async `after`', async () => {}],
      [
        'an `after` that breaks a field',
        (request) => {
          (request as unknown as { source: unknown }).source = { type: 5 }; // fatal: assembly cannot take it, so a NEW object is sent
        },
      ],
      [
        'an `after` that freezes the report',
        (request) => {
          request.report.labels = [...request.report.labels];
          ObjectFreeze(request.report);
        },
      ],
    ];
    for (const [name, after] of cases) {
      it(`${name}, after a \`before\` that removed the email: stays removed`, async () => {
        const { main, receive, emails } = mainSide();
        const renderer = rendererSide(receive);
        renderer.setUserIdentifier('renderer-user@example.com');
        renderer.setReportHandler({ before: removeEmail, after } as never);
        await renderer.logException(new Error('renderer error'));
        await main.flush();
        expect(emails()).toEqual([undefined]);
        await main.stop();
      });

      it(`${name}, the renderer had its own user: the renderer's wins`, async () => {
        const { main, receive, emails } = mainSide();
        const renderer = rendererSide(receive);
        renderer.setUserIdentifier('renderer-user@example.com');
        renderer.setReportHandler({ after } as never);
        await renderer.logException(new Error('renderer error'));
        await main.flush();
        expect(emails()).toEqual(['renderer-user@example.com']);
        await main.stop();
      });

      it(`${name}, the renderer had no user: main's is filled in`, async () => {
        const { main, receive, emails } = mainSide();
        const renderer = rendererSide(receive);
        renderer.setReportHandler({ after } as never);
        await renderer.logException(new Error('renderer error'));
        await main.flush();
        expect(emails()).toEqual(['main-user@example.com']);
        await main.stop();
      });
    }
  });

  it("main's `before` still decides last: it may set one", async () => {
    const { main, receive, emails } = mainSide();
    main.setReportHandler({
      before: (request: ReportingRequest) => {
        request.report.email = 'set-by-main-before@example.com';
        return request;
      },
    });
    const renderer = rendererSide(receive);
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(emails()).toEqual(['set-by-main-before@example.com']);
    await main.stop();
  });

  it("an OLDER renderer's envelope (no `es`): main fills in its user identifier, as before", async () => {
    const { main, receive, emails } = mainSide();
    receive(
      encodeReport(
        { type: 'error', mechanism: 'programmatic' },
        {
          id: 'r1',
          type: 'error',
          severity: 'high',
          labels: [],
          attributes: {},
          signatures: [],
          summary: 'old renderer',
        },
        1,
      ),
    );
    await main.flush();
    expect(emails()).toEqual(['main-user@example.com']);
    await main.stop();
  });

  it('the envelope flag is exactly `es: 1` and only when the renderer settled the email; read only as 1', async () => {
    const posted: string[] = [];
    const pipeline = createElectronRendererReportPipeline({
      post: (raw) => posted.push(raw),
      canDeliver: () => true,
    });
    const request = {
      source: { type: 'error', mechanism: 'programmatic' },
      report: { id: 'r', type: 'error', labels: [], attributes: {}, signatures: [] },
    } as unknown as ReportingRequest;
    expect(((await pipeline.report(request)) as UploadResult).ok).toBe(true);
    expect(JSONParse(posted[0] as string)).not.toHaveProperty('es'); // nothing settled it
    expect(decodeReport(posted[0] as string)?.emailSettled).toBeUndefined();
    settleEmail(request);
    await pipeline.report(request);
    expect(JSONParse(posted[1] as string).es).toBe(1);
    expect(decodeReport(posted[1] as string)?.emailSettled).toBe(true);
    const other = JSONStringify({ ...JSONParse(posted[1] as string), es: true });
    expect(decodeReport(other)?.emailSettled).toBeUndefined();
    expect('emailSettled' in (decodeReport(encodeReport({}, {}, 1)) ?? {})).toBe(false);
  });
});
