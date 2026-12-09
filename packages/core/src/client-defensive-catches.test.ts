import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from './client';
import { createReportingRequest, type ReportingRequest } from './reporting';

// Round 18: the client's last-resort catches. The request checks no longer throw on any hostile value a handler can leave (the fuzz in
// `client-hostile-fields.integration.test.ts` reaches none of these), so each is reached here by making the helper it guards throw:
// - `settleLists` after `after`, or after `before`;
// - `createReportingRequest` in `upload`.
// Each must still send what it can (or end `{ ok: false }`), never throw out of the public call, and tell `onError` once.

const fault = vi.hoisted(() => ({ settle: false, create: false }));

vi.mock('./reporting', async (importOriginal) => {
  const real = await importOriginal<typeof import('./reporting')>();
  return {
    ...real,
    settleLists: (...args: Parameters<typeof real.settleLists>) => {
      if (fault.settle) throw new Error('settle fault');
      return real.settleLists(...args);
    },
    createReportingRequest: (...args: Parameters<typeof real.createReportingRequest>) => {
      if (fault.create) throw new Error('create fault');
      return real.createReportingRequest(...args);
    },
  };
});

const SECRET = 'secret-summary-text';

function setup(extra: Record<string, unknown> = {}) {
  const sent: Array<{ body: Uint8Array }> = [];
  const errors: string[] = [];
  const client = createClient({
    ...extra,
    uploadPipeline: {
      enqueue: async (bundle: { body: Uint8Array }) => {
        sent.push(bundle);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () =>
      ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    reportMarkers: { store: { put: () => {}, list: () => [], remove: () => {} }, generation: 1 },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => errors.push(String((error as Error)?.message ?? error)),
  } as never);
  let sink: ((request: ReportingRequest) => unknown) | undefined;
  client.addDetectionProvider({
    name: 'global-error',
    start: (_client, submit) => {
      sink = submit;
    },
    stop: () => {},
  });
  client.launch();
  const requestText = (index = 0): string => {
    const files = unzipSync((sent[index] as { body: Uint8Array }).body) as Record<
      string,
      Uint8Array
    >;
    return strFromU8(files['request.json'] as Uint8Array);
  };
  const fire = (request: ReportingRequest): unknown => sink?.(request);
  return { client, sent, errors, requestText, fire };
}

afterEach(() => {
  fault.settle = false;
  fault.create = false;
});

describe('the client’s last-resort catches (round 18)', () => {
  it('`after` leaving a request that cannot even be judged: the minimal report is sent, told once', async () => {
    const { client, sent, errors, requestText } = setup();
    client.setReportHandler({
      after: () => {
        fault.settle = true;
      },
    });
    const result = await client.logException(new Error(SECRET));
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(errors).toEqual(['settle fault']);
    expect(sent).toHaveLength(1);
    const text = requestText();
    expect(JSON.parse(text)).toEqual(expect.objectContaining({ type: 'error' }));
    expect(text).not.toContain(SECRET); // built from the skeleton alone: no content put back
  });

  it('`before` leaving a request that cannot even be judged: the minimal report is sent, told once', async () => {
    const { client, sent, errors, requestText } = setup();
    client.setReportHandler({
      before: (request) => {
        fault.settle = true;
        return request;
      },
    });
    const result = await client.logException(new Error(SECRET));
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(errors).toEqual(['settle fault']);
    expect(sent).toHaveLength(1);
    const text = requestText();
    expect(JSON.parse(text)).toEqual(expect.objectContaining({ type: 'error' }));
    expect(text).not.toContain(SECRET);
  });

  it('that catch still spends the flood budget: a second identical detected report is dropped', async () => {
    const { client, sent, errors, fire } = setup({ detectedReportLimit: { perSignature: 1 } });
    client.setReportHandler({
      before: (request) => {
        fault.settle = true;
        return request;
      },
    });
    const crash = () =>
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        summary: 'same',
        crash: {
          exception_type: 'error',
          ndkCrash: false,
          handled: false,
          exception: { name: 'Same', frames: [{ trace: 'at <same>', user: true }] },
        },
      });
    await fire(crash());
    fault.settle = false;
    await fire(crash());
    await client.flush();
    expect(sent).toHaveLength(1);
    expect(errors[0]).toBe('settle fault');
  });

  it('`upload` whose request cannot be built: `{ ok: false }`, no throw, told once, nothing sent', async () => {
    const { client, sent, errors } = setup();
    fault.create = true;
    let result: unknown;
    expect(() => {
      result = client.upload({ summary: SECRET });
    }).not.toThrow();
    await expect(result).resolves.toEqual({ ok: false });
    expect(errors).toEqual(['create fault']);
    expect(sent).toHaveLength(0);
  });
});
