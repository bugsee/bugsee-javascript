import {
  createClient,
  type ReportingRequest,
  type UploadPipeline,
  type UploadResult,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { decodeReport, encodeReport } from './protocol';
import { RendererIncidentProvider } from './renderer-incident-provider';
import { createElectronRendererReportPipeline } from './renderer-report-pipeline';

// Round 15: main filled its own user identifier into a forwarded report whose email the RENDERER's `before` had removed, because main
// could not tell "removed" from "never set". The renderer now says on the wire that its filters settled the email (`es: 1`); an older
// renderer's envelope, without it, keeps main's fill. Through the real pieces: renderer client -> its report pipeline -> the IPC envelope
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

  it('a renderer with no user at all: none is sent (its filters settled "none")', async () => {
    const { main, receive, emails } = mainSide();
    const renderer = rendererSide(receive);
    await renderer.logException(new Error('renderer error, no user'));
    await main.flush();
    expect(emails()).toEqual([undefined]);
    await main.stop();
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

  it('the envelope flag is exactly `es: 1`: written by the renderer pipeline, read only as 1', async () => {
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
    expect(JSON.parse(posted[0] as string).es).toBe(1);
    expect(decodeReport(posted[0] as string)?.emailSettled).toBe(true);
    const other = JSON.stringify({ ...JSON.parse(posted[0] as string), es: true });
    expect(decodeReport(other)?.emailSettled).toBeUndefined();
    expect('emailSettled' in (decodeReport(encodeReport({}, {}, 1)) ?? {})).toBe(false);
  });
});
