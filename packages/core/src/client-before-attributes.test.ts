import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { createClient } from './client';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import {
  attributesSettled,
  createReportingRequest,
  type ReportingRequest,
  settleAttributes,
} from './reporting';
import type { RequestContext } from './request-context';
import type { Bundle, UploadPipeline } from './transport';

// Android parity (IssueReportingRequest.initializeReport copies the global attributes into the report BEFORE any handler runs): a
// `ReportHandler` sees the global (and request-context) attributes in `report.attributes`, and a key it removes is not sent.

const getEnvironment = (): EnvironmentEnvelope => ({
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
});

function setup(
  handler?: Parameters<ReturnType<typeof createClient>['setReportHandler']>[0],
  context?: RequestContext,
) {
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const uploadPipeline: UploadPipeline = { enqueue, flush: vi.fn(async () => true), drop: vi.fn() };
  const put = vi.fn<(marker: ReportMarker) => void | Promise<void>>();
  const store: ReportMarkerStore = { put, list: () => [], remove: vi.fn() };
  const client = createClient({
    uploadPipeline,
    appToken: 'tok',
    getEnvironment,
    reportMarkers: { store, generation: 1 },
    ...(context !== undefined ? { contextProvider: { getCurrent: () => context } } : {}),
  });
  if (handler !== undefined) client.setReportHandler(handler);
  const attrs = (call = 0): Record<string, unknown> =>
    (
      JSON.parse(
        strFromU8(
          unzipSync((enqueue.mock.calls[call]?.[0] as Bundle).body as Uint8Array)[
            'manifest.json'
          ] as Uint8Array,
        ),
      ) as { attrs: Record<string, unknown> }
    ).attrs;
  return { client, attrs, put, enqueue };
}

describe('ReportHandler sees and edits the global attributes', () => {
  it('`before` is shown the global and the request-context attributes, the report own ones winning', async () => {
    let seen: Record<string, unknown> | undefined;
    const { client, attrs } = setup(
      {
        before: (request) => {
          seen = { ...request.report.attributes };
          return request;
        },
      },
      { contextId: 'c', attributes: { plan: 'ctx', region: 'eu' } },
    );
    client.setAttribute('plan', 'global');
    client.setAttribute('tier', 'gold');
    await client.logException(new Error('x'));
    expect(seen).toEqual({ plan: 'ctx', region: 'eu', tier: 'gold' });
    expect(attrs()).toEqual({ plan: 'ctx', region: 'eu', tier: 'gold' });
  });

  it('a key `before` deletes is not sent, whichever layer it came from', async () => {
    const { client, attrs } = setup(
      {
        before: (request) => {
          delete request.report.attributes.tier;
          delete request.report.attributes.region;
          return request;
        },
      },
      { contextId: 'c', attributes: { region: 'eu', other: 'o' } },
    );
    client.setAttribute('tier', 'gold');
    client.setAttribute('kept', 'k');
    await client.logException(new Error('x'));
    expect(attrs()).toEqual({ kept: 'k', other: 'o' });
  });

  it('`before` can change a global value or clear them all; replacing the object clears too', async () => {
    const change = setup({
      before: (request) => {
        request.report.attributes.tier = 'silver';
        return request;
      },
    });
    change.client.setAttribute('tier', 'gold');
    await change.client.logException(new Error('x'));
    expect(change.attrs()).toEqual({ tier: 'silver' });

    const clear = setup({
      before: (request) => {
        request.report.attributes = {};
        return request;
      },
    });
    clear.client.setAttribute('tier', 'gold');
    await clear.client.logException(new Error('x'));
    expect(clear.attrs()).toEqual({});
  });

  it('a `before` that returns a COPY keeps the removal', async () => {
    const { client, attrs } = setup({
      before: (request) => {
        const { tier: _removed, ...rest } = request.report.attributes;
        return { ...request, report: { ...request.report, attributes: rest } };
      },
    });
    client.setAttribute('tier', 'gold');
    client.setAttribute('kept', 'k');
    await client.logException(new Error('x'));
    expect(attrs()).toEqual({ kept: 'k' });
  });

  it('`after` sees them too, and what it removes is not sent', async () => {
    let seen: Record<string, unknown> | undefined;
    const { client, attrs } = setup({
      after: (request) => {
        seen = { ...request.report.attributes };
        delete request.report.attributes.tier;
        return request;
      },
    });
    client.setAttribute('tier', 'gold');
    client.setAttribute('kept', 'k');
    await client.logException(new Error('x'));
    expect(seen).toEqual({ tier: 'gold', kept: 'k' });
    expect(attrs()).toEqual({ kept: 'k' });
  });

  it('the recovery marker carries the removal too (a recovered report does not bring the key back)', async () => {
    const { client, put } = setup({
      before: (request) => {
        delete request.report.attributes.tier;
        return request;
      },
    });
    client.setAttribute('tier', 'gold');
    client.setAttribute('kept', 'k');
    await client.logException(new Error('x'));
    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    expect(marker.attributes).toEqual({});
    expect(JSON.stringify(marker)).not.toContain('gold');
    expect(JSON.stringify(marker)).toContain('"kept"');
  });

  it('with no handler, or a handler that touches nothing, the manifest is what it was (global < context < report)', async () => {
    const none = setup(undefined, { contextId: 'c', attributes: { plan: 'ctx' } });
    none.client.setAttribute('plan', 'global');
    none.client.setAttribute('tier', 'gold');
    await none.client.logException(new Error('x'));
    expect(none.attrs()).toEqual({ plan: 'ctx', tier: 'gold' });

    const idle = setup(
      { before: (request) => request },
      { contextId: 'c', attributes: { plan: 'ctx' } },
    );
    idle.client.setAttribute('plan', 'global');
    idle.client.setAttribute('tier', 'gold');
    await idle.client.logException(new Error('x'));
    expect(idle.attrs()).toEqual({ plan: 'ctx', tier: 'gold' });
  });

  it('a global attribute set after the report was submitted does not reach it', async () => {
    const { client, attrs } = setup({ before: (request) => request });
    client.setAttribute('tier', 'gold');
    const pending = client.logException(new Error('x'));
    client.setAttribute('late', 'l');
    await pending;
    expect(attrs()).toEqual({ tier: 'gold' });
  });

  it.each([
    ['not an object (a list)', () => ['nope']],
    ['frozen', () => Object.freeze({})],
    ['sealed', () => Object.seal({})],
    [
      'a revoked object',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
  ])('a report whose attributes are %s is still sent, the old way (assembly adds the global ones)', async (_name, make) => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
      onError,
    });
    let sink: ((request: ReportingRequest) => unknown) | undefined;
    client.addDetectionProvider({
      name: 'crash',
      start: (_client: unknown, report: (request: ReportingRequest) => unknown) => {
        sink = report;
      },
      stop: () => {},
    } as never);
    client.setReportHandler({ before: (request) => request });
    client.launch();
    client.setAttribute('tier', 'gold');
    const request = createReportingRequest({ source: { type: 'crash' }, summary: 's' });
    (request.report as unknown as Record<string, unknown>).attributes = make();
    sink?.(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    const manifest = JSON.parse(
      strFromU8(
        unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array)[
          'manifest.json'
        ] as Uint8Array,
      ),
    ) as { attrs: Record<string, unknown> };
    expect(manifest.attrs).toEqual({ tier: 'gold' });
    // A frozen object is an ordinary case, not an internal error told with every report.
    if (_name === 'frozen' || _name === 'sealed') expect(onError).not.toHaveBeenCalled();
  });

  it('a request-context binding that throws leaves the global attributes alone', async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
      contextProvider: {
        getCurrent: () => {
          throw new Error('binding');
        },
      },
    });
    let seen: Record<string, unknown> | undefined;
    client.setReportHandler({
      before: (request) => {
        seen = { ...request.report.attributes };
        return request;
      },
    });
    client.setAttribute('tier', 'gold');
    await client.logException(new Error('x'));
    expect(seen).toEqual({ tier: 'gold' });
  });

  const fireDetected = async (
    handler: Parameters<ReturnType<typeof createClient>['setReportHandler']>[0],
    prepare: (request: ReportingRequest) => void,
  ) => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    let sink: ((request: ReportingRequest) => unknown) | undefined;
    client.addDetectionProvider({
      name: 'crash',
      start: (_client: unknown, report: (request: ReportingRequest) => unknown) => {
        sink = report;
      },
      stop: () => {},
    } as never);
    client.setReportHandler(handler);
    client.launch();
    client.setAttribute('plan', 'global');
    client.setAttribute('tier', 'gold');
    const request = createReportingRequest({ source: { type: 'crash' }, summary: 's' });
    prepare(request);
    sink?.(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    return JSON.parse(
      strFromU8(
        unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array)[
          'manifest.json'
        ] as Uint8Array,
      ),
    ) as { attrs: Record<string, unknown> };
  };

  it('a report own attribute wins over a global one of the same name, and `before` sees the own value', async () => {
    let seen: unknown;
    const manifest = await fireDetected(
      {
        before: (request) => {
          seen = request.report.attributes.plan;
          return request;
        },
      },
      (request) => {
        request.report.attributes.plan = 'own';
      },
    );
    expect(seen).toBe('own');
    expect(manifest.attrs).toEqual({ plan: 'own', tier: 'gold' });
  });

  it('a request already settled (filters ran before, a forwarded report) is not merged again', async () => {
    let seen: Record<string, unknown> | undefined;
    const manifest = await fireDetected(
      {
        before: (request) => {
          seen = { ...request.report.attributes };
          return request;
        },
      },
      (request) => {
        request.report.attributes.own = 'o';
        settleAttributes(request);
      },
    );
    expect(seen).toEqual({ own: 'o' });
    expect(manifest.attrs).toEqual({ own: 'o' });
  });

  it('a settled request fired again goes on as a copy that stays settled: a removal is not undone by a handler that no longer removes', async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    let sink: ((request: ReportingRequest) => unknown) | undefined;
    client.addDetectionProvider({
      name: 'crash',
      start: (_client: unknown, report: (request: ReportingRequest) => unknown) => {
        sink = report;
      },
      stop: () => {},
    } as never);
    let first = true;
    client.setReportHandler({
      before: (request) => {
        if (first) delete request.report.attributes.tier;
        first = false;
        return request;
      },
    });
    client.launch();
    client.setAttribute('tier', 'gold');
    const request = createReportingRequest({ source: { type: 'crash' }, summary: 's' });
    sink?.(request);
    sink?.(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    for (const call of [0, 1]) {
      const manifest = JSON.parse(
        strFromU8(
          unzipSync((enqueue.mock.calls[call]?.[0] as Bundle).body as Uint8Array)[
            'manifest.json'
          ] as Uint8Array,
        ),
      ) as { attrs: Record<string, unknown> };
      expect(manifest.attrs).toEqual({});
    }
  });

  it('merging is linear in the number of attributes: the report own keys are read once, not once per global', async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
    });
    let sink: ((request: ReportingRequest) => unknown) | undefined;
    client.addDetectionProvider({
      name: 'crash',
      start: (_client: unknown, report: (request: ReportingRequest) => unknown) => {
        sink = report;
      },
      stop: () => {},
    } as never);
    client.setReportHandler({ before: (request) => request });
    client.launch();
    for (let i = 0; i < 300; i++) client.setAttribute(`k${i}`, i);
    let ownKeysReads = 0;
    const counted = new Proxy(
      {},
      {
        ownKeys: (target) => {
          ownKeysReads += 1;
          return Reflect.ownKeys(target);
        },
      },
    );
    const request = createReportingRequest({ source: { type: 'crash' }, summary: 's' });
    (request.report as unknown as Record<string, unknown>).attributes = counted;
    sink?.(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(Object.keys(counted)).toHaveLength(300);
    // ONE read to merge (a constant number more for the assembly), never one per attribute (300 here).
    expect(ownKeysReads).toBeLessThan(20);
  });

  describe('a forwarding client (an Electron renderer, a WebView)', () => {
    const forwarding = (
      handler?: Parameters<ReturnType<typeof createClient>['setReportHandler']>[0],
    ) => {
      const seen: ReportingRequest[] = [];
      const client = createClient({
        triggerPipeline: {
          report: async (request: ReportingRequest) => {
            seen.push(request);
            return { ok: true };
          },
          accepts: () => true,
        } as never,
        scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      });
      client.launch();
      if (handler !== undefined) client.setReportHandler(handler);
      client.setAttribute('tier', 'gold');
      return { client, seen };
    };

    it('with no handler: its own globals are carried in the report, NOT settled (the receiver adds its own under them)', async () => {
      const { client, seen } = forwarding();
      await client.logException(new Error('x'));
      expect((seen[0] as ReportingRequest).report.attributes).toEqual({ tier: 'gold' });
      expect(attributesSettled(seen[0] as ReportingRequest)).toBe(false);
    });

    it('an ASYNC `after` makes the pipeline send a detached copy: it is settled too', async () => {
      const { client, seen } = forwarding({ after: async () => {} });
      await client.logException(new Error('x'));
      expect(attributesSettled(seen[0] as ReportingRequest)).toBe(true);
    });

    it('with a handler: settled, and what it removed stays removed', async () => {
      const { client, seen } = forwarding({
        before: (request) => {
          delete request.report.attributes.tier;
          return request;
        },
      });
      await client.logException(new Error('x'));
      expect((seen[0] as ReportingRequest).report.attributes).toEqual({});
      expect(attributesSettled(seen[0] as ReportingRequest)).toBe(true);
    });
  });
});
