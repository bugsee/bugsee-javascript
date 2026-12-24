import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asInternalClient,
  type Client,
  createClient,
  createReportingRequest,
  floodControlExemption,
  type HarvestedDump,
  idempotencyKeyOf,
  isUrlFiltered,
  nativeCrashKey,
  type ReportingRequest,
  type UploadPipeline,
  type UploadResult,
} from '@bugsee/core';
import { createNodeReportMarkerStore } from '@bugsee/node-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRendererGoneHandler } from './renderer-gone';
import { RendererIncidentProvider } from './renderer-incident-provider';

// The main-side submit seam for renderer incidents. It is a conduit, not a detector: registering it
// is what makes the feature live, and it is the ONE public path that submits a ReportingRequest without
// re-filing it through logException (which would turn a renderer crash into a handled, main-stacked error).
const started = (over: ConstructorParameters<typeof RendererIncidentProvider>[0] = {}) => {
  const submitted: ReportingRequest[] = [];
  const provider = new RendererIncidentProvider(over);
  provider.start({} as Client, (r) => submitted.push(r));
  return { provider, submitted };
};
// What a renderer forwards: a whole report (the renderer built it with `createReportingRequest`); `report` overrides its fields.
const decoded = ({ report, ...over }: Record<string, unknown> = {}) => ({
  source: { type: 'crash', mechanism: 'uncaught' },
  timestamp: 1,
  ...over,
  report: {
    ...createReportingRequest({ source: { type: 'crash' }, summary: 'renderer boom' }).report,
    ...(report as Record<string, unknown> | undefined),
  },
});

describe('RendererIncidentProvider — forwarded incidents', () => {
  it('submits with the renderer’s source PRESERVED', () => {
    const { provider, submitted } = started();
    provider.submitForwarded(decoded() as never, 7);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.source).toEqual({ type: 'crash', mechanism: 'uncaught' });
  });

  // #659: a renderer's JS error (window `error`, page alive) reaches main as an unhandled ERROR; only the renderer DYING is a crash
  // (submitGone, below). Main must not promote what it forwards.
  it('forwards a renderer JS error as the unhandled error it is: its type and mechanism are preserved, never promoted to a crash', () => {
    const { provider, submitted } = started();
    provider.submitForwarded(
      decoded({
        source: { type: 'error', mechanism: 'uncaught' },
        report: { type: 'error', summary: 'renderer js error' },
      }) as never,
      7,
    );
    expect(submitted[0]?.source).toEqual({ type: 'error', mechanism: 'uncaught' });
    expect(submitted[0]?.report.type).toBe('error');
  });

  it('decodes base64 user attachments and drops a renderer-supplied report-level attachments field', () => {
    const { provider, submitted } = started();
    provider.submitForwarded(
      decoded({
        report: {
          summary: 'x',
          attachments: [{ name: 'request.json', data: 'evil' }],
          userAttachments: [{ name: 'bin', data: '', dataBase64: 'AQID/g==' }],
        },
      }) as never,
      7,
    );
    const report = submitted[0]?.report as unknown as Record<string, unknown>;
    expect(report.attachments).toBeUndefined();
    expect((report.userAttachments as Array<{ data: Uint8Array }>)[0]?.data).toEqual(
      new Uint8Array([1, 2, 3, 254]),
    );
  });

  it('stamps the faulting window id onto the report', () => {
    const { provider, submitted } = started();
    provider.submitForwarded(decoded() as never, 7);
    expect((submitted[0]?.report as unknown as Record<string, unknown>).electron_window_id).toBe(7);
  });

  it('is a no-op before start() and after stop() — the base sink is detached', () => {
    const provider = new RendererIncidentProvider();
    expect(() => provider.submitForwarded(decoded() as never, 1)).not.toThrow();
    const submitted: ReportingRequest[] = [];
    provider.start({} as Client, (r) => submitted.push(r));
    provider.stop();
    provider.submitForwarded(decoded() as never, 1);
    expect(submitted).toEqual([]);
  });

  // The client keys every submission by its own id (a marker and a blob are FILES): the request carries none, so a renderer's id, `../x`
  // or one two renderers share, never names one. The renderer's report id is the report's, sent as it is.
  // `ReportingRequest.id` is typed a string, and a handler reads it: the forwarded request carries the renderer report's own id, as
  // every request does (`createReportingRequest`). The client keys each submission by its own, so the id never names a marker or a blob.
  it("submits the renderer report's id as the request's id", () => {
    const { provider, submitted } = started();
    provider.submitForwarded(decoded({ report: { id: '../escape', summary: 's' } }) as never, 7);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.id).toBe('../escape');
    expect(submitted[0]?.report.id).toBe('../escape');
  });

  it('a top-level id the renderer sent is not the one main submits', () => {
    const { provider, submitted } = started();
    provider.submitForwarded(
      decoded({ id: 'renderer-chosen', report: { id: 'the-report' } }) as never,
      7,
    );
    expect(submitted[0]?.id).toBe('the-report');
  });

  // The protocol checks only that `source` and `report` are objects. A renderer's `after` (or anything in the renderer) can break a field.
  // Round 13: such a report is never lost, and nothing is put back: it is sent with what fails the check left out or emptied (the
  // skeleton's structural strings only), told once. Only one assembly cannot build at all (no source type, no report) is dropped.
  describe('a forwarded report that is not a whole request is sent neutralised, told once; only an unassemblable one is dropped', () => {
    it.each<[string, Record<string, unknown>, string, (report: Record<string, unknown>) => void]>([
      [
        'signatures null',
        { signatures: null },
        "its report's signatures is not an array",
        (r) => expect(r.signatures).toEqual([]),
      ],
      [
        'labels a string',
        { labels: 'x' },
        "its report's labels is not an array",
        (r) => expect(r.labels).toEqual([]),
      ],
      [
        // review on #346: a list longer than the bound is left out, never a dropped report
        'labels longer than the bound',
        { labels: Array.from({ length: 1_001 }, () => 'x') },
        "its report's labels is longer than 1000 entries",
        (r) => expect(r.labels).toEqual([]),
      ],
      [
        'no report id',
        { id: undefined },
        "its report's id is not a string",
        (r) => expect('id' in r).toBe(false),
      ],
      [
        'attributes an array',
        { attributes: [] },
        "its report's attributes is not an object",
        (r) => expect(r.attributes).toEqual({}),
      ],
      [
        'a summary that is not a string',
        { summary: { secret: 1 } },
        "its report's summary is not a string",
        (r) => expect('summary' in r).toBe(false),
      ],
      [
        'two problems',
        { type: 1, severity: null },
        "its report's type is not a string; its report's severity is not a string",
        (r) => {
          expect('type' in r).toBe(false);
          expect('severity' in r).toBe(false);
        },
      ],
    ])('%s', (_name, report, problem, check) => {
      const onError = vi.fn();
      const onDropped = vi.fn();
      const { provider, submitted } = started({ onError, onDropped });
      provider.submitForwarded(decoded({ report, floodNoted: 3 }) as never, 4);
      expect(submitted).toHaveLength(1);
      check(submitted[0]?.report as unknown as Record<string, unknown>);
      // The request's id is the report's when that is a string; with none, the request has none (never `id: undefined`).
      const sent = submitted[0] as ReportingRequest;
      expect(Object.hasOwn(sent, 'id')).toBe('id' in sent.report);
      if ('id' in sent.report) expect(sent.id).toBe(sent.report.id);
      expect(submitted[0]?.report).toMatchObject({ electron_window_id: 4 });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String(onError.mock.calls[0]?.[0])).toBe(
        `Error: Bugsee: a report renderer window 4 forwarded is not a whole request (${problem}): sent with what fails the check left out or emptied`,
      );
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('a forwarded request is marked as already judged by the URL filters (the renderer applied its own)', () => {
      const { provider, submitted } = started({});
      provider.submitForwarded(decoded({}) as never, 4);
      expect(submitted).toHaveLength(1);
      expect(isUrlFiltered(submitted[0] as ReportingRequest)).toBe(true);
    });

    it('a source without a type is dropped too; a report without a note owes nothing more', () => {
      const onError = vi.fn();
      const onDropped = vi.fn();
      const { provider, submitted } = started({ onError, onDropped });
      provider.submitForwarded(decoded({ source: { mechanism: 'uncaught' } }) as never, 1);
      expect(submitted).toEqual([]);
      expect(String(onError.mock.calls[0]?.[0])).toMatch(/\(its source's type is not a string\)$/);
      expect(onDropped.mock.calls).toEqual([
        [0, 'dropping a forwarded report that is not a request'],
      ]);
    });

    it('a dropped one that carried a note: the drops it reported are owed again', () => {
      const onDropped = vi.fn();
      const { provider } = started({ onError: vi.fn(), onDropped });
      provider.submitForwarded(decoded({ source: {}, floodNoted: 5 }) as never, 1);
      expect(onDropped.mock.calls).toEqual([
        [5, 'dropping a forwarded report that is not a request'],
      ]);
    });

    // A renderer's report is JSON: an absent optional field may arrive as null, which is absent (core requestProblems), not a drop.
    it('null optional fields are absent: the report goes through, silently', () => {
      const onError = vi.fn();
      const onDropped = vi.fn();
      const { provider, submitted } = started({ onError, onDropped });
      const nulls = {
        summary: null,
        description: null,
        email: null,
        crash: null,
        userAttachments: null,
      };
      provider.submitForwarded(decoded({ report: nulls }) as never, 1);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.report).toMatchObject(nulls);
      expect(onError).not.toHaveBeenCalled();
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('a whole report goes through untouched by the check', () => {
      const onError = vi.fn();
      const { provider, submitted } = started({ onError });
      provider.submitForwarded(decoded({ report: { labels: ['a'], email: null } }) as never, 1);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.report.labels).toEqual(['a']);
      expect(onError).not.toHaveBeenCalled();
    });
  });

  it('names itself so a duplicate registration is detectable', () => {
    expect(new RendererIncidentProvider().name).toBe('electron-renderer-incident');
  });
});

describe('RendererIncidentProvider — rate limiting', () => {
  it('drops incidents beyond the per-window budget', () => {
    // A crash-looping or hostile renderer must not be able to flood the main session.
    const { provider, submitted } = started({ rateLimit: 3, now: () => 1000 });
    for (let i = 0; i < 10; i += 1) provider.submitForwarded(decoded() as never, 1);
    expect(submitted).toHaveLength(3);
  });

  it('budgets each window SEPARATELY — one noisy renderer must not silence another', () => {
    const { provider, submitted } = started({ rateLimit: 1, now: () => 1000 });
    provider.submitForwarded(decoded() as never, 1);
    provider.submitForwarded(decoded() as never, 1); // over budget for window 1
    provider.submitForwarded(decoded() as never, 2); // a different window still gets through
    expect(submitted).toHaveLength(2);
  });

  it('lets the window slide, so a long-lived app is not permanently muted', () => {
    let now = 1000;
    const { provider, submitted } = started({ rateLimit: 1, now: () => now });
    provider.submitForwarded(decoded() as never, 1);
    provider.submitForwarded(decoded() as never, 1);
    expect(submitted).toHaveLength(1);
    now += 61_000; // past the 60 s window
    provider.submitForwarded(decoded() as never, 1);
    expect(submitted).toHaveLength(2);
  });

  it('tells main what it drops over the budget: 1 for a detected incident, plus the drops its note reported (once counted noted in the renderer)', () => {
    const onDropped = vi.fn();
    const { provider, submitted } = started({ rateLimit: 1, now: () => 1000, onDropped });
    provider.submitForwarded(decoded() as never, 1); // within the budget: nothing dropped
    expect(onDropped).not.toHaveBeenCalled();
    provider.submitForwarded(decoded({ floodNoted: 4 }) as never, 1);
    provider.submitForwarded(decoded() as never, 1);
    provider.submitForwarded(
      decoded({ source: { type: 'error', mechanism: 'unhandledrejection' } }) as never,
      1,
    );
    expect(submitted).toHaveLength(1);
    const reason = 'dropping incidents a renderer window forwards beyond 1 a minute';
    expect(onDropped.mock.calls).toEqual([
      [5, reason],
      [1, reason],
      [1, reason],
    ]);
  });

  it('an incident that is not a detected error (a bug report, a logException report) is not counted as one, but its note is', () => {
    const onDropped = vi.fn();
    const { provider } = started({ rateLimit: 1, now: () => 1000, onDropped });
    provider.submitForwarded(decoded() as never, 1);
    provider.submitForwarded(
      decoded({ source: { type: 'error', mechanism: 'programmatic' }, floodNoted: 2 }) as never,
      1,
    );
    provider.submitForwarded(
      decoded({ source: { type: 'shake' }, report: { type: 'bug', summary: 'b' } }) as never,
      1,
    );
    provider.submitForwarded(
      decoded({ report: { type: 'bug', summary: 'b' } }) as never, // a bug report with a detected mechanism: still a bug report
      1,
    );
    expect(onDropped.mock.calls.map(([n]) => n)).toEqual([2, 0, 0]);
  });

  it('a throwing onDropped is contained (reported to onError), and the incident is still not submitted', () => {
    const onError = vi.fn();
    const boom = new Error('sink');
    const { provider, submitted } = started({
      rateLimit: 0,
      onError,
      onDropped: () => {
        throw boom;
      },
    });
    expect(() => provider.submitForwarded(decoded() as never, 1)).not.toThrow();
    expect(submitted).toEqual([]);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('clears its bookkeeping on stop so a restart is not still rate-limited', () => {
    const now = 1000;
    const provider = new RendererIncidentProvider({ rateLimit: 1, now: () => now });
    const submitted: ReportingRequest[] = [];
    provider.start({} as Client, (r) => submitted.push(r));
    provider.submitForwarded(decoded() as never, 1);
    provider.stop();
    provider.start({} as Client, (r) => submitted.push(r));
    provider.submitForwarded(decoded() as never, 1);
    expect(submitted).toHaveLength(2);
  });
});

describe('RendererIncidentProvider — render-process-gone incidents', () => {
  const dump = (name: string): HarvestedDump =>
    ({ name, data: new Uint8Array([1, 2]) }) as HarvestedDump;

  it('submits a crash report naming the reason and window', () => {
    const { provider, submitted } = started();
    provider.submitGone({ reason: 'oom', windowId: 5 });
    const report = submitted[0]?.report as unknown as Record<string, unknown>;
    expect(submitted[0]?.source).toMatchObject({ type: 'crash' });
    expect(report.electron_gone_reason).toBe('oom');
    expect(report.electron_window_id).toBe(5);
    expect(String(report.summary)).toContain('oom');
  });

  it('carries the exit code when Electron supplied one, and omits it otherwise', () => {
    const { provider, submitted } = started();
    provider.submitGone({ reason: 'crashed', windowId: 1, exitCode: 139 });
    provider.submitGone({ reason: 'crashed', windowId: 2 });
    expect((submitted[0]?.report as unknown as Record<string, unknown>).electron_exit_code).toBe(
      139,
    );
    expect(
      (submitted[1]?.report as unknown as Record<string, unknown>).electron_exit_code,
    ).toBeUndefined();
  });

  it('attaches a claimed minidump as a report attachment', async () => {
    const { provider, submitted } = started();
    await provider.submitGone({ reason: 'crashed', windowId: 1, dump: dump('r.dmp') });
    const attachments = (submitted[0]?.report as { attachments?: Array<{ name: string }> })
      .attachments;
    expect(attachments?.[0]?.name).toBe('r.dmp');
  });

  it('a report holding a dump asks to be keyed by the dump-derived nc- key; one without keeps the generated key (#731)', async () => {
    const { provider, submitted } = started();
    await provider.submitGone({ reason: 'crashed', windowId: 1, dump: dump('r.dmp') });
    provider.submitGone({ reason: 'oom', windowId: 1 });
    expect(idempotencyKeyOf(submitted[0] as ReportingRequest)).toBe(await nativeCrashKey('r.dmp'));
    expect(idempotencyKeyOf(submitted[0] as ReportingRequest)).toMatch(/^nc-[0-9a-f]{40}$/);
    expect(idempotencyKeyOf(submitted[1] as ReportingRequest)).toBeUndefined();
  });

  it('omits attachments entirely when no dump was claimed', () => {
    const { provider, submitted } = started();
    provider.submitGone({ reason: 'oom', windowId: 1 });
    expect((submitted[0]?.report as { attachments?: unknown }).attachments).toBeUndefined();
  });

  it('a gone incident is never refused by the per-window budget, nor spends it: a process dies once, its dump already claimed', () => {
    const { provider, submitted } = started({ rateLimit: 2, now: () => 1000 });
    for (let i = 0; i < 5; i += 1) provider.submitGone({ reason: 'crashed', windowId: 1 });
    expect(submitted).toHaveLength(5); // each is a real crash (a reloaded window that crashed again), each with its own dump
    provider.submitForwarded(decoded() as never, 1);
    provider.submitForwarded(decoded() as never, 1);
    provider.submitForwarded(decoded() as never, 1); // the budget (2) is the forwarded reports' alone
    expect(submitted).toHaveLength(7);
  });

  it('END TO END: a renderer that forwarded its whole budget, then crashed natively, still reports the crash WITH its claimed dump', async () => {
    const { provider, submitted } = started({ rateLimit: 10, now: () => 1000 });
    for (let i = 0; i < 10; i += 1) provider.submitForwarded(decoded() as never, 4);
    provider.submitForwarded(decoded() as never, 4); // the 11th forwarded report: over budget
    expect(submitted).toHaveLength(10);
    const marker = { session: 's1', dumpDir: '/dumps', generation: 1 } as never;
    const claimed: string[] = [];
    let harvests = 0;
    const handler = createRendererGoneHandler({
      marker: () => marker,
      source: {
        harvest: () => (harvests++ === 0 ? [] : [dump('crash.dmp')]),
        claim: (_m, name) => claimed.push(name),
      },
      submit: (incident) => provider.submitGone(incident),
      sleep: () => Promise.resolve(),
      dumpWaitMs: 100,
      dumpPollMs: 100,
    });
    await handler.handle(4, { reason: 'crashed' });
    expect(claimed).toEqual(['crash.dmp']); // claimed (deleted from the next launch's recovery)…
    expect(submitted).toHaveLength(11); // …and reported, not dropped
    const gone = submitted[10]?.report as {
      summary?: string;
      attachments?: Array<{ name: string }>;
    };
    expect(gone.summary).toBe('Renderer process gone: crashed');
    expect(gone.attachments?.[0]?.name).toBe('crash.dmp');
  });
});

describe('RendererIncidentProvider — error containment', () => {
  it('never throws outward when the report sink throws', () => {
    const errors: unknown[] = [];
    const provider = new RendererIncidentProvider({ onError: (e) => errors.push(e) });
    provider.start({} as Client, () => {
      throw new Error('sink boom');
    });
    expect(() => provider.submitForwarded(decoded() as never, 1)).not.toThrow();
    expect(() => provider.submitGone({ reason: 'oom', windowId: 1 })).not.toThrow();
    expect(errors).toHaveLength(2);
  });

  it('an onError that throws, or that rejects, never escapes either path nor leaves a rejection unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      let told = 0;
      // plain functions: a `vi.fn` would attach its own handlers to the promise it returns
      const sinks = [
        (): void => {
          told++;
          throw new Error('onError throws');
        },
        async (): Promise<void> => {
          told++;
          throw new Error('onError rejects');
        },
      ];
      for (const onError of sinks) {
        const provider = new RendererIncidentProvider({ onError });
        provider.start({} as Client, () => {
          throw new Error('sink boom');
        });
        expect(() => provider.submitForwarded(decoded() as never, 1)).not.toThrow();
        expect(() => provider.submitGone({ reason: 'oom', windowId: 1 })).not.toThrow();
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(told).toBe(4);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('swallows a sink failure silently when no onError is supplied', () => {
    const provider = new RendererIncidentProvider();
    provider.start({} as Client, () => {
      throw new Error('boom');
    });
    expect(() => provider.submitGone({ reason: 'oom', windowId: 1 })).not.toThrow();
  });
});

// Flood control (core `detected-report-limiter`) runs in the renderer that detects an error AND again in main. A renderer's budgets
// start over on every reload (a new page, a new client), so a page that throws on load and is reloaded would otherwise reach main at
// the per-window IPC budget (10 a minute) forever. Main's own limiter bounds the session as a whole (per signature across every window,
// and the long-window cap), counts what it drops and notes it on the next report sent. What the user asked for (a bug report) and the
// app's own `logException` are exempt by kind. A renderer that is GONE is a process crash (with its claimed minidump), never an in-page
// flood.
describe('RendererIncidentProvider — a forwarded note main drops stays owed', () => {
  it('through a real client: the drops a dropped forwarded report had noted are noted on the next report main sends', async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue, flush: async () => true, drop: vi.fn() },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'electron-main', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
      detectedReportLimit: { perSignature: 1 },
    });
    const provider = new RendererIncidentProvider({ rateLimit: 100 });
    client.addDetectionProvider(provider);
    client.launch();
    const crash = (reason: string) =>
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        summary: reason,
        crash: {
          exception_type: 'error',
          ndkCrash: false,
          handled: false,
          exception: {
            name: 'TypeError',
            reason,
            frames: [{ trace: 'at f (r.js:1:1)', user: true }],
          },
        },
      });
    const forward = (r: ReportingRequest, windowId: number, floodNoted?: number) =>
      provider.submitForwarded(
        {
          source: r.source,
          report: { ...r.report },
          timestamp: 1,
          ...(floodNoted !== undefined ? { floodNoted } : {}),
        } as never,
        windowId,
      );
    forward(crash('boom'), 1); // sent
    forward(crash('boom'), 2, 7); // the renderer's 7 drops, noted there; main drops this repeat
    forward(crash('another'), 3);
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect((enqueue.mock.calls[1]?.[0].request as { description?: string }).description).toBe(
      'Not sent (flood control): 8 detected reports since the previous detected report sent.',
    );
    await client.stop();
  });
});

describe('RendererIncidentProvider — what the per-window budget drops is noted by main', () => {
  it('through a real client: the dropped incident and the drops it carried are noted on the next detected report main sends; told once', async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: { enqueue, flush: async () => true, drop: vi.fn() },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'electron-main', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
      onError,
    });
    const provider = new RendererIncidentProvider({
      rateLimit: 1,
      now: () => 1000,
      onDropped: (count, reason) => asInternalClient(client).noteDroppedUpstream(count, reason),
    });
    client.addDetectionProvider(provider);
    client.launch();
    const forward = (summary: string, windowId: number, floodNoted?: number) => {
      const r = createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        summary,
      });
      provider.submitForwarded(
        {
          source: r.source,
          report: { ...r.report },
          timestamp: 1,
          ...(floodNoted !== undefined ? { floodNoted } : {}),
        } as never,
        windowId,
      );
    };
    forward('first', 1); // sent
    forward('over budget', 1, 6); // dropped here: itself + the 6 it carried
    forward('over budget again', 1); // dropped here: itself
    forward('another window', 2);
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect((enqueue.mock.calls[1]?.[0].request as { description?: string }).description).toBe(
      'Not sent (flood control): 8 detected reports since the previous detected report sent.',
    );
    expect(
      onError.mock.calls.filter(([e]) => /forwards beyond 1 a minute/.test(String(e))),
    ).toHaveLength(1);
    await client.stop();
  });
});

describe('RendererIncidentProvider — flood control: main bounds forwarded incidents too', () => {
  it('a forwarded DETECTED incident is limited in main (not marked exempt)', () => {
    const { provider, submitted } = started();
    provider.submitForwarded(decoded() as never, 7);
    expect(submitted.map(floodControlExemption)).toEqual([undefined]);
  });

  it('a forwarded bug report and a forwarded logException report stay exempt by kind', () => {
    const { provider, submitted } = started();
    provider.submitForwarded(
      {
        ...decoded({ report: { type: 'bug' } }),
        source: { type: 'bug', mechanism: 'programmatic' },
      } as never,
      7,
    );
    provider.submitForwarded(
      {
        ...decoded({ report: { type: 'error' } }),
        source: { type: 'error', mechanism: 'programmatic' },
      } as never,
      7,
    );
    expect(submitted.map(floodControlExemption)).toEqual(['bug', 'not-detected']);
  });

  it('a render-process-gone incident is exempt (a process crash, its minidump already claimed)', () => {
    const { provider, submitted } = started();
    provider.submitGone({ reason: 'crashed', windowId: 3 });
    expect(submitted.map(floodControlExemption)).toEqual(['marked']);
  });

  it('through a real client: of 8 identical forwarded crashes from 8 windows (a reloading page) main sends 5; all 8 gone incidents go', async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline: { enqueue, flush: async () => true, drop: vi.fn() },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'electron-main', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
    });
    const provider = new RendererIncidentProvider({ rateLimit: 100 });
    client.addDetectionProvider(provider);
    client.launch();
    const crash = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      summary: 'renderer boom',
      crash: {
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: {
          name: 'TypeError',
          reason: 'x',
          frames: [{ trace: 'at f (r.js:1:1)', user: true }],
        },
      },
    });
    for (let i = 0; i < 8; i++) {
      provider.submitForwarded(
        { source: crash.source, report: { ...crash.report }, timestamp: 1 } as never,
        100 + i, // every reload is a fresh renderer budget; main's per-signature budget is shared by all of them
      );
      provider.submitGone({ reason: 'crashed', windowId: 2 });
    }
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(13);
    const summaries = enqueue.mock.calls.map(([b]) => (b.request as { summary?: string }).summary);
    expect(summaries.filter((s) => s === 'renderer boom')).toHaveLength(5);
  });
});

// Two forwarded reports in flight at once, through a real client and the REAL (fs) marker store main uses. Before each had an id of its
// own, both wrote `undefined.marker`, the first to settle removed it, and the other incident was left with no marker at all.
describe('RendererIncidentProvider — concurrent forwarded reports keep a marker each (the real marker store)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('settling one removes only its own marker; the other survives and is read back by the next launch', async () => {
    const markers = mkdtempSync(join(tmpdir(), 'bugsee-electron-markers-'));
    dir = markers;
    const store = createNodeReportMarkerStore(markers);
    const settle: Array<(result: UploadResult) => void> = [];
    const enqueue = vi.fn<UploadPipeline['enqueue']>(
      () => new Promise<UploadResult>((resolve) => settle.push(resolve)),
    );
    const client = createClient({
      uploadPipeline: { enqueue, flush: async () => true, drop: vi.fn() },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'electron-main', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
      reportMarkers: { store, generation: 1 },
    });
    const provider = new RendererIncidentProvider({ rateLimit: 100 });
    client.addDetectionProvider(provider);
    client.launch();
    const forward = (summary: string, windowId: number, withId: boolean) => {
      const { source, report } = createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        summary,
      });
      // A renderer whose report id is not a plain token: main must still name the marker (by its own key).
      provider.submitForwarded(
        { source, report: withId ? report : { ...report, id: '../escape' }, timestamp: 1 } as never,
        windowId,
      );
      return report.id;
    };
    const firstId = forward('first', 1, true);
    forward('second', 2, false);
    // Both markers are written at submit, before either is assembled (the pipeline assembles one report at a time), each under the
    // client's own key for that submission: never the renderer's id, never `undefined`.
    const files = readdirSync(markers);
    expect(files).toHaveLength(2);
    expect(files).not.toContain(`${firstId}.marker`);
    expect(files).not.toContain('undefined.marker');
    expect(
      store
        .list()
        .map((m) => m.request.report.summary)
        .sort(),
    ).toEqual(['first', 'second']);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    settle[0]?.({ ok: true }); // the first settles: its own marker goes, and only it
    await vi.waitFor(() => expect(readdirSync(markers)).toHaveLength(1));
    const left = createNodeReportMarkerStore(markers).list(); // what the next launch's recovery reads
    expect(left.map((m) => m.request.report.summary)).toEqual(['second']);
    expect(readdirSync(markers)).toEqual([`${left[0]?.request.id}.marker`]);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    settle[1]?.({ ok: true });
    await vi.waitFor(() => expect(readdirSync(markers)).toEqual([]));
    await client.stop();
  });

  it('two renderers forwarding the SAME id keep two markers; the next launch reads both', async () => {
    const markers = mkdtempSync(join(tmpdir(), 'bugsee-electron-markers-'));
    dir = markers;
    const store = createNodeReportMarkerStore(markers);
    const client = createClient({
      uploadPipeline: {
        enqueue: () => new Promise<UploadResult>(() => {}), // main dies before either is delivered
        flush: async () => true,
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'electron-main', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
      reportMarkers: { store, generation: 1 },
    });
    const provider = new RendererIncidentProvider({ rateLimit: 100 });
    client.addDetectionProvider(provider);
    // A handler reads `request.id` as the type promises: a string, the renderer report's own id (what `createReportingRequest` gives
    // every request). It names nothing: each submission is still stored under the client's own key.
    const seen: unknown[] = [];
    client.setReportHandler({
      before: (request) => {
        seen.push(request.id);
        return request;
      },
    });
    client.launch();
    for (const [summary, windowId] of [
      ['from window 1', 1],
      ['from window 2', 2],
    ] as const) {
      const { source, report } = createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        summary,
        id: 'renderer-1',
      });
      provider.submitForwarded({ source, report, timestamp: 1 } as never, windowId);
    }
    const left = createNodeReportMarkerStore(markers).list(); // what the next launch's recovery reads
    expect(left.map((m) => m.request.report.summary).sort()).toEqual([
      'from window 1',
      'from window 2',
    ]);
    expect(readdirSync(markers)).toHaveLength(2);
    expect(readdirSync(markers)).not.toContain('renderer-1.marker');
    expect(seen).toEqual(['renderer-1', 'renderer-1']);
  });

  // `ReportHandler.before` FAILS OPEN on main too (owner decision 2026-12-06): a forwarded renderer report is never lost to main's handler.
  it("main's `before` that throws, returns garbage or deletes the report: each forwarded report is still SENT, told once; null vetoes", async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: { enqueue, flush: async () => true, drop: vi.fn() },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'electron-main', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
      onError,
    });
    const provider = new RendererIncidentProvider({ rateLimit: 100 });
    client.addDetectionProvider(provider);
    client.setReportHandler({
      before: (request) => {
        const summary = request.report.summary;
        if (summary === 'throws') throw new Error('main scrubber bug');
        if (summary === 'undefined') return undefined as unknown as null;
        if (summary === 'async') return Promise.resolve(request) as unknown as null;
        if (summary === 'deletes the report') {
          delete (request as unknown as Record<string, unknown>).report;
          return request;
        }
        if (summary === 'vetoed') return null;
        return request;
      },
    });
    client.launch();
    for (const summary of ['throws', 'undefined', 'async', 'deletes the report', 'vetoed']) {
      const { source, report } = createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        summary,
      });
      provider.submitForwarded({ source, report, timestamp: 1 } as never, 1);
    }
    await client.flush();
    expect(enqueue.mock.calls.map(([bundle]) => bundle.request.summary)).toEqual([
      'throws',
      'undefined',
      'async',
      'Error', // a deleted report is never put back: a minimal one is sent, with assembly's default summary
    ]);
    expect(onError).toHaveBeenCalledTimes(5); // a throw is told twice: the throw, and what was sent
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'main scrubber bug' }));
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'ReportHandler.before threw: the report was sent as the request stood when it threw',
      }),
    );
    await client.stop();
  });
});
