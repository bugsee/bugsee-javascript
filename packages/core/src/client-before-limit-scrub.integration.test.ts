import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { createClient } from './client';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import type { ReportingRequest } from './reporting';

// Round 16 (HIGH, privacy): a `before` that scrubs the frames IN PLACE but leaves the crash over the JSON budget (its own context of
// 30,000 entries) made the crash fail its check, and the fallback was the content-stripped crash of the ORIGINAL, taken before `before`
// ran: the frames the handler had scrubbed (the function name of the application's handler) reached the upload and the recovery marker.
// A crash that cannot be serialised is now stripped from what the HANDLER left, as `after` does at assembly: content is never restored.

type Bundle = { body: Uint8Array };
type Frame = { trace?: unknown; data?: Record<string, unknown> };

/** Scrub every frame in place (trace and the member name), then attach a large but legitimate context: over the 25,000-node budget. */
function scrubAndBloat(request: ReportingRequest): void {
  const crash = request.report.crash as unknown as {
    exception: { frames: Frame[] };
    context?: unknown;
  };
  for (const frame of crash.exception.frames) {
    frame.trace = 'REDACTED';
    delete frame.data;
  }
  crash.context = Array.from({ length: 30_000 }, (_, i) => i);
  request.report.description = 'scrubbed'; // the stack text the SDK puts there
}

function setup(before: (request: ReportingRequest) => unknown) {
  const sent: Bundle[] = [];
  const markers: string[] = [];
  const errors: string[] = [];
  const store: ReportMarkerStore = {
    put: (marker: ReportMarker) => {
      markers.push(JSON.stringify(marker));
    },
    list: () => [],
    remove: () => {},
  };
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: Bundle) => {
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
    reportMarkers: { store, generation: 1 },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => errors.push(String((error as Error)?.message ?? error)),
  });
  client.setReportHandler({ before: before as never });
  client.launch();
  const crashJson = (): { exception: { name: string; frames: Frame[]; reason?: string } } => {
    const files = unzipSync((sent[0] as Bundle).body);
    return JSON.parse(strFromU8(files['crash.json'] as Uint8Array));
  };
  return { client, sent, markers, errors, crashJson };
}

function secretCustomerAcmeHandler(): never {
  throw new Error('boom');
}

async function report(client: ReturnType<typeof setup>['client']): Promise<void> {
  try {
    secretCustomerAcmeHandler();
  } catch (error) {
    await client.logException(error);
  }
}

describe.each([
  [
    'a sync `before` (it returns the request)',
    (request: ReportingRequest) => {
      scrubAndBloat(request);
      return request;
    },
  ],
  [
    'an async `before` (its in-place edits before the first await; the request sent DETACHED)',
    async (request: ReportingRequest) => {
      scrubAndBloat(request);
      await 0;
      return request;
    },
  ],
])('%s scrubs the frames and leaves the crash over the JSON budget', (_name, before) => {
  it('the frames it scrubbed never reach the upload nor the marker; the crash sent is ITS crash, stripped', async () => {
    const { client, sent, markers, errors, crashJson } = setup(before);
    // Sanity: the unscrubbed report would name the function.
    expect(secretCustomerAcmeHandler.name).toBe('secretCustomerAcmeHandler');
    await report(client);
    expect(sent).toHaveLength(1);
    const crash = crashJson();
    expect(JSON.stringify(crash)).not.toContain('secretCustomerAcmeHandler');
    expect(crash.exception.name).toBe('Error');
    expect(crash.exception.frames.length).toBeGreaterThan(0);
    expect(crash.exception.frames.every((frame) => frame.trace === 'REDACTED')).toBe(true);
    expect(crash.exception.frames.every((frame) => frame.data === undefined)).toBe(true);
    expect('context' in crash).toBe(false); // stripped: names and frames only
    expect(crash.exception.reason).toBeUndefined();
    expect(markers).toHaveLength(1);
    expect(markers[0]).not.toContain('secretCustomerAcmeHandler');
    expect(markers[0]).toContain('REDACTED');
    // The handler is told what was sent.
    expect(errors.some((text) => /crash cannot be serialised/.test(text))).toBe(true);
  });
});

// Round 17 (HIGH, privacy): the same resurrection through ANY crash the handler left unusable. Scrubbed in place, then the exception
// dropped (`null`), the crash replaced by `{}` or by a string: the fallback was the content-stripped crash of the ORIGINAL (its
// unscrubbed frames). A crash the handler left unusable is now a MINIMAL crash: no content, `Error` and one CONSTANT marker frame (round
// 18), or the exception object the handler left, fitted (its name, its frames when they are a list). Never restored.
const scrubInPlace = (request: ReportingRequest): void => {
  const crash = request.report.crash as unknown as { exception: { frames: Frame[] } };
  for (const frame of crash.exception.frames) {
    frame.trace = 'REDACTED';
    delete frame.data;
  }
  request.report.description = 'scrubbed';
};
const BREAKS: Array<[string, (request: ReportingRequest) => void, string]> = [
  [
    'the exception set to null',
    (request) => {
      (request.report.crash as unknown as { exception: unknown }).exception = null;
    },
    'Error',
  ],
  [
    'the crash replaced by {}',
    (request) => {
      (request.report as unknown as Record<string, unknown>).crash = {};
    },
    'Error',
  ],
  [
    'the crash replaced by a string',
    (request) => {
      (request.report as unknown as Record<string, unknown>).crash = 'redacted';
    },
    'Error',
  ],
  [
    'the exception replaced by one with a name and a frames field that is not a list',
    (request) => {
      (request.report.crash as unknown as { exception: unknown }).exception = {
        name: 'Redacted',
        frames: 'none',
      };
    },
    'Redacted',
  ],
];

function sentCrash(sent: Bundle[]): string {
  const files = unzipSync((sent[0] as Bundle).body);
  return files['crash.json'] === undefined ? '' : strFromU8(files['crash.json']);
}

describe.each(
  BREAKS,
)('a handler scrubs the frames in place, then leaves %s', (_name, breakIt, name) => {
  it.each([
    [
      'sync `before`',
      (request: ReportingRequest) => {
        scrubInPlace(request);
        breakIt(request);
        return request;
      },
    ],
    [
      'async `before`',
      async (request: ReportingRequest) => {
        scrubInPlace(request);
        breakIt(request);
        await 0;
        return request;
      },
    ],
  ])('%s: neither crash.json nor the marker holds an original frame', async (_h, before) => {
    const { client, sent, markers } = setup(before);
    await report(client);
    expect(sent).toHaveLength(1);
    const raw = sentCrash(sent);
    expect(raw).not.toContain('secretCustomerAcmeHandler');
    expect(markers.join()).not.toContain('secretCustomerAcmeHandler');
    // A minimal crash (`Error`, the constant marker frame: round 18), or the exception the handler left, fitted (its name, no frames).
    const crash = JSON.parse(raw) as { exception: { name: string; frames: unknown[] } };
    expect(crash.exception.name).toBe(name);
    expect(crash.exception.frames).toEqual(
      name === 'Error'
        ? [
            {
              trace: 'at <unusable crash> (<unknown>)',
              user: true,
              data: { member: '<unusable crash>' },
            },
          ]
        : [],
    );
  });

  it('`after`: neither crash.json nor the marker holds an original frame', async () => {
    const { client, sent, markers } = setup((request) => request);
    client.setReportHandler({
      after: (request) => {
        scrubInPlace(request);
        breakIt(request);
      },
    });
    await report(client);
    expect(sent).toHaveLength(1);
    expect(sentCrash(sent)).not.toContain('secretCustomerAcmeHandler');
    // The marker as `after` left it (rewritten once the handler changed the request) holds none either.
    expect(markers.at(-1)).not.toContain('secretCustomerAcmeHandler');
  });
});
