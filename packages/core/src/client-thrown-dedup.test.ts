import { BugseeOption, Severity } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import { asInternalClient, createClient } from './client';
import type { CaptureStore, DetectionProvider } from './contracts';
import type { CrashJson } from './crash';
import { checkOrSetAlreadyCaught, INSTANCE_DEDUP_WINDOW_MS } from './dedup';
import { exemptFromFloodControl } from './detected-report-limiter';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import { createMemoryCaptureStore } from './memory-capture-store';
import { COMMON_OPTION_DEFINITIONS, resolveLaunchOptions } from './options';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import { createReportingRequest, type ReportingRequest, settleEmail } from './reporting';
import type { Bundle, UploadPipeline } from './transport';
import type { TriggerPipeline } from './trigger-pipeline';

// One thrown object is ONE report, whichever path takes it first. A wrapper that captures an error with
// `logException` and rethrows it (a Service Worker `withBugseeEvent` handler) hands the SAME object to the
// global `error` detector next; before, the detector reported it again as a crash, and the different report
// type made it a second issue.

/** Let the microtask queue drain (the drop notice is told a microtask after the drop). */
const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup(
  options: {
    captureRateLimit?: { limit: number; windowMs: number };
    onReportSite?: (error: unknown) => void;
    onError?: (error: unknown) => void;
    isEnabled?: (option: string) => boolean;
    limitDetectedReports?: boolean;
    launchOptionsExtra?: Record<string, unknown>;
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
  const { launchOptionsExtra, ...clientOptions } = options;
  const client = createClient({
    triggerPipeline: { report } as TriggerPipeline,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    clock: { wallNow: () => now, monotonicNow: () => now },
    ...(launchOptionsExtra === undefined
      ? {}
      : {
          launchOptions: resolveLaunchOptions(
            launchOptionsExtra,
            COMMON_OPTION_DEFINITIONS,
            () => {},
          ).options,
        }),
    ...clientOptions,
  });
  client.addDetectionProvider(provider);
  client.launch();
  expect(sink).toBeTypeOf('function'); // a never-wired sink would make every "not reported" below vacuous
  const detect = (
    thrown: unknown,
    type: 'crash' | 'error' = 'crash',
    crash?: CrashJson,
    mechanism: 'uncaught' | 'unhandledrejection' = 'uncaught',
  ): unknown =>
    sink?.(
      createReportingRequest({
        source: { type, mechanism },
        thrown,
        ...(crash === undefined ? {} : { crash }),
      }),
    );
  const types = (): string[] =>
    report.mock.calls.map((call) => (call[0] as ReportingRequest).source.type);
  const advance = (ms: number): void => {
    now += ms;
  };
  const last = (): ReportingRequest => report.mock.calls.at(-1)?.[0] as ReportingRequest;
  return {
    client,
    report,
    detect,
    types,
    advance,
    last,
    sink: (request: ReportingRequest) => sink?.(request),
  };
}

describe('createClient — one thrown object is one report across logException and detection', () => {
  // The SDK's own URL filter (an extension-only stack) dropping a DETECTED report is not the application's veto: the application's
  // `window.addEventListener('unhandledrejection', (e) => logException(e.reason))` of the same object is an explicit report, never dropped.
  it('an extension-only detected report dropped by the URL filter does not silence an explicit logException of the same object', async () => {
    const { client, detect, report } = setup();
    const error = new Error('from an extension');
    const crash: CrashJson = {
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: {
        name: 'Error',
        frames: [
          {
            trace: 'at f (chrome-extension://abc/a.js:1:1)',
            user: false,
            data: { source: 'chrome-extension://abc/a.js', line: 1 },
          },
        ],
      },
    };
    detect(error, 'error', crash, 'unhandledrejection');
    expect(report).not.toHaveBeenCalled(); // the detected report was dropped
    expect(await client.logException(error)).toEqual({ ok: true }); // the application's own report is still asked and sent
    expect(report).toHaveBeenCalledTimes(1);
  });

  const extensionCrash = (source: string): CrashJson => ({
    exception_type: 'error',
    ndkCrash: false,
    handled: false,
    exception: {
      name: 'Error',
      frames: [
        {
          trace: `at f (${source})`,
          user: !source.includes('extension'),
          data: { source, line: 1 },
        },
      ],
    },
  });

  it('an adapter-filed DETECTED logException (React boundary, zone rejection) the URL filter drops does not silence the explicit one', async () => {
    const { client } = setup();
    const error = new Error('from an extension');
    Object.assign(error, { stack: 'Error: x\n    at a (chrome-extension://abc/a.js:1:2)' });
    const internal = asInternalClient(client);
    expect(await internal.logException(error, { mechanism: 'uncaught', detected: true })).toEqual({
      ok: false,
    });
    expect(await client.logException(error)).toEqual({ ok: true });
  });

  it('an ignoreScriptUrls drop forgets too: the explicit logException of the same object is sent', async () => {
    const { client, detect, report } = setup({
      launchOptionsExtra: { ignoreScriptUrls: ['cdn.widget'] },
    });
    const error = new Error('from a widget');
    detect(error, 'error', extensionCrash('https://cdn.widget/a.js'), 'unhandledrejection');
    expect(report).not.toHaveBeenCalled();
    expect(await client.logException(error)).toEqual({ ok: true });
  });

  it('a URL-filter drop of a REPEAT detection erases nothing an earlier report left for the object', async () => {
    const { client, detect, types } = setup({
      launchOptionsExtra: { ignoreScriptUrls: ['cdn.widget'] },
    });
    const error = new Error('from a widget');
    Object.assign(error, { stack: 'Error: x\n    at a (https://cdn.widget/a.js:1:2)' });
    await client.logException(error); // an explicit report: sent (never URL-filtered)
    detect(error, 'crash', extensionCrash('https://cdn.widget/a.js')); // the rethrow: its crash is URL-dropped
    await client.logException(error); // still the same incident: the dedup entry of the sent report stands
    expect(types()).toEqual(['error']);
  });

  it('one incident met by an adapter AND a global detector is counted once in the drop notice', async () => {
    const onError = vi.fn();
    const { client, detect } = setup({ onError });
    for (let i = 0; i < 5; i++) {
      const error = new Error(`ext ${i}`);
      Object.assign(error, { stack: 'Error: x\n    at a (chrome-extension://abc/a.js:1:2)' });
      await asInternalClient(client).logException(error, { mechanism: 'uncaught', detected: true });
      detect(error, 'crash', extensionCrash('chrome-extension://abc/a.js'));
    }
    await flushMicrotasks(); // the notice is told a microtask after the drop
    const notices = onError.mock.calls.map((call) => String(call[0]));
    expect(notices).toHaveLength(1); // the 1st incident: the 10th drop never came, 5 incidents
    expect(notices[0]).toContain('Dropped 1 detected');
  });

  it('an adapter-filed detected report the URL filter drops does not erase the application veto of the object', async () => {
    const { client, detect, report } = setup();
    const error = new Error('from an extension');
    Object.assign(error, { stack: 'Error: x\n    at a (chrome-extension://abc/a.js:1:2)' });
    client.setReportHandler({ before: () => null }); // the application vetoes the crash
    detect(error, 'crash');
    client.setReportHandler({});
    expect(
      await asInternalClient(client).logException(error, {
        mechanism: 'unhandledrejection',
        detected: true,
      }),
    ).toEqual({ ok: false }); // URL-dropped
    detect(error, 'crash'); // the crash is still behind the application's veto
    expect(report).not.toHaveBeenCalled();
  });

  it('the drop notice may logException the object synchronously from onError: it is sent (the detector has let go of it)', async () => {
    let client: ReturnType<typeof setup>['client'] | undefined;
    const error = new Error('from an extension');
    Object.assign(error, { stack: 'Error: x\n    at a (chrome-extension://abc/a.js:1:2)' });
    const sent: Promise<unknown>[] = [];
    const ctx = setup({
      onError: () => void sent.push(client?.logException(error) ?? Promise.resolve()),
    });
    client = ctx.client;
    ctx.detect(error, 'crash', extensionCrash('chrome-extension://abc/a.js'), 'unhandledrejection');
    expect(ctx.report).not.toHaveBeenCalled(); // dropped
    await flushMicrotasks();
    expect(sent).toHaveLength(1);
    expect(await sent[0]).toEqual({ ok: true });
    expect(ctx.types()).toEqual(['error']);
  });

  it('a reused request keeps no URL-drop decision of an earlier pass: the application veto of its second pass is recorded', async () => {
    const { client, sink, report } = setup();
    const error = new Error('reused');
    const request = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      thrown: error,
      crash: extensionCrash('chrome-extension://abc/a.js'),
    });
    sink(request); // URL-dropped (extension-only)
    (request.report.crash as CrashJson).exception.frames = extensionCrash(
      'https://app.example/main.js',
    ).exception.frames; // now the application's
    client.setReportHandler({ before: () => null }); // the application vetoes it
    sink(request);
    client.setReportHandler({});
    sink(
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        thrown: error,
        crash: extensionCrash('https://app.example/main.js'),
      }),
    ); // a repeat detection of the object: behind the veto
    expect(report).not.toHaveBeenCalled();
  });

  // Round 16: a veto belongs to ITS occurrence. An earlier occurrence's veto of the object (an expired dedup window) used to be MERGED
  // into the new occurrence's, so the error the app logs for its vetoed crash was silenced without asking `before`.
  it('a veto from an EXPIRED window does not merge into a new occurrence: the error logged for its vetoed crash is asked and sent', async () => {
    const { client, detect, types, advance } = setup();
    const seen: string[] = [];
    let veto = true;
    client.setReportHandler({
      before: (request) => {
        seen.push(request.report.type);
        return veto ? null : request;
      },
    });
    const error = new Error('reused across occurrences');
    expect(await client.logException(error)).toEqual({ ok: false }); // occurrence 1: its error vetoed
    advance(INSTANCE_DEDUP_WINDOW_MS + 1);
    detect(error); // occurrence 2: its crash vetoed
    veto = false;
    expect(await client.logException(error)).toEqual({ ok: true }); // the error the app logs for the vetoed crash
    expect(seen).toEqual(['error', 'crash', 'error']);
    expect(types()).toEqual(['error']);
  });

  it('within ONE window the vetoes of an object still merge: its vetoed error and crash both stay quiet', async () => {
    const { client, detect, types } = setup();
    const seen: string[] = [];
    let veto = true;
    client.setReportHandler({
      before: (request) => {
        seen.push(request.report.type);
        return veto ? null : request;
      },
    });
    const error = new Error('vetoed twice in one occurrence');
    expect(await client.logException(error)).toEqual({ ok: false });
    detect(error); // its crash: a type not vetoed yet, asked and vetoed
    veto = false;
    expect(await client.logException(error)).toEqual({ ok: false }); // its error: vetoed in this occurrence
    detect(error);
    expect(seen).toEqual(['error', 'crash']);
    expect(types()).toEqual([]);
  });

  it('the detector skips an error logException already took (the withBugseeEvent rethrow)', async () => {
    const { client, detect, types } = setup();
    const error = new Error('sw fetch handler boom');
    await asInternalClient(client).logException(error, { mechanism: 'uncaught', uncaught: true });
    detect(error);
    expect(types()).toEqual(['crash']);
  });

  // Merged with the stackless follow-up's sink answer (`false` = DROPPED, may be reported again): a dedup hit is FINAL, whether it
  // upgraded the report, stood behind a veto or was a repeat; only a flood-control drop answers `false`.
  it('a dedup hit answers the detector `true` (accounted for), never `false` (dropped, report again)', async () => {
    const { client, detect } = setup();
    const logged = new Error('logged, then rethrown');
    await client.logException(logged);
    expect(detect(logged, 'error')).toBe(true); // a rejection of it: the error already stands for it
    expect(detect(logged)).toBe(true); // its crash: upgraded or filed, either way accounted for
    const detected = new Error('detected twice');
    expect(detect(detected, 'error')).toBe(true);
    expect(detect(detected, 'error')).toBe(true); // a repeat within the window
  });

  // Merged with the stackless follow-up: a claim that ends in NO report (the queue refused it, the submit threw, flood control dropped
  // it) is forgotten, so a crash of the same object is filed instead of standing behind an earlier occurrence's veto. Round 15: the old veto
  // is of a CRASH (a veto silences only its own type, so only an old crash veto could hide the new crash).
  describe.each([
    ['the report queue refuses it', 'refuse'],
    ['the pipeline hand-off throws', 'throw'],
    ['flood control drops it', 'flood'],
  ] as const)('a detection that ends in no report because %s is forgotten', (_name, how) => {
    it('a crash of the same object is filed, not lost behind the veto of an earlier occurrence', () => {
      let now = 0;
      let mode: 'ok' | 'refuse' | 'throw' | 'flood' = 'ok';
      const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
      let sink: ((request: ReportingRequest) => unknown) | undefined;
      const client = createClient({
        triggerPipeline: {
          report: (request) => {
            if (mode === 'throw') throw new Error('hand-off failed');
            return report(request);
          },
          accepts: () => mode !== 'refuse',
        } as TriggerPipeline,
        scheduler: { setInterval: () => 'h', clearInterval: () => {} },
        clock: { wallNow: () => now, monotonicNow: () => now },
        onError: () => {},
        detectedReportLimit: {
          perSignature: 1,
          perSignatureWindowMs: 1e9,
          maxReports: 1000,
          maxReportsWindowMs: 1e9,
        },
      });
      client.addDetectionProvider({
        name: 'global-error',
        start: (_c, submit) => {
          sink = submit;
        },
        stop: () => {},
      });
      client.launch();
      const detect = (thrown: unknown, type: 'crash' | 'error', summary?: string): unknown =>
        sink?.(
          createReportingRequest({
            source: { type, mechanism: 'uncaught' },
            thrown,
            ...(summary !== undefined ? { summary } : {}),
          }),
        );
      const reused = new Error('a reused object');
      client.setReportHandler({ before: () => null });
      detect(reused, 'crash'); // occurrence 1: its crash vetoed, this client stays quiet behind it
      client.setReportHandler({});
      now += INSTANCE_DEDUP_WINDOW_MS + 1; // occurrence 2 is a new claim
      if (how === 'flood') {
        expect(detect(new Error('another'), 'error', 'same')).toBe(true); // spends the signature's budget
        expect(detect(reused, 'error', 'same')).toBe(false); // occurrence 2: flood-dropped
        report.mockClear();
        detect(reused, 'crash'); // the crash of occurrence 2, within its window
        expect(report.mock.calls.map(([request]) => request.source.type)).toEqual(['crash']);
        return;
      }
      mode = how;
      if (how === 'throw') {
        expect(() => detect(reused, 'error')).toThrow('hand-off failed');
      } else {
        expect(detect(reused, 'error')).toBe(false); // dropped: no report stands for it
      }
      mode = 'ok';
      detect(reused, 'crash'); // the crash of occurrence 2, within its window
      expect(report.mock.calls.map(([request]) => request.source.type)).toEqual(['crash']);
    });

    // Round 17: the forget is of THAT claim. Its `before` outlived the window and took the object again (a NEW claim, whose crash it
    // vetoed); the drop forgot the newer claim's veto too, so a repeat of the vetoed crash in ITS window was filed, unasked by the veto.
    it.skipIf(how === 'flood')(
      'forgets only its OWN claim, never a newer one taken while its handler ran',
      () => {
        let now = 0;
        let mode: 'ok' | 'refuse' | 'throw' = 'ok';
        const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
        let sink: ((request: ReportingRequest) => unknown) | undefined;
        const client = createClient({
          triggerPipeline: {
            report: (request) => {
              if (mode === 'throw') throw new Error('hand-off failed');
              return report(request);
            },
            accepts: () => mode !== 'refuse',
          } as TriggerPipeline,
          scheduler: { setInterval: () => 'h', clearInterval: () => {} },
          clock: { wallNow: () => now, monotonicNow: () => now },
          onError: () => {},
        });
        client.addDetectionProvider({
          name: 'global-error',
          start: (_c, submit) => {
            sink = submit;
          },
          stop: () => {},
        });
        client.launch();
        const detect = (thrown: unknown, type: 'crash' | 'error'): unknown =>
          sink?.(createReportingRequest({ source: { type, mechanism: 'uncaught' }, thrown }));
        const reused = new Error('a reused object');
        const seen: string[] = [];
        client.setReportHandler({
          before: (request) => {
            seen.push(request.report.type);
            if (seen.length === 1) {
              now += INSTANCE_DEDUP_WINDOW_MS + 1; // occurrence 1's handler outlives the window
              detect(reused, 'crash'); // occurrence 2, a new claim: its crash is vetoed (below)
              mode = how as 'refuse' | 'throw'; // occurrence 1 then ends in no report
              return request;
            }
            return null;
          },
        });
        if (how === 'throw') {
          expect(() => detect(reused, 'error')).toThrow('hand-off failed');
        } else {
          expect(detect(reused, 'error')).toBe(false);
        }
        mode = 'ok';
        expect(detect(reused, 'crash')).toBe(true); // occurrence 2's crash again, in its window: quiet behind its veto, not asked
        expect(seen).toEqual(['error', 'crash']);
        expect(report).not.toHaveBeenCalled();
      },
    );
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

  // Review on #346: a detection FLOOD CONTROL dropped ends in no report, so the object is let go entirely (its claim too): the app's own
  // logException of that object (an error listener, a catch that logs and rethrows) is not flood-controlled and files it.
  it('an error whose detection flood control DROPPED is reported by a logException of it', async () => {
    const { client, detect, types } = setup({ limitDetectedReports: true });
    for (let i = 0; i < 5; i += 1) detect(new Error('the same fault'));
    const error = new Error('the same fault');
    expect(detect(error)).toBe(false); // the sixth of one signature: dropped
    expect(types()).toHaveLength(5);
    expect(await client.logException(error)).toEqual({ ok: true });
    expect(types()).toEqual(['crash', 'crash', 'crash', 'crash', 'crash', 'error']);
  });

  // Round 15 (K20): the storm drop does not mark the error either, so the SAME error logged again once a token is back is reported (a
  // mark would make the repeat a dedup hit: the error never reported at all).
  it('an error logException DROPPED by the rate limit is reported when logged again after the window', async () => {
    // A 1 s window: the token is back long before the 10 s instance-dedup window would have let a mark expire.
    const { client, types, advance } = setup({ captureRateLimit: { limit: 1, windowMs: 1_000 } });
    await client.logException(new Error('spends the only token'));
    const error = new Error('dropped, then logged again');
    expect(await client.logException(error)).toEqual({ ok: false });
    advance(1_001);
    expect(1_001).toBeLessThan(INSTANCE_DEDUP_WINDOW_MS);
    expect(await client.logException(error)).toEqual({ ok: true });
    expect(types()).toEqual(['error', 'error']);
  });

  // Round 15 (owner rule: only an explicit null from `before` vetoes THAT report): a veto is remembered WITH the type of the report it
  // dropped. A report of the same type stays quiet behind it; a report of another type (the crash the logged error turned out to be,
  // the rejection after a vetoed crash) is a detected report of its own, through its own filters.
  it('a vetoed logException still took the error: a repeat of the same type stays quiet behind the veto', async () => {
    const { client, detect, types } = setup();
    client.setReportHandler({ before: () => null });
    const error = new Error('vetoed');
    expect(await client.logException(error)).toEqual({ ok: false });
    client.setReportHandler(null);
    expect(detect(error, 'error')).toBe(true); // accounted for: the veto stands for it
    expect(await client.logException(error)).toEqual({ ok: false });
    expect(checkOrSetAlreadyCaught(error, 0)).toBe(true);
    expect(types()).toEqual([]);
  });

  it('a type-gated veto of the logged error does not drop the crash: it runs its own filters (catch { logException(e); throw e })', async () => {
    const { client, detect, types, last } = setup();
    const seen: string[] = [];
    client.setReportHandler({
      before: (request) => {
        seen.push(request.report.type);
        return request.report.type === 'error' ? null : request;
      },
    });
    const error = new Error('logged, vetoed as an error, then escapes');
    expect(await client.logException(error)).toEqual({ ok: false });
    expect(detect(error)).toBe(true);
    expect(seen).toEqual(['error', 'crash']);
    expect(types()).toEqual(['crash']);
    expect(last().report.type).toBe('crash');
    expect(last().source).toEqual({ type: 'crash', mechanism: 'uncaught' }); // the detector's own report, not an upgrade
    detect(error); // the crash now stands for the object: a repeat stays quiet
    expect(types()).toEqual(['crash']);
  });

  it('the crash after a vetoed error is vetoed in turn by a `before` that drops crashes too: nothing filed, nothing thrown', async () => {
    const { client, detect, types } = setup();
    client.setReportHandler({ before: () => null });
    const error = new Error('dropped twice');
    await client.logException(error);
    client.setReportHandler({
      before: (request) => (request.report.type === 'crash' ? null : request),
    });
    expect(detect(error)).toBe(true);
    expect(types()).toEqual([]);
    expect(detect(error, 'error')).toBe(true); // vetoed as an error first: the same type stays quiet
    expect(types()).toEqual([]);
  });

  it('a vetoed crash does not silence a later report of another type (the rejection, the logged error)', async () => {
    const { client, detect, types } = setup();
    client.setReportHandler({
      before: (request) => (request.report.type === 'crash' ? null : request),
    });
    const rejected = new Error('crash vetoed, rejection reported');
    expect(detect(rejected)).toBe(true);
    expect(detect(rejected, 'error')).toBe(true);
    expect(types()).toEqual(['error']);
    const logged = new Error('crash vetoed, then logged');
    detect(logged);
    await client.logException(logged);
    expect(types()).toEqual(['error', 'error']);
    detect(logged); // its crash: the logged error stands for it now; the UPGRADE candidate is a crash, which this `before` drops
    expect(types()).toEqual(['error', 'error']); // the error stays the one report, unchanged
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

  it('a vetoed detection report still took the object: a later report of the SAME type is a no-op', async () => {
    const { client, detect, report } = setup();
    client.setReportHandler({ before: () => null });
    const error = new Error('vetoed rejection');
    detect(error, 'error');
    client.setReportHandler(null);
    expect(await client.logException(error)).toEqual({ ok: false });
    expect(detect(error, 'error')).toBe(true);
    expect(report).not.toHaveBeenCalled();
  });

  it('a vetoed CRASH detection does not make a later logException of the object a no-op (another type)', async () => {
    const { client, detect, types } = setup();
    client.setReportHandler({ before: () => null });
    const error = new Error('vetoed crash');
    detect(error);
    client.setReportHandler(null);
    expect(await client.logException(error)).toEqual({ ok: true });
    expect(types()).toEqual(['error']);
    expect(await client.logException(error)).toEqual({ ok: false }); // now the error stands for it
    // ...and logException({ uncaught: true }) of a vetoed crash is the same type: quiet
    client.setReportHandler({ before: () => null });
    const again = new Error('vetoed crash, logged as uncaught');
    detect(again);
    client.setReportHandler(null);
    expect(await asInternalClient(client).logException(again, { uncaught: true })).toEqual({
      ok: false,
    });
    expect(types()).toEqual(['error']);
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
    /** Flood control of detected reports (the stackless follow-up): on by default, as in production. */
    detectedReportLimit?: false;
  } = {},
) {
  let now = 0;
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => {
    await options.gate;
    return { ok: true };
  });
  const markerTypes: string[] = []; // read AT put time: the marker may share objects with the live report
  const markerHandled: unknown[] = []; // the `crash.json` handled flag each marker write carried
  const put = vi.fn<(marker: ReportMarker) => void>((marker) => {
    markerTypes.push(marker.request.report.type);
    markerHandled.push((marker.request.report.crash as { handled?: boolean } | undefined)?.handled);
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
    clock: { wallNow: () => now, monotonicNow: () => now },
    ...(options.captureStore !== undefined ? { captureStore: options.captureStore } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.detectedReportLimit !== undefined
      ? { detectedReportLimit: options.detectedReportLimit }
      : {}),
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
  const detect = (
    thrown: unknown,
    type: 'crash' | 'error' = 'crash',
    mechanism: 'uncaught' | 'unhandledrejection' = 'uncaught',
  ): unknown => sink?.(createReportingRequest({ source: { type, mechanism }, thrown }));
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
  const advance = (ms: number): void => {
    now += ms;
  };
  return {
    client,
    detect,
    enqueue,
    put,
    markerTypes,
    markerHandled,
    uploaded,
    crashJsonOf,
    advance,
  };
}

describe('createClient — the URL filters and the crash upgrade of a logged report', () => {
  it('the crash upgrade of a logged extension-only error is not URL-filtered: one report, the crash, and no drop notice', async () => {
    const onError = vi.fn();
    const { client, detect, uploaded } = built({ onError });
    const error = new Error('escaped');
    Object.assign(error, { stack: 'Error: x\n    at a (chrome-extension://abc/a.js:1:2)' });
    const logged = client.logException(error); // the application's own report: explicit, never filtered; unread yet
    detect(error); // the error escapes: its crash upgrades the unread report
    await logged;
    await client.flush();
    expect(onError).not.toHaveBeenCalled(); // no "Dropped" notice
    expect(uploaded().map((request) => request.type)).toEqual(['crash']);
  });
});

// Round 17: what an occurrence leaves for the object (its report, its veto, or nothing) is keyed by ITS claim. A `before` that outlived
// the dedup window and, meanwhile, saw the object taken again (a NEW claim, its own occurrence) used to write onto that newer claim.
// The reports are unread here (a real trigger pipeline), so a crash detector meeting the object may still upgrade the one that
// stands for it: which one does is what tells the claims apart.
describe('createClient — an occurrence writes only under its own claim', () => {
  type Built = ReturnType<typeof built>;
  const again = [
    ['logException', (c: Built, e: Error) => c.client.logException(e)],
    ['a detector', (c: Built, e: Error) => c.detect(e, 'error')],
  ] as const;

  it.each(
    again,
  )('an earlier occurrence never writes its REPORT over a newer claim (taken again by %s)', async (_name, take) => {
    const ctx = built();
    const { client, detect, uploaded, advance } = ctx;
    const error = new Error('taken again while its handler ran');
    const seen: string[] = [];
    let inner: unknown;
    client.setReportHandler({
      before: (request) => {
        seen.push(request.report.type);
        if (seen.length === 1) {
          advance(INSTANCE_DEDUP_WINDOW_MS + 1); // occurrence 1's handler outlives the window...
          inner = take(ctx, error); // ...and the object is taken again: occurrence 2, a NEW claim
          return request; // occurrence 1 is sent
        }
        return seen.length === 2 ? null : request; // occurrence 2's error: vetoed
      },
    });
    const outer = client.logException(error);
    // Occurrence 2's crash, in ITS window while occurrence 1's error is still unread: its veto does not cover a crash, so the crash is
    // asked and sent as its OWN report. It never upgrades occurrence 1's error (that report stood for the object in occurrence 1 only).
    detect(error);
    expect(await outer).toEqual({ ok: true });
    await inner;
    await client.flush();
    expect(seen).toEqual(['error', 'error', 'crash']);
    expect(uploaded().map((request) => request.type)).toEqual(['error', 'crash']);
  });

  it.each(
    again,
  )('an earlier occurrence never writes its VETO over a newer claim (taken again by %s)', async (_name, take) => {
    const ctx = built();
    const { client, detect, uploaded, advance } = ctx;
    const error = new Error('vetoed after it was taken again');
    const seen: string[] = [];
    let inner: unknown;
    client.setReportHandler({
      before: (request) => {
        seen.push(request.report.type);
        if (seen.length === 1) {
          advance(INSTANCE_DEDUP_WINDOW_MS + 1);
          inner = take(ctx, error); // occurrence 2: its error is sent
          return null; // occurrence 1 is vetoed
        }
        return request;
      },
    });
    const outer = client.logException(error);
    // Occurrence 2's crash: its unread error stands for the object, so the crash UPGRADES it (asked again, as a crash): one report.
    // Behind occurrence 1's veto it was a second report.
    detect(error);
    expect(await outer).toEqual({ ok: false });
    await inner;
    await client.flush();
    expect(seen).toEqual(['error', 'error', 'crash']);
    expect(uploaded().map((request) => request.type)).toEqual(['crash']);
  });

  // Round 18: the same for an occurrence a DETECTOR files (a rejection: an error a crash may upgrade later). Its report and its veto are
  // written under the claim it took, never under the one in force when its `before` returns.
  it.each(
    again,
  )('a DETECTED occurrence never writes its REPORT over a newer claim (taken again by %s)', async (_name, take) => {
    const ctx = built();
    const { client, detect, uploaded, advance } = ctx;
    const error = new Error('detected, then taken again while its handler ran');
    const seen: string[] = [];
    let inner: unknown;
    client.setReportHandler({
      before: (request) => {
        seen.push(request.report.type);
        if (seen.length === 1) {
          advance(INSTANCE_DEDUP_WINDOW_MS + 1);
          inner = take(ctx, error); // occurrence 2: a NEW claim
          return request; // occurrence 1 (the detected rejection) is sent
        }
        return seen.length === 2 ? null : request; // occurrence 2's error: vetoed
      },
    });
    expect(detect(error, 'error')).toBe(true);
    detect(error); // occurrence 2's crash: its veto does not cover a crash, and occurrence 1's report is not its own to upgrade
    await inner;
    await client.flush();
    expect(seen).toEqual(['error', 'error', 'crash']);
    expect(uploaded().map((request) => request.type)).toEqual(['error', 'crash']);
  });

  it.each(
    again,
  )('a DETECTED occurrence never writes its VETO over a newer claim (taken again by %s)', async (_name, take) => {
    const ctx = built();
    const { client, detect, uploaded, advance } = ctx;
    const error = new Error('detected, vetoed after it was taken again');
    const seen: string[] = [];
    let inner: unknown;
    client.setReportHandler({
      before: (request) => {
        seen.push(request.report.type);
        if (seen.length === 1) {
          advance(INSTANCE_DEDUP_WINDOW_MS + 1);
          inner = take(ctx, error); // occurrence 2: its error is sent
          return null; // occurrence 1 (the detected rejection) is vetoed
        }
        return request;
      },
    });
    expect(detect(error, 'error')).toBe(true); // a filtered report is final for the detector
    detect(error); // occurrence 2's crash upgrades occurrence 2's unread error: one report
    await inner;
    await client.flush();
    expect(seen).toEqual(['error', 'error', 'crash']);
    expect(uploaded().map((request) => request.type)).toEqual(['crash']);
  });

  // Round 18: a claim is the REALM's, not one client's. Another client taking the object afresh (a new occurrence) ends this client's
  // claim as well, so what this client's late `before` decides is not written: in the other client's window, this client meeting the
  // object again files its own report instead of reading a stale one (a veto that would silence it, or a report it would upgrade).
  describe('another client taking the object afresh ends this client’s claim', () => {
    const twoClients = () => {
      const a = built();
      const b = built();
      b.client.setReportHandler({ before: (request) => request });
      const advance = (ms: number): void => {
        a.advance(ms);
        b.advance(ms);
      };
      return { a, b, advance };
    };

    it('a late VETO is not written: the object met again in the other client’s window is filed', async () => {
      const { a, b, advance } = twoClients();
      const error = new Error('vetoed by A after B took it');
      const seen: string[] = [];
      let inner: Promise<unknown> | undefined;
      a.client.setReportHandler({
        before: (request) => {
          seen.push(request.report.type);
          if (seen.length === 1) {
            advance(INSTANCE_DEDUP_WINDOW_MS + 1);
            inner = b.client.logException(error); // occurrence 2, in client B
            return null;
          }
          return request;
        },
      });
      expect(await a.client.logException(error)).toEqual({ ok: false });
      await expect(inner).resolves.toEqual({ ok: true });
      expect(a.detect(error, 'error')).toBe(true);
      await a.client.flush();
      await b.client.flush();
      expect(seen).toEqual(['error', 'error']);
      expect(a.uploaded().map((request) => request.type)).toEqual(['error']);
      expect(b.uploaded().map((request) => request.type)).toEqual(['error']);
    });

    it('a late REPORT is not written: a crash in the other client’s window is filed, not an upgrade of the stale report', async () => {
      const { a, b, advance } = twoClients();
      const error = new Error('sent by A after B took it');
      const seen: string[] = [];
      let inner: Promise<unknown> | undefined;
      a.client.setReportHandler({
        before: (request) => {
          seen.push(request.report.type);
          if (seen.length === 1) {
            advance(INSTANCE_DEDUP_WINDOW_MS + 1);
            inner = b.client.logException(error);
          }
          return request;
        },
      });
      const outer = a.client.logException(error);
      a.detect(error); // occurrence 2's crash, met by A while its occurrence-1 error is unread
      expect(await outer).toEqual({ ok: true });
      await inner;
      await a.client.flush();
      await b.client.flush();
      expect(seen).toEqual(['error', 'crash']);
      expect(a.uploaded().map((request) => request.type)).toEqual(['error', 'crash']);
    });
  });
});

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
    detect(error, 'error', 'unhandledrejection');
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
    expect(markerTypes).toEqual(['error']);
  });

  // #659: a page-alive uncaught error is an unhandled ERROR, never a crash. A logged object that reaches it was not recovered from.
  it('a page-alive uncaught error (type error) reaching a logged object makes the ONE report unhandled, still an error', async () => {
    const { client, detect, uploaded, markerTypes, markerHandled, crashJsonOf } = built();
    const error = new Error('logged, then escaped');
    const result = client.logException(error);
    expect(detect(error, 'error')).toBe(true);
    await result;
    expect(uploaded()).toEqual([
      expect.objectContaining({
        type: 'error',
        source: { type: 'error', mechanism: 'programmatic' },
      }),
    ]);
    expect(crashJsonOf(0).handled).toBe(false);
    expect(markerTypes).toEqual(['error', 'error']); // written, then rewritten with the flipped flag
    expect(markerHandled).toEqual([true, false]); // the recovery marker of a page that dies now says unhandled too
  });

  it('an unhandled rejection reaching a logged object leaves the report handled', async () => {
    const { client, detect, crashJsonOf } = built();
    const error = new Error('logged, then rejected');
    const result = client.logException(error);
    detect(error, 'error', 'unhandledrejection');
    await result;
    expect(crashJsonOf(0).handled).toBe(true);
  });

  it('a logged object that is ALREADY unhandled is not rewritten again (no second marker write)', async () => {
    const { client, detect, put, crashJsonOf } = built();
    const error = new Error('already unhandled');
    const result = asInternalClient(client).logException(error, { unhandled: true });
    detect(error, 'error');
    await result;
    expect(crashJsonOf(0).handled).toBe(false);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('an uncaught ERROR never changes a logged report that is a crash (the crash stays, one report)', async () => {
    const { client, detect, uploaded, put } = built();
    const error = new Error('logged as a crash');
    const result = asInternalClient(client).logException(error, {
      mechanism: 'uncaught',
      uncaught: true,
    });
    detect(error, 'error');
    await result;
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('a report whose `crash` the application’s `before` removed has nothing to flip: still one report, no error', async () => {
    const onError = vi.fn();
    const { client, detect, uploaded } = built({
      onError,
      before: (request) => {
        delete (request.report as { crash?: unknown }).crash;
        return request;
      },
    });
    const error = new Error('crash removed by before');
    const result = client.logException(error);
    detect(error, 'error');
    await result;
    expect(uploaded()).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a `crash` the application’s `before` set to null has nothing to flip: one report, nothing thrown or told by the flip', async () => {
    const told = async (withDetection: boolean): Promise<number> => {
      const onError = vi.fn();
      const { client, detect, uploaded } = built({
        onError,
        before: (request) => {
          (request.report as { crash?: unknown }).crash = null;
          return request;
        },
      });
      const error = new Error('null crash');
      const result = client.logException(error);
      if (withDetection) expect(detect(error, 'error')).toBe(true);
      await result;
      expect(uploaded()).toHaveLength(1);
      return onError.mock.calls.length;
    };
    expect(await told(true)).toBe(await told(false)); // whatever assembly tells, the flip adds nothing
  });

  it('a report the application froze keeps handled: true; the failed flip is told once and the one report still ships', async () => {
    const onError = vi.fn();
    const { client, detect, uploaded, crashJsonOf } = built({
      onError,
      before: (request) => {
        Object.freeze(request.report);
        return request;
      },
    });
    const error = new Error('frozen by before');
    const result = client.logException(error);
    expect(detect(error, 'error')).toBe(true);
    await result;
    expect(uploaded()).toHaveLength(1);
    expect(crashJsonOf(0).handled).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('the unhandled flip is not made once the report was read (assembly began)', async () => {
    const { client, detect, crashJsonOf, put } = built();
    const error = new Error('already assembling');
    const result = client.logException(error);
    await result;
    await client.flush();
    detect(error, 'error');
    expect(crashJsonOf(0).handled).toBe(true);
    expect(put).toHaveBeenCalledTimes(1); // nothing rewritten for a report already read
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
    // Flood control off: 101 detected errors of one signature would otherwise be limited long before the queue fills.
    const { client, detect, uploaded } = built({ gate, detectedReportLimit: false });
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
    const onError = vi.fn();
    const { client, detect } = built({ onError });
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
    // The report was read whole and refused the upgrade only when it was written: THAT is told (round 18: an unreadable one is not, its
    // own assembly tells), once.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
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

  // Merged with the stackless follow-up: a field the SDK reads must be the report's OWN ENUMERABLE one (the recovery marker is JSON, so
  // a hidden field would upload live and vanish on recovery). The error's `before` that hides `description` is neutralized right there
  // (told once): the hidden description ships with neither the error nor the crash it becomes.
  it('a NON-ENUMERABLE field a handler leaves ships with neither the error nor the crash it becomes', async () => {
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
    expect(uploaded()).toEqual([expect.objectContaining({ type: 'crash' })]);
    expect(uploaded()[0]).not.toHaveProperty('description');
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
  it('a vetoed logException of a reused object does not let an OLD occurrence report be upgraded behind the veto', async () => {
    const { client, detect, types, advance, report } = setup();
    const error = new Error('reused singleton');
    await client.logException(error); // occurrence 1: filed (and read at hand-off)
    advance(INSTANCE_DEDUP_WINDOW_MS + 1);
    client.setReportHandler({
      before: (request) => (request.report.type === 'error' ? null : request),
    });
    await client.logException(error); // occurrence 2: vetoed, but still takes the object
    const old = report.mock.calls[0]?.[0] as ReportingRequest;
    detect(error); // its rethrow: a crash of its own (the veto was of the error), never an upgrade of occurrence 1's report
    expect(types()).toEqual(['error', 'crash']);
    expect(old.report.type).toBe('error');
    expect((old.report.crash as CrashJson).handled).toBe(true);
  });

  it('a vetoed detection of a reused object does not let an OLD occurrence report be upgraded behind the veto', () => {
    const { client, detect, types, advance, report } = setup();
    const error = new Error('reused rejection reason');
    detect(error, 'error'); // occurrence 1: filed
    advance(INSTANCE_DEDUP_WINDOW_MS + 1);
    client.setReportHandler({
      before: (request) => (request.report.type === 'error' ? null : request),
    });
    detect(error, 'error'); // occurrence 2: vetoed, but still takes the object
    const old = report.mock.calls[0]?.[0] as ReportingRequest;
    detect(error); // a crash of occurrence 2: its own report (the veto was of the rejection), never occurrence 1's upgraded
    expect(types()).toEqual(['error', 'crash']);
    expect(old.report.type).toBe('error');
    detect(error, 'error'); // a repeat rejection: the same type as the veto, quiet
    expect(types()).toEqual(['error', 'crash']);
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

// Round 15 (item 8): the mutants the reviewers proved undetected, each now caught.
describe('createClient — round 15: the upgrade and the forgotten claim, through the real pipeline', () => {
  const realClient = (
    onEnqueue?: () => Promise<void>,
    extra: { holdLoggedReport?: () => Promise<void> } = {},
  ) => {
    const bundles: Bundle[] = [];
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async (bundle) => {
      bundles.push(bundle);
      await onEnqueue?.();
      return { ok: true };
    });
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
      onError: () => {},
      ...extra,
    });
    client.addDetectionProvider({
      name: 'global-error',
      start: (_c, submit) => {
        sink = submit;
      },
      stop: () => {},
    });
    client.launch();
    const crashOf = (thrown: unknown, type: 'crash' | 'error' = 'crash'): unknown =>
      sink?.(createReportingRequest({ source: { type, mechanism: 'uncaught' }, thrown }));
    const submit = (request: ReportingRequest): unknown => sink?.(request);
    const sent = (): Array<[string, unknown]> =>
      bundles.map((bundle) => {
        const json = JSON.parse(
          strFromU8(unzipSync(bundle.body as Uint8Array)['request.json'] as Uint8Array),
        );
        return [json.type, json.email];
      });
    return { client, crashOf, submit, sent, bundles };
  };

  it('a detected request whose email another client settled (an Electron renderer) gets no email filled in; an unsettled one does', async () => {
    const { client, submit, sent } = realClient();
    client.setUserIdentifier('alice@example.com');
    submit(
      settleEmail(
        createReportingRequest({
          source: { type: 'crash', mechanism: 'uncaught' },
          thrown: new Error('settled'),
        }),
      ),
    );
    submit(
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        thrown: new Error('open'),
      }),
    );
    await client.flush();
    expect(sent()).toEqual([
      ['crash', undefined],
      ['crash', 'alice@example.com'],
    ]);
  });

  it("a vetoed logged CRASH (`uncaught`) silences that object's crash detection, not a rejection of it", async () => {
    const { client, crashOf, sent } = realClient();
    client.setReportHandler({
      before: (request) => (request.report.type === 'crash' ? null : request),
    });
    const error = new Error('logged as uncaught, crash vetoed');
    await asInternalClient(client).logException(error, { mechanism: 'uncaught', uncaught: true });
    crashOf(error); // the vetoed type: stays quiet behind the veto
    crashOf(error, 'error'); // another type: its own report
    await client.flush();
    expect(sent().map(([type]) => type)).toEqual(['error']);
  });

  it("an email the error's `before` removed stays removed on the crash upgrade (no second fill)", async () => {
    const { client, crashOf, sent } = realClient();
    client.setUserIdentifier('alice@example.com');
    client.setReportHandler({
      before: (request) => {
        if (request.report.type === 'error') delete request.report.email; // scrub only the error
        return request;
      },
    });
    const error = new Error('logged then rethrown');
    const pending = client.logException(error);
    crashOf(error);
    await pending;
    await client.flush();
    expect(sent()).toEqual([['crash', undefined]]);
  });

  it("an attribute the error's `before` removed stays removed on the crash upgrade (not merged in again)", async () => {
    const { client, crashOf, bundles } = realClient();
    client.setAttribute('secret', 's3');
    client.setAttribute('kept', 'k');
    client.setReportHandler({
      before: (request) => {
        if (request.report.type === 'error') delete request.report.attributes.secret; // scrub only the error
        return request;
      },
    });
    const error = new Error('logged then rethrown');
    const pending = client.logException(error);
    crashOf(error);
    await pending;
    await client.flush();
    const manifest = (bundle: Bundle) =>
      (
        JSON.parse(
          strFromU8(unzipSync(bundle.body as Uint8Array)['manifest.json'] as Uint8Array),
        ) as { attrs: Record<string, unknown> }
      ).attrs;
    expect(bundles).toHaveLength(1);
    expect(manifest(bundles[0] as Bundle)).toEqual({ kept: 'k' });
  });

  it('a handler installed AFTER the error was logged and BEFORE the crash upgrade decides the crash attributes for the one report', async () => {
    const { client, crashOf, bundles } = realClient();
    client.setAttribute('secret', 's3');
    client.setAttribute('kept', 'k');
    const error = new Error('logged, then a handler, then rethrown');
    const pending = client.logException(error); // no handler yet: its submit-time snapshot holds `secret`
    client.setReportHandler({
      before: (request) => {
        delete request.report.attributes.secret;
        return request;
      },
    });
    crashOf(error);
    await pending;
    await client.flush();
    expect(bundles).toHaveLength(1);
    const attrs = (
      JSON.parse(
        strFromU8(unzipSync(bundles[0]?.body as Uint8Array)['manifest.json'] as Uint8Array),
      ) as { attrs: Record<string, unknown> }
    ).attrs;
    expect(attrs).toEqual({ kept: 'k' });
  });

  it('a crash detected while the error bundle is being enqueued (assembled, not settled) is filed, never lost', async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let entered: () => void = () => {};
    const inEnqueue = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { client, crashOf, sent } = realClient(async () => {
      entered();
      await gate;
    });
    const error = new Error('logged, rethrown while its bundle is being enqueued');
    const pending = client.logException(error);
    await inEnqueue; // assembled: the error bundle exists, its enqueue not settled
    crashOf(error);
    open();
    await pending;
    await client.flush();
    expect(sent().map(([type]) => type)).toEqual(['error', 'crash']);
  });
  // Round 15 (WebKit, finding 5): the application's `catch (e) { logException(e); throw e }` hands the SAME object to the window `error`
  // detector in the same task; WebKit runs the queued microtasks first, so the logged report reached assembly and could no longer be made
  // the crash: two reports (handled + crash), two issues. A platform may HOLD a logged report before assembly (the browser: one task),
  // so the crash of that task upgrades it; flush() and stop() release every hold at once (a page hide flushes).
  describe('a logged report held before assembly (`holdLoggedReport`)', () => {
    const deferred = () => {
      let release: () => void = () => {};
      let fail: (reason: unknown) => void = () => {};
      const promise = new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
      return { promise, release, fail };
    };
    // WebKit's order: every queued microtask runs (the report's path to assembly), THEN the window `error` event.
    const drainMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 200; i += 1) await Promise.resolve();
    };

    it('the crash of the same task upgrades the held report: ONE report, the crash', async () => {
      const hold = deferred();
      const { client, crashOf, sent, bundles } = realClient(undefined, {
        holdLoggedReport: () => hold.promise,
      });
      const error = new Error('caught, logged, rethrown');
      const pending = client.logException(error);
      await drainMicrotasks();
      expect(bundles).toHaveLength(0); // held: not assembled
      crashOf(error);
      hold.release();
      await pending;
      await client.flush();
      expect(sent().map(([type]) => type)).toEqual(['crash']);
      const crash = JSON.parse(
        strFromU8(unzipSync(bundles[0]?.body as Uint8Array)['crash.json'] as Uint8Array),
      );
      expect(crash.handled).toBe(false);
    });

    it('without a hold the same order files TWO reports (what WebKit did): the test discriminates', async () => {
      const { client, crashOf, sent } = realClient();
      const error = new Error('caught, logged, rethrown');
      const pending = client.logException(error);
      await drainMicrotasks();
      crashOf(error);
      await pending;
      await client.flush();
      expect(sent().map(([type]) => type)).toEqual(['error', 'crash']);
    });

    it('a report never rethrown is sent as the error once the hold ends; logException resolves with it', async () => {
      const hold = deferred();
      const { client, sent } = realClient(undefined, { holdLoggedReport: () => hold.promise });
      let settled = false;
      const pending = client.logException(new Error('handled for good')).then((result) => {
        settled = true;
        return result;
      });
      await drainMicrotasks();
      expect(settled).toBe(false); // held
      hold.release();
      expect(await pending).toEqual({ ok: true });
      expect(sent().map(([type]) => type)).toEqual(['error']);
    });

    it.each([
      ['flush()', (client: ReturnType<typeof realClient>['client']) => client.flush()],
      ['stop()', (client: ReturnType<typeof realClient>['client']) => client.stop()],
    ] as const)('%s releases a hold that never ends: the report is sent', async (_name, release) => {
      const { client, sent } = realClient(undefined, {
        holdLoggedReport: () => new Promise<void>(() => {}),
      });
      const pending = client.logException(new Error('held at a page hide'));
      await drainMicrotasks();
      expect(await release(client)).toBe(true);
      expect(await pending).toEqual({ ok: true });
      expect(sent().map(([type]) => type)).toEqual(['error']);
    });

    it('a hold that rejects, or throws, or answers a non-promise, ends at once', async () => {
      for (const holdLoggedReport of [
        () => Promise.reject(new Error('no')),
        () => {
          throw new Error('no');
        },
        () => undefined as never,
      ]) {
        const { client, sent } = realClient(undefined, { holdLoggedReport });
        await client.logException(new Error('held'));
        expect(sent().map(([type]) => type)).toEqual(['error']);
      }
    });

    it('held: only a logged OBJECT that could still be rethrown (not a logged crash, a primitive, or a detector report)', async () => {
      const holds: string[] = [];
      const { client, crashOf, submit, sent } = realClient(undefined, {
        holdLoggedReport: () => {
          holds.push('hold');
          return new Promise<void>(() => {}); // never ends: what is held is never sent below
        },
      });
      await asInternalClient(client).logException(new Error('already the crash'), {
        mechanism: 'uncaught',
        uncaught: true,
      });
      await client.logException('a string');
      crashOf(new Error('detected'));
      submit(
        createReportingRequest({
          source: { type: 'error', mechanism: 'programmatic' },
          thrown: new Error('x'),
        }),
      );
      await drainMicrotasks();
      expect(holds).toEqual([]);
      expect(sent()).toHaveLength(4);
      void client.logException(new Error('held'));
      await drainMicrotasks();
      expect(holds).toEqual(['hold']);
      expect(sent()).toHaveLength(4);
    });

    it('two held reports, released together by one flush', async () => {
      const { client, sent } = realClient(undefined, {
        holdLoggedReport: () => new Promise<void>(() => {}),
      });
      const a = client.logException(new Error('a'));
      const b = client.logException(new Error('b'));
      await drainMicrotasks();
      await client.flush();
      expect(await Promise.all([a, b])).toEqual([{ ok: true }, { ok: true }]);
      expect(sent()).toHaveLength(2);
    });
  });
});

// Review on #346: a process-ending report's exemption is spent only by a report SENT. Through the real client, `onSent` of a marked
// report is told after the application's filters let it go, never for one they drop (ignoreErrors, `before` -> null).
describe('createClient — a marked detected report tells its onSent only when it is sent', () => {
  const marked = (summary: string, onSent: () => void): ReportingRequest =>
    exemptFromFloodControl(
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        summary,
        thrown: new Error(summary),
      }),
      onSent,
    );
  const sinkOf = (options: Parameters<typeof createClient>[0] = {}) => {
    let sink: ((request: ReportingRequest) => unknown) | undefined;
    const client = createClient({
      triggerPipeline: { report: vi.fn(async () => ({ ok: true })) } as unknown as TriggerPipeline,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      ...options,
    });
    client.addDetectionProvider({
      name: 'global-error',
      start: (_client, submit) => {
        sink = submit;
      },
      stop: () => {},
    });
    client.launch();
    return { client, submit: (request: ReportingRequest) => sink?.(request) };
  };

  it('sent: told once', () => {
    const { submit } = sinkOf();
    const onSent = vi.fn();
    submit(marked('sent', onSent));
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('vetoed by before (null): not told', () => {
    const { client, submit } = sinkOf();
    client.setReportHandler({ before: () => null });
    const onSent = vi.fn();
    submit(marked('vetoed', onSent));
    expect(onSent).not.toHaveBeenCalled();
  });

  it('ignored (ReportHandler.ignore): not told', () => {
    const { client, submit } = sinkOf();
    client.setReportHandler({ ignore: () => true });
    const onSent = vi.fn();
    submit(marked('ignored', onSent));
    expect(onSent).not.toHaveBeenCalled();
  });
});

// #336: the one-task hold must also work for an INJECTED trigger pipeline (the WebView, Electron renderer), which never goes through the
// client's own assembly: without it the request reached the pipeline in the same turn and the crash of the task was filed beside it.
describe('createClient — #336: a logged report held before an injected trigger pipeline', () => {
  const deferred = () => {
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };
  const drainMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 200; i += 1) await Promise.resolve();
  };
  const injected = (holdLoggedReport?: () => Promise<void>) => {
    const reported: ReportingRequest[] = [];
    const report = vi.fn<TriggerPipeline['report']>(async (request) => {
      reported.push(request);
      return { ok: true };
    });
    let sink: ((request: ReportingRequest) => unknown) | undefined;
    const client = createClient({
      triggerPipeline: { report },
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      onError: () => {},
      ...(holdLoggedReport !== undefined ? { holdLoggedReport } : {}),
    });
    client.addDetectionProvider({
      name: 'global-error',
      start: (_c, submit) => {
        sink = submit;
      },
      stop: () => {},
    });
    client.launch();
    const crashOf = (thrown: unknown): unknown =>
      sink?.(createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' }, thrown }));
    return { client, crashOf, reported };
  };

  it('the crash of the same task upgrades the held report: ONE report, the crash', async () => {
    const hold = deferred();
    const { client, crashOf, reported } = injected(() => hold.promise);
    const error = new Error('caught, logged, rethrown');
    const pending = client.logException(error);
    await drainMicrotasks();
    expect(reported).toHaveLength(0); // held: not handed to the pipeline
    crashOf(error);
    hold.release();
    await pending;
    expect(reported.map((request) => request.source.type)).toEqual(['crash']);
  });

  it('without a hold the same order hands the pipeline TWO reports: the test discriminates', async () => {
    const { client, crashOf, reported } = injected();
    const error = new Error('caught, logged, rethrown');
    const pending = client.logException(error);
    await drainMicrotasks();
    crashOf(error);
    await pending;
    expect(reported.map((request) => request.source.type)).toEqual(['error', 'crash']);
  });

  it('a report never rethrown reaches the pipeline once the hold ends; logException resolves with it', async () => {
    const hold = deferred();
    const { client, reported } = injected(() => hold.promise);
    let settled = false;
    const pending = client.logException(new Error('handled for good')).then((result) => {
      settled = true;
      return result;
    });
    await drainMicrotasks();
    expect(settled).toBe(false);
    expect(reported).toHaveLength(0);
    hold.release();
    expect(await pending).toEqual({ ok: true });
    expect(reported.map((request) => request.source.type)).toEqual(['error']);
  });

  it.each([
    ['flush()', (client: ReturnType<typeof injected>['client']) => client.flush()],
    ['stop()', (client: ReturnType<typeof injected>['client']) => client.stop()],
  ] as const)('%s releases a hold that never ends: the report reaches the pipeline', async (_name, release) => {
    const { client, reported } = injected(() => new Promise<void>(() => {}));
    const pending = client.logException(new Error('held at a page hide'));
    await drainMicrotasks();
    expect(reported).toHaveLength(0);
    await release(client);
    expect(await pending).toEqual({ ok: true });
    expect(reported.map((request) => request.source.type)).toEqual(['error']);
  });

  it('flush() hands a held report to the pipeline in the SAME turn (nothing crosses behind what the caller posts next)', async () => {
    const { client, reported } = injected(() => new Promise<void>(() => {}));
    const pending = client.logException(new Error('held'));
    await drainMicrotasks();
    expect(reported).toHaveLength(0);
    void client.flush();
    expect(reported.map((request) => request.source.type)).toEqual(['error']); // no await in between
    await pending;
  });

  it('a pipeline that throws on the held hand-off fails that report only: logException resolves { ok: false } and the error is told', async () => {
    const hold = deferred();
    const errors: unknown[] = [];
    const client = createClient({
      triggerPipeline: {
        report: () => {
          throw new Error('pipeline down');
        },
      },
      holdLoggedReport: () => hold.promise,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      onError: (error) => errors.push(error),
    });
    client.launch();
    const pending = client.logException(new Error('held'));
    await drainMicrotasks();
    hold.release();
    expect(await pending).toEqual({ ok: false });
    expect(errors.map((error) => (error as Error).message)).toContain('pipeline down');
  });

  it('an `after` handler that logs an object and flushes while a release runs does not recurse: the nested flush is a no-op, the new report waits for the next release', async () => {
    const { client, reported } = injected(() => new Promise<void>(() => {}));
    let calls = 0;
    client.setReportHandler({
      after: () => {
        calls += 1;
        if (calls > 50) throw new Error('runaway');
        void client.logException(new Error(`nested-${calls}`));
        void client.flush();
      },
    });
    void client.logException(new Error('first'));
    await drainMicrotasks();
    void client.flush(); // (its drain waits for the still-held nested report: not awaited)
    expect(calls).toBe(1); // the nested flush released nothing
    expect(reported).toHaveLength(1);
    await drainMicrotasks();
    expect(reported).toHaveLength(1); // the nested report is still held
    void client.flush(); // the next release hands it on (its own after logs one more, held again)
    expect(reported).toHaveLength(2);
    expect(calls).toBe(2);
  });

  it('a report logged with NO handler installed does not pick up one installed during the hold', async () => {
    const hold = deferred();
    const seen: string[] = [];
    const { client } = injected(() => hold.promise);
    const pending = client.logException(new Error('x')); // no handler yet
    await drainMicrotasks();
    client.setReportHandler({ after: () => void seen.push('installed-later') });
    hold.release();
    await pending;
    expect(seen).toEqual([]);
  });

  it('the `after` handler of a held report is the one set when it was logged, not one swapped during the hold', async () => {
    const hold = deferred();
    const seen: string[] = [];
    const { client } = injected(() => hold.promise);
    client.setReportHandler({ after: () => void seen.push('first') });
    const pending = client.logException(new Error('x'));
    await drainMicrotasks();
    client.setReportHandler({ after: () => void seen.push('second') });
    hold.release();
    await pending;
    expect(seen).toEqual(['first']);
  });

  it('the report handler `after` runs once the hold ends, on the report the pipeline gets (the upgraded crash)', async () => {
    const hold = deferred();
    const seen: string[] = [];
    const reported: ReportingRequest[] = [];
    let sink: ((request: ReportingRequest) => unknown) | undefined;
    const client = createClient({
      triggerPipeline: {
        report: async (request) => {
          reported.push(request);
          return { ok: true };
        },
      },
      holdLoggedReport: () => hold.promise,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      onError: () => {},
    });
    client.addDetectionProvider({
      name: 'global-error',
      start: (_c, submit) => {
        sink = submit;
      },
      stop: () => {},
    });
    client.setReportHandler({ after: (request) => void seen.push(request.source.type) });
    client.launch();
    const error = new Error('x');
    const pending = client.logException(error);
    await drainMicrotasks();
    expect(seen).toEqual([]); // not before the hold ends
    sink?.(
      createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' }, thrown: error }),
    );
    hold.release();
    await pending;
    expect(seen).toEqual(['crash']);
    expect(reported).toHaveLength(1);
  });
});
