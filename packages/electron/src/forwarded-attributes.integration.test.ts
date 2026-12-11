import {
  createClient,
  type ReportingRequest,
  settleAttributes,
  type UploadPipeline,
  type UploadResult,
} from '@bugsee/core';
import { JSONParse, JSONStringify, strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { decodeReport, encodeReport } from './protocol';
import { RendererIncidentProvider } from './renderer-incident-provider';
import { createElectronRendererReportPipeline } from './renderer-report-pipeline';

// A renderer's report handler is shown the renderer's global attributes inside `report.attributes` and a key it deletes is not sent. Main
// must not add its OWN global attribute of that key back: the renderer says on the wire (`as: 1`) that its handler decided the attributes,
// as `es: 1` does for the email. With no handler the renderer's globals still ride in the report (they never silently vanish) and main adds
// its own under them. Through the real pieces: renderer client -> report pipeline -> envelope -> decode -> provider -> main's bundle.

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
  main.setAttribute('secret', 'main-secret');
  main.setAttribute('main_only', 'm');
  main.setAttribute('shared', 'main');
  const receive = (raw: string): void => {
    const decoded = decodeReport(raw);
    if (decoded !== undefined) provider.submitForwarded(decoded, 1);
  };
  const attrs = (): Record<string, unknown> =>
    (
      JSONParse(
        strFromU8(
          unzipSync(enqueue.mock.calls[0]?.[0].body as Uint8Array)['manifest.json'] as Uint8Array,
        ),
      ) as { attrs: Record<string, unknown> }
    ).attrs;
  return { main, receive, attrs };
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

describe('a forwarded report: what the renderer removed stays removed, main keeps adding its own globals', () => {
  it("a key the renderer `before` deleted stays deleted though main sets it too; main's other globals are still added", async () => {
    const { main, receive, attrs } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setAttribute('secret', 'renderer-secret');
    renderer.setAttribute('kept', 'k');
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        delete request.report.attributes.secret;
        return request;
      },
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(attrs()).toEqual({ kept: 'k', main_only: 'm', shared: 'main' });
    await main.stop();
  });

  it("a renderer global the JSON encoding drops (BigInt, function, symbol) is listed too: main's of that name is not added back", async () => {
    const { main, receive, attrs } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setAttribute('kept', 'k');
    for (const name of ['secret', 'shared', 'main_only']) renderer.setAttribute(name, 'r');
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        const a = request.report.attributes as Record<string, unknown>;
        a.secret = BigInt(1);
        a.shared = () => 1;
        a.main_only = Symbol('s');
        return request;
      },
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(attrs()).toEqual({ kept: 'k' });
    await main.stop();
  });

  it('a throwing attributes getter on the report loses no deletion: every shown key is listed', async () => {
    const { main, receive, attrs } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setAttribute('secret', 'renderer-secret');
    renderer.setReportHandler({
      before: (request: ReportingRequest) => {
        Object.defineProperty(request.report, 'attributes', {
          get() {
            throw new Error('getter');
          },
        });
        return request;
      },
    });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(attrs().secret).toBeUndefined();
    await main.stop();
  });

  it('a renderer handler that removes nothing (a URL scrubber) does not cost main its globals', async () => {
    const { main, receive, attrs } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setAttribute('kept', 'k');
    renderer.setReportHandler({ before: (request: ReportingRequest) => request });
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(attrs()).toEqual({ secret: 'main-secret', main_only: 'm', shared: 'main', kept: 'k' });
    await main.stop();
  });

  it("with no handler the renderer's own globals reach the report ABOVE main's of the same name, and main's others are added", async () => {
    const { main, receive, attrs } = mainSide();
    const renderer = rendererSide(receive);
    renderer.setAttribute('shared', 'renderer');
    renderer.setAttribute('renderer_only', 'r');
    await renderer.logException(new Error('renderer error'));
    await main.flush();
    expect(attrs()).toEqual({
      secret: 'main-secret',
      main_only: 'm',
      shared: 'renderer',
      renderer_only: 'r',
    });
    await main.stop();
  });

  it("an OLDER renderer's envelope (no `ad`): main adds its global attributes, as before", async () => {
    const { main, receive, attrs } = mainSide();
    receive(
      encodeReport(
        { type: 'error', mechanism: 'programmatic' },
        {
          id: 'r1',
          type: 'error',
          severity: 'high',
          labels: [],
          attributes: { own: 'o' },
          signatures: [],
          summary: 'old renderer',
        },
        1,
      ),
    );
    await main.flush();
    expect(attrs()).toEqual({ secret: 'main-secret', main_only: 'm', shared: 'main', own: 'o' });
    await main.stop();
  });

  it('the envelope carries `ad` only when something was removed; a malformed list is ignored on decode', async () => {
    const posted: string[] = [];
    const pipeline = createElectronRendererReportPipeline({
      post: (raw) => posted.push(raw),
      canDeliver: () => true,
    });
    const request = {
      source: { type: 'error', mechanism: 'programmatic' },
      report: { id: 'r', type: 'error', labels: [], attributes: { kept: 1 }, signatures: [] },
    } as unknown as ReportingRequest;
    expect(((await pipeline.report(request)) as UploadResult).ok).toBe(true);
    expect(JSONParse(posted[0] as string)).not.toHaveProperty('ad');
    expect(decodeReport(posted[0] as string)?.removedAttributes).toBeUndefined();
    settleAttributes(request, ['kept', 'gone']);
    await pipeline.report(request);
    expect(JSONParse(posted[1] as string).ad).toEqual(['gone']);
    expect(decodeReport(posted[1] as string)?.removedAttributes).toEqual(['gone']);
    const base = JSONParse(posted[1] as string);
    for (const bad of [
      'gone',
      [1],
      ['x'.repeat(257)],
      Array.from({ length: 1001 }, () => 'k'),
      null,
      { 0: 'a' },
    ]) {
      expect(decodeReport(JSONStringify({ ...base, ad: bad }))?.removedAttributes).toBeUndefined();
    }
    expect(decodeReport(JSONStringify({ ...base, ad: [] }))?.removedAttributes).toBeUndefined();
    expect('removedAttributes' in (decodeReport(encodeReport({}, {}, 1)) ?? {})).toBe(false);
  });

  it('a hostile `ad` does not stop main merging its globals', async () => {
    const { main, receive, attrs } = mainSide();
    const sent: string[] = [];
    const pipeline = createElectronRendererReportPipeline({
      post: (raw) => sent.push(raw),
      canDeliver: () => true,
    });
    await pipeline.report({
      source: { type: 'error', mechanism: 'programmatic' },
      report: { id: 'r', type: 'error', labels: [], attributes: {}, signatures: [], summary: 's' },
    } as unknown as ReportingRequest);
    receive(
      JSONStringify({
        ...JSONParse(sent[0] as string),
        ad: Array.from({ length: 5000 }, (_, i) => `k${i}`),
      }),
    );
    await main.flush();
    expect(attrs()).toEqual({ secret: 'main-secret', main_only: 'm', shared: 'main' });
    await main.stop();
  });
});
