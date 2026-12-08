import {
  createClient,
  type IdentifiedBundle,
  type ReportHandler,
  type ReportingRequest,
  type ReportMarker,
  type ReportMarkerStore,
  type UploadPipeline,
} from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import {
  createUnhandledRejectionProvider,
  createWindowErrorProvider,
  type WindowEvents,
} from './detection-providers';

// PR #324 (one thrown object is one report across logException and the global detectors) composed with the stackless follow-up (flood
// control of detected reports, a fail-open `before`, the email before `before`, report attributes, the marker rewrite). The REAL window
// `error` / `unhandledrejection` providers feed the REAL core client: an object the app logged and then rethrew (or rejected) is ONE
// report, scrubbed the way the app's `before` scrubs it, and flood control counts it once.

const SECRET = 'card-4111-SECRET';

function fakeWindow() {
  const listeners = new Map<string, (event: Event) => void>();
  const win: WindowEvents = {
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type) => listeners.delete(type),
  };
  return {
    win,
    /** The rethrow reaching the window `error` handler (an uncaught exception). */
    rethrow: (error: Error) =>
      listeners.get('error')?.({
        error,
        message: `Uncaught ${error.name}: ${error.message}`,
        filename: 'https://app.test/main.js',
        lineno: 1,
        colno: 1,
      } as unknown as Event),
    /** The rejection reaching `unhandledrejection`. */
    reject: (reason: unknown) =>
      listeners.get('unhandledrejection')?.({ reason } as unknown as Event),
  };
}

function setup(
  options: {
    before?: ReportHandler['before'];
    perSignature?: number;
    userIdentifier?: string;
  } = {},
) {
  let now = 1_000_000;
  const clock = { wallNow: () => now, monotonicNow: () => now };
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const markers: ReportMarker[] = [];
  const store: ReportMarkerStore = {
    put: (marker) => void markers.push(JSON.parse(JSON.stringify(marker)) as ReportMarker),
    list: () => [],
    remove: () => {},
  };
  const told: string[] = [];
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
    clock,
    onError: (error) => told.push(String((error as Error).message ?? error)),
    ...(options.perSignature !== undefined
      ? { detectedReportLimit: { perSignature: options.perSignature } }
      : {}),
  });
  if (options.userIdentifier !== undefined) client.setUserIdentifier(options.userIdentifier);
  if (options.before !== undefined) client.setReportHandler({ before: options.before });
  const w = fakeWindow();
  client.addDetectionProvider(createWindowErrorProvider(w.win));
  client.addDetectionProvider(createUnhandledRejectionProvider(w.win));
  client.launch();
  const bundles = (): Record<string, string>[] =>
    enqueue.mock.calls.map(([bundle]) => {
      const files = unzipSync((bundle as IdentifiedBundle).body as Uint8Array) as Record<
        string,
        Uint8Array
      >;
      return Object.fromEntries(
        Object.entries(files).map(([name, bytes]) => [name, strFromU8(bytes)]),
      );
    });
  const requests = (): Record<string, unknown>[] =>
    bundles().map(
      (files) => JSON.parse(files['request.json'] as string) as Record<string, unknown>,
    );
  const leaked = (): string[] => [
    ...bundles().flatMap((files, i) =>
      Object.entries(files)
        .filter(([, text]) => text.includes(SECRET))
        .map(([name]) => `bundle${i}:${name}`),
    ),
    ...markers
      .map((marker, i) => [JSON.stringify(marker), i] as const)
      .filter(([text]) => text.includes(SECRET))
      .map(([, i]) => `marker${i}`),
  ];
  const advance = (ms: number): void => {
    now += ms;
  };
  return { client, w, enqueue, markers, told, requests, leaked, bundles, advance };
}

/** A scrubber that edits in place and then throws (`before` fails open: what it scrubbed so far is what is sent). */
const throwingScrubber: ReportHandler['before'] = (request) => {
  const report = request.report as unknown as Record<string, unknown>;
  report.summary = '[R]';
  report.description = '[R]';
  const crash = report.crash as { exception: { reason?: string; frames: unknown[] } } | undefined;
  if (crash !== undefined) {
    crash.exception.reason = '[R]';
  }
  throw new Error('scrubber gave up');
};

/** A scrubber that returns a COPY (the leak rules: nothing it left out is put back). */
const copyScrubber: ReportHandler['before'] = (request) => {
  const { email: _email, ...report } = request.report;
  const crash = report.crash as unknown as { exception: Record<string, unknown> } | undefined;
  return {
    ...request,
    report: {
      ...report,
      summary: '[R]',
      description: '[R]',
      ...(crash !== undefined
        ? { crash: { ...crash, exception: { ...crash.exception, reason: '[R]' } } as never }
        : {}),
    },
  };
};

describe('one thrown object is one report, through flood control and the fail-open `before` (PR #324 + stackless follow-up)', () => {
  it.each([
    ['a throwing scrubber', throwingScrubber],
    ['a copy-returning scrubber', copyScrubber],
  ])('logged then rethrown to window.onerror with %s: ONE report, the crash, scrubbed', async (_name, before) => {
    const { client, w, requests, leaked } = setup({ before });
    const error = new Error(SECRET);
    const result = client.logException(error);
    w.rethrow(error); // the app's `catch (e) { Bugsee.logException(e); throw e }`
    await result;
    await client.flush();
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({
      type: 'crash',
      summary: '[R]',
      description: '[R]',
      source: { type: 'crash', mechanism: 'uncaught' },
    });
    expect(leaked()).toEqual([]); // nowhere: not in a bundle file, not in any marker written along the way
  });

  it.each([
    ['a throwing scrubber', throwingScrubber],
    ['a copy-returning scrubber', copyScrubber],
  ])('logged then rejected to unhandledrejection with %s: ONE report (the error), scrubbed', async (_name, before) => {
    const { client, w, requests, leaked } = setup({ before });
    const error = new Error(SECRET);
    const result = client.logException(error);
    w.reject(error); // a rejection never changes what the incident was
    await result;
    await client.flush();
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({ type: 'error', summary: '[R]' });
    expect(leaked()).toEqual([]);
  });

  // Round 15 (finding 2, owner rule: only an explicit null from `before` vetoes THAT report). A handler that drops ERRORS but keeps
  // crashes, with the app's `catch (e) { logException(e); throw e }`: the vetoed error must not silence the crash it turns out to be.
  // And the mirror: a vetoed crash does not silence a later rejection of the same object.
  it('a vetoed logged ERROR: its rethrow to window.onerror is filed as the crash, through `before`', async () => {
    const seen: string[] = [];
    const { client, w, requests } = setup({
      before: (request) => {
        seen.push(request.report.type);
        return request.report.type === 'error' ? null : request;
      },
    });
    const error = new Error('logged, vetoed as an error, rethrown');
    expect(await client.logException(error)).toEqual({ ok: false });
    w.rethrow(error);
    await client.flush();
    expect(seen).toEqual(['error', 'crash']);
    expect(requests().map((r) => [r.type, (r.source as { mechanism: string }).mechanism])).toEqual([
      ['crash', 'uncaught'],
    ]);
  });

  it('a vetoed CRASH (window.onerror): a later rejection of the same object is filed as the error; a second crash stays quiet', async () => {
    const { client, w, requests } = setup({
      before: (request) => (request.report.type === 'crash' ? null : request),
    });
    const error = new Error('crash vetoed, then rejected');
    w.rethrow(error);
    w.reject(error);
    w.rethrow(error);
    await client.flush();
    expect(requests().map((r) => r.type)).toEqual(['error']);
  });

  it('a vetoed CRASH: the same object crashing again stays quiet behind the veto (never handed to `before` twice); logging it files the error', async () => {
    const seen: string[] = [];
    const { client, w, requests } = setup({
      before: (request) => {
        seen.push(request.report.type);
        return request.report.type === 'crash' ? null : request;
      },
    });
    const error = new Error('crash vetoed, crashes again, then logged');
    w.rethrow(error);
    w.rethrow(error);
    await client.flush();
    expect(seen).toEqual(['crash']);
    expect(await client.logException(error)).toEqual({ ok: true });
    await client.flush();
    expect(seen).toEqual(['crash', 'error']);
    expect(requests().map((r) => r.type)).toEqual(['error']);
  });

  it('a detected rejection then the crash of the same object: ONE report, and flood control counted it ONCE', async () => {
    // 2 per signature: the incident (rejection upgraded to the crash) must leave room for exactly ONE more of the same signature.
    const { client, w, requests, told } = setup({ before: copyScrubber, perSignature: 2 });
    const make = (): Error => new Error('same signature every time');
    const first = make();
    w.reject(first);
    w.rethrow(first); // the upgrade: no second report, no second token
    await client.flush();
    expect(requests().map((r) => r.type)).toEqual(['crash']);
    w.reject(make()); // the second token
    w.reject(make()); // over the limit: dropped
    await client.flush();
    expect(requests()).toHaveLength(2);
    expect(told.some((text) => /flood|limit/i.test(text))).toBe(true);
  });

  it('logException spends no flood budget, and neither does its crash upgrade', async () => {
    const { client, w, requests } = setup({ perSignature: 1 });
    const make = (): Error => new Error('same signature every time'); // one line: one stack, one signature
    const error = make();
    const result = client.logException(error);
    w.rethrow(error); // upgraded: not a detected report of its own
    await result;
    w.rethrow(make()); // the ONE detected token of this signature
    w.rethrow(make()); // dropped
    await client.flush();
    expect(requests().map((r) => r.type)).toEqual(['crash', 'crash']);
  });

  it('a detection flood control DROPPED is forgotten: a crash of the same object is filed, not lost behind an old veto', async () => {
    const vetoedOnce = new Set<unknown>();
    let first: Error | undefined;
    const { client, w, requests, advance } = setup({
      perSignature: 1,
      before: (request) => {
        // The app vetoes the FIRST occurrence of `first` only.
        if (request.report.type === 'error' && first !== undefined && !vetoedOnce.has(first)) {
          vetoedOnce.add(first);
          return null;
        }
        return request;
      },
    });
    const make = (): Error => new Error('same signature every time');
    first = make();
    w.reject(first); // vetoed: this client stays quiet behind it for the dedup window
    advance(11_000); // past the 10 s dedup window: the same object is a new occurrence
    w.reject(make()); // spends the one token of the signature
    w.reject(first); // a new occurrence, admitted by nobody: flood control drops it, no report stands for it
    w.rethrow(first); // the crash of that object: filed on its own (a different signature), NOT read as the old veto
    await client.flush();
    expect(requests().map((r) => r.type)).toEqual(['error', 'crash']);
  });

  it('the crash upgrade does not fill in an email the error’s `before` removed; the attributes ride along as the error left them', async () => {
    const { client, w, requests, markers } = setup({
      userIdentifier: 'user@secret.example',
      before: (request) => {
        if (request.report.type === 'error') {
          delete (request.report as { email?: string }).email;
          request.report.attributes = { kept: 'yes' };
        }
        return request;
      },
    });
    const error = new Error('logged, scrubbed, rethrown');
    const result = client.logException(error);
    w.rethrow(error);
    await result;
    await client.flush();
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({ type: 'crash' });
    expect(requests()[0]).not.toHaveProperty('email');
    expect(JSON.stringify(markers)).not.toContain('user@secret.example');
    expect(markers.map((m) => m.request.report.type)).toEqual(['error', 'crash']);
    expect(markers.at(-1)?.request.report.attributes).toEqual({ kept: 'yes' });
  });

  it('without a `before`, the upgraded crash keeps the email populated for the error (it was not removed)', async () => {
    const { client, w, requests } = setup({ userIdentifier: 'u@e.com' });
    const error = new Error('logged, rethrown');
    const result = client.logException(error);
    w.rethrow(error);
    await result;
    await client.flush();
    expect(requests()).toEqual([expect.objectContaining({ type: 'crash', email: 'u@e.com' })]);
  });
});

describe('the recovery marker of an upgraded report', () => {
  it('a marker rewrite that fails on the upgrade RETIRES the marker (it holds the error as it was)', async () => {
    const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    let puts = 0;
    const remove = vi.fn();
    const store: ReportMarkerStore = {
      put: () => {
        puts += 1;
        if (puts === 2) throw new Error('disk full on the rewrite');
      },
      list: () => [],
      remove,
    };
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
    });
    const w = fakeWindow();
    client.addDetectionProvider(createWindowErrorProvider(w.win));
    client.launch();
    const error = new Error('rethrown');
    const result = client.logException(error);
    w.rethrow(error);
    expect(puts).toBe(2);
    expect(remove).toHaveBeenCalledTimes(1); // at the failed rewrite, synchronously: not the retire after the upload
    const [key] = remove.mock.calls[0] as [string];
    expect(typeof key).toBe('string');
    await result;
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((enqueue.mock.calls[0]?.[0] as IdentifiedBundle).request).toMatchObject({
      type: 'crash',
    });
  });
});

// An object submitted again (a `before` that returns one fixed request) goes on as a COPY (the stackless follow-up): the dedup must
// record the copy that is actually in flight, so the crash upgrade reaches what ships instead of the earlier, already read submission.
describe('the dedup records the request in flight', () => {
  it('a `before` returning a fixed request: the second error goes on as a copy, and its rethrow upgrades THAT copy', async () => {
    let fixed: ReportingRequest | undefined;
    const { client, w, requests } = setup({
      before: (request) => {
        if (request.report.type !== 'error') return request; // the crash candidate is left as it is
        fixed ??= request;
        return fixed;
      },
    });
    await client.logException(new Error('first'));
    await client.flush();
    const second = new Error('second');
    const result = client.logException(second); // `before` hands back the first request: submitted as a copy
    w.rethrow(second);
    await result;
    await client.flush();
    expect(requests().map((r) => r.type)).toEqual(['error', 'crash']); // not a third report beside an un-upgraded copy
  });
});
